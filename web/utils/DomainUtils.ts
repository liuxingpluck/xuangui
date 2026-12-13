/**
 * 积木 AI 前端业务领域辅助工具集（聚合机器人归属与选项、工具配对、思考强度与桌面提醒）。
 * 1. 多 Bot 协作归属与选项：解析会话节点的机器人流转链，构建模型与机器人下拉选项。
 * 2. 工具执行配对：幂等合并 `assistant.toolCalls` 与 `toolResult`，供对话流与工作区抽屉展示。
 * 3. 九档思考强度体系：规范化模型推理档位、解析默认次高档并按作用域持久化至 localStorage。
 * 4. 桌面闪烁提醒与执行模式：在失焦时闪烁任务栏/页签标题，读写 CLI 审核/自动执行模式偏好。
 * 5. 调用方：ChatStore、BotsChatView、WorkspacesView、ThinkingEffortSelect 及移动端共享组件。
 */
import * as approvalApi from '../core/ApiClient.ts';
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from './CommonUtils.ts';

//==========================================================
// 1. 多 Bot 归属链解析与模型/机器人下拉选项构建
//==========================================================

/** 归一化后的多 Bot 归属链与展示摘要结构。 */
export interface BotAttributionInfo {
  readonly chain: readonly string[]; /** 按流转先后去重排列的完整机器人 ID 协作链 */
  readonly origin: string;           /** 最初发起会话的来源机器人 ID */
  readonly current: string;          /** 当前正在负责执行的机器人 ID */
  readonly isMulti: boolean;         /** 是否发生过跨机器人转交协作（链长 >= 2） */
  readonly compactLabel: string;     /** 适合地图卡片底栏展示的紧凑标签文本 */
  readonly tooltip: string;          /** 悬停提示展示的完整流转说明文本 */
}

/** Ant Design Select 下拉选项条目结构。 */
export interface ModelSelectOption {
  readonly value: string; /** 选项唯一标识值 */
  readonly label: string; /** 选项可读展示文本 */
}

/**
 * 归一化提取会话节点的来源机器人、当前机器人与完整多 Bot 协作链条。
 * @param input 地图会话节点对象。
 * @returns 包含协作链、紧凑标签与悬停说明的归属信息。
 */
export function resolveBotAttribution(input: { readonly node: domainTypes.SessionMapNode }): BotAttributionInfo {
  // 1. 按来源 -> 经手历史 -> 当前 -> 兜底 botId 顺序去重拼装完整协作链
  const n = input.node;
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const cand of [n.originBotId, ...n.handledBotIds, n.currentBotId, n.botId]) {
    const clean = cand.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      chain.push(clean);
    }
  }


  // 2. 处理空链与单 Bot 场景的快速返回
  const first = chain[0];
  if (first === undefined) {
    return { chain: [], origin: '', current: '', isMulti: false, compactLabel: '', tooltip: '' };
  }
  if (chain.length === 1) {
    return { chain, origin: first, current: first, isMulti: false, compactLabel: first, tooltip: `处理机器人：${first}` };
  }


  // 3. 多 Bot 转交场景：组装来源/当前箭头紧凑标签与完整悬停轨迹
  const origin = n.originBotId.trim() || first;
  const current = n.currentBotId.trim() || chain[chain.length - 1] || origin;
  let compactLabel = `${origin} → ${current}`;
  if (chain.length > 2) compactLabel = `${origin} → ${current} (${String(chain.length)})`;
  return {
    chain, origin, current, isMulti: true, compactLabel,
    tooltip: `来源：${origin} ｜ 当前：${current} ｜ 轨迹：${chain.join(' → ')}`,
  };
}

/** 组装去重有序的模型下拉选择器选项列表。 */
export function buildModelSelectOptions(input: {
  readonly models: readonly types.ModelOptionItem[]; /** 服务端可用脱敏模型目录 */
  readonly preferredModel?: string;                  /** 可选当前优先置顶的选定模型标识 */
  readonly defaultModel?: string;                    /** 可选机器人默认配置模型标识 */
  readonly defaultOptionLabel?: string;              /** 可选空值默认项展示文案 */
}): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];
  const seen = new Set<string>();
  if (input.defaultOptionLabel?.trim()) options.push({ value: '', label: input.defaultOptionLabel.trim() });
  const add = (rawId: string | undefined): void => {
    const clean = rawId?.trim() ?? '';
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      options.push({ value: clean, label: clean });
    }
  };
  add(input.preferredModel);
  add(input.defaultModel);
  for (const item of input.models) add(item.id);
  return options;
}

/** 组装机器人下拉选择器选项列表（支持可选顶部默认空值项）。 */
export function buildBotSelectOptions(input: {
  readonly bots: readonly types.BotProfile[]; /** 全部可用机器人配置列表 */
  readonly defaultOptionLabel?: string;       /** 可选空值默认项展示文案 */
}): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];
  if (input.defaultOptionLabel?.trim()) options.push({ value: '', label: input.defaultOptionLabel.trim() });
  for (const bot of input.bots) options.push({ value: bot.id, label: `${bot.name} (${bot.id})` });
  return options;
}

//==========================================================
// 2. 会话工具调用与返回结果幂等配对
//==========================================================

/** 单会话多轮聊天流渲染条目结构（供工作区右侧多轮聊天面板逐轮展示）。 */
export interface SessionTurnDisplayItem {
  readonly id: string;                                  /** 稳定 React 渲染唯一键 */
  readonly role: 'user' | 'assistant' | 'toolResult';   /** 条目角色类型 */
  readonly text: string;                                /** 消息正文或工具输出文本 */
  readonly timestamp: number;                           /** 消息写入毫秒时间戳 */
  readonly pairedTools: readonly types.PairedToolExecution[]; /** 助手消息配对完成的可折叠工具执行清单 */
  readonly toolCallId?: string;                         /** 孤立工具返回关联的调用 ID */
  readonly thinkingEffort?: types.ThinkingEffort;       /** 可选该轮对话使用的思考强度档位 */
  readonly isError: boolean;                            /** 是否执行报错标记 */
}

/**
 * 将聊天流条目中的 assistant.toolCalls 与对应 toolResult 配对吸纳为折叠工具执行清单（幂等）。
 * 调用方：ChatStore 历史合并及 buildSessionTurnItems。
 * @param input 原始聊天流条目列表。
 * @returns 配对并剔除已吸纳 toolResult 后的聊天流列表。
 */
export function pairSessionTools(input: {
  readonly entries: readonly types.ChatStreamEntry[];
}): readonly types.ChatStreamEntry[] {
  // 1. 建立复合键（sessionId::toolCallId）与兜底单键的 toolResult 索引
  const byComposite = new Map<string, types.ChatStreamEntry>();
  const byCallId = new Map<string, types.ChatStreamEntry>();
  for (const item of input.entries) {
    const cid = item.toolCallId?.trim() ?? '';
    if (item.role !== 'toolResult' || cid.length === 0) continue;
    byComposite.set(`${item.sessionId}::${cid}`, item);
    byCallId.set(cid, item);
  }


  // 2. 遍历助手消息，将每个 toolCall 与返回结果关联并记录已吸纳条目 ID
  const consumed = new Set<string>();
  const paired = input.entries.map((entry) => {
    if (entry.role !== 'assistant' || !entry.toolCalls?.length) return entry;
    const prevById = new Map((entry.pairedTools ?? []).map((t) => [t.id, t]));
    const pairedTools: types.PairedToolExecution[] = entry.toolCalls.map((tc) => {
      const cid = tc.id.trim();
      let hit = byComposite.get(`${entry.sessionId}::${cid}`);
      if (hit === undefined && !entry.sessionId) hit = byCallId.get(cid);
      if (hit !== undefined) {
        consumed.add(hit.id);
        return {
          id: tc.id, name: tc.name, arguments: tc.arguments,
          resultText: hit.text, hasResult: true, isError: hit.isError === true,
        };
      }
      const prev = prevById.get(tc.id);
      if (prev?.hasResult) return prev;
      return { id: tc.id, name: tc.name, arguments: tc.arguments, hasResult: false, isError: false };
    });
    return { ...entry, pairedTools };
  });


  // 3. 过滤掉已被助手消息吸纳的独立 toolResult 条目
  if (consumed.size === 0) return paired;
  return paired.filter((e) => !(e.role === 'toolResult' && consumed.has(e.id)));
}

/** 将单会话完整 transcript 转换为按时间顺序排列的多轮展示条目。 */
export function buildSessionTurnItems(input: {
  readonly transcript: readonly types.SessionMessage[];
}): readonly SessionTurnDisplayItem[] {
  const rawEntries: types.ChatStreamEntry[] = input.transcript.map((m, idx) => ({
    id: `turn-${String(idx)}-${String(m.timestamp)}-${m.role}`, sessionId: '', role: m.role, text: m.text,
    timestamp: m.timestamp, toolCalls: m.toolCalls, toolCallId: m.toolCallId,
    thinkingEffort: m.thinkingEffort, isError: m.isError,
  }));
  const items: SessionTurnDisplayItem[] = [];
  for (const e of pairSessionTools({ entries: rawEntries })) {
    if (e.role === 'running-turn') continue;
    items.push({
      id: e.id, role: e.role, text: e.text, timestamp: e.timestamp, pairedTools: e.pairedTools ?? [],
      toolCallId: e.toolCallId, thinkingEffort: e.thinkingEffort, isError: e.isError === true,
    });
  }
  return items;
}

/** 从单会话完整 transcript 提取扁平化的全部配对工具执行清单（含孤立 toolResult 兜底）。 */
export function collectTranscriptPairedTools(input: {
  readonly transcript: readonly types.SessionMessage[];
}): readonly types.PairedToolExecution[] {
  const all: types.PairedToolExecution[] = [];
  let orphanIdx = 0;
  for (const item of buildSessionTurnItems(input)) {
    if (item.role === 'assistant' && item.pairedTools.length > 0) {
      all.push(...item.pairedTools);
    } else if (item.role === 'toolResult') {
      orphanIdx += 1;
      const displayId = item.toolCallId?.trim() || `orphan-result-${String(orphanIdx)}`;
      all.push({
        id: displayId, name: `工具返回 #${displayId}`, arguments: {},
        resultText: item.text, hasResult: true, isError: item.isError,
      });
    }
  }
  return all;
}

//==========================================================
// 3. 九档思考强度规整、模型探测与本地持久化
//==========================================================

/** 按作用域缓存用户所选思考强度的 localStorage 键名。 */
const THINKING_EFFORT_STORAGE_KEY = 'jimubots.web.thinkingEffortByScope';

/** 非 default 的具体思考强度档位有序列表（由浅至深）。 */
export const CONCRETE_THINKING_EFFORT_ORDER: readonly types.ThinkingEffort[] = [
  'none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
];

/** 含 default 在内的全部九档思考强度有序列表。 */
export const THINKING_EFFORT_ORDER: readonly types.ThinkingEffort[] = ['default', ...CONCRETE_THINKING_EFFORT_ORDER];

/** 单档思考强度的下拉选项、徽章与树行展示元数据。 */
export interface ThinkingEffortDisplayMeta {
  readonly optionLabel: string; /** 下拉选择器完整选项文案 */
  readonly badgeLabel: string;  /** 气泡头栏与元信息栏徽章文案 */
  readonly treeLabel: string;   /** 左侧对话树行尾极简短标签文案 */
  readonly description: string; /** 档位语义中文说明 */
}

/** 指定模型支持的推理思考强度规格查询结果。 */
export interface ModelReasoningSpec {
  readonly reasoningLevels: readonly types.ThinkingEffort[];        /** 规整去重后的模型真实支持档位列表 */
  readonly defaultReasoningLevel: types.ThinkingEffort | undefined; /** 解析后的默认推荐思考档位 */
  readonly matched: boolean;                                        /** 是否在模型目录中匹配到对应模型条目 */
}

/** 思考强度档位升序排序权重映射。 */
const EFFORT_RANK: Readonly<Record<types.ThinkingEffort, number>> = {
  default: 0, none: 1, off: 2, low: 3, medium: 4, high: 5, xhigh: 6, max: 7, ultra: 8,
};

/** 九档思考强度的完整中文化展示元数据字典。 */
export const THINKING_EFFORT_META_MAP: Readonly<Record<types.ThinkingEffort, ThinkingEffortDisplayMeta>> = {
  default: { optionLabel: '默认', badgeLabel: '', treeLabel: '', description: '跟随模型或后台任务默认策略' },
  none: { optionLabel: '关闭 (none)', badgeLabel: '思考: 关', treeLabel: '无思', description: '关闭额外推理，最快直出回复' },
  off: { optionLabel: '关闭 (off)', badgeLabel: '思考: 关', treeLabel: '无思', description: '关闭额外推理，最快直出回复' },
  low: { optionLabel: '低 (low)', badgeLabel: '思考: 低', treeLabel: '低思', description: '轻量思考，适合简单问答' },
  medium: { optionLabel: '中 (medium)', badgeLabel: '思考: 中', treeLabel: '中思', description: '均衡思考深度，适合日常开发' },
  high: { optionLabel: '高 (high)', badgeLabel: '思考: 高', treeLabel: '高思', description: '深度思考，适合复杂架构与排错' },
  xhigh: { optionLabel: '超高 (xhigh)', badgeLabel: '思考: 超高', treeLabel: '超高', description: '超高深度思考，适合深度定位' },
  max: { optionLabel: '极高 (max)', badgeLabel: '思考: 极高', treeLabel: 'Max', description: '极高推理预算，适合综合分析' },
  ultra: { optionLabel: '极限 (ultra)', badgeLabel: '思考: 极限', treeLabel: 'Ultra', description: '极限深度思考，最高推理预算' },
};

/** 合法思考强度（含 default）与具体档位集合。 */
const VALID_EFFORTS = new Set<string>(THINKING_EFFORT_ORDER);
const CONCRETE_EFFORTS = new Set<string>(CONCRETE_THINKING_EFFORT_ORDER);

/** 将未知输入规整为合法的 ThinkingEffort 枚举值。 */
export function normalizeThinkingEffort(input: { readonly value: unknown }): types.ThinkingEffort {
  const clean = typeof input.value === 'string' ? input.value.trim().toLowerCase() : '';
  return VALID_EFFORTS.has(clean) ? (clean as types.ThinkingEffort) : 'default';
}

/** 判断思考强度是否为非 default 的真实具体档位。 */
export function isConcreteThinkingEffort(input: { readonly effort: unknown }): boolean {
  return typeof input.effort === 'string' && CONCRETE_EFFORTS.has(input.effort.trim().toLowerCase());
}

/** 规整并去重升序排列模型真实支持的思考强度档位列表。 */
export function normalizeReasoningLevels(input: {
  readonly levels?: readonly string[];
}): readonly types.ThinkingEffort[] {
  if (!Array.isArray(input.levels) || input.levels.length === 0) return [];
  const seen = new Set<types.ThinkingEffort>();
  const valid: types.ThinkingEffort[] = [];
  for (const raw of input.levels) {
    const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!CONCRETE_EFFORTS.has(clean)) continue;
    const typed = clean as types.ThinkingEffort;
    if (!seen.has(typed)) {
      seen.add(typed);
      valid.push(typed);
    }
  }
  return valid.sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
}

/** 解析当前模型默认思考档位（优先合法 defaultLevel，否则回退次高档）。 */
export function resolveDefaultThinkingEffort(input: {
  readonly levels?: readonly string[];
  readonly defaultLevel?: string;
}): types.ThinkingEffort | undefined {
  const valid = normalizeReasoningLevels({ levels: input.levels });
  if (valid.length === 0) return undefined;
  const def = typeof input.defaultLevel === 'string' ? input.defaultLevel.trim().toLowerCase() : '';
  if (CONCRETE_EFFORTS.has(def) && valid.includes(def as types.ThinkingEffort)) return def as types.ThinkingEffort;
  return valid.length >= 2 ? valid[valid.length - 2] : valid[0];
}

/** 按模型标识从全量模型目录中查询当前模型支持的真实思考档位与默认次高档。 */
export function resolveModelReasoningSpec(input: {
  readonly models: readonly types.ModelOptionItem[];
  readonly modelId?: string;
}): ModelReasoningSpec {
  const clean = input.modelId?.trim() ?? '';
  if (clean.length === 0 || input.models.length === 0) {
    return { reasoningLevels: [], defaultReasoningLevel: undefined, matched: false };
  }
  const lower = clean.toLowerCase();
  const hit = input.models.find((m) => m.id.trim() === clean)
    ?? input.models.find((m) => m.id.trim().toLowerCase() === lower);
  if (hit === undefined) return { reasoningLevels: [], defaultReasoningLevel: undefined, matched: false };
  const levels = normalizeReasoningLevels({ levels: hit.reasoningLevels });
  return {
    reasoningLevels: levels,
    defaultReasoningLevel: resolveDefaultThinkingEffort({ levels, defaultLevel: hit.defaultReasoningLevel }),
    matched: true,
  };
}

/** 格式化思考强度完整下拉选项文案。 */
export function formatThinkingEffortLabel(input: { readonly effort: types.ThinkingEffort }): string {
  return THINKING_EFFORT_META_MAP[input.effort]?.optionLabel ?? THINKING_EFFORT_META_MAP.default.optionLabel;
}

/** 格式化思考强度气泡徽章短文案。 */
export function formatThinkingEffortBadgeLabel(input: { readonly effort: types.ThinkingEffort }): string {
  return THINKING_EFFORT_META_MAP[input.effort]?.badgeLabel ?? '';
}

/** 格式化思考强度左侧会话树极简短标签。 */
export function formatThinkingEffortTreeLabel(input: { readonly effort: types.ThinkingEffort }): string {
  return THINKING_EFFORT_META_MAP[input.effort]?.treeLabel ?? '';
}

/** 组合基础作用域与当前模型生成按模型隔离的持久化键。 */
export function buildScopedThinkingEffortKey(input: { readonly scopeKey: string; readonly modelId?: string }): string {
  const s = input.scopeKey.trim();
  if (s.length === 0) return '';
  const m = input.modelId?.trim() ?? '';
  return m.length > 0 ? `${s}:${m}` : s;
}

/** 从 localStorage 安全读取全部作用域思考强度映射字典。 */
function readAllSavedEfforts(): Record<string, types.ThinkingEffort> {
  const raw = commonUtils.readStorageJsonObject({ key: THINKING_EFFORT_STORAGE_KEY });
  if (raw === undefined) return {};
  const out: Record<string, types.ThinkingEffort> = {};
  for (const [k, v] of Object.entries(raw)) {
    const clean = k.trim();
    if (clean.length > 0 && !commonUtils.isReservedProtoKey({ key: k })) {
      out[clean] = normalizeThinkingEffort({ value: v });
    }
  }
  return out;
}

/** 从 localStorage 读取指定持久化键保存的具体思考强度（未记录或 default 返回 undefined）。 */
export function readSavedConcreteThinkingEffort(
  input: { readonly scopeKey: string },
): types.ThinkingEffort | undefined {
  const clean = input.scopeKey.trim();
  if (clean.length === 0) return undefined;
  const hit = readAllSavedEfforts()[clean];
  return hit !== undefined && hit !== 'default' ? hit : undefined;
}

/** 读取指定作用域持久化的思考强度（未记录回退 'default'）。 */
export function readSavedThinkingEffort(input: { readonly scopeKey: string }): types.ThinkingEffort {
  return readSavedConcreteThinkingEffort(input) ?? 'default';
}

/** 解析当前作用域与模型最终生效的具体思考强度（优先本地记忆，否则回落次高档）。 */
export function resolveEffectiveThinkingEffort(input: {
  readonly scopeKey: string;
  readonly modelId?: string;
  readonly levels?: readonly string[];
  readonly defaultLevel?: string;
}): types.ThinkingEffort | undefined {
  const valid = normalizeReasoningLevels({ levels: input.levels });
  if (valid.length === 0) return undefined;
  const fullScope = buildScopedThinkingEffortKey({ scopeKey: input.scopeKey, modelId: input.modelId });
  const saved = readSavedConcreteThinkingEffort({ scopeKey: fullScope });
  if (saved !== undefined && valid.includes(saved)) return saved;
  return resolveDefaultThinkingEffort({ levels: valid, defaultLevel: input.defaultLevel });
}

/** 将指定作用域选定的思考强度写入 localStorage 持久化保存。 */
export function saveThinkingEffort(input: { readonly scopeKey: string; readonly effort: types.ThinkingEffort }): void {
  const clean = input.scopeKey.trim();
  if (clean.length === 0 || commonUtils.isReservedProtoKey({ key: clean })) return;
  const normalized = normalizeThinkingEffort({ value: input.effort });
  if (normalized === 'default') return;
  commonUtils.writeStorageJson({
    key: THINKING_EFFORT_STORAGE_KEY, value: { ...readAllSavedEfforts(), [clean]: normalized },
  });
}

//==========================================================
// 4. 桌面任务栏/页签闪烁提醒与 CLI 执行模式偏好
//==========================================================

/** 对话 CLI 执行模式 localStorage 键名。 */
const EXECUTION_MODE_STORAGE_KEY = 'jb:chat:execution-mode';

/** 桌面任务栏原生闪烁提醒最小节流间隔（毫秒）。 */
const ATTENTION_THROTTLE_MS = 3_000;

/** 失焦浏览器页签标题闪烁切换周期（毫秒）。 */
const TITLE_BLINK_INTERVAL_MS = 900;

/** 上次触发原生桌面闪烁提醒的时间戳与标题闪烁运行态。 */
let lastFlashAt = 0;
let baseDocTitle = '';
let blinkTimerId: number | undefined;
let focusListenersBound = false;

/** 停止浏览器页签标题闪烁并恢复原始页面标题。 */
export function clearTitleAttentionFlash(): void {
  if (blinkTimerId !== undefined) {
    window.clearInterval(blinkTimerId);
    blinkTimerId = undefined;
  }
  if (typeof document !== 'undefined' && baseDocTitle.length > 0) document.title = baseDocTitle;
}

/** 绑定一次性窗口聚焦与可见性恢复监听，用户回到界面时立即停止标题闪烁。 */
function ensureFocusResetListeners(): void {
  if (focusListenersBound || typeof window === 'undefined' || typeof document === 'undefined') return;
  focusListenersBound = true;
  window.addEventListener('focus', clearTitleAttentionFlash);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) clearTitleAttentionFlash(); });
}

/** 在新消息到达或 CLI 命令待审核时触发任务栏闪烁与失焦页签标题闪烁提醒。 */
export function triggerNewMessageAttention(input: { readonly label: string; readonly forceFlash?: boolean }): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const now = Date.now();
  const isUnfocused = document.hidden || !document.hasFocus();
  if ((input.forceFlash === true || isUnfocused) && now - lastFlashAt >= ATTENTION_THROTTLE_MS) {
    lastFlashAt = now;
    void approvalApi.triggerShellAttention();
  }
  if (!isUnfocused) return;
  ensureFocusResetListeners();
  if (baseDocTitle.length === 0) baseDocTitle = document.title;
  clearTitleAttentionFlash();
  let showAlert = true;
  document.title = `【${input.label}】${baseDocTitle}`;
  blinkTimerId = window.setInterval(() => {
    showAlert = !showAlert;
    document.title = showAlert ? `【${input.label}】${baseDocTitle}` : baseDocTitle;
  }, TITLE_BLINK_INTERVAL_MS);
}

/** 读取本地缓存的对话 CLI 执行模式（默认安全审核确认模式 approve）。 */
export function readExecutionMode(): approvalApi.ExecutionMode {
  if (commonUtils.readStorageString({ key: EXECUTION_MODE_STORAGE_KEY }) === 'auto') return 'auto';
  return 'approve';
}

/** 持久化对话 CLI 执行模式至浏览器 localStorage。 */
export function writeExecutionMode(input: { readonly mode: approvalApi.ExecutionMode }): void {
  commonUtils.writeStorageString({ key: EXECUTION_MODE_STORAGE_KEY, value: input.mode });
}
