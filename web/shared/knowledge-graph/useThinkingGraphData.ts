/**
 * 积木 AI 思考网数据拉取与 2 秒静默轮询共用 Hook。
 * 1. 核心职责：托管指定机器人知识节点与用法台账的初始拉取、防乱序请求序号、全局事件监听与页面可见态轮询。
 * 2. 调用方：`SessionMapPane.tsx`、`WorkspaceSessionChatPane.tsx` 与 `KnowledgeView.tsx`。
 */
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import type * as mapTypes from '../../types/DomainTypes.ts';


// ======================================= 轮询周期常量与 Hook 入参/返回值契约 =======================================

/** 思考网后台静默同步轮询周期（2 秒）。 */
const THINKING_GRAPH_POLL_MS = 2_000;

/** 思考网数据同步 Hook 入参契约。 */
export interface UseThinkingGraphDataInput {
  readonly botId: string;    /** 当前目标机器人 ID（为空时不发起请求） */
  readonly enabled?: boolean; /** 是否启用拉取与后台 2 秒轮询（默认 true） */
}

/** 思考网数据同步 Hook 返回结果契约。 */
export interface UseThinkingGraphDataResult {
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];   /** 匹配当前 botId 的思考与知识节点列表 */
  readonly thinkingChecks: readonly mapTypes.ThinkingCheckItem[]; /** 匹配当前 botId 的用法启发与调用检查台账 */
  readonly loadingThinking: boolean;                              /** 当前是否处于首次或手动触发的加载中态 */
  readonly refreshThinkingGraph: (args?: {
    readonly silent?: boolean; /** 是否静默刷新 */
  }) => Promise<boolean>;                                                     /** 手动立即刷新思考网快照回调 */
}


// ======================================= 思考网实时同步 Hook 实现 =======================================

/**
 * 托管指定机器人思考网快照的加载、2 秒静默同步与全局刷新事件联动。
 * 调用方：SessionMapPane.tsx、WorkspaceSessionChatPane.tsx、KnowledgeView.tsx。
 * @param input 目标机器人 ID 与启用开关。
 * @returns 节点列表、台账列表、加载态及手动刷新方法。
 */
export function useThinkingGraphData(input: UseThinkingGraphDataInput): UseThinkingGraphDataResult {
  // 1. 初始化快照状态与防乱序、组件卸载保护引用
  const cleanBotId = input.botId.trim();
  const isEnabled = input.enabled !== false;
  const [snapshot, setSnapshot] = react.useState<mapTypes.ThinkingGraphSnapshot | undefined>(undefined);
  const [loadingThinking, setLoadingThinking] = react.useState<boolean>(() => isEnabled && cleanBotId.length > 0);
  const flight = react.useRef<Promise<boolean> | undefined>(undefined);
  const activeBotRef = react.useRef('');

  // 同一机器人只保留一个请求，手动刷新复用当前结果。切换后旧请求不得清掉新请求的加载态。
  const refreshThinkingGraph = react.useCallback((args?: { readonly silent?: boolean }): Promise<boolean> => {
    if (!isEnabled || !cleanBotId || activeBotRef.current !== cleanBotId) return Promise.resolve(false);
    const silent = args?.silent === true;
    if (!silent) setLoadingThinking(true);
    if (flight.current) return flight.current;

    const request = apiClient.fetchThinkingGraph({ botId: cleanBotId, silent }).then((res) => {
      if (flight.current !== request || res.botId !== cleanBotId) return false;
      setSnapshot(res);
      return true;
    }, () => false).finally(() => {
      if (flight.current !== request) return;
      flight.current = undefined;
      setLoadingThinking(false);
    });
    flight.current = request;
    return request;
  }, [cleanBotId, isEnabled]);

  react.useEffect(() => {
    if (!isEnabled || !cleanBotId) {
      setLoadingThinking(false);
      return;
    }
    activeBotRef.current = cleanBotId;
    let timerId: number | undefined;
    let stopped = false;
    const poll = async (silent: boolean): Promise<void> => {
      if (!silent || !document.hidden) await refreshThinkingGraph({ silent });
      if (!stopped) timerId = window.setTimeout(() => void poll(true), THINKING_GRAPH_POLL_MS);
    };
    void poll(false);
    const onGlobalRefresh = (): void => { void refreshThinkingGraph(); };
    window.addEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    return () => {
      stopped = true;
      activeBotRef.current = '';
      flight.current = undefined;
      window.clearTimeout(timerId);
      window.removeEventListener('jimubots:refresh-thinking-graph', onGlobalRefresh);
    };
  }, [isEnabled, cleanBotId, refreshThinkingGraph]);

  const matched = snapshot?.botId === cleanBotId;
  return {
    thinkingNodes: matched ? snapshot.nodes : [],
    thinkingChecks: matched ? snapshot.checks : [],
    loadingThinking,
    refreshThinkingGraph,
  };
}
