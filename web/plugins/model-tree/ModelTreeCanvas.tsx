/**
 * 玄圭 AI 独立「模型树」插件核心因果思维树画布与结构大纲组件（ModelTreeCanvas）。
 * 挂载方：web/plugins/model-tree/ModelTreeView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as api from '../../core/ApiClient.ts';


// ======================================= 1. 常量、排版几何类型与因果语义映射 =======================================

const COL_GAP = 108;
const ROW_GAP = 16;
const NODE_HEIGHT = 38;
const MIN_NODE_WIDTH = 72;
const MAX_NODE_WIDTH = 220;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.8;

const ROLE_META: Readonly<Record<api.ModelTreeCausalRole, { readonly tag: string; readonly cls: string }>> = {
  root: { tag: '果', cls: 'root' }, cause_pos: { tag: '+因', cls: 'pos' },
  cause_neg: { tag: '-阻', cls: 'neg' }, axiom: { tag: '公理', cls: 'axiom' }, gap: { tag: '?', cls: 'gap' },
};

interface PositionedNode {
  readonly node: api.ModelTreeNodeItem; readonly x: number; readonly y: number;
  readonly width: number; readonly height: number; readonly hiddenDescendantCount: number;
  readonly hasChildren: boolean; readonly depth: number;
}
interface CausalEdge {
  readonly id: string; readonly fromId: string; readonly toId: string; readonly pathD: string;
  readonly badgeX: number; readonly badgeY: number;
  readonly role: api.ModelTreeCausalRole; readonly onTracePath: boolean;
}
interface ModelTreeCanvasProps {
  readonly nodes: readonly api.ModelTreeNodeItem[]; readonly activeTreeId: string; readonly selectedNodeId: string;
  readonly viewMode: 'canvas' | 'outline'; readonly pruneAuditOn: boolean;
  readonly onSelectNode: (id: string) => void; readonly onAddChild: (parentId: string) => void;
  readonly onAddSibling: (nodeId: string) => void;
  readonly onToggleCollapse: (nodeId: string, nextCollapsed: boolean) => void;
  readonly onRenameNode: (nodeId: string, nextTitle: string) => void;
  readonly onDeleteNode: (nodeId: string) => void; readonly onExpandAll: () => void;
}


// ======================================= 2. 纯数学确定性左→右水平因果树自动排版引擎 =======================================

function estimateNodeWidth(title: string): number {
  let units = 0;
  for (const ch of title) units += ch.charCodeAt(0) > 127 ? 14 : 8.5;
  return Math.max(MIN_NODE_WIDTH, Math.min(MAX_NODE_WIDTH, Math.round(units + 36)));
}

function collectAncestorIds(nodes: readonly api.ModelTreeNodeItem[], selectedId: string): ReadonlySet<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const pathSet = new Set<string>();
  let cur = byId.get(selectedId);
  for (let guard = 0; cur && guard < 64; guard += 1) { pathSet.add(cur.id); cur = byId.get(cur.parentId); }
  return pathSet;
}

function groupTreeChildren(nodes: readonly api.ModelTreeNodeItem[], activeTreeId: string): {
  readonly roots: readonly api.ModelTreeNodeItem[];
  readonly childrenMap: ReadonlyMap<string, readonly api.ModelTreeNodeItem[]>;
} {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const childrenMap = new Map<string, api.ModelTreeNodeItem[]>();
  const roots: api.ModelTreeNodeItem[] = [];
  for (const n of nodes) {
    if (n.parentId === activeTreeId || !byId.has(n.parentId)) { roots.push(n); continue; }
    const list = childrenMap.get(n.parentId) ?? [];
    list.push(n);
    childrenMap.set(n.parentId, list);
  }
  return { roots, childrenMap };
}

function countDescendants(id: string, childrenMap: ReadonlyMap<string, readonly api.ModelTreeNodeItem[]>): number {
  const kids = childrenMap.get(id) ?? [];
  return kids.reduce((acc, kid) => acc + countDescendants(kid.id, childrenMap), kids.length);
}

function buildElbowPath(x1: number, y1: number, x2: number, y2: number): string {
  const elbowX = x1 + 22;
  const dy = y2 - y1;
  if (Math.abs(dy) < 2) return `M ${String(x1)} ${String(y1)} H ${String(x2)}`;
  const r = Math.min(10, Math.abs(dy) / 2);
  const s = dy > 0 ? 1 : -1;
  return `M ${String(x1)} ${String(y1)} H ${String(elbowX - r)} Q ${String(elbowX)} ${String(y1)} `
    + `${String(elbowX)} ${String(y1 + s * r)} V ${String(y2 - s * r)} `
    + `Q ${String(elbowX)} ${String(y2)} ${String(elbowX + r)} ${String(y2)} H ${String(x2)}`;
}

function computeCausalLayout(
  nodes: readonly api.ModelTreeNodeItem[], activeTreeId: string, traceSet: ReadonlySet<string>,
): {
  readonly positioned: readonly PositionedNode[]; readonly edges: readonly CausalEdge[];
  readonly bounds: { readonly width: number; readonly height: number };
} {
  const { roots, childrenMap } = groupTreeChildren(nodes, activeTreeId);
  const subtreeHeight = new Map<string, number>();
  const measureHeight = (node: api.ModelTreeNodeItem): number => {
    const kids = childrenMap.get(node.id) ?? [];
    if (kids.length === 0 || node.collapsed) { subtreeHeight.set(node.id, NODE_HEIGHT); return NODE_HEIGHT; }
    let sum = (kids.length - 1) * ROW_GAP;
    for (const k of kids) sum += measureHeight(k);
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
    positioned.push({
      node, x, y: nodeY, width, height: NODE_HEIGHT,
      hiddenDescendantCount: node.collapsed ? countDescendants(node.id, childrenMap) : 0,
      hasChildren: kids.length > 0, depth,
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
        const toY = Math.round(kidCenterY);
        edges.push({
          id: `${node.id}->${kid.id}`, fromId: node.id, toId: kid.id,
          pathD: buildElbowPath(fromX, Math.round(centerY), childX, toY),
          badgeX: Math.round(fromX + 22 + (childX - fromX - 22) * 0.48), badgeY: toY,
          role: kid.causalRole, onTracePath: traceSet.has(node.id) && traceSet.has(kid.id),
        });
        cursorY += kidH + ROW_GAP;
      }
    }
    return centerY;
  };

  let rootCursorY = 48;
  for (const root of roots) {
    place(root, 56, rootCursorY, 0);
    rootCursorY += (subtreeHeight.get(root.id) ?? NODE_HEIGHT) + ROW_GAP * 2.4;
  }
  return { positioned, edges, bounds: { width: maxX, height: maxY } };
}

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
const formatCircleCount = (n: number): string => CIRCLED_NUMS[n - 1] ?? String(n);


// ======================================= 3. 因果思维树画布与结构大纲主组件 =======================================

/** 渲染模型树中栏核心舞台：支持纯净左→右因果画布与结构大纲一键切换。 */
export function ModelTreeCanvas(props: ModelTreeCanvasProps): react.JSX.Element {
  const {
    nodes, activeTreeId, selectedNodeId, viewMode, pruneAuditOn,
    onSelectNode, onAddChild, onAddSibling, onToggleCollapse, onRenameNode, onDeleteNode, onExpandAll,
  } = props;
  const stageRef = react.useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = react.useState({ x: 32, y: 40, scale: 1 });
  const [dragging, setDragging] = react.useState(false);
  const dragRef = react.useRef({ startX: 0, startY: 0, origX: 0, origY: 0 });
  const [editingId, setEditingId] = react.useState('');
  const [editingText, setEditingText] = react.useState('');

  const traceSet = react.useMemo(() => collectAncestorIds(nodes, selectedNodeId), [nodes, selectedNodeId]);
  const layout = react.useMemo(
    () => computeCausalLayout(nodes, activeTreeId, traceSet), [nodes, activeTreeId, traceSet],
  );

  const fitView = react.useCallback((): void => {
    const el = stageRef.current;
    if (!el || layout.positioned.length === 0) { setViewport({ x: 32, y: 40, scale: 1 }); return; }
    const rect = el.getBoundingClientRect();
    const fitScale = Math.min(1, Math.max(MIN_ZOOM, Math.min(
      (rect.width - 64) / layout.bounds.width, (rect.height - 80) / layout.bounds.height,
    )));
    const nextY = Math.max(28, Math.round((rect.height - layout.bounds.height * fitScale) / 2));
    setViewport({ x: 24, y: nextY, scale: Math.round(fitScale * 100) / 100 });
  }, [layout.bounds.height, layout.bounds.width, layout.positioned.length]);

  react.useEffect(() => { fitView(); }, [activeTreeId, fitView]);

  const handleStageKeyDown = (ev: react.KeyboardEvent<HTMLDivElement>): void => {
    if (editingId || !selectedNodeId) return;
    const tag = (ev.target as HTMLElement | null)?.tagName ?? '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (ev.key === 'Tab') { ev.preventDefault(); onAddChild(selectedNodeId); return; }
    if (ev.key === 'Enter') { ev.preventDefault(); onAddSibling(selectedNodeId); return; }
    const target = nodes.find((n) => n.id === selectedNodeId);
    if (!target) return;
    if (ev.key === ' ') { ev.preventDefault(); onToggleCollapse(target.id, !target.collapsed); }
    else if ((ev.key === 'Delete' || ev.key === 'Backspace') && target.parentId !== activeTreeId) {
      ev.preventDefault();
      onDeleteNode(target.id);
    }
  };

  const commitInlineRename = (): void => {
    const id = editingId;
    const next = editingText.trim();
    setEditingId('');
    if (id && next) onRenameNode(id, next);
  };

  if (viewMode === 'outline') {
    const { roots, childrenMap } = groupTreeChildren(nodes, activeTreeId);
    const renderBranch = (item: api.ModelTreeNodeItem, depth: number): react.JSX.Element => {
      const meta = ROLE_META[item.causalRole];
      const excerpt = item.content.replace(/[#>*`\n]+/gu, ' ').trim().slice(0, 90);
      return (
        <div key={item.id} className="jb-mt-outline__branch" style={{ paddingLeft: `${String(depth * 20)}px` }}>
          <button type="button" className="jb-mt-outline__row" data-active={item.id === selectedNodeId}
            onClick={() => onSelectNode(item.id)}>
            <span className={`jb-mt-role-chip jb-mt-role-chip--${meta.cls}`}>{meta.tag}</span>
            <span className="jb-mt-outline__title">{item.title}</span>
            {excerpt && <span className="jb-mt-outline__excerpt">{excerpt}</span>}
          </button>
          {(childrenMap.get(item.id) ?? []).map((k) => renderBranch(k, depth + 1))}
        </div>
      );
    };
    return (
      <div className="jb-mt-outline" aria-label="模型树结构大纲">
        {roots.length === 0 && <div className="jb-mt-empty">当前模型树暂无节点</div>}
        {roots.map((r) => renderBranch(r, 0))}
      </div>
    );
  }

  const handleMouseDown = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if ((ev.target as HTMLElement).closest('.jb-mt-node, .jb-mt-canvas-tools')) return;
    setDragging(true);
    dragRef.current = { startX: ev.clientX, startY: ev.clientY, origX: viewport.x, origY: viewport.y };
  };
  const handleMouseMove = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if (!dragging) return;
    setViewport((prev) => ({
      ...prev, x: dragRef.current.origX + (ev.clientX - dragRef.current.startX),
      y: dragRef.current.origY + (ev.clientY - dragRef.current.startY),
    }));
  };
  const handleWheel = (ev: react.WheelEvent<HTMLDivElement>): void => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.08 : 0.92;
    setViewport((prev) => ({
      ...prev, scale: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(prev.scale * factor * 100) / 100)),
    }));
  };

  return (
    <div ref={stageRef} className="jb-mt-canvas" data-dragging={dragging} tabIndex={0}
      aria-label="模型树因果思维画布" onKeyDown={handleStageKeyDown}
      onMouseDown={handleMouseDown} onMouseMove={handleMouseMove}
      onMouseUp={() => setDragging(false)} onMouseLeave={() => setDragging(false)} onWheel={handleWheel}>
      <div className="jb-mt-canvas__world" style={{
        width: `${String(layout.bounds.width)}px`, height: `${String(layout.bounds.height)}px`,
        transform: `translate(${String(viewport.x)}px, ${String(viewport.y)}px) scale(${String(viewport.scale)})`,
      }}>
        <svg className="jb-mt-canvas__svg" width={layout.bounds.width} height={layout.bounds.height}>
          {layout.edges.map((edge) => {
            const meta = ROLE_META[edge.role];
            return (
              <g key={edge.id} className="jb-mt-edge-group" data-trace={edge.onTracePath}>
                <path className={`jb-mt-edge jb-mt-edge--${meta.cls}`} d={edge.pathD} />
                <g transform={`translate(${String(edge.badgeX)}, ${String(edge.badgeY)})`}>
                  <rect x={-16} y={-10} width={32} height={20} rx={5}
                    className={`jb-mt-edge-pill jb-mt-edge-pill--${meta.cls}`} />
                  <text textAnchor="middle" dominantBaseline="central" className="jb-mt-edge-text">{meta.tag}</text>
                </g>
              </g>
            );
          })}
        </svg>

        {layout.positioned.map((item) => {
          const n = item.node;
          const onTrace = traceSet.has(n.id);
          const isPruneAlert = pruneAuditOn && (
            n.causalRole === 'gap' || n.truthState === 'refuted'
            || (n.truthState === 'hypothesis' && !item.hasChildren && item.depth > 0)
          );
          const isEditing = editingId === n.id;
          return (
            <div key={n.id}
              className={`jb-mt-node jb-mt-node--${ROLE_META[n.causalRole].cls} jb-mt-truth--${n.truthState}`}
              data-root={item.depth === 0} data-selected={n.id === selectedNodeId} data-trace={onTrace}
              data-dimmed={selectedNodeId.length > 0 && !onTrace && !pruneAuditOn} data-alert={isPruneAlert}
              style={{
                left: `${String(item.x)}px`, top: `${String(item.y)}px`,
                width: `${String(item.width)}px`, height: `${String(item.height)}px`,
              }}
              onClick={(ev) => { ev.stopPropagation(); onSelectNode(n.id); }}
              onDoubleClick={(ev) => { ev.stopPropagation(); setEditingId(n.id); setEditingText(n.title); }}>
              {isEditing && (
                <input className="jb-mt-node__input" autoFocus value={editingText}
                  onChange={(ev) => setEditingText(ev.target.value)} onBlur={commitInlineRename}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === 'Enter') commitInlineRename();
                    if (ev.key === 'Escape') setEditingId('');
                  }} />
              )}
              {!isEditing && <span className="jb-mt-node__label" title={n.title}>{n.title}</span>}
              <button type="button" className="jb-mt-node__add" title="生长下一层子因 (Tab)" aria-label="新增子因"
                onClick={(ev) => { ev.stopPropagation(); onAddChild(n.id); }}><antdIcons.PlusOutlined /></button>
              {item.hiddenDescendantCount > 0 && (
                <button type="button" className="jb-mt-node__badge" title="点击展开隐藏子因 (Space)"
                  onClick={(ev) => { ev.stopPropagation(); onToggleCollapse(n.id, false); }}>
                  {formatCircleCount(item.hiddenDescendantCount)}
                </button>
              )}
              {!n.collapsed && item.hasChildren && (
                <button type="button" className="jb-mt-node__fold" title="折叠此分支 (Space)" aria-label="折叠分支"
                  onClick={(ev) => { ev.stopPropagation(); onToggleCollapse(n.id, true); }}>−</button>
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
