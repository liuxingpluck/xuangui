/**
 * 积木 AI 对话区共享 Hook 与聚焦画布数据/HTTP/辅助模块（FocusStageHelpers）：
 * 1. useChatLiveAndUnread：单例 SSE 维护未读红点与任务栏闪烁；
 * 2. FocusBoardState 客户端与摘要/标签/徽章/引用知识纯函数；
 * 3. useFocusBoardState：聚焦舞台与翼展画布共用实时同步 Hook。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import * as chatStoreMod from '../../flow.ts';
import * as i18nStore from '../../i18n/I18nStore.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as checklistStoreMod from '../../stores/ChecklistStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';


// ======================================= 0. 类型契约、置顶默认、Q版动态头像与本地存储辅助工具 =======================================

const UNREAD_STORAGE_KEY = 'jb:chat:unreadCounts:v1';
const PINNED_CHATS_STORAGE_KEY = 'jb:chat:pinnedIds:v1';
export const PINNED_CHANGED_EVENT = 'jb:chat:pinned-changed';
export const UI_COMMAND_EVENT = 'jb:ui-command';

/** 预置 8 套 Q 版动态机器人 GIF 头像清单。 */
export const PRESET_BOT_AVATARS: readonly { readonly id: string; readonly label: string; readonly url: string }[] = [
  { id: 'commander', label: '严肃指挥官', url: './avatars/qbot-commander.gif' },
  { id: 'glam', label: '魅力萌系', url: './avatars/qbot-glam.gif' },
  { id: 'general', label: '铁血将军', url: './avatars/qbot-general.gif' },
  { id: 'scholar', label: '科普学者', url: './avatars/qbot-scholar.gif' },
  { id: 'helper', label: '暖心助手', url: './avatars/qbot-helper.gif' },
  { id: 'geek', label: '赛博极客', url: './avatars/qbot-geek.gif' },
  { id: 'friend', label: '友邻伙伴', url: './avatars/qbot-friend.gif' },
  { id: 'group', label: '群聊协作', url: './avatars/qbot-group.gif' },
];

export interface UiControlCommandPayload {
  readonly nav?: types.ActiveNavTab; readonly botId?: string; readonly workspaceView?: 'chat' | 'focus';
  readonly sidebarCollapsed?: boolean; readonly dockCollapsed?: boolean; readonly openCardId?: string;
  readonly openKnowledgeId?: string; readonly canvasZoom?: number | 'in' | 'out' | 'fit' | 'reset';
  readonly centerCardId?: string; readonly centerTitle?: string; readonly focusDiagramTitle?: string;
  readonly settingsCategory?: string;
  readonly checklistStatus?: 'all' | 'todo' | 'done'; readonly checklistSearch?: string;
  readonly knowledgeQuery?: string; readonly theme?: types.ThemeMode; readonly at?: number;
}
interface FocusSubtaskItem { readonly id: string; readonly title: string; readonly done: boolean; }
export interface FocusCardItem {
  readonly id: string; readonly title: string; readonly summary: string; readonly isOverflowBucket: boolean;
  readonly checklistItemId: string; readonly subtasks: readonly FocusSubtaskItem[];
  readonly knowledgeIds: readonly string[]; readonly tags: readonly string[];
  readonly source: 'ai' | 'user'; readonly updatedAt: number;
}
interface FocusBoardState {
  readonly botId: string; readonly activeCards: readonly FocusCardItem[];
  readonly hiddenCards: readonly FocusCardItem[]; readonly overloadWarning: boolean;
  readonly overloadMessage: string; readonly updatedAt: number; readonly turnSessionId: string;
}
export interface FocusedCardRef { readonly id: string; readonly title: string; readonly checklistItemId: string; }

/** 安全读取并解析 localStorage JSON（失败返回 null）。 */
export function readStorageJson(key: string): unknown {
  const raw = commonUtils.readStorageString({ key });
  if (!raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
export const writeStorageJson = (key: string, val: unknown): void => commonUtils.writeStorageJson({ key, value: val });

/** 读取与写入置顶机器人 ID 列表（首次未设置时默认置顶 `xiaohe` 萧何）。 */
export function readPinnedBotIds(): readonly string[] {
  const parsed = readStorageJson(PINNED_CHATS_STORAGE_KEY);
  return Array.isArray(parsed) ? httpBase.asStrArr(parsed) : ['xiaohe'];
}
export function savePinnedBotIds(ids: readonly string[]): void {
  writeStorageJson(PINNED_CHATS_STORAGE_KEY, ids);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(PINNED_CHANGED_EVENT, { detail: ids }));
}

/** 按机器人配置或身份特征解析默认/自定义 Q 版动态 GIF 头像路径。 */
export function resolveBotAvatarUrl(bot?: {
  readonly id?: string; readonly name?: string; readonly avatar?: string; readonly parentBotId?: string;
}, isGroup?: boolean): string {
  const custom = bot?.avatar?.trim();
  if (custom) return custom;
  if (isGroup === true) return './avatars/qbot-group.gif';
  const id = (bot?.id ?? '').trim().toLowerCase();
  const name = (bot?.name ?? '').trim();
  if (id === 'xiaohe' || name.includes('萧何')) return './avatars/qbot-commander.gif';
  if (id.includes('周小灵') || name.includes('周小灵')) return './avatars/qbot-glam.gif';
  if (id === 'hanxin' || name.includes('韩信')) return './avatars/qbot-general.gif';
  if (id === 'zhangliang' || name.includes('张良')) return './avatars/qbot-scholar.gif';
  if (id.includes('grok') || id.includes('qoder')) return './avatars/qbot-geek.gif';
  if (id.includes('_grp_') || name.includes('群')) return './avatars/qbot-group.gif';
  return bot?.parentBotId?.trim() ? './avatars/qbot-friend.gif' : './avatars/qbot-helper.gif';
}


// ======================================= 1. 单例实时聊天 SSE、未读红点与任务栏闪烁提醒 Hook =======================================

const unreadSubscribers = new Set<() => void>();
let sharedUnreadMap: Record<string, number> = readSavedUnreadMap();
let sharedEventSource: EventSource | null = null;
let sharedEventSourceUrl = '';
let sharedListenersBound = false;
let sharedTokenUnsub: (() => void) | null = null;
let latestLoadBotsFn: ((opts?: { readonly silent?: boolean }) => Promise<string>) | null = null;

function readSavedUnreadMap(): Record<string, number> {
  const parsed = commonUtils.readStorageJsonObject({ key: UNREAD_STORAGE_KEY });
  if (!parsed) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!commonUtils.isReservedProtoKey({ key: k }) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      out[k] = Math.trunc(v);
    }
  }
  return out;
}

function syncDocumentTitle(): void {
  if (typeof document === 'undefined') return;
  let total = 0;
  for (const c of Object.values(sharedUnreadMap)) { if (c > 0) total += c; }
  if (total > 0 && (document.hidden || !document.hasFocus())) return;
  const base = `${i18nStore.translate('brand.name')} · ${i18nStore.translate('common.chat')}`;
  document.title = total > 0 ? `(${String(total)}) ${base}` : base;
}

function commitUnreadMap(updater: (prev: Record<string, number>) => Record<string, number>): void {
  const next = updater(sharedUnreadMap);
  if (next === sharedUnreadMap) return;
  sharedUnreadMap = next;
  writeStorageJson(UNREAD_STORAGE_KEY, next);
  syncDocumentTitle();
  unreadSubscribers.forEach((fn) => fn());
}

function markReadShared(botId: string): void {
  const clean = botId.trim();
  if (!clean) return;
  commitUnreadMap((prev) => {
    if ((prev[clean] ?? 0) <= 0) return prev;
    const next: Record<string, number> = { ...prev };
    delete next[clean];
    return next;
  });
}

function dispatchUiControlCommand(cmd: UiControlCommandPayload): void {
  if (cmd.theme === 'dark-tech' || cmd.theme === 'light') {
    uiStoreMod.useUiStore.getState().setTheme({ theme: cmd.theme });
  }
  if (cmd.settingsCategory?.trim()) {
    try { window.sessionStorage.setItem('jb:settings:jumpCategory', cmd.settingsCategory.trim()); } catch { /* 忽略 */ }
  }
  if (cmd.nav && ['bots', 'workspace', 'checklist', 'knowledge', 'settings'].includes(cmd.nav)) {
    uiStoreMod.useUiStore.getState().setActiveNav({ nav: cmd.nav });
  }
  if (cmd.botId?.trim()) chatStoreMod.switchActiveBot({ botId: cmd.botId.trim() });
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

function handleChatSseEvent(kind: 'message' | 'snapshot' | 'changed' | 'ui_command', ev: Event): void {
  let parsed: unknown;
  try { parsed = JSON.parse((ev as MessageEvent<string>).data); } catch { parsed = null; }
  const rec = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  if (kind === 'ui_command') { if (rec) dispatchUiControlCommand(rec); return; }
  if (kind === 'message') {
    const targetBotId = rec ? httpBase.asTrim(rec.botId) : '';
    if (latestLoadBotsFn) void latestLoadBotsFn({ silent: true });
    const activeId = botStoreMod.useBotStore.getState().selectedBotId;
    const isFocused = !document.hidden && document.hasFocus() && targetBotId === activeId;
    if (activeId && (!targetBotId || targetBotId === activeId)) {
      void chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeId, silent: true });
    }
    if (targetBotId && !isFocused) {
      commitUnreadMap((prev) => ({ ...prev, [targetBotId]: (prev[targetBotId] ?? 0) + 1 }));
      domainUtils.triggerNewMessageAttention({ label: '新消息', forceFlash: true });
    }
    return;
  }
  if (!rec) return;
  if (kind === 'snapshot') {
    chatStoreMod.useChatStore.getState().setTypingSnapshot({
      snapshot: rec as Record<string, readonly chatStoreMod.ChatTypingMember[]>,
    });
  } else if (typeof rec.botId === 'string' && Array.isArray(rec.members)) {
    chatStoreMod.useChatStore.getState().setTypingMembers({
      botId: rec.botId, members: rec.members as readonly chatStoreMod.ChatTypingMember[],
    });
  }
}

const SSE_HANDLERS: readonly (readonly [string, EventListener])[] = [
  ['message_created', (ev) => handleChatSseEvent('message', ev)],
  ['typing_snapshot', (ev) => handleChatSseEvent('snapshot', ev)],
  ['typing_changed', (ev) => handleChatSseEvent('changed', ev)],
  ['ui_command', (ev) => handleChatSseEvent('ui_command', ev)],
];

function handleWindowFocusOrVisible(): void {
  if (document.hidden) return;
  domainUtils.clearTitleAttentionFlash();
  const curId = botStoreMod.useBotStore.getState().selectedBotId;
  if (curId) markReadShared(curId);
  syncDocumentTitle();
}

function closeSharedEventSource(): void {
  if (!sharedEventSource) return;
  SSE_HANDLERS.forEach(([ev, fn]) => sharedEventSource?.removeEventListener(ev, fn));
  sharedEventSource.close();
  sharedEventSource = null;
  sharedEventSourceUrl = '';
}

function syncSharedEventSource(): void {
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') return;
  if (!httpBase.canOpenAuthenticatedStream()) { closeSharedEventSource(); return; }
  const nextUrl = httpBase.buildAuthenticatedStreamUrl('./api/chat/events');
  if (sharedEventSource && sharedEventSourceUrl === nextUrl) return;
  closeSharedEventSource();
  sharedEventSourceUrl = nextUrl;
  sharedEventSource = new window.EventSource(nextUrl);
  SSE_HANDLERS.forEach(([ev, fn]) => sharedEventSource?.addEventListener(ev, fn));
}

function subscribeSharedUnread(listener: () => void): () => void {
  unreadSubscribers.add(listener);
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (!sharedListenersBound) {
      sharedListenersBound = true;
      window.addEventListener('focus', handleWindowFocusOrVisible);
      document.addEventListener('visibilitychange', handleWindowFocusOrVisible);
      sharedTokenUnsub = httpBase.onAuthTokenChanged(() => syncSharedEventSource());
    }
    syncSharedEventSource();
  }
  return () => {
    unreadSubscribers.delete(listener);
    if (unreadSubscribers.size > 0) return;
    closeSharedEventSource();
    sharedTokenUnsub?.();
    sharedTokenUnsub = null;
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
    if (selectedBotId && typeof document !== 'undefined' && !document.hidden) markReadShared(selectedBotId);
    syncDocumentTitle();
  }, [selectedBotId]);
  return { unreadByBotId, markRead: react.useCallback((botId: string): void => markReadShared(botId), []) };
}


// ======================================= 2. 聚焦画布 HTTP 客户端、规整函数与共享同步 Hook =======================================

const createEmptyFocusBoard = (botId: string): FocusBoardState => ({
  botId: botId.trim(), activeCards: [], hiddenCards: [], overloadWarning: false, overloadMessage: '',
  updatedAt: 0, turnSessionId: '',
});

function normalizeFocusCards(cards: readonly Partial<FocusCardItem>[] | undefined): FocusCardItem[] {
  return (cards ?? []).flatMap((c) => {
    const id = c.id?.trim() ?? '';
    const title = c.title?.trim() ?? '';
    if (!id || !title) return [];
    return [{
      id, title, summary: c.summary ?? '', isOverflowBucket: c.isOverflowBucket === true || title === '混杂',
      checklistItemId: c.checklistItemId?.trim() ?? '', subtasks: c.subtasks ?? [],
      knowledgeIds: httpBase.asStrArr(c.knowledgeIds), tags: commonUtils.normalizeTagList({ raw: c.tags }),
      source: c.source === 'user' ? 'user' : 'ai', updatedAt: httpBase.asNum(c.updatedAt),
    }];
  });
}

async function requestFocusBoard(botId: string, opts: {
  readonly method?: 'PATCH'; readonly body?: Readonly<Record<string, unknown>>;
  readonly reason: string; readonly silent?: boolean;
}): Promise<FocusBoardState> {
  const cleanId = botId.trim();
  if (!cleanId) return createEmptyFocusBoard('');
  const res = await httpBase.requestJson<{ readonly board?: Partial<FocusBoardState> }>({
    path: `./api/focus/${encodeURIComponent(cleanId)}`, method: opts.method, body: opts.body,
    reason: opts.reason, silent: opts.silent === true,
  });
  const b = res.board;
  if (!b) return createEmptyFocusBoard(cleanId);
  return {
    botId: b.botId?.trim() || cleanId, activeCards: normalizeFocusCards(b.activeCards),
    hiddenCards: normalizeFocusCards(b.hiddenCards), overloadWarning: b.overloadWarning === true,
    overloadMessage: b.overloadMessage?.trim() ?? '', updatedAt: httpBase.asNum(b.updatedAt),
    turnSessionId: b.turnSessionId?.trim() ?? '',
  };
}

export const parseTagInputText = (raw: string): readonly string[] =>
  commonUtils.normalizeTagList({ raw: raw.split(/[,，、\s]+/u) });

const replaceItemById = <T extends { readonly id: string }>(list: readonly T[], id: string, next: T): readonly T[] =>
  list.map((item) => (item.id === id ? next : item));

export function resolveReferencedKnowledgeNodes(
  knowledgeIds: readonly string[], knowledgeById: ReadonlyMap<string, domainTypes.ThinkingNodeItem>,
): readonly domainTypes.ThinkingNodeItem[] {
  return knowledgeIds.map((id) => knowledgeById.get(id)).filter((n): n is domainTypes.ThinkingNodeItem => Boolean(n));
}

export function getFocusCardBadge(
  card: FocusCardItem,
): { readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn' } {
  if (card.isOverflowBucket) return { label: '混杂收口', tone: 'warn' };
  return card.source === 'user' ? { label: '手动聚焦', tone: 'cyan' } : { label: 'AI 聚焦', tone: 'accent' };
}

export function getFocusNodeBadgeMeta(
  node: domainTypes.ThinkingNodeItem,
): { readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn' | 'ok' } {
  if (node.mandatory || node.nodeType === 'constraint') return { label: '强约束', tone: 'warn' };
  if (node.nodeType === 'execution') return { label: '执行推进', tone: 'ok' };
  if (node.nodeType === 'knowledge') return { label: '知识沉淀', tone: 'cyan' };
  if (node.nodeType === 'tool') return { label: '工具档案', tone: 'cyan' };
  return { label: '核心主题', tone: 'accent' };
}

export function extractCleanSummaryPoints(summary: string, maxLines: number): readonly string[] {
  const points: string[] = [];
  for (const rawLine of summary.replace(/```[\s\S]*?```/gu, '\n').split(/\r?\n/u)) {
    if (points.length >= maxLines) break;
    const trimmed = rawLine.trim();
    if (!trimmed || /^[-|:\s]+$/u.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^#+\s*/u, '').replace(/^>\s*/u, '').replace(/^[-*+]\s+/u, '').replace(/^\d+\.\s+/u, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/gu, '').replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/[`*_~]+/gu, '').replace(/\|/gu, ' · ').replace(/\s+/gu, ' ').trim();
    if (cleaned.length >= 2) points.push(cleaned.length > 92 ? `${cleaned.slice(0, 91)}…` : cleaned);
  }
  return points;
}

export function buildFocusedCardPromptPrefix(input: { readonly card: FocusedCardRef }): string {
  const listId = input.card.checklistItemId || input.card.id;
  return `[当前画布聚焦工作卡：${input.card.title}（清单ID：${listId}）`
    + '｜若本句内容与该清单偏离，请温和提醒老板是否需要切换到别的工作清单或先确认清楚]\n';
}


// ======================================= 3. 聚焦画布共享状态与实时 SSE 同步 Hook =======================================

export interface FocusViewportEvent {
  readonly scopeId: string; readonly zoom?: number; readonly zoomAction?: 'in' | 'out' | 'fit' | 'reset';
  readonly centerCardId?: string; readonly centerTitle?: string; readonly at: number;
}

/** 统一管理聚焦画布数据拉取、SSE 实时同步、忙碌锁、卡片操作与右侧抽屉选中状态。 */
export function useFocusBoardState(input: {
  readonly botId: string; readonly focusedCardId?: string;
  readonly silentErrors?: boolean; readonly notifyToast?: boolean;
  readonly onSelectFocusedCard?: (card: FocusedCardRef | null) => void;
  readonly onViewportCommand?: (cmd: FocusViewportEvent) => void;
}) {
  const { message: antdMsg } = antd.App.useApp();
  const [board, setBoard] = react.useState<FocusBoardState>(() => createEmptyFocusBoard(input.botId));
  const [knowledgeNodes, setKnowledgeNodes] = react.useState<readonly domainTypes.ThinkingNodeItem[]>([]);
  const [checklistItems, setChecklistItems] = react.useState<readonly domainTypes.ChecklistItem[]>([]);
  const [loading, setLoading] = react.useState<boolean>(false);
  const [loadError, setLoadError] = react.useState<string>('');
  const [busyKeys, setBusyKeys] = react.useState<ReadonlySet<string>>(() => new Set());
  const [drawerSel, setDrawerSel] = react.useState({ cardId: '', knowledgeId: '' });
  const [authRev, setAuthRev] = react.useState(0);
  react.useEffect(() => httpBase.onAuthTokenChanged(() => setAuthRev((v) => v + 1)), []);
  const loadSeqRef = react.useRef<number>(0);
  const activeBotIdRef = react.useRef<string>(input.botId);
  activeBotIdRef.current = input.botId;
  const onViewportRef = react.useRef(input.onViewportCommand);
  onViewportRef.current = input.onViewportCommand;

  const loadStageData = react.useCallback(async (opts?: { readonly silent?: boolean }): Promise<void> => {
    const cleanId = input.botId.trim();
    if (!cleanId) { setBoard(createEmptyFocusBoard('')); setKnowledgeNodes([]); setChecklistItems([]); return; }
    const mySeq = ++loadSeqRef.current;
    const isSilent = opts?.silent === true || input.silentErrors === true;
    if (!isSilent) setLoading(true);
    setLoadError('');
    try {
      const [nextBoard, checklistRes, graphRes] = await Promise.all([
        requestFocusBoard(cleanId, { reason: '拉取机器人聚焦画布状态', silent: isSilent }),
        apiClient.fetchChecklistItems({ status: 'all', silent: isSilent }),
        apiClient.fetchThinkingGraph({ botId: cleanId, silent: true }),
      ]);
      if (mySeq !== loadSeqRef.current) return;
      setBoard(nextBoard);
      setChecklistItems(checklistRes.items);
      setKnowledgeNodes(graphRes.nodes);
    } catch (err: unknown) {
      if (mySeq !== loadSeqRef.current || input.silentErrors) return;
      setLoadError(commonUtils.extractErrorMessage({ err, fallback: '拉取聚焦画布状态失败' }));
    } finally { if (mySeq === loadSeqRef.current) setLoading(false); }
  }, [input.botId, input.silentErrors]);

  react.useEffect(() => {
    setDrawerSel({ cardId: '', knowledgeId: '' });
    void loadStageData({ silent: input.silentErrors });
  }, [loadStageData, input.silentErrors]);

  react.useEffect(() => {
    const cleanId = input.botId.trim();
    if (!cleanId || typeof EventSource === 'undefined' || !httpBase.canOpenAuthenticatedStream()) return undefined;
    const es = new EventSource(httpBase.buildAuthenticatedStreamUrl('./api/focus/events'));
    const onChanged = (ev: MessageEvent): void => {
      if (typeof ev.data !== 'string') return;
      try {
        const parsed = JSON.parse(ev.data) as { readonly scopeId?: unknown; readonly botId?: unknown };
        const target = httpBase.asTrim(parsed.scopeId) || httpBase.asTrim(parsed.botId);
        if (target && target !== cleanId) return;
      } catch { /* 兜底刷新 */ }
      void loadStageData({ silent: true });
    };
    const onViewport = (ev: MessageEvent): void => {
      if (typeof ev.data !== 'string' || !onViewportRef.current) return;
      try {
        const parsed = JSON.parse(ev.data) as Partial<FocusViewportEvent>;
        const target = httpBase.asTrim(parsed.scopeId);
        if (target && target !== cleanId) return;
        let zoom: number | undefined;
        if (typeof parsed.zoom === 'number' && Number.isFinite(parsed.zoom)) zoom = parsed.zoom;
        onViewportRef.current({
          scopeId: target || cleanId, zoom, zoomAction: parsed.zoomAction,
          centerCardId: httpBase.asTrim(parsed.centerCardId) || undefined,
          centerTitle: httpBase.asTrim(parsed.centerTitle) || undefined,
          at: httpBase.asNum(parsed.at) || Date.now(),
        });
      } catch { /* 忽略格式异常指令 */ }
    };
    es.addEventListener('focus_changed', onChanged);
    es.addEventListener('focus_viewport', onViewport);
    return () => {
      es.removeEventListener('focus_changed', onChanged);
      es.removeEventListener('focus_viewport', onViewport);
      es.close();
    };
  }, [input.botId, loadStageData, authRev]);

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
          method: 'PATCH', body: opts.body, reason: opts.reason,
        });
        if (targetBotId !== activeBotIdRef.current.trim()) return;
        setBoard(nextBoard);
        ok = true;
        opts.onSuccess?.();
      } catch (err: unknown) {
        if (targetBotId === activeBotIdRef.current.trim() && !input.silentErrors) {
          void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: opts.errorFallback }));
        }
      }
    });
    return ok;
  }, [input.botId, input.silentErrors, runBusy, antdMsg]);

  const handleHideCard = react.useCallback(async (cardId: string): Promise<void> => {
    await patchBoardAction({
      busyKey: `hide:${cardId}`, body: { action: 'hide', cardId },
      reason: `取消聚焦并隐藏工作卡 ${cardId}`, errorFallback: '隐藏聚焦卡失败',
      onSuccess: () => {
        setDrawerSel((prev) => (prev.cardId === cardId ? { cardId: '', knowledgeId: '' } : prev));
        if (input.focusedCardId === cardId) notifyFocusedCard(null);
        if (input.notifyToast) void antdMsg.success('已隐藏至左侧未聚焦池（随时可点回）');
      },
    });
  }, [patchBoardAction, input.focusedCardId, input.notifyToast, notifyFocusedCard, antdMsg]);

  const handleToggleSubtask = react.useCallback(async (args: {
    readonly cardId: string; readonly subtaskId: string;
  }): Promise<void> => {
    await patchBoardAction({
      busyKey: `sub:${args.cardId}:${args.subtaskId}`,
      body: { action: 'toggle_subtask', cardId: args.cardId, subtaskId: args.subtaskId },
      reason: `切换聚焦卡子任务状态 ${args.subtaskId}`, errorFallback: '更新子任务状态失败',
    });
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

  const selectedCard = board.activeCards.find((c) => c.id === drawerSel.cardId);
  const selectedCardRefs = react.useMemo(() => {
    if (!selectedCard) return [];
    return resolveReferencedKnowledgeNodes(selectedCard.knowledgeIds, knowledgeById);
  }, [selectedCard, knowledgeById]);
  const chkId = selectedCard?.checklistItemId ?? '';

  return {
    board, checklistItems, knowledgeById, checklistById, loading, loadError, busyKeys, drawerSel, setDrawerSel,
    loadStageData, notifyFocusedCard, patchBoardAction, handleHideCard, handleToggleSubtask, handleToggleChecklistDone,
    drawerProps: {
      card: selectedCard, referencedNodes: selectedCardRefs,
      linkedChecklistItem: chkId ? checklistById.get(chkId) : undefined,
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
