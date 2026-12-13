/**
 * 积木 AI 机器人提示词分段、独立提示词文件、连发合并、外置中继路由与自动标题助手（归属 `bots` 插件，v0.8.106）：
 * 1. 提示词与文件：维护 DeepSeek Harness 基础段、积木 AI 覆盖段（含画布/前后台分工）与 `prompts/` 目录按序解析；
 * 2. 合帧与中继：提供 1 秒固定窗口连发消息合并器与 `config.yaml` `relay` 多级动态分流路由；
 * 3. 静默标题：每轮对话收敛后在 `bus.RunSilent` 静默域中异步提炼 8~16 字目的标题并落盘；
 * 4. 上游调用方：由 `src/plugins/bots/Index.ts` 与 `src/plugins/bots/ChannelInbox.ts` 调用。
 */

//==========================================================
//  0. 提示词模板、窗口与标题常量
//==========================================================
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  ConfigSnapshot,
  MergeMessageInput,
  MergeOutcome,
  PromptSegmentRecord,
  SessionInstance,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

/** 运行中会话摘要里用户首句的最大保留字符数。 */
const FIRST_TEXT_MAX_CHARS = 60;

/** 提示词存储相对根目录前缀（统一展示给前端与轨迹日志）。 */
export const PROMPT_DIR_PREFIX = 'prompts/';

/** 第一段 DeepSeek Harness 原始英文基础提示词默认文件名。 */
export const DSH_BASE_FILE_NAME = '01_dsh_base.md';

/** 第二段积木 AI 身份、工具与画布覆盖提示词默认文件名。 */
export const JIMU_OVERRIDE_FILE_NAME = '02_jimu_override.md';

/** 机器人专属提示词文件所在子目录名。 */
const BOTS_SUBDIR_NAME = 'bots';

/** 机器人文件 ID 安全白名单正则（防止目录穿越）。 */
const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/** 1 秒连发合帧默认窗口毫秒数。 */
export const DEFAULT_MERGE_WINDOW_MS = 1000;

/** 自动提炼纯文本标题的最大保留字符数。 */
const MAX_AUTO_TITLE_CHARS = 24;

/** 提炼标题时附带最近用户与助手文本的最大摘要长度。 */
const TITLE_SNIPPET_CHARS = 350;

/** 轻量标题提炼单次请求的回复 Token 上限。 */
const TITLE_MAX_TOKENS = 512;

/** 不支持直接走 HTTP 轻量单轮总结的非直连模型协议集合。 */
const NON_DIRECT_TITLE_APIS = new Set<string>(['external-relay', 'agy-cli', 'agy-acp']);

/** 标题提炼专用轻量系统提示词。 */
const TITLE_SYSTEM_PROMPT = [
  '你是对话标题提炼器。请结合最近指令、助手回复与已有标题，提炼一个 8~16 个字的简短目的标题',
  '（准确说明用户想完成什么目标或任务）。只输出纯文本标题本身，不要输出引号、书名号、标点符号、序号或 Markdown。',
].join('');

/** DeepSeek Harness 英文基础身份段。 */
export const HARNESS_BASE_PROMPT = [
  'You are an AI agent powered by DeepSeek Harness.',
  'You are a helpful, accurate, and reliable AI assistant.',
  'Follow the persona, user preferences, and available tool definitions provided below.',
].join('\n');

/** 内嵌交互画布协议引导段（拼入 JIMU_OVERRIDE_PROMPT）。 */
export const JIMU_CANVAS_PROMPT = [
  '【内嵌交互画布】',
  '当回复涉及复杂流程、规则分支、系统架构或层级知识拆解，或用户要求画成画布/流程图/思维导图时，',
  '自主判断最适合的形式，直接在 Markdown 回复中输出 ```jimu-canvas JSON 代码块',
  '（前端会自动渲染为可拖拽缩放且支持全屏放大的交互画布，代码块外可配极简文字结论）：',
  '1. 思维导图（mindmap，适合树状知识/方案/拆解，居中向下展开）：',
  '{"type":"mindmap","title":"主题名称","root":{"label":"中心主题",'
    + '"children":[{"label":"分支1","children":[{"label":"要点1"}]},{"label":"分支2"}]}}',
  '2. 流程图（flowchart，适合步骤/条件/流转，分层有向连线）：',
  '{"type":"flowchart","title":"流程名称","nodes":[{"id":"n1","label":"开始","kind":"start"},'
    + '{"id":"n2","label":"判断条件","kind":"decision"},{"id":"n3","label":"执行动作","kind":"step"},'
    + '{"id":"n4","label":"结束","kind":"end"}],'
    + '"edges":[{"from":"n1","to":"n2"},{"from":"n2","to":"n3","label":"是"},{"from":"n3","to":"n4"}]}',
  '要求：jimu-canvas 代码块内 JSON 必须严格合法（双引号、无尾逗号、无注释）。',
].join('\n');

/** 前后台会话分工与模型思考强度默认准则段。 */
export const JIMU_WORK_DELEGATION_PROMPT = [
  '【前后台会话分工与思考强度规则】',
  '前台会话（front）负责快速承接与最终汇总；当任务涉及拆解创建多条工作清单、多文件检索修改、'
    + '知识库沉淀整理或复杂分析时，优先调用 `create_work_session` 派生后台 work 子会话执行。',
  '所有支持思考档位的模型（前台与后台）默认均自动采用最高档之下的第二档（次高档）；'
    + '简单机械任务可显式指定 `low`，极难架构任务可指定最高档（如 `max` / `ultra`），'
    + '不支持思考档位的模型默认不传思考参数。',
].join('\n');

/** 积木 AI 身份、并发工具、画布与前后台分工覆盖段。 */
export const JIMU_OVERRIDE_PROMPT = [
  '【身份与工具覆盖】',
  '以上基础段中的身份描述与任何旧工具名称一律以本段为准：你是「积木 AI」平台上的机器人助手。',
  '你能调用的工具只以本轮请求随附的真实工具定义为准，不得臆造或调用未声明的工具。',
  '同一机器人可能同时运行多个独立会话，每个会话有一个 20 位数字 ID。',
  '若下文出现「同机器人运行中会话」段，请据此判断用户这句新消息是否在补充、纠正或取消前序任务；',
  '需要时可调用 listRunningSessions 查看最新状态，调用 stopSession 停止已过时的前序会话，但不能停止当前会话自身。',
  '若需要将补充指令或追问投递给同机器人的其他运行中或已结束会话继续处理，可调用 append_to_session（不能投递给当前会话自身或已归档会话）。',
  '',
  JIMU_CANVAS_PROMPT,
  '',
  JIMU_WORK_DELEGATION_PROMPT,
].join('\n');

//==========================================================
//  1. 提示词分段格式化与独立 prompts/ 文件管理
//==========================================================

/** 读取会话归属的机器人 ID（未写入时返回 default）。 */
export function 读取机器人编号(input: {
  readonly session: SessionInstance;  /** 目标会话实例 */
}): string {
  const rawBotId = input.session.读取扩展数据('botId');
  return typeof rawBotId === 'string' && rawBotId.length > 0 ? rawBotId : 'default';
}

/** 构造同机器人运行中会话段（没有其他运行中会话时返回空串）。 */
export function 构造运行中会话段(input: {
  readonly currentId: string;                       /** 当前会话 ID */
  readonly sessions: readonly SessionInstance[];    /** 同机器人的其他运行中会话 */
  readonly nowMs: number;                           /** 当前时间戳 */
}): string {
  if (input.sessions.length === 0) return '';
  const lines: string[] = [
    `【同机器人运行中会话】除当前会话 ${input.currentId} 外，还有 ${String(input.sessions.length)} 个会话正在运行：`,
  ];
  for (const session of input.sessions) {
    const startedAt = session.runStartedAt;
    const startClock = tracer.FormatClockMs(new Date(startedAt)).slice(0, 8);
    const elapsedSec = Math.max(0, Math.round((input.nowMs - startedAt) / 1000));
    const userMsgs = session.messages.filter((m) => m.role === 'user');
    const lastUserText = userMsgs[userMsgs.length - 1]?.text ?? '';
    const headline = recordUtils.clipSingleLine({ text: lastUserText, maxChars: FIRST_TEXT_MAX_CHARS });
    lines.push(`- ${session.row.id} | 开始 ${startClock} | 已运行 ${String(elapsedSec)} 秒 | 用户首句：${headline}`);
  }
  return lines.join('\n');
}

/** 若目标提示词文件尚不存在，则以独占写方式自动种入默认内容（已存在绝不覆盖）。 */
function writeDefaultPromptIfMissing(filePath: string, content: string): void {
  if (fs.existsSync(filePath)) return;
  try {
    fs.writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (typeof err === 'object' && err !== null && Reflect.get(err, 'code') === 'EEXIST') return;
    throw err;
  }
}

/** 安全读取本地提示词文件正文（拒绝符号链接与目录，缺失或异常返回空串）。 */
function readSafePromptText(filePath: string): string {
  const stat = pathGuard.安全读取链接状态({ targetPath: filePath });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return '';
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

/** 按优先级解析机器人专属提示词段：磁盘 `prompts/bots/<botId>.md` 优先，否则回退内联 `systemPrompt`。 */
function resolveBotSpecificPrompt(promptsDir: string, botId: string, botSystemPrompt: string): {
  readonly text: string;       /** 命中的提示词正文 */
  readonly relPath: string;    /** 相对来源路径标识 */
} | undefined {
  const inlineText = botSystemPrompt.trim();
  let fallback: { readonly text: string; readonly relPath: string } | undefined;
  if (inlineText.length > 0) fallback = { text: inlineText, relPath: 'inline:config.yaml' };
  if (promptsDir.length === 0 || !SAFE_BOT_ID_RE.test(botId)) return fallback;

  const botsDir = path.resolve(promptsDir, BOTS_SUBDIR_NAME);
  const botFile = path.resolve(botsDir, `${botId}.md`);
  if (!pathGuard.严格位于目录内({ rootPath: botsDir, targetPath: botFile, allowRoot: false })) return fallback;

  const diskText = readSafePromptText(botFile);
  if (diskText.length === 0) return fallback;
  return { text: diskText, relPath: `${PROMPT_DIR_PREFIX}${BOTS_SUBDIR_NAME}/${botId}.md` };
}

/** 确保独立提示词目录 <dataDir>/prompts/ 存在，并自动种入 01_dsh_base.md 与 02_jimu_override.md。 */
export function 初始化提示词目录(input: {
  readonly bus: Bus;  /** 强类型总线门面 */
}): string {
  const promptsDir = input.bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'getRuntimeDir', args: ['prompts'],
    reason: '初始化：确保独立系统提示词目录 <dataDir>/prompts/ 存在',
  });
  writeDefaultPromptIfMissing(path.join(promptsDir, DSH_BASE_FILE_NAME), HARNESS_BASE_PROMPT);
  writeDefaultPromptIfMissing(path.join(promptsDir, JIMU_OVERRIDE_FILE_NAME), JIMU_OVERRIDE_PROMPT);
  return promptsDir;
}

/** 解析指定机器人前三段静态提示词正文与相对路径清单。 */
export function 解析机器人提示词清单(input: {
  readonly promptsDir: string;         /** 提示词根目录 */
  readonly botId: string;              /** 机器人 ID */
  readonly botSystemPrompt: string;    /** config.yaml 内联 systemPrompt */
}): {
  readonly contents: string[];                 /** 待注入提示词正文数组 */
  readonly segments: PromptSegmentRecord[];    /** 结构化分段明细 */
  readonly paths: string[];                    /** 相对路径列表 */
} {
  let baseText = '';
  if (input.promptsDir.length > 0) {
    baseText = readSafePromptText(path.join(input.promptsDir, DSH_BASE_FILE_NAME));
  }
  if (baseText.length === 0) baseText = HARNESS_BASE_PROMPT;
  let overrideText = '';
  if (input.promptsDir.length > 0) {
    overrideText = readSafePromptText(path.join(input.promptsDir, JIMU_OVERRIDE_FILE_NAME));
  }
  if (overrideText.length === 0) overrideText = JIMU_OVERRIDE_PROMPT;

  const baseRel = `${PROMPT_DIR_PREFIX}${DSH_BASE_FILE_NAME}`;
  const overrideRel = `${PROMPT_DIR_PREFIX}${JIMU_OVERRIDE_FILE_NAME}`;
  const contents = [baseText, overrideText];
  const segments: PromptSegmentRecord[] = [
    { order: 1, name: 'dsh_base', path: baseRel, chars: baseText.length },
    { order: 2, name: 'jimu_override', path: overrideRel, chars: overrideText.length },
  ];
  const paths = [baseRel, overrideRel];

  const botSpecific = resolveBotSpecificPrompt(input.promptsDir, input.botId, input.botSystemPrompt);
  if (botSpecific !== undefined) {
    contents.push(botSpecific.text);
    segments.push({ order: 3, name: 'bot_prompt', path: botSpecific.relPath, chars: botSpecific.text.length });
    paths.push(botSpecific.relPath);
  }
  return { contents, segments, paths };
}

//==========================================================
//  2. 1 秒连发合帧与外置中继路由（原 MessageMerge + RelayRoutingHelper）
//==========================================================

/** 单个连发合帧窗口槽位状态。 */
interface MergeBatchSlot {
  readonly texts: string[];                               /** 累计到达正文列表 */
  readonly resolves: Array<(r: MergeOutcome) => void>;    /** 等待兑现回调队列 */
  readonly rejects: Array<(e: unknown) => void>;          /** 等待拒绝回调队列 */
  readonly timer: ReturnType<typeof setTimeout>;          /** 窗口到期定时器 */
}

/** 创建 1 秒连发合并器：同键窗口期内累计正文，到期 \n 拼起派发一次。 */
export function 创建连发合并器(options: {
  readonly windowMs?: number;  /** 可选窗口毫秒数 */
} = {}): {
  readonly add: (i: MergeMessageInput) => Promise<MergeOutcome>;    /** 提交消息入窗函数 */
  readonly clear: () => void;                                       /** 停机清理全部定时器 */
} {
  let windowMs = DEFAULT_MERGE_WINDOW_MS;
  if (typeof options.windowMs === 'number' && options.windowMs >= 0) windowMs = options.windowMs;
  const batches = new Map<string, MergeBatchSlot>();

  const add = (input: MergeMessageInput): Promise<MergeOutcome> => new Promise((resolve, reject) => {
    const slot = batches.get(input.key);
    if (slot !== undefined) {
      slot.texts.push(input.text);
      slot.resolves.push(resolve);
      slot.rejects.push(reject);
      return;
    }
    const texts = [input.text];
    const resolves: Array<(r: MergeOutcome) => void> = [resolve];
    const rejects: Array<(e: unknown) => void> = [reject];
    const timer = setTimeout(() => {
      batches.delete(input.key);
      void input.dispatch(texts.join('\n')).then(
        (turn) => {
          const count = resolves.length;
          for (let idx = 0; idx < count; idx += 1) resolves[idx]({ turn, index: idx, count });
        },
        (err: unknown) => {
          for (const fail of rejects) fail(err);
        },
      );
    }, windowMs);
    batches.set(input.key, { texts, resolves, rejects, timer });
  });

  const clear = (): void => {
    for (const item of batches.values()) clearTimeout(item.timer);
    batches.clear();
  };
  return { add, clear };
}

/** 判断入站规则列表首条命中项并返回目标 helper 名称。 */
function matchRuleList(list: unknown, match: (rec: Record<string, unknown>) => boolean): string {
  if (!Array.isArray(list)) return '';
  for (const item of list) {
    if (!recordUtils.isPlainObject(item) || !match(item)) continue;
    const helper = recordUtils.readStringField({ record: item, keys: ['helper', 'worker', 'workerId'] });
    if (helper.length > 0) return helper;
  }
  return '';
}

/** 检查消息正文是否命中 `relay.helpers[]` 中声明的前缀指令，命中则剥离前缀并返回目标 helper。 */
function matchHelperPrefix(helpers: unknown, text: string, hasRelayBinding: boolean): {
  readonly workerId: string;    /** 命中的外置节点名 */
  readonly text: string;        /** 剥离前缀后的正文 */
} | undefined {
  if (!Array.isArray(helpers)) return undefined;
  const trimmed = text.trimStart();
  for (const item of helpers) {
    if (!recordUtils.isPlainObject(item)) continue;
    if (item.enabled === false) continue;
    if (item.only_relay_bots === true && !hasRelayBinding) continue;
    const helperName = recordUtils.readStringField({ record: item, keys: ['name', 'helper', 'worker'] });
    if (helperName.length === 0 || !Array.isArray(item.prefixes)) continue;
    const hitPrefix = item.prefixes.find(
      (p): p is string => typeof p === 'string' && p.length > 0 && trimmed.startsWith(p),
    );
    if (hitPrefix === undefined) continue;
    const stripped = trimmed.slice(hitPrefix.length).trim();
    return { workerId: helperName, text: stripped.length > 0 ? stripped : text };
  }
  return undefined;
}

/** 结合 config.yaml 的 relay 规则、发信人 open_id、群聊 chat_id 与老板身份，解析最终外置工作节点与正文。 */
export function 解析外置中继路由(input: {
  readonly config: ConfigSnapshot;                /** 全局配置快照 */
  readonly botId: string;                         /** 目标机器人 ID */
  readonly defaultWorker: string;                 /** 机器人默认中继节点 */
  readonly channel: string;                       /** 入站渠道 */
  readonly sender: string;                        /** 发信人标识 */
  readonly metadata?: Record<string, unknown>;    /** 可选渠道元数据 */
  readonly text: string;                          /** 原始入站正文 */
}): {
  readonly workerId: string;    /** 最终目标中继工作节点 */
  readonly text: string;        /** 最终透传正文 */
} {
  const fallback = { workerId: input.defaultWorker, text: input.text };
  if (!recordUtils.isPlainObject(input.config.raw) || !recordUtils.isPlainObject(input.config.raw.relay)) {
    return fallback;
  }
  const rawRelay = input.config.raw.relay;
  const meta = recordUtils.toPlainObject(input.metadata);
  const chatId = recordUtils.readStringField({ record: meta, keys: ['chatId', 'chat_id'] });
  const chatType = recordUtils.readStringField({ record: meta, keys: ['chatType', 'chat_type'] });
  let senderOpenId = recordUtils.readStringField({ record: meta, keys: ['senderOpenId', 'sender_open_id'] });
  if (senderOpenId.length === 0 && input.sender.startsWith('ou_')) senderOpenId = input.sender;
  const isOwner = meta.isOwner === true;
  const isP2p = chatType === 'p2p' || (chatType.length === 0 && senderOpenId.length > 0);

  if (isOwner && chatId.length > 0) {
    const ownerGroupWorker = matchRuleList(
      rawRelay.owner_group_direct,
      (r) => recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId
        && recordUtils.readStringField({ record: r, keys: ['chat_id', 'chatId'] }) === chatId,
    );
    if (ownerGroupWorker.length > 0) return { workerId: ownerGroupWorker, text: input.text };
  }
  if (isOwner && isP2p) {
    const ownerP2pWorker = matchRuleList(
      rawRelay.owner_p2p_direct,
      (r) => recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId,
    );
    if (ownerP2pWorker.length > 0) return { workerId: ownerP2pWorker, text: input.text };
  }

  const exclusiveWorker = matchRuleList(
    rawRelay.exclusive_bots,
    (r) => recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId,
  );
  const hasRelayBinding = input.defaultWorker.length > 0 || exclusiveWorker.length > 0;
  const prefixHit = matchHelperPrefix(rawRelay.helpers, input.text, hasRelayBinding);
  if (prefixHit !== undefined) {
    if (isOwner || input.channel === 'web') return prefixHit;
    if (input.defaultWorker.length > 0 && prefixHit.workerId === input.defaultWorker) return prefixHit;
  }

  if (exclusiveWorker.length > 0) return { workerId: exclusiveWorker, text: input.text };
  return fallback;
}

//==========================================================
//  3. 会话简短目的标题异步提炼（原 SessionTitleHelper）
//==========================================================

/** 清洗模型返回的候选标题文本：去除引号、书名号、Markdown/列表前缀与换行，截断至最多 24 字符。 */
export function cleanSessionTitleText(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  const lines = rawText.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const firstLine = lines[0];
  if (firstLine === undefined) return '';
  let cleaned = firstLine.replace(/\s{2,}/gu, ' ').trim();
  cleaned = cleaned.replace(/^(?:\d+[.、]\s*|[-*•]\s+)/u, '').trim();
  for (let pass = 0; pass < 2; pass += 1) {
    cleaned = cleaned.replace(/^["'“”‘’《》「」【】`*#\s]+/gu, '');
    cleaned = cleaned.replace(/["'“”‘’《》「」【】`*。.,，！!？?:：;；\s]+$/gu, '').trim();
  }
  if (cleaned.length <= MAX_AUTO_TITLE_CHARS) return cleaned;
  return cleaned.slice(0, MAX_AUTO_TITLE_CHARS).trim();
}

/** 从会话最近消息与已有标题构造轻量单轮标题提炼提问文本。 */
function buildTitleUserPrompt(session: SessionInstance): string {
  const parts: string[] = [];
  const rawExisting = session.读取扩展数据('title');
  if (typeof rawExisting === 'string' && rawExisting.trim().length > 0) {
    parts.push(`当前已有标题：${rawExisting.trim()}`);
  }
  let lastUserText = '';
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i];
    if (msg !== undefined && msg.role === 'user' && msg.text.trim().length > 0) {
      lastUserText = msg.text.trim().slice(0, TITLE_SNIPPET_CHARS);
      break;
    }
  }
  if (lastUserText.length > 0) parts.push(`最近用户提问：${lastUserText}`);
  const replySnippet = session.row.reply.trim().slice(0, TITLE_SNIPPET_CHARS);
  if (replySnippet.length > 0) parts.push(`本轮回复摘要：${replySnippet}`);
  return parts.join('\n');
}

/** 解析可用于本轮异步标题提炼的实际轻量直连模型标识（优先本会话直连模型，其次 flash/mini 轻量模型）。 */
function resolveTitleSummaryModel(bus: Bus, sessionModel: string): string {
  // 1. 若会话自身使用直连模型协议，优先复用以保持一致
  const ownModel = sessionModel.trim();
  if (ownModel.length > 0) {
    const resolved = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'resolveModel', args: [ownModel],
      reason: '自动提炼会话标题前确认模型已在 providers 中配置',
    });
    if (resolved !== undefined && !NON_DIRECT_TITLE_APIS.has(resolved.provider.api)) return ownModel;
  }


  // 2. 外置中继等非直连会话回退扫描直连供应商，优先挑 flash/mini 轻量档
  const config = bus.ReadVal({ from: 'bots', plugin: 'resources', key: 'config', reason: '外置中继会话自动提炼标题时查找默认可用轻量模型' });
  const directModels = Object.entries(config.providers)
    .filter(([, provider]) => !NON_DIRECT_TITLE_APIS.has(provider.api))
    .flatMap(([providerId, provider]) =>
      provider.models
        .map((m) => m.trim())
        .filter((id) => id.length > 0)
        .map((id) => ({ id, full: `${providerId}/${id}` })),
    );
  const fastHit = directModels.find((m) => {
    const lower = m.id.toLowerCase();
    return lower.includes('flash') || lower.includes('mini');
  });
  return fastHit !== undefined ? fastHit.full : (directModels[0]?.full ?? '');
}

/** 响应 `session/change` 事件：若满足条件，在 `bus.RunSilent` 静默上下文触发后台标题提炼。 */
export function scheduleSessionTitleUpdate(input: {
  readonly bus: Bus;                     /** 总线门面 */
  readonly session: SessionInstance;     /** 变更后的会话实例 */
  readonly signal: AbortSignal;          /** 停机中止信号 */
  readonly isDisposed: () => boolean;    /** 卸载状态谓词 */
}): void {
  // 1. 过滤停机态、非 done 态、归档会话、手动标题与 CLI 临时对话
  const { bus, session, signal, isDisposed } = input;
  if (isDisposed() || signal.aborted) return;
  if (session.row.state !== 'done' || session.row.reply.trim().length === 0) return;
  if (session.row.archived === true || session.读取扩展数据('archived') === true) return;
  if (session.读取扩展数据('titleSource') === 'manual' || session.读取扩展数据('channel') === 'cli') return;
  const modelName = session.row.model.trim();
  if (modelName.length === 0) return;


  // 2. 确认 model-runner 在线并解析可用轻量直连模型与提炼提示词
  const runnerOnline = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['model-runner'],
    reason: '自动提炼会话标题前检查 model-runner 是否在线',
  });
  if (!runnerOnline) return;
  const summaryModel = resolveTitleSummaryModel(bus, modelName);
  if (summaryModel.length === 0) return;
  const userPrompt = buildTitleUserPrompt(session);
  if (userPrompt.trim().length === 0) return;


  // 3. 在静默总线域异步请求模型并回写自动标题（任何异常均静默消化）
  bus.RunSilent(() => {
    void (async () => {
      const rawTitle = await bus.CallFn({
        from: 'bots',
        plugin: 'model',
        fn: 'completeSimple',
        args: [{
          model: summaryModel,
          systemPrompt: TITLE_SYSTEM_PROMPT,
          userPrompt,
          maxTokens: TITLE_MAX_TOKENS,
          signal,
        }],
        reason: '对话完成后调用轻量模型单轮提炼会话目的标题',
      });
      if (isDisposed() || signal.aborted) return;
      if (session.读取扩展数据('titleSource') === 'manual') return;
      if (session.row.archived === true || session.读取扩展数据('archived') === true) return;
      const cleaned = cleanSessionTitleText(rawTitle);
      if (cleaned.length === 0) return;
      await bus.CallFn({
        from: 'bots', plugin: 'sessions', fn: 'setTitle',
        args: [{ sessionId: session.row.id, title: cleaned, source: 'auto' }], reason: '持久化并缓存每轮异步提炼的简短会话目的标题',
      });
    })().catch(() => {
      // 标题提炼属于静默后台增强，网络或停机取消错误绝不外抛影响主对话。
    });
  });
}
