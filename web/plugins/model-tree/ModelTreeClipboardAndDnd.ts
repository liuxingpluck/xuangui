/**
 * 玄圭 AI 独立「模型树（Model Tree）」子树拖拽命中、剪贴板序列化、方向键导航与右键菜单辅助模块。
 * 1. 核心职责：子树遍历与序列化、本地/系统剪贴板同步、画布世界坐标拖拽落点判定、方向键选点与右键菜单构建；
 * 2. 挂载方：`ModelTreeCanvas.tsx`、`ModelTreeView.tsx`。
 */
import type * as antd from 'antd';
import type * as api from '../../core/ApiClient.ts';


// ======================================= 1. 常量与拖拽/剪贴板强类型契约 =======================================

export const CLIPBOARD_STORAGE_KEY = 'jb:model-tree:clipboard:v1';
export const DND_MIME_TYPE = 'application/x-jb-model-tree-node';
export const CLIP_DND_MIME = 'application/x-xgai-mt-clip';
export const DRAG_START_THRESHOLD_PX = 6;

const VALID_CAUSAL_ROLES = new Set<string>(['root', 'cause_pos', 'cause_neg', 'axiom', 'gap']);

const HIT_PAD_X = 10;
const HIT_PAD_Y = 8;

export type ModelTreeDropMode = 'before' | 'inside' | 'after';

export interface ModelTreeClipboardPayload {
  readonly mode: 'copy' | 'cut';
  readonly sourceNodeId: string;
  readonly sourceTreeId: string;
  readonly subtree: api.ModelTreeClipboardSubtree;
  readonly nodeCount: number;
  readonly copiedAt: number;
}

export interface ModelTreeClipDragPayload {
  readonly clipId: string;
  readonly suggestedRole?: api.ModelTreeCausalRole;
}

export interface PositionedBox {
  readonly node: api.ModelTreeNodeItem;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasDropTarget {
  readonly targetNodeId: string;
  readonly mode: ModelTreeDropMode;
  readonly targetParentId: string;
  readonly targetIndex?: number;
  readonly lineY?: number;
  readonly lineLeft?: number;
  readonly lineWidth?: number;
}

export interface NodeContextMenuHandlers {
  readonly nodeId: string;
  readonly isRoot: boolean;
  readonly hasClipboard: boolean;
  readonly onAddChild: (parentId: string) => void;
  readonly onAddSibling: (nodeId: string) => void;
  readonly onCopySubtree: (nodeId: string) => void;
  readonly onCutSubtree: (nodeId: string) => void;
  readonly onPasteSubtree: (targetParentId: string) => void;
  readonly onDeleteNode: (nodeId: string) => void;
}


// ======================================= 2. 子树集合收集、序列化与剪贴板持久化 =======================================

/** 按父节点建立单次索引，保持原始顺序供目录和子树操作共用。 */
export function buildChildrenIndex(
  nodes: readonly api.ModelTreeNodeItem[],
): ReadonlyMap<string, readonly api.ModelTreeNodeItem[]> {
  const map = new Map<string, api.ModelTreeNodeItem[]>();
  for (const n of nodes) {
    const list = map.get(n.parentId) ?? [];
    list.push(n);
    map.set(n.parentId, list);
  }
  return map;
}

/** 收集指定节点及其全部子孙节点的 ID 集合（含环路保护）。 */
export function collectSubtreeIds(
  nodes: readonly api.ModelTreeNodeItem[], rootNodeId: string,
): ReadonlySet<string> {
  const result = new Set<string>();
  if (!rootNodeId) return result;
  const childrenMap = buildChildrenIndex(nodes);
  const queue: string[] = [rootNodeId];
  while (queue.length > 0 && result.size < 2000) {
    const cur = queue.shift();
    if (!cur || result.has(cur)) continue;
    result.add(cur);
    const kids = childrenMap.get(cur) ?? [];
    for (const k of kids) queue.push(k.id);
  }
  return result;
}

/** 递归统计剪贴板子树内的总节点数（含根节点自身）。 */
export function countSubtreeNodes(subtree: api.ModelTreeClipboardSubtree): number {
  let total = 1;
  for (const child of subtree.children) total += countSubtreeNodes(child);
  return total;
}

/** 将模型树节点及其全部子孙序列化为可跨树/刷新持久化的子树结构。 */
export function serializeSubtree(
  nodes: readonly api.ModelTreeNodeItem[], rootNodeId: string,
): { readonly subtree: api.ModelTreeClipboardSubtree; readonly count: number } | undefined {
  const root = nodes.find((n) => n.id === rootNodeId);
  if (!root) return undefined;
  const childrenMap = buildChildrenIndex(nodes);
  const visited = new Set<string>();
  const build = (cur: api.ModelTreeNodeItem): api.ModelTreeClipboardSubtree => {
    visited.add(cur.id);
    const rawKids = childrenMap.get(cur.id) ?? [];
    const children: api.ModelTreeClipboardSubtree[] = [];
    for (const kid of rawKids) {
      if (!visited.has(kid.id)) children.push(build(kid));
    }
    return {
      title: cur.title, causalRole: cur.causalRole, truthState: cur.truthState,
      content: cur.content, collapsed: cur.collapsed, children,
    };
  };
  const subtree = build(root);
  return { subtree, count: countSubtreeNodes(subtree) };
}

/** 将子树格式化为干净的 Markdown 缩进大纲文本，供镜像写入系统剪贴板。 */
export function formatSubtreeAsMarkdown(subtree: api.ModelTreeClipboardSubtree, depth = 0): string {
  const indent = '  '.repeat(depth);
  const lines: string[] = [`${indent}- ${subtree.title}`];
  for (const child of subtree.children) lines.push(formatSubtreeAsMarkdown(child, depth + 1));
  return lines.join('\n');
}

function isValidClipboardSubtree(raw: unknown): raw is api.ModelTreeClipboardSubtree {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  return typeof rec.title === 'string' && Array.isArray(rec.children);
}

/** 从 localStorage 读取持久化的模型树剪贴板载荷。 */
export function readModelTreeClipboard(): ModelTreeClipboardPayload | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(CLIPBOARD_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const rec = parsed as Record<string, unknown>;
    if (rec.mode !== 'copy' && rec.mode !== 'cut') return undefined;
    if (typeof rec.sourceNodeId !== 'string' || !isValidClipboardSubtree(rec.subtree)) return undefined;
    let nodeCount = countSubtreeNodes(rec.subtree);
    if (typeof rec.nodeCount === 'number' && rec.nodeCount > 0) nodeCount = rec.nodeCount;
    return {
      mode: rec.mode, sourceNodeId: rec.sourceNodeId,
      sourceTreeId: typeof rec.sourceTreeId === 'string' ? rec.sourceTreeId : '',
      subtree: rec.subtree, nodeCount,
      copiedAt: typeof rec.copiedAt === 'number' ? rec.copiedAt : Date.now(),
    };
  } catch { return undefined; }
}

/** 将模型树剪贴板载荷同步写入或清空 localStorage。 */
export function writeModelTreeClipboard(payload: ModelTreeClipboardPayload | undefined): void {
  if (typeof window === 'undefined') return;
  try {
    if (!payload) { window.localStorage.removeItem(CLIPBOARD_STORAGE_KEY); return; }
    window.localStorage.setItem(CLIPBOARD_STORAGE_KEY, JSON.stringify(payload));
  } catch { /* 忽略无痕模式或配额受限 */ }
}

/** 尽力将当前子树以 Markdown 大纲形式镜像到系统剪贴板。 */
export function mirrorSubtreeToSystemClipboard(subtree: api.ModelTreeClipboardSubtree): void {
  try {
    const text = formatSubtreeAsMarkdown(subtree);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
  } catch { /* 忽略剪贴板权限限制 */ }
}

/** 构造模型树剪贴板载荷并同步镜像到系统剪贴板。 */
export function buildClipboardPayload(
  nodes: readonly api.ModelTreeNodeItem[], nodeId: string, mode: 'copy' | 'cut',
): ModelTreeClipboardPayload | undefined {
  const target = nodes.find((n) => n.id === nodeId);
  const serialized = serializeSubtree(nodes, nodeId);
  if (!target || !serialized) return undefined;
  mirrorSubtreeToSystemClipboard(serialized.subtree);
  return {
    mode, sourceNodeId: target.id, sourceTreeId: target.treeId,
    subtree: serialized.subtree, nodeCount: serialized.count, copiedAt: Date.now(),
  };
}

/** 格式化子树操作成功提示文案（含子因数量统计）。 */
export function formatSubtreeToast(verb: string, title: string, totalCount: number): string {
  if (totalCount > 1) return `${verb}「${title}」及 ${String(totalCount - 1)} 个子因`;
  return `${verb}「${title}」`;
}

/** 校验子树拖拽落点是否合法（禁止拖入自身或自身任意子孙）。 */
export function canDropSubtree(
  nodes: readonly api.ModelTreeNodeItem[], sourceId: string, targetId: string,
): boolean {
  if (!sourceId || !targetId || sourceId === targetId) return false;
  return !collectSubtreeIds(nodes, sourceId).has(targetId);
}


// ======================================= 3. 画布世界坐标拖拽落点、方向键导航与右键菜单 =======================================

/** 根据画布世界坐标命中测试非自身/非子孙节点，判定插入上方、下方或挂载为子因。 */
export function resolveCanvasDropTarget(input: {
  readonly worldX: number;
  readonly worldY: number;
  readonly positioned: readonly PositionedBox[];
  readonly allNodes: readonly api.ModelTreeNodeItem[];
  readonly activeTreeId: string;
  readonly dragNodeId: string;
  readonly draggedIds: ReadonlySet<string>;
}): CanvasDropTarget | undefined {
  const { worldX, worldY, positioned, allNodes, activeTreeId, dragNodeId, draggedIds } = input;
  for (const cand of positioned) {
    if (draggedIds.has(cand.node.id)) continue;
    const inX = worldX >= cand.x - HIT_PAD_X && worldX <= cand.x + cand.width + HIT_PAD_X;
    const inY = worldY >= cand.y - HIT_PAD_Y && worldY <= cand.y + cand.height + HIT_PAD_Y;
    if (!inX || !inY) continue;

    const ratio = (worldY - cand.y) / cand.height;
    const isNonRoot = cand.node.parentId !== activeTreeId;
    if (isNonRoot && (ratio < 0.25 || ratio > 0.75)) {
      const siblings = allNodes.filter((n) => n.parentId === cand.node.parentId && n.id !== dragNodeId);
      const sibIdx = Math.max(0, siblings.findIndex((n) => n.id === cand.node.id));
      if (ratio < 0.25) {
        return {
          targetNodeId: cand.node.id, mode: 'before', targetParentId: cand.node.parentId,
          targetIndex: sibIdx, lineY: cand.y - 6, lineLeft: cand.x, lineWidth: cand.width,
        };
      }
      return {
        targetNodeId: cand.node.id, mode: 'after', targetParentId: cand.node.parentId,
        targetIndex: sibIdx + 1, lineY: cand.y + cand.height + 6, lineLeft: cand.x, lineWidth: cand.width,
      };
    }
    return { targetNodeId: cand.node.id, mode: 'inside', targetParentId: cand.node.id };
  }
  return undefined;
}

/** 计算上下左右方向键在因果树中的目标节点与自动展开父节点。 */
export function resolveArrowNavTarget(input: {
  readonly key: string;
  readonly nodes: readonly api.ModelTreeNodeItem[];
  readonly selectedNodeId: string;
}): { readonly targetId: string; readonly expandNodeId?: string } | undefined {
  const { key, nodes, selectedNodeId } = input;
  const cur = nodes.find((n) => n.id === selectedNodeId);
  if (!cur) return undefined;
  if (key === 'ArrowLeft') {
    const parent = nodes.find((n) => n.id === cur.parentId);
    return parent ? { targetId: parent.id } : undefined;
  }
  if (key === 'ArrowRight') {
    const kids = nodes.filter((n) => n.parentId === cur.id);
    const first = kids[0];
    if (!first) return undefined;
    return cur.collapsed ? { targetId: first.id, expandNodeId: cur.id } : { targetId: first.id };
  }
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const siblings = nodes.filter((n) => n.parentId === cur.parentId);
    const idx = siblings.findIndex((n) => n.id === cur.id);
    if (idx < 0) return undefined;
    const nextIdx = key === 'ArrowUp' ? idx - 1 : idx + 1;
    const nextNode = siblings[nextIdx];
    return nextNode ? { targetId: nextNode.id } : undefined;
  }
  return undefined;
}

/** 判断当前焦点是否处于文本输入态或存在文本选区（避免拦截原生复制粘贴）。 */
export function isModelTreeShortcutBlocked(): boolean {
  if (typeof document === 'undefined') return true;
  const active = document.activeElement as HTMLElement | null;
  if (active) {
    const tag = active.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) return true;
  }
  if (typeof window !== 'undefined') {
    const sel = window.getSelection()?.toString() ?? '';
    if (sel.trim().length > 0) return true;
  }
  return false;
}

/** 构造画布节点与左侧目录行共用的右键语义菜单项集合。 */
export function buildNodeContextMenuItems(h: NodeContextMenuHandlers): NonNullable<antd.MenuProps['items']> {
  return [
    { key: 'add-child', label: '新增子因 (Ctrl+Enter)', onClick: () => h.onAddChild(h.nodeId) },
    { key: 'add-sibling', label: '新增同级 (Enter)', onClick: () => h.onAddSibling(h.nodeId) },
    { type: 'divider' },
    { key: 'copy', label: '复制子树 (Ctrl+C)', onClick: () => h.onCopySubtree(h.nodeId) },
    { key: 'cut', label: '剪切子树 (Ctrl+X)', disabled: h.isRoot, onClick: () => h.onCutSubtree(h.nodeId) },
    {
      key: 'paste', label: '粘贴为子因 (Ctrl+V)', disabled: !h.hasClipboard,
      onClick: () => h.onPasteSubtree(h.nodeId),
    },
    { type: 'divider' },
    {
      key: 'delete', label: '修剪删除 (Del)', danger: true, disabled: h.isRoot,
      onClick: () => h.onDeleteNode(h.nodeId),
    },
  ];
}


// ======================================= 4. 收集拼图拖拽载荷编解码与类型识别 =======================================

/** 将收集拼图拖拽载荷序列化为 DataTransfer 字符串。 */
export function encodeClipDragPayload(payload: ModelTreeClipDragPayload): string {
  return JSON.stringify({
    clipId: payload.clipId,
    ...(payload.suggestedRole ? { suggestedRole: payload.suggestedRole } : {}),
  });
}

/** 从 DataTransfer 字符串解析并校验收集拼图拖拽载荷。 */
export function decodeClipDragPayload(raw: string): ModelTreeClipDragPayload | undefined {
  if (!raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const rec = parsed as Record<string, unknown>;
    const clipId = typeof rec.clipId === 'string' ? rec.clipId.trim() : '';
    if (!clipId) return undefined;
    const roleRaw = typeof rec.suggestedRole === 'string' ? rec.suggestedRole : '';
    let suggestedRole: api.ModelTreeCausalRole | undefined;
    if (VALID_CAUSAL_ROLES.has(roleRaw)) suggestedRole = roleRaw as api.ModelTreeCausalRole;
    return { clipId, suggestedRole };
  } catch {
    return undefined;
  }
}

/** 判断 HTML5 拖拽事件是否携带模型树收集拼图 MIME 类型。 */
export function hasClipDragType(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  return Array.from(dt.types).includes(CLIP_DND_MIME);
}

/** 从 HTML5 拖拽事件提取收集拼图载荷（非拼图拖拽返回 undefined）。 */
export function readClipDragFromDataTransfer(
  dt: DataTransfer | null | undefined,
): ModelTreeClipDragPayload | undefined {
  if (!dt || !hasClipDragType(dt)) return undefined;
  return decodeClipDragPayload(dt.getData(CLIP_DND_MIME));
}
