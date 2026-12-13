/**
 * 积木 AI 多形态知识图谱与 Obsidian 点状双链思考网画布组件（基于 `@xyflow/react`）。
 * 1. 核心职责：承载「左→右思维树 (`tree-lr`) / 金字塔 (`pyramid`) / 星网双链 (`star`)」三种结构图形一键切换与自动视口适配。
 * 2. 顶部 HUD 与弹窗：集成三态图形切换、掌握度筛选胶囊、多选 #标签、关键词检索、工具开关与「新建知识」弹窗。
 * 3. 星网拖拽持久化：星网模式支持节点自由拖拽并按 `botId` 持久化坐标，保留当前会话 3 级高亮与节点详情选中回调。
 * 4. 协作模块：底层复用 `JimuFlowCanvas.tsx`、`KnowledgeHierarchyLayout.ts`、`KnowledgeMasteryWidgets.tsx` 与 `MapStore` 坐标工具。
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

//==========================================================
// 常量配置、组件属性与 React Flow 节点类型契约
//==========================================================

/** 星网手工拖拽坐标持久化存储键名（按 botId 分组）。 */
const KB_DOT_POS_KEY = 'jimubots.kb.dotPositions.v1';

/** 缩放控制栏「60% 清晰」一键预设倍率。 */
const PRESET_CLEAR_SCALE = 0.6;

/** 结构图形切换器按钮配置列表。 */
const LAYOUT_MODE_OPTIONS: ReadonlyArray<{
  readonly value: kbLayout.KnowledgeCanvasLayoutMode; /** 模式编码 */
  readonly label: string;                             /** 中文名称 */
  readonly icon: react.JSX.Element;                   /** 展示图标 */
}> = [
  { value: 'tree-lr', label: '左→右思维树', icon: <antdIcons.PartitionOutlined /> },
  { value: 'pyramid', label: '金字塔', icon: <antdIcons.ApartmentOutlined /> },
  { value: 'star', label: '星网双链', icon: <antdIcons.DeploymentUnitOutlined /> },
];

/** 知识图谱节点类别下拉选项列表。 */
const NODE_TYPE_OPTIONS: ReadonlyArray<{
  readonly value: mapTypes.ThinkingNodeType; /** 类别编码 */
  readonly label: string;                    /** 中文标签 */
}> = [
  { value: 'knowledge', label: '知识沉淀' },
  { value: 'constraint', label: '强行约束' },
  { value: 'tool', label: '工具档案' },
  { value: 'topic', label: '核心主题' },
  { value: 'execution', label: '执行经验' },
];

/** 知识图谱画布组件属性契约。 */
export interface KnowledgeDotCanvasProps {
  readonly botId: string;                                          /** 当前机器人 ID 或 'all' */
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];    /** 正式思考与知识节点 */
  readonly tools: readonly types.ToolCatalogEntry[];               /** 后端注册工具目录 */
  readonly checks: readonly mapTypes.ThinkingCheckItem[];          /** 用法启发与约束检查台账 */
  readonly activeSessionId: string;                                /** 当前激活会话 ID */
  readonly selectedDotId: string;                                  /** 当前选中高亮的节点 ID */
  readonly loading: boolean;                                       /** 是否加载中 */
  readonly hasInspector: boolean;                                  /** 右侧检查或编辑抽屉是否展开 */
  readonly safeLeftInsetPx?: number;                               /** 左侧悬浮树展开时的安全留白（像素） */
  readonly defaultLayoutMode?: kbLayout.KnowledgeCanvasLayoutMode; /** 默认结构图形模式（默认 star） */
  readonly layoutMode?: kbLayout.KnowledgeCanvasLayoutMode;        /** 可选受控结构图形模式 */
  readonly onChangeLayoutMode?: (input: {
    readonly mode: kbLayout.KnowledgeCanvasLayoutMode; /** 目标图形模式 */
  }) => void;                                                      /** 可选受控图形切换回调 */
  readonly defaultShowTools?: boolean;                             /** 默认是否显示工具节点（默认 true） */
  readonly masteryFilter?: kbLayout.KnowledgeMasteryFilter;        /** 可选受控掌握度筛选态 */
  readonly onChangeMasteryFilter?: (input: {
    readonly filter: kbLayout.KnowledgeMasteryFilter; /** 目标掌握度筛选 */
  }) => void;                                                      /** 可选受控掌握度筛选切换回调 */
  readonly onSelectDot: (input: {
    readonly nodeId: string; /** 选中节点 ID */
  }) => void;                                                      /** 选中节点或卡片回调 */
  readonly onRefresh: () => void;                                  /** 手动刷新回调 */
  readonly onNodeCreated: (input: {
    readonly nodeId: string; /** 新建节点 ID */
  }) => void;                                                      /** 新建知识节点成功回调 */
  readonly onRequestCreate?: () => void;                           /** 可选自定义新建知识触发回调 */
}

/** React Flow 星网圆点自定义节点数据载荷。 */
type StarDotFlowData = {
  readonly dot: kbLayout.KnowledgeDotNode; /** 圆点节点数据 */
  readonly selected: boolean;              /** 是否选中高亮 */
  readonly onSelect: (id: string) => void; /** 点击选中回调 */
};

/** React Flow 层级卡片（思维树 / 金字塔）自定义节点数据载荷。 */
type HierarchyCardFlowData = {
  readonly card: kbLayout.KnowledgeHierarchyCard; /** 层级卡片数据 */
  readonly mode: 'tree-lr' | 'pyramid';           /** 当前层级模式 */
  readonly selected: boolean;                     /** 是否选中高亮 */
  readonly onSelect: (id: string) => void;        /** 点击选中回调 */
};

type KbFlowNode =
  | xyflow.Node<StarDotFlowData, 'starDot'>
  | xyflow.Node<HierarchyCardFlowData, 'hierarchyCard'>;

//==========================================================
// 自定义 React Flow 节点视图与新建知识弹窗
//==========================================================

/**
 * 渲染星网双链模式下的单个知识/工具圆点节点。
 * @param props React Flow 节点属性。
 * @returns 星网圆点按钮 JSX 元素。
 */
function StarDotNodeView(props: xyflow.NodeProps<xyflow.Node<StarDotFlowData, 'starDot'>>): react.JSX.Element {
  const { dot, selected, onSelect } = props.data;
  let cls = `jb-kb-rf-dot jb-kb-rf-dot--${dot.nodeType} is-${dot.tier}`;
  if (selected) cls += ' is-selected';
  return (
    <button
      type="button" className={cls} title={dot.title}
      onClick={(ev) => {
        ev.stopPropagation();
        onSelect(dot.id);
      }}
    >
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

/**
 * 渲染思维树或金字塔模式下的单个知识层级卡片节点。
 * @param props React Flow 节点属性。
 * @returns 层级卡片按钮 JSX 元素。
 */
function HierarchyCardNodeView(
  props: xyflow.NodeProps<xyflow.Node<HierarchyCardFlowData, 'hierarchyCard'>>,
): react.JSX.Element {
  // 1. 解析卡片样式类名与 React Flow 进出连线手柄方向
  const { card, mode, selected, onSelect } = props.data;
  let cardCls = `jb-kb-hcard jb-kb-hcard-rf jb-kb-hcard--${card.nodeType}`;
  if (selected) cardCls += ' is-selected';
  const targetPos = mode === 'tree-lr' ? xyflow.Position.Left : xyflow.Position.Top;
  const sourcePos = mode === 'tree-lr' ? xyflow.Position.Right : xyflow.Position.Bottom;


  // 2. 渲染层级卡片头部徽章、标题摘要、底部子项计数及双侧连线锚点
  return (
    <button
      type="button" className={cardCls} data-mastery={card.mastery} data-selected={selected} aria-label={card.title}
      style={{ width: card.width, height: card.height }}
      onClick={(ev) => {
        ev.stopPropagation();
        onSelect(card.id);
      }}
    >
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
      {card.excerpt.length > 0 && <div className="jb-kb-hcard__excerpt">{card.excerpt}</div>}
      {card.excerpt.length === 0 && (
        <div className="jb-kb-hcard__excerpt is-empty">暂无正文内容，点击查看或编辑…</div>
      )}
      <div className="jb-kb-hcard__foot">
        {card.childCount > 0 && (
          <span className="jb-kb-hcard__children">
            <antdIcons.FolderOutlined />
            <span>子项 {String(card.childCount)}</span>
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

/** 模块级稳定 React Flow 节点类型表。 */
const KB_FLOW_NODE_TYPES: xyflow.NodeTypes = { starDot: StarDotNodeView, hierarchyCard: HierarchyCardNodeView };

/**
 * 渲染思考网画布「新建知识库节点」表单弹窗。
 * @param props 弹窗开关、机器人上下文与完成回调。
 * @returns 新建知识弹窗 JSX 元素。
 */
function KnowledgeDotCreateModal(props: {
  readonly open: boolean;                             /** 弹窗开关态 */
  readonly botId: string;                             /** 目标归属机器人 ID */
  readonly activeSessionId: string;                   /** 当前激活会话 ID */
  readonly onClose: () => void;                       /** 关闭弹窗回调 */
  readonly onCreated: (input: {
    readonly nodeId: string; /** 新建节点 ID */
  }) => void;                                         /** 创建成功回调 */
}): react.JSX.Element {
  // 1. 初始化表单草稿状态并在每次打开弹窗时重置为空值
  const { message: antdMsg } = antd.App.useApp();
  const [title, setTitle] = react.useState<string>('');
  const [nodeType, setNodeType] = react.useState<mapTypes.ThinkingNodeType>('knowledge');
  const [tagsText, setTagsText] = react.useState<string>('');
  const [summary, setSummary] = react.useState<string>('');
  const [submitting, setSubmitting] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (!props.open) return;
    setTitle('');
    setNodeType('knowledge');
    setTagsText('');
    setSummary('');
    setSubmitting(false);
  }, [props.open]);


  // 2. 提交新建知识节点请求并回调通知画布刷新选中项
  /** 提交新建知识节点请求并通知画布刷新。 */
  const handleCreateSubmit = async (): Promise<void> => {
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0 || props.botId.length === 0 || submitting) return;
    const tags = commonUtils.normalizeTagList({ raw: tagsText.split(/[,，\s]+/u) });
    setSubmitting(true);
    try {
      const res = await apiClient.upsertThinkingNode({
        botId: props.botId, nodeType, title: cleanTitle, summary: summary.trim(),
        mandatory: nodeType === 'constraint', tags, actor: 'human/manual', sessionId: props.activeSessionId,
      });
      void antdMsg.success('已新建知识节点');
      props.onClose();
      props.onCreated({ nodeId: res.node.id });
    } catch (err: unknown) {
      setSubmitting(false);
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '新建知识节点失败' }));
    }
  };


  // 3. 渲染新建知识节点 AntD 弹窗表单
  return (
    <antd.Modal
      title="新建知识库节点" open={props.open} confirmLoading={submitting} okText="创建" cancelText="取消"
      onCancel={() => {
        if (!submitting) props.onClose();
      }}
      onOk={() => void handleCreateSubmit()} okButtonProps={{ disabled: title.trim().length === 0 }}
    >
      <div className="jb-modal-form">
        <div className="jb-modal-field">
          <label className="jb-modal-label">标题（推荐 ≤16 字，60% 缩放清晰可读 · {String(title.length)}/20）</label>
          <antd.Input
            maxLength={20} value={title} placeholder="简明知识标题（≤20 字）…"
            onChange={(ev) => setTitle(ev.target.value)}
          />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">节点类别</label>
          <antd.Select value={nodeType} options={[...NODE_TYPE_OPTIONS]} onChange={(val) => setNodeType(val)} />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">#标签（逗号或空格分隔）</label>
          <antd.Input
            value={tagsText} placeholder="例如：架构规范, 工具手册" onChange={(ev) => setTagsText(ev.target.value)}
          />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">正文详情与使用要点</label>
          <antd.Input.TextArea
            value={summary} autoSize={{ minRows: 3, maxRows: 6 }}
            placeholder="填写知识点正文、约束规则或工具使用技巧…" onChange={(ev) => setSummary(ev.target.value)}
          />
        </div>
      </div>
    </antd.Modal>
  );
}

//==========================================================
// 多形态知识图谱主画布组件（KnowledgeDotCanvas）
//==========================================================

/**
 * 渲染统一基于 @xyflow/react 的多形态知识画布（左→右思维树 / 金字塔 / 星网双链）与顶部控制 HUD。
 * @param props 画布输入数据、默认形态配置与交互回调。
 * @returns 多形态知识画布 JSX 元素。
 */
export function KnowledgeDotCanvas(props: KnowledgeDotCanvasProps): react.JSX.Element {
  // 1. 管理布局形态、筛选条件、缩放百分比、新建弹窗与星网持久化拖拽坐标
  const { message: antdMsg } = antd.App.useApp();
  const [localLayoutMode, setLocalLayoutMode] = react.useState<kbLayout.KnowledgeCanvasLayoutMode>(
    () => props.layoutMode ?? props.defaultLayoutMode ?? 'star',
  );
  const layoutMode = props.layoutMode ?? localLayoutMode;
  const [localMasteryFilter, setLocalMasteryFilter] = react.useState<kbLayout.KnowledgeMasteryFilter>('all');
  const activeMasteryFilter = props.masteryFilter ?? localMasteryFilter;
  const [selectedTags, setSelectedTags] = react.useState<readonly string[]>([]);
  const [keyword, setKeyword] = react.useState<string>('');
  const [showTools, setShowTools] = react.useState<boolean>(() => props.defaultShowTools !== false);
  const [zoom, setZoom] = react.useState<number>(0.85);
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  const [positionsByBot, setPositionsByBot] = react.useState<mapTypes.ScopedManualPositionsMap>(
    () => posHelper.loadScopedPositionsFromStorage({ storageKey: KB_DOT_POS_KEY }),
  );
  const flowHandleRef = react.useRef<jimuFlow.JimuFlowHandle | null>(null);

  /** 缓存 React Flow 控制句柄。 */
  const handleReady = react.useCallback((h: jimuFlow.JimuFlowHandle): void => {
    flowHandleRef.current = h;
  }, []);

  /** 切换图形布局模式（支持受控或非受控模式）。 */
  const handleChangeLayoutMode = (input: { readonly mode: kbLayout.KnowledgeCanvasLayoutMode }): void => {
    if (props.onChangeLayoutMode !== undefined) props.onChangeLayoutMode(input);
    else setLocalLayoutMode(input.mode);
  };

  /** 切换掌握度筛选（支持受控或非受控模式）。 */
  const handleChangeMastery = (input: { readonly filter: kbLayout.KnowledgeMasteryFilter }): void => {
    if (props.onChangeMasteryFilter !== undefined) props.onChangeMasteryFilter(input);
    else setLocalMasteryFilter(input.filter);
  };

  react.useEffect(() => {
    setSelectedTags([]);
    setKeyword('');
  }, [props.botId]);


  // 2. 派生星网布局、多维过滤集合及思维树/金字塔层级坐标结果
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
      if (cleanKw.length === 0) return true;
      return `${dot.title} ${dot.summary} ${dot.tags.join(' ')} ${dot.toolName}`.toLowerCase().includes(cleanKw);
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


  // 3. 装配 React Flow 节点与边数组，并绑定星网拖拽坐标持久化与复位回调
  const handleSelectNode = react.useCallback((nodeId: string) => props.onSelectDot({ nodeId }), [props.onSelectDot]);

  const computedNodes = react.useMemo<KbFlowNode[]>(() => {
    if (layoutMode !== 'star' && hierarchyResult !== undefined) {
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
    if (layoutMode !== 'star' && hierarchyResult !== undefined) {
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
    return starLayout.edges
      .filter((e) => visibleDotIds.has(e.source) && visibleDotIds.has(e.target))
      .map((edge) => {
        const active = hasSel && (edge.source === sel || edge.target === sel);
        const isLink = edge.kind === 'link';
        let stroke = isLink ? 'var(--jb-accent-border)' : 'var(--jb-border-strong)';
        let strokeWidth = isLink ? 1.4 : 1;
        if (active) {
          stroke = 'var(--jb-cyan)';
          strokeWidth = 2;
        }
        return {
          id: edge.id, source: edge.source, target: edge.target, type: 'straight', animated: active,
          style: {
            stroke, strokeWidth, strokeDasharray: isLink ? undefined : '4 4',
            opacity: hasSel && !active ? 0.2 : 0.78,
          },
        };
      });
  }, [layoutMode, hierarchyResult, starLayout.edges, visibleDotIds, props.selectedDotId]);

  /** 星网模式下持久化节点拖拽落点坐标。 */
  const handleNodeDragStop: xyflow.OnNodeDrag<KbFlowNode> = react.useCallback((_ev, node) => {
    if (layoutMode !== 'star') return;
    const position: mapTypes.MapPosition = { x: Math.round(node.position.x + 40), y: Math.round(node.position.y + 20) };
    setPositionsByBot((prev) => posHelper.updateScopedPositionMap({
      storageKey: KB_DOT_POS_KEY, prevAll: prev, scopeId: props.botId, sessionId: node.id, position,
    }));
  }, [layoutMode, props.botId]);

  /** 重置当前机器人的手工星网拖拽坐标并自适应居中。 */
  const handleResetStarPositions = react.useCallback(() => {
    setPositionsByBot((prev) => posHelper.clearScopedPositionMap({
      storageKey: KB_DOT_POS_KEY, prevAll: prev, scopeId: props.botId,
    }));
    flowHandleRef.current?.fitView();
    void antdMsg.success('已恢复自动星网排布');
  }, [props.botId, antdMsg]);


  // 4. 渲染顶部控制 HUD、主无限画布、右下角缩放控制条与新建弹窗
  const tagOptions = react.useMemo(
    () => starLayout.tagStats.map((item) => ({ value: item.tag, label: `#${item.tag} (${String(item.count)})` })),
    [starLayout.tagStats],
  );
  const stageCls = props.hasInspector ? 'jb-kb-canvas has-inspector' : 'jb-kb-canvas';
  const safeLeft = props.safeLeftInsetPx ?? 0;
  const autoFitKey = `${props.botId}:${layoutMode}:${activeMasteryFilter}:${String(visibleDots.length)}`;

  return (
    <div
      className={stageCls}
      style={safeLeft > 0 ? { ['--jb-kb-safe-left' as string]: `${String(safeLeft)}px` } : undefined}
    >
      <div className="jb-kb-hud" onPointerDown={(ev) => ev.stopPropagation()}>
        <div className="jb-kb-hud__primary">
          <div className="jb-kb-layout-switch" role="group" aria-label="切换知识画布结构图形">
            {LAYOUT_MODE_OPTIONS.map((opt) => {
              const active = layoutMode === opt.value;
              return (
                <button
                  key={opt.value} type="button" className="jb-kb-layout-switch__btn" data-active={active}
                  aria-pressed={active} onClick={() => handleChangeLayoutMode({ mode: opt.value })}
                >
                  {opt.icon}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
          <masteryWidgets.KnowledgeMasteryFilterPills
            value={activeMasteryFilter} counts={masteryCounts} compact onChange={handleChangeMastery}
          />
          <span className="jb-kb-hud__stats">
            可见 {String(visibleDots.length)} / 共 {String(starLayout.dots.length)}
          </span>
        </div>

        <div className="jb-kb-hud__controls">
          <antd.Select<string[]>
            mode="multiple" size="small" allowClear showSearch={{ optionFilterProp: 'label' }} virtual
            maxTagCount="responsive" popupMatchSelectWidth={false} className="jb-kb-hud__tag-select"
            placeholder={`筛选标签 (全部 ${String(tagOptions.length)})`} aria-label="按标签筛选思考网节点"
            value={[...selectedTags]} options={tagOptions} onChange={(vals) => setSelectedTags(vals)}
          />
          <antd.Input
            size="small" allowClear className="jb-kb-hud__search" prefix={<antdIcons.SearchOutlined />}
            placeholder="搜知识/标签/工具…" value={keyword} onChange={(ev) => setKeyword(ev.target.value)}
          />
          <label className="jb-kb-hud__switch">
            <antd.Switch size="small" checked={showTools} onChange={(checked) => setShowTools(checked)} />
            <span>工具节点</span>
          </label>
          <antd.Button
            size="small" icon={<antdIcons.ReloadOutlined />} loading={props.loading} onClick={props.onRefresh}
          />
          <antd.Button
            size="small" type="primary" icon={<antdIcons.PlusOutlined />}
            onClick={() => {
              if (props.onRequestCreate !== undefined) props.onRequestCreate();
              else setCreateOpen(true);
            }}
          >
            新建知识
          </antd.Button>
        </div>
      </div>

      {visibleDots.length === 0 && !props.loading && (
        <div className="jb-kb-canvas__empty"><antd.Empty description="当前筛选条件下暂无知识节点" /></div>
      )}

      {visibleDots.length > 0 && (
        <jimuFlow.JimuFlowCanvas<KbFlowNode>
          nodes={rfNodes} edges={rfEdges} nodeTypes={KB_FLOW_NODE_TYPES}
          nodesDraggable={layoutMode === 'star'} zoomOnScroll autoFitKey={autoFitKey}
          onNodesChange={layoutMode === 'star' ? onNodesChange : undefined}
          onNodeDragStop={handleNodeDragStop} onPaneClick={() => props.onSelectDot({ nodeId: '' })}
          onZoomChange={setZoom} onReady={handleReady}
        />
      )}

      <div className="jb-kb-zoom-bar" onPointerDown={(ev) => ev.stopPropagation()}>
        <antd.Button size="small" onClick={() => flowHandleRef.current?.zoomTo(PRESET_CLEAR_SCALE)}>
          60% 清晰
        </antd.Button>
        <antd.Button size="small" icon={<antdIcons.AimOutlined />} onClick={() => flowHandleRef.current?.fitView()}>
          居中适配
        </antd.Button>
        <antd.Button
          size="small" icon={<antdIcons.MinusOutlined />}
          onClick={() => flowHandleRef.current?.zoomTo(zoom * 0.84)}
        />
        <span className="jb-kb-zoom-bar__val">{String(Math.round(zoom * 100))}%</span>
        <antd.Button
          size="small" icon={<antdIcons.PlusOutlined />}
          onClick={() => flowHandleRef.current?.zoomTo(zoom * 1.18)}
        />
        {layoutMode === 'star' && (
          <antd.Tooltip title="重置本机器人手动拖拽坐标">
            <antd.Button size="small" icon={<antdIcons.CompressOutlined />} onClick={handleResetStarPositions} />
          </antd.Tooltip>
        )}
      </div>

      {createOpen && (
        <KnowledgeDotCreateModal
          open={createOpen} botId={props.botId} activeSessionId={props.activeSessionId}
          onClose={() => setCreateOpen(false)}
          onCreated={({ nodeId }) => {
            setCreateOpen(false);
            props.onNodeCreated({ nodeId });
          }}
        />
      )}
    </div>
  );
}
