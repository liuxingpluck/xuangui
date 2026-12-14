/**
 * 积木 AI 多形态知识图谱与 Obsidian 点状双链思考网画布组件（基于 `@xyflow/react`）。
 */
import * as antdIcons from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as posHelper from '../../stores/MapStore.ts';
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as jimuFlow from '../flow/JimuFlowCanvas.tsx';
import * as kbLayout from './KnowledgeHierarchyLayout.ts';
import * as masteryWidgets from './KnowledgeMasteryWidgets.tsx';


// ======================================= 常量配置、组件属性与 React Flow 节点类型契约 =======================================

const KB_DOT_POS_KEY = 'jimubots.kb.dotPositions.v1';
const PRESET_CLEAR_SCALE = 0.6;
const LAYOUT_MODE_OPTIONS: ReadonlyArray<{
  readonly value: kbLayout.KnowledgeCanvasLayoutMode; readonly label: string; readonly icon: react.JSX.Element;
}> = [
  { value: 'tree-lr', label: '左→右思维树', icon: <antdIcons.PartitionOutlined /> },
  { value: 'pyramid', label: '金字塔', icon: <antdIcons.ApartmentOutlined /> },
  { value: 'star', label: '星网双链', icon: <antdIcons.DeploymentUnitOutlined /> },
];
const NODE_TYPE_OPTIONS: ReadonlyArray<{ readonly value: mapTypes.ThinkingNodeType; readonly label: string }> = [
  { value: 'knowledge', label: '知识沉淀' }, { value: 'constraint', label: '强行约束' },
  { value: 'tool', label: '工具档案' }, { value: 'topic', label: '核心主题' }, { value: 'execution', label: '执行经验' },
];

interface KnowledgeDotCanvasProps {
  readonly botId: string; readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly tools: readonly types.ToolCatalogEntry[]; readonly checks: readonly mapTypes.ThinkingCheckItem[];
  readonly activeSessionId: string; readonly selectedDotId: string;
  readonly loading: boolean; readonly hasInspector: boolean; readonly safeLeftInsetPx?: number;
  readonly defaultLayoutMode?: kbLayout.KnowledgeCanvasLayoutMode;
  readonly layoutMode?: kbLayout.KnowledgeCanvasLayoutMode;
  readonly onChangeLayoutMode?: (input: { readonly mode: kbLayout.KnowledgeCanvasLayoutMode }) => void;
  readonly defaultShowTools?: boolean; readonly masteryFilter?: kbLayout.KnowledgeMasteryFilter;
  readonly onChangeMasteryFilter?: (input: { readonly filter: kbLayout.KnowledgeMasteryFilter }) => void;
  readonly onSelectDot: (input: { readonly nodeId: string }) => void; readonly onRefresh: () => void;
  readonly onNodeCreated: (input: { readonly nodeId: string }) => void; readonly onRequestCreate?: () => void;
}
type StarDotFlowData = {
  readonly dot: kbLayout.KnowledgeDotNode; readonly selected: boolean; readonly onSelect: (id: string) => void;
};
type HierarchyCardFlowData = {
  readonly card: kbLayout.KnowledgeHierarchyCard; readonly mode: 'tree-lr' | 'pyramid';
  readonly selected: boolean; readonly onSelect: (id: string) => void;
};
type KbFlowNode = xyflow.Node<StarDotFlowData, 'starDot'> | xyflow.Node<HierarchyCardFlowData, 'hierarchyCard'>;


// ======================================= 自定义 React Flow 节点视图与新建知识弹窗 =======================================

function StarDotNodeView(props: xyflow.NodeProps<xyflow.Node<StarDotFlowData, 'starDot'>>): react.JSX.Element {
  const { dot, selected, onSelect } = props.data;
  let cls = `jb-kb-rf-dot jb-kb-rf-dot--${dot.nodeType} is-${dot.tier}`;
  if (selected) cls += ' is-selected';
  return (
    <button type="button" className={cls} title={dot.title}
      onClick={(ev) => { ev.stopPropagation(); onSelect(dot.id); }}>
      <xyflow.Handle
        type="target" position={xyflow.Position.Top} style={jimuFlow.HIDDEN_HANDLE_STYLE} isConnectable={false}
      />
      <span className="jb-kb-rf-dot__orb">
        {dot.orderIndex > 0 && <span className="jb-kb-rf-dot__order">{String(dot.orderIndex)}</span>}
      </span>
      <span className="jb-kb-rf-dot__label">{dot.title}</span>
      <xyflow.Handle
        type="source" position={xyflow.Position.Bottom} style={jimuFlow.HIDDEN_HANDLE_STYLE} isConnectable={false}
      />
    </button>
  );
}

function HierarchyCardNodeView(
  props: xyflow.NodeProps<xyflow.Node<HierarchyCardFlowData, 'hierarchyCard'>>,
): react.JSX.Element {
  const { card, mode, selected, onSelect } = props.data;
  let cardCls = `jb-kb-hcard jb-kb-hcard-rf jb-kb-hcard--${card.nodeType}`;
  if (selected) cardCls += ' is-selected';
  const targetPos = mode === 'tree-lr' ? xyflow.Position.Left : xyflow.Position.Top;
  const sourcePos = mode === 'tree-lr' ? xyflow.Position.Right : xyflow.Position.Bottom;
  return (
    <button type="button" className={cardCls} data-mastery={card.mastery} data-selected={selected}
      aria-label={card.title} style={{ width: card.width, height: card.height }}
      onClick={(ev) => { ev.stopPropagation(); onSelect(card.id); }}>
      <xyflow.Handle type="target" position={targetPos} style={jimuFlow.HIDDEN_HANDLE_STYLE} isConnectable={false} />
      <div className="jb-kb-hcard__head">
        <span className="jb-kb-hcard__cat">
          <span className={`jb-know-dot jb-know-dot--${card.nodeType}`} aria-hidden="true" />
          <span className="jb-kb-hcard__level">L{String(card.depth + 1)}</span>
        </span>
        <div className="jb-kb-hcard__badges">
          <masteryWidgets.KnowledgeMasteryBadge mastery={card.mastery} compact />
        </div>
      </div>
      <div className="jb-kb-hcard__title" title={card.title}>{card.title}</div>
      {card.excerpt && <div className="jb-kb-hcard__excerpt">{card.excerpt}</div>}
      {!card.excerpt && <div className="jb-kb-hcard__excerpt is-empty">暂无正文内容，点击查看或编辑…</div>}
      <div className="jb-kb-hcard__foot">
        {card.childCount > 0 && (
          <span className="jb-kb-hcard__children">
            <antdIcons.FolderOutlined /><span>子项 {String(card.childCount)}</span>
          </span>
        )}
        <div className="jb-kb-hcard__tags">
          {card.tags.slice(0, 2).map((tag) => <span key={tag} className="jb-kb-hcard__tag">#{tag}</span>)}
          {card.tags.length > 2 && <span className="jb-kb-hcard__tag-more">+{String(card.tags.length - 2)}</span>}
        </div>
      </div>
      <xyflow.Handle type="source" position={sourcePos} style={jimuFlow.HIDDEN_HANDLE_STYLE} isConnectable={false} />
    </button>
  );
}

const KB_FLOW_NODE_TYPES: xyflow.NodeTypes = { starDot: StarDotNodeView, hierarchyCard: HierarchyCardNodeView };

function KnowledgeDotCreateModal(props: {
  readonly open: boolean; readonly botId: string; readonly activeSessionId: string;
  readonly onClose: () => void; readonly onCreated: (input: { readonly nodeId: string }) => void;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [title, setTitle] = react.useState('');
  const [nodeType, setNodeType] = react.useState<mapTypes.ThinkingNodeType>('knowledge');
  const [tagsText, setTagsText] = react.useState('');
  const [summary, setSummary] = react.useState('');
  const [submitting, setSubmitting] = react.useState(false);

  react.useEffect(() => {
    if (!props.open) return;
    setTitle(''); setNodeType('knowledge'); setTagsText(''); setSummary(''); setSubmitting(false);
  }, [props.open]);

  const handleCreateSubmit = async (): Promise<void> => {
    const cleanTitle = title.trim();
    if (!cleanTitle || !props.botId || submitting) return;
    setSubmitting(true);
    try {
      const res = await apiClient.upsertThinkingNode({
        botId: props.botId, nodeType, title: cleanTitle, summary: summary.trim(), mandatory: nodeType === 'constraint',
        tags: commonUtils.normalizeTagList({ raw: tagsText.split(/[,，\s]+/u) }),
        actor: 'human/manual', sessionId: props.activeSessionId,
      });
      void antdMsg.success('已新建知识节点');
      props.onClose();
      props.onCreated({ nodeId: res.node.id });
    } catch (err: unknown) {
      setSubmitting(false);
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '新建知识节点失败' }));
    }
  };

  return (
    <antd.Modal title="新建知识库节点" open={props.open} confirmLoading={submitting} okText="创建" cancelText="取消"
      onCancel={() => { if (!submitting) props.onClose(); }}
      onOk={() => void handleCreateSubmit()} okButtonProps={{ disabled: !title.trim() }}>
      <div className="jb-modal-form">
        <div className="jb-modal-field">
          <label className="jb-modal-label">标题（推荐 ≤16 字，60% 缩放清晰可读 · {String(title.length)}/20）</label>
          <antd.Input maxLength={20} value={title} placeholder="简明知识标题（≤20 字）…"
            onChange={(ev) => setTitle(ev.target.value)} />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">节点类别</label>
          <antd.Select value={nodeType} options={[...NODE_TYPE_OPTIONS]} onChange={setNodeType} />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">#标签（逗号或空格分隔）</label>
          <antd.Input value={tagsText} placeholder="例如：架构规范, 工具手册"
            onChange={(ev) => setTagsText(ev.target.value)} />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">正文详情与使用要点</label>
          <antd.Input.TextArea value={summary} autoSize={{ minRows: 3, maxRows: 6 }}
            placeholder="填写知识点正文、约束规则或工具使用技巧…" onChange={(ev) => setSummary(ev.target.value)} />
        </div>
      </div>
    </antd.Modal>
  );
}


// ======================================= 多形态知识图谱主画布组件（KnowledgeDotCanvas） =======================================

/** 渲染统一基于 @xyflow/react 的多形态知识画布（左→右思维树 / 金字塔 / 星网双链）与顶部控制 HUD。 */
export function KnowledgeDotCanvas(props: KnowledgeDotCanvasProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [localLayoutMode, setLocalLayoutMode] = react.useState<kbLayout.KnowledgeCanvasLayoutMode>(
    () => props.layoutMode ?? props.defaultLayoutMode ?? 'star',
  );
  const layoutMode = props.layoutMode ?? localLayoutMode;
  const [localMasteryFilter, setLocalMasteryFilter] = react.useState<kbLayout.KnowledgeMasteryFilter>('all');
  const activeMasteryFilter = props.masteryFilter ?? localMasteryFilter;
  const [selectedTags, setSelectedTags] = react.useState<readonly string[]>([]);
  const [keyword, setKeyword] = react.useState('');
  const [showTools, setShowTools] = react.useState(() => props.defaultShowTools !== false);
  const [zoom, setZoom] = react.useState(0.85);
  const [createOpen, setCreateOpen] = react.useState(false);
  const [positionsByBot, setPositionsByBot] = react.useState<mapTypes.ScopedManualPositionsMap>(
    () => posHelper.loadScopedPositionsFromStorage({ storageKey: KB_DOT_POS_KEY }),
  );
  const flowHandleRef = react.useRef<jimuFlow.JimuFlowHandle | null>(null);
  const handleReady = react.useCallback((h: jimuFlow.JimuFlowHandle): void => { flowHandleRef.current = h; }, []);
  const handleChangeLayoutMode = (input: { readonly mode: kbLayout.KnowledgeCanvasLayoutMode }): void => {
    if (props.onChangeLayoutMode) props.onChangeLayoutMode(input);
    else setLocalLayoutMode(input.mode);
  };
  const handleChangeMastery = (input: { readonly filter: kbLayout.KnowledgeMasteryFilter }): void => {
    if (props.onChangeMasteryFilter) props.onChangeMasteryFilter(input);
    else setLocalMasteryFilter(input.filter);
  };
  react.useEffect(() => { setSelectedTags([]); setKeyword(''); }, [props.botId]);

  const effectivePositions = react.useMemo(() => posHelper.mergeManualAndDragPositions({
    manualPositionsByScope: positionsByBot, scopeId: props.botId, dragOverride: null,
  }), [positionsByBot, props.botId]);
  const starLayout = react.useMemo(() => kbLayout.computeKnowledgeDotLayout({
    thinkingNodes: props.thinkingNodes, tools: props.tools, checks: props.checks,
    activeSessionId: props.activeSessionId, savedPositions: effectivePositions,
  }), [props.thinkingNodes, props.tools, props.checks, props.activeSessionId, effectivePositions]);

  const baseFilteredDots = react.useMemo(() => {
    const cleanKw = keyword.trim().toLowerCase();
    return starLayout.dots.filter((dot) => {
      if (!showTools && dot.nodeType === 'tool') return false;
      if (selectedTags.length > 0 && !selectedTags.some((t) => dot.tags.includes(t))) return false;
      const hay = `${dot.title} ${dot.summary} ${dot.tags.join(' ')} ${dot.toolName}`.toLowerCase();
      return !cleanKw || hay.includes(cleanKw);
    });
  }, [starLayout.dots, showTools, selectedTags, keyword]);

  const masteryCounts = react.useMemo(
    () => kbLayout.countNodesByMastery({ nodes: baseFilteredDots }), [baseFilteredDots],
  );
  const visibleDots = react.useMemo(
    () => baseFilteredDots.filter((d) => kbLayout.matchesMasteryFilter({ tags: d.tags, filter: activeMasteryFilter })),
    [baseFilteredDots, activeMasteryFilter],
  );
  const visibleDotIds = react.useMemo(() => new Set(visibleDots.map((d) => d.id)), [visibleDots]);
  const hierarchyResult = react.useMemo(() => {
    if (layoutMode === 'star') return undefined;
    return kbLayout.computeKnowledgeHierarchyLayout({ nodes: visibleDots, mode: layoutMode });
  }, [layoutMode, visibleDots]);

  const handleSelectNode = react.useCallback((nodeId: string) => props.onSelectDot({ nodeId }), [props.onSelectDot]);
  const computedNodes = react.useMemo<KbFlowNode[]>(() => {
    if (layoutMode !== 'star' && hierarchyResult) {
      return hierarchyResult.cards.map((card) => ({
        id: card.id, type: 'hierarchyCard' as const, draggable: false,
        position: { x: Math.round(card.x - card.width / 2), y: Math.round(card.y - card.height / 2) },
        data: { card, mode: layoutMode, selected: card.id === props.selectedDotId, onSelect: handleSelectNode },
      }));
    }
    return visibleDots.map((dot) => ({
      id: dot.id, type: 'starDot' as const, draggable: true,
      position: { x: Math.round(dot.x - 40), y: Math.round(dot.y - 20) },
      data: { dot, selected: dot.id === props.selectedDotId, onSelect: handleSelectNode },
    }));
  }, [layoutMode, hierarchyResult, visibleDots, props.selectedDotId, handleSelectNode]);

  const [rfNodes, setRfNodes, onNodesChange] = xyflow.useNodesState<KbFlowNode>(computedNodes);
  react.useEffect(() => setRfNodes(computedNodes), [computedNodes, setRfNodes]);

  const rfEdges = react.useMemo<xyflow.Edge[]>(() => {
    const sel = props.selectedDotId;
    const hasSel = sel.length > 0;
    if (layoutMode !== 'star' && hierarchyResult) {
      return hierarchyResult.edges.map((edge) => {
        const active = hasSel && (edge.source === sel || edge.target === sel);
        return {
          id: edge.id, source: edge.source, target: edge.target, type: 'default', animated: active,
          style: {
            stroke: active ? 'var(--jb-cyan)' : 'var(--jb-border-strong)',
            strokeWidth: active ? 2.2 : 1.3, opacity: hasSel && !active ? 0.25 : 0.88,
          },
        };
      });
    }
    return starLayout.edges.filter((e) => visibleDotIds.has(e.source) && visibleDotIds.has(e.target)).map((edge) => {
      const active = hasSel && (edge.source === sel || edge.target === sel);
      const isLink = edge.kind === 'link';
      let stroke = isLink ? 'var(--jb-accent-border)' : 'var(--jb-border-strong)';
      let strokeWidth = isLink ? 1.4 : 1;
      if (active) { stroke = 'var(--jb-cyan)'; strokeWidth = 2; }
      let dash: string | undefined = '4 4';
      if (isLink) dash = undefined;
      let opacity = 0.78;
      if (hasSel && !active) opacity = 0.2;
      return {
        id: edge.id, source: edge.source, target: edge.target, type: 'straight', animated: active,
        style: { stroke, strokeWidth, strokeDasharray: dash, opacity },
      };
    });
  }, [layoutMode, hierarchyResult, starLayout.edges, visibleDotIds, props.selectedDotId]);

  const handleNodeDragStop: xyflow.OnNodeDrag<KbFlowNode> = react.useCallback((_ev, node) => {
    if (layoutMode !== 'star') return;
    setPositionsByBot((prev) => posHelper.updateScopedPositionMap({
      storageKey: KB_DOT_POS_KEY, prevAll: prev, scopeId: props.botId, sessionId: node.id,
      position: { x: Math.round(node.position.x + 40), y: Math.round(node.position.y + 20) },
    }));
  }, [layoutMode, props.botId]);

  const handleResetStarPositions = react.useCallback(() => {
    setPositionsByBot((prev) => posHelper.clearScopedPositionMap({
      storageKey: KB_DOT_POS_KEY, prevAll: prev, scopeId: props.botId,
    }));
    flowHandleRef.current?.fitView();
    void antdMsg.success('已恢复自动星网排布');
  }, [props.botId, antdMsg]);

  const tagOptions = react.useMemo(
    () => starLayout.tagStats.map((i) => ({ value: i.tag, label: `#${i.tag} (${String(i.count)})` })),
    [starLayout.tagStats],
  );
  const safeLeft = props.safeLeftInsetPx ?? 0;
  const autoFitKey = `${props.botId}:${layoutMode}:${activeMasteryFilter}:${String(visibleDots.length)}`;
  let stageStyle: react.CSSProperties | undefined;
  if (safeLeft > 0) stageStyle = { ['--jb-kb-safe-left' as string]: `${String(safeLeft)}px` };
  let canvasCls = 'jb-kb-canvas';
  if (props.hasInspector) canvasCls += ' has-inspector';
  let starNodesChange: xyflow.OnNodesChange<KbFlowNode> | undefined;
  if (layoutMode === 'star') starNodesChange = onNodesChange;

  return (
    <div className={canvasCls} style={stageStyle}>
      <div className="jb-kb-hud" onPointerDown={(ev) => ev.stopPropagation()}>
        <div className="jb-kb-hud__primary">
          <div className="jb-kb-layout-switch" role="group" aria-label="切换知识画布结构图形">
            {LAYOUT_MODE_OPTIONS.map((opt) => (
              <button key={opt.value} type="button" className="jb-kb-layout-switch__btn"
                data-active={layoutMode === opt.value} aria-pressed={layoutMode === opt.value}
                onClick={() => handleChangeLayoutMode({ mode: opt.value })}>
                {opt.icon}<span>{opt.label}</span>
              </button>
            ))}
          </div>
          <masteryWidgets.KnowledgeMasteryFilterPills value={activeMasteryFilter} counts={masteryCounts}
            compact onChange={handleChangeMastery} />
          <span className="jb-kb-hud__stats">可见 {String(visibleDots.length)} / 共 {String(starLayout.dots.length)}</span>
        </div>
        <div className="jb-kb-hud__controls">
          <antd.Select<string[]> mode="multiple" size="small" allowClear virtual
            showSearch={{ optionFilterProp: 'label' }} maxTagCount="responsive" popupMatchSelectWidth={false}
            className="jb-kb-hud__tag-select" placeholder={`筛选标签 (全部 ${String(tagOptions.length)})`}
            aria-label="按标签筛选思考网节点" value={[...selectedTags]} options={tagOptions}
            onChange={setSelectedTags} />
          <antd.Input size="small" allowClear className="jb-kb-hud__search" prefix={<antdIcons.SearchOutlined />}
            placeholder="搜知识/标签/工具…" value={keyword} onChange={(ev) => setKeyword(ev.target.value)} />
          <label className="jb-kb-hud__switch">
            <antd.Switch size="small" checked={showTools} onChange={setShowTools} /><span>工具节点</span>
          </label>
          <antd.Button
            size="small" icon={<antdIcons.ReloadOutlined />} loading={props.loading} onClick={props.onRefresh}
          />
          <antd.Button size="small" type="primary" icon={<antdIcons.PlusOutlined />}
            onClick={() => { if (props.onRequestCreate) props.onRequestCreate(); else setCreateOpen(true); }}>
            新建知识
          </antd.Button>
        </div>
      </div>

      {visibleDots.length === 0 && !props.loading && (
        <div className="jb-kb-canvas__empty"><antd.Empty description="当前筛选条件下暂无知识节点" /></div>
      )}
      {visibleDots.length > 0 && (
        <jimuFlow.JimuFlowCanvas<KbFlowNode> nodes={rfNodes} edges={rfEdges} nodeTypes={KB_FLOW_NODE_TYPES}
          nodesDraggable={layoutMode === 'star'} zoomOnScroll autoFitKey={autoFitKey}
          onNodesChange={starNodesChange} onNodeDragStop={handleNodeDragStop}
          onPaneClick={() => props.onSelectDot({ nodeId: '' })} onZoomChange={setZoom} onReady={handleReady} />
      )}

      <div className="jb-kb-zoom-bar" onPointerDown={(ev) => ev.stopPropagation()}>
        <antd.Button size="small" onClick={() => flowHandleRef.current?.zoomTo(PRESET_CLEAR_SCALE)}>60% 清晰</antd.Button>
        <antd.Button size="small" icon={<antdIcons.AimOutlined />}
          onClick={() => flowHandleRef.current?.fitView()}>居中适配</antd.Button>
        <antd.Button size="small" icon={<antdIcons.MinusOutlined />}
          onClick={() => flowHandleRef.current?.zoomTo(zoom * 0.84)} />
        <span className="jb-kb-zoom-bar__val">{String(Math.round(zoom * 100))}%</span>
        <antd.Button size="small" icon={<antdIcons.PlusOutlined />}
          onClick={() => flowHandleRef.current?.zoomTo(zoom * 1.18)} />
        {layoutMode === 'star' && (
          <antd.Tooltip title="重置本机器人手动拖拽坐标">
            <antd.Button size="small" icon={<antdIcons.CompressOutlined />} onClick={handleResetStarPositions} />
          </antd.Tooltip>
        )}
      </div>

      {createOpen && (
        <KnowledgeDotCreateModal open={createOpen} botId={props.botId} activeSessionId={props.activeSessionId}
          onClose={() => setCreateOpen(false)}
          onCreated={({ nodeId }) => { setCreateOpen(false); props.onNodeCreated({ nodeId }); }} />
      )}
    </div>
  );
}
