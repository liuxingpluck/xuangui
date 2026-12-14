/**
 * 积木 AI 全站统一无限画布底座（`JimuFlowCanvas`，基于 `@xyflow/react`）。
 * 1. 核心职责：统一承载知识图谱（思维树/金字塔/星网双链）、聊天内嵌脑图/流程图与聚焦舞台的平移、缩放、适配与拖拽能力。
 * 2. 性能与隔离：默认开启 `onlyRenderVisibleElements`，并在 `ReactFlowProvider` 内隔离上下文、向外暴露精简 `JimuFlowHandle`。
 * 3. 调用方：`web/shared/knowledge-graph/KnowledgeDotCanvas.tsx`、`web/shared/ChatCanvasCard.tsx`。
 */
import * as xyflow from '@xyflow/react';
import * as react from 'react';


// ======================================= 共享画布样式常量、控制器句柄与属性契约 =======================================

export const HIDDEN_HANDLE_STYLE: react.CSSProperties = {
  opacity: 0, width: 4, height: 4, border: 'none', background: 'transparent', pointerEvents: 'none',
};
const FLOW_PRO_OPTIONS: xyflow.ProOptions = { hideAttribution: true };
const DEFAULT_FIT_OPTIONS: xyflow.FitViewOptions = { padding: 0.16, maxZoom: 1.2 };

export interface JimuFlowHandle {
  readonly fitView: (options?: xyflow.FitViewOptions) => void;
  readonly zoomTo: (zoom: number) => void;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
}

interface JimuFlowCanvasProps<N extends xyflow.Node = xyflow.Node, E extends xyflow.Edge = xyflow.Edge> {
  readonly nodes: N[]; readonly edges: E[]; readonly nodeTypes?: xyflow.NodeTypes;
  readonly nodesDraggable?: boolean; readonly zoomOnScroll?: boolean; readonly preventScrolling?: boolean;
  readonly minZoom?: number; readonly maxZoom?: number; readonly fitView?: boolean;
  readonly fitViewOptions?: xyflow.FitViewOptions; readonly showBackground?: boolean;
  readonly autoFitKey?: string; readonly className?: string;
  readonly onZoomChange?: (zoom: number) => void;
  readonly onNodeClick?: (event: react.MouseEvent, node: N) => void;
  readonly onNodeDragStop?: xyflow.OnNodeDrag<N>; readonly onNodesChange?: xyflow.OnNodesChange<N>;
  readonly onPaneClick?: () => void; readonly onPaneDoubleClick?: () => void;
  readonly onReady?: (handle: JimuFlowHandle) => void; readonly children?: react.ReactNode;
}


// ======================================= 无限画布内部渲染体与 Provider 封装组件 =======================================

function JimuFlowInner<N extends xyflow.Node, E extends xyflow.Edge>(
  props: JimuFlowCanvasProps<N, E>,
): react.JSX.Element {
  const rf = xyflow.useReactFlow<N, E>();
  const fitOpts = props.fitViewOptions ?? DEFAULT_FIT_OPTIONS;
  const lastFitKeyRef = react.useRef('');
  const handle = react.useMemo<JimuFlowHandle>(() => ({
    fitView: (opts) => { void rf.fitView({ duration: 220, ...fitOpts, ...opts }); },
    zoomTo: (zoom) => { void rf.zoomTo(zoom, { duration: 180 }); },
    zoomIn: () => { void rf.zoomIn({ duration: 160 }); },
    zoomOut: () => { void rf.zoomOut({ duration: 160 }); },
  }), [rf, fitOpts]);

  react.useEffect(() => { props.onReady?.(handle); }, [handle, props.onReady]);

  react.useEffect(() => {
    const key = props.autoFitKey;
    if (!key || key === lastFitKeyRef.current || props.nodes.length === 0) return undefined;
    lastFitKeyRef.current = key;
    const rafId = window.requestAnimationFrame(() => { void rf.fitView({ duration: 200, ...fitOpts }); });
    return () => window.cancelAnimationFrame(rafId);
  }, [props.autoFitKey, props.nodes.length, rf, fitOpts]);

  const zoomOnScroll = props.zoomOnScroll !== false;
  const cls = props.className ? `jb-flow-canvas ${props.className}` : 'jb-flow-canvas';

  return (
    <div className={cls} onDoubleClick={props.onPaneDoubleClick}>
      <xyflow.ReactFlow<N, E>
        nodes={props.nodes} edges={props.edges} nodeTypes={props.nodeTypes}
        nodesDraggable={props.nodesDraggable === true} nodesConnectable={false} elementsSelectable={false}
        zoomOnScroll={zoomOnScroll} zoomOnDoubleClick={false}
        preventScrolling={props.preventScrolling ?? zoomOnScroll} panOnDrag onlyRenderVisibleElements
        minZoom={props.minZoom ?? 0.2} maxZoom={props.maxZoom ?? 2.6}
        fitView={props.fitView !== false} fitViewOptions={fitOpts} proOptions={FLOW_PRO_OPTIONS}
        onNodesChange={props.onNodesChange} onNodeClick={props.onNodeClick}
        onNodeDragStop={props.onNodeDragStop} onPaneClick={props.onPaneClick}
        onMove={(_ev, vp) => props.onZoomChange?.(vp.zoom)}>
        {props.showBackground !== false && (
          <xyflow.Background
            variant={xyflow.BackgroundVariant.Dots} gap={24} size={1.2} color="var(--jb-border-strong)"
          />
        )}
        {props.children}
      </xyflow.ReactFlow>
    </div>
  );
}

/** 渲染带独立 ReactFlowProvider 隔离上下文的统一无限画布。 */
export function JimuFlowCanvas<N extends xyflow.Node = xyflow.Node, E extends xyflow.Edge = xyflow.Edge>(
  props: JimuFlowCanvasProps<N, E>,
): react.JSX.Element {
  return <xyflow.ReactFlowProvider><JimuFlowInner {...props} /></xyflow.ReactFlowProvider>;
}
