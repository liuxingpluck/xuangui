/**
 * 积木 AI 机器人统一连续聊天流与并发执行会话状态切片（Zustand 5）。
 * 1. 核心职责：加载指定机器人连续历史消息流（`GET ./api/bots/:botId/messages`），自动接管运行中并发会话的 2 秒静默轮询。
 * 2. 并发与群聊：支持非阻塞并发发消息、1 秒合帧入队、多 AI 群聊广播短周期刷新、单会话独立中止与 SSE 敲键盘状态同步。
 * 3. 协作模块：复用 `DomainUtils.pairSessionTools` 统一配对工具调用与返回结果；协同 `BotStore`、`MapStore`、`SessionLogStore`、`UiStore`。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as domainUtils from '../utils/DomainUtils.ts';
import * as botStoreMod from './BotStore.ts';
import * as mapStoreMod from './MapStore.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as uiStoreMod from './UiStore.ts';

//==========================================================
// 状态契约、轮询周期常量与模块内部运行态
//==========================================================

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

/** 单会话并发运行态静默轮询间隔（毫秒）。 */
const SESSION_POLL_MS = 2_000;

/** 多 AI 群聊广播后的温和短周期刷新间隔（毫秒）。 */
const GROUP_POLL_MS = 2_500;

/** 按 20 位会话 ID 索引的活跃轮询清理回调表。 */
const pollersBySession = new Map<string, () => void>();

/** 前端本地乐观条目唯一递增序号与历史拉取防乱序序号。 */
let localTurnSeq = 0;
let botMessagesRequestSeq = 0;

/** 群聊短周期刷新定时器与节拍状态变量。 */
let groupTimerId: number | undefined;
let groupTargetId = '';
let groupInFlight = false;
let groupRemTicks = 0;
let groupTotalTicks = 0;
let groupLastCount = 0;

//==========================================================
// 轮询生命周期控制与消息流归并辅助函数
//==========================================================

/** 生成唯一局部消息主键前缀。 */
function nextTurnKey(): string {
  return `${String(Date.now())}-${String(++localTurnSeq)}`;
}

/** 停止指定会话的并发运行态静默轮询。 */
function stopPollForSession(sessionId: string): void {
  const fn = pollersBySession.get(sessionId);
  if (fn) { pollersBySession.delete(sessionId); fn(); }
}

/** 停止当前全部活跃并发会话的静默轮询并清空映射表。 */
function stopAllPolls(): void {
  for (const fn of [...pollersBySession.values()]) fn();
  pollersBySession.clear();
}

/** 停止多 AI 群聊短周期刷新定时器并复位节拍计数状态。 */
function stopGroupPoll(): void {
  if (groupTimerId !== undefined) { window.clearInterval(groupTimerId); groupTimerId = undefined; }
  groupTargetId = '';
  groupInFlight = false;
  groupRemTicks = 0;
  groupTotalTicks = 0;
  groupLastCount = 0;
}

/** 移除 runningTurns 字典中的指定会话条目。 */
function dropRunningTurn(
  turns: Readonly<Record<string, types.RunningTurnMeta>>,
  sessionId: string,
): Readonly<Record<string, types.RunningTurnMeta>> {
  const out: Record<string, types.RunningTurnMeta> = {};
  for (const [k, v] of Object.entries(turns)) {
    if (k !== sessionId) out[k] = v;
  }
  return out;
}

/** 将后端连续聊天记录转换为 Virtuoso 消息流条目与运行中并发回合元数据。 */
function buildEntriesFromBotMessages(
  messages: readonly types.BotChatMessage[],
  botId: string,
  botName: string,
): {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
} {
  // 1. 顺序扫描历史消息，聚合每个并发会话的最新状态、提问预览与消息位置
  const out: types.ChatStreamEntry[] = [];
  const lastIdxBySid = new Map<string, number>();
  const lastPromptBySid = new Map<string, string>();
  const countBySid = new Map<string, number>();
  const lastRoleBySid = new Map<string, string>();
  const infoBySid = new Map<string, {
    readonly state?: types.SessionState; readonly steps?: number; readonly model?: string;
    readonly thinkingEffort?: types.ThinkingEffort; readonly updatedAt: number;
  }>();

  for (const msg of messages) {
    const sid = msg.sessionId;
    let effort = msg.thinkingEffort;
    if (sid) {
      countBySid.set(sid, (countBySid.get(sid) ?? 0) + 1);
      lastRoleBySid.set(sid, msg.role);
      const prev = infoBySid.get(sid);
      effort = effort ?? prev?.thinkingEffort;
      infoBySid.set(sid, {
        state: msg.sessionState, steps: msg.sessionSteps, model: msg.sessionModel,
        thinkingEffort: effort, updatedAt: msg.createdAt,
      });
    }
    const isUser = msg.role === 'user';
    if (isUser && sid && msg.content.trim()) lastPromptBySid.set(sid, msg.content);
    let role: types.ChatStreamRole = 'assistant';
    if (isUser) role = 'user';
    else if (msg.role === 'toolResult') role = 'toolResult';
    const originPrompt = role === 'assistant' && sid ? lastPromptBySid.get(sid)?.trim() : undefined;
    out.push({
      id: msg.id, sessionId: sid, role, text: msg.content, timestamp: msg.createdAt,
      toolCalls: isUser ? undefined : msg.toolCalls, toolCallId: isUser ? undefined : msg.toolCallId,
      isError: isUser ? undefined : msg.isError, replyToText: originPrompt || undefined,
      turnState: msg.sessionState, steps: msg.sessionSteps, sessionModel: msg.sessionModel,
      thinkingEffort: effort, channel: msg.channel, sender: msg.sender,
    });
    if (sid) lastIdxBySid.set(sid, out.length - 1);
  }


  // 2. 为运行中会话生成底部动态占位条，并为已停止/失败的无回复提问补齐状态尾卡
  const runningTurns: Record<string, types.RunningTurnMeta> = {};
  const runningEntries: types.ChatStreamEntry[] = [];
  const tailByIdx = new Map<number, types.ChatStreamEntry>();
  for (const [sid, info] of infoBySid.entries()) {
    const promptText = lastPromptBySid.get(sid) ?? '';
    if (info.state === 'running') {
      const entryId = `run-${sid}`;
      const steps = info.steps ?? 0;
      const model = info.model ?? '';
      runningEntries.push({
        id: entryId, sessionId: sid, role: 'running-turn', text: '', timestamp: info.updatedAt,
        replyToText: promptText, turnState: 'running', steps, sessionModel: model, thinkingEffort: info.thinkingEffort,
      });
      runningTurns[sid] = {
        sessionId: sid, botId, botName, model, thinkingEffort: info.thinkingEffort, state: 'running', steps,
        liveReplyPreview: '', promptText, entryId, baseTranscriptLen: countBySid.get(sid) ?? 0,
        startedAt: info.updatedAt,
      };
      continue;
    }
    const isTerminalUserTail = (info.state === 'stopped' || info.state === 'failed')
      && lastRoleBySid.get(sid) === 'user';
    if (!isTerminalUserTail) continue;
    const tailText = info.state === 'failed' ? '执行失败' : '已停止生成';
    const card: types.ChatStreamEntry = {
      id: `${sid}-tail-status`, sessionId: sid, role: 'assistant',
      text: tailText, timestamp: info.updatedAt, replyToText: promptText,
      turnState: info.state, steps: info.steps, sessionModel: info.model, thinkingEffort: info.thinkingEffort,
      isError: info.state === 'failed',
    };
    const anchor = lastIdxBySid.get(sid);
    if (anchor !== undefined) tailByIdx.set(anchor, card);
    else runningEntries.push(card);
  }


  // 3. 合并基础流、状态尾卡与运行占位条，并完成工具调用与返回结果配对
  const finalOut: types.ChatStreamEntry[] = [];
  out.forEach((row, i) => {
    finalOut.push(row);
    const tail = tailByIdx.get(i);
    if (tail) finalOut.push(tail);
  });
  finalOut.push(...runningEntries);
  return { entries: domainUtils.pairSessionTools({ entries: finalOut }), runningTurns };
}

/** 从终态会话详情截取本轮新增消息并替换运行占位条目。 */
function finalizeRunningEntry(
  entries: readonly types.ChatStreamEntry[],
  runEntryId: string,
  promptText: string,
  baseLen: number,
  detail: types.SessionDetail,
): readonly types.ChatStreamEntry[] {
  const anchor = entries.find((i) => i.id === runEntryId);
  const resolvedEffort = detail.thinkingEffort ?? anchor?.thinkingEffort;
  const replacement: types.ChatStreamEntry[] = [];
  let skippedOwnUser = false;
  detail.transcript.slice(baseLen).forEach((msg, idx) => {
    if (msg.role === 'user' && !skippedOwnUser) { skippedOwnUser = true; return; }
    let replyOrigin: string | undefined;
    if (msg.role === 'assistant' && promptText.trim()) replyOrigin = promptText;
    replacement.push({
      id: `${runEntryId}-done-${String(idx)}-${String(msg.timestamp)}`, sessionId: detail.id, role: msg.role,
      text: msg.text, timestamp: msg.timestamp, toolCalls: msg.toolCalls, toolCallId: msg.toolCallId,
      isError: msg.isError, replyToText: replyOrigin, turnState: detail.state, steps: detail.steps,
      sessionModel: detail.model, thinkingEffort: msg.thinkingEffort ?? resolvedEffort,
    });
  });
  if (replacement.length === 0) {
    let fallbackText = detail.reply.trim();
    if (!fallbackText && detail.state === 'stopped') fallbackText = '已由用户手动终止生成';
    else if (!fallbackText && detail.state === 'failed') fallbackText = '本轮对话执行失败';
    else if (!fallbackText) fallbackText = '正在思考中…';
    replacement.push({
      id: `${runEntryId}-final`, sessionId: detail.id, role: 'assistant', text: fallbackText,
      timestamp: detail.updatedAt, replyToText: promptText, turnState: detail.state, steps: detail.steps,
      sessionModel: detail.model, thinkingEffort: resolvedEffort, isError: detail.state === 'failed',
    });
  }
  const nextEntries: types.ChatStreamEntry[] = [];
  let replaced = false;
  for (const item of entries) {
    if (item.id === runEntryId) { nextEntries.push(...replacement); replaced = true; }
    else nextEntries.push(item);
  }
  return replaced ? domainUtils.pairSessionTools({ entries: nextEntries }) : entries;
}

//==========================================================
// 并发轮询调度器（单会话 2s 轮询与群聊 2.5s 短周期刷新）
//==========================================================

/** 同步单拍轮询运行中详情到聊天流与轨迹抽屉。 */
function applyPollRunningDetail(
  args: { readonly sessionId: string; readonly runEntryId: string },
  detail: types.SessionDetail,
): void {
  const now = useChatStore.getState();
  if (!now.timelineEntries.some((i) => i.id === args.runEntryId)) return;
  const prevMeta = now.runningTurns[args.sessionId];
  const nextRunning = { ...now.runningTurns };
  if (prevMeta) {
    nextRunning[args.sessionId] = {
      ...prevMeta, model: detail.model.trim() || prevMeta.model,
      thinkingEffort: detail.thinkingEffort ?? prevMeta.thinkingEffort,
      state: detail.state, steps: detail.steps, liveReplyPreview: detail.reply,
    };
  }
  const timelineEntries = now.timelineEntries.map((item) => {
    if (item.id !== args.runEntryId) return item;
    return {
      ...item, sessionId: detail.id, text: detail.reply, steps: detail.steps, turnState: detail.state,
      sessionModel: detail.model.trim() || item.sessionModel,
      thinkingEffort: detail.thinkingEffort ?? item.thinkingEffort,
    };
  });
  useChatStore.setState({ timelineEntries, runningTurns: nextRunning });
  if (detail.model.trim()) {
    sessionLogStoreMod.useSessionLogStore.getState().syncSessionStatus({
      sessionId: args.sessionId, isRunning: true, model: detail.model,
    });
  }
}

/** 为指定并发会话启动 2 秒静默轮询，运行中更新步数，终态到达后一次性整块刷新。 */
function startConcurrentPoll(args: {
  readonly sessionId: string; readonly botId: string; readonly runEntryId: string;
  readonly promptText: string; readonly baseTranscriptLen: number;
}): void {
  // 1. 清理同会话旧轮询并初始化防重入与停止标记
  stopPollForSession(args.sessionId);
  let stopped = false;
  let inFlight = false;


  // 2. 定义单次静默探测与终态收敛回调（同步轨迹抽屉与会话地图）
  const pollOnce = async (): Promise<void> => {
    if (stopped || inFlight) return;
    const state = useChatStore.getState();
    if (!state.timelineEntries.some((i) => i.id === args.runEntryId)) {
      stopPollForSession(args.sessionId);
      if (state.runningTurns[args.sessionId]) {
        useChatStore.setState({ runningTurns: dropRunningTurn(state.runningTurns, args.sessionId) });
      }
      return;
    }
    inFlight = true;
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId: args.sessionId, silent: true });
      if (stopped) return;
      if (detail.state === 'running') { applyPollRunningDetail(args, detail); return; }
      stopPollForSession(args.sessionId);
      const now = useChatStore.getState();
      if (now.timelineEntries.some((i) => i.id === args.runEntryId)) {
        const nextEntries = finalizeRunningEntry(
          now.timelineEntries, args.runEntryId, args.promptText, args.baseTranscriptLen, detail,
        );
        useChatStore.setState({
          timelineEntries: nextEntries, runningTurns: dropRunningTurn(now.runningTurns, args.sessionId),
        });
      } else if (now.runningTurns[args.sessionId]) {
        useChatStore.setState({ runningTurns: dropRunningTurn(now.runningTurns, args.sessionId) });
      }
      domainUtils.triggerNewMessageAttention({ label: '🔔 新消息' });
      uiStoreMod.useUiStore.getState().completeGuideStep({ stepId: 'send-first-chat' });
      const logStore = sessionLogStoreMod.useSessionLogStore.getState();
      logStore.syncSessionStatus({ sessionId: args.sessionId, isRunning: false, model: detail.model });
      if (logStore.open && logStore.targetSessionId === args.sessionId) {
        void logStore.refreshSessionLog({ silent: true });
      }
      const mapStore = mapStoreMod.useMapStore.getState();
      if (mapStore.workspaceView === 'map' && botStoreMod.useBotStore.getState().selectedBotId === args.botId) {
        void mapStore.loadMapSnapshot({ botId: args.botId, silent: true });
      }
    } catch {
      return;
    } finally {
      inFlight = false;
    }
  };


  // 3. 注册 2 秒周期定时器与句柄清理函数（隐藏页签时跳过探测）
  const timerId = window.setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void pollOnce();
  }, SESSION_POLL_MS);
  pollersBySession.set(args.sessionId, () => { stopped = true; window.clearInterval(timerId); });
}

/** 启动温和的 2.5 秒群聊短周期静默刷新以接住多 AI 陆续回复。 */
function startGroupPoll(groupId: string): void {
  stopGroupPoll();
  groupTargetId = groupId;
  groupRemTicks = 20;
  groupTotalTicks = 0;
  groupLastCount = useChatStore.getState().timelineEntries.length;
  groupTimerId = window.setInterval(() => {
    if (groupTimerId === undefined || groupInFlight) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const sel = botStoreMod.useBotStore.getState().selectedBotId;
    if (sel !== groupTargetId || useChatStore.getState().activeBotId !== groupTargetId) { stopGroupPoll(); return; }
    groupInFlight = true;
    groupRemTicks -= 1;
    groupTotalTicks += 1;
    void useChatStore.getState().loadBotMessages({ botId: groupTargetId, silent: true }).finally(() => {
      const latest = useChatStore.getState().timelineEntries.length;
      if (latest > groupLastCount) { groupLastCount = latest; if (groupRemTicks < 10) groupRemTicks = 10; }
      groupInFlight = false;
      if (groupRemTicks <= 0 || groupTotalTicks >= 48) stopGroupPoll();
    });
  }, GROUP_POLL_MS);
}

//==========================================================
// 连续聊天流 Zustand 5 Store 与机器人切换联动入口
//==========================================================

/** 全局机器人连续聊天流 Zustand 5 Store 实例。 */
export const useChatStore = zustand.create<ChatStoreState>((set, get) => ({
  activeBotId: '', typingMembersByBotId: {}, timelineEntries: [], runningTurns: {},
  loadingMessages: false, highlightedSessionId: '', locateTick: 0, errorMessage: '',

  /** 切换机器人前清理旧轮询任务并重置加载视图。 */
  clearForBotSwitch(input): void {
    botMessagesRequestSeq += 1;
    stopAllPolls();
    stopGroupPoll();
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
    const mySeq = ++botMessagesRequestSeq;
    if (isSwitch) {
      stopAllPolls();
      stopGroupPoll();
      set({
        activeBotId: cleanBotId, timelineEntries: [], runningTurns: {},
        loadingMessages: true, highlightedSessionId: '', errorMessage: '',
      });
    } else if (!silent) {
      set({ loadingMessages: true, errorMessage: '' });
    }
    try {
      const messages = await apiClient.fetchBotMessages({ botId: cleanBotId, limit: input.limit, silent });
      if (mySeq !== botMessagesRequestSeq) return;
      const botState = botStoreMod.useBotStore.getState();
      if (botState.selectedBotId && botState.selectedBotId !== cleanBotId) return;
      const botName = botStoreMod.getBotOrGroupName({
        bots: botState.bots, groups: botState.groups, targetId: cleanBotId, fallback: cleanBotId,
      });
      const built = buildEntriesFromBotMessages(messages, cleanBotId, botName);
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
      for (const t of Object.values(finalRunning)) {
        startConcurrentPoll({
          sessionId: t.sessionId, botId: cleanBotId, runEntryId: t.entryId,
          promptText: t.promptText, baseTranscriptLen: t.baseTranscriptLen,
        });
      }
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

  /** 非阻塞并发提交对话消息（支持群聊广播与普通机器人并发会话）。 */
  async sendMessage(input): Promise<string | undefined> {
    const cleanBotId = input.botId.trim();
    const cleanText = input.text.trim();
    if (!cleanBotId || !cleanText) return undefined;
    const botState = botStoreMod.useBotStore.getState();
    if (botState.groups.some((g) => g.id === cleanBotId)) {
      const optEntry: types.ChatStreamEntry = {
        id: `user-${nextTurnKey()}`, sessionId: '', role: 'user', text: cleanText, timestamp: Date.now(),
      };
      set((p) => ({ timelineEntries: [...p.timelineEntries, optEntry], errorMessage: '' }));
      try {
        const res = await apiClient.sendGroupMessage({ groupId: cleanBotId, text: cleanText });
        logger.logLine({
          tag: 'ACTION', from: 'ChatStore', target: 'sendGroupMessage',
          reason: '群聊广播消息', detail: `group=${cleanBotId} delivered=${String(res.deliveredCount)}`,
        });
        if (get().activeBotId === cleanBotId) {
          await get().loadBotMessages({ botId: cleanBotId, silent: true });
          startGroupPoll(cleanBotId);
        }
        return res.sessionId;
      } catch (err: unknown) {
        set({ errorMessage: `发送群聊消息失败：${commonUtils.extractErrorMessage({ err })}` });
        return undefined;
      }
    }

    // 2. 解析当前机器人实际生效模型与九档思考强度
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


    // 3. 乐观插入用户消息与运行占位条，随后调用异步发送接口并启动轮询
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
    set((p) => ({ timelineEntries: [...p.timelineEntries, userRow, runRow], errorMessage: '' }));

    try {
      const accepted = await apiClient.sendMessageAsync({
        botId: input.botId, model: optModel, thinkingEffort: activeEffort,
        executionMode: input.executionMode, forkFromSessionId: input.forkFromSessionId?.trim() || undefined,
        text: cleanText,
      });
      const sid = accepted.sessionId;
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
      startConcurrentPoll({
        sessionId: sid, botId: input.botId, runEntryId, promptText: cleanText, baseTranscriptLen: 0,
      });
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

  /** 独立喊停指定 20 位并发运行中会话并同步其最终轨迹状态。 */
  async stopSessionById(input): Promise<void> {
    const sid = input.sessionId.trim();
    if (!sid) return;
    logger.logLine({
      tag: 'ACTION', from: 'ChatStore', target: 'stopSessionById', reason: '手动停止会话', detail: sid,
    });
    try {
      await apiClient.stopSession({ sessionId: sid });
      const logStore = sessionLogStoreMod.useSessionLogStore.getState();
      logStore.syncSessionStatus({ sessionId: sid, isRunning: false });
      if (logStore.open && logStore.targetSessionId === sid) void logStore.refreshSessionLog({ silent: true });
      const meta = get().runningTurns[sid];
      if (!meta) return;
      const detail = await apiClient.fetchSessionDetail({ sessionId: sid, silent: true });
      if (detail.state === 'running') return;
      stopPollForSession(sid);
      const now = get();
      const nextRunning = dropRunningTurn(now.runningTurns, sid);
      const hasEntry = now.timelineEntries.some((i) => i.id === meta.entryId);
      if (!hasEntry && now.runningTurns[sid]) set({ runningTurns: nextRunning });
      if (!hasEntry) return;
      const nextEntries = finalizeRunningEntry(
        now.timelineEntries, meta.entryId, meta.promptText, meta.baseTranscriptLen, detail,
      );
      set({ timelineEntries: nextEntries, runningTurns: nextRunning });
    } catch (err: unknown) {
      set({ errorMessage: commonUtils.extractErrorMessage({ err }) });
    }
  },

  /** 清理全部轮询与更新正在处理成员状态。 */
  disposePolls(): void { stopAllPolls(); stopGroupPoll(); },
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
