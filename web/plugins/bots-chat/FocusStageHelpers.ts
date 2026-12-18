/**
 * 积木 AI 对话区共享 Hook 与聚焦画布数据/HTTP/辅助模块（FocusStageHelpers）：
 * 1. useChatLiveAndUnread：共享 Socket.IO 维护未读红点与任务栏闪烁；
 * 2. FocusBoardState 客户端与摘要/标签/徽章/引用知识纯函数；
 * 3. useFocusBoardState：聚焦舞台与翼展画布共用实时同步 Hook。
 */
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import * as chatStoreMod from '../../flow/B1_Chat.ts';
import * as i18nStore from '../../i18n/I18nStore.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as checklistStoreMod from '../../stores/ChecklistStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';


// ======================================= 0. 类型契约、置顶默认、Q版动态头像与本地存储辅助工具 =======================================

const UNREAD_STORAGE_KEY = 'jb:chat:unreadCounts:v1';
const PINNED_CHATS_STORAGE_KEY = 'jb:chat:pinnedIds:v1';
export const PINNED_CHANGED_EVENT = 'jb:chat:pinned-changed';
export const UI_COMMAND_EVENT = 'jb:ui-command';
export const TOPIC_SELECT_EVENT = 'jb:chat:topic-select';

export interface TopicSelectPayload {
  readonly sessionId: string;
  readonly title: string;
  readonly timestamp: number;
}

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

export type FloatingGuideAnchor =
  | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center-top' | 'center-bottom';

export interface FloatingGuideBubblePayload {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly anchorSelector?: string;
  readonly anchor?: FloatingGuideAnchor;
  readonly autoDismissMs?: number;
}

export interface UiControlCommandPayload {
  readonly nav?: types.ActiveNavTab; readonly botId?: string; readonly selectBotId?: string;
  readonly workspaceView?: 'chat' | 'focus';
  readonly sidebarCollapsed?: boolean; readonly dockCollapsed?: boolean; readonly openCardId?: string;
  readonly openKnowledgeId?: string; readonly canvasZoom?: number | 'in' | 'out' | 'fit' | 'reset';
  readonly centerCardId?: string; readonly centerTitle?: string; readonly focusDiagramTitle?: string;
  readonly settingsCategory?: string;
  readonly checklistStatus?: 'all' | 'todo' | 'done'; readonly checklistSearch?: string;
  readonly checklistView?: 'quadrant' | 'grid' | 'tree';
  readonly topicColumnOpen?: boolean; readonly topicSessionId?: string;
  readonly knowledgeQuery?: string; readonly theme?: types.ThemeMode;
  readonly action?: 'show_guide_bubble' | 'clear_guide_bubbles';
  readonly guideBubble?: FloatingGuideBubblePayload;
  readonly clearGuideBubbleId?: string;
  readonly at?: number;
}
export type FocusCausalRole = 'root' | 'cause_pos' | 'cause_neg' | 'axiom' | 'gap';
export type FocusCausalRolePatch = FocusCausalRole | '';

export interface FocusSubtaskItem {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
  readonly detail?: string;
  readonly userNote?: string;
  readonly kind?: 'task' | 'tool' | 'pivot';
  readonly causalRole?: FocusCausalRole;
  readonly status?: 'pending' | 'running' | 'done' | 'error';
  readonly dispatcherSessionId?: string;
  readonly children?: readonly FocusSubtaskItem[];
}
export interface FocusCardItem {
  readonly id: string; readonly title: string; readonly summary: string; readonly isOverflowBucket: boolean;
  readonly cardKind?: 'focus' | 'trace';
  readonly aiDetail?: string; readonly userNote?: string;
  readonly checklistItemId: string; readonly subtasks: readonly FocusSubtaskItem[];
  readonly knowledgeIds: readonly string[]; readonly tags: readonly string[];
  readonly source: 'ai' | 'user'; readonly updatedAt: number;
}
export interface FocusBoardState {
  readonly botId: string; readonly activeCards: readonly FocusCardItem[];
  readonly hiddenCards: readonly FocusCardItem[]; readonly overloadWarning: boolean;
  readonly overloadMessage: string; readonly updatedAt: number; readonly turnSessionId: string;
}
export interface FocusTurnSnapshotItem {
  readonly turnKey: string;
  readonly sessionId: string;
  readonly messageId?: string;
  readonly at: number;
  readonly label: string;
  readonly activeCards: readonly FocusCardItem[];
}
export interface InspectedTurnRef {
  readonly entryId: string;
  readonly sessionId: string;
  readonly timestamp: number;
  readonly preview: string;
  /** 同会话两次提问之间的原始消息与时间边界。 */
  readonly turn?: { readonly ids: ReadonlySet<string>; readonly start: number; readonly end: number };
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


// ======================================= 1. 单例实时聊天推送、未读红点与任务栏闪烁提醒 Hook =======================================

const unreadSubscribers = new Set<() => void>();
let sharedUnreadMap: Record<string, number> = readSavedUnreadMap();
let sharedChatUnsub: (() => void) | null = null;
let sharedListenersBound = false;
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

function isChatVisible(botId: string): boolean {
  if (!botId || document.hidden || !document.hasFocus()) return false;
  if (uiStoreMod.useUiStore.getState().activeNav !== 'bots') return false;
  if (botStoreMod.useBotStore.getState().selectedBotId !== botId) return false;
  const stream = document.querySelector<HTMLElement>('[data-chat-stream]');
  if (stream?.dataset.chatStream !== botId || stream.dataset.atBottom !== 'true') return false;
  const rect = stream.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
}


function markReadShared(botId: string): void {
  const clean = botId.trim();
  if (!isChatVisible(clean)) return;
  commitUnreadMap((prev) => {
    if ((prev[clean] ?? 0) <= 0) return prev;
    const next: Record<string, number> = { ...prev };
    delete next[clean];
    return next;
  });
}

/** 聊天流重新挂载、到达底部或关闭遮挡层后再检查未读，不靠窗口焦点推断页面。 */
export function useVisibleChat(botId: string, atBottom: boolean): void {
  react.useEffect(() => {
    if (atBottom) markReadShared(botId);
  }, [botId, atBottom]);
}


function dispatchUiControlCommand(cmd: UiControlCommandPayload): void {
  if (cmd.theme === 'dark-tech' || cmd.theme === 'light') {
    uiStoreMod.useUiStore.getState().setTheme({ theme: cmd.theme });
  }
  if (cmd.settingsCategory?.trim()) {
    try { window.sessionStorage.setItem('jb:settings:jumpCategory', cmd.settingsCategory.trim()); } catch { /* 忽略 */ }
  }
  if (cmd.checklistView === 'quadrant' || cmd.checklistView === 'grid' || cmd.checklistView === 'tree') {
    try { window.localStorage.setItem('jb:checklist:view-mode', cmd.checklistView); } catch { /* 忽略 */ }
  }
  if (typeof cmd.topicColumnOpen === 'boolean') writeStorageJson('jb:chat:topicColumnOpen:v1', cmd.topicColumnOpen);
  const validNavs = ['bots', 'workspace', 'checklist', 'knowledge', 'model-tree', 'settings', 'downloads'];
  if (cmd.nav && validNavs.includes(cmd.nav)) {
    uiStoreMod.useUiStore.getState().setActiveNav({ nav: cmd.nav });
  }
  const targetBot = (cmd.selectBotId ?? cmd.botId ?? '').trim();
  if (targetBot) chatStoreMod.switchActiveBot({ botId: targetBot });
  if (cmd.workspaceView === 'chat' || cmd.workspaceView === 'focus') {
    mapStoreMod.useMapStore.getState().setWorkspaceView({ view: cmd.workspaceView });
  }
  if (cmd.checklistStatus === 'all' || cmd.checklistStatus === 'todo' || cmd.checklistStatus === 'done') {
    checklistStoreMod.useChecklistStore.getState().setStatusFilter({ status: cmd.checklistStatus });
  }
  if (typeof cmd.checklistSearch === 'string') {
    checklistStoreMod.useChecklistStore.getState().setSearchKeyword({ keyword: cmd.checklistSearch });
  }
  const topicSid = typeof cmd.topicSessionId === 'string' ? cmd.topicSessionId.trim() : '';
  if (topicSid.length > 0) {
    chatStoreMod.useChatStore.getState().locateSessionInStream({ sessionId: topicSid });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<TopicSelectPayload>(TOPIC_SELECT_EVENT, {
        detail: { sessionId: topicSid, title: '', timestamp: Date.now() },
      }));
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<UiControlCommandPayload>(UI_COMMAND_EVENT, { detail: cmd }));
  }
}

export function parseSocketRec(raw: unknown): Record<string, unknown> | null {
  let val = raw;
  if (typeof val === 'string') { try { val = JSON.parse(val); } catch { val = null; } }
  return val !== null && typeof val === 'object' ? (val as Record<string, unknown>) : null;
}

function handleChatSocketEvent(kind: 'message' | 'snapshot' | 'changed' | 'ui_command', rawData: unknown): void {
  const rec = parseSocketRec(rawData);
  if (kind === 'ui_command') { if (rec) dispatchUiControlCommand(rec); return; }
  if (kind === 'message') {
    const targetBotId = rec ? httpBase.asTrim(rec.botId) : '';
    if (latestLoadBotsFn) void latestLoadBotsFn({ silent: true });
    const activeId = botStoreMod.useBotStore.getState().selectedBotId;
    const isFocused = isChatVisible(targetBotId);
    const chat = chatStoreMod.useChatStore.getState();
    if (activeId && activeId === chat.activeBotId && (!targetBotId || targetBotId === activeId)) {
      void chat.loadBotMessages({ botId: activeId, silent: true });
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

function handleWindowFocusOrVisible(): void {
  if (document.hidden) return;
  domainUtils.clearTitleAttentionFlash();
  const curId = botStoreMod.useBotStore.getState().selectedBotId;
  if (curId) markReadShared(curId);
  syncDocumentTitle();
}

function subscribeSharedUnread(listener: () => void): () => void {
  unreadSubscribers.add(listener);
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (!sharedListenersBound) {
      sharedListenersBound = true;
      window.addEventListener('focus', handleWindowFocusOrVisible);
      document.addEventListener('visibilitychange', handleWindowFocusOrVisible);
    }
    if (!sharedChatUnsub) {
      sharedChatUnsub = httpBase.subscribeSocketTopic({
        topic: 'chat',
        events: {
          'chat:message_created': (d) => handleChatSocketEvent('message', d),
          'chat:typing_snapshot': (d) => handleChatSocketEvent('snapshot', d),
          'chat:typing_changed': (d) => handleChatSocketEvent('changed', d),
          'chat:ui_command': (d) => handleChatSocketEvent('ui_command', d),
        },
      });
    }
  }
  return () => {
    unreadSubscribers.delete(listener);
    if (unreadSubscribers.size > 0) return;
    sharedChatUnsub?.();
    sharedChatUnsub = null;
    if (sharedListenersBound && typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.removeEventListener('focus', handleWindowFocusOrVisible);
      document.removeEventListener('visibilitychange', handleWindowFocusOrVisible);
      sharedListenersBound = false;
    }
  };
}

/** 挂载实时消息 Socket.IO、未读红点计数、自动已读与任务栏闪烁提醒 Hook。 */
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

export const createEmptyFocusBoard = (botId: string): FocusBoardState => ({
  botId: botId.trim(), activeCards: [], hiddenCards: [], overloadWarning: false, overloadMessage: '',
  updatedAt: 0, turnSessionId: '',
});

const MAX_SUBTASK_TREE_DEPTH = 4;

function normalizeSubtaskKind(raw: unknown): FocusSubtaskItem['kind'] {
  if (raw === 'task' || raw === 'tool' || raw === 'pivot') return raw;
  return undefined;
}

function normalizeSubtaskStatus(raw: unknown): FocusSubtaskItem['status'] {
  if (raw === 'pending' || raw === 'running' || raw === 'done' || raw === 'error') return raw;
  return undefined;
}

function normalizeSubtaskCausalRole(raw: unknown): FocusCausalRole | undefined {
  if (raw === 'root' || raw === 'cause_pos' || raw === 'cause_neg' || raw === 'axiom' || raw === 'gap') {
    return raw;
  }
  return undefined;
}

function normalizeFocusSubtasks(
  rawList: readonly Partial<FocusSubtaskItem>[] | undefined, depth: number,
): readonly FocusSubtaskItem[] {
  if (!rawList || rawList.length === 0 || depth >= MAX_SUBTASK_TREE_DEPTH) return [];
  const out: FocusSubtaskItem[] = [];
  for (const s of rawList) {
    if (!s || typeof s !== 'object') continue;
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    const rawTitle = typeof s.title === 'string' ? s.title.trim() : '';
    const title = cleanFocusDisplayText(rawTitle) || rawTitle;
    if (!id || !title) continue;
    const rec = s as Record<string, unknown>;
    let detail: string | undefined;
    if (typeof s.detail === 'string' && s.detail.trim().length > 0) detail = s.detail;
    let userNote: string | undefined;
    if (typeof s.userNote === 'string' && s.userNote.trim().length > 0) userNote = s.userNote;
    const kind = normalizeSubtaskKind(s.kind);
    const causalRole = normalizeSubtaskCausalRole(rec.causalRole) ?? normalizeSubtaskCausalRole(rec.causal_role);
    const status = normalizeSubtaskStatus(s.status);
    let dispatcherSessionId: string | undefined;
    if (typeof s.dispatcherSessionId === 'string' && s.dispatcherSessionId.trim().length > 0) {
      dispatcherSessionId = s.dispatcherSessionId.trim();
    }
    const children = normalizeFocusSubtasks(s.children, depth + 1);
    const item: FocusSubtaskItem = {
      id, title, done: s.done === true,
      ...(detail !== undefined ? { detail } : {}),
      ...(userNote !== undefined ? { userNote } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(causalRole !== undefined ? { causalRole } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(dispatcherSessionId !== undefined ? { dispatcherSessionId } : {}),
      ...(children.length > 0 ? { children } : {}),
    };
    out.push(item);
  }
  return out;
}

function normalizeFocusCards(cards: readonly Partial<FocusCardItem>[] | undefined): FocusCardItem[] {
  return (cards ?? []).flatMap((c) => {
    const id = c.id?.trim() ?? '';
    const rawTitle = c.title?.trim() ?? '';
    const title = cleanFocusDisplayText(rawTitle) || rawTitle;
    if (!id || !title) return [];
    let aiDetail: string | undefined;
    if (typeof c.aiDetail === 'string' && c.aiDetail.trim().length > 0) aiDetail = c.aiDetail;
    let userNote: string | undefined;
    if (typeof c.userNote === 'string' && c.userNote.trim().length > 0) userNote = c.userNote;
    let cardKind: 'focus' | 'trace' = 'focus';
    if (c.cardKind === 'trace' || id.startsWith('exec_')) cardKind = 'trace';
    return [{
      id, title, summary: c.summary ?? '', isOverflowBucket: c.isOverflowBucket === true || title === '混杂',
      cardKind,
      ...(aiDetail !== undefined ? { aiDetail } : {}),
      ...(userNote !== undefined ? { userNote } : {}),
      checklistItemId: c.checklistItemId?.trim() ?? '', subtasks: normalizeFocusSubtasks(c.subtasks, 0),
      knowledgeIds: httpBase.asStrArr(c.knowledgeIds), tags: commonUtils.normalizeTagList({ raw: c.tags }),
      source: c.source === 'user' ? 'user' : 'ai', updatedAt: httpBase.asNum(c.updatedAt),
    }];
  });
}

function normalizeFocusSnapshots(
  rawList: readonly Partial<FocusTurnSnapshotItem>[] | undefined,
): readonly FocusTurnSnapshotItem[] {
  if (!rawList || rawList.length === 0) return [];
  const out: FocusTurnSnapshotItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const turnKey = typeof item.turnKey === 'string' ? item.turnKey.trim() : '';
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
    if (!turnKey && !sessionId) continue;
    let messageId: string | undefined;
    if (typeof item.messageId === 'string' && item.messageId.trim().length > 0) {
      messageId = item.messageId.trim();
    }
    out.push({
      turnKey: turnKey || `${sessionId}:${String(httpBase.asNum(item.at))}`,
      sessionId,
      ...(messageId !== undefined ? { messageId } : {}),
      at: httpBase.asNum(item.at),
      label: typeof item.label === 'string' ? item.label.trim() : '',
      activeCards: normalizeFocusCards(item.activeCards),
    });
  }
  return out;
}

/** 递归统计 N 层子任务树中的总节点数与已完成节点数。 */
export function countSubtaskTree(
  items: readonly FocusSubtaskItem[],
): { readonly total: number; readonly done: number } {
  let total = 0;
  let done = 0;
  for (const item of items) {
    total += 1;
    if (item.done) done += 1;
    if (item.children && item.children.length > 0) {
      const sub = countSubtaskTree(item.children);
      total += sub.total;
      done += sub.done;
    }
  }
  return { total, done };
}

/** 在 N 层子任务树中递归查找指定 subtaskId 对应的最新节点对象。 */
export function findSubtaskInTree(
  items: readonly FocusSubtaskItem[], subtaskId: string,
): FocusSubtaskItem | undefined {
  for (const item of items) {
    if (item.id === subtaskId) return item;
    if (item.children && item.children.length > 0) {
      const hit = findSubtaskInTree(item.children, subtaskId);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** 在 N 层子任务树中递归切换指定 subtaskId 的完成状态（供乐观更新使用）。 */
export function toggleSubtaskInTree(
  items: readonly FocusSubtaskItem[], subtaskId: string,
): { readonly items: readonly FocusSubtaskItem[]; readonly changed: boolean } {
  let changed = false;
  const next = items.map((item) => {
    if (item.id === subtaskId) {
      changed = true;
      const nextDone = !item.done;
      const nextStatus: FocusSubtaskItem['status'] = nextDone ? 'done' : 'pending';
      return { ...item, done: nextDone, ...(item.status !== undefined ? { status: nextStatus } : {}) };
    }
    if (item.children && item.children.length > 0) {
      const childRes = toggleSubtaskInTree(item.children, subtaskId);
      if (childRes.changed) { changed = true; return { ...item, children: childRes.items }; }
    }
    return item;
  });
  return { items: changed ? next : items, changed };
}

/** 在 N 层子任务树中递归删除指定 subtaskId（供乐观更新使用）。 */
export function removeSubtaskInTree(
  items: readonly FocusSubtaskItem[], subtaskId: string,
): { readonly items: readonly FocusSubtaskItem[]; readonly changed: boolean } {
  let changed = false;
  const next: FocusSubtaskItem[] = [];
  for (const item of items) {
    if (item.id === subtaskId) { changed = true; continue; }
    if (item.children && item.children.length > 0) {
      const childRes = removeSubtaskInTree(item.children, subtaskId);
      if (childRes.changed) {
        changed = true;
        next.push({ ...item, children: childRes.items });
        continue;
      }
    }
    next.push(item);
  }
  return { items: changed ? next : items, changed };
}

/** 在 N 层子任务树中递归更新指定 subtaskId 的因果极性（供乐观更新使用）。 */
export function patchSubtaskRoleInTree(
  items: readonly FocusSubtaskItem[], subtaskId: string, causalRole: FocusCausalRolePatch,
): { readonly items: readonly FocusSubtaskItem[]; readonly changed: boolean } {
  let changed = false;
  const next = items.map((item) => {
    if (item.id === subtaskId) {
      changed = true;
      const cloned: Record<string, unknown> = { ...item };
      if (causalRole === '') delete cloned.causalRole;
      else cloned.causalRole = causalRole;
      return cloned as unknown as FocusSubtaskItem;
    }
    if (item.children && item.children.length > 0) {
      const childRes = patchSubtaskRoleInTree(item.children, subtaskId, causalRole);
      if (childRes.changed) { changed = true; return { ...item, children: childRes.items }; }
    }
    return item;
  });
  return { items: changed ? next : items, changed };
}

/** 由同一会话相邻提问划分轮次，历史窗口不全时只认明确命中的消息。 */
export function getInspectedTurn(
  entries: readonly types.ChatStreamEntry[], selected: InspectedTurnRef | null,
): InspectedTurnRef | null {
  if (!selected || !selected.sessionId) return selected;
  const session = entries.filter((entry) => entry.sessionId === selected.sessionId);
  const index = session.findIndex((entry) => entry.id === selected.entryId);
  if (index < 0) return selected;
  let start = index;
  while (start > 0 && session[start]?.role !== 'user') start -= 1;
  let end = index + 1;
  while (end < session.length && session[end]?.role !== 'user') end += 1;
  const rows = session.slice(start, end);
  return {
    ...selected,
    turn: {
      ids: new Set(rows.map((row) => row.id)),
      start: session[start]?.timestamp ?? selected.timestamp,
      end: session[end]?.timestamp ?? Infinity,
    },
  };
}


/** 先限定会话，再优先匹配目标消息。只有缺消息编号的旧快照才能按该轮时间窗回退。 */
export function matchFocusTurnSnapshot(
  snapshots: readonly FocusTurnSnapshotItem[], turn: InspectedTurnRef,
): FocusTurnSnapshotItem | null {
  let exact: FocusTurnSnapshotItem | null = null;
  let sameTurn: FocusTurnSnapshotItem | null = null;
  let timed: FocusTurnSnapshotItem | null = null;
  const start = turn.turn?.start ?? turn.timestamp - 20_000;
  const end = turn.turn?.end ?? turn.timestamp + 1;
  for (const item of snapshots) {
    if (turn.sessionId && item.sessionId !== turn.sessionId) continue;
    if (item.messageId) {
      if (item.messageId === turn.entryId && (!exact || item.at >= exact.at)) exact = item;
      if (turn.turn?.ids.has(item.messageId) && (!sameTurn || item.at >= sameTurn.at)) sameTurn = item;
      continue;
    }
    if (!turn.sessionId || item.at < start || item.at >= end) continue;
    if (!timed || item.at >= timed.at) timed = item;
  }
  return exact ?? sameTurn ?? timed;
}

interface FocusBoardApiPayload {
  readonly board?: Partial<FocusBoardState>;
  readonly snapshots?: readonly Partial<FocusTurnSnapshotItem>[];
}

function parseFocusBoardResponse(
  cleanId: string, res: FocusBoardApiPayload,
): { readonly board: FocusBoardState; readonly snapshots?: readonly FocusTurnSnapshotItem[] } {
  const b = res.board;
  const snapshots = Array.isArray(res.snapshots) ? normalizeFocusSnapshots(res.snapshots) : undefined;
  if (!b) return { board: createEmptyFocusBoard(cleanId), snapshots };
  const board: FocusBoardState = {
    botId: b.botId?.trim() || cleanId, activeCards: normalizeFocusCards(b.activeCards),
    hiddenCards: normalizeFocusCards(b.hiddenCards), overloadWarning: b.overloadWarning === true,
    overloadMessage: b.overloadMessage?.trim() ?? '', updatedAt: httpBase.asNum(b.updatedAt),
    turnSessionId: b.turnSessionId?.trim() ?? '',
  };
  return { board, snapshots };
}

export async function requestFocusBoard(botId: string, opts: {
  readonly method?: 'PATCH'; readonly body?: Readonly<Record<string, unknown>>;
  readonly reason: string; readonly silent?: boolean;
}): Promise<{ readonly board: FocusBoardState; readonly snapshots?: readonly FocusTurnSnapshotItem[] }> {
  const cleanId = botId.trim();
  if (!cleanId) return { board: createEmptyFocusBoard(''), snapshots: [] };
  const res = await httpBase.requestJson<FocusBoardApiPayload>({
    path: `./api/focus/${encodeURIComponent(cleanId)}`, method: opts.method, body: opts.body,
    reason: opts.reason, silent: opts.silent === true,
  });
  return parseFocusBoardResponse(cleanId, res);
}

/** 通过 POST ./api/focus 执行聚焦子节点局部更新（含 causalRole 变更）。 */
export async function updateFocusSubtaskNote(input: {
  readonly botId: string;
  readonly cardId: string;
  readonly subtaskId: string;
  readonly title?: string;
  readonly detail?: string;
  readonly userNote?: string;
  readonly done?: boolean;
  readonly status?: FocusSubtaskItem['status'];
  readonly kind?: FocusSubtaskItem['kind'];
  readonly causalRole?: FocusCausalRolePatch;
}): Promise<{ readonly board: FocusBoardState; readonly snapshots?: readonly FocusTurnSnapshotItem[] }> {
  const cleanId = input.botId.trim();
  if (!cleanId) return { board: createEmptyFocusBoard(''), snapshots: [] };
  const body: Record<string, unknown> = {
    botId: cleanId, action: 'update_subtask', cardId: input.cardId, subtaskId: input.subtaskId,
  };
  if (input.title !== undefined) body.title = input.title;
  if (input.detail !== undefined) body.detail = input.detail;
  if (input.userNote !== undefined) body.userNote = input.userNote;
  if (input.done !== undefined) body.done = input.done;
  if (input.status !== undefined) body.status = input.status;
  if (input.kind !== undefined) body.kind = input.kind;
  if (input.causalRole !== undefined) body.causalRole = input.causalRole;
  const res = await httpBase.requestJson<FocusBoardApiPayload>({
    path: './api/focus', method: 'POST', body, reason: `更新聚焦子节点 ${input.subtaskId}`,
  });
  return parseFocusBoardResponse(cleanId, res);
}

/** 通过 POST ./api/focus 单独更新聚焦子节点的因果极性。 */
export async function patchFocusSubtaskRole(input: {
  readonly botId: string;
  readonly cardId: string;
  readonly subtaskId: string;
  readonly causalRole: FocusCausalRolePatch;
}): Promise<{ readonly board: FocusBoardState; readonly snapshots?: readonly FocusTurnSnapshotItem[] }> {
  return updateFocusSubtaskNote({
    botId: input.botId, cardId: input.cardId, subtaskId: input.subtaskId, causalRole: input.causalRole,
  });
}

/** 通过 POST ./api/focus 删除聚焦卡下指定的子叶/因素节点。 */
export async function deleteFocusSubtask(input: {
  readonly botId: string; readonly cardId: string; readonly subtaskId: string;
}): Promise<{ readonly board: FocusBoardState; readonly snapshots?: readonly FocusTurnSnapshotItem[] }> {
  const cleanId = input.botId.trim();
  if (!cleanId) return { board: createEmptyFocusBoard(''), snapshots: [] };
  const res = await httpBase.requestJson<FocusBoardApiPayload>({
    path: './api/focus', method: 'POST',
    body: { botId: cleanId, action: 'delete_subtask', cardId: input.cardId, subtaskId: input.subtaskId },
    reason: `删除聚焦子节点 ${input.subtaskId}`,
  });
  return parseFocusBoardResponse(cleanId, res);
}

export const parseTagInputText = (raw: string): readonly string[] =>
  commonUtils.normalizeTagList({ raw: raw.split(/[,，、\s]+/u) });

export const replaceItemById = <T extends { readonly id: string }>(
  list: readonly T[], id: string, next: T,
): readonly T[] =>
  list.map((item) => (item.id === id ? next : item));

export function resolveReferencedKnowledgeNodes(
  knowledgeIds: readonly string[], knowledgeById: ReadonlyMap<string, domainTypes.ThinkingNodeItem>,
): readonly domainTypes.ThinkingNodeItem[] {
  return knowledgeIds.map((id) => knowledgeById.get(id)).filter((n): n is domainTypes.ThinkingNodeItem => Boolean(n));
}

/** 判断聚焦卡片是否属于「本轮执行步骤」轨迹过程卡。 */
export function isTraceFocusCard(card: Pick<FocusCardItem, 'id' | 'cardKind' | 'tags'>): boolean {
  return card.cardKind === 'trace' || card.id.startsWith('exec_') || card.tags.includes('执行轨迹');
}

export function getFocusCardBadge(
  card: FocusCardItem,
): { readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn' } {
  if (card.isOverflowBucket) return { label: '混杂收口', tone: 'warn' };
  if (isTraceFocusCard(card)) return { label: '本轮执行步骤', tone: 'cyan' };
  if (card.source === 'user') return { label: '手动聚焦', tone: 'cyan' };
  return { label: '重点聚焦', tone: 'accent' };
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

const FOCUS_CARD_PREFIX_RE = /^\[当前画布聚焦工作卡：[^\n\]]*\]\s*/u;
const REPLY_QUOTE_BRACKET_RE = /^【回复的消息：[^】]{0,1200}】\s*/u;
const REPLY_QUOTE_LINE_RE = /^【?回复的消息[：:][^\n]*(?:\r?\n|$)/u;
const REPLY_BARE_PREFIX_RE = /^【?回复的消息[：:]\s*/u;
const LEADING_MD_PREFIX_RE = /^(?:#+\s*|>\s*|[-*+]\s+|\d+\.\s+)+/u;

function stripLeadingQuoteHeaders(raw: string): string {
  let rest = raw.trimStart();
  for (let i = 0; i < 6 && rest.length > 0; i += 1) {
    let next = rest.replace(FOCUS_CARD_PREFIX_RE, '').replace(REPLY_QUOTE_BRACKET_RE, '').trimStart();
    if (next === rest && REPLY_QUOTE_LINE_RE.test(rest)) {
      const afterLine = rest.replace(REPLY_QUOTE_LINE_RE, '').trimStart();
      next = afterLine.length > 0 ? afterLine : rest.replace(REPLY_BARE_PREFIX_RE, '').trimStart();
    }
    if (next === rest) break;
    rest = next;
  }
  return rest;
}

/** 清洗展示文本：剥离引用回复前缀、行首 `#` 与行内 Markdown 标记（`**`/`__`/`` ` ``/`~~`）。 */
export function cleanFocusDisplayText(raw: string): string {
  const withoutHeader = stripLeadingQuoteHeaders(raw);
  const noCode = withoutHeader
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1');
  const stripped = noCode
    .replace(LEADING_MD_PREFIX_RE, '')
    .replace(/\*\*|__|`|~~|\*/gu, '')
    .replace(/^#+\s*/u, '')
    .replace(/\|/gu, ' · ')
    .replace(/\s+/gu, ' ')
    .trim();
  return stripped;
}

export function extractCleanSummaryPoints(summary: string, maxLines: number): readonly string[] {
  const points: string[] = [];
  const base = stripLeadingQuoteHeaders(summary).replace(/```[\s\S]*?```/gu, '\n');
  for (const rawLine of base.split(/\r?\n/u)) {
    if (points.length >= maxLines) break;
    const trimmed = rawLine.trim();
    if (!trimmed || /^[-|:\s]+$/u.test(trimmed)) continue;
    const cleaned = cleanFocusDisplayText(trimmed);
    if (cleaned.length >= 2) points.push(cleaned.length > 92 ? `${cleaned.slice(0, 91)}…` : cleaned);
  }
  return points;
}

export function buildFocusedCardPromptPrefix(input: { readonly card: FocusedCardRef }): string {
  const listId = input.card.checklistItemId || input.card.id;
  return `[当前画布聚焦工作卡：${input.card.title}（清单ID：${listId}）`
    + '｜若本句内容与该清单偏离，请温和提醒老板是否需要切换到别的工作清单或先确认清楚]\n';
}

const DISPATCHER_20DIGIT_RE = /分配对话\s*ID[^0-9]{0,16}(\d{20})/u;
const DISPATCHER_GENERIC_RE = /分配对话\s*ID[：:\s`'"*]*([0-9A-Za-z_-]{16,32})/u;

/** 判断工作区会话节点是否属于分配总控审计会话。 */
export function isDispatcherSessionNode(node: domainTypes.SessionMapNode): boolean {
  if (typeof node.sessionRole === 'string' && node.sessionRole.trim().length > 0) {
    return node.sessionRole.trim() === 'dispatcher';
  }
  return node.kind === 'dispatcher';
}

/** 解析聚焦子节点关联的分配总控会话 ID（优先结构化字段，其次从 route_1 detail 提取 20 位分配对话ID）。 */
export function resolveSubtaskDispatcherSessionId(subtask: FocusSubtaskItem | undefined): string {
  if (!subtask) return '';
  const direct = subtask.dispatcherSessionId?.trim() ?? '';
  if (direct.length > 0) return direct;
  const detail = subtask.detail ?? '';
  if (detail.length === 0) return '';
  const hit20 = DISPATCHER_20DIGIT_RE.exec(detail);
  if (hit20 && hit20[1]) return hit20[1].trim();
  const hitGen = DISPATCHER_GENERIC_RE.exec(detail);
  if (hitGen && hitGen[1]) return hitGen[1].trim();
  return '';
}

/** 安全直跳分配总控或工作区会话：先校验目标会话是否仍存在，已清理或归档丢失时优雅提示。 */
export async function jumpToDispatcherSessionSafe(input: {
  readonly sessionId: string;
  readonly fallbackWorkspaceId?: string;
  readonly botId?: string;
  readonly model?: string;
  readonly isRunning?: boolean;
  readonly missingMessage?: string;
  readonly onMissing?: (msg: string) => void;
}): Promise<boolean> {
  const sid = input.sessionId.trim();
  if (!sid) return false;
  let detail: types.SessionDetail | undefined;
  try {
    detail = await apiClient.fetchSessionDetail({ sessionId: sid, silent: true });
  } catch {
    detail = undefined;
  }
  if (!detail || !detail.id) {
    input.onMissing?.(input.missingMessage ?? '该分配对话记录已清理或归档');
    return false;
  }
  const mWsId = typeof detail.meta.workspaceId === 'string' ? detail.meta.workspaceId.trim() : '';
  const mWs = typeof detail.meta.workspace === 'string' ? detail.meta.workspace.trim() : '';
  const resolvedWs = mWsId || mWs || detail.workspace.trim() || input.fallbackWorkspaceId;
  await workspaceStoreMod.jumpToWorkspaceSessionTrace({
    sessionId: sid,
    workspaceId: resolvedWs,
    fallbackWorkspaceId: input.fallbackWorkspaceId,
    botId: input.botId,
    model: input.model || detail.model,
    isRunning: input.isRunning ?? detail.state === 'running',
    viewMode: 'timeline',
  });
  return true;
}


// ======================================= 3. 聚焦画布共享状态与实时推送同步 Hook =======================================

export interface FocusViewportEvent {
  readonly scopeId: string; readonly zoom?: number; readonly zoomAction?: 'in' | 'out' | 'fit' | 'reset';
  readonly centerCardId?: string; readonly centerTitle?: string; readonly at: number;
}
