/**
 * 玄圭 AI 独立「模型树」插件核心因果思维树画布与结构大纲组件（ModelTreeCanvas）：
 * 1. 复刻模型树笔记（moxingshu.cn）纯净左→右水平因果展开体验：圆角正交折线 + 连线内嵌 [+因/-阻/公理/?] 因果胶囊；
 * 2. 支持选中节点一思维溯源高亮、悬停/选中内联 + 号生长子因、折叠圆圈子孙计数角标 ①②③、双击原地改名；
 * 3. 支持拖拽平移、滚轮缩放、左下角居中适配与全键盘流（Tab 子因 / Enter 同级因 / Space 折叠 / Delete 删除）；
 * 4. 集成「思维树画布 / 结构大纲」双态视图与「修剪巡检」缺口预警。
 * 挂载方：web/plugins/model-tree/ModelTreeView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as api from '../../core/ApiClient.ts';

//==========================================================
//  1. 常量、排版几何类型与因果语义映射
//==========================================================

/** 画布节点横向间距与纵向行距（像素）。 */
const COL_GAP = 108;
const ROW_GAP = 16;
const NODE_HEIGHT = 38;
const MIN_NODE_WIDTH = 72;
const MAX_NODE_WIDTH = 220;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.8;

/** 因果角色在连线胶囊上的短文本与语义色键。 */
const ROLE_META: Readonly<Record<api.ModelTreeCausalRole, { readonly tag: string; readonly cls: string }>> = {
  root: { tag: '果', cls: 'root' },
  cause_pos: { tag: '+因', cls: 'pos' },
  cause_neg: { tag: '-阻', cls: 'neg' },
  axiom: { tag: '公理', cls: 'axiom' },
  gap: { tag: '?', cls: 'gap' },
};

/** 单个已排版画布节点的坐标与衍生状态。 */
interface PositionedNode {
  /** 原始节点记录 */
  readonly node: api.ModelTreeNodeItem;
  /** 左上角 X 坐标 */
  readonly x: number;
  /** 左上角 Y 坐标 */
  readonly y: number;
  /** 节点渲染宽度 */
  readonly width: number;
  /** 节点渲染高度 */
  readonly height: number;
  /** 折叠时隐藏的子孙总数（0 表示无隐藏子孙） */
  readonly hiddenDescendantCount: number;
  /** 是否存在直接子节点 */
  readonly hasChildren: boolean;
  /** 层级深度（根节点为 0） */
  readonly depth: number;
}

/** 单条圆角正交因果连线几何描述。 */
interface CausalEdge {
  /** 连线唯一键 */
  readonly id: string;
  /** 父节点 ID */
  readonly fromId: string;
  /** 子节点 ID */
  readonly toId: string;
  /** SVG 折线路径指令 */
  readonly pathD: string;
  /** 连线中段因果胶囊中心 X */
  readonly badgeX: number;
  /** 连线中段因果胶囊中心 Y */
  readonly badgeY: number;
  /** 子节点因果角色 */
  readonly role: api.ModelTreeCausalRole;
  /** 是否位于当前一思维溯源主干上 */
  readonly onTracePath: boolean;
}

/** ModelTreeCanvas 组件属性契约。 */
export interface ModelTreeCanvasProps {
  /** 当前模型树下的全部模型节点 */
  readonly nodes: readonly api.ModelTreeNodeItem[];
  /** 当前顶层树 ID */
  readonly activeTreeId: string;
  /** 当前选中节点 ID */
  readonly selectedNodeId: string;
  /** 画布形态（canvas 思维树画布 / outline 结构大纲） */
  readonly viewMode: 'canvas' | 'outline';
  /** 是否开启「修剪巡检」高亮模式（标出 ? 缺口、未验证假设与证伪节点） */
  readonly pruneAuditOn: boolean;
  /** 选中节点回调 */
  readonly onSelectNode: (id: string) => void;
  /** 为指定父节点新增子节点（Tab 或 + 按钮） */
  readonly onAddChild: (parentId: string) => void;
  /** 为指定节点新增同级节点（Enter） */
  readonly onAddSibling: (nodeId: string) => void;
  /** 切换指定节点折叠状态（Space 或点击角标） */
  readonly onToggleCollapse: (nodeId: string, nextCollapsed: boolean) => void;
  /** 双击原地重命名提交回调 */
  readonly onRenameNode: (nodeId: string, nextTitle: string) => void;
  /** 删除指定节点回调 */
  readonly onDeleteNode: (nodeId: string) => void;
  /** 一键展开当前树全部节点回调 */
  readonly onExpandAll: () => void;
}

//==========================================================
//  2. 纯数学确定性左→右水平因果树自动排版引擎
//==========================================================

/** 粗略估算节点中文/英文混合标题所需胶囊宽度（像素）。 */
function estimateNodeWidth(title: string): number {
  let units = 0;
  for (const ch of title) {
    units += ch.charCodeAt(0) > 127 ? 14 : 8.5;
  }
  return Math.max(MIN_NODE_WIDTH, Math.min(MAX_NODE_WIDTH, Math.round(units + 36)));
}

/** 计算给定节点集合中某节点到顶层树根的全部祖先 ID 集合（一思维溯源主干）。 */
function collectAncestorIds(
  nodes: readonly api.ModelTreeNodeItem[],
  selectedId: string,
): ReadonlySet<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const pathSet = new Set<string>();
  let cur = byId.get(selectedId);
  let guard = 0;
  while (cur !== undefined && guard < 64) {
    pathSet.add(cur.id);
    cur = byId.get(cur.parentId);
    guard += 1;
  }
  return pathSet;
}

/** 递归统计某节点下的全部子孙节点数量（供折叠角标 ①②③ 显示）。 */
function countDescendants(
  id: string,
  childrenMap: ReadonlyMap<string, readonly api.ModelTreeNodeItem[]>,
): number {
  const kids = childrenMap.get(id) ?? [];
  let total = kids.length;
  for (const kid of kids) total += countDescendants(kid.id, childrenMap);
  return total;
}

/** 构造平滑圆角正交折线 SVG 路径（从父节点右中点分叉至子节点左中点）。 */
function buildElbowPath(x1: number, y1: number, x2: number, y2: number): string {
  const elbowX = x1 + 22;
  const dy = y2 - y1;
  if (Math.abs(dy) < 2) return `M ${String(x1)} ${String(y1)} H ${String(x2)}`;
  const r = Math.min(10, Math.abs(dy) / 2);
  const sign = dy > 0 ? 1 : -1;
  return [
    `M ${String(x1)} ${String(y1)}`,
    `H ${String(elbowX - r)}`,
    `Q ${String(elbowX)} ${String(y1)} ${String(elbowX)} ${String(y1 + sign * r)}`,
    `V ${String(y2 - sign * r)}`,
    `Q ${String(elbowX)} ${String(y2)} ${String(elbowX + r)} ${String(y2)}`,
    `H ${String(x2)}`,
  ].join(' ');
}

/** 执行左→右水平因果树全量排版，返回节点位置、圆角连线与画布包围盒。 */
function computeCausalLayout(
  nodes: readonly api.ModelTreeNodeItem[],
  activeTreeId: string,
  traceSet: ReadonlySet<string>,
): {
  readonly positioned: readonly PositionedNode[];
  readonly edges: readonly CausalEdge[];
  readonly bounds: { readonly width: number; readonly height: number };
} {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const childrenMap = new Map<string, api.ModelTreeNodeItem[]>();
  const roots: api.ModelTreeNodeItem[] = [];
  for (const n of nodes) {
    if (n.parentId === activeTreeId || !byId.has(n.parentId)) {
      roots.push(n);
    } else {
      const list = childrenMap.get(n.parentId) ?? [];
      list.push(n);
      childrenMap.set(n.parentId, list);
    }
  }

  const subtreeHeight = new Map<string, number>();
  const measureHeight = (node: api.ModelTreeNodeItem): number => {
    const kids = childrenMap.get(node.id) ?? [];
    if (kids.length === 0 || node.collapsed) {
      subtreeHeight.set(node.id, NODE_HEIGHT);
      return NODE_HEIGHT;
    }
    let sum = 0;
    for (let i = 0; i < kids.length; i += 1) {
      const k = kids[i]!;
      sum += measureHeight(k);
      if (i > 0) sum += ROW_GAP;
    }
    const h = Math.max(NODE_HEIGHT, sum);
    subtreeHeight.set(node.id, h);
    return h;
  };
  for (const root of roots) measureHeight(root);

  const positioned: PositionedNode[] = [];
  const edges: CausalEdge[] = [];
  let maxX = 480;
  let maxY = 260;

  const place = (node: api.ModelTreeNodeItem, x: number, topY: number, depth: number): number => {
    const h = subtreeHeight.get(node.id) ?? NODE_HEIGHT;
    const width = estimateNodeWidth(node.title);
    const centerY = topY + h / 2;
    const nodeY = Math.round(centerY - NODE_HEIGHT / 2);
    const kids = childrenMap.get(node.id) ?? [];
    const hiddenDescendantCount = node.collapsed ? countDescendants(node.id, childrenMap) : 0;
    positioned.push({
      node, x, y: nodeY, width, height: NODE_HEIGHT,
      hiddenDescendantCount, hasChildren: kids.length > 0, depth,
    });
    maxX = Math.max(maxX, x + width + 140);
    maxY = Math.max(maxY, nodeY + NODE_HEIGHT + 80);

    if (!node.collapsed && kids.length > 0) {
      let cursorY = topY;
      const childX = x + width + COL_GAP;
      for (const kid of kids) {
        const kidH = subtreeHeight.get(kid.id) ?? NODE_HEIGHT;
        const kidCenterY = place(kid, childX, cursorY, depth + 1);
        const fromX = x + width;
        const fromY = Math.round(centerY);
        const toX = childX;
        const toY = Math.round(kidCenterY);
        const onTracePath = traceSet.has(node.id) && traceSet.has(kid.id);
        edges.push({
          id: `${node.id}->${kid.id}`, fromId: node.id, toId: kid.id,
          pathD: buildElbowPath(fromX, fromY, toX, toY),
          badgeX: Math.round(fromX + 22 + (toX - fromX - 22) * 0.48),
          badgeY: toY, role: kid.causalRole, onTracePath,
        });
        cursorY += kidH + ROW_GAP;
      }
    }
    return centerY;
  };

  let rootCursorY = 48;
  for (const root of roots) {
    const h = subtreeHeight.get(root.id) ?? NODE_HEIGHT;
    place(root, 56, rootCursorY, 0);
    rootCursorY += h + ROW_GAP * 2.4;
  }
  return { positioned, edges, bounds: { width: maxX, height: maxY } };
}

/** 将阿拉伯数字转换为醒目的圆圈数字（1~10 用 ①~⑩，超出用纯数字）。 */
function formatCircleCount(n: number): string {
  const circled = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  if (n >= 1 && n <= circled.length) return circled[n - 1]!;
  return String(n);
}

//==========================================================
//  3. 因果思维树画布与结构大纲主组件
//==========================================================

/** 渲染模型树中栏核心舞台：支持纯净左→右因果画布与结构大纲一键切换。 */
export function ModelTreeCanvas(props: ModelTreeCanvasProps): react.JSX.Element {
  const {
    nodes, activeTreeId, selectedNodeId, viewMode, pruneAuditOn,
    onSelectNode, onAddChild, onAddSibling, onToggleCollapse, onRenameNode, onDeleteNode, onExpandAll,
  } = props;

  // 1. 画布视口平移缩放态与双击原地编辑态
  const stageRef = react.useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = react.useState({ x: 32, y: 40, scale: 1 });
  const [dragging, setDragging] = react.useState(false);
  const dragRef = react.useRef({ startX: 0, startY: 0, origX: 0, origY: 0 });
  const [editingId, setEditingId] = react.useState('');
  const [editingText, setEditingText] = react.useState('');

  const traceSet = react.useMemo(() => collectAncestorIds(nodes, selectedNodeId), [nodes, selectedNodeId]);
  const layout = react.useMemo(
    () => computeCausalLayout(nodes, activeTreeId, traceSet),
    [nodes, activeTreeId, traceSet],
  );

  /** 将当前因果树居中适配到视口内。 */
  const fitView = react.useCallback((): void => {
    const el = stageRef.current;
    if (!el || layout.positioned.length === 0) {
      setViewport({ x: 32, y: 40, scale: 1 });
      return;
    }
    const rect = el.getBoundingClientRect();
    const scaleX = (rect.width - 64) / layout.bounds.width;
    const scaleY = (rect.height - 80) / layout.bounds.height;
    const fitScale = Math.min(1, Math.max(MIN_ZOOM, Math.min(scaleX, scaleY)));
    const nextY = Math.max(28, Math.round((rect.height - layout.bounds.height * fitScale) / 2));
    setViewport({ x: 24, y: nextY, scale: Math.round(fitScale * 100) / 100 });
  }, [layout.bounds.height, layout.bounds.width, layout.positioned.length]);

  // 切换模型树时自动居中适配一次
  react.useEffect(() => {
    fitView();
  }, [activeTreeId, fitView]);


  // 2. 画布键盘快捷流（Tab 子因 / Enter 同级因 / Space 折叠 / Delete 修剪）
  const handleStageKeyDown = (ev: react.KeyboardEvent<HTMLDivElement>): void => {
    if (editingId.length > 0 || !selectedNodeId) return;
    const tag = (ev.target as HTMLElement | null)?.tagName ?? '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (ev.key === 'Tab') {
      ev.preventDefault();
      onAddChild(selectedNodeId);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      onAddSibling(selectedNodeId);
    } else if (ev.key === ' ') {
      const target = nodes.find((n) => n.id === selectedNodeId);
      if (target) {
        ev.preventDefault();
        onToggleCollapse(target.id, !target.collapsed);
      }
    } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
      const target = nodes.find((n) => n.id === selectedNodeId);
      if (target && target.parentId !== activeTreeId) {
        ev.preventDefault();
        onDeleteNode(target.id);
      }
    }
  };

  /** 提交双击原地重命名。 */
  const commitInlineRename = (): void => {
    const id = editingId;
    const next = editingText.trim();
    setEditingId('');
    if (id && next.length > 0) onRenameNode(id, next);
  };


  // 3. 结构大纲模式渲染（与画布共享同一份节点数据与因果标签）
  if (viewMode === 'outline') {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const childrenMap = new Map<string, api.ModelTreeNodeItem[]>();
    const roots: api.ModelTreeNodeItem[] = [];
    for (const n of nodes) {
      if (n.parentId === activeTreeId || !byId.has(n.parentId)) roots.push(n);
      else {
        const list = childrenMap.get(n.parentId) ?? [];
        list.push(n);
        childrenMap.set(n.parentId, list);
      }
    }
    const renderOutlineBranch = (item: api.ModelTreeNodeItem, depth: number): react.JSX.Element => {
      const kids = childrenMap.get(item.id) ?? [];
      const meta = ROLE_META[item.causalRole];
      const active = item.id === selectedNodeId;
      const excerpt = item.content.replace(/[#>*`\n]+/gu, ' ').trim().slice(0, 90);
      return (
        <div key={item.id} className="jb-mt-outline__branch" style={{ paddingLeft: `${String(depth * 20)}px` }}>
          <button
            type="button" className="jb-mt-outline__row" data-active={active}
            onClick={() => onSelectNode(item.id)}
          >
            <span className={`jb-mt-role-chip jb-mt-role-chip--${meta.cls}`}>{meta.tag}</span>
            <span className="jb-mt-outline__title">{item.title}</span>
            {excerpt.length > 0 && <span className="jb-mt-outline__excerpt">{excerpt}</span>}
          </button>
          {kids.map((k) => renderOutlineBranch(k, depth + 1))}
        </div>
      );
    };
    return (
      <div className="jb-mt-outline" aria-label="模型树结构大纲">
        {roots.length === 0 && <div className="jb-mt-empty">当前模型树暂无节点</div>}
        {roots.map((r) => renderOutlineBranch(r, 0))}
      </div>
    );
  }


  // 4. 因果思维树画布模式渲染（支持拖拽平移、指针缩放与圆角正交连线）
  const handleMouseDown = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if ((ev.target as HTMLElement).closest('.jb-mt-node, .jb-mt-canvas-tools')) return;
    setDragging(true);
    dragRef.current = { startX: ev.clientX, startY: ev.clientY, origX: viewport.x, origY: viewport.y };
  };

  const handleMouseMove = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if (!dragging) return;
    const dx = ev.clientX - dragRef.current.startX;
    const dy = ev.clientY - dragRef.current.startY;
    setViewport((prev) => ({ ...prev, x: dragRef.current.origX + dx, y: dragRef.current.origY + dy }));
  };

  const handleWheel = (ev: react.WheelEvent<HTMLDivElement>): void => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.08 : 0.92;
    setViewport((prev) => {
      const nextScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(prev.scale * factor * 100) / 100));
      return { ...prev, scale: nextScale };
    });
  };

  return (
    <div
      ref={stageRef} className="jb-mt-canvas" data-dragging={dragging} tabIndex={0}
      aria-label="模型树因果思维画布" onKeyDown={handleStageKeyDown}
      onMouseDown={handleMouseDown} onMouseMove={handleMouseMove}
      onMouseUp={() => setDragging(false)} onMouseLeave={() => setDragging(false)} onWheel={handleWheel}
    >
      <div
        className="jb-mt-canvas__world"
        style={{
          width: `${String(layout.bounds.width)}px`,
          height: `${String(layout.bounds.height)}px`,
          transform: `translate(${String(viewport.x)}px, ${String(viewport.y)}px) scale(${String(viewport.scale)})`,
        }}
      >
        <svg className="jb-mt-canvas__svg" width={layout.bounds.width} height={layout.bounds.height}>
          {layout.edges.map((edge) => {
            const roleMeta = ROLE_META[edge.role];
            return (
              <g key={edge.id} className="jb-mt-edge-group" data-trace={edge.onTracePath}>
                <path className={`jb-mt-edge jb-mt-edge--${roleMeta.cls}`} d={edge.pathD} />
                <g transform={`translate(${String(edge.badgeX)}, ${String(edge.badgeY)})`}>
                  <rect
                    x={-16} y={-10} width={32} height={20} rx={5}
                    className={`jb-mt-edge-pill jb-mt-edge-pill--${roleMeta.cls}`}
                  />
                  <text textAnchor="middle" dominantBaseline="central" className="jb-mt-edge-text">
                    {roleMeta.tag}
                  </text>
                </g>
              </g>
            );
          })}
        </svg>

        {layout.positioned.map((item) => {
          const n = item.node;
          const isSelected = n.id === selectedNodeId;
          const onTrace = traceSet.has(n.id);
          const isPruneAlert = pruneAuditOn && (
            n.causalRole === 'gap'
            || n.truthState === 'refuted'
            || (n.truthState === 'hypothesis' && !item.hasChildren && item.depth > 0)
          );
          const isDimmed = selectedNodeId.length > 0 && !onTrace && !pruneAuditOn;
          const isEditing = editingId === n.id;

          return (
            <div
              key={n.id}
              className={`jb-mt-node jb-mt-node--${ROLE_META[n.causalRole].cls} jb-mt-truth--${n.truthState}`}
              data-root={item.depth === 0} data-selected={isSelected}
              data-trace={onTrace} data-dimmed={isDimmed} data-alert={isPruneAlert}
              style={{
                left: `${String(item.x)}px`, top: `${String(item.y)}px`,
                width: `${String(item.width)}px`, height: `${String(item.height)}px`,
              }}
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectNode(n.id);
              }}
              onDoubleClick={(ev) => {
                ev.stopPropagation();
                setEditingId(n.id);
                setEditingText(n.title);
              }}
            >
              {isEditing && (
                <input
                  className="jb-mt-node__input" autoFocus value={editingText}
                  onChange={(ev) => setEditingText(ev.target.value)}
                  onBlur={commitInlineRename}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === 'Enter') commitInlineRename();
                    if (ev.key === 'Escape') setEditingId('');
                  }}
                />
              )}
              {!isEditing && (
                <span className="jb-mt-node__label" title={n.title}>{n.title}</span>
              )}

              <button
                type="button" className="jb-mt-node__add" title="生长下一层子因 (Tab)" aria-label="新增子因"
                onClick={(ev) => {
                  ev.stopPropagation();
                  onAddChild(n.id);
                }}
              >
                <antdIcons.PlusOutlined />
              </button>

              {item.hiddenDescendantCount > 0 && (
                <button
                  type="button" className="jb-mt-node__badge" title="点击展开隐藏子因 (Space)"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onToggleCollapse(n.id, false);
                  }}
                >
                  {formatCircleCount(item.hiddenDescendantCount)}
                </button>
              )}
              {!n.collapsed && item.hasChildren && (
                <button
                  type="button" className="jb-mt-node__fold" title="折叠此分支 (Space)" aria-label="折叠分支"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onToggleCollapse(n.id, true);
                  }}
                >
                  −
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="jb-mt-canvas-tools">
        <antd.Tooltip title="居中适配画布">
          <button type="button" className="jb-mt-tool-btn" aria-label="居中适配" onClick={fitView}>
            <antdIcons.AimOutlined />
          </button>
        </antd.Tooltip>
        <antd.Tooltip title="全部展开分支">
          <button type="button" className="jb-mt-tool-btn" aria-label="全部展开" onClick={onExpandAll}>
            <antdIcons.ExpandAltOutlined />
          </button>
        </antd.Tooltip>
        <span className="jb-mt-zoom-pill">{String(Math.round(viewport.scale * 100))}%</span>
      </div>
    </div>
  );
}
