/**
 * 积木 AI 多形态知识图谱与 Obsidian 点状双链思考网布局引擎。
 * 1. 掌握度工具：导出标签掌握度识别（`mastered` / `focus` / `normal`）与筛选计数纯函数，供卡片墙、子内容与画布共用。
 * 2. 层级排版：实现左→右思维树（`tree-lr`）与自上而下金字塔（`pyramid`）确定性层级坐标计算（供 `@xyflow/react` 消费）。
 * 3. 星网布局：实现 Obsidian 点状双链力导向布局（`computeKnowledgeDotLayout`）与当前会话 3 级高亮（`used`/`traversed`/`unused`）。
 * 4. 调用方：`web/shared/knowledge-graph/KnowledgeDotCanvas.tsx`、`KnowledgeMasteryWidgets.tsx` 及知识库视图。
 */
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/CommonUtils.ts';

//==========================================================
// 布局常量、标签白名单与图谱数据结构契约
//==========================================================

/** 知识条目掌握度枚举（已掌握略读 / 重点精读增量 / 普通）。 */
export type KnowledgeMasteryLevel = 'mastered' | 'focus' | 'normal';

/** 掌握度一键筛选状态枚举。 */
export type KnowledgeMasteryFilter = 'all' | 'focus' | 'mastered';

/** 知识画布结构图形模式枚举（左→右思维树 / 金字塔 / 星网双链）。 */
export type KnowledgeCanvasLayoutMode = 'tree-lr' | 'pyramid' | 'star';

/** 知识图谱圆点对当前激活会话的 3 级高亮状态。 */
export type KnowledgeDotTier = 'used' | 'traversed' | 'unused';

/** 知识图谱无向连线语义类别（显式双链 / 同标签聚簇连线）。 */
export type KnowledgeDotEdgeKind = 'tag' | 'link';

/** 树与金字塔卡片尺寸、间距与星网力导向迭代常量。 */
export const HIERARCHY_CARD_WIDTH = 248;
export const HIERARCHY_CARD_HEIGHT = 152;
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

/** 约定代表「已掌握/略读」与「需精读/增量」的语义标签集合，以及节点类别兜底分类名。 */
const MASTERED_TAGS = new Set<string>(['已掌握', '略读即可', '已会']);
const FOCUS_TAGS = new Set<string>(['需精读', '核心增量', '待补齐', '重点精读']);
const NODE_CATEGORY_FALLBACK: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀', constraint: '强行约束', tool: '工具档案', topic: '核心主题', execution: '执行经验',
};

/** 层级布局输入节点最小契约（兼容 KnowledgeDotNode 与 ThinkingNodeItem）。 */
export interface HierarchyInputNode {
  readonly id: string;                          /** 节点唯一 ID */
  readonly parentId: string;                    /** 父节点 ID（根节点为空串） */
  readonly nodeType: mapTypes.ThinkingNodeType; /** 节点语义类别 */
  readonly categoryLabel: string;               /** 展示用分类名称 */
  readonly title: string;                       /** 节点标题 */
  readonly summary: string;                     /** 节点正文 Markdown 或摘要 */
  readonly tags: readonly string[];             /** 语义标签列表 */
  readonly mandatory: boolean;                  /** 是否为强行约束 */
  readonly sortOrder: number;                   /** 同级排序权重 */
  readonly createdAt: number;                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                   /** 更新毫秒时间戳 */
}

/** 层级画布单张思维卡片几何与渲染描述。 */
export interface KnowledgeHierarchyCard {
  readonly id: string;                          /** 节点唯一 ID */
  readonly nodeType: mapTypes.ThinkingNodeType; /** 节点语义类别 */
  readonly categoryLabel: string;               /** 展示分类名称 */
  readonly title: string;                       /** 节点标题 */
  readonly excerpt: string;                     /** 纯文本 2 行摘要 */
  readonly tags: readonly string[];             /** 语义标签列表 */
  readonly mastery: KnowledgeMasteryLevel;      /** 判定后的掌握度级别 */
  readonly mandatory: boolean;                  /** 是否强行约束 */
  readonly depth: number;                       /** 树深度（顶层为 0） */
  readonly childCount: number;                  /** 可见直属子项数量 */
  readonly x: number;                           /** 卡片中心横坐标 */
  readonly y: number;                           /** 卡片中心纵坐标 */
  readonly width: number;                       /** 卡片宽度 */
  readonly height: number;                      /** 卡片高度 */
}

/** 层级画布父子连线描述。 */
export interface KnowledgeHierarchyEdge {
  readonly id: string;     /** 连线唯一标识 */
  readonly source: string; /** 父节点 ID */
  readonly target: string; /** 子节点 ID */
}

/** 左→右思维树与金字塔统一布局输出结果。 */
export interface KnowledgeHierarchyLayoutResult {
  readonly mode: 'tree-lr' | 'pyramid';              /** 当前层级图形模式 */
  readonly cards: readonly KnowledgeHierarchyCard[]; /** 全部可渲染层级卡片 */
  readonly edges: readonly KnowledgeHierarchyEdge[]; /** 全部父子连接线 */
}

/** 工具节点在当前激活会话内的单次调用明细记录。 */
export interface KnowledgeToolInvocation {
  readonly orderIndex: number;                   /** 会话内步骤顺序号（未指定为 0） */
  readonly status: mapTypes.ThinkingCheckStatus; /** 本次调用登记状态 */
  readonly usageKind: string;                    /** 用途分类标识 */
  readonly note: string;                         /** 本次如何被调用或参数意图说明 */
  readonly actor: string;                        /** 调用登记执行方 */
  readonly createdAt: number;                    /** 登记毫秒时间戳 */
}

/** 知识节点标签与关联节点数量统计条目。 */
export interface KnowledgeTagStat {
  readonly tag: string;   /** 归一化标签名称 */
  readonly count: number; /** 包含该标签的圆点数量 */
}

/** 布局完成后的单个知识库或工具圆点描述。 */
export interface KnowledgeDotNode {
  readonly id: string;                                    /** 节点唯一 ID（tg_... 或 vtool::名称） */
  readonly parentId: string;                              /** 父节点 ID（根节点为空串） */
  readonly nodeType: mapTypes.ThinkingNodeType;           /** 节点语义类别 */
  readonly categoryLabel: string;                         /** 展示分类名称 */
  readonly title: string;                                 /** 节点标题 */
  readonly summary: string;                               /** 节点正文摘要或工具说明 */
  readonly tags: readonly string[];                       /** 语义标签列表 */
  readonly primaryTag: string;                            /** 主聚类标签 */
  readonly mastery: KnowledgeMasteryLevel;                /** 掌握度标识级别 */
  readonly mandatory: boolean;                            /** 是否强行约束 */
  readonly sortOrder: number;                             /** 同级排序权重 */
  readonly createdAt: number;                             /** 创建毫秒时间戳 */
  readonly updatedAt: number;                             /** 更新毫秒时间戳 */
  readonly links: readonly string[];                      /** 显式双向关联节点 ID 列表 */
  readonly sessionIds: readonly string[];                 /** 历史关联会话 ID 列表 */
  readonly toolName: string;                              /** 对应工具目录名称 */
  readonly isVirtualTool: boolean;                        /** 是否为未建档虚拟工具节点 */
  readonly x: number;                                     /** 世界横坐标 */
  readonly y: number;                                     /** 世界纵坐标 */
  readonly tier: KnowledgeDotTier;                        /** 当前会话 3 级高亮状态 */
  readonly orderIndex: number;                            /** 会话内命中顺序号（1,2,3...） */
  readonly usageNote: string;                             /** 本会话用法启发或弃用原因说明 */
  readonly invocations: readonly KnowledgeToolInvocation[]; /** 本会话调用明细数组 */
}

/** 知识图谱中的无向去重连线数据。 */
export interface KnowledgeDotEdge {
  readonly id: string;                 /** 连线唯一标识 */
  readonly source: string;             /** 端点 A 节点 ID */
  readonly target: string;             /** 端点 B 节点 ID */
  readonly kind: KnowledgeDotEdgeKind; /** 连线语义（link 双链 / tag 标签连线） */
}

/** 命中知识节点单步序列数据。 */
export interface KnowledgeUsageStep {
  readonly nodeId: string;                      /** 目标圆点 ID */
  readonly title: string;                       /** 圆点展示标题 */
  readonly nodeType: mapTypes.ThinkingNodeType; /** 节点类别 */
  readonly orderIndex: number;                  /** 顺序号（1, 2, 3...） */
  readonly usageNote: string;                   /** 用法或启发简短说明 */
}

/** 知识库星网布局计算输出结果。 */
export interface KnowledgeDotLayoutResult {
  readonly dots: readonly KnowledgeDotNode[];           /** 全部可渲染知识圆点 */
  readonly edges: readonly KnowledgeDotEdge[];          /** 全部无向双链与标签连线 */
  readonly allTags: readonly string[];                  /** 去重标签列表 */
  readonly tagStats: readonly KnowledgeTagStat[];       /** 按频次降序排列的标签统计列表 */
  readonly usedSequence: readonly KnowledgeUsageStep[]; /** 1 -> 2 -> 3 命中芯片序列 */
}

/** 内部层级树计算结构。 */
interface TreeSubtree {
  readonly node: HierarchyInputNode; /** 原始节点数据 */
  readonly depth: number;            /** 当前层级深度 */
  readonly children: TreeSubtree[];  /** 直接子树列表 */
  subtreeHeight: number;             /** 子树垂直占用高度 */
  x: number;                         /** 卡片中心横坐标 */
  y: number;                         /** 卡片中心纵坐标 */
}

/** 内部力导向仿真质点。 */
interface SimPt {
  readonly id: string;         /** 节点唯一 ID */
  readonly primaryTag: string; /** 主聚类标签 */
  x: number;                   /** 横坐标 */
  y: number;                   /** 纵坐标 */
  dx: number;                  /** 横向合力增量 */
  dy: number;                  /** 纵向合力增量 */
}

//==========================================================
// 1. 掌握度标签判定与统计工具
//==========================================================

/**
 * 根据节点标签判定掌握度等级（mastered / focus / normal）。
 * @param input 包含节点标签数组的参数对象。
 * @returns 掌握度级别。
 */
export function resolveKnowledgeMastery(input: {
  readonly tags: readonly string[]; /** 节点标签列表 */
}): KnowledgeMasteryLevel {
  const cleanTags = formatUtils.normalizeTagList({ raw: input.tags });
  for (const tag of cleanTags) {
    if (MASTERED_TAGS.has(tag)) return 'mastered';
  }
  for (const tag of cleanTags) {
    if (FOCUS_TAGS.has(tag)) return 'focus';
  }
  return 'normal';
}

/**
 * 判断指定节点标签是否命中当前掌握度筛选条件。
 * @param input 节点标签列表与当前筛选条件。
 * @returns 命中返回 true。
 */
export function matchesMasteryFilter(input: {
  readonly tags: readonly string[];      /** 节点标签列表 */
  readonly filter: KnowledgeMasteryFilter; /** 当前筛选条件 */
}): boolean {
  if (input.filter === 'all') return true;
  return resolveKnowledgeMastery({ tags: input.tags }) === input.filter;
}

/**
 * 统计节点集合在全部、需精读增量与已掌握略读各维度的数量。
 * @param input 包含节点列表的参数对象。
 * @returns 各掌握度维度计数。
 */
export function countNodesByMastery(input: {
  readonly nodes: ReadonlyArray<{
    readonly tags: readonly string[]; /** 节点标签列表 */
  }>; /** 待统计节点数组 */
}): {
  readonly all: number;      /** 全部总数 */
  readonly focus: number;    /** 需精读数 */
  readonly mastered: number; /** 已掌握数 */
  readonly normal: number;   /** 普通项数 */
} {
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

//==========================================================
// 2. 层级森林构建、思维树（tree-lr）与金字塔（pyramid）排版
//==========================================================

/**
 * 将 Markdown 正文剥离格式符号提炼简洁纯文本摘要。
 * @param markdownText 原始 Markdown 正文。
 * @param maxLength 最大展示字符数。
 * @returns 纯文本摘要。
 */
function extractPlainExcerpt(markdownText: string, maxLength: number): string {
  const raw = markdownText.trim();
  if (raw.length === 0) return '';
  const clean = raw
    .replace(/```[\s\S]*?```/gu, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*>\s?/gmu, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gmu, '')
    .replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return clean.length <= maxLength ? clean : `${clean.slice(0, maxLength).trimEnd()}…`;
}

/**
 * 比较同层节点的稳定展示顺序（sortOrder 升序 -> 最新更新倒序 -> ID）。
 * @param a 节点 A。
 * @param b 节点 B。
 * @returns 排序比较值。
 */
function compareHierarchyNodes(a: HierarchyInputNode, b: HierarchyInputNode): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const diff = Math.max(b.updatedAt, b.createdAt) - Math.max(a.updatedAt, a.createdAt);
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

/**
 * 构建带环路防护的层级森林结构。
 * @param nodes 扁平输入节点列表。
 * @returns 顶层子树根节点数组。
 */
function buildSafeForest(nodes: readonly HierarchyInputNode[]): readonly TreeSubtree[] {
  // 1. 建立节点 ID 索引并筛选有效父节点指针
  const nodeById = new Map<string, HierarchyInputNode>();
  for (const node of nodes) {
    if (node.id.length > 0) nodeById.set(node.id, node);
  }
  const candParent = new Map<string, string>();
  for (const node of nodes) {
    const pid = node.parentId.trim();
    if (node.id.length > 0 && pid.length > 0 && pid !== node.id && nodeById.has(pid)) candParent.set(node.id, pid);
  }


  // 2. 沿父链上溯做环路检测，切断环形 parentId 防止无限递归
  const safeParent = new Map<string, string>();
  for (const node of nodes) {
    const firstPid = candParent.get(node.id);
    if (firstPid === undefined) continue;
    const seen = new Set<string>([node.id]);
    let cur: string | undefined = firstPid;
    let steps = 0;
    while (cur !== undefined && steps < MAX_TREE_DEPTH && !seen.has(cur)) {
      steps += 1;
      seen.add(cur);
      cur = candParent.get(cur);
    }
    const hasCycle = cur !== undefined && seen.has(cur);
    if (!hasCycle) safeParent.set(node.id, firstPid);
  }


  // 3. 分组排序根节点与子节点列表并递归装配无环森林
  const rootNodes: HierarchyInputNode[] = [];
  const kidsByParent = new Map<string, HierarchyInputNode[]>();
  for (const node of nodes) {
    const pid = safeParent.get(node.id);
    if (pid === undefined) {
      rootNodes.push(node);
      continue;
    }
    let list = kidsByParent.get(pid);
    if (list === undefined) {
      list = [];
      kidsByParent.set(pid, list);
    }
    list.push(node);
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
    return { node, depth, children, subtreeHeight: HIERARCHY_CARD_HEIGHT, x: 0, y: 0 };
  };

  const roots: TreeSubtree[] = [];
  for (const rootNode of rootNodes) {
    if (!visited.has(rootNode.id)) roots.push(buildSubtree(rootNode, 0));
  }
  return roots;
}

/**
 * 递归计算单棵子树在左→右布局下所需的垂直高度。
 * @param subtree 目标子树。
 * @returns 子树高度像素值。
 */
function measureSubtreeHeight(subtree: TreeSubtree): number {
  if (subtree.children.length === 0) {
    subtree.subtreeHeight = HIERARCHY_CARD_HEIGHT;
    return subtree.subtreeHeight;
  }
  let childrenSum = (subtree.children.length - 1) * TREE_SIBLING_GAP_Y;
  for (const child of subtree.children) childrenSum += measureSubtreeHeight(child);
  subtree.subtreeHeight = Math.max(HIERARCHY_CARD_HEIGHT, childrenSum);
  return subtree.subtreeHeight;
}

/**
 * 递归为左→右思维树节点分配中心世界坐标。
 * @param subtree 当前子树。
 * @param topY 分配区段顶部纵坐标。
 * @param collect 已定位节点收集数组。
 */
function assignTreeLeftRightCoords(subtree: TreeSubtree, topY: number, collect: TreeSubtree[]): void {
  subtree.x = subtree.depth * (HIERARCHY_CARD_WIDTH + TREE_COL_GAP_X) + HIERARCHY_CARD_WIDTH / 2;
  subtree.y = Math.round(topY + subtree.subtreeHeight / 2);
  collect.push(subtree);
  if (subtree.children.length === 0) return;

  let childrenSum = (subtree.children.length - 1) * TREE_SIBLING_GAP_Y;
  for (const child of subtree.children) childrenSum += child.subtreeHeight;
  let cursorY = topY + (subtree.subtreeHeight - childrenSum) / 2;
  for (const child of subtree.children) {
    assignTreeLeftRightCoords(child, cursorY, collect);
    cursorY += child.subtreeHeight + TREE_SIBLING_GAP_Y;
  }
}

/**
 * 将已定位子树节点转换为层级卡片与父子连线输出。
 * @param placed 已定位子树列表。
 * @param mode 当前层级模式。
 * @returns 层级布局结果。
 */
function finalizeHierarchy(
  placed: readonly TreeSubtree[],
  mode: 'tree-lr' | 'pyramid',
): KnowledgeHierarchyLayoutResult {
  const cards: KnowledgeHierarchyCard[] = placed.map((sub) => ({
    id: sub.node.id, nodeType: sub.node.nodeType, categoryLabel: sub.node.categoryLabel,
    title: sub.node.title, excerpt: extractPlainExcerpt(sub.node.summary, 96), tags: sub.node.tags,
    mastery: resolveKnowledgeMastery({ tags: sub.node.tags }), mandatory: sub.node.mandatory,
    depth: sub.depth, childCount: sub.children.length, x: sub.x, y: sub.y,
    width: HIERARCHY_CARD_WIDTH, height: HIERARCHY_CARD_HEIGHT,
  }));
  const edges: KnowledgeHierarchyEdge[] = [];
  for (const parent of placed) {
    for (const child of parent.children) {
      edges.push({
        id: `h${mode}::${parent.node.id}::${child.node.id}`, source: parent.node.id, target: child.node.id,
      });
    }
  }
  return { mode, cards, edges };
}

/**
 * 按指定结构图形模式（tree-lr 左→右思维树 / pyramid 金字塔）计算层级画布坐标与父子连线。
 * 调用方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 * @param input 可见知识节点集合与目标层级图形模式。
 * @returns 层级卡片与父子连线数组。
 */
export function computeKnowledgeHierarchyLayout(input: {
  readonly nodes: readonly HierarchyInputNode[]; /** 可见知识节点列表 */
  readonly mode: 'tree-lr' | 'pyramid';          /** 层级图形模式 */
}): KnowledgeHierarchyLayoutResult {
  // 1. 构建安全无环森林，并优先处理左→右思维树布局分支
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


  // 2. 金字塔布局：按深度聚合节点分桶并收集全部层级下标
  const byDepth = new Map<number, TreeSubtree[]>();
  const collectDfs = (sub: TreeSubtree): void => {
    let bucket = byDepth.get(sub.depth);
    if (bucket === undefined) {
      bucket = [];
      byDepth.set(sub.depth, bucket);
    }
    bucket.push(sub);
    for (const child of sub.children) collectDfs(child);
  };
  for (const root of roots) collectDfs(root);


  // 3. 逐层按递增行宽居中折行摆放卡片并输出最终连线结果
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const placed: TreeSubtree[] = [];
  let cursorY = 0;
  for (const depth of depths) {
    const layerSubs = byDepth.get(depth) ?? [];
    let maxPerRow = 9;
    if (depth === 0) maxPerRow = 3;
    else if (depth === 1) maxPerRow = 5;
    else if (depth === 2) maxPerRow = 7;

    const rowCount = Math.max(1, Math.ceil(layerSubs.length / maxPerRow));
    const perRow = Math.max(1, Math.ceil(layerSubs.length / rowCount));
    const cardsBlockH = rowCount * HIERARCHY_CARD_HEIGHT + Math.max(0, rowCount - 1) * PYRAMID_ROW_GAP_Y;
    const bandH = PYRAMID_BAND_PAD_TOP + cardsBlockH + PYRAMID_BAND_PAD_BOTTOM;

    for (let r = 0; r < rowCount; r += 1) {
      const rowItems = layerSubs.slice(r * perRow, (r + 1) * perRow);
      const rowW = rowItems.length * HIERARCHY_CARD_WIDTH + Math.max(0, rowItems.length - 1) * PYRAMID_CARD_GAP_X;
      const startX = -rowW / 2 + HIERARCHY_CARD_WIDTH / 2;
      const rowCenterY = cursorY + PYRAMID_BAND_PAD_TOP
        + r * (HIERARCHY_CARD_HEIGHT + PYRAMID_ROW_GAP_Y) + HIERARCHY_CARD_HEIGHT / 2;
      rowItems.forEach((item, c) => {
        item.x = Math.round(startX + c * (HIERARCHY_CARD_WIDTH + PYRAMID_CARD_GAP_X));
        item.y = Math.round(rowCenterY);
        placed.push(item);
      });
    }
    cursorY += bandH + PYRAMID_BAND_GAP_Y;
  }
  return finalizeHierarchy(placed, 'pyramid');
}

//==========================================================
// 3. Obsidian 点状星网力导向排版与当前会话 3 级高亮
//==========================================================

/**
 * 向 Map 分组桶追加元素。
 * @param map 目标分组字典。
 * @param key 分组键。
 * @param item 待追加元素。
 */
function pushBucket<T>(map: Map<string, T[]>, key: string, item: T): void {
  const arr = map.get(key);
  if (arr !== undefined) arr.push(item);
  else map.set(key, [item]);
}

/**
 * 收集单个节点（含其关联工具名虚拟 ID）在当前会话中的检查与调用记录并按顺序号升序排列。
 * @param dotId 节点 ID。
 * @param toolName 关联工具目录名。
 * @param checksByNode 按节点 ID 分组的会话台账字典。
 * @returns 排序后的去重检查台账数组。
 */
function collectDotSessionChecks(
  dotId: string,
  toolName: string,
  checksByNode: ReadonlyMap<string, readonly mapTypes.ThinkingCheckItem[]>,
): readonly mapTypes.ThinkingCheckItem[] {
  const result: mapTypes.ThinkingCheckItem[] = [];
  const seenIds = new Set<string>();
  const keys = [dotId];
  const cleanTool = toolName.trim();
  if (cleanTool.length > 0) {
    if (`vtool::${cleanTool}` !== dotId) keys.push(`vtool::${cleanTool}`);
    if (cleanTool !== dotId) keys.push(cleanTool);
  }
  for (const key of keys) {
    for (const chk of checksByNode.get(key) ?? []) {
      if (!seenIds.has(chk.id)) {
        seenIds.add(chk.id);
        result.push(chk);
      }
    }
  }
  result.sort((a, b) => {
    const aOrder = a.orderIndex > 0 ? a.orderIndex : Number.MAX_SAFE_INTEGER;
    const bOrder = b.orderIndex > 0 ? b.orderIndex : Number.MAX_SAFE_INTEGER;
    return aOrder !== bOrder ? aOrder - bOrder : a.createdAt - b.createdAt;
  });
  return result;
}

/**
 * 登记无向去重连线（link 双链优先于同标签聚簇边）。
 * @param edgeMap 目标边字典。
 * @param validIds 有效节点 ID 集合。
 * @param a 端点 A。
 * @param b 端点 B。
 * @param kind 连线语义类别。
 */
function addDotEdge(
  edgeMap: Map<string, KnowledgeDotEdge>,
  validIds: ReadonlySet<string>,
  a: string,
  b: string,
  kind: KnowledgeDotEdgeKind,
): void {
  if (a === b || !validIds.has(a) || !validIds.has(b)) return;
  const first = b < a ? b : a;
  const second = b < a ? a : b;
  const key = `${first}::${second}`;
  const old = edgeMap.get(key);
  if (old?.kind === 'link') return;
  if (old === undefined || kind === 'link') {
    edgeMap.set(key, { id: `kb-${kind}::${key}`, source: first, target: second, kind });
  }
}

/**
 * 执行单轮力导向仿真迭代：汇总中心弱引力、质点斥力与连线弹簧拉力并按限幅步长更新坐标。
 * @param pts 质点列表。
 * @param edges 无向连线列表。
 * @param byId 节点 ID 到质点的快速映射表。
 */
function stepForceIteration(
  pts: readonly SimPt[],
  edges: readonly KnowledgeDotEdge[],
  byId: ReadonlyMap<string, SimPt>,
): void {
  // 1. 重置合力并施加指向画布原点的微弱向心引力
  for (const p of pts) {
    p.dx = -p.x * 0.012;
    p.dy = -p.y * 0.012;
  }


  // 2. 两两计算近距斥力（重合质点按黄金角微扰分离）
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i] as SimPt;
    for (let j = i + 1; j < pts.length; j += 1) {
      const b = pts[j] as SimPt;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let dist = Math.hypot(dx, dy);
      if (dist < 0.01) {
        dx = Math.cos((i + j + 1) * 2.39996);
        dy = Math.sin((i + j + 1) * 2.39996);
        dist = 1;
      }
      if (dist >= REPULSE_RANGE) continue;
      const f = (REPULSE_K / Math.max(dist * dist, 900)) / dist;
      a.dx -= dx * f;
      a.dy -= dy * f;
      b.dx += dx * f;
      b.dy += dy * f;
    }
  }


  // 3. 沿双链边与标签边施加胡克弹簧引力，并按最大步长积分质点位移
  for (const edge of edges) {
    const a = byId.get(edge.source);
    const b = byId.get(edge.target);
    if (a === undefined || b === undefined) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.01) continue;
    const ideal = edge.kind === 'link' ? 130 : 155;
    const k = edge.kind === 'link' ? 0.06 : 0.022;
    const pull = ((dist - ideal) * k) / dist;
    a.dx += dx * pull;
    a.dy += dy * pull;
    b.dx -= dx * pull;
    b.dy -= dy * pull;
  }
  for (const p of pts) {
    const mag = Math.hypot(p.dx, p.dy);
    if (mag <= 0.01) continue;
    const s = Math.min(mag, MAX_STEP_PX) / mag;
    p.x += p.dx * s;
    p.y += p.dy * s;
  }
}

/**
 * 执行单轮椭圆碰撞盒最小间距松弛，避免横向节点标题彼此遮挡。
 * @param pts 质点列表。
 */
function relaxEllipseOverlapPass(pts: readonly SimPt[]): void {
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i] as SimPt;
    for (let j = i + 1; j < pts.length; j += 1) {
      const b = pts[j] as SimPt;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      if (Math.hypot(dx, dy) < 0.01) {
        dx = 18;
        dy = 9;
      }
      const nx = dx / MIN_DOT_DIST_X;
      const ny = dy / MIN_DOT_DIST_Y;
      const eDist = Math.hypot(nx, ny);
      if (eDist >= 1) continue;
      const factor = ((1 - eDist) * 0.54) / Math.max(eDist, 0.05);
      const pushX = nx * factor * MIN_DOT_DIST_X;
      const pushY = ny * factor * MIN_DOT_DIST_Y;
      a.x -= pushX;
      a.y -= pushY;
      b.x += pushX;
      b.y += pushY;
    }
  }
}

/**
 * 按主标签环区初始化并执行 100 轮斥力/弹簧引力迭代与 14 轮椭圆最小间距保护。
 * @param pts 待排版质点数组。
 * @param edges 无向连线数组。
 */
function runStarLayout(pts: readonly SimPt[], edges: readonly KnowledgeDotEdge[]): void {
  // 1. 按主标签环区均匀排布初始聚类坐标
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


  // 2. 执行 100 轮力导向仿真迭代收敛星网拓扑形态
  const byId = new Map<string, SimPt>(pts.map((p) => [p.id, p]));
  for (let r = 0; r < FORCE_ITERS; r += 1) stepForceIteration(pts, edges, byId);


  // 3. 执行 14 轮椭圆碰撞盒最小间距松弛，保障横向文字不重叠
  for (let pass = 0; pass < 14; pass += 1) relaxEllipseOverlapPass(pts);
}

/**
 * 解析单个圆点在当前会话下的 3 级高亮、显式序号与用法备注。
 * @param sessionIds 节点历史关联会话列表。
 * @param activeSessionId 当前激活会话 ID。
 * @param nodeChecks 当前会话检查台账列表。
 * @returns 亮度分级、显式序号与备注。
 */
function resolveSessionTier(
  sessionIds: readonly string[],
  activeSessionId: string,
  nodeChecks: readonly mapTypes.ThinkingCheckItem[],
): {
  readonly tier: KnowledgeDotTier; /** 高亮分级 */
  readonly explicitOrder: number;  /** 显式序号 */
  readonly usageNote: string;      /** 用法说明 */
} {
  if (activeSessionId.length === 0) return { tier: 'unused', explicitOrder: 0, usageNote: '' };
  const used = nodeChecks.filter((c) => c.status === 'used' || c.status === 'followed');
  if (used.length > 0 || sessionIds.includes(activeSessionId)) {
    const positiveOrders = used.map((c) => c.orderIndex).filter((o) => o > 0);
    const explicitOrder = positiveOrders.length > 0 ? Math.min(...positiveOrders) : 0;
    const usageNote = used.find((c) => c.note.trim().length > 0)?.note.trim() ?? '';
    return { tier: 'used', explicitOrder, usageNote };
  }
  const traversed = nodeChecks.filter((c) => c.status === 'traversed' || c.status === 'waived');
  if (traversed.length > 0) {
    const firstNote = traversed.find((c) => c.note.trim().length > 0)?.note.trim() ?? '';
    return { tier: 'traversed', explicitOrder: 0, usageNote: firstNote };
  }
  return { tier: 'unused', explicitOrder: 0, usageNote: '' };
}

/**
 * 计算 Obsidian 点状思考网图谱的确定性星网坐标、无向双链边与会话 3 级高亮序列。
 * 调用方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 * @param input 正式知识节点、工具目录、台账、激活会话与手动拖拽坐标。
 * @returns 圆点坐标、无向边、标签统计与命中顺序集合。
 */
export function computeKnowledgeDotLayout(input: {
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];          /** 正式知识节点列表 */
  readonly tools: readonly types.ToolCatalogEntry[];                     /** 工具目录列表 */
  readonly checks: readonly mapTypes.ThinkingCheckItem[];                /** 用法检查台账列表 */
  readonly activeSessionId: string;                                      /** 当前激活会话 ID */
  readonly savedPositions: Readonly<Record<string, mapTypes.MapPosition>>; /** 手动拖拽保存坐标 */
}): KnowledgeDotLayoutResult {
  // 1. 索引当前激活会话的台账记录并组装正式知识节点与虚拟工具档案节点
  const hasActiveSession = input.activeSessionId.trim().length > 0;
  const checksByNode = new Map<string, mapTypes.ThinkingCheckItem[]>();
  for (const chk of input.checks) {
    if (hasActiveSession && chk.sessionId === input.activeSessionId) pushBucket(checksByNode, chk.nodeId, chk);
  }

  const documentedTools = new Set<string>();
  const rawList: Array<
    Omit<KnowledgeDotNode, 'x' | 'y' | 'tier' | 'orderIndex' | 'usageNote' | 'invocations'>
  > = [];
  const sortedNodes = [...input.thinkingNodes].sort(
    (a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id)),
  );

  for (const n of sortedNodes) {
    if (n.toolName.trim().length > 0) documentedTools.add(n.toolName.trim());
    if (n.nodeType === 'tool' && n.title.trim().length > 0) documentedTools.add(n.title.trim());
    const isUnrelatedActiveTool = hasActiveSession && n.nodeType === 'tool'
      && !n.sessionIds.includes(input.activeSessionId)
      && collectDotSessionChecks(n.id, n.toolName, checksByNode).length === 0;
    if (isUnrelatedActiveTool) continue;
    const tags = formatUtils.normalizeTagList({ raw: n.tags });
    let primaryTag = n.nodeType === 'tool' ? '工具' : '未分类';
    if (tags[0] !== undefined && tags[0].length > 0) primaryTag = tags[0];
    let categoryLabel = NODE_CATEGORY_FALLBACK[n.nodeType];
    if (typeof n.category === 'string' && n.category.trim().length > 0) categoryLabel = n.category.trim();
    rawList.push({
      id: n.id, parentId: n.parentId.trim(), nodeType: n.nodeType, categoryLabel,
      title: n.title.trim(), summary: n.summary.trim(), tags, primaryTag,
      mastery: resolveKnowledgeMastery({ tags }), mandatory: n.mandatory, sortOrder: n.sortOrder,
      createdAt: n.createdAt, updatedAt: n.updatedAt, links: n.links, sessionIds: n.sessionIds,
      toolName: n.toolName.trim(), isVirtualTool: false,
    });
  }

  for (const tool of input.tools) {
    const name = tool.name.trim();
    if (name.length === 0 || documentedTools.has(name)) continue;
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


  // 2. 构建双链/父子/同标签无向边、聚合标签统计并执行星网力导向模拟排版
  const validIds = new Set<string>(rawList.map((d) => d.id));
  const edgeMap = new Map<string, KnowledgeDotEdge>();
  for (const n of sortedNodes) {
    for (const lid of n.links) addDotEdge(edgeMap, validIds, n.id, lid, 'link');
    if (n.parentId.trim().length > 0) addDotEdge(edgeMap, validIds, n.id, n.parentId.trim(), 'link');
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


  // 3. 解析会话 3 级高亮顺序、合并手动保存坐标并生成最终星网节点与命中序列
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
    if (tierInfo.tier === 'used' && tierInfo.explicitOrder > 0) {
      finalOrder = tierInfo.explicitOrder;
    } else if (tierInfo.tier === 'used') {
      while (reserved.has(autoCursor)) autoCursor += 1;
      finalOrder = autoCursor;
      reserved.add(autoCursor);
      autoCursor += 1;
    }
    if (tierInfo.tier === 'used') {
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
    const x = hasSaved ? Math.round(saved.x) : Math.round(simPt.x);
    const y = hasSaved ? Math.round(saved.y) : Math.round(simPt.y);
    return { ...dot, x, y, tier: tierInfo.tier, orderIndex: finalOrder, usageNote: tierInfo.usageNote, invocations };
  });
  usedSequence.sort((a, b) => a.orderIndex - b.orderIndex);
  return { dots, edges, allTags, tagStats, usedSequence };
}
