/**
 * 玄圭 AI 独立「模型树」插件核心因果思维树画布与结构大纲组件（ModelTreeCanvas）。
 * 1. 支持左→右确定性自动排版、整棵子树指针拖拽重组（上方/下方/挂子因）与大纲 HTML5 拖拽；
 * 2. 支持右键语义菜单、剪切虚线态高亮、方向键树形导航、快捷键建因与双击原地改名。
 * 挂载方：web/plugins/model-tree/ModelTreeView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as api from '../../core/ApiClient.ts';
import * as dnd from './ModelTreeClipboardAndDnd.ts';


// ======================================= 1. 常量、排版几何类型与因果语义映射 =======================================

const COL_GAP = 108; const ROW_GAP = 16; const NODE_HEIGHT = 38;
const MIN_NODE_WIDTH = 72; const MAX_NODE_WIDTH = 220; const MIN_ZOOM = 0.35; const MAX_ZOOM = 1.8;

const ROLE_META: Readonly<Record<api.ModelTreeCausalRole, { readonly tag: string; readonly cls: string }>> = {
  root: { tag: '果', cls: 'root' }, cause_pos: { tag: '+因', cls: 'pos' },
  cause_neg: { tag: '-阻', cls: 'neg' }, axiom: { tag: '公理', cls: 'axiom' }, gap: { tag: '?', cls: 'gap' },
};

interface PositionedNode extends dnd.PositionedBox {
  readonly hiddenDescendantCount: number; readonly hasChildren: boolean; readonly depth: number;
}
interface CausalEdge {
  readonly id: string; readonly fromId: string; readonly toId: string; readonly pathD: string;
  readonly badgeX: number; readonly badgeY: number;
  readonly role: api.ModelTreeCausalRole; readonly onTracePath: boolean;
}
interface NodeDragState {
  readonly nodeId: string; readonly title: string; readonly descendantCount: number;
  readonly draggedIds: ReadonlySet<string>; readonly clientX: number; readonly clientY: number;
  readonly dropTarget: dnd.CanvasDropTarget | undefined;
}
export interface ModelTreeCanvasProps {
  readonly nodes: readonly api.ModelTreeNodeItem[]; readonly activeTreeId: string; readonly selectedNodeId: string;
  readonly viewMode: 'canvas' | 'outline'; readonly pruneAuditOn: boolean;
  readonly cutSubtreeIds: ReadonlySet<string>; readonly hasClipboard: boolean;
  readonly onSelectNode: (id: string) => void; readonly onAddChild: (parentId: string) => void;
  readonly onAddSibling: (nodeId: string) => void;
  readonly onToggleCollapse: (nodeId: string, nextCollapsed: boolean) => void;
  readonly onRenameNode: (nodeId: string, nextTitle: string) => void;
  readonly onDeleteNode: (nodeId: string) => void; readonly onExpandAll: () => void;
  readonly onMoveSubtree: (nodeId: string, targetParentId: string, targetIndex?: number) => void;
  readonly onCopySubtree: (nodeId: string) => void; readonly onCutSubtree: (nodeId: string) => void;
  readonly onPasteSubtree: (targetParentId: string) => void;
  readonly onDropClip?: (clipId: string, targetNodeId: string, suggestedRole?: api.ModelTreeCausalRole) => void;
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


// ======================================= 3. 结构大纲子视图（含 HTML5 子树拖拽与右键菜单） =======================================

function ModelTreeOutline(props: {
  readonly canvasProps: ModelTreeCanvasProps;
  readonly onKeyDown: (ev: react.KeyboardEvent<HTMLDivElement>) => void;
}): react.JSX.Element {
  const { canvasProps: cp, onKeyDown } = props;
  const [dragId, setDragId] = react.useState('');
  const [dropId, setDropId] = react.useState('');
  const [clipDropId, setClipDropId] = react.useState('');
  const { roots, childrenMap } = groupTreeChildren(cp.nodes, cp.activeTreeId);

  const canDropOnto = (sourceId: string, targetId: string): boolean => dnd.canDropSubtree(cp.nodes, sourceId, targetId);

  const renderBranch = (item: api.ModelTreeNodeItem, depth: number): react.JSX.Element => {
    const meta = ROLE_META[item.causalRole];
    const isRoot = item.parentId === cp.activeTreeId;
    const excerpt = item.content.replace(/[#>*`\n]+/gu, ' ').trim().slice(0, 90);
    const menuItems = dnd.buildNodeContextMenuItems({
      nodeId: item.id, isRoot, hasClipboard: cp.hasClipboard,
      onAddChild: cp.onAddChild, onAddSibling: cp.onAddSibling,
      onCopySubtree: cp.onCopySubtree, onCutSubtree: cp.onCutSubtree,
      onPasteSubtree: cp.onPasteSubtree, onDeleteNode: cp.onDeleteNode,
    });
    return (
      <div key={item.id} className="jb-mt-outline__branch" style={{ paddingLeft: `${String(depth * 20)}px` }}>
        <antd.Dropdown trigger={['contextMenu']} menu={{ items: menuItems }}>
          <button type="button" className="jb-mt-outline__row" draggable={!isRoot}
            data-active={item.id === cp.selectedNodeId} data-cut={cp.cutSubtreeIds.has(item.id)}
            data-dragging-source={dragId === item.id} data-drop-target={dropId === item.id}
            data-clip-drop-target={clipDropId === item.id ? 'true' : undefined}
            onClick={() => cp.onSelectNode(item.id)} onContextMenu={() => cp.onSelectNode(item.id)}
            onDragStart={(ev) => {
              if (isRoot) { ev.preventDefault(); return; }
              ev.dataTransfer.setData(dnd.DND_MIME_TYPE, item.id);
              ev.dataTransfer.setData('text/plain', item.title);
              ev.dataTransfer.effectAllowed = 'move';
              setDragId(item.id);
            }}
            onDragOver={(ev) => {
              if (cp.onDropClip && dnd.hasClipDragType(ev.dataTransfer)) {
                ev.preventDefault();
                ev.dataTransfer.dropEffect = 'copy';
                if (clipDropId !== item.id) setClipDropId(item.id);
                return;
              }
              if (!canDropOnto(dragId, item.id)) return;
              ev.preventDefault();
              ev.dataTransfer.dropEffect = 'move';
              if (dropId !== item.id) setDropId(item.id);
            }}
            onDragLeave={(ev) => {
              if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
              if (dropId === item.id) setDropId('');
              if (clipDropId === item.id) setClipDropId('');
            }}
            onDragEnd={() => { setDragId(''); setDropId(''); setClipDropId(''); }}
            onDrop={(ev) => {
              ev.preventDefault();
              const clipPayload = dnd.readClipDragFromDataTransfer(ev.dataTransfer);
              if (clipPayload && cp.onDropClip) {
                setDragId('');
                setDropId('');
                setClipDropId('');
                cp.onDropClip(clipPayload.clipId, item.id, clipPayload.suggestedRole);
                return;
              }
              const src = ev.dataTransfer.getData(dnd.DND_MIME_TYPE) || dragId;
              setDragId('');
              setDropId('');
              setClipDropId('');
              if (canDropOnto(src, item.id)) cp.onMoveSubtree(src, item.id);
            }}>
            <span className={`jb-mt-role-chip jb-mt-role-chip--${meta.cls}`}>{meta.tag}</span>
            <span className="jb-mt-outline__title">{item.title}</span>
            {excerpt && <span className="jb-mt-outline__excerpt">{excerpt}</span>}</button></antd.Dropdown>
        {(childrenMap.get(item.id) ?? []).map((k) => renderBranch(k, depth + 1))}</div>
    );
  };

  return (
    <div className="jb-mt-outline" tabIndex={0} aria-label="模型树结构大纲" onKeyDown={onKeyDown}>
      {roots.length === 0 && <div className="jb-mt-empty">当前模型树暂无节点</div>}
      {roots.map((r) => renderBranch(r, 0))}</div>
  );
}


// ======================================= 4. 因果思维树画布与子树指针拖拽主组件 =======================================

/** 渲染模型树中栏核心舞台：支持纯净左→右因果画布、整棵子树拖拽重组与结构大纲一键切换。 */
export function ModelTreeCanvas(props: ModelTreeCanvasProps): react.JSX.Element {
  const {
    nodes, activeTreeId, selectedNodeId, viewMode, pruneAuditOn, cutSubtreeIds, hasClipboard,
    onSelectNode, onAddChild, onAddSibling, onToggleCollapse, onRenameNode, onDeleteNode, onExpandAll,
    onMoveSubtree, onCopySubtree, onCutSubtree, onPasteSubtree, onDropClip,
  } = props;
  const stageRef = react.useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = react.useState({ x: 32, y: 40, scale: 1 });
  const [panning, setPanning] = react.useState(false);
  const panRef = react.useRef({ startX: 0, startY: 0, origX: 0, origY: 0 });
  const [editingId, setEditingId] = react.useState('');
  const [editingText, setEditingText] = react.useState('');
  const [nodeDrag, setNodeDrag] = react.useState<NodeDragState | undefined>(undefined);
  const [clipDropNodeId, setClipDropNodeId] = react.useState('');
  const dragCleanupRef = react.useRef<(() => void) | undefined>(undefined);
  const suppressClickRef = react.useRef(false);

  const traceSet = react.useMemo(() => collectAncestorIds(nodes, selectedNodeId), [nodes, selectedNodeId]);
  const layout = react.useMemo(
    () => computeCausalLayout(nodes, activeTreeId, traceSet), [nodes, activeTreeId, traceSet],
  );
  const liveRef = react.useRef({ viewport, layout, nodes, activeTreeId, onMoveSubtree });
  liveRef.current = { viewport, layout, nodes, activeTreeId, onMoveSubtree };

  const fitView = react.useCallback((): void => {
    const el = stageRef.current;
    const { layout } = liveRef.current;
    if (!el || layout.positioned.length === 0) { setViewport({ x: 32, y: 40, scale: 1 }); return; }
    const rect = el.getBoundingClientRect();
    const fitScale = Math.min(1, Math.max(MIN_ZOOM, Math.min(
      (rect.width - 64) / layout.bounds.width, (rect.height - 80) / layout.bounds.height,
    )));
    const nextY = Math.max(28, Math.round((rect.height - layout.bounds.height * fitScale) / 2));
    setViewport({ x: 24, y: nextY, scale: Math.round(fitScale * 100) / 100 });
  }, []);

  const populated = layout.positioned.length > 0;
  const fittedTree = react.useRef<string | undefined>(undefined);
  react.useLayoutEffect(() => {
    if (!populated || fittedTree.current !== activeTreeId) fittedTree.current = undefined;
    if (viewMode !== 'canvas' || !populated || fittedTree.current !== undefined) return;
    fittedTree.current = activeTreeId;
    fitView();
  }, [activeTreeId, populated, fitView, viewMode]);

  react.useEffect(() => {
    const el = stageRef.current;
    if (!el || viewMode !== 'canvas') return;
    const handleWheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.08 : 0.92;
      setViewport((prev) => ({
        ...prev, scale: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(prev.scale * factor * 100) / 100)),
      }));
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [viewMode]);
  react.useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const handleStageKeyDown = (ev: react.KeyboardEvent<HTMLDivElement>): void => {
    if (ev.nativeEvent.isComposing || ev.target !== ev.currentTarget || editingId || !selectedNodeId) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (ev.ctrlKey || ev.metaKey) onAddChild(selectedNodeId);
      else onAddSibling(selectedNodeId);
      return;
    }
    if (ev.key.startsWith('Arrow')) {
      const nav = dnd.resolveArrowNavTarget({ key: ev.key, nodes, selectedNodeId });
      if (!nav) return;
      ev.preventDefault();
      if (nav.expandNodeId) onToggleCollapse(nav.expandNodeId, false);
      onSelectNode(nav.targetId);
      return;
    }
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

  const handleNodePointerDown = (ev: react.PointerEvent<HTMLDivElement>, node: api.ModelTreeNodeItem): void => {
    if (ev.button !== 0 || node.parentId === activeTreeId || editingId === node.id) return;
    const el = ev.target as HTMLElement | null;
    if (el?.closest('.jb-mt-node__add, .jb-mt-node__badge, .jb-mt-node__fold, .jb-mt-node__input')) return;
    ev.stopPropagation();
    dragCleanupRef.current?.();

    const startX = ev.clientX;
    const startY = ev.clientY;
    let active = false;
    let draggedIds: ReadonlySet<string> = new Set();
    let descendantCount = 0;
    let latestDrop: dnd.CanvasDropTarget | undefined;

    const finishDrag = (commit: boolean): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onEsc);
      dragCleanupRef.current = undefined;
      if (active) {
        suppressClickRef.current = true;
        window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
      setNodeDrag(undefined);
      if (commit && active && latestDrop) {
        liveRef.current.onMoveSubtree(node.id, latestDrop.targetParentId, latestDrop.targetIndex);
      }
    };

    const onMove = (moveEv: PointerEvent): void => {
      if (moveEv.pointerId !== ev.pointerId) return;
      if (!active) {
        const dist = Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY);
        if (dist < dnd.DRAG_START_THRESHOLD_PX) return;
        active = true;
        draggedIds = dnd.collectSubtreeIds(liveRef.current.nodes, node.id);
        descendantCount = Math.max(0, draggedIds.size - 1);
      }
      const stageEl = stageRef.current;
      let hit: dnd.CanvasDropTarget | undefined;
      if (stageEl) {
        const rect = stageEl.getBoundingClientRect();
        const cur = liveRef.current;
        const worldX = (moveEv.clientX - rect.left - cur.viewport.x) / cur.viewport.scale;
        const worldY = (moveEv.clientY - rect.top - cur.viewport.y) / cur.viewport.scale;
        hit = dnd.resolveCanvasDropTarget({
          worldX, worldY, positioned: cur.layout.positioned, allNodes: cur.nodes,
          activeTreeId: cur.activeTreeId, dragNodeId: node.id, draggedIds,
        });
      }
      latestDrop = hit;
      setNodeDrag({
        nodeId: node.id, title: node.title, descendantCount, draggedIds,
        clientX: moveEv.clientX, clientY: moveEv.clientY, dropTarget: hit,
      });
    };
    const onUp = (event: PointerEvent): void => {
      if (event.pointerId === ev.pointerId) finishDrag(true);
    };
    const onCancel = (event: PointerEvent): void => {
      if (event.pointerId === ev.pointerId) finishDrag(false);
    };
    const onEsc = (keyEv: KeyboardEvent): void => {
      if (keyEv.isComposing || keyEv.defaultPrevented) return;
      if (keyEv.key === 'Escape') { keyEv.preventDefault(); finishDrag(false); }
    };

    dragCleanupRef.current = () => finishDrag(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onEsc);
  };

  if (viewMode === 'outline') return <ModelTreeOutline canvasProps={props} onKeyDown={handleStageKeyDown} />;

  const handleMouseDown = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if (ev.button !== 0 || nodeDrag !== undefined) return;
    if ((ev.target as HTMLElement).closest('.jb-mt-node, .jb-mt-canvas-tools')) return;
    setPanning(true);
    panRef.current = { startX: ev.clientX, startY: ev.clientY, origX: viewport.x, origY: viewport.y };
  };
  const handleMouseMove = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if (!panning) return;
    setViewport((prev) => ({
      ...prev, x: panRef.current.origX + (ev.clientX - panRef.current.startX),
      y: panRef.current.origY + (ev.clientY - panRef.current.startY),
    }));
  };

  const dropLine = nodeDrag?.dropTarget;
  const showDropLine = dropLine !== undefined && (dropLine.mode === 'before' || dropLine.mode === 'after');
  let ghostLabel = '';
  if (nodeDrag) {
    ghostLabel = `📦 移动「${nodeDrag.title}」`;
    if (nodeDrag.descendantCount > 0) {
      ghostLabel = `📦 移动「${nodeDrag.title}」（含 ${String(nodeDrag.descendantCount)} 个子因）`;
    }
  }

  return (
    <div ref={stageRef} className="jb-mt-canvas" data-dragging={panning || nodeDrag !== undefined} tabIndex={0}
      aria-label="模型树因果思维画布" onKeyDown={handleStageKeyDown}
      onMouseDown={handleMouseDown} onMouseMove={handleMouseMove}
      onMouseUp={() => setPanning(false)} onMouseLeave={() => setPanning(false)}
      onDragLeave={(ev) => {
        if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
        if (clipDropNodeId) setClipDropNodeId('');
      }}
      onDrop={() => { if (clipDropNodeId) setClipDropNodeId(''); }}>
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
                  <text textAnchor="middle" dominantBaseline="central"
                    className="jb-mt-edge-text">{meta.tag}</text></g></g>
            );
          })}</svg>

        {layout.positioned.map((item) => {
          const n = item.node;
          const isRoot = n.parentId === activeTreeId;
          const onTrace = traceSet.has(n.id);
          const isPruneAlert = pruneAuditOn && (n.causalRole === 'gap' || n.truthState === 'refuted'
            || (n.truthState === 'hypothesis' && !item.hasChildren && item.depth > 0));
          const isEditing = editingId === n.id;
          const isDragSource = nodeDrag !== undefined && nodeDrag.draggedIds.has(n.id);
          const isInsideTarget = dropLine?.mode === 'inside' && dropLine.targetNodeId === n.id;
          const isClipDropTarget = clipDropNodeId === n.id;
          const dropModeAttr = isInsideTarget ? 'inside' : undefined;
          const menuItems = dnd.buildNodeContextMenuItems({
            nodeId: n.id, isRoot, hasClipboard,
            onAddChild, onAddSibling, onCopySubtree, onCutSubtree, onPasteSubtree, onDeleteNode,
          });
          return (
            <antd.Dropdown key={n.id} trigger={['contextMenu']} menu={{ items: menuItems }}>
              <div className={`jb-mt-node jb-mt-node--${ROLE_META[n.causalRole].cls} jb-mt-truth--${n.truthState}`}
                data-root={item.depth === 0} data-selected={n.id === selectedNodeId} data-trace={onTrace}
                data-dimmed={selectedNodeId.length > 0 && !onTrace && !pruneAuditOn && nodeDrag === undefined}
                data-alert={isPruneAlert} data-cut={cutSubtreeIds.has(n.id)}
                data-dragging-source={isDragSource} data-drop-mode={dropModeAttr}
                data-clip-drop-target={isClipDropTarget ? 'true' : undefined}
                style={{
                  left: `${String(item.x)}px`, top: `${String(item.y)}px`,
                  width: `${String(item.width)}px`, height: `${String(item.height)}px`,
                }}
                onPointerDown={(ev) => handleNodePointerDown(ev, n)}
                onContextMenu={() => onSelectNode(n.id)}
                onDragOver={(ev) => {
                  if (!onDropClip || !dnd.hasClipDragType(ev.dataTransfer)) return;
                  ev.preventDefault();
                  ev.stopPropagation();
                  ev.dataTransfer.dropEffect = 'copy';
                  if (clipDropNodeId !== n.id) setClipDropNodeId(n.id);
                }}
                onDragLeave={(ev) => {
                  if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
                  if (clipDropNodeId === n.id) setClipDropNodeId('');
                }}
                onDrop={(ev) => {
                  const clipPayload = dnd.readClipDragFromDataTransfer(ev.dataTransfer);
                  if (!clipPayload || !onDropClip) return;
                  ev.preventDefault();
                  ev.stopPropagation();
                  setClipDropNodeId('');
                  onDropClip(clipPayload.clipId, n.id, clipPayload.suggestedRole);
                }}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (suppressClickRef.current) return;
                  onSelectNode(n.id);
                }}
                onDoubleClick={(ev) => { ev.stopPropagation(); setEditingId(n.id); setEditingText(n.title); }}>
                {isInsideTarget && <span className="jb-mt-node__drop-badge">挂载为子因</span>}
                {isClipDropTarget && <span className="jb-mt-node__drop-badge">拼图挂入此因</span>}
                {isEditing && <input className="jb-mt-node__input" autoFocus value={editingText}
                  onChange={(ev) => setEditingText(ev.target.value)} onBlur={commitInlineRename}
                  onKeyDown={(ev) => {
                    if (ev.nativeEvent.isComposing) return;
                    ev.stopPropagation();
                    if (ev.key === 'Enter') commitInlineRename();
                    if (ev.key === 'Escape') setEditingId('');
                  }} />}
                {!isEditing && <span className="jb-mt-node__label" title={n.title}>{n.title}</span>}
                <button type="button" className="jb-mt-node__add" title="生长下一层子因 (Ctrl+Enter)" aria-label="新增子因"
                  onClick={(ev) => { ev.stopPropagation(); onAddChild(n.id); }}><antdIcons.PlusOutlined /></button>
                {item.hiddenDescendantCount > 0 && <button type="button" className="jb-mt-node__badge"
                  title="点击展开隐藏子因 (Space)" onClick={(ev) => { ev.stopPropagation(); onToggleCollapse(n.id, false); }}>
                  {formatCircleCount(item.hiddenDescendantCount)}</button>}
                {!n.collapsed && item.hasChildren && <button type="button" className="jb-mt-node__fold"
                  title="折叠此分支 (Space)" aria-label="折叠分支"
                  onClick={(ev) => { ev.stopPropagation(); onToggleCollapse(n.id, true); }}>−</button>}</div>
            </antd.Dropdown>
          );
        })}

        {showDropLine && dropLine.lineY !== undefined && dropLine.lineLeft !== undefined && (
          <div className="jb-mt-drop-line" style={{
            left: `${String(dropLine.lineLeft)}px`, top: `${String(dropLine.lineY)}px`,
            width: `${String(dropLine.lineWidth ?? 120)}px`,
          }}>
            <span className="jb-mt-drop-line__dot" />
            <span className="jb-mt-drop-line__badge">
              {dropLine.mode === 'before' ? '插入上方' : '插入下方'}</span></div>)}</div>

      {nodeDrag && (
        <div className="jb-mt-drag-ghost" style={{
          left: `${String(nodeDrag.clientX + 14)}px`, top: `${String(nodeDrag.clientY + 14)}px`,
        }}>{ghostLabel}</div>)}

      <div className="jb-mt-canvas-tools">
        <antd.Tooltip title="居中适配画布">
          <button type="button" className="jb-mt-tool-btn" aria-label="居中适配" onClick={fitView}>
            <antdIcons.AimOutlined /></button></antd.Tooltip>
        <antd.Tooltip title="全部展开分支">
          <button type="button" className="jb-mt-tool-btn" aria-label="全部展开" onClick={onExpandAll}>
            <antdIcons.ExpandAltOutlined /></button></antd.Tooltip>
        <span className="jb-mt-zoom-pill">{String(Math.round(viewport.scale * 100))}%</span></div></div>
  );
}
