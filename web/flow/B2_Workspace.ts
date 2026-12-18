/** Web B2 · 工作区新建、分叉、续聊、停止与轮询。两端只处理各自的输入和显示。 */
import { App } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  appendSessionMessage, fetchSessionDetail, startOrForkWorkspaceSession, stopSession,
} from '../core/ApiClient.ts';
import { logLine } from '../core/Logger.ts';
import { useScopedDraft } from '../shared/ComposerDraft.ts';
import { useBotStore } from '../stores/BotStore.ts';
import { useSessionLogStore } from '../stores/SessionLogStore.ts';
import { useWorkspaceStore } from '../stores/WorkspaceStore.ts';
import type { SessionMapNode, StartWorkspaceSessionInput } from '../types/DomainTypes.ts';
import type { SessionDetail, SessionState, ThinkingEffort } from '../types/Types.ts';
import {
  extractErrorMessage, formatSessionActivityLabel, getSessionDisplayTitle,
} from '../utils/CommonUtils.ts';
import { buildSessionTurnItems } from '../utils/DomainUtils.ts';


// ======================================= 新建、分叉或继续已有会话 =======================================

/** 新建和分叉只合入目录，调用方确认用户未切换目标后才进入详情。 */
export async function sendWorkspaceMessage(input: StartWorkspaceSessionInput & { sessionId?: string }) {
  const { sessionId, ...start } = input;
  const { workspaceId, text, model, thinkingEffort } = input;
  let result;
  if (sessionId) {
    result = await appendSessionMessage({ sessionId, text, model: model || undefined, thinkingEffort });
    if (!result.ok) throw new Error('会话未接受本次追加，请稍后重试');
  } else {
    result = await startOrForkWorkspaceSession({ ...start, kind: 'front' });
    if (!result.ok || !result.accepted) throw new Error('工作区未接受本次会话，请稍后重试');
    useWorkspaceStore.getState().insertStartedSession({ started: result, text, thinkingEffort });
  }
  const target = sessionId ? 'appendSessionMessage' : 'startOrForkSession';
  logLine({
    tag: 'ACTION', from: 'B2_Workspace', target,
    reason: '工作区发送消息', detail: `ws=${workspaceId} session=${result.sessionId} model=${result.model}`,
  });
  void refreshWorkspace(workspaceId);
  return result;
}


// ======================================= 双端发送防重与迟到回执处理 =======================================

/** 双端输入区按会话防止重复提交，并隔离切区后的回执。 */
export function useWorkspaceSender({ workspaceId, selectedSessionId: sessionId, isArchived }: {
  workspaceId: string; selectedSessionId: string; isArchived: boolean;
}) {
  const { message } = App.useApp();
  const scope = `${workspaceId}:${sessionId}`;
  const [sending, setSending] = useScopedDraft(scope, false);
  const [sendError, setSendError] = useScopedDraft(scope, '');
  const locked = useRef(new Set<string>());
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function send(input: Pick<StartWorkspaceSessionInput, 'text' | 'botId' | 'model' | 'thinkingEffort'>) {
    if (!input.text || !workspaceId || locked.current.has(scope)) return;
    if (sessionId && isArchived) { void message.warning('已归档会话处于冻结状态，请先恢复或开启新对话'); return; }
    const revision = useWorkspaceStore.getState().navigationRevision;
    locked.current.add(scope);
    setSending(true);
    setSendError('');
    try {
      const result = await sendWorkspaceMessage({ workspaceId, sessionId, ...input });
      const active = useWorkspaceStore.getState();
      const sameView = mounted.current && active.navigationRevision === revision
        && active.selectedWorkspaceId === workspaceId && active.selectedNodeId === sessionId;
      if (sameView && !sessionId) active.enterSessionView({ sessionId: result.sessionId });
      // 即使已切走，仍确认原作用域的草稿；当前详情的追加逻辑另行检查会话。
      return result;
    } catch (err: unknown) {
      const msg = extractErrorMessage({ err, fallback: '发送消息失败，请稍后重试' });
      if (mounted.current) setSendError(msg);
      if (mounted.current && useWorkspaceStore.getState().navigationRevision === revision) void message.error(msg);
    } finally {
      locked.current.delete(scope);
      if (mounted.current) setSending(false);
    }
    return undefined;
  }

  return { scope, sending, sendError, setSendError, send };
}


// ======================================= 停止会话并刷新工作区 =======================================

export async function stopWorkspaceSession({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }) {
  await stopSession({ sessionId });
  void refreshWorkspace(workspaceId);
}

function refreshWorkspace(workspaceId: string) {
  const store = useWorkspaceStore.getState();
  return Promise.all([store.loadWorkspaceMap({ workspaceId, silent: true }), store.loadWorkspaces({ silent: true })]);
}


// ======================================= 会话详情、乐观消息和轮询 =======================================

const WS_SESSION_DETAIL_POLL_MS = 2_000;
const TERMINAL_STATES = new Set<SessionState>(['done', 'failed', 'stopped', 'archived']);
const firstNonEmpty = (vals: readonly (string | undefined)[]): string =>
  vals.map((v) => (typeof v === 'string' ? v.trim() : '')).find(Boolean) ?? '';

export interface OptimisticUserTurn {
  readonly id: string; readonly text: string; readonly timestamp: number; readonly baselineTranscriptLen: number;
}

/** 托管工作区右侧单会话完整多轮详情拉取、Bot/模型解析与运行期 2 秒静默轮询。 */
export function useWorkspaceSessionDetail(input: {
  readonly workspaceId: string; readonly defaultBotId: string;
  readonly selectedSessionId?: string; readonly node: SessionMapNode | undefined;
  readonly chatVisible?: boolean;
}) {
  const { workspaceId, defaultBotId, node } = input;
  const bots = useBotStore((s) => s.bots);
  const selectedId = node !== undefined ? node.id : (input.selectedSessionId?.trim() ?? '');
  const nodeState: SessionState = node?.state ?? 'idle';
  const nodeSteps = node?.steps ?? 0;
  const nodeMessageCount = node?.messageCount ?? 0;
  const nodeArchived = node?.archived;

  const [detail, setDetail] = useState<SessionDetail | undefined>(undefined);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [optimisticTurns, setOptimisticTurns] = useState<readonly OptimisticUserTurn[]>([]);
  const [awaitingTurn, setAwaitingTurn] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scroll = useRef({ sticky: true, top: 0 });
  const [runtimeModelOverride, setRuntimeModelOverride] = useState('');
  const [runtimeEffortOverride, setRuntimeEffortOverride] = useState<ThinkingEffort | undefined>(undefined);

  const ref = useRef({
    prevCtxKey: '', activeSession: '', loadedId: '', inFlight: false, reqSeq: 0,
    prevRunning: false, mounted: true, delayedTimer: undefined as number | undefined,
  });
  ref.current.activeSession = selectedId;

  const clearDelayedTimer = (): void => {
    if (ref.current.delayedTimer !== undefined) {
      window.clearTimeout(ref.current.delayedTimer);
      ref.current.delayedTimer = undefined;
    }
  };

  const pullSessionDetail = useCallback(async (args: {
    readonly targetSessionId: string; readonly showSpinner: boolean;
  }): Promise<void> => {
    const r = ref.current;
    if (!r.mounted || !args.targetSessionId || r.inFlight || args.targetSessionId !== r.activeSession) return;
    const reqSeq = ++r.reqSeq;
    r.inFlight = true;
    if (args.showSpinner) { setLoadingDetail(true); setDetailError(''); }
    try {
      const loaded = await fetchSessionDetail({ sessionId: args.targetSessionId, silent: true });
      if (!r.mounted || r.reqSeq !== reqSeq || r.activeSession !== args.targetSessionId) return;
      r.loadedId = loaded.id;
      setDetail((prev) => {
        if (prev?.id !== loaded.id || prev.updatedAt !== loaded.updatedAt || prev.state !== loaded.state) return loaded;
        if (prev.steps !== loaded.steps || prev.transcript.length !== loaded.transcript.length) return loaded;
        if (prev.model !== loaded.model || prev.thinkingEffort !== loaded.thinkingEffort) return loaded;
        if (prev.title !== loaded.title || prev.archived !== loaded.archived) return loaded;
        if (prev.reply !== loaded.reply) return loaded;
        if (prev.transcript.at(-1)?.text !== loaded.transcript.at(-1)?.text) return loaded;
        return prev;
      });
      setDetailError('');
      const curLen = loaded.transcript.length;
      setOptimisticTurns((prev) => {
        if (prev.length === 0) return prev;
        if (prev.every((it) => curLen <= it.baselineTranscriptLen)) return prev;
        return prev.filter((it) => curLen <= it.baselineTranscriptLen);
      });
      if (TERMINAL_STATES.has(loaded.state)) setAwaitingTurn(false);

      const logState = useSessionLogStore.getState();
      const nowRunning = loaded.state === 'running';
      const syncLog = logState.open && logState.targetSessionId === loaded.id && logState.targetRunning !== nowRunning;
      if (syncLog) logState.syncSessionStatus({ sessionId: loaded.id, isRunning: nowRunning, model: loaded.model });
      if (syncLog && !nowRunning) void logState.refreshSessionLog({ silent: true });
      const wasRunning = r.prevRunning;
      r.prevRunning = nowRunning;
      if (wasRunning && !nowRunning && workspaceId) void refreshWorkspace(workspaceId);
    } catch (err: unknown) {
      if (!r.mounted || r.reqSeq !== reqSeq || r.activeSession !== args.targetSessionId) return;
      if (args.showSpinner) setDetailError(extractErrorMessage({ err, fallback: '加载会话多轮记录失败，请点击重试' }));
    } finally {
      if (r.reqSeq === reqSeq) r.inFlight = false;
      if (r.reqSeq === reqSeq && r.mounted && r.activeSession === args.targetSessionId) setLoadingDetail(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    ref.current.mounted = true;
    return () => {
      ref.current.mounted = false;
      ref.current.reqSeq += 1;
      ref.current.inFlight = false;
      clearDelayedTimer();
    };
  }, []);

  useEffect(() => {
    const ctxKey = `${workspaceId}:${selectedId}`;
    if (ref.current.prevCtxKey === ctxKey) return;
    ref.current.prevCtxKey = ctxKey;
    ref.current.loadedId = '';
    ref.current.reqSeq += 1;
    ref.current.inFlight = false;
    ref.current.prevRunning = false;
    clearDelayedTimer();
    setDetail(undefined);
    setDetailError('');
    setOptimisticTurns([]);
    setAwaitingTurn(false);
    setRuntimeModelOverride('');
    setRuntimeEffortOverride(undefined);
  }, [workspaceId, selectedId]);

  useEffect(() => {
    if (!selectedId) { setLoadingDetail(false); return; }
    void pullSessionDetail({ targetSessionId: selectedId, showSpinner: ref.current.loadedId !== selectedId });
  }, [selectedId, nodeState, nodeSteps, nodeMessageCount, nodeArchived, pullSessionDetail]);

  let matchedDetail: SessionDetail | undefined;
  if (detail && detail.id === selectedId) matchedDetail = detail;
  let effectiveState: SessionState = matchedDetail?.state ?? nodeState;
  if (nodeArchived === true) effectiveState = 'archived';
  if (nodeArchived === false && effectiveState === 'archived') effectiveState = nodeState;
  const isRunning = selectedId.length > 0 && (effectiveState === 'running' || awaitingTurn);

  // 在内容更新前由滚动事件记录贴底意图。切回对话时恢复历史阅读位置。
  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    scroll.current.top = el.scrollTop;
    scroll.current.sticky = el.scrollHeight - el.scrollTop - el.clientHeight <= 72;
  };
  useLayoutEffect(() => {
    scroll.current = { sticky: true, top: 0 };
  }, [workspaceId, selectedId]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && !scroll.current.sticky) el.scrollTop = scroll.current.top;
  }, [input.chatVisible]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && scroll.current.sticky) el.scrollTop = el.scrollHeight;
  }, [selectedId, input.chatVisible, matchedDetail, optimisticTurns, isRunning]);

  useEffect(() => {
    if (!isRunning || !selectedId) return undefined;
    let stopped = false;
    let timerId: number;
    const poll = async (): Promise<void> => {
      if (!document.hidden) await pullSessionDetail({ targetSessionId: selectedId, showSpinner: false });
      if (!stopped) timerId = window.setTimeout(() => void poll(), WS_SESSION_DETAIL_POLL_MS);
    };
    timerId = window.setTimeout(() => void poll(), WS_SESSION_DETAIL_POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timerId);
    };
  }, [isRunning, selectedId, pullSessionDetail]);

  const markAppendAccepted = useCallback((args: {
    readonly sessionId: string; readonly text: string; readonly baselineLen: number;
    readonly responseModel: string; readonly responseThinkingEffort?: ThinkingEffort;
  }): void => {
    const r = ref.current;
    if (!r.mounted || r.activeSession !== args.sessionId) return;
    scroll.current.sticky = true;
    r.reqSeq += 1;
    r.inFlight = false;
    r.prevRunning = true;
    setLoadingDetail(false);
    setDetailError('');
    setAwaitingTurn(true);
    setOptimisticTurns((prev) => [...prev, {
      id: `opt-${String(Date.now())}-${String(Math.random()).slice(2, 6)}`,
      text: args.text, timestamp: Date.now(), baselineTranscriptLen: args.baselineLen,
    }]);
    if (args.responseModel.trim()) setRuntimeModelOverride(args.responseModel.trim());
    if (args.responseThinkingEffort !== undefined) setRuntimeEffortOverride(args.responseThinkingEffort);
    clearDelayedTimer();
    r.delayedTimer = window.setTimeout(() => {
      r.delayedTimer = undefined;
      if (r.mounted && r.activeSession === args.sessionId) {
        void pullSessionDetail({ targetSessionId: args.sessionId, showSpinner: false });
      }
    }, 450);
  }, [pullSessionDetail]);

  const retryLoadDetail = useCallback((): void => {
    if (selectedId) void pullSessionDetail({ targetSessionId: selectedId, showSpinner: true });
  }, [selectedId, pullSessionDetail]);

  const resolvedBotId = firstNonEmpty([node?.currentBotId, node?.botId, defaultBotId, bots[0]?.id]);
  const resolvedBot = useMemo(() => bots.find((it) => it.id === resolvedBotId), [bots, resolvedBotId]);
  const botDisplayName = resolvedBot?.name ?? (resolvedBotId || '默认助手');
  const botDefaultModel = resolvedBot?.model.trim() ?? '';
  const displayModel = firstNonEmpty([runtimeModelOverride, matchedDetail?.model, node?.model, botDefaultModel]);
  const displayThinkingEffort = runtimeEffortOverride ?? matchedDetail?.thinkingEffort ?? node?.thinkingEffort;
  const shownSteps = matchedDetail?.steps ?? nodeSteps;
  const shownMessageCount = matchedDetail ? matchedDetail.transcript.length : nodeMessageCount;
  const baselineTranscriptLen = matchedDetail?.transcript.length ?? 0;

  let isArchived = effectiveState === 'archived';
  if (nodeArchived !== undefined) isArchived = nodeArchived || nodeState === 'archived';
  else if (matchedDetail?.archived === true) isArchived = true;

  const displayTitle = getSessionDisplayTitle({
    title: firstNonEmpty([node?.title, matchedDetail?.title]),
    promptPreview: node?.promptPreview ?? '', fallback: `会话 #${selectedId.slice(-4)}`,
  });
  const turnItems = useMemo(
    () => (matchedDetail ? buildSessionTurnItems({ transcript: matchedDetail.transcript }) : []),
    [matchedDetail],
  );
  const activityLabel = formatSessionActivityLabel({
    updatedAt: detail?.updatedAt ?? node?.updatedAt ?? 0, createdAt: detail?.createdAt ?? node?.createdAt ?? 0,
  });

  return {
    selectedId, detail: matchedDetail, loadingDetail, detailError, optimisticTurns, awaitingTurn, resolvedBotId,
    botDisplayName, scrollRef, onScroll,
    botDefaultModel, displayModel, displayThinkingEffort, displayTitle, effectiveState, isRunning, isArchived,
    shownSteps, shownMessageCount, baselineTranscriptLen, activityLabel, turnItems, markAppendAccepted, retryLoadDetail,
  };
}
