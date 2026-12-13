/**
 * 积木 AI 会话人类可读审计 Markdown 文档落盘、渲染与读取器（归属 `bots` 插件目录，v0.8.106）：
 * 1. 核心职责：实时捕获每步注入的系统提示词、可见工具列表与完整对话/工具链时间轴，
 *    按自然日串行落盘供人工审计或前端历史回溯查看；
 * 2. 落盘格式：`<dataDir>/logs/sessions/<YYYY-MM-DD>/<botId>_<sessionId>.md`、
 *    分步去重提示词 `prompts/<sessionId>_step<N>.system.md`、超 3000 字工具输出 `prompts/<sessionId>_tool_<callId>.txt`；
 * 3. 安全边界：所有文本均脱敏，自适应反引号围栏，严格使用 `PathGuard` 拦截目录穿越；
 * 4. 核心导出：`MAX_TOOL_RESULT_PREVIEW_CHARS`、`SAFE_BOT_ID_RE`、`resolveSessionDayText`、`SessionReadableDocManager`。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  ChatRequest,
  RunReport,
  PromptSegmentRecord,
  PromptSnapshotSummary,
  SessionInstance,
  SessionMessage,
  SessionReadableDocResult,
  StoredSessionDetail,
  ThinkingEffort,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

//==========================================================
// 一、落盘阈值常量与审计数据结构
//==========================================================

/** 主文档单条工具返回预览最大字符数（超出后截取前 3000 字并链接外部 `.txt` 文件）。 */
export const MAX_TOOL_RESULT_PREVIEW_CHARS = 3000;

/** 机器人文件安全白名单正则（字母、数字、下划线与连字符，防止目录穿越）。 */
export const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/** 工具调用 ID 文件名片段白名单正则。 */
const SAFE_CALL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;
/** 分步提示词快照文件后缀提取正则。 */
const STEP_PROMPT_SUFFIX_RE = /_step(\d+)\.system\.md$/u;
/** 超长工具输出外部文件后缀提取正则。 */
const TOOL_OUTPUT_SUFFIX_RE = /_tool_([A-Za-z0-9_-]+)\.txt$/u;
/** 会话类型展示标签映射表。 */
const KIND_LABEL_MAP: Record<string, string> = { front: '前台 front', work: '后台 work' };

interface AuditSessionMeta {
  readonly sessionId: string;                 /** 20 位有序会话编号 */
  readonly kind: string;                      /** 会话类型（front / work） */
  readonly forkFromSessionId: string;         /** 可选父会话编号 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly botName: string;                   /** 归属机器人显示名称 */
  readonly model: string;                     /** 当前绑定模型标识 */
  readonly thinkingEffort: ThinkingEffort;    /** 思考强度级别 */
  readonly workspaceId: string;               /** 所属工作区编号 */
  readonly channel: string;                   /** 来源渠道标识 */
  readonly state: string;                     /** 会话当前状态 */
  readonly steps: number;                     /** 已累计推理步数 */
}

interface StepPromptRecord {
  readonly step: number;                                /** 推理步数 */
  readonly promptRelPath: string;                       /** 提示词快照相对路径 */
  readonly totalChars: number;                          /** 合并后总字符数 */
  readonly reusedFromStep?: number;                     /** 复用的前一步编号 */
  readonly segments: readonly PromptSegmentRecord[];    /** 分段来源明细 */
}

interface SessionDocTrackState {
  readonly steps: StepPromptRecord[];                   /** 已记录的各步提示词清单 */
  lastPromptText: string;                               /** 最近一次写入的提示词正文 */
  lastPromptRelPath: string;                            /** 最近一次提示词相对路径 */
  lastPromptStep: number;                               /** 最近一次落盘的步数 */
  visibleTools?: readonly string[];                     /** 本轮可见工具名称列表 */
  readonly usedToolCallFileIds: Map<string, string>;    /** 工具调用 ID 到安全文件名映射 */
  readonly writtenToolFiles: Map<string, string>;       /** 已写盘超长工具输出相对路径映射 */
}

//==========================================================
// 二、日期目录推导、Markdown 审计渲染与磁盘扫描辅助
//==========================================================

/** 归一化推导会话归属自然日目录名（YYYY-MM-DD）：优先取 20 位 ID 前 8 位保证跨午夜一致。 */
export function resolveSessionDayText(input: {
  readonly sessionId: string;               /** 会话编号 */
  readonly fallbackTimestampMs?: number;    /** 可选兜底毫秒时间戳 */
}): string {
  if (recordUtils.ID20_RE.test(input.sessionId)) {
    const sid = input.sessionId;
    return `${sid.slice(0, 4)}-${sid.slice(4, 6)}-${sid.slice(6, 8)}`;
  }
  const hasValidTs = typeof input.fallbackTimestampMs === 'number' && Number.isFinite(input.fallbackTimestampMs);
  const targetMs = hasValidTs ? input.fallbackTimestampMs : Date.now();
  return tracer.FormatDateStamp({ date: new Date(targetMs), separator: '-' });
}

/** 清洗 Markdown 表格单元格文本（脱敏、转义竖线并折叠换行为空格）。 */
function escapeTableCell(rawText: string): string {
  return recordUtils.scrubSecretText({ text: rawText }).replace(/[\r\n]+/gu, ' ').replaceAll('|', '\\|').trim();
}

/** 选用比正文最长连续反引号多 1 个的动态围栏包裹代码块，防内嵌三反引号打断文档。 */
function formatCodeFence(lang: string, content: string): string {
  const scrubbed = recordUtils.scrubSecretText({ text: content });
  let maxTicks = 2;
  for (const match of scrubbed.matchAll(/`+/gu)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  return `${fence}${lang}\n${scrubbed}\n${fence}`;
}

/** 规整工具调用 ID 为安全单段文件名片段，避免斜杠注入与重名碰撞。 */
function sanitizeToolCallIdForFile(callId: string, seq: number, usedNames: Map<string, string>): string {
  const existing = usedNames.get(callId);
  if (existing !== undefined) return existing;

  let candidate = callId;
  if (!SAFE_CALL_ID_RE.test(candidate)) {
    candidate = callId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 56);
  }
  if (candidate.length === 0) candidate = `call_${String(seq)}`;
  if (new Set(usedNames.values()).has(candidate)) candidate = `${candidate.slice(0, 48)}_${String(seq)}`;
  usedNames.set(callId, candidate);
  return candidate;
}

/** 提取内存会话审计所需的结构化元信息快照。 */
function snapshotSessionMeta(session: SessionInstance): AuditSessionMeta {
  const botId = recordUtils.readNonEmptyText({ value: session.读取扩展数据('botId'), fallback: 'default' }) || 'default';
  return {
    sessionId: session.row.id,
    kind: session.row.kind,
    forkFromSessionId: recordUtils.readNonEmptyText({ value: session.读取扩展数据('forkFromSessionId') }),
    botId,
    botName: recordUtils.readNonEmptyText({ value: session.读取扩展数据('botName'), fallback: botId }),
    model: session.row.model,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') }),
    workspaceId: session.getWorkspaceId() || 'default',
    channel: recordUtils.readNonEmptyText({ value: session.读取扩展数据('channel'), fallback: 'app' }),
    state: session.row.state,
    steps: session.row.steps,
  };
}

/** 合并持久化详情与内存会话用于历史回溯渲染。 */
function buildFallbackMetaAndMessages(input: {
  readonly detail?: StoredSessionDetail;    /** 可选持久化会话详情 */
  readonly memSession?: SessionInstance;    /** 可选活跃内存会话实例 */
}): { readonly meta: AuditSessionMeta; readonly messages: SessionMessage[] } {
  if (input.memSession !== undefined) {
    let messages = [...input.memSession.messages];
    if (messages.length === 0 && input.detail !== undefined) messages = [...input.detail.transcript];
    return { meta: snapshotSessionMeta(input.memSession), messages };
  }
  const d = input.detail!;
  const rawFork = typeof d.meta.forkFromSessionId === 'string' ? d.meta.forkFromSessionId.trim() : '';
  const trimmedWs = typeof d.workspaceId === 'string' ? d.workspaceId.trim() : '';
  const workspaceId = trimmedWs.length > 0 ? trimmedWs : d.workspace;
  return {
    meta: {
      sessionId: d.id,
      kind: d.kind,
      forkFromSessionId: rawFork,
      botId: d.botId,
      botName: d.botName,
      model: d.model,
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: d.thinkingEffort ?? d.meta.thinkingEffort }),
      workspaceId,
      channel: d.channel,
      state: d.state,
      steps: d.steps,
    },
    messages: [...d.transcript],
  };
}

/** 渲染单次工具执行结果与超长外部文本链接。 */
function renderToolOutcomeLines(resultMsg: SessionMessage, externalRelPath?: string): string[] {
  const fullText = recordUtils.scrubSecretText({ text: resultMsg.text });
  const lines = [`- **执行状态**：${resultMsg.isError === true ? '失败' : '成功'}`, ''];
  if (fullText.length > MAX_TOOL_RESULT_PREVIEW_CHARS) {
    const preview = `${fullText.slice(0, MAX_TOOL_RESULT_PREVIEW_CHARS)}\n`
      + `...（主文档仅保留前 ${String(MAX_TOOL_RESULT_PREVIEW_CHARS)} 字预览，完整共 ${String(fullText.length)} 字符）`;
    lines.push(formatCodeFence('text', preview), '');
    if (externalRelPath !== undefined && externalRelPath.length > 0) lines.push(`[查看完整工具返回](${externalRelPath})`, '');
    return lines;
  }
  lines.push(formatCodeFence('text', fullText), '');
  return lines;
}

/** 组装完整人类可读会话审计 Markdown 文档全文（元信息 + 提示词链接 + 可见工具 + 对话时间轴）。 */
function renderSessionAuditMarkdown(input: {
  readonly meta: AuditSessionMeta;                            /** 会话元信息快照 */
  readonly stepPrompts: readonly StepPromptRecord[];          /** 各步系统提示词记录 */
  readonly visibleTools?: readonly string[];                  /** 本轮可见工具名称清单 */
  readonly messages: readonly SessionMessage[];               /** 对话消息轨迹列表 */
  readonly externalToolFiles: ReadonlyMap<string, string>;    /** 超长工具结果相对路径映射 */
  readonly isFallback: boolean;                               /** 是否为历史动态回溯模式 */
}): string {
  // 1. 拼装会话标题与核心元信息表
  const m = input.meta;
  const kindLabel = KIND_LABEL_MAP[m.kind] ?? (m.kind || KIND_LABEL_MAP.front);
  let botDisplay = m.botId;
  if (m.botName.length > 0 && m.botName !== m.botId) botDisplay = `${m.botName} (${m.botId})`;
  const parentText = m.forkFromSessionId.length > 0 ? `\`${m.forkFromSessionId}\`` : '无';
  const lines: string[] = [
    `# 会话详细审计：${escapeTableCell(m.botId)} / ${m.sessionId}`, '',
    '## 1. 会话元信息', '',
    '| 字段 | 值 |', '| :--- | :--- |',
    `| 会话 ID | \`${m.sessionId}\` |`,
    `| 会话类型（前台 front / 后台 work） | ${escapeTableCell(kindLabel)} |`,
    `| 父会话 ID | ${parentText} |`,
    `| 机器人 | ${escapeTableCell(botDisplay)} |`,
    `| 模型 | ${escapeTableCell(m.model || '未指定')} |`,
    `| 思考强度（thinkingEffort） | \`${m.thinkingEffort}\` |`,
    `| 工作区 | ${escapeTableCell(m.workspaceId || 'default')} |`,
    `| 渠道 | ${escapeTableCell(m.channel || 'app')} |`,
    `| 当前状态 | ${escapeTableCell(m.state)} |`,
    `| 步数 | ${String(m.steps)} |`, '',
    '## 2. 注入的系统提示词清单', '',
  ];


  // 2. 渲染各推理步的系统提示词快照链接与分段明细表
  if (input.stepPrompts.length === 0) {
    lines.push('- 未捕获实时 System Prompt 磁盘快照（历史会话动态回溯渲染）。', '');
  }
  for (const rec of input.stepPrompts) {
    let reuse = '';
    if (rec.reusedFromStep !== undefined) reuse = `，与第 ${String(rec.reusedFromStep)} 步一致，复用快照`;
    lines.push(
      `### 第 ${String(rec.step)} 步（总计 ${String(rec.totalChars)} 字符${reuse}）`,
      `[查看本步完整合并 System Prompt](${rec.promptRelPath})`, '',
    );
    if (rec.segments.length === 0) continue;
    lines.push('| 顺序 | 分段名称 | 来源路径 | 字符数 |', '| :--- | :--- | :--- | :--- |');
    for (const seg of rec.segments) {
      const segName = escapeTableCell(seg.name);
      const segPath = escapeTableCell(seg.path);
      lines.push(`| ${String(seg.order)} | \`${segName}\` | \`${segPath}\` | ${String(seg.chars)} |`);
    }
    lines.push('');
  }


  // 3. 渲染本轮可见工具列表
  lines.push('## 3. 本轮可见工具列表', '');
  if (input.visibleTools === undefined) {
    let hint = '暂未采集本轮工具声明列表。';
    if (input.isFallback) hint = '历史会话未落盘实时工具声明清单，实际调用记录见下方对话时间轴。';
    lines.push(`- 可见工具总数：未知（${hint}）`, '');
  } else {
    lines.push(`- 可见工具总数：${String(input.visibleTools.length)}`);
    let listText = '无';
    if (input.visibleTools.length > 0) {
      listText = input.visibleTools.map((name) => `\`${escapeTableCell(name)}\``).join('、');
    }
    lines.push(`- 工具名称清单：${listText}`, '');
  }


  // 4. 索引工具结果并按序渲染完整对话与工具调用时间轴
  lines.push('## 4. 完整对话与工具调用时间轴', '');
  if (input.messages.length === 0) {
    lines.push('（暂无对话消息记录）', '');
    return lines.join('\n');
  }

  const resultByCallId = new Map<string, { readonly msg: SessionMessage; readonly index: number }>();
  input.messages.forEach((item, index) => {
    if (item.role === 'toolResult' && typeof item.toolCallId === 'string' && !resultByCallId.has(item.toolCallId)) {
      resultByCallId.set(item.toolCallId, { msg: item, index });
    }
  });
  const renderedResults = new Set<number>();
  let turnNo = 0;

  for (let idx = 0; idx < input.messages.length; idx += 1) {
    const msg = input.messages[idx];
    if (msg === undefined || (msg.role === 'toolResult' && renderedResults.has(idx))) continue;
    turnNo += 1;
    const clock = tracer.FormatClockMs(new Date(msg.timestamp));

    if (msg.role === 'user') {
      const userBody = recordUtils.scrubSecretText({ text: msg.text.trim() });
      lines.push(`### #${String(turnNo)} · ${clock} · 用户输入`, '', userBody, '');
      continue;
    }
    if (msg.role === 'toolResult') {
      const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : '';
      lines.push(`### #${String(turnNo)} · ${clock} · 工具结果（Call ID: \`${escapeTableCell(callId)}\`）`, '');
      lines.push(...renderToolOutcomeLines(msg, input.externalToolFiles.get(callId)));
      continue;
    }

    lines.push(`### #${String(turnNo)} · ${clock} · 助手输出`, '');
    if (msg.text.trim().length > 0) lines.push(recordUtils.scrubSecretText({ text: msg.text.trim() }), '');
    for (const call of msg.toolCalls ?? []) {
      const callName = escapeTableCell(call.name);
      const callId = escapeTableCell(call.id);
      lines.push(
        `#### 工具调用：\`${callName}\`（Call ID: \`${callId}\`）`, '',
        '**入参：**', '',
        formatCodeFence('json', JSON.stringify(call.arguments, null, 2)), '',
      );
      const paired = resultByCallId.get(call.id);
      if (paired !== undefined) {
        renderedResults.add(paired.index);
        lines.push(...renderToolOutcomeLines(paired.msg, input.externalToolFiles.get(call.id)));
      } else {
        lines.push('- **执行状态**：执行中 / 尚无返回结果', '');
      }
    }
  }
  return lines.join('\n');
}

/** 扫描并读取指定自然日 prompts/ 目录下属于目标会话的 `_step<N>.system.md` 快照清单。 */
async function loadDiskPromptSnapshots(
  promptsDir: string,
  sessionId: string,
  dayText: string,
): Promise<PromptSnapshotSummary[]> {
  if (!fs.existsSync(promptsDir)) return [];
  const entries = await fsp.readdir(promptsDir, { withFileTypes: true });
  const prefix = `${sessionId}_step`;
  const snapshots: PromptSnapshotSummary[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    const match = STEP_PROMPT_SUFFIX_RE.exec(entry.name);
    const step = match !== null ? Number(match[1]) : 0;
    if (!Number.isInteger(step) || step <= 0) continue;
    const filePath = path.join(promptsDir, entry.name);
    if (!pathGuard.严格位于目录内({ rootPath: promptsDir, targetPath: filePath, allowRoot: false })) continue;
    const content = await fsp.readFile(filePath, 'utf8');
    snapshots.push({
      step,
      relPath: `logs/sessions/${dayText}/prompts/${entry.name}`,
      charCount: content.length,
      content,
    });
  }
  return snapshots.sort((a, b) => a.step - b.step);
}

/** 在自然日目录中定位现存 `<botId>_<sessionId>.md` 文件。 */
function findExistingMarkdownFileName(dayDir: string, botId: string, sessionId: string): string | undefined {
  if (!fs.existsSync(dayDir)) return undefined;
  if (SAFE_BOT_ID_RE.test(botId)) {
    const preferred = `${botId}_${sessionId}.md`;
    if (fs.existsSync(path.join(dayDir, preferred))) return preferred;
  }
  const suffix = `_${sessionId}.md`;
  for (const entry of fs.readdirSync(dayDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
    const botPrefix = entry.name.slice(0, entry.name.length - suffix.length);
    if (SAFE_BOT_ID_RE.test(botPrefix)) return entry.name;
  }
  return undefined;
}

/** 扫描指定会话已落盘的外部工具结果文件映射（callId -> 相对路径）。 */
function scanExistingToolFiles(promptsDir: string, sessionId: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(promptsDir)) return result;
  const prefix = `${sessionId}_tool_`;
  for (const entry of fs.readdirSync(promptsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    const match = TOOL_OUTPUT_SUFFIX_RE.exec(entry.name);
    if (match !== null && match[1] !== undefined) result.set(match[1], `./prompts/${entry.name}`);
  }
  return result;
}

//==========================================================
// 三、可读审计文档串行托管器（SessionReadableDocManager）
//==========================================================

/** 会话人类可读审计 Markdown 文档托管器（在 `Bots` 插件内实例化并随卸载优雅刷盘）。 */
export class SessionReadableDocManager {
  /** 会话审计根目录绝对路径（`<dataDir>/logs/sessions`）。 */
  private readonly sessionsRootDir: string;
  /** 按会话 ID 维护的串行写盘尾节点 Promise 映射表（防并发写撕裂）。 */
  private readonly writeTails = new Map<string, Promise<void>>();
  /** 按会话 ID 缓存的提示词去重与超长工具文件追踪状态。 */
  private readonly docStates = new Map<string, SessionDocTrackState>();
  /** 停机关闭标记（置 true 后不再受理新写入）。 */
  private closed = false;

  /** 构造可读审计文档托管器。 */
  constructor(deps: { readonly logsRootDir: string }) {
    this.sessionsRootDir = path.resolve(deps.logsRootDir, 'sessions');
  }

  /** 在本次应用装配完成后生成能力与监听清单。清单显示注册关系，顺序和分支以主流程为准。 建议英文：recordSystemMap */
  生成系统全景(bus: Bus): void {
    const modules = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'listModuleManifests', args: [], reason: '获取在线模块能力',
    });
    const bindings = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'listEventBindings', args: [], reason: '获取启动时的监听关系',
    });
    const lines = [
      '# 玄圭 AI · 启动全景', '',
      '启动　src/Flow_A1_Main.ts → A2 HTTP / A3 飞书（按配置）',
      '新消息　B1 合并与分流 → B2 运行会话 → B3 推理和工具',
      '会话推进入口　src/Flow_B3_Turn.ts → runTurn',
      '可选分支　B4 长上下文压缩（如有需要） · C1 工作子会话 → B2',
      '日志归属　A1 创建 Trace，B2 绑定会话编号。执行顺序由 Flow 决定。',
      '', '## 会话关口与响应者', '',
    ];
    for (const item of modules.flatMap((m) => m.emits)) {
      if (!item.event.startsWith('session/')) {
        continue;
      }
      const handlers = bindings.filter((b) => b.event === item.event).map((b) => b.module + '.' + b.handler);
      lines.push('- ' + item.event + ' · ' + item.description + ' → ' + (handlers.join('、') || '无监听'));
    }
    lines.push('', '## 已挂载模块', '');
    for (const plugin of modules) {
      lines.push('- ' + plugin.name + ' · ' + plugin.summary);
    }
    this.enqueueSessionWrite('system-map', async () => {
      const root = path.dirname(this.sessionsRootDir);
      await fsp.writeFile(path.join(root, 'SYSTEM_MAP.md'), lines.join('\n') + '\n', 'utf8');
    });
  }


  /** 每次运行单独落盘。只保留脱敏结果摘要与可折叠的分支，不重复写入模型原文和工具参数。 建议英文：recordRun */
  保存本轮战报(report: RunReport): void {
    if (this.closed || !recordUtils.SAFE_SESSION_ID_RE.test(report.sessionId)
      || !recordUtils.SAFE_SESSION_ID_RE.test(report.runId)) {
      return;
    }
    const { sessionId, runId, steps, elapsedMs } = report;
    const summary = recordUtils.scrubSecretText({ text: report.result }).slice(0, 240);
    const lines = [
      '# 会话战报 · ' + report.state, '',
      '本轮 ' + String(steps) + ' 步，耗时 ' + String(elapsedMs) + ' 毫秒。', '',
      formatCodeFence('text', summary), '',
      '<details><summary>展开本轮推理与工具调用</summary>', '',
      ...report.decisions.map((line) => '- ' + line.replace(/[<>]/gu, '')), '', '</details>', '',
      '会话 ' + sessionId + ' · 运行 ' + runId, '',
    ];
    this.enqueueSessionWrite(sessionId, async () => {
      const dir = path.join(this.sessionsRootDir, resolveSessionDayText({ sessionId }), 'runs');
      const file = path.join(dir, sessionId + '_' + runId + '.md');
      if (!pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath: file, allowRoot: false })) {
        return;
      }
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(file, lines.join('\n'), 'utf8');
    });
  }


  /** 在请求就绪时记录本步提示词、可见工具与消息并串行写盘。 建议英文：recordBeforeModel */
  记录模型请求(request: ChatRequest): void {
    if (this.closed) return;
    const meta = snapshotSessionMeta(request.session);
    if (!this.isSafeTarget(meta)) return;

    const cleanSystem = request.system
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .map((p) => p.trim());
    const combinedPrompt = recordUtils.scrubSecretText({ text: cleanSystem.join('\n\n') });
    const segments = request.promptTrace !== undefined ? [...request.promptTrace.segments] : [];
    const visibleTools = request.tools.map((t) => t.name);
    const messages = request.messages.map((m) => ({ ...m }));

    this.enqueueSessionWrite(meta.sessionId, () =>
      this.writeBeforeModelDoc({ meta, combinedPrompt, segments, visibleTools, messages }),
    );
  }

  /** 在 session/change 状态迁移时更新主 `.md` 文档的最新状态、步数与完整消息轨迹。 */
  recordSessionChange(session: SessionInstance): void {
    if (this.closed) return;
    const meta = snapshotSessionMeta(session);
    if (!this.isSafeTarget(meta)) return;
    const messages = session.messages.map((m) => ({ ...m }));
    this.enqueueSessionWrite(meta.sessionId, () => this.writeStateChangeDoc(meta, messages));
  }

  /** 读取或动态渲染指定会话的可读审计 Markdown 与分步系统提示词快照清单。 */
  async getReadableDoc(input: {
    readonly sessionId: string;               /** 目标会话编号 */
    readonly detail?: StoredSessionDetail;    /** 可选持久化会话详情 */
    readonly memSession?: SessionInstance;    /** 可选内存会话实例 */
  }): Promise<SessionReadableDocResult | undefined> {
    // 1. 校验编号、等待在途写盘完成，并定位自然日目录与现存 Markdown 文件
    if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return undefined;
    const tail = this.writeTails.get(input.sessionId);
    if (tail !== undefined) await tail;

    const hasStoreOrMem = input.detail !== undefined || input.memSession !== undefined;
    let dayText = resolveSessionDayText({ sessionId: input.sessionId });
    let botId = input.detail?.botId || 'default';
    if (input.memSession !== undefined) {
      botId = recordUtils.readNonEmptyText({ value: input.memSession.读取扩展数据('botId'), fallback: botId });
    }

    let dayDir = path.join(this.sessionsRootDir, dayText);
    let existingFileName = findExistingMarkdownFileName(dayDir, botId, input.sessionId);
    const shouldScanDays = existingFileName === undefined
      && !recordUtils.ID20_RE.test(input.sessionId)
      && fs.existsSync(this.sessionsRootDir);
    let dayEntries: fs.Dirent[] = [];
    if (shouldScanDays) dayEntries = fs.readdirSync(this.sessionsRootDir, { withFileTypes: true });
    for (const dirEntry of dayEntries) {
      if (!dirEntry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/u.test(dirEntry.name)) continue;
      const hit = findExistingMarkdownFileName(path.join(this.sessionsRootDir, dirEntry.name), '', input.sessionId);
      if (hit === undefined) continue;
      dayText = dirEntry.name;
      dayDir = path.join(this.sessionsRootDir, dayText);
      existingFileName = hit;
      break;
    }
    if (!hasStoreOrMem && existingFileName === undefined) return undefined;


    // 2. 加载分步提示词快照；命中已落盘主文档时优先直接读取返回
    const promptsDir = path.join(dayDir, 'prompts');
    const promptSnapshots = await loadDiskPromptSnapshots(promptsDir, input.sessionId, dayText);
    if (existingFileName !== undefined) {
      const targetPath = path.join(dayDir, existingFileName);
      if (pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath, allowRoot: false })) {
        return {
          ok: true,
          sessionId: input.sessionId,
          relPath: `logs/sessions/${dayText}/${existingFileName}`,
          markdown: await fsp.readFile(targetPath, 'utf8'),
          promptSnapshots,
        };
      }
    }


    // 3. 历史会话尚未落盘主文档时，按持久化详情/内存快照动态回溯渲染 Markdown
    const safeBotId = SAFE_BOT_ID_RE.test(botId) ? botId : 'default';
    const fallback = buildFallbackMetaAndMessages(input);
    const stepPrompts = promptSnapshots.map((snap) => ({
      step: snap.step,
      promptRelPath: `./prompts/${path.posix.basename(snap.relPath)}`,
      totalChars: snap.charCount,
      segments: [] as readonly PromptSegmentRecord[],
    }));
    const markdown = renderSessionAuditMarkdown({
      meta: fallback.meta,
      stepPrompts,
      visibleTools: undefined,
      messages: fallback.messages,
      externalToolFiles: scanExistingToolFiles(promptsDir, input.sessionId),
      isFallback: true,
    });
    return {
      ok: true,
      sessionId: input.sessionId,
      relPath: `logs/sessions/${dayText}/${safeBotId}_${input.sessionId}.md`,
      markdown,
      promptSnapshots,
    };
  }

  /** 停机前等待全部挂起的审计文档写入落盘完成。 */
  async close(): Promise<void> {
    this.closed = true;
    while (this.writeTails.size > 0) await Promise.allSettled([...this.writeTails.values()]);
  }

  /** 校验目标机器人与会话 ID 组合后的审计文档路径是否严格位于 sessions 根目录内。 */
  private isSafeTarget(meta: { readonly botId: string; readonly sessionId: string }): boolean {
    if (!SAFE_BOT_ID_RE.test(meta.botId) || !recordUtils.SAFE_SESSION_ID_RE.test(meta.sessionId)) return false;
    const dayText = resolveSessionDayText({ sessionId: meta.sessionId });
    const docPath = path.resolve(this.sessionsRootDir, dayText, `${meta.botId}_${meta.sessionId}.md`);
    return pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath: docPath, allowRoot: false });
  }

  /** 懒加载并缓存单场会话的审计追踪状态（重启续聊时自动回扫磁盘已有分步提示词与工具输出）。 */
  private async ensureDocState(sessionId: string, promptsDir: string, dayText: string): Promise<SessionDocTrackState> {
    const existing = this.docStates.get(sessionId);
    if (existing !== undefined) return existing;

    const fresh: SessionDocTrackState = {
      steps: [],
      lastPromptText: '',
      lastPromptRelPath: '',
      lastPromptStep: 0,
      usedToolCallFileIds: new Map(),
      writtenToolFiles: scanExistingToolFiles(promptsDir, sessionId),
    };
    for (const snap of await loadDiskPromptSnapshots(promptsDir, sessionId, dayText)) {
      const fileRel = `./prompts/${path.posix.basename(snap.relPath)}`;
      fresh.steps.push({ step: snap.step, promptRelPath: fileRel, totalChars: snap.charCount, segments: [] });
      fresh.lastPromptText = snap.content;
      fresh.lastPromptRelPath = fileRel;
      fresh.lastPromptStep = snap.step;
    }
    this.docStates.set(sessionId, fresh);
    return fresh;
  }

  /** 落盘关口一的系统提示词去重快照、步骤索引与主审计文档。 */
  private async writeBeforeModelDoc(input: {
    readonly meta: AuditSessionMeta;                      /** 会话元信息快照 */
    readonly combinedPrompt: string;                      /** 本步合并后的系统提示词 */
    readonly segments: readonly PromptSegmentRecord[];    /** 分段来源明细 */
    readonly visibleTools: readonly string[];             /** 本轮可见工具清单 */
    readonly messages: readonly SessionMessage[];         /** 消息轨迹副本 */
  }): Promise<void> {
    // 1. 准备自然日提示词目录并加载会话审计追踪状态
    const dayText = resolveSessionDayText({ sessionId: input.meta.sessionId });
    const dayDir = path.join(this.sessionsRootDir, dayText);
    const promptsDir = path.join(dayDir, 'prompts');
    await fsp.mkdir(promptsDir, { recursive: true });

    const state = await this.ensureDocState(input.meta.sessionId, promptsDir, dayText);
    state.visibleTools = input.visibleTools;
    const stepNum = input.meta.steps > 0 ? input.meta.steps : state.steps.length + 1;
    let promptRelPath = state.lastPromptRelPath;
    let reusedFromStep: number | undefined;


    // 2. 对比上一步提示词执行去重或新写分步系统提示词快照
    if (state.lastPromptStep > 0 && state.lastPromptText === input.combinedPrompt) {
      reusedFromStep = state.lastPromptStep;
    } else {
      const snapName = `${input.meta.sessionId}_step${String(stepNum)}.system.md`;
      const snapPath = path.join(promptsDir, snapName);
      if (pathGuard.严格位于目录内({ rootPath: promptsDir, targetPath: snapPath, allowRoot: false })) {
        await fsp.writeFile(snapPath, input.combinedPrompt, 'utf8');
        promptRelPath = `./prompts/${snapName}`;
        state.lastPromptText = input.combinedPrompt;
        state.lastPromptRelPath = promptRelPath;
        state.lastPromptStep = stepNum;
      }
    }


    // 3. 更新步骤记录表并刷新主审计文档与超长工具附件
    const stepRec: StepPromptRecord = {
      step: stepNum,
      promptRelPath,
      totalChars: input.combinedPrompt.length,
      reusedFromStep,
      segments: input.segments,
    };
    const idx = state.steps.findIndex((s) => s.step === stepNum);
    if (idx >= 0) state.steps[idx] = stepRec;
    else {
      state.steps.push(stepRec);
      state.steps.sort((a, b) => a.step - b.step);
    }
    await this.writeMainDocWithTools(input.meta, promptsDir, input.messages, dayDir, state);
  }

  /** 在会话状态变化时确保目录就绪并重写主审计 Markdown 文档。 */
  private async writeStateChangeDoc(meta: AuditSessionMeta, messages: readonly SessionMessage[]): Promise<void> {
    const dayText = resolveSessionDayText({ sessionId: meta.sessionId });
    const dayDir = path.join(this.sessionsRootDir, dayText);
    const promptsDir = path.join(dayDir, 'prompts');
    await fsp.mkdir(promptsDir, { recursive: true });
    const state = await this.ensureDocState(meta.sessionId, promptsDir, dayText);
    await this.writeMainDocWithTools(meta, promptsDir, messages, dayDir, state);
  }

  /** 落盘超长工具输出外部文本文件，并全量重渲染主审计 Markdown 文档。 */
  private async writeMainDocWithTools(
    meta: AuditSessionMeta,
    promptsDir: string,
    messages: readonly SessionMessage[],
    dayDir: string,
    state: SessionDocTrackState,
  ): Promise<void> {
    let seq = 0;
    for (const msg of messages) {
      if (msg.role !== 'toolResult' || typeof msg.toolCallId !== 'string' || msg.toolCallId.length === 0) continue;
      seq += 1;
      const fullText = recordUtils.scrubSecretText({ text: msg.text });
      if (fullText.length <= MAX_TOOL_RESULT_PREVIEW_CHARS || state.writtenToolFiles.has(msg.toolCallId)) continue;
      const safeId = sanitizeToolCallIdForFile(msg.toolCallId, seq, state.usedToolCallFileIds);
      const fileName = `${meta.sessionId}_tool_${safeId}.txt`;
      const absPath = path.join(promptsDir, fileName);
      if (!pathGuard.严格位于目录内({ rootPath: promptsDir, targetPath: absPath, allowRoot: false })) continue;
      await fsp.writeFile(absPath, fullText, 'utf8');
      state.writtenToolFiles.set(msg.toolCallId, `./prompts/${fileName}`);
    }

    const mainPath = path.join(dayDir, `${meta.botId}_${meta.sessionId}.md`);
    if (!pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath: mainPath, allowRoot: false })) return;
    const markdown = renderSessionAuditMarkdown({
      meta,
      stepPrompts: state.steps,
      visibleTools: state.visibleTools,
      messages,
      externalToolFiles: state.writtenToolFiles,
      isFallback: false,
    });
    await fsp.writeFile(mainPath, markdown, 'utf8');
  }

  /** 按会话 ID 将异步落盘任务挂载到串行 Promise 链尾，防止并发覆写撕裂。 */
  private enqueueSessionWrite(sessionId: string, taskFn: () => Promise<void>): void {
    const prev = this.writeTails.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(() => taskFn())
      .catch((err: unknown) => {
        console.error(`[bots/readable-doc] 写入失败（${sessionId}）：${recordUtils.getErrorMessage(err)}`);
      });
    this.writeTails.set(sessionId, next);
    void next.finally(() => {
      if (this.writeTails.get(sessionId) === next) this.writeTails.delete(sessionId);
    });
  }
}
