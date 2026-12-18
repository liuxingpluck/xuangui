/** 机器人提示词分段、独立提示词文件、外置中继路由与自动标题助手（归属 `bots` 插件）。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { ConfigSnapshot, PromptSegmentRecord, SessionInstance } from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 0. 提示词模板、窗口与标题常量 =======================================

const FIRST_TEXT_MAX_CHARS = 60;
export const PROMPT_DIR_PREFIX = 'prompts/';
export const DSH_BASE_FILE_NAME = '01_dsh_base.md';
export const JIMU_OVERRIDE_FILE_NAME = '02_jimu_override.md';
const BOTS_SUBDIR_NAME = 'bots';
const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;
const MAX_AUTO_TITLE_CORE_CHARS = 10;
const FALLBACK_SESSION_TITLE = '新对话任务';
const TITLE_SNIPPET_CHARS = 350;
const TITLE_MAX_TOKENS = 512;
const NON_DIRECT_TITLE_APIS = new Set<string>(['external-relay', 'agy-cli', 'agy-acp']);

const TITLE_SYSTEM_PROMPT = '你是对话标题提炼器。请结合最近指令、助手回复与已有标题，提炼一个简洁的目的标题'
  + '（不含标点最多 10 个字，准确说明用户想完成什么目标或任务）。只输出纯文本标题本身，不要输出引号、书名号、标点符号、序号或 Markdown。';

export const HARNESS_BASE_PROMPT = [
  'You are an AI agent powered by DeepSeek Harness.',
  'You are a helpful, accurate, and reliable AI assistant.',
  'Follow the persona, user preferences, and available tool definitions provided below.',
].join('\n');

export const JIMU_CANVAS_PROMPT = [
  '【主画布直出与交互导图】',
  '当用户处于「画布」模式，或要求画出思维导图、流程图、系统架构、层级知识拆解时：',
  '直接输出标准 ```jimu-canvas JSON 代码块——系统会自动把它直接展开并生长到主画布（大屏节点树）上，',
  '因此对话区只配 2~4 行极简结论即可，不要在聊天正文重复堆砌冗长文字列表，也不要说只能在对话里画。',
  '若需要维护持续推进的聚焦工作卡并在画布上长出子叶节点，请调用 focus_set 并传入 subtasks 子任务列表。',
  '1. 思维导图（mindmap，适合树状知识/方案/拆解，居中向下展开）：',
  '{"type":"mindmap","title":"主题名称","root":{"label":"中心主题",'
    + '"children":[{"label":"分支1","children":[{"label":"要点1"}]},{"label":"分支2"}]}}',
  '2. 流程图（flowchart，适合步骤/条件/流转，分层有向连线）：',
  '{"type":"flowchart","title":"流程名称","nodes":[{"id":"n1","label":"开始","kind":"start"},'
    + '{"id":"n2","label":"判断条件","kind":"decision"},{"id":"n3","label":"执行动作","kind":"step"},'
    + '{"id":"n4","label":"结束","kind":"end"}],'
    + '"edges":[{"from":"n1","to":"n2"},{"from":"n2","to":"n3","label":"是"},{"from":"n3","to":"n4"}]}',
  '要求：jimu-canvas 代码块内 JSON 必须严格合法（双引号、无尾逗号、无注释）。',
  '【商业因果因素与拼图思考闭环】',
  '1. 当在搜索调研、商业推演或复杂方案思考中提炼出关键因素/线索拼图时，主动调用 focus_set'
    + '（tags: ["因果模型", "拼图思考"]）将核心目标与因素拼图'
    + '（标明 causalRole：cause_pos +促进/增强、cause_neg -阻碍/调节、axiom 公理、gap ?待验拼图）'
    + '呈现在聚焦画布上供用户增删改；涉及正负反馈闭环回路（刘润式商业因果回路图）时，可输出 ```jimu-canvas 代码块：',
  '{"type":"causal","title":"...","nodes":[{"id":"n1","label":"核心变量","kind":"start"}],'
    + '"edges":[{"from":"n1","to":"n2","label":"+ 促进"},{"from":"n2","to":"n1","label":"- 调节"}]}',
  '2. 画布所有标题、摘要、标签与因素名严禁带 ** / # / ` 等 Markdown 符号。',
  '3. 上下文附带的《当前聚焦画布与商业因果/拼图因素》中，用户的增删改与批注为最新权威决策，'
    + '用户保留未删改的因素即代表默认认可。',
].join('\n');

export const JIMU_WORK_DELEGATION_PROMPT = [
  '【前后台会话分工与思考强度规则】',
  '日常连续对话默认复用同一个持续前台会话（front，单会话上下文承载上限 256K Token，逼近上限时系统自动平滑滚动新建并保留衔接）；',
  '前台会话负责快速承接与最终汇总；当任务涉及拆解创建多条工作清单、多文件检索修改、'
    + '知识库沉淀整理或复杂分析时，优先调用 `create_work_session` 派生后台 work 子会话执行。',
  '每次调用 `create_work_session` 时，务必显式传入清晰具体的 `title` 参数（8~10 字，准确说明该子会话要完成的目标），'
    + '确保工作区与会话树中的每条子会话均具备一目了然的标题。',
  '所有支持思考档位的模型（前台与后台）默认均自动采用最高档之下的第二档（次高档）；'
    + '简单机械任务可显式指定 `low`，极难架构任务可指定最高档（如 `max` / `ultra`），'
    + '不支持思考档位的模型默认不传思考参数。',
].join('\n');

export const JIMU_OVERRIDE_PROMPT = [
  '【身份与工具覆盖】',
  '以上基础段中的身份描述与任何旧工具名称一律以本段为准：你是「积木 AI」平台上的机器人助手。',
  '你能调用的工具只以本轮请求随附的真实工具定义为准，不得臆造或调用未声明的工具。',
  '同一机器人可能同时运行多个独立会话，每个会话有一个 20 位数字 ID。',
  '若下文出现「同机器人运行中会话」段，请据此判断用户这句新消息是否在补充、纠正或取消前序任务；',
  '需要时可调用 listRunningSessions 查看最新状态，调用 stopSession 停止已过时的前序会话，但不能停止当前会话自身。',
  '若需要将补充指令或追问投递给同机器人的其他运行中或已结束会话继续处理，可调用 append_to_session（不能投递给当前会话自身或已归档会话）。',
  '当需要查看或操控你当前运行的玄圭 AI 桌面端/手机端网页界面时，可调用 `xgai_ui`（clients/inspect/screenshot/click/mouse/type/key）；'
    + '截图保存后可配合 `read_file` 直接看图确认。',
  '【Windows 后台进程零弹窗铁律】在 Windows 启动常驻服务严禁裸调 Win32_Process.Create、裸 Start-Process 或 cmd /c start 弹黑框；'
    + '必须带 CREATE_NO_WINDOW (0x08000000) / windowsHide: true（如 pythonw.exe + Popen）静默后台运行并重定向日志。',
  '', JIMU_CANVAS_PROMPT, '', JIMU_WORK_DELEGATION_PROMPT,
].join('\n');


// ======================================= 1. 提示词分段格式化与独立 prompts/ 文件管理 =======================================

/** 读取会话归属的机器人 ID（未写入时返回 default）。 */
export function 读取机器人编号(input: { readonly session: SessionInstance /** 目标会话实例 */ }): string {
  const rawBotId = input.session.读取扩展数据('botId');
  return typeof rawBotId === 'string' && rawBotId.length > 0 ? rawBotId : 'default';
}

const MAX_FOCUS_CANVAS_SECTION_CHARS = 3_200;

const CAUSAL_ROLE_LABELS: Record<NonNullable<boardUtils.FocusSubtask['causalRole']>, string> = {
  root: '[果]',
  cause_pos: '[+促进因]',
  cause_neg: '[-阻碍因]',
  axiom: '[公理]',
  gap: '[?待验拼图]',
};

/** 递归检测子因素树是否包含人类批注或显式因果极性标注。 */
function hasSubtaskUserEditsOrCausal(subtasks: readonly boardUtils.FocusSubtask[]): boolean {
  for (const sub of subtasks) {
    if (typeof sub.userNote === 'string' && sub.userNote.trim().length > 0) return true;
    if (sub.causalRole !== undefined) return true;
    if (sub.children !== undefined && sub.children.length > 0 && hasSubtaskUserEditsOrCausal(sub.children)) {
      return true;
    }
  }
  return false;
}

/** 判断聚焦卡是否具备人类编辑批注或因果因素结构（用于过滤纯无批注轨迹卡）。 */
function hasUserEditsOrCausalFactors(card: boardUtils.FocusCard): boolean {
  if (card.source === 'user') return true;
  if (typeof card.userNote === 'string' && card.userNote.trim().length > 0) return true;
  return hasSubtaskUserEditsOrCausal(card.subtasks);
}

/** 递归渲染子因素树行列表（附带完成态、因果极性标签与人类批注）。 */
function appendFocusSubtaskLines(
  lines: string[], subtasks: readonly boardUtils.FocusSubtask[], depth: number,
): void {
  const indent = '  '.repeat(depth);
  for (const sub of subtasks) {
    const mark = sub.done ? '[x]' : '[ ]';
    let rolePrefix = '';
    if (sub.causalRole !== undefined) rolePrefix = `${CAUSAL_ROLE_LABELS[sub.causalRole]} `;
    let noteSuffix = '';
    if (typeof sub.userNote === 'string' && sub.userNote.trim().length > 0) {
      noteSuffix = `（✍️ 用户批注：${sub.userNote.trim()}）`;
    }
    lines.push(`${indent}- ${mark} ${rolePrefix}${sub.title}${noteSuffix}`);
    if (sub.children !== undefined && sub.children.length > 0) {
      appendFocusSubtaskLines(lines, sub.children, depth + 1);
    }
  }
}

/** 构造聚焦画布上下文段（仅含有效聚焦/因果/拼图卡，空画布或仅无批注轨迹卡返回空串，总长 <= 3200）。 */
export function 构造聚焦画布上下文段(board: boardUtils.FocusBoardState): string {
  const effectiveCards = board.activeCards.filter(
    (c) => !c.isOverflowBucket && (!boardUtils.isTraceFocusCard(c) || hasUserEditsOrCausalFactors(c)),
  );
  if (effectiveCards.length === 0) return '';

  const lines: string[] = [
    '## 当前聚焦画布与商业因果/拼图因素',
    '（以下为用户画布最新状态：用户的增删改与批注为最新权威决策；用户保留未删改的因素即代表默认认可。）',
  ];
  for (const card of effectiveCards) {
    const tagSuffix = card.tags.length > 0 ? ` [${card.tags.join('、')}]` : '';
    lines.push(`### ${card.title}${tagSuffix}`);
    const cleanSummary = card.summary.trim();
    if (cleanSummary.length > 0) lines.push(`摘要：${cleanSummary}`);
    if (typeof card.userNote === 'string' && card.userNote.trim().length > 0) {
      lines.push(`✍️ 用户批注：${card.userNote.trim()}`);
    }
    if (card.subtasks.length > 0) appendFocusSubtaskLines(lines, card.subtasks, 0);
  }
  const joined = lines.join('\n').trim();
  if (joined.length <= MAX_FOCUS_CANVAS_SECTION_CHARS) return joined;
  const suffix = '\n…（画布内容过长已截断，完整内容请调用 focus_set get 查看）';
  return `${joined.slice(0, MAX_FOCUS_CANVAS_SECTION_CHARS - suffix.length).trimEnd()}${suffix}`;
}

/** 构造同机器人运行中会话段（没有其他运行中会话时返回空串）。 */
export function 构造运行中会话段(input: {
  readonly currentId: string;                       /** 当前会话 ID */
  readonly sessions: readonly SessionInstance[];    /** 同机器人的其他运行中会话 */
  readonly nowMs: number;                           /** 当前时间戳 */
}): string {
  if (input.sessions.length === 0) return '';
  const lines = [`【同机器人运行中会话】除当前会话 ${input.currentId} 外，还有 ${String(input.sessions.length)} 个会话正在运行：`];
  for (const session of input.sessions) {
    const startedAt = session.runStartedAt;
    const startClock = tracer.FormatClockMs(new Date(startedAt)).slice(0, 8);
    const elapsedSec = Math.max(0, Math.round((input.nowMs - startedAt) / 1000));
    const userMsgs = session.messages.filter((m) => m.role === 'user');
    const rawLast = userMsgs[userMsgs.length - 1]?.text ?? '';
    const headline = recordUtils.clipSingleLine({ text: rawLast, maxChars: FIRST_TEXT_MAX_CHARS });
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
  try { return fs.readFileSync(filePath, 'utf8').trim(); } catch { return ''; }
}

/** 按优先级解析机器人专属提示词段：磁盘 `prompts/bots/<botId>.md` 优先，否则回退内联 `systemPrompt`。 */
function resolveBotSpecificPrompt(promptsDir: string, botId: string, botSystemPrompt: string) {
  const inlineText = botSystemPrompt.trim();
  let fallback: { readonly text: string; readonly relPath: string } | undefined;
  if (inlineText.length > 0) fallback = { text: inlineText, relPath: 'inline:config.yaml' };
  if (promptsDir.length === 0 || !SAFE_BOT_ID_RE.test(botId)) return fallback;
  const botsDir = path.resolve(promptsDir, BOTS_SUBDIR_NAME);
  const botFile = path.resolve(botsDir, `${botId}.md`);
  if (!pathGuard.严格位于目录内({ rootPath: botsDir, targetPath: botFile, allowRoot: false })) return fallback;
  const diskText = readSafePromptText(botFile);
  if (diskText.length > 0) return { text: diskText, relPath: `${PROMPT_DIR_PREFIX}${BOTS_SUBDIR_NAME}/${botId}.md` };
  return fallback;
}

/** 确保独立提示词目录 <dataDir>/prompts/ 存在，并自动种入 01_dsh_base.md 与 02_jimu_override.md。 */
export function 初始化提示词目录(input: { readonly bus: Bus /** 强类型总线门面 */ }): string {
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
  const loadOrFallback = (fileName: string, fallback: string): string => {
    if (input.promptsDir.length === 0) return fallback;
    return readSafePromptText(path.join(input.promptsDir, fileName)) || fallback;
  };
  const baseText = loadOrFallback(DSH_BASE_FILE_NAME, HARNESS_BASE_PROMPT);
  const overrideText = loadOrFallback(JIMU_OVERRIDE_FILE_NAME, JIMU_OVERRIDE_PROMPT);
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


// ======================================= 2. 外置中继路由 =======================================

/** 从对象读取候选字符串字段。 */
function str(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 判断入站规则列表首条命中项并返回目标 helper 名称。 */
function matchRuleList(list: unknown, match: (rec: Record<string, unknown>) => boolean): string {
  if (!Array.isArray(list)) return '';
  for (const item of list) {
    if (!recordUtils.isPlainObject(item) || !match(item)) continue;
    const helper = str(item, ['helper', 'worker', 'workerId']);
    if (helper.length > 0) return helper;
  }
  return '';
}

/** 检查消息正文是否命中 `relay.helpers[]` 中声明的前缀指令，命中则剥离前缀并返回目标 helper。 */
function matchHelperPrefix(helpers: unknown, text: string, hasRelayBinding: boolean) {
  if (!Array.isArray(helpers)) return undefined;
  const trimmed = text.trimStart();
  for (const item of helpers) {
    if (!recordUtils.isPlainObject(item) || item.enabled === false) continue;
    if (item.only_relay_bots === true && !hasRelayBinding) continue;
    const helperName = str(item, ['name', 'helper', 'worker']);
    if (helperName.length === 0 || !Array.isArray(item.prefixes)) continue;
    const hitPrefix = item.prefixes.find(
      (p): p is string => typeof p === 'string' && p.length > 0 && trimmed.startsWith(p),
    );
    if (hitPrefix === undefined) continue;
    return { workerId: helperName, text: trimmed.slice(hitPrefix.length).trim() || text };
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
}): { readonly workerId: string; readonly text: string } {
  const fallback = { workerId: input.defaultWorker, text: input.text };
  const rawCfg = input.config.raw;
  if (!recordUtils.isPlainObject(rawCfg) || !recordUtils.isPlainObject(rawCfg.relay)) return fallback;
  const rawRelay = rawCfg.relay;
  const meta = recordUtils.toPlainObject(input.metadata);
  const chatId = str(meta, ['chatId', 'chat_id']);
  const chatType = str(meta, ['chatType', 'chat_type']);
  let senderOpenId = str(meta, ['senderOpenId', 'sender_open_id']);
  if (senderOpenId.length === 0 && input.sender.startsWith('ou_')) senderOpenId = input.sender;
  const isOwner = meta.isOwner === true;
  const isP2p = chatType === 'p2p' || (chatType.length === 0 && senderOpenId.length > 0);
  const matchesBot = (r: Record<string, unknown>): boolean => str(r, ['bot', 'bot_id']) === input.botId;

  if (isOwner && chatId.length > 0) {
    const matchGrp = (r: Record<string, unknown>): boolean => matchesBot(r) && str(r, ['chat_id', 'chatId']) === chatId;
    const w = matchRuleList(rawRelay.owner_group_direct, matchGrp);
    if (w.length > 0) return { workerId: w, text: input.text };
  }
  if (isOwner && isP2p) {
    const w = matchRuleList(rawRelay.owner_p2p_direct, matchesBot);
    if (w.length > 0) return { workerId: w, text: input.text };
  }
  const exclusiveWorker = matchRuleList(rawRelay.exclusive_bots, matchesBot);
  const hasRelay = input.defaultWorker.length > 0 || exclusiveWorker.length > 0;
  const prefixHit = matchHelperPrefix(rawRelay.helpers, input.text, hasRelay);
  if (prefixHit !== undefined) {
    if (isOwner || input.channel === 'web') return prefixHit;
    if (input.defaultWorker.length > 0 && prefixHit.workerId === input.defaultWorker) return prefixHit;
  }
  return exclusiveWorker.length > 0 ? { workerId: exclusiveWorker, text: input.text } : fallback;
}


// ======================================= 3. 会话简短目的标题异步提炼（原 SessionTitleHelper） =======================================

/** 从首条原始用户消息快速提取可读临时标题（剥离合成前缀、说话人标签、@提及、Markdown、代码块与口语填充词）。 */
export function deriveProvisionalTitle(rawText: string): string {
  if (typeof rawText !== 'string') return FALLBACK_SESSION_TITLE;
  const withoutHeaders = boardUtils.stripLeadingSyntheticHeaders(rawText);
  if (withoutHeaders.length === 0) return FALLBACK_SESSION_TITLE;
  const withoutFences = withoutHeaders
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/```[^\n]*/gu, ' ');
  const lines = withoutFences.split(/\r?\n/u);
  let meaningfulLine = '';
  for (const rawLine of lines) {
    let line = rawLine.replace(/\[说话人\d+\]\s*[:：]?\s*/gu, ' ').trim();
    line = line.replace(/^(?:@\S+\s*)+/gu, '').trim();
    line = line.replace(/[*_`~#]+/gu, '').replace(/\s{2,}/gu, ' ').trim();
    line = boardUtils.stripLeadingOralFillers(line);
    if (line.length > 0) {
      meaningfulLine = line;
      break;
    }
  }
  if (meaningfulLine.length === 0) return FALLBACK_SESSION_TITLE;

  const clauses = meaningfulLine
    .split(/[。！？!?；;]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  let candidate = clauses[0] ?? meaningfulLine;
  if (candidate.length < 4 && clauses.length > 1) {
    candidate = clauses.slice(0, 2).join(' ');
  }
  const cleaned = cleanSessionTitleText(candidate);
  if (cleaned.length === 0) return FALLBACK_SESSION_TITLE;
  return boardUtils.clampTopicTitleNoPunct(cleaned, MAX_AUTO_TITLE_CORE_CHARS) || FALLBACK_SESSION_TITLE;
}

/** 清洗模型返回的候选标题文本：去除引号、书名号、Markdown/列表前缀与换行，按去标点 <= 10 核心字裁剪。 */
export function cleanSessionTitleText(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  const firstLine = rawText.split(/\r?\n/u).map((l) => l.trim()).find((l) => l.length > 0);
  if (firstLine === undefined) return '';
  let cleaned = firstLine.replace(/\s{2,}/gu, ' ').trim().replace(/^(?:\d+[.、]\s*|[-*•]\s+)/u, '').trim();
  for (let pass = 0; pass < 2; pass += 1) {
    cleaned = cleaned.replace(/^["'“”‘’《》「」【】`*#\s]+/gu, '')
      .replace(/["'“”‘’《》「」【】`*。.,，！!？?:：;；\s]+$/gu, '').trim();
  }
  return boardUtils.clampTopicTitleNoPunct(cleaned, MAX_AUTO_TITLE_CORE_CHARS);
}

/** 从会话最近消息与已有标题构造轻量单轮标题提炼提问文本。 */
function buildTitleUserPrompt(session: SessionInstance): string {
  const parts: string[] = [];
  const rawExisting = session.读取扩展数据('title');
  if (typeof rawExisting === 'string' && rawExisting.trim().length > 0) parts.push(`当前已有标题：${rawExisting.trim()}`);
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i];
    if (msg !== undefined && msg.role === 'user' && msg.text.trim().length > 0) {
      const cleanUserText = boardUtils.stripLeadingSyntheticHeaders(msg.text) || msg.text.trim();
      parts.push(`最近用户提问：${cleanUserText.slice(0, TITLE_SNIPPET_CHARS)}`);
      break;
    }
  }
  const replySnippet = session.row.reply.trim().slice(0, TITLE_SNIPPET_CHARS);
  if (replySnippet.length > 0) parts.push(`本轮回复摘要：${replySnippet}`);
  return parts.join('\n');
}

/** 判断给定模型标识是否可解析为直接 HTTP 供应商（非 ACP / CLI / 外置中继）。 */
function isDirectSummaryModel(bus: Bus, candidateModel: string): boolean {
  const clean = candidateModel.trim();
  if (clean.length === 0) return false;
  const resolved = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'resolveModel', args: [clean],
    reason: '自动提炼会话标题前确认模型属于直连非 ACP 供应商',
  });
  return resolved !== undefined && !NON_DIRECT_TITLE_APIS.has(resolved.provider.api);
}

/** 解析可用于本轮异步标题提炼的实际轻量直连模型标识（优先本会话直连模型、decision/default 模型，其次 flash/mini）。 */
function resolveTitleSummaryModel(bus: Bus, sessionModel: string): string {
  const ownModel = sessionModel.trim();
  if (ownModel.length > 0 && isDirectSummaryModel(bus, ownModel)) return ownModel;

  const config = bus.ReadVal({
    from: 'bots', plugin: 'resources', key: 'config', reason: '为非直连会话自动提炼标题时查找决策或默认直连模型',
  });
  const preferredModels = [config.raw.decision_model, config.raw.default_model];
  for (const preferred of preferredModels) {
    if (typeof preferred !== 'string') continue;
    const cleanPreferred = preferred.trim();
    if (cleanPreferred.length > 0 && isDirectSummaryModel(bus, cleanPreferred)) return cleanPreferred;
  }

  const directModels = Object.entries(config.providers)
    .filter(([, p]) => !NON_DIRECT_TITLE_APIS.has(p.api))
    .flatMap(([pid, p]) => p.models.map((m) => m.trim())
      .filter((id) => id.length > 0)
      .map((id) => ({ id, full: `${pid}/${id}` })));
  const fastHit = directModels.find((m) => m.id.toLowerCase().includes('flash') || m.id.toLowerCase().includes('mini'));
  return fastHit?.full ?? directModels[0]?.full ?? '';
}

/** 响应 `session/change` 事件：若满足条件，在 `bus.trace.RunSilent` 静默上下文触发后台标题提炼。 */
export function scheduleSessionTitleUpdate(input: {
  readonly bus: Bus;                     /** 总线门面 */
  readonly session: SessionInstance;     /** 变更后的会话实例 */
  readonly signal: AbortSignal;          /** 停机中止信号 */
  readonly isDisposed: () => boolean;    /** 卸载状态谓词 */
}): void {
  const { bus, session, signal, isDisposed } = input;
  if (isDisposed() || signal.aborted || session.row.state !== 'done' || session.row.reply.trim().length === 0) return;
  if (session.row.archived === true || session.读取扩展数据('archived') === true) return;
  if (session.读取扩展数据('sessionRole') === 'dispatcher') return;
  if (session.读取扩展数据('titleSource') === 'manual' || session.读取扩展数据('channel') === 'cli') return;
  const modelName = session.row.model.trim();
  if (modelName.length === 0) return;
  const runnerOnline = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['model-runner'],
    reason: '自动提炼会话标题前检查 model-runner 是否在线',
  });
  if (!runnerOnline) return;
  const summaryModel = resolveTitleSummaryModel(bus, modelName);
  const userPrompt = summaryModel.length > 0 ? buildTitleUserPrompt(session) : '';
  if (summaryModel.length === 0 || userPrompt.trim().length === 0) return;

  bus.trace.RunSilent(() => {
    void (async () => {
      const req = {
        model: summaryModel, systemPrompt: TITLE_SYSTEM_PROMPT, userPrompt, maxTokens: TITLE_MAX_TOKENS, signal,
      };
      const rawTitle = await bus.CallFn({
        from: 'bots', plugin: 'model', fn: 'completeSimple', args: [req],
        reason: '对话完成后调用轻量模型单轮提炼会话目的标题',
      });
      if (isDisposed() || signal.aborted || session.读取扩展数据('titleSource') === 'manual') return;
      if (session.row.archived === true || session.读取扩展数据('archived') === true) return;
      const cleaned = cleanSessionTitleText(rawTitle);
      if (cleaned.length === 0) return;
      await bus.CallFn({
        from: 'bots', plugin: 'sessions', fn: 'setTitle',
        args: [{ sessionId: session.row.id, title: cleaned, source: 'auto' }], reason: '持久化并缓存每轮异步提炼的简短会话目的标题',
      });
    })().catch(() => { /* 标题提炼异常静默消化 */ });
  });
}


// ======================================= 群协作的提示词与回传协议 =======================================

type GroupHistory = readonly { readonly role: string; readonly sender: string; readonly text: string }[];

/** 组装群成员所见的本轮协作指令与历史。 */
export function groupMemberPrompt(input: {
  room: { name: string; maxAiHops: number };    /** 群名称与轮数上限 */
  senderName: string;                           /** 发言人名称 */
  text: string;                                 /** 消息正文 */
  hop: number;                                  /** 当前轮数 */
  recentMessages: GroupHistory;                 /** 近期发言 */
}): string {
  const recentText = input.recentMessages.map((m) => `[${m.sender}]: ${m.text}`).join('\n');
  const headerLine = `【多AI群聊 · ${input.room.name} | 第 ${String(input.hop)}/${String(input.room.maxAiHops)} 轮`
    + ` | 发言人：${input.senderName}】`;
  return [
    headerLine,
    input.text, '',
    recentText.length > 0 ? `--- 近期群聊记录 ---\n${recentText}` : '',
    '--- 群协作规则 ---',
    '1. 如你有新观点、执行结果或对其他 AI 的补充指导，请直接回复；',
    '2. 若无新补充请只回复 [PASS] 保持安静，避免群内刷屏；',
    '3. 如需把讨论收敛到聚焦画布，可调用 focus_set 点亮本群 1~5 张工作卡。',
  ].filter((line) => line.length > 0).join('\n');
}


/** 组装群消息通知协议，回执只接受发往当前群的相对路径。 */
export function groupWebhookPayload(input: {
  groupId: string;                 /** 群编号 */
  sessionId: string;               /** 本次群消息的原始会话编号 */
  groupName: string;               /** 群名称 */
  memberId: string;                /** 成员编号 */
  memberName: string;              /** 成员名 */
  hop: number;                     /** 当前轮数 */
  maxAiHops: number;               /** 最大轮数 */
  sender: string;                  /** 发言人 */
  text: string;                    /** 消息正文 */
  recentMessages: GroupHistory;    /** 近期发言 */
}) {
  return {
    event: 'group.message', ...input,
    replyEndpoint: '/api/groups/' + encodeURIComponent(input.groupId) + '/member-reply',
  };
}
