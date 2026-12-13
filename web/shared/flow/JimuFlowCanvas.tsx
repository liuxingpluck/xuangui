/**
 * 积木 AI 全站统一无限画布底座（`JimuFlowCanvas`，基于 `@xyflow/react`）。
 * 1. 核心职责：统一承载知识图谱（思维树/金字塔/星网双链）、聊天内嵌脑图/流程图与聚焦舞台的平移、缩放、适配与拖拽能力。
 * 2. 性能与隔离：默认开启 `onlyRenderVisibleElements`，并在 `ReactFlowProvider` 内隔离上下文、向外暴露精简 `JimuFlowHandle`。
 * 3. 调用方：`web/shared/knowledge-graph/KnowledgeDotCanvas.tsx`、`web/shared/ChatCanvasCard.tsx`。
 */
import * as xyflow from '@xyflow/react';
import * as react from 'react';

//==========================================================
// 共享画布样式常量、控制器句柄与属性契约
//==========================================================

/** 自定义画布节点隐藏连线锚点样式（保证 React Flow 正常渲染连线且不露圆点）。 */
export const HIDDEN_HANDLE_STYLE: react.CSSProperties = {
  opacity: 0, width: 4, height: 4, border: 'none', background: 'transparent', pointerEvents: 'none',
};

/** 共享 React Flow 隐藏官方水印配置常量（模块级稳定引用）。 */
const FLOW_PRO_OPTIONS: xyflow.ProOptions = { hideAttribution: true };

/** 共享 React Flow 默认自适应居中选项。 */
const DEFAULT_FIT_OPTIONS: xyflow.FitViewOptions = { padding: 0.16, maxZoom: 1.2 };

/** 共享画布控制器句柄（供外部 HUD 缩放条、居中按钮与自动适配 Effect 调用）。 */
export interface JimuFlowHandle {
  /** 自适应居中全图或指定节点。 */
  readonly fitView: (options?: xyflow.FitViewOptions) => void;
  /** 将缩放倍率平滑设置到指定值。 */
  readonly zoomTo: (zoom: number) => void;
  /** 按步进放大。 */
  readonly zoomIn: () => void;
  /** 按步进缩小。 */
  readonly zoomOut: () => void;
}

/** 统一无限画布组件属性契约。 */
export interface JimuFlowCanvasProps<N extends xyflow.Node = xyflow.Node, E extends xyflow.Edge = xyflow.Edge> {
  /** 画布节点数组。 */
  readonly nodes: N[];
  /** 画布连线数组。 */
  readonly edges: E[];
  /** 自定义 React Flow 节点渲染器映射表（请传入模块级常量或 useMemo 稳定引用）。 */
  readonly nodeTypes?: xyflow.NodeTypes;
  /** 是否允许拖拽节点（默认 false）。 */
  readonly nodesDraggable?: boolean;
  /** 是否允许滚轮缩放（内嵌聊天卡片默认 false 避免抢页面滚动，全屏或独立画布传 true）。 */
  readonly zoomOnScroll?: boolean;
  /** 是否拦截滚轮冒泡（默认与 zoomOnScroll 一致）。 */
  readonly preventScrolling?: boolean;
  /** 最低缩放倍率（默认 0.2）。 */
  readonly minZoom?: number;
  /** 最高缩放倍率（默认 2.6）。 */
  readonly maxZoom?: number;
  /** 是否在挂载首帧自动 fitView（默认 true）。 */
  readonly fitView?: boolean;
  /** 自动居中适配参数。 */
  readonly fitViewOptions?: xyflow.FitViewOptions;
  /** 是否显示底层点阵网格背景（默认 true）。 */
  readonly showBackground?: boolean;
  /** 触发自动重新居中适配的键（变化时自动 fitView）。 */
  readonly autoFitKey?: string;
  /** 外层容器附加样式类名。 */
  readonly className?: string;
  /** 视口缩放/平移变化回调（用于同步 HUD 百分比显示）。 */
  readonly onZoomChange?: (zoom: number) => void;
  /** 单击节点回调。 */
  readonly onNodeClick?: (event: react.MouseEvent, node: N) => void;
  /** 节点拖拽结束回调（用于持久化星网等手动坐标）。 */
  readonly onNodeDragStop?: xyflow.OnNodeDrag<N>;
  /** 节点受控变更回调（启用自由拖拽时透传给内部位置状态）。 */
  readonly onNodesChange?: xyflow.OnNodesChange<N>;
  /** 单击画布空白处回调。 */
  readonly onPaneClick?: () => void;
  /** 双击画布空白处回调。 */
  readonly onPaneDoubleClick?: () => void;
  /** 画布实例就绪时回传精简控制句柄。 */
  readonly onReady?: (handle: JimuFlowHandle) => void;
  /** 可选叠加在画布之上的悬浮 HUD、工具条或抽屉插槽。 */
  readonly children?: react.ReactNode;
}

//==========================================================
// 无限画布内部渲染体与 Provider 封装组件
//==========================================================

/**
 * 内部画布渲染体（在 ReactFlowProvider 内部访问 useReactFlow 控制视口）。
 * @param props 共享画布配置与节点/连线数据。
 * @returns ReactFlow 元素。
 */
function JimuFlowInner<N extends xyflow.Node, E extends xyflow.Edge>(
  props: JimuFlowCanvasProps<N, E>,
): react.JSX.Element {
  // 1. 封装受控视口句柄并在挂载后通知外部调用方
  const rf = xyflow.useReactFlow<N, E>();
  const fitOpts = props.fitViewOptions ?? DEFAULT_FIT_OPTIONS;
  const lastFitKeyRef = react.useRef<string>('');
  const handle = react.useMemo<JimuFlowHandle>(
    () => ({
      fitView: (opts) => {
        void rf.fitView({ duration: 220, ...fitOpts, ...opts });
      },
      zoomTo: (zoom) => {
        void rf.zoomTo(zoom, { duration: 180 });
      },
      zoomIn: () => {
        void rf.zoomIn({ duration: 160 });
      },
      zoomOut: () => {
        void rf.zoomOut({ duration: 160 });
      },
    }),
    [rf, fitOpts],
  );

  react.useEffect(() => {
    props.onReady?.(handle);
  }, [handle, props.onReady]);


  // 2. 监听 autoFitKey 变化并在下一渲染帧自动居中适配全图
  react.useEffect(() => {
    const key = props.autoFitKey;
    if (key === undefined || key.length === 0 || key === lastFitKeyRef.current) return;
    if (props.nodes.length === 0) return;

    lastFitKeyRef.current = key;
    const rafId = window.requestAnimationFrame(() => {
      void rf.fitView({ duration: 200, ...fitOpts });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [props.autoFitKey, props.nodes.length, rf, fitOpts]);


  // 3. 推导交互开关并渲染 ReactFlow 与点阵网格背景
  const zoomOnScroll = props.zoomOnScroll !== false;
  const preventScrolling = props.preventScrolling ?? zoomOnScroll;
  const showBg = props.showBackground !== false;
  const cls = props.className ? `jb-flow-canvas ${props.className}` : 'jb-flow-canvas';

  return (
    <div className={cls} onDoubleClick={props.onPaneDoubleClick}>
      <xyflow.ReactFlow<N, E>
        nodes={props.nodes}
        edges={props.edges}
        nodeTypes={props.nodeTypes}
        nodesDraggable={props.nodesDraggable === true}
        nodesConnectable={false}
        elementsSelectable={false}
        zoomOnScroll={zoomOnScroll}
        zoomOnDoubleClick={false}
        preventScrolling={preventScrolling}
        panOnDrag
        onlyRenderVisibleElements
        minZoom={props.minZoom ?? 0.2}
        maxZoom={props.maxZoom ?? 2.6}
        fitView={props.fitView !== false}
        fitViewOptions={fitOpts}
        proOptions={FLOW_PRO_OPTIONS}
        onNodesChange={props.onNodesChange}
        onNodeClick={props.onNodeClick}
        onNodeDragStop={props.onNodeDragStop}
        onPaneClick={props.onPaneClick}
        onMove={(_ev, vp) => props.onZoomChange?.(vp.zoom)}
      >
        {showBg && (
          <xyflow.Background
            variant={xyflow.BackgroundVariant.Dots} gap={24} size={1.2} color="var(--jb-border-strong)"
          />
        )}
        {props.children}
      </xyflow.ReactFlow>
    </div>
  );
}

/**
 * 渲染带独立 ReactFlowProvider 隔离上下文的统一无限画布。
 * 调用方：KnowledgeDotCanvas.tsx、ChatCanvasCard.tsx。
 * @param props 共享画布属性。
 * @returns 无限画布 JSX 元素。
 */
export function JimuFlowCanvas<N extends xyflow.Node = xyflow.Node, E extends xyflow.Edge = xyflow.Edge>(
  props: JimuFlowCanvasProps<N, E>,
): react.JSX.Element {
  return (
    <xyflow.ReactFlowProvider><JimuFlowInner {...props} /></xyflow.ReactFlowProvider>
  );
}
