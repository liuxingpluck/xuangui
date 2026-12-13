/** Web B1 · 桌面与手机聊天。读 sendMessage → startConcurrentPoll → finishTurn，手动停止看 stopSessionById。 */
import * as zustand from 'zustand';
import * as apiClient from './core/ApiClient.ts';
import * as logger from './core/Logger.ts';
import type * as types from './types/Types.ts';
import * as commonUtils from './utils/CommonUtils.ts';
import * as domainUtils from './utils/DomainUtils.ts';
import * as botStoreMod from './stores/BotStore.ts';
import * as mapStoreMod from './stores/MapStore.ts';
import * as sessionLogStoreMod from './stores/SessionLogStore.ts';
import * as uiStoreMod from './stores/UiStore.ts';
import { buildEntriesFromBotMessages, finalizeRunningEntry } from './utils/ChatTimeline.ts';


/** 单条正在处理/敲键盘成员状态快照（零 CPU SSE 实时推送）。 */
export interface ChatTypingMember {
  readonly id: string;        /** 成员 ID 或 workerId */
  readonly name: string;      /** 成员展示名称 */
  readonly sessionId: string; /** 关联触发会话编号 */
}


/** 机器人连续聊天流与并发会话状态切片契约。 */
export interface ChatStoreState {
  readonly activeBotId: string;                                           /** 当前连续聊天流归属的机器人 ID */
  readonly typingMembersByBotId: Record<string, readonly ChatTypingMember[]>; /** 按 botId 索引的敲键盘成员 */
  readonly timelineEntries: readonly types.ChatStreamEntry[];             /** 主聊天流展示条目数组 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>; /** 当前并发运行中会话字典 */
  readonly loadingMessages: boolean;                                      /** 是否正在加载聊天历史记录 */
  readonly highlightedSessionId: string;                                  /** 定位跳转高亮的会话编号 */
  readonly locateTick: number;                                            /** 定位跳转递增计数器 */
  readonly errorMessage: string;                                          /** 最近一次对话错误提示 */
  /** 拉取指定机器人连续聊天历史消息流 */
  readonly loadBotMessages: (input: {
    readonly botId: string; readonly limit?: number; readonly silent?: boolean;
  }) => Promise<void>;
  /** 切换机器人时清空旧消息流并重置轮询态 */
  readonly clearForBotSwitch: (input: { readonly botId: string }) => void;
  /** 在主聊天流中定位并高亮指定会话条目 */
  readonly locateSessionInStream: (input: { readonly sessionId: string }) => void;
  /** 发送人类消息并启动对应并发回合静默轮询 */
  readonly sendMessage: (input: {
    readonly botId: string; readonly botName: string; readonly model?: string;
    readonly thinkingEffort?: types.ThinkingEffort; readonly executionMode?: 'auto' | 'approve';
    readonly text: string; readonly forkFromSessionId?: string;
  }) => Promise<string | undefined>;
  /** 主动中止指定会话的并发执行并回收轮询 */
  readonly stopSessionById: (input: { readonly sessionId: string }) => Promise<void>;
  /** 页面卸载或切离时统一释放全部活跃轮询 */
  readonly disposePolls: () => void;
  /** 更新指定机器人或群聊的实时敲键盘成员列表 */
  readonly setTypingMembers: (input: {
    readonly botId: string; readonly members: readonly ChatTypingMember[];
  }) => void;
  /** 用服务端全量快照覆盖各机器人敲键盘状态映射 */
  readonly setTypingSnapshot: (input: {
    readonly snapshot: Record<string, readonly ChatTypingMember[]>;
  }) => void;
}


// ======================================= 管理轮询定时器 =======================================
/** 单会话并发运行态静默轮询间隔（毫秒）。 */
const SESSION_POLL_MS = 2_000;


/** 多 AI 群聊广播后的温和短周期刷新间隔（毫秒）。 */
const GROUP_POLL_MS = 2_500;


/** 按 20 位会话 ID 索引的活跃轮询定时器编号。 */
const pollersBySession = new Map<string, number>();


/** 前端本地乐观条目唯一递增序号与历史拉取防乱序序号。 */
let localTurnSeq = 0;
let botMessagesRequestSeq = 0;


/** 群聊短周期刷新定时器与节拍状态变量。 */
let groupTimerId: number | undefined;


/** 生成唯一局部消息主键前缀。 */
function nextTurnKey(): string {
  return `${String(Date.now())}-${String(++localTurnSeq)}`;
}


/** 停止指定会话的并发运行态静默轮询。 */
function stopPollForSession(sessionId: string): void {
  window.clearInterval(pollersBySession.get(sessionId));
  pollersBySession.delete(sessionId);
}


/** 切换页面或聊天记录时取消之前的单聊轮询。 */
function stopAllPolls(): void {
  for (const timer of pollersBySession.values()) window.clearInterval(timer);
  pollersBySession.clear();
}


/** 停止当前群聊刷新。 */
function stopGroupPoll(): void {
  window.clearInterval(groupTimerId);
  groupTimerId = undefined;
}


// ======================================= 切换机器人与读取历史 =======================================
/** 全局机器人连续聊天流 Zustand 5 Store 实例。 */
export const useChatStore = zustand.create<ChatStoreState>((set, get) => ({
  activeBotId: '', typingMembersByBotId: {}, timelineEntries: [], runningTurns: {},
  loadingMessages: false, highlightedSessionId: '', locateTick: 0, errorMessage: '',


  /** 切换机器人前清理旧轮询任务并重置加载视图。 */
  clearForBotSwitch(input): void {
    get().disposePolls();
    set({
      activeBotId: input.botId.trim(), timelineEntries: [], runningTurns: {},
      loadingMessages: true, highlightedSessionId: '', errorMessage: '',
    });
  },


  /** 加载指定机器人的连续聊天流并自动接管活跃 running 并发会话轮询。 */
  async loadBotMessages(input): Promise<void> {
    const cleanBotId = input.botId.trim();
    if (!cleanBotId) return;
    const silent = input.silent === true;
    const isSwitch = get().activeBotId !== cleanBotId;
    const hasPending = get().timelineEntries.some((i) => i.role === 'running-turn' && !i.sessionId);
    if (!isSwitch && silent && hasPending) return;
    if (isSwitch) get().clearForBotSwitch({ botId: cleanBotId });
    else if (!silent) set({ loadingMessages: true, errorMessage: '' });
    const mySeq = ++botMessagesRequestSeq;
    try {
      const messages = await apiClient.fetchBotMessages({ botId: cleanBotId, limit: input.limit, silent });
      if (mySeq !== botMessagesRequestSeq) return;
      const botState = botStoreMod.useBotStore.getState();
      if (botState.selectedBotId && botState.selectedBotId !== cleanBotId) return;
      const botName = botStoreMod.getBotOrGroupName({
        bots: botState.bots, groups: botState.groups, targetId: cleanBotId, fallback: cleanBotId,
      });
      const built = buildEntriesFromBotMessages({ messages, botId: cleanBotId, botName });
      const isGroup = botState.groups.some((g) => g.id === cleanBotId);
      let finalEntries = built.entries;
      if (isGroup) finalEntries = built.entries.filter((e) => e.role !== 'running-turn');
      const finalRunning = isGroup ? {} : built.runningTurns;
      const prev = get().timelineEntries;
      const prevLast = prev[prev.length - 1];
      const nextLast = finalEntries[finalEntries.length - 1];
      const sameLast = prev.length === finalEntries.length
        && (prev.length === 0 || (prevLast?.id === nextLast?.id && prevLast?.text === nextLast?.text));
      const noRun = Object.keys(finalRunning).length === 0 && Object.keys(get().runningTurns).length === 0;
      if (silent && !isSwitch && noRun && sameLast) return;
      stopAllPolls();
      set({
        activeBotId: cleanBotId, timelineEntries: finalEntries, runningTurns: finalRunning,
        loadingMessages: false, errorMessage: '',
      });
      for (const turn of Object.values(finalRunning)) startConcurrentPoll(turn);
    } catch (err: unknown) {
      if (mySeq !== botMessagesRequestSeq) return;
      const sel = botStoreMod.useBotStore.getState().selectedBotId;
      if (sel && sel !== cleanBotId) return;
      const errorMessage = commonUtils.extractErrorMessage({ err, fallback: '加载对话历史失败' });
      set({ loadingMessages: false, errorMessage });
    }
  },


  /** 在连续聊天流中滚动并高亮对应 20 位并发会话的消息。 */
  locateSessionInStream(input): void {
    const sid = input.sessionId.trim();
    if (!sid) return;
    const hasMatch = get().timelineEntries.some((i) => i.sessionId === sid);
    set((p) => ({ highlightedSessionId: sid, locateTick: p.locateTick + 1 }));
    if (!hasMatch && get().activeBotId && !get().loadingMessages) {
      void get().loadBotMessages({ botId: get().activeBotId, limit: 500, silent: true }).then(() => {
        if (get().highlightedSessionId === sid) set((p) => ({ locateTick: p.locateTick + 1 }));
      });
    }
  },


  // ======================================= 发送消息 =======================================
  /** 非阻塞并发提交对话消息（支持群聊广播与普通机器人并发会话）。 */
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
        set((p) => ({ timelineEntries: [...p.timelineEntries, optEntry], errorMessage: '' }));
      }
      try {
        const res = await apiClient.sendGroupMessage({ groupId: cleanBotId, text: cleanText });
        logger.logLine({
          tag: 'ACTION', from: 'ChatStore', target: 'sendGroupMessage',
          reason: '群聊广播消息', detail: `group=${cleanBotId} delivered=${String(res.deliveredCount)}`,
        });
        const stillHere = () => get().activeBotId === cleanBotId
          && uiStoreMod.useUiStore.getState().authMe === authMe;
        if (!stillHere()) return res.sessionId;
        await get().loadBotMessages({ botId: cleanBotId, silent: true });
        if (stillHere()) startGroupPoll(cleanBotId);
        return res.sessionId;
      } catch (err: unknown) {
        if (get().activeBotId !== cleanBotId) return undefined;
        set({ errorMessage: `发送群聊消息失败：${commonUtils.extractErrorMessage({ err })}` });
        return undefined;
      }
    }


    // ======================================= 选择模型与思考档位 =======================================
    const botProfile = botState.bots.find((b) => b.id === input.botId);
    const activeModel = input.model?.trim()
      || botState.selectedModelByBot[input.botId]?.trim()
      || botProfile?.model.trim() || '';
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


    // ======================================= 显示待发送消息并提交 =======================================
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
    // 全局语音可以发给另一个机器人，不能把它的消息显示在当前窗口。
    if (get().activeBotId === cleanBotId) {
      set((p) => ({ timelineEntries: [...p.timelineEntries, userRow, runRow], errorMessage: '' }));
    }


    try {
      const accepted = await apiClient.sendMessageAsync({
        botId: input.botId, model: optModel, thinkingEffort: activeEffort,
        executionMode: input.executionMode, forkFromSessionId: input.forkFromSessionId?.trim() || undefined,
        text: cleanText,
      });
      const sid = accepted.sessionId;
      if (uiStoreMod.useUiStore.getState().authMe !== authMe) return sid;
      logger.logLine({
        tag: 'ACTION', from: 'ChatStore', target: 'sendMessage',
        reason: '发送并发对话消息', detail: `bot=${input.botId} session=${sid}`,
      });
      if (!get().timelineEntries.some((i) => i.id === runEntryId)) return sid;
      if (accepted.merged === true) {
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
        entryId: runEntryId, baseTranscriptLen: 0, startedAt: nowMs,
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
  /** 独立喊停指定 20 位并发运行中会话并同步其最终轨迹状态。 */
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


  /** 清理全部轮询与更新正在处理成员状态。 */
  disposePolls(): void {
    botMessagesRequestSeq += 1;
    stopAllPolls();
    stopGroupPoll();
  },
  setTypingMembers(input): void {
    const id = input.botId.trim();
    if (id) set((p) => ({ typingMembersByBotId: { ...p.typingMembersByBotId, [id]: input.members } }));
  },
  setTypingSnapshot(input): void { set({ typingMembersByBotId: { ...input.snapshot } }); },
}));


/** 显式切换当前激活机器人并联动清空会话地图选中态、重拉新机器人连续聊天流。 */
export function switchActiveBot(input: { readonly botId: string }): void {
  const id = input.botId.trim();
  if (!id || !botStoreMod.useBotStore.getState().selectBot({ botId: id })) return;
  mapStoreMod.useMapStore.getState().clearForBotSwitch();
  const chat = useChatStore.getState();
  chat.clearForBotSwitch({ botId: id });
  void chat.loadBotMessages({ botId: id });
}


// ======================================= 会话结束与轮询 =======================================
/** 轮询结束、手动停止都用同一个入口替换占位行。忽略上一次聊天的迟到回执。 */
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


/** 同场会话只允许一个定时器，上一条请求没结束就跳过本次。 */
function startConcurrentPoll(meta: types.RunningTurnMeta): void {
  const { sessionId, botId } = meta;
  stopPollForSession(sessionId);
  let inFlight = false;
  const timer = window.setInterval(() => {
    if (!document.hidden && !inFlight) void pollOnce();
  }, SESSION_POLL_MS);
  pollersBySession.set(sessionId, timer);


  async function pollOnce(): Promise<void> {
    inFlight = true;
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId, silent: true });
      if (pollersBySession.get(sessionId) !== timer) return;
      if (detail.state === 'running') {
        applyPollRunningDetail({ meta, detail });
        return;
      }
      finishTurn({ meta, detail });
      domainUtils.triggerNewMessageAttention({ label: '🔔 新消息' });
      uiStoreMod.useUiStore.getState().completeGuideStep({ stepId: 'send-first-chat' });
      const map = mapStoreMod.useMapStore.getState();
      if (map.workspaceView === 'map' && botStoreMod.useBotStore.getState().selectedBotId === botId) {
        void map.loadMapSnapshot({ botId, silent: true });
      }
    } catch {
      // 临时离线时保留占位行，下次再查。
    } finally {
      inFlight = false;
    }
  }
}


// ======================================= 群聊刷新 =======================================
/** 群聊先等 20 次，有新消息就至少再等 10 次，总计最多 48 次。 */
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


// ======================================= 更新运行状态 =======================================
/** 同步单拍轮询运行中详情到聊天流与轨迹抽屉。 */
function applyPollRunningDetail({ meta, detail }: {
  meta: types.RunningTurnMeta;    /** 轮询目标 */
  detail: types.SessionDetail;    /** 运行中的会话 */
}): void {
  const now = useChatStore.getState();
  if (!now.timelineEntries.some((i) => i.id === meta.entryId)) return;
  const prevMeta = now.runningTurns[meta.sessionId];
  const nextRunning = { ...now.runningTurns };
  if (prevMeta) {
    nextRunning[meta.sessionId] = {
      ...prevMeta, model: detail.model.trim() || prevMeta.model,
      thinkingEffort: detail.thinkingEffort ?? prevMeta.thinkingEffort,
      state: detail.state, steps: detail.steps, liveReplyPreview: detail.reply,
    };
  }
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
