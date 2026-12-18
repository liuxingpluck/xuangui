/**
 * 积木 AI 聊天内嵌交互式画布组件（`ChatCanvasCard`，基于 `@xyflow/react`）。
 * 1. 内嵌体验：嵌入聊天气泡（高度 300px ~ 50vh 自适应），首帧自动居中适配，内嵌态禁用滚轮防止抢占消息流滚动。
 * 2. 工具与全屏：内置顶栏缩放/居中、源码与画布切换、一键复制 JSON 及全网页 Portal 放大（Esc 退出）。
 * 3. 容错降级：JSON 解析失败时优雅回退为普通代码块并提示原因，绝不白屏。
 * 4. 调用方：`web/shared/MarkdownBody.tsx`，底层协同 `ChatCanvasParser.ts` 与 `JimuFlowCanvas.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import * as antd from 'antd';
import * as react from 'react';
import * as reactDom from 'react-dom';
import { useMapStore } from '../stores/MapStore.ts';
import type * as canvasTypes from '../types/DomainTypes.ts';
import * as copyFeedback from './CopyFeedback.ts';
import * as overlay from './OverlayKeyboard.ts';
import * as canvasEngine from './ChatCanvasParser.ts';
import * as jimuFlow from './flow/JimuFlowCanvas.tsx';


// ======================================= 属性契约、React Flow 自定义节点与协议降级代码块 =======================================

interface ChatCanvasCardProps {
  readonly rawCode: string; readonly lang: string;
}
type ChatCanvasFlowNode = xyflow.Node<{ readonly node: canvasTypes.CanvasLayoutNode }, 'chatCanvasNode'>;

function ChatCanvasNodeView(props: xyflow.NodeProps<ChatCanvasFlowNode>): react.JSX.Element {
  const item = props.data.node;
  let cls = `jb-rf-chat-node jb-rf-chat-node--${item.variant}`;
  if (item.branchIndex >= 0) cls += ` jb-rf-chat-node--branch-${String(item.branchIndex % 4)}`;
  return (
    <div className={cls} style={{ width: item.width, minHeight: item.height, fontSize: item.fontSize }}
      title={item.label}>
      <xyflow.Handle type="target" position={xyflow.Position.Top} style={jimuFlow.HIDDEN_HANDLE_STYLE}
        isConnectable={false} />
      <span>{item.lines.join('\n')}</span>
      <xyflow.Handle type="source" position={xyflow.Position.Bottom} style={jimuFlow.HIDDEN_HANDLE_STYLE}
        isConnectable={false} /></div>
  );
}

const CHAT_CANVAS_NODE_TYPES: xyflow.NodeTypes = { chatCanvasNode: ChatCanvasNodeView };

function CanvasFallbackCodeBlock(props: { readonly rawCode: string; readonly reason: string }): react.JSX.Element {
  const { copied, copy } = copyFeedback.useCopyFeedback(props.rawCode);
  return (
    <div className="jb-canvas-fallback" onClick={(ev) => ev.stopPropagation()}>
      <div className="jb-canvas-fallback__notice"><antdIcons.InfoCircleOutlined />
        <span>画布数据未满足完整 JSON 协议（{props.reason}），已自动回退为代码视图。</span></div>
      <div className="jb-pre-wrap">
        <antd.Button size="small" type="text" className="jb-pre-copy" aria-label="复制代码块"
          icon={copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
          onClick={(ev) => {
            ev.stopPropagation();
            void copy({ text: props.rawCode, success: '代码已复制到剪贴板' });
          }} />
        <pre><code>{props.rawCode}</code></pre></div></div>
  );
}


// ======================================= 对外画布入口与交互式主渲染体 =======================================

/** 渲染聊天内嵌交互画布卡片（基于 @xyflow/react：自动居中、缩放、源码切换与全网页 Portal 放大）。 */
export function ChatCanvasCard(props: ChatCanvasCardProps): react.JSX.Element {
  const parseResult = react.useMemo(() => canvasEngine.parseChatCanvasSpec({
    rawCode: props.rawCode, lang: props.lang,
  }), [props.rawCode, props.lang]);
  if (!parseResult.ok) return <CanvasFallbackCodeBlock rawCode={props.rawCode} reason={parseResult.reason} />;
  return <ChatCanvasInteractiveBody spec={parseResult.spec} rawCode={props.rawCode} />;
}

function ChatCanvasInteractiveBody(props: {
  readonly spec: canvasTypes.ChatCanvasSpec; readonly rawCode: string;
}): react.JSX.Element {
  const layout = react.useMemo(() => canvasEngine.computeChatCanvasLayout({ spec: props.spec }), [props.spec]);
  const formattedSource = react.useMemo(() => {
    try { return JSON.stringify(JSON.parse(props.rawCode), null, 2); } catch { return props.rawCode; }
  }, [props.rawCode]);

  const [inlineMode, setInlineMode] = react.useState<'canvas' | 'source'>('canvas');
  const [fullscreenMode, setFullscreenMode] = react.useState<'canvas' | 'source'>('canvas');
  const [isFullscreen, setIsFullscreen] = react.useState(false);
  const returnFocusRef = react.useRef<HTMLElement | null>(null);
  const [inFocusDock, setInFocusDock] = react.useState(false);
  const { copied: copiedSource, copy } = copyFeedback.useCopyFeedback(props.rawCode);
  const [canProject, setCanProject] = react.useState(false);
  const dialogRef = react.useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = react.useState(1);
  const [inlineCardWidth, setInlineCardWidth] = react.useState(680);
  const [windowHeight, setWindowHeight] = react.useState(() => (
    typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 900
  ));
  const inlineCardRef = react.useRef<HTMLDivElement | null>(null);
  const flowHandleRef = react.useRef<jimuFlow.JimuFlowHandle | null>(null);
  const handleReady = react.useCallback((h: jimuFlow.JimuFlowHandle): void => { flowHandleRef.current = h; }, []);

  react.useEffect(() => {
    const el = inlineCardRef.current;
    if (!el) return undefined;
    setInFocusDock(el.closest('.jb-focus-dock') !== null);
    setCanProject(el.closest('.jb-chat-stage') !== null);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined && w > 120) setInlineCardWidth(Math.round(w));
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const openOnMainCanvas = (): void => {
    const el = inlineCardRef.current;
    const botId = el?.closest<HTMLElement>('[data-chat-stream]')?.dataset.chatStream;
    const entryId = el?.closest<HTMLElement>('[data-chat-entry]')?.dataset.chatEntry;
    if (!botId) return;
    const diagram: canvasEngine.ExtractedChatDiagram = {
      id: `project:${String(Date.now())}`, entryId, title: layout.title, kind: props.spec.type,
      rawCode: props.rawCode.trim(), spec: props.spec, timestamp: Date.now(),
    };
    useMapStore.setState({ workspaceView: 'focus', pendingDiagram: { botId, diagram } });
  };

  react.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = (): void => setWindowHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  overlay.useOverlayKeyboard({ open: isFullscreen, onClose: () => setIsFullscreen(false), ref: dialogRef });
  react.useLayoutEffect(() => {
    // 原卡片解除 inert 后再归还焦点，避免浏览器在切入全屏时已先清空 activeElement。
    if (isFullscreen) return;
    const trigger = returnFocusRef.current;
    returnFocusRef.current = null;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  }, [isFullscreen]);

  const rfNodes = react.useMemo<ChatCanvasFlowNode[]>(() => layout.nodes.map((node) => ({
    id: node.id, type: 'chatCanvasNode' as const, position: { x: node.x, y: node.y }, draggable: false, data: { node },
  })), [layout.nodes]);

  const rfEdges = react.useMemo<xyflow.Edge[]>(() => layout.edges.map((edge) => {
    const isNeg = edge.polarity === '-' || edge.isBackEdge;
    const isPos = !isNeg && edge.polarity === '+';
    let stroke = 'var(--jb-accent-border)';
    if (isNeg) stroke = 'var(--jb-warn)';
    else if (isPos) stroke = 'var(--jb-cyan)';
    let markerEnd: xyflow.EdgeMarkerType | undefined;
    if (edge.hasArrow) markerEnd = { type: xyflow.MarkerType.ArrowClosed, width: 16, height: 16, color: stroke };
    const edgeType = layout.kind === 'flowchart' || layout.kind === 'causal' ? 'smoothstep' : 'default';
    return {
      id: edge.id, source: edge.source, target: edge.target,
      type: edgeType,
      label: edge.label || undefined, animated: edge.isBackEdge, markerEnd,
      style: {
        stroke,
        strokeWidth: isNeg || isPos ? 1.8 : 1.6,
        strokeDasharray: isNeg ? '5 4' : undefined,
      },
    };
  }), [layout.edges, layout.kind]);

  const inlineHeightPx = react.useMemo(() => canvasEngine.computeInlineCardHeightPx({
    bounds: layout.bounds, containerWidth: inlineCardWidth, viewportHeight: windowHeight,
  }), [layout.bounds, inlineCardWidth, windowHeight]);

  const renderCard = (fullscreen: boolean): react.JSX.Element => {
    const viewMode = fullscreen ? fullscreenMode : inlineMode;
    const setViewMode = fullscreen ? setFullscreenMode : setInlineMode;
    const toggleFullscreen = (event: react.MouseEvent<HTMLElement>): void => {
      if (!fullscreen) {
        returnFocusRef.current = event.currentTarget;
        setFullscreenMode(inlineMode);
      }
      setIsFullscreen(!fullscreen);
    };
    const isFlow = layout.kind === 'flowchart' || layout.kind === 'causal';
    const isCausal = layout.kind === 'causal';
    let badgeVariant = 'mindmap';
    if (isCausal) badgeVariant = 'causal';
    else if (isFlow) badgeVariant = 'flowchart';
    const badgeCls = `jb-canvas-card__badge jb-canvas-card__badge--${badgeVariant}`;
    let kindBadgeText = '🧠 思维导图';
    if (isCausal) kindBadgeText = '🔄 因果回路';
    else if (isFlow) kindBadgeText = '🔀 流程图';
    let statsText = `${String(layout.nodeCount)} 节点`;
    if (isFlow) statsText += ` · ${String(layout.edgeCount)} 连线`;
    const cardCls = `jb-canvas-card jb-canvas-card--${fullscreen ? 'fullscreen' : 'inline'}`;
    const modeTag = fullscreen ? 'fs' : 'in';
    const fitKey = `${modeTag}:${layout.kind}:${String(layout.nodeCount)}:${String(layout.edgeCount)}`;
    const fsTooltip = fullscreen ? '还原到聊天窗口（Esc）' : '一键全网页放大（100vw × 100vh）';
    let fsIcon = <antdIcons.FullscreenOutlined />;
    if (fullscreen) fsIcon = <antdIcons.FullscreenExitOutlined />;
    const srcIcon = viewMode === 'source' ? <antdIcons.ApartmentOutlined /> : <antdIcons.CodeOutlined />;
    const copyIcon = copiedSource ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />;
    let cardStyle: react.CSSProperties | undefined = { height: inlineHeightPx };
    let cardRef: react.RefObject<HTMLDivElement | null> | undefined = inlineCardRef;
    if (fullscreen) { cardStyle = undefined; cardRef = undefined; }

    if (!fullscreen && inFocusDock && viewMode === 'canvas') {
      return (
        <div ref={inlineCardRef} className="jb-canvas-card jb-canvas-card--projected"
          onClick={(ev) => ev.stopPropagation()}>
          <div className="jb-canvas-card__meta">
            <span className={badgeCls}>{kindBadgeText}</span>
            <span className="jb-canvas-card__title" title={layout.title}>{layout.title}</span>
            <span className="jb-canvas-card__stats">{statsText} · 已在主画布展开</span></div>
          <div className="jb-canvas-card__tools">
            <antd.Button size="small" type="primary" ghost icon={<antdIcons.AimOutlined />}
              onClick={openOnMainCanvas}>定位画布</antd.Button>
            <antd.Button size="small" type="text" icon={srcIcon} onClick={() => setViewMode('source')}>源码</antd.Button>
            <antd.Button size="small" type="text" icon={fsIcon} onClick={toggleFullscreen}>全屏</antd.Button>
          </div></div>
      );
    }

    return (
      <div ref={cardRef} className={cardCls} style={cardStyle} onClick={(ev) => ev.stopPropagation()}>
        <header className="jb-canvas-card__head">
          <div className="jb-canvas-card__meta">
            <span className={badgeCls}>{kindBadgeText}</span>
            <span className="jb-canvas-card__title" title={layout.title}>{layout.title}</span>
            <span className="jb-canvas-card__stats">{statsText}</span></div>
          <div className="jb-canvas-card__tools">
            {!fullscreen && canProject && <antd.Tooltip title="切到主画布直接展开并居中查看">
              <antd.Button size="small" type="text" icon={<antdIcons.NodeIndexOutlined />}
                onClick={openOnMainCanvas}>画布展开</antd.Button></antd.Tooltip>}
            {viewMode === 'canvas' && (<>
              <div className="jb-canvas-card__zoom-group">
                <antd.Tooltip title="缩小"><antd.Button size="small" type="text" icon={<antdIcons.MinusOutlined />}
                  aria-label="缩小画布" onClick={() => flowHandleRef.current?.zoomOut()} /></antd.Tooltip>
                <span className="jb-canvas-card__zoom-val" title="当前缩放比例">{String(Math.round(zoom * 100))}%</span>
                <antd.Tooltip title="放大"><antd.Button size="small" type="text" icon={<antdIcons.PlusOutlined />}
                  aria-label="放大画布" onClick={() => flowHandleRef.current?.zoomIn()} /></antd.Tooltip></div>
              <antd.Tooltip title="自动居中适应全部图形"><antd.Button size="small" type="text"
                icon={<antdIcons.AimOutlined />} onClick={() => flowHandleRef.current?.fitView()}>居中适应</antd.Button>
              </antd.Tooltip></>)}
            {viewMode === 'source' && <antd.Tooltip title="复制画布 JSON 源码">
              <antd.Button size="small" type="text"
                onClick={() => void copy({ text: formattedSource, success: '画布 JSON 已复制' })}
                icon={copyIcon}>复制</antd.Button></antd.Tooltip>}
            <antd.Tooltip title="在交互画布与原始 JSON 源码之间切换">
              <antd.Button size="small" type="text" icon={srcIcon}
                onClick={() => setViewMode((m) => (m === 'canvas' ? 'source' : 'canvas'))}>
                {viewMode === 'source' ? '画布' : '源码'}</antd.Button></antd.Tooltip>
            <antd.Tooltip title={fsTooltip}>
              <antd.Button size="small" type="primary" ghost={!fullscreen} className="jb-canvas-card__fs-btn"
                icon={fsIcon} onClick={toggleFullscreen}>
                {fullscreen ? '退出全屏' : '全屏放大'}</antd.Button></antd.Tooltip>
          </div></header>

        {viewMode === 'source' && <div className="jb-canvas-source"><pre><code>{formattedSource}</code></pre></div>}
        {viewMode === 'canvas' && (fullscreen || !isFullscreen) && (
          <div className="jb-canvas-stage" style={{ flex: '1 1 auto', minHeight: 0 }}>
            <jimuFlow.JimuFlowCanvas<ChatCanvasFlowNode> nodes={rfNodes} edges={rfEdges}
              nodeTypes={CHAT_CANVAS_NODE_TYPES} zoomOnScroll={fullscreen} preventScrolling={fullscreen}
              minZoom={canvasEngine.CANVAS_MIN_SCALE} maxZoom={canvasEngine.CANVAS_MAX_SCALE}
              autoFitKey={fitKey} onZoomChange={setZoom}
              onPaneDoubleClick={() => flowHandleRef.current?.fitView()} onReady={handleReady} /></div>)}
      </div>
    );
  };

  // 原卡片和触发按钮保持挂载，避免虚拟列表高度跳变，并为关闭时的焦点回退保留节点。
  return (
    <>
      <div inert={isFullscreen} className="jb-canvas-inline-slot">{renderCard(false)}</div>
      {isFullscreen && reactDom.createPortal(
        <div ref={dialogRef} className="jb-canvas-fullscreen-portal" role="dialog"
          aria-modal="true" aria-label={layout.title} tabIndex={-1}>
          {renderCard(true)}</div>, document.body,
      )}
    </>
  );
}
