/**
 * 积木 AI 对话区共享 Hook 与聚焦画布数据/HTTP/辅助模块（FocusStageHelpers）：
 * 1. useChatLiveAndUnread：模块级引用计数单例 EventSource('./api/chat/events') 维护未读红点与任务栏闪烁；
 * 2. FocusBoardState 规整、GET/PATCH ./api/focus/:botId 客户端与摘要/标签/徽章/引用知识纯函数；
 * 3. useFocusBoardState：聚焦舞台（FocusStagePane）与 6 卡位翼展画布（ChatWingCanvasLayer）共用实时同步 Hook；
 * 4. 调用方：BotsChatView.tsx、FocusStagePane.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import * as i18nStore from '../../i18n/I18nStore.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as checklistStoreMod from '../../stores/ChecklistStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';

//==========================================================
//  0. 类型契约、置顶默认、Q版动态头像与本地存储辅助工具
//==========================================================

/** 各机器人未读消息数映射的 localStorage 持久化键名。 */
const UNREAD_STORAGE_KEY = 'jb:chat:unreadCounts:v1';
/** 左侧对话列表置顶机器人 ID 列表本地持久化键名（首次未配置默认置顶萧何）。 */
export const PINNED_CHATS_STORAGE_KEY = 'jb:chat:pinnedIds:v1';
/** 置顶列表变更自定义 DOM 事件名（供左侧全局语音默认目标实时联动）。 */
export const PINNED_CHANGED_EVENT = 'jb:chat:pinned-changed';
/** 后端 AI 通过 `ui_control` 下发的前端全界面实时控制自定义事件名。 */
export const UI_COMMAND_EVENT = 'jb:ui-command';

/** 预置 8 套 Q 版动态机器人 GIF 头像清单。 */
export const PRESET_BOT_AVATARS: readonly {
  readonly id: string;      /** 头像样式标识 */
  readonly label: string;   /** 中文人设标签 */
  readonly url: string;     /** 相对静态资源路径 */
}[] = [
  { id: 'commander', label: '严肃指挥官', url: './avatars/qbot-commander.gif' },
  { id: 'glam', label: '魅力萌系', url: './avatars/qbot-glam.gif' },
  { id: 'general', label: '铁血将军', url: './avatars/qbot-general.gif' },
  { id: 'scholar', label: '科普学者', url: './avatars/qbot-scholar.gif' },
  { id: 'helper', label: '暖心助手', url: './avatars/qbot-helper.gif' },
  { id: 'geek', label: '赛博极客', url: './avatars/qbot-geek.gif' },
  { id: 'friend', label: '友邻伙伴', url: './avatars/qbot-friend.gif' },
  { id: 'group', label: '群聊协作', url: './avatars/qbot-group.gif' },
];

/** AI 下发的前端全界面实时控制指令结构。 */
export interface UiControlCommandPayload {
  readonly nav?: types.ActiveNavTab;
  readonly botId?: string;
  readonly workspaceView?: 'chat' | 'focus';
  readonly sidebarCollapsed?: boolean;
  readonly dockCollapsed?: boolean;
  readonly openCardId?: string;
  readonly openKnowledgeId?: string;
  readonly canvasZoom?: number | 'in' | 'out' | 'fit' | 'reset';
  readonly centerCardId?: string;
  readonly centerTitle?: string;
  readonly settingsCategory?: string;
  readonly checklistStatus?: 'all' | 'todo' | 'done';
  readonly checklistSearch?: string;
  readonly knowledgeQuery?: string;
  readonly theme?: types.ThemeMode;
  readonly at?: number;
}

/** 读取置顶机器人 ID 列表（首次未设置时默认置顶 `xiaohe` 萧何）。 */
export function readPinnedBotIds(): readonly string[] {
  if (typeof window === 'undefined') return ['xiaohe'];
  try {
    const raw = window.localStorage.getItem(PINNED_CHATS_STORAGE_KEY);
    if (raw === null) return ['xiaohe'];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return ['xiaohe'];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim().length > 0 && !out.includes(item.trim())) {
        out.push(item.trim());
      }
    }
    return out;
  } catch {
    return ['xiaohe'];
  }
}

/** 写入置顶机器人 ID 列表并广播变更事件（供全局语音默认目标即时感知）。 */
export function savePinnedBotIds(ids: readonly string[]): void {
  writeStorageJson(PINNED_CHATS_STORAGE_KEY, ids);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PINNED_CHANGED_EVENT, { detail: ids }));
  }
}

/** 按机器人配置或身份特征解析默认/自定义 Q 版动态 GIF 头像路径。 */
export function resolveBotAvatarUrl(bot?: {
  readonly id?: string; readonly name?: string; readonly avatar?: string; readonly parentBotId?: string;
}, isGroup?: boolean): string {
  const custom = typeof bot?.avatar === 'string' ? bot.avatar.trim() : '';
  if (custom.length > 0) return custom;
  if (isGroup === true) return './avatars/qbot-group.gif';
  const id = (bot?.id ?? '').trim().toLowerCase();
  const name = (bot?.name ?? '').trim();
  if (id === 'xiaohe' || name.includes('萧何')) return './avatars/qbot-commander.gif';
  if (id.includes('周小灵') || name.includes('周小灵')) return './avatars/qbot-glam.gif';
  if (id === 'hanxin' || name.includes('韩信')) return './avatars/qbot-general.gif';
  if (id === 'zhangliang' || name.includes('张良')) return './avatars/qbot-scholar.gif';
  if (id.includes('grok') || id.includes('qoder')) return './avatars/qbot-geek.gif';
  if (id.includes('_grp_') || name.includes('群')) return './avatars/qbot-group.gif';
  if ((bot?.parentBotId ?? '').trim().length > 0) return './avatars/qbot-friend.gif';
  return './avatars/qbot-helper.gif';
}

/** 单张聚焦工作卡内的子任务结构。 */
export interface FocusSubtaskItem {
  /** 子任务唯一标识。 */
  readonly id: string;
  /** 子任务展示标题。 */
  readonly title: string;
  /** 是否已勾选完成。 */
  readonly done: boolean;
}

/** 单张聚焦工作卡片完整数据结构（对齐后端 FocusBoardUtils）。 */
export interface FocusCardItem {
  /** 聚焦卡片唯一标识。 */
  readonly id: string;
  /** 聚焦工作卡标题。 */
  readonly title: string;
  /** 卡片核心要点与背景说明（Markdown 文本）。 */
  readonly summary: string;
  /** 是否为超载归并生成的「混杂」溢出桶卡片。 */
  readonly isOverflowBucket: boolean;
  /** 关联的工作清单条目 ID（未绑定时为空串）。 */
  readonly checklistItemId: string;
  /** 卡片内嵌推进子任务列表。 */
  readonly subtasks: readonly FocusSubtaskItem[];
  /** 显式关联的知识库文档 ID 列表。 */
  readonly knowledgeIds: readonly string[];
  /** 卡片主题标签列表。 */
  readonly tags: readonly string[];
  /** 卡片来源（AI 自动聚焦或用户手动创建）。 */
  readonly source: 'ai' | 'user';
  /** 最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** 单个机器人的聚焦画布完整快照状态。 */
export interface FocusBoardState {
  /** 归属机器人唯一标识。 */
  readonly botId: string;
  /** 当前点亮展示在聚焦画布上的活跃工作卡列表。 */
  readonly activeCards: readonly FocusCardItem[];
  /** 已取消聚焦并收纳至左侧悬浮池的隐藏工作卡列表。 */
  readonly hiddenCards: readonly FocusCardItem[];
  /** 是否触发了聚焦主题超载提醒标志。 */
  readonly overloadWarning: boolean;
  /** 聚焦超载横幅提示文案。 */
  readonly overloadMessage: string;
  /** 聚焦画布快照最近更新毫秒时间戳。 */
  readonly updatedAt: number;
  /** 最近触发本次聚焦更新的对话轮次会话 ID。 */
  readonly turnSessionId: string;
}

/** 当前画布选中的聚焦工作卡轻量引用（同步至对话输入区与 AI 提示上下文）。 */
export interface FocusedCardRef {
  /** 选中聚焦工作卡唯一标识。 */
  readonly id: string;
  /** 选中聚焦工作卡标题。 */
  readonly title: string;
  /** 绑定的工作清单条目 ID（未绑定时为空串）。 */
  readonly checklistItemId: string;
}

/** 安全读取并解析 localStorage JSON（失败返回 null）。 */
export function readStorageJson(key: string): unknown {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw && raw.trim() ? JSON.parse(raw) : null;
  } catch { return null; }
}

/** 安全写入 JSON 到 localStorage（忽略受限存储异常）。 */
export function writeStorageJson(key: string, val: unknown): void {
  try { window.localStorage.setItem(key, JSON.stringify(val)); } catch { /* 忽略受限存储 */ }
}

//==========================================================
//  1. 单例实时聊天 SSE、未读红点与任务栏闪烁提醒 Hook
//==========================================================

/** 模块级共享未读状态订阅者集合与单例 SSE 连接引用。 */
const unreadSubscribers = new Set<() => void>();
let sharedUnreadMap: Record<string, number> = readSavedUnreadMap();
let sharedEventSource: EventSource | null = null;
let sharedListenersBound = false;
let latestLoadBotsFn: ((opts?: { readonly silent?: boolean }) => Promise<string>) | null = null;

/** 从 localStorage 安全读取各会话未读数映射（过滤原型链保留键与非正数值）。 */
function readSavedUnreadMap(): Record<string, number> {
  const parsed = readStorageJson(UNREAD_STORAGE_KEY);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const safeKey = k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
    if (safeKey && typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = Math.trunc(v);
  }
  return out;
}

/** 同步浏览器标题栏未读总数 `(N)`（失焦且仍有未读时保留背景闪烁提示）。 */
function syncDocumentTitle(): void {
  if (typeof document === 'undefined') return;
  let total = 0;
  for (const c of Object.values(sharedUnreadMap)) if (c > 0) total += c;
  if (total > 0 && (document.hidden || !document.hasFocus())) return;
  const base = `${i18nStore.translate('brand.name')} · ${i18nStore.translate('common.chat')}`;
  document.title = total > 0 ? `(${String(total)}) ${base}` : base;
}

/** 更新共享未读状态、持久化并通知所有订阅侧栏重绘。 */
function commitUnreadMap(updater: (prev: Record<string, number>) => Record<string, number>): void {
  const next = updater(sharedUnreadMap);
  if (next === sharedUnreadMap) return;
  sharedUnreadMap = next; writeStorageJson(UNREAD_STORAGE_KEY, next); syncDocumentTitle();
  unreadSubscribers.forEach((fn) => fn());
}

/** 将指定会话的未读红点计数清零并同步更新标题。 */
function markReadShared(botId: string): void {
  const clean = botId.trim();
  if (clean.length === 0) return;
  commitUnreadMap((prev) => {
    if ((prev[clean] ?? 0) <= 0) return prev;
    const next: Record<string, number> = { ...prev }; delete next[clean]; return next;});
}

/** 执行服务端通过 `ui_command` SSE 推来的全界面实时控制指令。 */
function dispatchUiControlCommand(rec: Record<string, unknown>): void {
  const cmd = rec as UiControlCommandPayload;
  if (cmd.theme === 'dark-tech' || cmd.theme === 'light') {
    uiStoreMod.useUiStore.getState().setTheme({ theme: cmd.theme });
  }
  if (typeof cmd.settingsCategory === 'string' && cmd.settingsCategory.trim().length > 0) {
    try { window.sessionStorage.setItem('jb:settings:jumpCategory', cmd.settingsCategory.trim()); } catch { /* 忽略 */ }
  }
  if (
    cmd.nav === 'bots' || cmd.nav === 'workspace' || cmd.nav === 'checklist'
    || cmd.nav === 'knowledge' || cmd.nav === 'settings'
  ) {
    uiStoreMod.useUiStore.getState().setActiveNav({ nav: cmd.nav });
  }
  if (typeof cmd.botId === 'string' && cmd.botId.trim().length > 0) {
    chatStoreMod.switchActiveBot({ botId: cmd.botId.trim() });
  }
  if (cmd.workspaceView === 'chat' || cmd.workspaceView === 'focus') {
    mapStoreMod.useMapStore.getState().setWorkspaceView({ view: cmd.workspaceView });
  }
  if (cmd.checklistStatus === 'all' || cmd.checklistStatus === 'todo' || cmd.checklistStatus === 'done') {
    checklistStoreMod.useChecklistStore.getState().setStatusFilter({ status: cmd.checklistStatus });
  }
  if (typeof cmd.checklistSearch === 'string') {
    checklistStoreMod.useChecklistStore.getState().setSearchKeyword({ keyword: cmd.checklistSearch });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<UiControlCommandPayload>(UI_COMMAND_EVENT, { detail: cmd }));
  }
}

/** 统一分发聊天 SSE 事件（新消息刷新与未读提醒、正在输入快照与变更、AI 全界面操控）。 */
function handleChatSseEvent(kind: 'message' | 'snapshot' | 'changed' | 'ui_command', ev: Event): void {
  let parsed: unknown;
  try { parsed = JSON.parse((ev as MessageEvent<string>).data); } catch { parsed = null; }
  const rec = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  if (kind === 'ui_command') {
    if (rec !== null) dispatchUiControlCommand(rec);
    return;
  }
  if (kind === 'message') {
    const targetBotId = rec ? asTrimStr(rec.botId) : '';
    if (latestLoadBotsFn !== null) void latestLoadBotsFn({ silent: true });
    const activeId = botStoreMod.useBotStore.getState().selectedBotId;
    const isFocused = !document.hidden && document.hasFocus() && targetBotId === activeId;
    if (activeId.length > 0 && (targetBotId.length === 0 || targetBotId === activeId)) {
      void chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeId, silent: true });
    }
    if (targetBotId.length > 0 && !isFocused) {
      commitUnreadMap((prev) => ({ ...prev, [targetBotId]: (prev[targetBotId] ?? 0) + 1 }));
      domainUtils.triggerNewMessageAttention({ label: '新消息', forceFlash: true });
    }
    return;
  }
  if (rec === null) return;
  if (kind === 'snapshot') {
    chatStoreMod.useChatStore.getState().setTypingSnapshot({
      snapshot: rec as Record<string, readonly chatStoreMod.ChatTypingMember[]>,});
  } else if (typeof rec.botId === 'string' && Array.isArray(rec.members)) {
    chatStoreMod.useChatStore.getState().setTypingMembers({
      botId: rec.botId, members: rec.members as readonly chatStoreMod.ChatTypingMember[],});
  }
}

/** 聊天 SSE 频道事件名与处理函数绑定表。 */
const SSE_HANDLERS: readonly (readonly [string, EventListener])[] = [
  ['message_created', (ev) => handleChatSseEvent('message', ev)],
  ['typing_snapshot', (ev) => handleChatSseEvent('snapshot', ev)],
  ['typing_changed', (ev) => handleChatSseEvent('changed', ev)],
  ['ui_command', (ev) => handleChatSseEvent('ui_command', ev)],
];

/** 窗口切回前台或获得焦点时停止标题闪烁、清零当前会话未读并刷新真实 `(N)` 标题。 */
function handleWindowFocusOrVisible(): void {
  if (document.hidden) return;
  domainUtils.clearTitleAttentionFlash();
  const curId = botStoreMod.useBotStore.getState().selectedBotId;
  if (curId.length > 0) markReadShared(curId);
  syncDocumentTitle();
}

/** 向共享未读池注册订阅者，引用计数管理单例 SSE 与全局事件监听器。 */
function subscribeSharedUnread(listener: () => void): () => void {
  unreadSubscribers.add(listener);
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (!sharedListenersBound) {
      sharedListenersBound = true;
      window.addEventListener('focus', handleWindowFocusOrVisible);
      document.addEventListener('visibilitychange', handleWindowFocusOrVisible);
    }
    if (sharedEventSource === null && typeof window.EventSource === 'function') {
      sharedEventSource = new window.EventSource('./api/chat/events');
      SSE_HANDLERS.forEach(([ev, fn]) => sharedEventSource?.addEventListener(ev, fn));
    }
  }
  return () => {
    unreadSubscribers.delete(listener);
    if (unreadSubscribers.size > 0) return;
    if (sharedEventSource !== null) {
      SSE_HANDLERS.forEach(([ev, fn]) => sharedEventSource?.removeEventListener(ev, fn));
      sharedEventSource.close(); sharedEventSource = null;
    }
    if (sharedListenersBound && typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.removeEventListener('focus', handleWindowFocusOrVisible);
      document.removeEventListener('visibilitychange', handleWindowFocusOrVisible);
      sharedListenersBound = false;
    }
  };
}

/** 挂载实时消息 SSE、未读红点计数、自动已读与任务栏闪烁提醒 Hook。 */
export function useChatLiveAndUnread(
  loadBots: (opts?: { readonly silent?: boolean }) => Promise<string>, selectedBotId: string,
): { readonly unreadByBotId: Record<string, number>; readonly markRead: (botId: string) => void } {
  const unreadByBotId = react.useSyncExternalStore(subscribeSharedUnread, () => sharedUnreadMap, () => sharedUnreadMap);
  react.useEffect(() => { latestLoadBotsFn = loadBots; }, [loadBots]);
  react.useEffect(() => {
    if (selectedBotId.length > 0 && typeof document !== 'undefined' && !document.hidden) markReadShared(selectedBotId);
    syncDocumentTitle();
  }, [selectedBotId]);
  return { unreadByBotId, markRead: react.useCallback((botId: string): void => markReadShared(botId), []) };
}

//==========================================================
//  2. 聚焦画布 HTTP 客户端、规整函数与共享同步 Hook
//==========================================================

/** 构造指定机器人的空聚焦画布初始快照。 */
export const createEmptyFocusBoard = (botId: string): FocusBoardState => ({
  botId: botId.trim(), activeCards: [], hiddenCards: [], overloadWarning: false, overloadMessage: '',
  updatedAt: 0, turnSessionId: '',
});
/** 安全提取去首尾空白的字符串字段。 */
const asTrimStr = (val: unknown): string => (typeof val === 'string' ? val.trim() : '');
/** 安全提取有限数值字段（非法值回退 0）。 */
const asFiniteNum = (val: unknown): number => {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return 0;
};

/** 规整服务端返回的单张聚焦卡片对象。 */
function normalizeFocusCard(raw: unknown): FocusCardItem | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const title = asTrimStr(rec.title);
  const id = asTrimStr(rec.id);
  if (title.length === 0 || id.length === 0) return undefined;
  const subtasks: FocusSubtaskItem[] = [];
  if (Array.isArray(rec.subtasks)) {
    (rec.subtasks as readonly unknown[]).forEach((sub, idx) => {
      if (sub === null || typeof sub !== 'object') return;
      const sr = sub as Record<string, unknown>;
      const st = asTrimStr(sr.title);
      if (st) subtasks.push({ id: asTrimStr(sr.id) || `sub_${String(idx + 1)}`, title: st, done: sr.done === true });
    });
  }
  const knowledgeIds: string[] = [];
  if (Array.isArray(rec.knowledgeIds)) {
    (rec.knowledgeIds as readonly unknown[]).forEach((k) => {
      const ck = asTrimStr(k); if (ck && !knowledgeIds.includes(ck)) knowledgeIds.push(ck);
    });
  }
  return {
    id, title, summary: typeof rec.summary === 'string' ? rec.summary : '',
    isOverflowBucket: rec.isOverflowBucket === true || title === '混杂',
    checklistItemId: asTrimStr(rec.checklistItemId), subtasks, knowledgeIds,
    tags: commonUtils.normalizeTagList({ raw: rec.tags }),
    source: rec.source === 'user' ? 'user' : 'ai', updatedAt: asFiniteNum(rec.updatedAt),
  };
}

/** 规整服务端返回的聚焦画布完整快照。 */
function normalizeFocusBoard(raw: unknown, fallbackBotId: string): FocusBoardState {
  if (raw === null || typeof raw !== 'object') return createEmptyFocusBoard(fallbackBotId);
  const rec = raw as Record<string, unknown>;
  const parseCards = (arr: unknown): FocusCardItem[] => {
    if (!Array.isArray(arr)) return [];
    return arr.map(normalizeFocusCard).filter((c): c is FocusCardItem => c !== undefined);
  };
  return {
    botId: asTrimStr(rec.botId) || fallbackBotId.trim(),
    activeCards: parseCards(rec.activeCards), hiddenCards: parseCards(rec.hiddenCards),
    overloadWarning: rec.overloadWarning === true, overloadMessage: asTrimStr(rec.overloadMessage),
    updatedAt: asFiniteNum(rec.updatedAt), turnSessionId: asTrimStr(rec.turnSessionId),
  };
}

/** 拉取或更新指定机器人的聚焦画布状态（GET/PATCH ./api/focus/:botId）。 */
async function requestFocusBoard(botId: string, opts: {
  readonly method?: 'PATCH'; readonly body?: Readonly<Record<string, unknown>>;
  readonly reason: string; readonly silent?: boolean;
}): Promise<FocusBoardState> {
  const cleanId = botId.trim();
  if (cleanId.length === 0) return createEmptyFocusBoard('');
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly board?: unknown }>({
    path: `./api/focus/${encodeURIComponent(cleanId)}`, method: opts.method, body: opts.body,
    reason: opts.reason, silent: opts.silent === true,});
  return normalizeFocusBoard(res.board, cleanId);
}

/** 将逗号/顿号/空白分隔的标签输入文本解析并去重归一化。 */
export const parseTagInputText = (raw: string): readonly string[] =>
  commonUtils.normalizeTagList({ raw: raw.split(/[,，、\s]+/u) });

/** 按主键不可变替换数组中的目标条目。 */
export function replaceItemById<T extends { readonly id: string }>(
  list: readonly T[], id: string, next: T,
): readonly T[] {
  return list.map((item) => (item.id === id ? next : item));
}

/** 按显式引用的知识 ID 顺序解析存在的知识节点对象列表。 */
export function resolveReferencedKnowledgeNodes(
  knowledgeIds: readonly string[], knowledgeById: ReadonlyMap<string, domainTypes.ThinkingNodeItem>,
): readonly domainTypes.ThinkingNodeItem[] {
  const out: domainTypes.ThinkingNodeItem[] = [];
  for (const kid of knowledgeIds) { const hit = knowledgeById.get(kid); if (hit) out.push(hit); }
  return out;
}

/** 解析聚焦工作卡顶部类型徽章文案与色调。 */
export function getFocusCardBadge(card: FocusCardItem): {
  readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn';
} {
  if (card.isOverflowBucket) return { label: '混杂收口', tone: 'warn' };
  return card.source === 'user' ? { label: '手动聚焦', tone: 'cyan' } : { label: 'AI 聚焦', tone: 'accent' };
}

/** 解析引用知识节点在抽屉顶栏中的类别徽章文案与色调。 */
export function getFocusNodeBadgeMeta(node: domainTypes.ThinkingNodeItem): {
  readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn' | 'ok';
} {
  if (node.mandatory || node.nodeType === 'constraint') return { label: '强约束', tone: 'warn' };
  if (node.nodeType === 'execution') return { label: '执行推进', tone: 'ok' };
  if (node.nodeType === 'knowledge') return { label: '知识沉淀', tone: 'cyan' };
  if (node.nodeType === 'tool') return { label: '工具档案', tone: 'cyan' };
  return { label: '核心主题', tone: 'accent' };
}

/** 从 Markdown 摘要中提炼最多 maxLines 条单行纯文本要点供聚焦卡片预览。 */
export function extractCleanSummaryPoints(summary: string, maxLines: number): readonly string[] {
  const points: string[] = [];
  for (const rawLine of summary.replace(/```[\s\S]*?```/gu, '\n').split(/\r?\n/u)) {
    if (points.length >= maxLines) break;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || /^[-|:\s]+$/u.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^#+\s*/u, '').replace(/^>\s*/u, '').replace(/^[-*+]\s+/u, '').replace(/^\d+\.\s+/u, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/gu, '').replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/[`*_~]+/gu, '').replace(/\|/gu, ' · ').replace(/\s+/gu, ' ').trim();
    if (cleaned.length >= 2) points.push(cleaned.length > 92 ? `${cleaned.slice(0, 91)}…` : cleaned);
  }
  return points;
}

/** 构造发送给后端的当前聚焦工作卡上下文提示前缀。 */
export function buildFocusedCardPromptPrefix(input: { readonly card: FocusedCardRef }): string {
  const listId = input.card.checklistItemId || input.card.id;
  return `[当前画布聚焦工作卡：${input.card.title}（清单ID：${listId}）`
    + '｜若本句内容与该清单偏离，请温和提醒老板是否需要切换到别的工作清单或先确认清楚]\n';
}


//==========================================================
//  3. 聚焦画布共享状态与实时 SSE 同步 Hook
//==========================================================

/** AI 通过工具或 API 下发的聚焦画布实时视口缩放与居中指令。 */
export interface FocusViewportEvent {
  /** 目标机器人或会话画布作用域 ID。 */
  readonly scopeId: string;
  /** 可选目标缩放倍率（0.45~1.6）。 */
  readonly zoom?: number;
  /** 可选相对缩放或自适应动作。 */
  readonly zoomAction?: 'in' | 'out' | 'fit' | 'reset';
  /** 可选需要居中聚焦的目标卡片 ID。 */
  readonly centerCardId?: string;
  /** 可选按标题模糊匹配居中的目标卡片标题。 */
  readonly centerTitle?: string;
  /** 派发毫秒时间戳。 */
  readonly at: number;
}

/** 统一管理聚焦画布数据拉取、SSE 实时同步、忙碌锁、卡片操作与右侧抽屉选中状态。 */
export function useFocusBoardState(input: {
  readonly botId: string; readonly focusedCardId?: string;
  readonly silentErrors?: boolean; readonly notifyToast?: boolean;
  readonly onSelectFocusedCard?: (card: FocusedCardRef | null) => void;
  readonly onViewportCommand?: (cmd: FocusViewportEvent) => void;
}) {
  // 1. 维护画布快照、关联知识/清单缓存、忙碌锁集合与右侧抽屉选中态
  const { message: antdMsg } = antd.App.useApp();
  const [board, setBoard] = react.useState<FocusBoardState>(() => createEmptyFocusBoard(input.botId));
  const [knowledgeNodes, setKnowledgeNodes] = react.useState<readonly domainTypes.ThinkingNodeItem[]>([]);
  const [checklistItems, setChecklistItems] = react.useState<readonly domainTypes.ChecklistItem[]>([]);
  const [loading, setLoading] = react.useState<boolean>(false);
  const [loadError, setLoadError] = react.useState<string>('');
  const [busyKeys, setBusyKeys] = react.useState<ReadonlySet<string>>(() => new Set());
  const [drawerSel, setDrawerSel] = react.useState({ cardId: '', knowledgeId: '' });
  const loadSeqRef = react.useRef<number>(0);
  const activeBotIdRef = react.useRef<string>(input.botId);
  activeBotIdRef.current = input.botId;
  const onViewportRef = react.useRef(input.onViewportCommand);
  onViewportRef.current = input.onViewportCommand;


  // 2. 并行拉取画布/清单/思考图数据并挂载零 CPU SSE 实时同步

  const loadStageData = react.useCallback(async (opts?: { readonly silent?: boolean }): Promise<void> => {
    const cleanId = input.botId.trim();
    if (cleanId.length === 0) {
      setBoard(createEmptyFocusBoard('')); setKnowledgeNodes([]); setChecklistItems([]); return;
    }
    const mySeq = ++loadSeqRef.current;
    const isSilent = opts?.silent === true || input.silentErrors === true;
    if (!isSilent) setLoading(true);
    setLoadError('');
    try {
      const [nextBoard, checklistRes, graphRes] = await Promise.all([
        requestFocusBoard(cleanId, { reason: '拉取机器人聚焦画布状态', silent: isSilent }),
        apiClient.fetchChecklistItems({ status: 'all', silent: isSilent }),
        apiClient.fetchThinkingGraph({ botId: cleanId, silent: true }),]);
      if (mySeq !== loadSeqRef.current) return;
      setBoard(nextBoard); setChecklistItems(checklistRes.items); setKnowledgeNodes(graphRes.nodes);
    } catch (err: unknown) {
      if (mySeq !== loadSeqRef.current || input.silentErrors) return;
      setLoadError(commonUtils.extractErrorMessage({ err, fallback: '拉取聚焦画布状态失败' }));
    } finally { if (mySeq === loadSeqRef.current) setLoading(false); }
  }, [input.botId, input.silentErrors]);

  react.useEffect(() => {
    setDrawerSel({ cardId: '', knowledgeId: '' }); void loadStageData({ silent: input.silentErrors });
  }, [loadStageData, input.silentErrors]);

  // 挂载零 CPU 聚焦画布 SSE 订阅，卸载时即时关闭连接
  react.useEffect(() => {
    const cleanId = input.botId.trim();
    if (cleanId.length === 0 || typeof EventSource === 'undefined') return undefined;
    const es = new EventSource('./api/focus/events');
    const onChanged = (ev: MessageEvent): void => {
      if (typeof ev.data !== 'string') return;
      try {
        const parsed = JSON.parse(ev.data) as { readonly scopeId?: unknown; readonly botId?: unknown };
        const target = asTrimStr(parsed.scopeId) || asTrimStr(parsed.botId);
        if (target.length > 0 && target !== cleanId) return;
      } catch { /* 非 JSON 载荷时兜底刷新 */ }
      void loadStageData({ silent: true });
    };
    const onViewport = (ev: MessageEvent): void => {
      if (typeof ev.data !== 'string' || !onViewportRef.current) return;
      try {
        const parsed = JSON.parse(ev.data) as Partial<FocusViewportEvent>;
        const target = asTrimStr(parsed.scopeId);
        if (target.length > 0 && target !== cleanId) return;
        let zoom: number | undefined;
        if (typeof parsed.zoom === 'number' && Number.isFinite(parsed.zoom)) zoom = parsed.zoom;
        onViewportRef.current({
          scopeId: target || cleanId,
          zoom,
          zoomAction: parsed.zoomAction,
          centerCardId: asTrimStr(parsed.centerCardId) || undefined,
          centerTitle: asTrimStr(parsed.centerTitle) || undefined,
          at: asFiniteNum(parsed.at) || Date.now(),
        });
      } catch { /* 忽略格式异常的视口指令 */ }
    };
    es.addEventListener('focus_changed', onChanged);
    es.addEventListener('focus_viewport', onViewport);
    return () => {
      es.removeEventListener('focus_changed', onChanged);
      es.removeEventListener('focus_viewport', onViewport);
      es.close();
    };
  }, [input.botId, loadStageData]);


  // 3. 构建快速索引与隐藏卡片/勾选子任务/联动清单完成态的加锁写操作处理器

  const knowledgeById = react.useMemo(() => new Map(knowledgeNodes.map((n) => [n.id, n])), [knowledgeNodes]);
  const checklistById = react.useMemo(() => new Map(checklistItems.map((c) => [c.id, c])), [checklistItems]);

  const runBusy = react.useCallback(async (busyKey: string, task: () => Promise<void>): Promise<void> => {
    setBusyKeys((prev) => new Set(prev).add(busyKey));
    try { await task(); }
    finally { setBusyKeys((prev) => { const n = new Set(prev); n.delete(busyKey); return n; }); }
  }, []);

  const notifyFocusedCard = react.useCallback((card: FocusCardItem | null): void => {
    const cb = input.onSelectFocusedCard;
    if (!cb) return;
    if (card) cb({ id: card.id, title: card.title, checklistItemId: card.checklistItemId });
    else cb(null);
  }, [input.onSelectFocusedCard]);

  const patchBoardAction = react.useCallback(async (opts: {
    readonly busyKey: string; readonly body: Readonly<Record<string, unknown>>;
    readonly reason: string; readonly errorFallback: string; readonly onSuccess?: () => void;
  }): Promise<boolean> => {
    const targetBotId = input.botId.trim();
    let ok = false;
    await runBusy(opts.busyKey, async () => {
      try {
        const nextBoard = await requestFocusBoard(targetBotId, {
          method: 'PATCH', body: opts.body, reason: opts.reason,});
        if (targetBotId !== activeBotIdRef.current.trim()) return;
        setBoard(nextBoard); ok = true; opts.onSuccess?.();
      } catch (err: unknown) {
        if (targetBotId === activeBotIdRef.current.trim() && !input.silentErrors) {
          void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: opts.errorFallback }));
        }
      }});
    return ok;
  }, [input.botId, input.silentErrors, runBusy, antdMsg]);

  const handleHideCard = react.useCallback(async (cardId: string): Promise<void> => {
    await patchBoardAction({
      busyKey: `hide:${cardId}`, body: { action: 'hide', cardId },
      reason: `取消聚焦并隐藏工作卡 ${cardId}`, errorFallback: '隐藏聚焦卡失败',
      onSuccess: () => {
        setDrawerSel((prev) => (prev.cardId === cardId ? { cardId: '', knowledgeId: '' } : prev));
        if (input.focusedCardId === cardId) notifyFocusedCard(null);
        if (input.notifyToast) void antdMsg.success('已隐藏至左侧未聚焦池（随时可点回）');},});
  }, [patchBoardAction, input.focusedCardId, input.notifyToast, notifyFocusedCard, antdMsg]);

  const handleToggleSubtask = react.useCallback(async (args: {
    readonly cardId: string; readonly subtaskId: string;
  }): Promise<void> => {
    await patchBoardAction({
      busyKey: `sub:${args.cardId}:${args.subtaskId}`,
      body: { action: 'toggle_subtask', cardId: args.cardId, subtaskId: args.subtaskId },
      reason: `切换聚焦卡子任务状态 ${args.subtaskId}`, errorFallback: '更新子任务状态失败',});
  }, [patchBoardAction]);

  const handleToggleChecklistDone = react.useCallback(async (item: domainTypes.ChecklistItem): Promise<void> => {
    await runBusy(`chk:${item.id}`, async () => {
      const nextDone = !item.done;
      setChecklistItems((p) => replaceItemById(p, item.id, { ...item, done: nextDone }));
      try {
        const u = await apiClient.updateChecklistItem({ id: item.id, done: nextDone });
        setChecklistItems((p) => replaceItemById(p, item.id, u));
      } catch (err: unknown) {
        setChecklistItems((p) => replaceItemById(p, item.id, item));
        void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '更新工作清单状态失败' }));
      }
    });
  }, [runBusy, antdMsg]);


  // 4. 组装抽屉展示属性并对外返回完整画布控制集

  const selectedCard = board.activeCards.find((c) => c.id === drawerSel.cardId);
  const selectedCardRefs = react.useMemo(() => {
    if (!selectedCard) return [];
    return resolveReferencedKnowledgeNodes(selectedCard.knowledgeIds, knowledgeById);
  }, [selectedCard, knowledgeById]);
  const chkId = selectedCard?.checklistItemId ?? '';
  const selectedLinkedChecklist = chkId ? checklistById.get(chkId) : undefined;

  return {
    board, checklistItems, knowledgeById, checklistById, loading, loadError, busyKeys, drawerSel, setDrawerSel,
    loadStageData, notifyFocusedCard, patchBoardAction, handleHideCard, handleToggleSubtask, handleToggleChecklistDone,
    drawerProps: {
      card: selectedCard, referencedNodes: selectedCardRefs, linkedChecklistItem: selectedLinkedChecklist,
      knowledgeNode: knowledgeById.get(drawerSel.knowledgeId), busyKeys,
      onClose: () => setDrawerSel({ cardId: '', knowledgeId: '' }),
      onBackToCard: () => setDrawerSel((prev) => ({ ...prev, knowledgeId: '' })),
      onOpenKnowledgeNode: (nodeId: string) => setDrawerSel((prev) => ({ ...prev, knowledgeId: nodeId })),
      onHideCard: handleHideCard, onToggleSubtask: handleToggleSubtask,
      onToggleChecklistDone: handleToggleChecklistDone,
      onKnowledgeUpdated: (u: domainTypes.ThinkingNodeItem) => setKnowledgeNodes((p) => replaceItemById(p, u.id, u)),
    },
  };
}
