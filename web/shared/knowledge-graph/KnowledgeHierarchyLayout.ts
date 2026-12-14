/**
 * 积木 AI 多形态知识图谱与 Obsidian 点状双链思考网布局引擎。
 * 涵盖掌握度标签工具、左→右思维树（tree-lr）、金字塔（pyramid）与星网力导向（star）布局计算。
 */
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/CommonUtils.ts';


// ======================================= 布局常量、标签白名单与图谱数据结构契约 =======================================

export type KnowledgeMasteryLevel = 'mastered' | 'focus' | 'normal';
export type KnowledgeMasteryFilter = 'all' | 'focus' | 'mastered';
export type KnowledgeCanvasLayoutMode = 'tree-lr' | 'pyramid' | 'star';
type KnowledgeDotTier = 'used' | 'traversed' | 'unused';
type KnowledgeDotEdgeKind = 'tag' | 'link';

const CARD_W = 248;
const CARD_H = 152;
const TREE_COL_GAP_X = 90;
const TREE_SIBLING_GAP_Y = 22;
const TREE_ROOT_GAP_Y = 48;
const PYRAMID_CARD_GAP_X = 24;
const PYRAMID_ROW_GAP_Y = 20;
const PYRAMID_BAND_PAD_TOP = 42;
const PYRAMID_BAND_PAD_BOTTOM = 22;
const PYRAMID_BAND_GAP_Y = 28;
const MAX_TREE_DEPTH = 48;
const FORCE_ITERS = 100;
const REPULSE_RANGE = 270;
const REPULSE_K = 92_000;
const MIN_DOT_DIST_X = 186;
const MIN_DOT_DIST_Y = 92;
const MAX_STEP_PX = 16;

const MASTERED_TAGS = new Set<string>(['已掌握', '略读即可', '已会']);
const FOCUS_TAGS = new Set<string>(['需精读', '核心增量', '待补齐', '重点精读']);
const NODE_CATEGORY_FALLBACK: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀', constraint: '强行约束', tool: '工具档案', topic: '核心主题', execution: '执行经验',
};

interface HierarchyInputNode {
  readonly id: string; readonly parentId: string; readonly nodeType: mapTypes.ThinkingNodeType;
  readonly categoryLabel: string; readonly title: string; readonly summary: string;
  readonly tags: readonly string[]; readonly mandatory: boolean; readonly sortOrder: number;
  readonly createdAt: number; readonly updatedAt: number;
}
export interface KnowledgeHierarchyCard {
  readonly id: string; readonly nodeType: mapTypes.ThinkingNodeType; readonly categoryLabel: string;
  readonly title: string; readonly excerpt: string; readonly tags: readonly string[];
  readonly mastery: KnowledgeMasteryLevel; readonly mandatory: boolean; readonly depth: number;
  readonly childCount: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number;
}
interface KnowledgeHierarchyEdge { readonly id: string; readonly source: string; readonly target: string; }
interface KnowledgeHierarchyLayoutResult {
  readonly mode: 'tree-lr' | 'pyramid';
  readonly cards: readonly KnowledgeHierarchyCard[]; readonly edges: readonly KnowledgeHierarchyEdge[];
}
interface KnowledgeToolInvocation {
  readonly orderIndex: number; readonly status: mapTypes.ThinkingCheckStatus; readonly usageKind: string;
  readonly note: string; readonly actor: string; readonly createdAt: number;
}
interface KnowledgeTagStat { readonly tag: string; readonly count: number; }
export interface KnowledgeDotNode {
  readonly id: string; readonly parentId: string; readonly nodeType: mapTypes.ThinkingNodeType;
  readonly categoryLabel: string; readonly title: string; readonly summary: string; readonly tags: readonly string[];
  readonly primaryTag: string; readonly mastery: KnowledgeMasteryLevel; readonly mandatory: boolean;
  readonly sortOrder: number; readonly createdAt: number; readonly updatedAt: number;
  readonly links: readonly string[]; readonly sessionIds: readonly string[]; readonly toolName: string;
  readonly isVirtualTool: boolean; readonly x: number; readonly y: number; readonly tier: KnowledgeDotTier;
  readonly orderIndex: number; readonly usageNote: string; readonly invocations: readonly KnowledgeToolInvocation[];
}
interface KnowledgeDotEdge {
  readonly id: string; readonly source: string; readonly target: string; readonly kind: KnowledgeDotEdgeKind;
}
interface KnowledgeUsageStep {
  readonly nodeId: string; readonly title: string; readonly nodeType: mapTypes.ThinkingNodeType;
  readonly orderIndex: number; readonly usageNote: string;
}
interface KnowledgeDotLayoutResult {
  readonly dots: readonly KnowledgeDotNode[]; readonly edges: readonly KnowledgeDotEdge[];
  readonly allTags: readonly string[]; readonly tagStats: readonly KnowledgeTagStat[];
  readonly usedSequence: readonly KnowledgeUsageStep[];
}
interface TreeSubtree {
  readonly node: HierarchyInputNode; readonly depth: number; readonly children: TreeSubtree[];
  subtreeHeight: number; x: number; y: number;
}
interface SimPt {
  readonly id: string; readonly primaryTag: string; x: number; y: number; dx: number; dy: number;
}


// ======================================= 1. 掌握度标签判定与统计工具 =======================================

/** 根据节点标签判定掌握度等级（mastered / focus / normal）。 */
export function resolveKnowledgeMastery(input: { readonly tags: readonly string[] }): KnowledgeMasteryLevel {
  const cleanTags = formatUtils.normalizeTagList({ raw: input.tags });
  if (cleanTags.some((t) => MASTERED_TAGS.has(t))) return 'mastered';
  if (cleanTags.some((t) => FOCUS_TAGS.has(t))) return 'focus';
  return 'normal';
}

/** 判断指定节点标签是否命中当前掌握度筛选条件。 */
export function matchesMasteryFilter(input: {
  readonly tags: readonly string[]; readonly filter: KnowledgeMasteryFilter;
}): boolean {
  return input.filter === 'all' || resolveKnowledgeMastery({ tags: input.tags }) === input.filter;
}

/** 统计节点集合在全部、需精读增量与已掌握略读各维度的数量。 */
export function countNodesByMastery(input: {
  readonly nodes: ReadonlyArray<{ readonly tags: readonly string[] }>;
}): { readonly all: number; readonly focus: number; readonly mastered: number; readonly normal: number } {
  let focus = 0;
  let mastered = 0;
  let normal = 0;
  for (const item of input.nodes) {
    const level = resolveKnowledgeMastery({ tags: item.tags });
    if (level === 'focus') focus += 1;
    else if (level === 'mastered') mastered += 1;
    else normal += 1;
  }
  return { all: input.nodes.length, focus, mastered, normal };
}


// ======================================= 2. 层级森林构建、思维树（tree-lr）与金字塔（pyramid）排版 =======================================

function extractPlainExcerpt(markdownText: string, maxLength: number): string {
  const raw = markdownText.trim();
  if (!raw) return '';
  const clean = raw
    .replace(/```[\s\S]*?```/gu, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1').replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1').replace(/^\s{0,3}#{1,6}\s+/gmu, '').replace(/^\s*>\s?/gmu, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gmu, '').replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/[*_~]+/gu, '').replace(/\s+/gu, ' ').trim();
  return clean.length <= maxLength ? clean : `${clean.slice(0, maxLength).trimEnd()}…`;
}

function compareHierarchyNodes(a: HierarchyInputNode, b: HierarchyInputNode): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const diff = Math.max(b.updatedAt, b.createdAt) - Math.max(a.updatedAt, a.createdAt);
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

function pushBucket<K, T>(map: Map<K, T[]>, key: K, item: T): void {
  const arr = map.get(key);
  if (arr) arr.push(item);
  else map.set(key, [item]);
}

function buildSafeForest(nodes: readonly HierarchyInputNode[]): readonly TreeSubtree[] {
  const nodeById = new Map(nodes.filter((n) => n.id.length > 0).map((n) => [n.id, n]));
  const candParent = new Map<string, string>();
  for (const n of nodes) {
    const pid = n.parentId.trim();
    if (n.id && pid && pid !== n.id && nodeById.has(pid)) candParent.set(n.id, pid);
  }
  const safeParent = new Map<string, string>();
  for (const n of nodes) {
    const firstPid = candParent.get(n.id);
    if (!firstPid) continue;
    const seen = new Set<string>([n.id]);
    let cur: string | undefined = firstPid;
    let steps = 0;
    while (cur !== undefined && steps < MAX_TREE_DEPTH && !seen.has(cur)) {
      steps += 1;
      seen.add(cur);
      cur = candParent.get(cur);
    }
    if (!(cur !== undefined && seen.has(cur))) safeParent.set(n.id, firstPid);
  }
  const rootNodes: HierarchyInputNode[] = [];
  const kidsByParent = new Map<string, HierarchyInputNode[]>();
  for (const n of nodes) {
    const pid = safeParent.get(n.id);
    if (!pid) rootNodes.push(n);
    else pushBucket(kidsByParent, pid, n);
  }
  rootNodes.sort(compareHierarchyNodes);
  for (const list of kidsByParent.values()) list.sort(compareHierarchyNodes);

  const visited = new Set<string>();
  const buildSubtree = (node: HierarchyInputNode, depth: number): TreeSubtree => {
    visited.add(node.id);
    const children: TreeSubtree[] = [];
    for (const kid of kidsByParent.get(node.id) ?? []) {
      if (!visited.has(kid.id)) children.push(buildSubtree(kid, depth + 1));
    }
    return { node, depth, children, subtreeHeight: CARD_H, x: 0, y: 0 };
  };
  return rootNodes.filter((r) => !visited.has(r.id)).map((r) => buildSubtree(r, 0));
}

function measureSubtreeHeight(sub: TreeSubtree): number {
  if (sub.children.length === 0) { sub.subtreeHeight = CARD_H; return CARD_H; }
  let sum = (sub.children.length - 1) * TREE_SIBLING_GAP_Y;
  for (const child of sub.children) sum += measureSubtreeHeight(child);
  sub.subtreeHeight = Math.max(CARD_H, sum);
  return sub.subtreeHeight;
}

function assignTreeLeftRightCoords(sub: TreeSubtree, topY: number, collect: TreeSubtree[]): void {
  sub.x = sub.depth * (CARD_W + TREE_COL_GAP_X) + CARD_W / 2;
  sub.y = Math.round(topY + sub.subtreeHeight / 2);
  collect.push(sub);
  if (sub.children.length === 0) return;
  let sum = (sub.children.length - 1) * TREE_SIBLING_GAP_Y;
  for (const child of sub.children) sum += child.subtreeHeight;
  let cursorY = topY + (sub.subtreeHeight - sum) / 2;
  for (const child of sub.children) {
    assignTreeLeftRightCoords(child, cursorY, collect);
    cursorY += child.subtreeHeight + TREE_SIBLING_GAP_Y;
  }
}

function finalizeHierarchy(
  placed: readonly TreeSubtree[], mode: 'tree-lr' | 'pyramid',
): KnowledgeHierarchyLayoutResult {
  const cards: KnowledgeHierarchyCard[] = placed.map((s) => ({
    id: s.node.id, nodeType: s.node.nodeType, categoryLabel: s.node.categoryLabel, title: s.node.title,
    excerpt: extractPlainExcerpt(s.node.summary, 96), tags: s.node.tags,
    mastery: resolveKnowledgeMastery({ tags: s.node.tags }), mandatory: s.node.mandatory,
    depth: s.depth, childCount: s.children.length, x: s.x, y: s.y, width: CARD_W, height: CARD_H,
  }));
  const edges: KnowledgeHierarchyEdge[] = placed.flatMap((p) => p.children.map((c) => ({
    id: `h${mode}::${p.node.id}::${c.node.id}`, source: p.node.id, target: c.node.id,
  })));
  return { mode, cards, edges };
}

/** 按指定结构图形模式（tree-lr 左→右思维树 / pyramid 金字塔）计算层级画布坐标与父子连线。 */
export function computeKnowledgeHierarchyLayout(input: {
  readonly nodes: readonly HierarchyInputNode[]; readonly mode: 'tree-lr' | 'pyramid';
}): KnowledgeHierarchyLayoutResult {
  if (input.nodes.length === 0) return { mode: input.mode, cards: [], edges: [] };
  const roots = buildSafeForest(input.nodes);
  if (input.mode === 'tree-lr') {
    const placed: TreeSubtree[] = [];
    let cursorY = 0;
    for (const root of roots) {
      measureSubtreeHeight(root);
      assignTreeLeftRightCoords(root, cursorY, placed);
      cursorY += root.subtreeHeight + TREE_ROOT_GAP_Y;
    }
    return finalizeHierarchy(placed, 'tree-lr');
  }
  const byDepth = new Map<number, TreeSubtree[]>();
  const collectDfs = (sub: TreeSubtree): void => {
    pushBucket(byDepth, sub.depth, sub);
    for (const child of sub.children) collectDfs(child);
  };
  for (const root of roots) collectDfs(root);

  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const placed: TreeSubtree[] = [];
  let cursorY = 0;
  for (const depth of depths) {
    const layerSubs = byDepth.get(depth) ?? [];
    const maxPerRow = [3, 5, 7][depth] ?? 9;
    const rowCount = Math.max(1, Math.ceil(layerSubs.length / maxPerRow));
    const perRow = Math.max(1, Math.ceil(layerSubs.length / rowCount));
    const bandH = PYRAMID_BAND_PAD_TOP + rowCount * CARD_H + Math.max(0, rowCount - 1) * PYRAMID_ROW_GAP_Y
      + PYRAMID_BAND_PAD_BOTTOM;
    for (let r = 0; r < rowCount; r += 1) {
      const rowItems = layerSubs.slice(r * perRow, (r + 1) * perRow);
      const rowW = rowItems.length * CARD_W + Math.max(0, rowItems.length - 1) * PYRAMID_CARD_GAP_X;
      const startX = -rowW / 2 + CARD_W / 2;
      const rowCenterY = cursorY + PYRAMID_BAND_PAD_TOP + r * (CARD_H + PYRAMID_ROW_GAP_Y) + CARD_H / 2;
      rowItems.forEach((item, c) => {
        item.x = Math.round(startX + c * (CARD_W + PYRAMID_CARD_GAP_X));
        item.y = Math.round(rowCenterY);
        placed.push(item);
      });
    }
    cursorY += bandH + PYRAMID_BAND_GAP_Y;
  }
  return finalizeHierarchy(placed, 'pyramid');
}


// ======================================= 3. Obsidian 点状星网力导向排版与当前会话 3 级高亮 =======================================

function collectDotSessionChecks(
  dotId: string, toolName: string, checksByNode: ReadonlyMap<string, readonly mapTypes.ThinkingCheckItem[]>,
): readonly mapTypes.ThinkingCheckItem[] {
  const result: mapTypes.ThinkingCheckItem[] = [];
  const seenIds = new Set<string>();
  const keys = [dotId];
  const cleanTool = toolName.trim();
  if (cleanTool) {
    if (`vtool::${cleanTool}` !== dotId) keys.push(`vtool::${cleanTool}`);
    if (cleanTool !== dotId) keys.push(cleanTool);
  }
  for (const key of keys) {
    for (const chk of checksByNode.get(key) ?? []) {
      if (!seenIds.has(chk.id)) { seenIds.add(chk.id); result.push(chk); }
    }
  }
  result.sort((a, b) => {
    const ao = a.orderIndex > 0 ? a.orderIndex : Number.MAX_SAFE_INTEGER;
    const bo = b.orderIndex > 0 ? b.orderIndex : Number.MAX_SAFE_INTEGER;
    return ao !== bo ? ao - bo : a.createdAt - b.createdAt;
  });
  return result;
}

function addDotEdge(
  edgeMap: Map<string, KnowledgeDotEdge>, validIds: ReadonlySet<string>,
  a: string, b: string, kind: KnowledgeDotEdgeKind,
): void {
  if (a === b || !validIds.has(a) || !validIds.has(b)) return;
  const first = b < a ? b : a;
  const second = b < a ? a : b;
  const key = `${first}::${second}`;
  const old = edgeMap.get(key);
  if (old?.kind === 'link') return;
  if (!old || kind === 'link') edgeMap.set(key, { id: `kb-${kind}::${key}`, source: first, target: second, kind });
}

function stepForceIteration(
  pts: readonly SimPt[], edges: readonly KnowledgeDotEdge[], byId: ReadonlyMap<string, SimPt>,
): void {
  for (const p of pts) { p.dx = -p.x * 0.012; p.dy = -p.y * 0.012; }
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i] as SimPt;
    for (let j = i + 1; j < pts.length; j += 1) {
      const b = pts[j] as SimPt;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let dist = Math.hypot(dx, dy);
      if (dist < 0.01) { dx = Math.cos((i + j + 1) * 2.39996); dy = Math.sin((i + j + 1) * 2.39996); dist = 1; }
      if (dist >= REPULSE_RANGE) continue;
      const f = (REPULSE_K / Math.max(dist * dist, 900)) / dist;
      a.dx -= dx * f; a.dy -= dy * f; b.dx += dx * f; b.dy += dy * f;
    }
  }
  for (const edge of edges) {
    const a = byId.get(edge.source);
    const b = byId.get(edge.target);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.01) continue;
    const ideal = edge.kind === 'link' ? 130 : 155;
    const k = edge.kind === 'link' ? 0.06 : 0.022;
    const pull = ((dist - ideal) * k) / dist;
    a.dx += dx * pull; a.dy += dy * pull; b.dx -= dx * pull; b.dy -= dy * pull;
  }
  for (const p of pts) {
    const mag = Math.hypot(p.dx, p.dy);
    if (mag <= 0.01) continue;
    const s = Math.min(mag, MAX_STEP_PX) / mag;
    p.x += p.dx * s; p.y += p.dy * s;
  }
}

function relaxEllipseOverlapPass(pts: readonly SimPt[]): void {
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i] as SimPt;
    for (let j = i + 1; j < pts.length; j += 1) {
      const b = pts[j] as SimPt;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      if (Math.hypot(dx, dy) < 0.01) { dx = 18; dy = 9; }
      const nx = dx / MIN_DOT_DIST_X;
      const ny = dy / MIN_DOT_DIST_Y;
      const eDist = Math.hypot(nx, ny);
      if (eDist >= 1) continue;
      const factor = ((1 - eDist) * 0.54) / Math.max(eDist, 0.05);
      const pushX = nx * factor * MIN_DOT_DIST_X;
      const pushY = ny * factor * MIN_DOT_DIST_Y;
      a.x -= pushX; a.y -= pushY; b.x += pushX; b.y += pushY;
    }
  }
}

function runStarLayout(pts: readonly SimPt[], edges: readonly KnowledgeDotEdge[]): void {
  const groups = new Map<string, SimPt[]>();
  for (const pt of pts) pushBucket(groups, pt.primaryTag, pt);
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  const ringR = Math.max(240, keys.length * 76);
  for (let g = 0; g < keys.length; g += 1) {
    const members = groups.get(keys[g] as string) ?? [];
    const gAng = -Math.PI / 2 + (g / Math.max(1, keys.length)) * 2 * Math.PI;
    const cx = keys.length > 1 ? Math.cos(gAng) * ringR : 0;
    const cy = keys.length > 1 ? Math.sin(gAng) * ringR : 0;
    const subR = Math.max(76, Math.sqrt(members.length) * 54);
    for (let m = 0; m < members.length; m += 1) {
      const p = members[m] as SimPt;
      const mAng = -Math.PI / 2 + (m / Math.max(1, members.length)) * 2 * Math.PI + g * 0.35;
      const offR = members.length === 1 ? 0 : subR;
      p.x = cx + Math.cos(mAng) * offR;
      p.y = cy + Math.sin(mAng) * offR;
    }
  }
  const byId = new Map<string, SimPt>(pts.map((p) => [p.id, p]));
  for (let r = 0; r < FORCE_ITERS; r += 1) stepForceIteration(pts, edges, byId);
  for (let pass = 0; pass < 14; pass += 1) relaxEllipseOverlapPass(pts);
}

function resolveSessionTier(
  sessionIds: readonly string[], activeSessionId: string, nodeChecks: readonly mapTypes.ThinkingCheckItem[],
): { readonly tier: KnowledgeDotTier; readonly explicitOrder: number; readonly usageNote: string } {
  if (!activeSessionId) return { tier: 'unused', explicitOrder: 0, usageNote: '' };
  const used = nodeChecks.filter((c) => c.status === 'used' || c.status === 'followed');
  if (used.length > 0 || sessionIds.includes(activeSessionId)) {
    const orders = used.map((c) => c.orderIndex).filter((o) => o > 0);
    const explicitOrder = orders.length > 0 ? Math.min(...orders) : 0;
    const usageNote = used.find((c) => c.note.trim())?.note.trim() ?? '';
    return { tier: 'used', explicitOrder, usageNote };
  }
  const traversed = nodeChecks.filter((c) => c.status === 'traversed' || c.status === 'waived');
  if (traversed.length > 0) {
    return { tier: 'traversed', explicitOrder: 0, usageNote: traversed.find((c) => c.note.trim())?.note.trim() ?? '' };
  }
  return { tier: 'unused', explicitOrder: 0, usageNote: '' };
}

/** 计算 Obsidian 点状思考网图谱的确定性星网坐标、无向双链边与会话 3 级高亮序列。 */
export function computeKnowledgeDotLayout(input: {
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[]; readonly tools: readonly types.ToolCatalogEntry[];
  readonly checks: readonly mapTypes.ThinkingCheckItem[]; readonly activeSessionId: string;
  readonly savedPositions: Readonly<Record<string, mapTypes.MapPosition>>;
}): KnowledgeDotLayoutResult {
  const hasActiveSession = input.activeSessionId.trim().length > 0;
  const checksByNode = new Map<string, mapTypes.ThinkingCheckItem[]>();
  for (const chk of input.checks) {
    if (hasActiveSession && chk.sessionId === input.activeSessionId) pushBucket(checksByNode, chk.nodeId, chk);
  }
  const documentedTools = new Set<string>();
  const rawList: Array<Omit<KnowledgeDotNode, 'x' | 'y' | 'tier' | 'orderIndex' | 'usageNote' | 'invocations'>> = [];
  const sortedNodes = [...input.thinkingNodes].sort(
    (a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id)),
  );
  for (const n of sortedNodes) {
    if (n.toolName.trim()) documentedTools.add(n.toolName.trim());
    if (n.nodeType === 'tool' && n.title.trim()) documentedTools.add(n.title.trim());
    const skipTool = hasActiveSession && n.nodeType === 'tool' && !n.sessionIds.includes(input.activeSessionId)
      && collectDotSessionChecks(n.id, n.toolName, checksByNode).length === 0;
    if (skipTool) continue;
    const tags = formatUtils.normalizeTagList({ raw: n.tags });
    const primaryTag = tags[0] || (n.nodeType === 'tool' ? '工具' : '未分类');
    const categoryLabel = n.category?.trim() || NODE_CATEGORY_FALLBACK[n.nodeType];
    rawList.push({
      id: n.id, parentId: n.parentId.trim(), nodeType: n.nodeType, categoryLabel, title: n.title.trim(),
      summary: n.summary.trim(), tags, primaryTag, mastery: resolveKnowledgeMastery({ tags }),
      mandatory: n.mandatory, sortOrder: n.sortOrder, createdAt: n.createdAt, updatedAt: n.updatedAt,
      links: n.links, sessionIds: n.sessionIds, toolName: n.toolName.trim(), isVirtualTool: false,
    });
  }
  for (const tool of input.tools) {
    const name = tool.name.trim();
    if (!name || documentedTools.has(name)) continue;
    const vId = `vtool::${name}`;
    const hasToolChecks = (checksByNode.get(vId)?.length ?? 0) > 0 || (checksByNode.get(name)?.length ?? 0) > 0;
    if (hasActiveSession && !hasToolChecks) continue;
    const vTags = formatUtils.normalizeTagList({ raw: ['工具', tool.owner] });
    rawList.push({
      id: vId, parentId: '', nodeType: 'tool', categoryLabel: '工具档案', title: name,
      summary: tool.description.trim(), tags: vTags, primaryTag: '工具',
      mastery: resolveKnowledgeMastery({ tags: vTags }), mandatory: false, sortOrder: 999,
      createdAt: 0, updatedAt: 0, links: [], sessionIds: [], toolName: name, isVirtualTool: true,
    });
  }
  const validIds = new Set<string>(rawList.map((d) => d.id));
  const edgeMap = new Map<string, KnowledgeDotEdge>();
  for (const n of sortedNodes) {
    for (const lid of n.links) addDotEdge(edgeMap, validIds, n.id, lid, 'link');
    if (n.parentId.trim()) addDotEdge(edgeMap, validIds, n.id, n.parentId.trim(), 'link');
  }
  const tagCounts = new Map<string, number>();
  const dotsByTag = new Map<string, string[]>();
  for (const dot of rawList) {
    for (const tag of dot.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      if (tag !== '工具' && tag !== '未分类') pushBucket(dotsByTag, tag, dot.id);
    }
  }
  for (const b of dotsByTag.values()) {
    for (let i = 1; i < b.length; i += 1) addDotEdge(edgeMap, validIds, b[i - 1] as string, b[i] as string, 'tag');
  }
  const allTags = [...tagCounts.keys()].sort((a, b) => {
    const diff = (tagCounts.get(b) ?? 0) - (tagCounts.get(a) ?? 0);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const tagStats: KnowledgeTagStat[] = allTags.map((tag) => ({ tag, count: tagCounts.get(tag) ?? 0 }));
  const edges = [...edgeMap.values()];
  const pts: SimPt[] = rawList.map((d) => ({ id: d.id, primaryTag: d.primaryTag, x: 0, y: 0, dx: 0, dy: 0 }));
  runStarLayout(pts, edges);

  const reserved = new Set<number>();
  const resolvedChecksList = rawList.map((dot) => collectDotSessionChecks(dot.id, dot.toolName, checksByNode));
  const tierInfos = rawList.map((dot, idx) => {
    const info = resolveSessionTier(dot.sessionIds, input.activeSessionId, resolvedChecksList[idx] ?? []);
    if (info.tier === 'used' && info.explicitOrder > 0) reserved.add(info.explicitOrder);
    return info;
  });
  let autoCursor = 1;
  const usedSequence: KnowledgeUsageStep[] = [];
  const dots = rawList.map((dot, idx) => {
    const nodeChecks = resolvedChecksList[idx] ?? [];
    const tierInfo = tierInfos[idx] ?? { tier: 'unused' as const, explicitOrder: 0, usageNote: '' };
    let finalOrder = 0;
    if (tierInfo.tier === 'used') {
      if (tierInfo.explicitOrder > 0) {
        finalOrder = tierInfo.explicitOrder;
      } else {
        while (reserved.has(autoCursor)) autoCursor += 1;
        finalOrder = autoCursor;
        reserved.add(autoCursor);
        autoCursor += 1;
      }
      usedSequence.push({
        nodeId: dot.id, title: dot.title, nodeType: dot.nodeType, orderIndex: finalOrder, usageNote: tierInfo.usageNote,
      });
    }
    const invocations: KnowledgeToolInvocation[] = nodeChecks.map((chk) => ({
      orderIndex: chk.orderIndex, status: chk.status, usageKind: chk.usageKind,
      note: chk.note.trim(), actor: chk.actor, createdAt: chk.createdAt,
    }));
    const simPt = pts[idx] as SimPt;
    const saved = input.savedPositions[dot.id];
    const hasSaved = saved !== undefined && Number.isFinite(saved.x) && Number.isFinite(saved.y);
    return {
      ...dot, x: Math.round(hasSaved ? saved.x : simPt.x), y: Math.round(hasSaved ? saved.y : simPt.y),
      tier: tierInfo.tier, orderIndex: finalOrder, usageNote: tierInfo.usageNote, invocations,
    };
  });
  usedSequence.sort((a, b) => a.orderIndex - b.orderIndex);
  return { dots, edges, allTags, tagStats, usedSequence };
}
