/**
 * 积木 AI 「工作区」导航页清爽两栏主视图组件（WorkspacesView）：
 * 1. 左栏（约 280px~340px 可向右拖宽 + 窄屏抽屉）：展示可折叠工作区与嵌入式紧凑树形会话目录；
 * 2. 右栏（占满剩余全部宽屏）：直接承载真多轮对话界面（未选会话即常规新对话态，选中即完整多轮上下文）；
 * 3. 挂载右侧「工作区文件」安全相对文件浏览抽屉，共用统一执行轨迹抽屉；
 * 4. 挂载方：web/App.tsx。
 */
import { Drawer } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  buildPaneResizerProps, DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, useCompactSidebar, usePaneResize,
} from '../../shared/PaneResizeHook.ts';
import { SessionLogDrawer } from '../../shared/SessionLogDrawer.tsx';
import { switchActiveBot, useChatStore } from '../../flow.ts';
import { useMapStore } from '../../stores/MapStore.ts';
import { useSessionLogStore } from '../../stores/SessionLogStore.ts';
import { useUiStore } from '../../stores/UiStore.ts';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import type { SessionLogViewMode } from '../../types/Types.ts';
import { WorkspaceFilesDrawer } from './WorkspaceFilesDrawer.tsx';
import { WorkspaceSessionChatPane } from './WorkspaceSessionChatPane.tsx';
import { WorkspaceSidebar } from './WorkspaceSidebar.tsx';


// ======================================= 1. 模块常量与属性契约 =======================================

/** 工作区树形会话目录后台静默轮询周期（2 秒）。 */
const WS_MAP_LIVE_POLL_MS = 2_000;
/** 左侧工作区目录拖拽宽度本地持久化键名。 */
const WS_SIDEBAR_WIDTH_STORAGE_KEY = 'jb:workspace:sidebar-width';

/** 工作区主视图组件属性契约。 */
export interface WorkspacesViewProps {
  readonly mobileSidebarOpen: boolean;          /** 窄屏模式下工作区侧栏抽屉开关 */
  readonly onCloseMobileSidebar: () => void;    /** 关闭窄屏侧栏抽屉回调函数 */
}


// ======================================= 2. 工作区两栏主视图容器组件 =======================================

/** 渲染工作区导航页清爽两栏主界面（左侧工作区树形目录 | 右侧宽屏真多轮对话 + 文件浏览抽屉）。 */
export function WorkspacesView(props: WorkspacesViewProps): JSX.Element {
  // 1. 挂载可拖宽侧栏与跨 Store 订阅
  const [focusForkTick, setFocusForkTick] = useState(0);
  const lastBadgeSyncRef = useRef('');
  const compact = useCompactSidebar();
  const containerRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(window.innerWidth);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = (): void => setAvailableWidth(container.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => observer.disconnect();
  }, []);
  const log = useSessionLogStore();
  const traceReserve = log.open && window.innerWidth > 960 ? 360 : 0;
  const resize = usePaneResize({
    storageKey: WS_SIDEBAR_WIDTH_STORAGE_KEY, defaultWidth: DEFAULT_SIDEBAR_WIDTH,
    minWidth: MIN_SIDEBAR_WIDTH, edge: 'right', disabled: compact,
    getMaxWidth: () => Math.min(MAX_SIDEBAR_WIDTH, availableWidth - traceReserve - 320),
  });

  const stopSessionById = useChatStore((s) => s.stopSessionById);
  const locateSessionInStream = useChatStore((s) => s.locateSessionInStream);
  const setWorkspaceView = useMapStore((s) => s.setWorkspaceView);
  const setActiveNav = useUiStore((s) => s.setActiveNav);
  const ws = useWorkspaceStore();

  const wsIdsKey = ws.workspaces.map((w) => w.id).join(',') || ws.selectedWorkspaceId;


  // 2. 维持全部工作区树形目录并行加载、2 秒静默轮询与运行徽标同步
  useEffect(() => {
    if (log.open && (ws.selectedNodeId.length === 0 || log.targetSessionId !== ws.selectedNodeId)) {
      log.closeSessionLog();
    }
  }, [log.open, ws.selectedNodeId, log.targetSessionId, log.closeSessionLog]);

  useEffect(() => {
    if (!wsIdsKey) return;
    let stopped = false;
    const timers = new Map<string, number>();
    const poll = async (workspaceId: string, silent: boolean): Promise<void> => {
      await ws.loadWorkspaceMap({ workspaceId, silent });
      if (stopped) return;
      timers.set(workspaceId, window.setTimeout(() => void poll(workspaceId, true), WS_MAP_LIVE_POLL_MS));
    };
    for (const id of wsIdsKey.split(',')) void poll(id, false);
    return () => {
      stopped = true;
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, [wsIdsKey, ws.loadWorkspaceMap]);

  const selectedWs = useMemo(
    () => ws.workspaces.find((it) => it.id === ws.selectedWorkspaceId),
    [ws.workspaces, ws.selectedWorkspaceId],
  );

  useEffect(() => {
    if (selectedWs === undefined || ws.mapSnapshot?.workspaceId !== ws.selectedWorkspaceId) return;
    const mapRunning = ws.mapSnapshot.nodes.filter((n) => n.state === 'running').length;
    if (mapRunning === selectedWs.runningCount) { lastBadgeSyncRef.current = ''; return; }
    const syncKey = `${ws.selectedWorkspaceId}:${String(selectedWs.runningCount)}:${String(mapRunning)}`;
    if (lastBadgeSyncRef.current === syncKey) return;
    lastBadgeSyncRef.current = syncKey;
    void ws.loadWorkspaces({ silent: true });
  }, [selectedWs, ws.mapSnapshot, ws.selectedWorkspaceId, ws.loadWorkspaces]);

  const activeWsMap = useMemo(() => {
    const byId = ws.mapsByWorkspaceId[ws.selectedWorkspaceId];
    if (byId !== undefined) return byId;
    return ws.mapSnapshot?.workspaceId === ws.selectedWorkspaceId ? ws.mapSnapshot : undefined;
  }, [ws.mapsByWorkspaceId, ws.mapSnapshot, ws.selectedWorkspaceId]);

  const rawNodes = useMemo(() => activeWsMap?.nodes ?? [], [activeWsMap]);
  const selectedNodeData = useMemo(() => {
    if (ws.selectedNodeId.length === 0) return undefined;
    return rawNodes.find((it) => it.id === ws.selectedNodeId);
  }, [rawNodes, ws.selectedNodeId]);

  let runningCount = selectedWs?.runningCount ?? 0;
  if (ws.mapSnapshot?.workspaceId === ws.selectedWorkspaceId) {
    runningCount = ws.mapSnapshot.nodes.filter((n) => n.state === 'running').length;
  }


  // 3. 定义轨迹查看、跳回 Bot 对话流、分叉脉冲与停止会话交互回调
  const handleInspectLog = useCallback((
    args: { readonly sessionId: string; readonly viewMode?: SessionLogViewMode },
  ): void => {
    const matched = rawNodes.find((it) => it.id === args.sessionId);
    void log.openSessionLog({
      sessionId: args.sessionId, viewMode: args.viewMode,
      model: matched?.model ?? '', isRunning: matched?.state === 'running',
    });
  }, [rawNodes, log.openSessionLog]);

  /** 点击「Bot 对话流」切回对应机器人对话流并滚动高亮该会话。 */
  const handleLocateChat = useCallback((args: { readonly sessionId: string }): void => {
    const target = rawNodes.find((n) => n.id === args.sessionId);
    const botId = (target?.currentBotId.trim() ?? '') || (target?.botId.trim() ?? '');
    setWorkspaceView({ view: 'chat' });
    if (botId.length > 0) switchActiveBot({ botId });
    setActiveNav({ nav: 'bots' });
    locateSessionInStream({ sessionId: args.sessionId });
  }, [rawNodes, setWorkspaceView, setActiveNav, locateSessionInStream]);

  /** 点击树行分叉按钮：选中该节点并触发右侧折叠分叉表单展开与聚焦。 */
  const handleForkNode = useCallback((args: { readonly sessionId: string }): void => {
    ws.selectNode({ sessionId: args.sessionId });
    setFocusForkTick((prev) => prev + 1);
  }, [ws.selectNode]);

  /** 主动停止指定运行中会话并静默刷新当前工作区会话树与列表摘要。 */
  const handleStopNode = useCallback((args: { readonly sessionId: string }): void => {
    void stopSessionById({ sessionId: args.sessionId }).then(() => {
      if (ws.selectedWorkspaceId.length > 0) {
        void ws.loadWorkspaceMap({ workspaceId: ws.selectedWorkspaceId, silent: true });
        void ws.loadWorkspaces({ silent: true });
      }
    });
  }, [stopSessionById, ws.selectedWorkspaceId, ws.loadWorkspaceMap, ws.loadWorkspaces]);

  let sidebarClass = 'jb-sidebar jb-ws-left-pane';
  if (resize.isResizing) sidebarClass += ' is-resizing';
  const separator = buildPaneResizerProps(resize, 'right', '拖动调整工作区侧栏宽度（双击恢复默认）');
  const traceWidth = availableWidth - (compact ? 0 : resize.width) - 320;


  // 4. 渲染桌面/移动工作区侧栏、右侧真多轮对话主舞台与文件/轨迹抽屉
  return (
    <div className="jb-workspace" ref={containerRef}>
      {!compact && (
        <aside className={sidebarClass} style={{ width: resize.width, flexBasis: resize.width }}
          aria-label="工作区与树形会话目录侧边栏">
          <WorkspaceSidebar onForkNode={handleForkNode} />
          <div {...separator} />
        </aside>)}
      {compact && (
        <Drawer title="工作区与会话目录" placement="left" size={312} open={props.mobileSidebarOpen}
          onClose={props.onCloseMobileSidebar}
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}>
          <WorkspaceSidebar onForkNode={handleForkNode} onAfterSelect={props.onCloseMobileSidebar} />
        </Drawer>)}
      <WorkspaceSessionChatPane
        workspaceId={ws.selectedWorkspaceId} workspaceTitle={selectedWs?.name ?? '工作区'}
        workspaceRelPath={selectedWs?.rootRelPath ?? ''} defaultBotId={selectedWs?.defaultBotId ?? ''}
        runningCount={runningCount} node={selectedNodeData} workspaceNodes={rawNodes} focusForkTick={focusForkTick}
        onOpenFiles={ws.openFilesDrawer} onSelectNode={ws.selectNode} onLocateChat={handleLocateChat}
        onInspectLog={handleInspectLog} onStopSession={handleStopNode}
      />
      <WorkspaceFilesDrawer />
      {ws.selectedNodeId.length > 0 && <SessionLogDrawer maxWidth={traceWidth} />}
    </div>
  );
}
