/**
 * 积木 AI 前端业务领域辅助工具集（聚合机器人归属与选项、工具配对、思考强度与桌面提醒）。
 */
import * as approvalApi from '../core/ApiClient.ts';
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from './CommonUtils.ts';


// ======================================= 1. 多 Bot 归属链解析与模型/机器人下拉选项构建 =======================================

interface BotAttributionInfo {
  readonly chain: readonly string[]; readonly origin: string; readonly current: string;
  readonly isMulti: boolean; readonly compactLabel: string; readonly tooltip: string;
}
interface ModelSelectOption { readonly value: string; readonly label: string; }

/** 归一化提取会话节点的来源机器人、当前机器人与完整多 Bot 协作链条。 */
export function resolveBotAttribution(input: { readonly node: domainTypes.SessionMapNode }): BotAttributionInfo {
  const n = input.node;
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const cand of [n.originBotId, ...n.handledBotIds, n.currentBotId, n.botId]) {
    const clean = cand.trim();
    if (clean && !seen.has(clean)) { seen.add(clean); chain.push(clean); }
  }
  const first = chain[0];
  if (!first) return { chain: [], origin: '', current: '', isMulti: false, compactLabel: '', tooltip: '' };
  if (chain.length === 1) {
    return { chain, origin: first, current: first, isMulti: false, compactLabel: first, tooltip: `处理机器人：${first}` };
  }
  const origin = n.originBotId.trim() || first;
  const current = n.currentBotId.trim() || chain[chain.length - 1] || origin;
  let compactLabel = `${origin} → ${current}`;
  if (chain.length > 2) compactLabel = `${origin} → ${current} (${String(chain.length)})`;
  return {
    chain, origin, current, isMulti: true, compactLabel,
    tooltip: `来源：${origin} ｜ 当前：${current} ｜ 轨迹：${chain.join(' → ')}`,
  };
}

/** 组装去重有序的模型与机器人下拉选择器选项列表。 */
export function buildModelSelectOptions(input: {
  readonly models: readonly types.ModelOptionItem[]; readonly preferredModel?: string;
  readonly defaultModel?: string; readonly defaultOptionLabel?: string;
}): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];
  const seen = new Set<string>();
  if (input.defaultOptionLabel?.trim()) options.push({ value: '', label: input.defaultOptionLabel.trim() });
  const add = (rawId: string | undefined): void => {
    const clean = rawId?.trim() ?? '';
    if (clean && !seen.has(clean)) { seen.add(clean); options.push({ value: clean, label: clean }); }
  };
  add(input.preferredModel);
  add(input.defaultModel);
  for (const item of input.models) add(item.id);
  return options;
}

export function buildBotSelectOptions(input: {
  readonly bots: readonly types.BotProfile[]; readonly defaultOptionLabel?: string;
}): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];
  if (input.defaultOptionLabel?.trim()) options.push({ value: '', label: input.defaultOptionLabel.trim() });
  for (const bot of input.bots) options.push({ value: bot.id, label: `${bot.name} (${bot.id})` });
  return options;
}


// ======================================= 2. 会话工具调用与返回结果幂等配对 =======================================

export interface SessionTurnDisplayItem {
  readonly id: string; readonly role: 'user' | 'assistant' | 'toolResult'; readonly text: string;
  readonly timestamp: number; readonly pairedTools: readonly types.PairedToolExecution[];
  readonly toolCallId?: string; readonly thinkingEffort?: types.ThinkingEffort; readonly isError: boolean;
}

/** 将聊天流条目中的 assistant.toolCalls 与对应 toolResult 配对吸纳为折叠工具执行清单（幂等）。 */
export function pairSessionTools(input: {
  readonly entries: readonly types.ChatStreamEntry[];
}): readonly types.ChatStreamEntry[] {
  const byComposite = new Map<string, types.ChatStreamEntry>();
  const byCallId = new Map<string, types.ChatStreamEntry>();
  for (const item of input.entries) {
    const cid = item.toolCallId?.trim() ?? '';
    if (item.role !== 'toolResult' || !cid) continue;
    byComposite.set(`${item.sessionId}::${cid}`, item);
    byCallId.set(cid, item);
  }
  const consumed = new Set<string>();
  const paired = input.entries.map((entry) => {
    if (entry.role !== 'assistant' || !entry.toolCalls?.length) return entry;
    const prevById = new Map((entry.pairedTools ?? []).map((t) => [t.id, t]));
    const pairedTools: types.PairedToolExecution[] = entry.toolCalls.map((tc) => {
      const cid = tc.id.trim();
      let hit = byComposite.get(`${entry.sessionId}::${cid}`);
      if (!hit && !entry.sessionId) hit = byCallId.get(cid);
      if (hit) {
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
  return pairSessionTools({ entries: rawEntries }).flatMap((e) => {
    if (e.role === 'running-turn') return [];
    return [{
      id: e.id, role: e.role, text: e.text, timestamp: e.timestamp, pairedTools: e.pairedTools ?? [],
      toolCallId: e.toolCallId, thinkingEffort: e.thinkingEffort, isError: e.isError === true,
    }];
  });
}


// ======================================= 3. 九档思考强度规整、模型探测与本地持久化 =======================================

const THINKING_EFFORT_STORAGE_KEY = 'jimubots.web.thinkingEffortByScope';
const CONCRETE_THINKING_EFFORT_ORDER: readonly types.ThinkingEffort[] = [
  'none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
];
const THINKING_EFFORT_ORDER: readonly types.ThinkingEffort[] = ['default', ...CONCRETE_THINKING_EFFORT_ORDER];
const EFFORT_RANK: Readonly<Record<types.ThinkingEffort, number>> = {
  default: 0, none: 1, off: 2, low: 3, medium: 4, high: 5, xhigh: 6, max: 7, ultra: 8,
};
interface ThinkingEffortDisplayMeta {
  readonly optionLabel: string; readonly badgeLabel: string; readonly treeLabel: string; readonly description: string;
}
interface ModelReasoningSpec {
  readonly reasoningLevels: readonly types.ThinkingEffort[];
  readonly defaultReasoningLevel: types.ThinkingEffort | undefined; readonly matched: boolean;
}
const THINKING_EFFORT_META_MAP: Readonly<Record<types.ThinkingEffort, ThinkingEffortDisplayMeta>> = {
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
const VALID_EFFORTS = new Set<string>(THINKING_EFFORT_ORDER);
const CONCRETE_EFFORTS = new Set<string>(CONCRETE_THINKING_EFFORT_ORDER);

/** 规整与判定思考强度枚举。 */
export function normalizeThinkingEffort(input: { readonly value: unknown }): types.ThinkingEffort {
  const clean = typeof input.value === 'string' ? input.value.trim().toLowerCase() : '';
  return VALID_EFFORTS.has(clean) ? (clean as types.ThinkingEffort) : 'default';
}
export const isConcreteThinkingEffort = (input: { readonly effort: unknown }): boolean =>
  typeof input.effort === 'string' && CONCRETE_EFFORTS.has(input.effort.trim().toLowerCase());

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
    if (!seen.has(typed)) { seen.add(typed); valid.push(typed); }
  }
  return valid.sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
}

/** 解析当前模型默认思考档位（优先合法 defaultLevel，否则回退次高档）。 */
export function resolveDefaultThinkingEffort(input: {
  readonly levels?: readonly string[]; readonly defaultLevel?: string;
}): types.ThinkingEffort | undefined {
  const valid = normalizeReasoningLevels({ levels: input.levels });
  if (valid.length === 0) return undefined;
  const def = typeof input.defaultLevel === 'string' ? input.defaultLevel.trim().toLowerCase() : '';
  if (CONCRETE_EFFORTS.has(def) && valid.includes(def as types.ThinkingEffort)) return def as types.ThinkingEffort;
  return valid.length >= 2 ? valid[valid.length - 2] : valid[0];
}

/** 按模型标识从全量模型目录中查询当前模型支持的真实思考档位与默认次高档。 */
export function resolveModelReasoningSpec(input: {
  readonly models: readonly types.ModelOptionItem[]; readonly modelId?: string;
}): ModelReasoningSpec {
  const clean = input.modelId?.trim() ?? '';
  if (!clean || input.models.length === 0) {
    return { reasoningLevels: [], defaultReasoningLevel: undefined, matched: false };
  }
  const lower = clean.toLowerCase();
  const hit = input.models.find((m) => m.id.trim() === clean)
    ?? input.models.find((m) => m.id.trim().toLowerCase() === lower);
  if (!hit) return { reasoningLevels: [], defaultReasoningLevel: undefined, matched: false };
  const levels = normalizeReasoningLevels({ levels: hit.reasoningLevels });
  return {
    reasoningLevels: levels,
    defaultReasoningLevel: resolveDefaultThinkingEffort({ levels, defaultLevel: hit.defaultReasoningLevel }),
    matched: true,
  };
}

/** 格式化思考强度下拉选项、徽章与树行短文案。 */
export const formatThinkingEffortLabel = (input: { readonly effort: types.ThinkingEffort }): string =>
  THINKING_EFFORT_META_MAP[input.effort]?.optionLabel ?? THINKING_EFFORT_META_MAP.default.optionLabel;
export const formatThinkingEffortBadgeLabel = (input: { readonly effort: types.ThinkingEffort }): string =>
  THINKING_EFFORT_META_MAP[input.effort]?.badgeLabel ?? '';
export const formatThinkingEffortTreeLabel = (input: { readonly effort: types.ThinkingEffort }): string =>
  THINKING_EFFORT_META_MAP[input.effort]?.treeLabel ?? '';

/** 按模型隔离的思考强度持久化读写与有效档位解析。 */
export function buildScopedThinkingEffortKey(input: { readonly scopeKey: string; readonly modelId?: string }): string {
  const s = input.scopeKey.trim();
  if (!s) return '';
  const m = input.modelId?.trim() ?? '';
  return m ? `${s}:${m}` : s;
}
function readAllSavedEfforts(): Record<string, types.ThinkingEffort> {
  const raw = commonUtils.readStorageJsonObject({ key: THINKING_EFFORT_STORAGE_KEY });
  if (!raw) return {};
  const out: Record<string, types.ThinkingEffort> = {};
  for (const [k, v] of Object.entries(raw)) {
    const clean = k.trim();
    if (clean && !commonUtils.isReservedProtoKey({ key: k })) out[clean] = normalizeThinkingEffort({ value: v });
  }
  return out;
}
export function readSavedConcreteThinkingEffort(
  input: { readonly scopeKey: string },
): types.ThinkingEffort | undefined {
  const clean = input.scopeKey.trim();
  if (!clean) return undefined;
  const hit = readAllSavedEfforts()[clean];
  return hit && hit !== 'default' ? hit : undefined;
}
export function resolveEffectiveThinkingEffort(input: {
  readonly scopeKey: string; readonly modelId?: string;
  readonly levels?: readonly string[]; readonly defaultLevel?: string;
}): types.ThinkingEffort | undefined {
  const valid = normalizeReasoningLevels({ levels: input.levels });
  if (valid.length === 0) return undefined;
  const fullScope = buildScopedThinkingEffortKey({ scopeKey: input.scopeKey, modelId: input.modelId });
  const saved = readSavedConcreteThinkingEffort({ scopeKey: fullScope });
  if (saved && valid.includes(saved)) return saved;
  return resolveDefaultThinkingEffort({ levels: valid, defaultLevel: input.defaultLevel });
}
export function saveThinkingEffort(input: { readonly scopeKey: string; readonly effort: types.ThinkingEffort }): void {
  const clean = input.scopeKey.trim();
  if (!clean || commonUtils.isReservedProtoKey({ key: clean })) return;
  const normalized = normalizeThinkingEffort({ value: input.effort });
  if (normalized === 'default') return;
  commonUtils.writeStorageJson({
    key: THINKING_EFFORT_STORAGE_KEY, value: { ...readAllSavedEfforts(), [clean]: normalized },
  });
}


// ======================================= 4. 桌面任务栏/页签闪烁提醒与 CLI 执行模式偏好 =======================================

const EXECUTION_MODE_STORAGE_KEY = 'jb:chat:execution-mode';
const ATTENTION_THROTTLE_MS = 3_000;
const TITLE_BLINK_INTERVAL_MS = 900;
let lastFlashAt = 0;
let baseDocTitle = '';
let blinkTimerId: number | undefined;
let focusListenersBound = false;

/** 停止浏览器页签标题闪烁并恢复原始页面标题。 */
export function clearTitleAttentionFlash(): void {
  if (blinkTimerId !== undefined) { window.clearInterval(blinkTimerId); blinkTimerId = undefined; }
  if (typeof document !== 'undefined' && baseDocTitle) document.title = baseDocTitle;
}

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
  if (!baseDocTitle) baseDocTitle = document.title;
  clearTitleAttentionFlash();
  let showAlert = true;
  document.title = `【${input.label}】${baseDocTitle}`;
  blinkTimerId = window.setInterval(() => {
    showAlert = !showAlert;
    document.title = showAlert ? `【${input.label}】${baseDocTitle}` : baseDocTitle;
  }, TITLE_BLINK_INTERVAL_MS);
}

/** 读写本地缓存的对话 CLI 执行模式（默认安全审核确认模式 approve）。 */
export const readExecutionMode = (): approvalApi.ExecutionMode =>
  (commonUtils.readStorageString({ key: EXECUTION_MODE_STORAGE_KEY }) === 'auto' ? 'auto' : 'approve');
export const writeExecutionMode = (input: { readonly mode: approvalApi.ExecutionMode }): void =>
  commonUtils.writeStorageString({ key: EXECUTION_MODE_STORAGE_KEY, value: input.mode });
