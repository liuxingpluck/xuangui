/**
 * 积木 AI 工作区单会话完整多轮详情拉取与 2 秒静默轮询 Hook（归属 web/plugins/workspaces/）：
 * 1. 管理详情快照、首次加载态、可重试首次加载报错 detailError、乐观消息队列与运行态轮询；
 * 2. 切换工作区或节点时自动作废过期请求并清理状态，运行结束瞬间联动刷新左半地图与工作区列表；
 * 3. 调用方：WorkspaceSessionChatPane.tsx、MobileWorkspaceSessionView.tsx。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchSessionDetail } from '../../core/ApiClient.ts';
import { useBotStore } from '../../stores/BotStore.ts';
import { useSessionLogStore } from '../../stores/SessionLogStore.ts';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import type { SessionMapNode } from '../../types/DomainTypes.ts';
import type { SessionDetail, SessionState, ThinkingEffort } from '../../types/Types.ts';
import {
  extractErrorMessage, formatSessionActivityLabel, getSessionDisplayTitle,
} from '../../utils/CommonUtils.ts';
import { buildSessionTurnItems, type SessionTurnDisplayItem } from '../../utils/DomainUtils.ts';

//==========================================================
// 1. 轮询常量与 Hook 输入/输出契约
//==========================================================

/** 当前选中会话运行期间的详情后台静默轮询周期（2 秒）。 */
const WS_SESSION_DETAIL_POLL_MS = 2_000;
/** 触发清除「等待新一轮响应」标记的终态集合。 */
const TERMINAL_STATES = new Set<SessionState>(['done', 'failed', 'stopped', 'archived']);

/** 尚未落盘到服务端 transcript 前的乐观用户消息条目结构。 */
export interface OptimisticUserTurn {
  readonly id: string;                        /** 本地临时唯一标识键 */
  readonly text: string;                      /** 用户刚发送的提问正文 */
  readonly timestamp: number;                 /** 本地提交时的毫秒时间戳 */
  readonly baselineTranscriptLen: number;     /** 提交瞬间服务端 transcript 长度基线（落盘后自动去重清除） */
}

/** 工作区单会话详情同步 Hook 入参契约。 */
export interface UseWorkspaceSessionDetailInput {
  readonly workspaceId: string;                  /** 当前激活工作区 ID */
  readonly defaultBotId: string;                 /** 当前工作区默认执行机器人 ID */
  readonly selectedSessionId?: string;           /** 可选直接传入目标会话 ID（移动端钻取态优先使用） */
  readonly node: SessionMapNode | undefined;     /** 当前选中的会话地图节点（未选中时为空） */
}

/** 工作区单会话详情同步 Hook 返回值契约。 */
export interface UseWorkspaceSessionDetailResult {
  /** 当前解析生效的目标会话唯一标识。 */
  readonly selectedId: string;
  /** 服务端拉取的完整多轮会话详情快照。 */
  readonly detail: SessionDetail | undefined;
  /** 首次或切会话加载详情时的忙碌标记。 */
  readonly loadingDetail: boolean;
  /** 首次加载详情失败时的可读错误提示（空串代表无错）。 */
  readonly detailError: string;
  /** 尚未在服务端 transcript 中落盘的本地乐观用户消息队列。 */
  readonly optimisticTurns: readonly OptimisticUserTurn[];
  /** 是否正处于追加消息后等待新一轮响应的过渡态。 */
  readonly awaitingTurn: boolean;
  /** 当前会话最终归属的执行机器人 ID。 */
  readonly resolvedBotId: string;
  /** 当前执行机器人的可读展示名称。 */
  readonly botDisplayName: string;
  /** 当前执行机器人配置的默认模型 ID。 */
  readonly botDefaultModel: string;
  /** 当前会话界面展示使用的模型 ID。 */
  readonly displayModel: string;
  /** 当前会话展示使用的思考强度档位。 */
  readonly displayThinkingEffort: ThinkingEffort | undefined;
  /** 当前会话顶栏展示标题。 */
  readonly displayTitle: string;
  /** 合并乐观等待态与节点/详情后的有效运行状态。 */
  readonly effectiveState: SessionState;
  /** 当前会话是否处于运行中或等待响应态。 */
  readonly isRunning: boolean;
  /** 当前会话是否已归档冻结。 */
  readonly isArchived: boolean;
  /** 界面展示的累计执行步数。 */
  readonly shownSteps: number;
  /** 界面展示的消息总条数。 */
  readonly shownMessageCount: number;
  /** 当前服务端 transcript 消息长度基线（用于乐观消息去重）。 */
  readonly baselineTranscriptLen: number;
  /** 格式化后的最近活跃时间标签文本。 */
  readonly activityLabel: string;
  /** 规整后的多轮对话展示条目列表（含配对工具调用）。 */
  readonly turnItems: readonly SessionTurnDisplayItem[];
  /** 在追问接口受理后登记乐观用户气泡并启动运行态轮询回调。 */
  readonly markAppendAccepted: (input: {
    readonly sessionId: string; readonly text: string; readonly baselineLen: number;
    readonly responseModel: string; readonly responseThinkingEffort?: ThinkingEffort;
  }) => void;
  /** 手动重新拉取当前会话多轮详情的重试回调。 */
  readonly retryLoadDetail: () => void;
}

//==========================================================
// 2. 单会话多轮详情拉取与轮询同步 Hook
//==========================================================

/** 托管工作区右侧单会话完整多轮详情拉取、Bot/模型解析与运行期 2 秒静默轮询。 */
export function useWorkspaceSessionDetail(input: UseWorkspaceSessionDetailInput): UseWorkspaceSessionDetailResult {
  // 1. 订阅机器人与工作区 Store，初始化详情、乐观气泡与防乱序状态引用
  const { workspaceId, defaultBotId, node } = input;
  const bots = useBotStore((s) => s.bots);
  const { loadWorkspaceMap, loadWorkspaces } = useWorkspaceStore();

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
  const [runtimeModelOverride, setRuntimeModelOverride] = useState('');
  const [runtimeEffortOverride, setRuntimeEffortOverride] = useState<ThinkingEffort | undefined>(undefined);

  // 聚合防乱序并发请求、切屏与卸载清理状态引用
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


  // 2. 拉取单会话详情并在运行结束瞬间联动刷新执行日志抽屉与左侧工作区目录
  /** 拉取单会话完整详情（显式首次失败报可见错误，后台轮询静默）。 */
  const pullSessionDetail = useCallback(async (args: {
    readonly targetSessionId: string; readonly showSpinner: boolean;
  }): Promise<void> => {
    const r = ref.current;
    if (args.targetSessionId.length === 0 || r.inFlight) return;
    const reqSeq = r.reqSeq + 1;
    r.reqSeq = reqSeq; r.inFlight = true;
    if (args.showSpinner) { setLoadingDetail(true); setDetailError(''); }
    try {
      const loaded = await fetchSessionDetail({ sessionId: args.targetSessionId, silent: true });
      if (!r.mounted || r.reqSeq !== reqSeq || r.activeSession !== args.targetSessionId) return;

      r.loadedId = loaded.id;
      setDetail(loaded); setDetailError('');
      const curLen = loaded.transcript.length;
      setOptimisticTurns((prev) => {
        if (prev.length === 0) return prev;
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
      if (wasRunning && !nowRunning && workspaceId.length > 0) {
        void loadWorkspaceMap({ workspaceId, silent: true });
        void loadWorkspaces({ silent: true });
      }
    } catch (err: unknown) {
      if (!r.mounted || r.reqSeq !== reqSeq || r.activeSession !== args.targetSessionId) return;
      if (args.showSpinner) setDetailError(extractErrorMessage({ err, fallback: '加载会话多轮记录失败，请点击重试' }));
    } finally {
      if (r.reqSeq === reqSeq) r.inFlight = false;
      if (r.reqSeq === reqSeq && r.mounted && r.activeSession === args.targetSessionId) setLoadingDetail(false);
    }
  }, [workspaceId, loadWorkspaceMap, loadWorkspaces]);


  // 3. 生命周期清理、切换重置、按需拉取与运行期 2 秒静默轮询

  useEffect(() => {
    ref.current.mounted = true;
    return () => {
      ref.current.mounted = false; ref.current.reqSeq += 1; ref.current.inFlight = false; clearDelayedTimer();
    };
  }, []);

  useEffect(() => {
    const ctxKey = `${workspaceId}:${selectedId}`;
    if (ref.current.prevCtxKey === ctxKey) return;
    ref.current.prevCtxKey = ctxKey; ref.current.loadedId = '';
    ref.current.reqSeq += 1; ref.current.inFlight = false; ref.current.prevRunning = false;
    clearDelayedTimer();
    setDetail(undefined); setDetailError(''); setOptimisticTurns([]);
    setAwaitingTurn(false); setRuntimeModelOverride(''); setRuntimeEffortOverride(undefined);
  }, [workspaceId, selectedId]);

  useEffect(() => {
    if (selectedId.length === 0) { setLoadingDetail(false); return; }
    void pullSessionDetail({ targetSessionId: selectedId, showSpinner: ref.current.loadedId !== selectedId });
  }, [selectedId, nodeState, nodeSteps, nodeMessageCount, nodeArchived, pullSessionDetail]);

  const matchedDetail = detail !== undefined && detail.id === selectedId ? detail : undefined;
  let effectiveState: SessionState = matchedDetail?.state ?? nodeState;
  if (nodeArchived === true) effectiveState = 'archived';
  if (nodeArchived === false && effectiveState === 'archived') effectiveState = nodeState;
  const isRunning = selectedId.length > 0 && (effectiveState === 'running' || awaitingTurn);

  useEffect(() => {
    if (!isRunning || selectedId.length === 0) return undefined;
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void pullSessionDetail({ targetSessionId: selectedId, showSpinner: false });
    }, WS_SESSION_DETAIL_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [isRunning, selectedId, pullSessionDetail]);

  const markAppendAccepted = useCallback((args: {
    readonly sessionId: string; readonly text: string; readonly baselineLen: number;
    readonly responseModel: string; readonly responseThinkingEffort?: ThinkingEffort;
  }): void => {
    const r = ref.current;
    if (!r.mounted || r.activeSession !== args.sessionId) return;
    r.reqSeq += 1; r.inFlight = false; r.prevRunning = true;
    setLoadingDetail(false); setDetailError(''); setAwaitingTurn(true);
    const entry: OptimisticUserTurn = {
      id: `opt-${String(Date.now())}-${String(Math.random()).slice(2, 6)}`,
      text: args.text, timestamp: Date.now(), baselineTranscriptLen: args.baselineLen,
    };
    setOptimisticTurns((prev) => [...prev, entry]);
    if (args.responseModel.trim().length > 0) setRuntimeModelOverride(args.responseModel.trim());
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
    if (selectedId.length > 0) void pullSessionDetail({ targetSessionId: selectedId, showSpinner: true });
  }, [selectedId, pullSessionDetail]);


  // 4. 解析节点归属机器人、展示模型、思考强度、归档状态与配对多轮消息流
  const resolvedBotId = [node?.currentBotId, node?.botId, defaultBotId, bots[0]?.id]
    .map((v) => v?.trim() ?? '').find((v) => v.length > 0) ?? '';
  const resolvedBot = useMemo(() => bots.find((it) => it.id === resolvedBotId), [bots, resolvedBotId]);
  const botDisplayName = resolvedBot?.name ?? (resolvedBotId.length > 0 ? resolvedBotId : '默认助手');
  const botDefaultModel = resolvedBot?.model.trim() ?? '';

  const displayModel = [runtimeModelOverride, matchedDetail?.model, node?.model, botDefaultModel]
    .map((v) => v?.trim() ?? '').find((v) => v.length > 0) ?? '';
  const displayThinkingEffort = runtimeEffortOverride ?? matchedDetail?.thinkingEffort ?? node?.thinkingEffort;
  const shownSteps = matchedDetail?.steps ?? nodeSteps;
  let shownMessageCount = nodeMessageCount;
  if (matchedDetail !== undefined) shownMessageCount = matchedDetail.transcript.length;
  const baselineTranscriptLen = matchedDetail?.transcript.length ?? 0;

  let isArchived = effectiveState === 'archived';
  if (nodeArchived !== undefined) isArchived = nodeArchived || nodeState === 'archived';
  else if (matchedDetail?.archived === true) isArchived = true;

  const explicitTitle = [node?.title, matchedDetail?.title]
    .map((v) => (typeof v === 'string' ? v.trim() : '')).find((v) => v.length > 0) ?? '';
  const displayTitle = getSessionDisplayTitle({
    title: explicitTitle, promptPreview: node?.promptPreview ?? '', fallback: `会话 #${selectedId.slice(-4)}`,
  });
  const turnItems = useMemo(() => {
    if (matchedDetail === undefined) return [];
    return buildSessionTurnItems({ transcript: matchedDetail.transcript });
  }, [matchedDetail]);
  const activityLabel = formatSessionActivityLabel({
    updatedAt: detail?.updatedAt ?? node?.updatedAt ?? 0, createdAt: detail?.createdAt ?? node?.createdAt ?? 0,
  });

  return {
    selectedId, detail, loadingDetail, detailError, optimisticTurns, awaitingTurn, resolvedBotId, botDisplayName,
    botDefaultModel, displayModel, displayThinkingEffort, displayTitle, effectiveState, isRunning, isArchived,
    shownSteps, shownMessageCount, baselineTranscriptLen, activityLabel, turnItems, markAppendAccepted, retryLoadDetail,
  };
}
