/**
 * 积木 AI 「工作清单 / 工作台」父子树形结构与筛选祖先保留纯函数模块（ChecklistTreeHelper）：
 * 1. 基于 items[].parentId 构建支持任意多级嵌套的工作清单树，自动断开环路并将孤儿 parentId 优雅升为根项；
 * 2. 精确计算每个父任务的直属及全后代子任务完成进度（subtaskTotal / subtaskDone / directTotal / directDone）；
 * 3. 在关键词、标签交/并集或状态筛选命中子任务时，自动向上保留其完整祖先链以清晰定位树形上下文；
 * 4. 调用方：ChecklistView.tsx、ChecklistSubtaskSection.tsx、web/mobile/views/checklist/*。
 */
import type { ChecklistItem, ChecklistStatusFilter } from '../../types/DomainTypes.ts';
import { filterChecklistItems } from './ChecklistHelpers.ts';

//==========================================================
// 1. 树形防环常量与数据结构契约
//==========================================================

/** 父子祖先回溯与环路检测最大深度守卫。 */
const MAX_TREE_DEPTH_GUARD = 64;
/** 叶子任务的零值子任务进度统计复用常量。 */
const EMPTY_STATS: ChecklistSubtaskStats = { directTotal: 0, directDone: 0, subtaskTotal: 0, subtaskDone: 0 };

/** 单个父任务关联的子任务完成进度统计结构。 */
export interface ChecklistSubtaskStats {
  /** 直属子任务总数。 */
  readonly directTotal: number;
  /** 已完成的直属子任务数量。 */
  readonly directDone: number;
  /** 含所有层级后代在内的子任务总数。 */
  readonly subtaskTotal: number;
  /** 含所有层级后代在内的已完成子任务数量。 */
  readonly subtaskDone: number;
}

/** 工作清单中间树形卡片流单行渲染元数据。 */
export interface ChecklistTreeRow {
  /** 当前行对应的工作清单任务对象。 */
  readonly item: ChecklistItem;
  /** 当前任务在父子树中的缩进深度（根任务为 0）。 */
  readonly depth: number;
  /** 当前任务是否挂载在有效父任务之下。 */
  readonly hasParent: boolean;
  /** 当前任务是否存在下级子任务。 */
  readonly hasChildren: boolean;
  /** 当前任务在树视图中是否处于折叠收起态。 */
  readonly isCollapsed: boolean;
  /** 当前任务是否为其父级下最后一个可见子节点。 */
  readonly isLastChild: boolean;
  /** 各祖先层级是否需要继续绘制垂直树形连线。 */
  readonly guideContinues: readonly boolean[];
  /** 当前任务的直属与全后代子任务进度统计。 */
  readonly stats: ChecklistSubtaskStats;
  /** 在筛选状态下当前任务是否直接命中筛选条件。 */
  readonly isDirectMatch: boolean;
}


//==========================================================
// 2. 防环父映射与递归子任务进度统计
//==========================================================

/** 构建带环路检测的安全「子任务 ID -> 父任务 ID」映射（孤儿与自引用自动忽略以升为根项）。 */
function buildSafeParentMap(items: readonly ChecklistItem[]) {
  // 1. 建立任务 ID 索引、原始顺序映射及初步候选父关系
  const itemById = new Map<string, ChecklistItem>();
  const orderById = new Map<string, number>();
  items.forEach((it, idx) => { if (it.id.length > 0) { itemById.set(it.id, it); orderById.set(it.id, idx); } });

  const cand = new Map<string, string>();
  for (const it of items) {
    const pId = it.parentId?.trim() ?? '';
    if (it.id.length > 0 && pId.length > 0 && pId !== it.id && itemById.has(pId)) cand.set(it.id, pId);
  }


  // 2. 沿候选父链向上探查环路，仅保留无环的有效父级映射
  const parentById = new Map<string, string>();
  for (const [id, first] of cand.entries()) {
    const seen = new Set<string>([id]);
    let cur: string | undefined = first;
    for (let s = 0; cur !== undefined && s < MAX_TREE_DEPTH_GUARD && !seen.has(cur); s += 1) {
      seen.add(cur); cur = cand.get(cur);
    }
    if (cur === undefined || !seen.has(cur)) parentById.set(id, first);
  }
  return { itemById, orderById, parentById };
}

/** 递归统计全量树中每个父任务的直属与后代子任务进度。 */
export function computeChecklistStatsMap(input: {
  readonly items: readonly ChecklistItem[]; readonly parentById?: ReadonlyMap<string, string>;
}): ReadonlyMap<string, ChecklistSubtaskStats> {
  // 1. 构建安全父子邻接桶
  const parentMap = input.parentById ?? buildSafeParentMap(input.items).parentById;
  const kidsMap = new Map<string, ChecklistItem[]>();
  for (const it of input.items) {
    const pId = parentMap.get(it.id);
    if (pId !== undefined) kidsMap.set(pId, [...(kidsMap.get(pId) ?? []), it]);
  }


  // 2. 带记忆化与防环保护递归汇总每个任务的直属/全后代完成数
  const cache = new Map<string, ChecklistSubtaskStats>();
  const visiting = new Set<string>();
  const calc = (id: string): ChecklistSubtaskStats => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    if (visiting.has(id)) return EMPTY_STATS;
    const kids = kidsMap.get(id);
    if (kids === undefined || kids.length === 0) { cache.set(id, EMPTY_STATS); return EMPTY_STATS; }
    visiting.add(id);
    let directDone = 0; let subtaskTotal = 0; let subtaskDone = 0;
    for (const kid of kids) {
      if (kid.done) { directDone += 1; subtaskDone += 1; }
      const sub = calc(kid.id);
      subtaskTotal += 1 + sub.subtaskTotal;
      subtaskDone += sub.subtaskDone;
    }
    const res: ChecklistSubtaskStats = { directTotal: kids.length, directDone, subtaskTotal, subtaskDone };
    visiting.delete(id);
    cache.set(id, res);
    return res;
  };
  for (const it of input.items) calc(it.id);
  return cache;
}


//==========================================================
// 3. 筛选树形展开与祖先链提取
//==========================================================

/** 构建工作清单树形扁平渲染行列表（按状态/标签/关键词筛选并自动保留命中子任务的完整祖先链）。 */
export function buildChecklistTreeRows(input: {
  readonly items: readonly ChecklistItem[]; readonly statusFilter: ChecklistStatusFilter;
  readonly selectedTags: readonly string[]; readonly tagMatchMode?: 'and' | 'or';
  readonly searchKeyword: string; readonly collapsedIds: ReadonlySet<string>;
}): readonly ChecklistTreeRow[] {
  // 1. 过滤直接命中项并计算全量进度映射
  if (input.items.length === 0) return [];
  const { orderById, parentById } = buildSafeParentMap(input.items);
  const statsById = computeChecklistStatsMap({ items: input.items, parentById });
  const directMatches = filterChecklistItems(input);
  if (directMatches.length === 0) return [];


  // 2. 从命中项向上补齐祖先链并按原序分桶排序根节点与子节点
  const directIds = new Set(directMatches.map((it) => it.id));
  const keptIds = new Set<string>();
  for (const hit of directMatches) {
    let cur: string | undefined = hit.id;
    for (let s = 0; cur !== undefined && s < MAX_TREE_DEPTH_GUARD && !keptIds.has(cur); s += 1) {
      keptIds.add(cur);
      cur = parentById.get(cur);
    }
  }
  const visKids = new Map<string, ChecklistItem[]>();
  const visRoots: ChecklistItem[] = [];
  for (const it of input.items) {
    if (!keptIds.has(it.id)) continue;
    const pId = parentById.get(it.id);
    if (pId !== undefined && keptIds.has(pId)) visKids.set(pId, [...(visKids.get(pId) ?? []), it]);
    else visRoots.push(it);
  }
  const byOrd = (a: ChecklistItem, b: ChecklistItem) => (orderById.get(a.id) ?? 0) - (orderById.get(b.id) ?? 0);
  visRoots.sort(byOrd);
  for (const kids of visKids.values()) kids.sort(byOrd);


  // 3. 深度优先遍历输出带缩进连接线元数据的扁平树形行
  const forceExpand = input.searchKeyword.trim().length > 0 || input.selectedTags.length > 0;
  const rows: ChecklistTreeRow[] = [];
  const visited = new Set<string>();
  const visit = (cur: ChecklistItem, depth: number, isLast: boolean, guides: readonly boolean[]): void => {
    if (visited.has(cur.id)) return;
    visited.add(cur.id);
    const kids = visKids.get(cur.id) ?? [];
    const isCollapsed = kids.length > 0 && !forceExpand && input.collapsedIds.has(cur.id);
    rows.push({
      item: cur, depth, hasParent: depth > 0, hasChildren: kids.length > 0, isCollapsed, isLastChild: isLast,
      guideContinues: guides, stats: statsById.get(cur.id) ?? EMPTY_STATS, isDirectMatch: directIds.has(cur.id),
    });
    if (kids.length === 0 || isCollapsed) return;
    const nextGuides = depth > 0 ? [...guides, !isLast] : guides;
    kids.forEach((child, idx) => visit(child, depth + 1, idx === kids.length - 1, nextGuides));
  };
  visRoots.forEach((root, idx) => visit(root, 0, idx === visRoots.length - 1, []));
  return rows;
}

/** 提取目标任务从顶层根任务到直接父任务的有序祖先链（供详情面板面包屑跳转使用）。 */
export function getChecklistAncestors(input: {
  readonly items: readonly ChecklistItem[]; readonly targetId: string;
}): readonly ChecklistItem[] {
  const { itemById, parentById } = buildSafeParentMap(input.items);
  const chain: ChecklistItem[] = [];
  const seen = new Set<string>([input.targetId]);
  let cur = parentById.get(input.targetId);
  for (let s = 0; cur !== undefined && s < MAX_TREE_DEPTH_GUARD && !seen.has(cur); s += 1) {
    seen.add(cur);
    const p = itemById.get(cur);
    if (p === undefined) break;
    chain.push(p);
    cur = parentById.get(cur);
  }
  return chain.reverse();
}

/** 兼容移动端统计函数别名。 */
export const buildChecklistStatsMap = computeChecklistStatsMap;

/** 兼容移动端祖先链提取别名（参数名 itemId 转发至 getChecklistAncestors）。 */
export function buildChecklistAncestorChain(input: {
  readonly items: readonly ChecklistItem[]; readonly itemId: string;
}): readonly ChecklistItem[] {
  return getChecklistAncestors({ items: input.items, targetId: input.itemId });
}
