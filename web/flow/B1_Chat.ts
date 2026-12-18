/** Web B1 · 桌面与手机聊天。读 sendMessage → startConcurrentPoll → finishTurn，手动停止看 stopSessionById。 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as domainUtils from '../utils/DomainUtils.ts';
import * as botStoreMod from '../stores/BotStore.ts';
import * as sessionLogStoreMod from '../stores/SessionLogStore.ts';
import * as uiStoreMod from '../stores/UiStore.ts';
import { buildEntriesFromBotMessages, finalizeRunningEntry } from '../utils/ChatTimeline.ts';

export interface ChatTypingMember {
  readonly id: string; readonly name: string; readonly sessionId: string;
}

export interface ChatStoreState {
  readonly activeBotId: string;
  readonly typingMembersByBotId: Record<string, readonly ChatTypingMember[]>;
  readonly timelineEntries: readonly types.ChatStreamEntry[];
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
  readonly loadingMessages: boolean; readonly highlightedSessionId: string;
  readonly locateTick: number; readonly errorMessage: string;
  readonly loadBotMessages: (
    input: { readonly botId: string; readonly limit?: number; readonly silent?: boolean },
  ) => Promise<void>;
  readonly clearForBotSwitch: (input: { readonly botId: string }) => void;
  readonly locateSessionInStream: (input: { readonly sessionId: string }) => void;
  readonly sendMessage: (input: {
    readonly source?: 'voice';
    readonly botId: string; readonly botName: string; readonly model?: string;
    readonly thinkingEffort?: types.ThinkingEffort; readonly executionMode?: 'auto' | 'approve';
    readonly text: string; readonly forkFromSessionId?: string;
  }) => Promise<string | undefined>;
  readonly stopSessionById: (input: { readonly sessionId: string }) => Promise<void>;
  readonly disposePolls: () => void;
  readonly setTypingMembers: (input: { readonly botId: string; readonly members: readonly ChatTypingMember[] }) => void;
  readonly setTypingSnapshot: (input: { readonly snapshot: Record<string, readonly ChatTypingMember[]> }) => void;
}


// ======================================= 管理轮询定时器 =======================================

const SESSION_POLL_MS = 2_000;
const GROUP_POLL_MS = 2_500;
const pollersBySession = new Map<string, number>();
let localTurnSeq = 0;
let botMessagesRequestSeq = 0;
const pendingGroupSends = new Set<string>();
let groupTimerId: number | undefined;

const nextTurnKey = (): string => `${String(Date.now())}-${String(++localTurnSeq)}`;
const stopPollForSession = (sessionId: string): void => {
  window.clearInterval(pollersBySession.get(sessionId));
  pollersBySession.delete(sessionId);
};
const stopAllPolls = (): void => {
  for (const timer of pollersBySession.values()) window.clearInterval(timer);
  pollersBySession.clear();
};
const stopGroupPoll = (): void => { window.clearInterval(groupTimerId); groupTimerId = undefined; };


// ======================================= 切换机器人与读取历史 =======================================

function sameTimeline(left: readonly types.ChatStreamEntry[], right: readonly types.ChatStreamEntry[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const next = right[index];
    if (!next || entry.id !== next.id || entry.sessionId !== next.sessionId) return false;
    return entry.role === next.role && entry.text === next.text && entry.turnState === next.turnState
      && entry.steps === next.steps && entry.sessionModel === next.sessionModel
      && entry.thinkingEffort === next.thinkingEffort;
  });
}


/** 全局机器人连续聊天流 Zustand 5 Store 实例。 */
export const useChatStore = zustand.create<ChatStoreState>((set, get) => ({
  activeBotId: '', typingMembersByBotId: {}, timelineEntries: [], runningTurns: {},
  loadingMessages: false, highlightedSessionId: '', locateTick: 0, errorMessage: '',

  clearForBotSwitch(input): void {
    get().disposePolls();
    pendingGroupSends.clear();
    set({
      activeBotId: input.botId.trim(), timelineEntries: [], runningTurns: {},
      loadingMessages: true, highlightedSessionId: '', locateTick: 0, errorMessage: '',
    });
  },

  async loadBotMessages(input): Promise<void> {
    const cleanBotId = input.botId.trim();
    if (!cleanBotId || botStoreMod.useBotStore.getState().selectedBotId !== cleanBotId) return;
    const silent = input.silent === true;
    const isSwitch = get().activeBotId !== cleanBotId;
    if (isSwitch) get().clearForBotSwitch({ botId: cleanBotId });
    const hasPending = get().timelineEntries.some((i) => i.role === 'running-turn' && !i.sessionId);
    if (hasPending || pendingGroupSends.size > 0) return;
    if (!silent) set({ loadingMessages: true, errorMessage: '' });
    const mySeq = ++botMessagesRequestSeq;
    const sendVersion = localTurnSeq;
    const firstPage = get().timelineEntries.length === 0;
    const runningAtStart = get().runningTurns;
    try {
      const messages = await apiClient.fetchBotMessages({ botId: cleanBotId, limit: input.limit, silent });
      if (mySeq !== botMessagesRequestSeq) return;
      const botState = botStoreMod.useBotStore.getState();
      if (botState.selectedBotId !== cleanBotId || get().activeBotId !== cleanBotId) return;
      const botName = botStoreMod.getBotOrGroupName({
        bots: botState.bots, groups: botState.groups, targetId: cleanBotId, fallback: cleanBotId,
      });
      const built = buildEntriesFromBotMessages({ messages, botId: cleanBotId, botName });
      const isGroup = botState.groups.some((g) => g.id === cleanBotId);
      let finalEntries = built.entries;
      if (isGroup) finalEntries = built.entries.filter((e) => e.role !== 'running-turn');
      const prev = get().timelineEntries;
      // 不用旧历史替换刚发出的行或停止新轮询。首屏在途时仅补回最早本地行之前的历史。
      if (sendVersion !== localTurnSeq && prev.length > 0) {
        const before = prev[0]?.timestamp ?? 0;
        if (firstPage) {
          const prefix = finalEntries.filter((row) => row.timestamp < before && row.role !== 'running-turn');
          set({ timelineEntries: [...prefix, ...prev], loadingMessages: false });
        } else if (get().loadingMessages) set({ loadingMessages: false });
        return;
      }

      // 有会话编号后仍由原轮询负责替换对应运行行。请求期间完结的会话也保留终态，
      // 防止迟到的 running 快照把同一轮重新启动。下一次新鲜历史会整段接管已完成会话。
      const protectedSessions = new Set(Object.keys(runningAtStart));
      if (protectedSessions.size) {
        const remote = finalEntries.filter((row) => !protectedSessions.has(row.sessionId));
        const local = prev.filter((row) => protectedSessions.has(row.sessionId));
        finalEntries = [...remote, ...local].sort((a, b) => a.timestamp - b.timestamp);
      }
      const newTurns = Object.values(built.runningTurns).filter((turn) => (
        !isGroup && !protectedSessions.has(turn.sessionId)
      ));
      if (silent && !isSwitch && newTurns.length === 0 && sameTimeline(prev, finalEntries)) {
        if (get().loadingMessages) set({ loadingMessages: false });
        return;
      }
      const runningTurns = { ...get().runningTurns };
      for (const turn of newTurns) runningTurns[turn.sessionId] = turn;
      set({
        activeBotId: cleanBotId, timelineEntries: finalEntries, runningTurns,
        loadingMessages: false, errorMessage: '',
      });
      for (const turn of newTurns) startConcurrentPoll(turn);
    } catch (err: unknown) {
      if (mySeq !== botMessagesRequestSeq) return;
      const sel = botStoreMod.useBotStore.getState().selectedBotId;
      if (sel && sel !== cleanBotId) return;
      set({ loadingMessages: false, errorMessage: commonUtils.extractErrorMessage({ err, fallback: '加载对话历史失败' }) });
    }
  },

  locateSessionInStream(input): void {
    const sid = input.sessionId.trim();
    if (!sid) return;
    const hasMatch = get().timelineEntries.some((i) => i.sessionId === sid);
    set((p) => ({ highlightedSessionId: sid, locateTick: p.locateTick + 1 }));
    if (!hasMatch && get().activeBotId && !get().loadingMessages) {
      void get().loadBotMessages({ botId: get().activeBotId, limit: 500, silent: true });
    }
  },


  // ======================================= 发送消息 =======================================

  async sendMessage(input): Promise<string | undefined> {
    const cleanBotId = input.botId.trim();
    const cleanText = input.text.trim();
    const authMe = uiStoreMod.useUiStore.getState().authMe;
    if (!cleanBotId || !cleanText) return undefined;
    const botState = botStoreMod.useBotStore.getState();
    if (botState.groups.some((g) => g.id === cleanBotId)) {
      const optEntry: types.ChatStreamEntry = {
        id: `user-${nextTurnKey()}`, sessionId: '', role: 'user', text: cleanText, timestamp: Date.now(),
      };
      if (get().activeBotId === cleanBotId) {
        pendingGroupSends.add(optEntry.id);
        set((p) => ({ timelineEntries: [...p.timelineEntries, optEntry], errorMessage: '' }));
      }
      try {
        const res = await apiClient.sendGroupMessage({ groupId: cleanBotId, text: cleanText });
        logger.logLine({
          tag: 'ACTION', from: 'ChatStore', target: 'sendGroupMessage',
          reason: '群聊广播消息', detail: `group=${cleanBotId} delivered=${String(res.deliveredCount)}`,
        });
        const stillHere = () => get().activeBotId === cleanBotId && uiStoreMod.useUiStore.getState().authMe === authMe;
        pendingGroupSends.delete(optEntry.id);
        if (!stillHere()) return res.sessionId;
        await get().loadBotMessages({ botId: cleanBotId, silent: true });
        if (stillHere()) startGroupPoll(cleanBotId);
        return res.sessionId;
      } catch (err: unknown) {
        if (!pendingGroupSends.delete(optEntry.id) || get().activeBotId !== cleanBotId) return undefined;
        set({ errorMessage: `发送群聊消息失败：${commonUtils.extractErrorMessage({ err })}` });
        return undefined;
      }
    }

    const botProfile = botState.bots.find((b) => b.id === input.botId);
    const activeModel = input.model?.trim()
      || botState.selectedModelByBot[input.botId]?.trim() || botProfile?.model.trim() || '';
    const modelSpec = domainUtils.resolveModelReasoningSpec({ models: botState.models, modelId: activeModel });
    const hasLevels = modelSpec.reasoningLevels.length > 0;
    let activeEffort: types.ThinkingEffort | undefined;
    if (hasLevels && input.thinkingEffort !== undefined) {
      const norm = domainUtils.normalizeThinkingEffort({ value: input.thinkingEffort });
      if (norm !== 'default' && modelSpec.reasoningLevels.includes(norm)) activeEffort = norm;
    }
    if (hasLevels && !activeEffort) {
      activeEffort = domainUtils.resolveEffectiveThinkingEffort({
        scopeKey: `bot:${input.botId}`, modelId: activeModel,
        levels: modelSpec.reasoningLevels, defaultLevel: modelSpec.defaultReasoningLevel,
      });
    }

    const nowMs = Date.now();
    const turnKey = nextTurnKey();
    const userEntryId = `user-${turnKey}`;
    const runEntryId = `run-${turnKey}`;
    const optModel = activeModel || undefined;
    const userRow: types.ChatStreamEntry = {
      id: userEntryId, sessionId: '', role: 'user', text: cleanText, timestamp: nowMs,
      sessionModel: optModel, thinkingEffort: activeEffort,
    };
    const runRow: types.ChatStreamEntry = {
      id: runEntryId, sessionId: '', role: 'running-turn', text: '', timestamp: nowMs + 1,
      replyToText: cleanText, turnState: 'running', steps: 0, sessionModel: optModel, thinkingEffort: activeEffort,
    };
    if (get().activeBotId === cleanBotId) {
      set((p) => ({ timelineEntries: [...p.timelineEntries, userRow, runRow], errorMessage: '' }));
    }

    try {
      let executionMode = input.executionMode;
      if (input.source === 'voice') executionMode = domainUtils.readExecutionMode();
      const accepted = await apiClient.sendMessageAsync({
        botId: input.botId, model: optModel, thinkingEffort: activeEffort,
        executionMode, forkFromSessionId: input.forkFromSessionId?.trim() || undefined,
        text: cleanText,
      });
      if (!accepted.ok || !accepted.accepted || !accepted.sessionId) throw new Error('服务端未接收消息');
      const sid = accepted.sessionId;
      if (uiStoreMod.useUiStore.getState().authMe !== authMe) return sid;
      logger.logLine({
        tag: 'ACTION', from: 'ChatStore', target: 'sendMessage',
        reason: '发送并发对话消息', detail: `bot=${input.botId} session=${sid}`,
      });
      if (!get().timelineEntries.some((i) => i.id === runEntryId)) return sid;
      const continuing = get().runningTurns[sid]?.state === 'running' && accepted.status === 'running';
      if (accepted.control || accepted.merged || continuing) {
        set((p) => ({
          timelineEntries: p.timelineEntries
            .filter((i) => i.id !== runEntryId)
            .map((i) => (i.id === userEntryId ? { ...i, sessionId: sid } : i)),
        }));
        return sid;
      }
      const runBotId = accepted.botId || input.botId;
      const runModel = accepted.model?.trim() || activeModel;
      const runEffort = accepted.thinkingEffort ?? activeEffort;
      const runState: types.SessionState = accepted.status === 'merged' ? 'running' : accepted.status;
      const runMeta: types.RunningTurnMeta = {
        sessionId: sid, botId: runBotId, botName: accepted.botName || input.botName, originBotId: runBotId,
        currentBotId: runBotId, handledBotIds: [runBotId], kind: 'front', model: runModel,
        thinkingEffort: runEffort, state: runState, steps: 0, liveReplyPreview: '', promptText: cleanText,
        entryId: runEntryId, baseTranscriptLen: accepted.baseTranscriptLen ?? 0, startedAt: nowMs,
      };
      set((p) => ({
        runningTurns: { ...p.runningTurns, [sid]: runMeta },
        timelineEntries: p.timelineEntries.map((i) => {
          if (i.id !== userEntryId && i.id !== runEntryId) return i;
          return {
            ...i, sessionId: sid, sessionModel: runModel || i.sessionModel,
            thinkingEffort: runEffort ?? i.thinkingEffort,
          };
        }),
      }));
      startConcurrentPoll(runMeta);
      return sid;
    } catch (err: unknown) {
      if (!get().timelineEntries.some((i) => i.id === runEntryId)) return undefined;
      const errText = `发送失败：${commonUtils.extractErrorMessage({ err })}`;
      set((p) => ({
        errorMessage: errText,
        timelineEntries: p.timelineEntries.map((i) => {
          if (i.id !== runEntryId) return i;
          return {
            ...i, id: `${runEntryId}-failed`, sessionId: '', role: 'assistant',
            text: errText, turnState: 'failed', isError: true,
          };
        }),
      }));
      return undefined;
    }
  },


  // ======================================= 手动停止与清理 =======================================

  async stopSessionById(input): Promise<void> {
    const sid = input.sessionId.trim();
    if (!sid) return;
    logger.logLine({
      tag: 'ACTION', from: 'ChatStore', target: 'stopSessionById', reason: '手动停止会话', detail: sid,
    });
    try {
      await apiClient.stopSession({ sessionId: sid });
      const meta = get().runningTurns[sid];
      if (!meta) return;
      const detail = await apiClient.fetchSessionDetail({ sessionId: sid, silent: true });
      if (detail.state !== 'running') finishTurn({ meta, detail });
    } catch (err: unknown) {
      set({ errorMessage: commonUtils.extractErrorMessage({ err }) });
    }
  },

  disposePolls(): void { botMessagesRequestSeq += 1; stopAllPolls(); stopGroupPoll(); },
  setTypingMembers(input): void {
    const id = input.botId.trim();
    if (id) set((p) => ({ typingMembersByBotId: { ...p.typingMembersByBotId, [id]: input.members } }));
  },
  setTypingSnapshot(input): void { set({ typingMembersByBotId: { ...input.snapshot } }); },
}));

/** 显式切换当前激活机器人并重拉新机器人连续聊天流。 */
export function switchActiveBot(input: { readonly botId: string }): void {
  const id = input.botId.trim();
  if (!id || !botStoreMod.useBotStore.getState().selectBot({ botId: id })) return;
  const chat = useChatStore.getState();
  chat.clearForBotSwitch({ botId: id });
  void chat.loadBotMessages({ botId: id });
}


// ======================================= 会话结束与轮询 =======================================

function finishTurn({ meta, detail }: { meta: types.RunningTurnMeta; detail: types.SessionDetail }): void {
  const { sessionId } = meta;
  const state = useChatStore.getState();
  if (state.runningTurns[sessionId]?.entryId !== meta.entryId) return;
  stopPollForSession(sessionId);
  const runningTurns = { ...state.runningTurns };
  delete runningTurns[sessionId];
  const timelineEntries = finalizeRunningEntry({ entries: state.timelineEntries, meta, detail });
  useChatStore.setState({ timelineEntries, runningTurns });
  const log = sessionLogStoreMod.useSessionLogStore.getState();
  log.syncSessionStatus({ sessionId, isRunning: false, model: detail.model });
  if (log.open && log.targetSessionId === sessionId) void log.refreshSessionLog({ silent: true });
}

function startConcurrentPoll(meta: types.RunningTurnMeta): void {
  const { sessionId } = meta;
  stopPollForSession(sessionId);
  let inFlight = false;
  const timer = window.setInterval(() => { if (!document.hidden && !inFlight) void pollOnce(); }, SESSION_POLL_MS);
  pollersBySession.set(sessionId, timer);

  async function pollOnce(): Promise<void> {
    inFlight = true;
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId, silent: true });
      if (pollersBySession.get(sessionId) !== timer) return;
      if (detail.state === 'running') { applyPollRunningDetail({ meta, detail }); return; }
      finishTurn({ meta, detail });
      domainUtils.triggerNewMessageAttention({ label: '🔔 新消息' });
      uiStoreMod.useUiStore.getState().completeGuideStep({ stepId: 'send-first-chat' });
    } catch { /* 临时离线时保留占位行，下次再查。 */ }
    finally { inFlight = false; }
  }
}

function startGroupPoll(groupId: string): void {
  stopGroupPoll();
  let remaining = 20;
  let total = 0;
  let lastCount = useChatStore.getState().timelineEntries.length;
  let inFlight = false;
  const timer = window.setInterval(() => {
    if (inFlight || document.hidden) return;
    const chat = useChatStore.getState();
    if (chat.activeBotId !== groupId || botStoreMod.useBotStore.getState().selectedBotId !== groupId) {
      stopGroupPoll();
      return;
    }
    inFlight = true;
    void chat.loadBotMessages({ botId: groupId, silent: true }).finally(() => {
      if (groupTimerId !== timer) return;
      const latest = useChatStore.getState().timelineEntries.length;
      remaining -= 1;
      total += 1;
      if (latest > lastCount) remaining = Math.max(remaining, 10);
      lastCount = latest;
      inFlight = false;
      if (remaining <= 0 || total >= 48) stopGroupPoll();
    });
  }, GROUP_POLL_MS);
  groupTimerId = timer;
}

function applyPollRunningDetail({ meta, detail }: { meta: types.RunningTurnMeta; detail: types.SessionDetail }): void {
  const now = useChatStore.getState();
  const prevMeta = now.runningTurns[meta.sessionId];
  if (prevMeta?.entryId !== meta.entryId) return;
  const model = detail.model.trim() || prevMeta.model;
  const thinkingEffort = detail.thinkingEffort ?? prevMeta.thinkingEffort;
  if (model === prevMeta.model && thinkingEffort === prevMeta.thinkingEffort
    && detail.state === prevMeta.state && detail.steps === prevMeta.steps
    && detail.reply === prevMeta.liveReplyPreview) return;
  const nextRunning = {
    ...now.runningTurns,
    [meta.sessionId]: {
      ...prevMeta, model, thinkingEffort,
      state: detail.state, steps: detail.steps, liveReplyPreview: detail.reply,
    },
  };
  const timelineEntries = now.timelineEntries.map((item) => {
    if (item.id !== meta.entryId) return item;
    return {
      ...item, sessionId: detail.id, text: detail.reply, steps: detail.steps, turnState: detail.state,
      sessionModel: detail.model.trim() || item.sessionModel,
      thinkingEffort: detail.thinkingEffort ?? item.thinkingEffort,
    };
  });
  useChatStore.setState({ timelineEntries, runningTurns: nextRunning });
  if (detail.model.trim()) {
    sessionLogStoreMod.useSessionLogStore.getState().syncSessionStatus({
      sessionId: meta.sessionId, isRunning: true, model: detail.model,
    });
  }
}
