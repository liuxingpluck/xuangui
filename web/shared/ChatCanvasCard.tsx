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
import type * as canvasTypes from '../types/DomainTypes.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as canvasEngine from './ChatCanvasParser.ts';
import * as jimuFlow from './flow/JimuFlowCanvas.tsx';

//==========================================================
// 属性契约、React Flow 自定义节点与协议降级代码块
//==========================================================

/** 聊天内嵌交互画布组件属性契约。 */
export interface ChatCanvasCardProps {
  readonly rawCode: string; /** Markdown 围栏代码块内提取到的原始 JSON 字符串 */
  readonly lang: string;    /** Markdown 围栏代码块语言标识 */
}

type ChatCanvasFlowNode = xyflow.Node<{ readonly node: canvasTypes.CanvasLayoutNode }, 'chatCanvasNode'>;

/** 渲染单张聊天内嵌思维导图或流程图节点。 */
function ChatCanvasNodeView(props: xyflow.NodeProps<ChatCanvasFlowNode>): react.JSX.Element {
  const item = props.data.node;
  let cls = `jb-rf-chat-node jb-rf-chat-node--${item.variant}`;
  if (item.branchIndex >= 0) cls += ` jb-rf-chat-node--branch-${String(item.branchIndex % 4)}`;
  return (
    <div
      className={cls} style={{ width: item.width, minHeight: item.height, fontSize: item.fontSize }}
      title={item.label}
    >
      <xyflow.Handle
        type="target" position={xyflow.Position.Top} style={jimuFlow.HIDDEN_HANDLE_STYLE} isConnectable={false}
      />
      <span>{item.lines.join('\n')}</span>
      <xyflow.Handle
        type="source" position={xyflow.Position.Bottom} style={jimuFlow.HIDDEN_HANDLE_STYLE} isConnectable={false}
      />
    </div>
  );
}

/** React Flow 稳定自定义节点类型映射表。 */
const CHAT_CANVAS_NODE_TYPES: xyflow.NodeTypes = { chatCanvasNode: ChatCanvasNodeView };

/** 协议解析失败时的优雅降级代码块（附带温和提示与复制按钮）。 */
function CanvasFallbackCodeBlock(props: { readonly rawCode: string; readonly reason: string }): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState(false);
  const handleCopy = async (): Promise<void> => {
    if (!(await commonUtils.copyTextSafe({ text: props.rawCode }))) return;
    setCopied(true);
    void antdMsg.success('代码已复制到剪贴板');
    window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="jb-canvas-fallback" onClick={(ev) => ev.stopPropagation()}>
      <div className="jb-canvas-fallback__notice">
        <antdIcons.InfoCircleOutlined />
        <span>画布数据未满足完整 JSON 协议（{props.reason}），已自动回退为代码视图。</span>
      </div>
      <div className="jb-pre-wrap">
        <antd.Button
          size="small" type="text" className="jb-pre-copy" aria-label="复制代码块"
          icon={copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
          onClick={(ev) => { ev.stopPropagation(); void handleCopy(); }}
        />
        <pre><code>{props.rawCode}</code></pre>
      </div>
    </div>
  );
}

//==========================================================
// 对外画布入口与交互式主渲染体
//==========================================================

/** 渲染聊天内嵌交互画布卡片（基于 @xyflow/react：自动居中、缩放、源码切换与全网页 Portal 放大）。 */
export function ChatCanvasCard(props: ChatCanvasCardProps): react.JSX.Element {
  const parseResult = react.useMemo(
    () => canvasEngine.parseChatCanvasSpec({ rawCode: props.rawCode, lang: props.lang }),
    [props.rawCode, props.lang],
  );
  if (!parseResult.ok) return <CanvasFallbackCodeBlock rawCode={props.rawCode} reason={parseResult.reason} />;
  return <ChatCanvasInteractiveBody spec={parseResult.spec} rawCode={props.rawCode} />;
}

/** 已校验画布协议的交互式主渲染体。 */
function ChatCanvasInteractiveBody(props: {
  readonly spec: canvasTypes.ChatCanvasSpec; readonly rawCode: string;
}): react.JSX.Element {
  // 1. 计算布局结果与美化 JSON 源码，初始化视图模式、全屏与尺寸状态
  const { message: antdMsg } = antd.App.useApp();
  const layout = react.useMemo(() => canvasEngine.computeChatCanvasLayout({ spec: props.spec }), [props.spec]);
  const formattedSource = react.useMemo(() => {
    try { return JSON.stringify(JSON.parse(props.rawCode), null, 2); } catch { return props.rawCode; }
  }, [props.rawCode]);

  const [viewMode, setViewMode] = react.useState<'canvas' | 'source'>('canvas');
  const [isFullscreen, setIsFullscreen] = react.useState(false);
  const [copiedSource, setCopiedSource] = react.useState(false);
  const [zoom, setZoom] = react.useState(1);
  const [inlineCardWidth, setInlineCardWidth] = react.useState(680);
  const [windowHeight, setWindowHeight] = react.useState(() => {
    if (typeof window !== 'undefined' && Number.isFinite(window.innerHeight)) return window.innerHeight;
    return 900;
  });

  const inlineCardRef = react.useRef<HTMLDivElement | null>(null);
  const flowHandleRef = react.useRef<jimuFlow.JimuFlowHandle | null>(null);
  const handleReady = react.useCallback((h: jimuFlow.JimuFlowHandle): void => { flowHandleRef.current = h; }, []);


  // 2. 监听卡片容器宽度、窗口高度与全屏 Esc 退出事件
  react.useEffect(() => {
    const el = inlineCardRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined && w > 120) setInlineCardWidth(Math.round(w));
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  react.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = (): void => setWindowHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  react.useEffect(() => {
    if (!isFullscreen || typeof window === 'undefined') return undefined;
    const onKeyDown = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') setIsFullscreen(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen]);


  // 3. 映射 React Flow 节点/连线数据并计算内嵌自适应高度
  const rfNodes = react.useMemo<ChatCanvasFlowNode[]>(() => layout.nodes.map((node) => ({
    id: node.id, type: 'chatCanvasNode' as const, position: { x: node.x, y: node.y }, draggable: false, data: { node },
  })), [layout.nodes]);

  const rfEdges = react.useMemo<xyflow.Edge[]>(() => layout.edges.map((edge) => {
    let markerEnd: xyflow.EdgeMarkerType | undefined;
    if (edge.hasArrow) markerEnd = { type: xyflow.MarkerType.ArrowClosed, width: 16, height: 16 };
    return {
      id: edge.id, source: edge.source, target: edge.target,
      type: layout.kind === 'flowchart' ? 'smoothstep' : 'default',
      label: edge.label || undefined, animated: edge.isBackEdge, markerEnd,
      style: {
        stroke: edge.isBackEdge ? 'var(--jb-warn)' : 'var(--jb-accent-border)',
        strokeWidth: 1.6, strokeDasharray: edge.isBackEdge ? '5 4' : undefined,
      },
    };
  }), [layout.edges, layout.kind]);

  const inlineHeightPx = react.useMemo(() => canvasEngine.computeInlineCardHeightPx({
    bounds: layout.bounds, containerWidth: inlineCardWidth, viewportHeight: windowHeight,
  }), [layout.bounds, inlineCardWidth, windowHeight]);

  const handleCopySource = async (): Promise<void> => {
    if (!(await commonUtils.copyTextSafe({ text: formattedSource }))) return;
    setCopiedSource(true);
    void antdMsg.success('画布 JSON 已复制');
    window.setTimeout(() => setCopiedSource(false), 1500);
  };


  // 4. 构造内嵌与全屏复用的画布卡片渲染器，全屏态通过 Portal 挂至 body
  const renderCard = (fullscreen: boolean): react.JSX.Element => {
    const isFlow = layout.kind === 'flowchart';
    let badgeCls = 'jb-canvas-card__badge jb-canvas-card__badge--mindmap';
    let statsText = `${String(layout.nodeCount)} 节点`;
    if (isFlow) {
      badgeCls = 'jb-canvas-card__badge jb-canvas-card__badge--flowchart';
      statsText = `${String(layout.nodeCount)} 节点 · ${String(layout.edgeCount)} 连线`;
    }
    let cardCls = 'jb-canvas-card jb-canvas-card--inline';
    let modePrefix = 'in';
    let fsTooltip = '一键全网页放大（100vw × 100vh）';
    let fsIcon = <antdIcons.FullscreenOutlined />;
    if (fullscreen) {
      cardCls = 'jb-canvas-card jb-canvas-card--fullscreen';
      modePrefix = 'fs';
      fsTooltip = '还原到聊天窗口（Esc）';
      fsIcon = <antdIcons.FullscreenExitOutlined />;
    }
    const fitKey = `${modePrefix}:${layout.kind}:${String(layout.nodeCount)}:${String(layout.edgeCount)}`;
    const cardStyle = fullscreen ? undefined : { height: inlineHeightPx };
    const srcIcon = viewMode === 'source' ? <antdIcons.ApartmentOutlined /> : <antdIcons.CodeOutlined />;
    const zoomText = `${String(Math.round(zoom * 100))}%`;

    return (
      <div
        ref={fullscreen ? undefined : inlineCardRef} className={cardCls}
        style={cardStyle} onClick={(ev) => ev.stopPropagation()}
      >
        <header className="jb-canvas-card__head">
          <div className="jb-canvas-card__meta">
            <span className={badgeCls}>{isFlow ? '🔀 流程图' : '🧠 思维导图'}</span>
            <span className="jb-canvas-card__title" title={layout.title}>{layout.title}</span>
            <span className="jb-canvas-card__stats">{statsText}</span>
          </div>
          <div className="jb-canvas-card__tools">
            {viewMode === 'canvas' && (
              <>
                <div className="jb-canvas-card__zoom-group">
                  <antd.Tooltip title="缩小">
                    <antd.Button
                      size="small" type="text" icon={<antdIcons.MinusOutlined />} aria-label="缩小画布"
                      onClick={() => flowHandleRef.current?.zoomOut()}
                    />
                  </antd.Tooltip>
                  <span className="jb-canvas-card__zoom-val" title="当前缩放比例">{zoomText}</span>
                  <antd.Tooltip title="放大">
                    <antd.Button
                      size="small" type="text" icon={<antdIcons.PlusOutlined />} aria-label="放大画布"
                      onClick={() => flowHandleRef.current?.zoomIn()}
                    />
                  </antd.Tooltip>
                </div>
                <antd.Tooltip title="自动居中适应全部图形">
                  <antd.Button
                    size="small" type="text" icon={<antdIcons.AimOutlined />}
                    onClick={() => flowHandleRef.current?.fitView()}
                  >居中适应</antd.Button>
                </antd.Tooltip>
              </>
            )}
            {viewMode === 'source' && (
              <antd.Tooltip title="复制画布 JSON 源码">
                <antd.Button
                  size="small" type="text" onClick={() => void handleCopySource()}
                  icon={copiedSource ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
                >复制</antd.Button>
              </antd.Tooltip>
            )}
            <antd.Tooltip title="在交互画布与原始 JSON 源码之间切换">
              <antd.Button
                size="small" type="text" icon={srcIcon}
                onClick={() => setViewMode((m) => (m === 'canvas' ? 'source' : 'canvas'))}
              >
                {viewMode === 'source' ? '画布' : '源码'}
              </antd.Button>
            </antd.Tooltip>
            <antd.Tooltip title={fsTooltip}>
              <antd.Button
                size="small" type="primary" ghost={!fullscreen} className="jb-canvas-card__fs-btn"
                icon={fsIcon} onClick={() => setIsFullscreen((f) => !f)}
              >
                {fullscreen ? '退出全屏' : '全屏放大'}
              </antd.Button>
            </antd.Tooltip>
          </div>
        </header>

        {viewMode === 'source' && <div className="jb-canvas-source"><pre><code>{formattedSource}</code></pre></div>}
        {viewMode === 'canvas' && (
          <div className="jb-canvas-stage" style={{ flex: '1 1 auto', minHeight: 0 }}>
            <jimuFlow.JimuFlowCanvas<ChatCanvasFlowNode>
              nodes={rfNodes} edges={rfEdges} nodeTypes={CHAT_CANVAS_NODE_TYPES}
              zoomOnScroll={fullscreen} preventScrolling={fullscreen}
              minZoom={canvasEngine.CANVAS_MIN_SCALE} maxZoom={canvasEngine.CANVAS_MAX_SCALE}
              autoFitKey={fitKey} onZoomChange={setZoom}
              onPaneDoubleClick={() => flowHandleRef.current?.fitView()} onReady={handleReady}
            />
          </div>
        )}
      </div>
    );
  };

  if (isFullscreen && typeof document !== 'undefined') {
    const placeholderStyle: react.CSSProperties = { height: 56, alignItems: 'center', justifyContent: 'center' };
    return (
      <>
        <div className="jb-canvas-card jb-canvas-card--inline" style={placeholderStyle}>
          <span>画布正在全屏查看中…（按 Esc 退出）</span>
        </div>
        {reactDom.createPortal(
          <div className="jb-canvas-fullscreen-portal" role="dialog" aria-modal="true" aria-label={layout.title}>
            {renderCard(true)}
          </div>,
          document.body,
        )}
      </>
    );
  }
  return renderCard(false);
}
