/**
 * 积木 AI 「知识库」左侧 Obsidian 折叠树目录、父子防环校验与多维过滤模块（KnowledgeSidebar）：
 * 1. 导出层级防环校验、祖先链/后代集合、子项计数、标签统计、双链选项与支持 AND/OR 的多维过滤纯函数；
 * 2. 渲染左侧树形目录：顶部 `知识库 (N)` 可点击返回总览，`#标签` 多选旁支持「且 / 或」组合逻辑切换；
 * 3. 基于 parentId 渲染可折叠父子层级树，支持行内拖拽挂载到合法上级或「拖放到此处设为顶层知识」；
 * 4. 导出：KnowledgeSidebar、KnowledgeSidebarProps、KnowledgeTagMatchMode、树形与过滤工具集。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
import {
  CaretDownOutlined, CaretRightOutlined, PlusOutlined, ReadOutlined,
  SearchOutlined, VerticalAlignTopOutlined,
} from '@ant-design/icons';
import { Button, Input, Select, Spin } from 'antd';
import * as react from 'react';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import type * as mapTypes from '../../types/DomainTypes.ts';
import * as utils from '../../utils/CommonUtils.ts';

//==========================================================
// 1. 类型契约与树形常量
//==========================================================

/** 多标签组合筛选逻辑枚举（且 AND / 或 OR）。 */
export type KnowledgeTagMatchMode = 'and' | 'or';
/** 下拉框统一选项条目（用于所属上级与双向链接选择器）。 */
export interface KnowledgeSelectOption {
  /** 下拉选项实际提交值（节点 ID 或空串）。 */
  readonly value: string;
  /** 下拉选项展示文案。 */
  readonly label: string;
}
/** 左侧 Obsidian 树形目录单行渲染数据结构。 */
export interface KnowledgeTreeRow {
  /** 当前树行绑定的知识文档节点。 */
  readonly node: mapTypes.ThinkingNodeItem;
  /** 当前节点在层级树中的嵌套深度（根节点为 0）。 */
  readonly depth: number;
  /** 当前节点是否存在直属下级子文档。 */
  readonly hasChildren: boolean;
  /** 当前节点下属全部子文档数量统计。 */
  readonly childCount: number;
  /** 当前节点在目录树中是否处于折叠收起状态。 */
  readonly isCollapsed: boolean;
  /** 在筛选态下该节点是否直接命中检索或标签条件。 */
  readonly isDirectMatch: boolean;
  /** 各祖先层级是否需要继续绘制垂直树形引导线。 */
  readonly guideContinues: readonly boolean[];
}

/** 节点类别中文名映射表（自定义分类缺失时的兜底标签）。 */
export const KNOW_TYPE_LABELS: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀', constraint: '强行约束', tool: '工具档案', topic: '核心主题', execution: '执行经验',
};

/** 树形环路检测与祖先回溯最大步数上限。 */
const MAX_TREE_DEPTH = 48;
/** 侧栏树形列表最大可视化缩进层级（防止超深嵌套挤占标题宽度）。 */
const MAX_VISUAL_INDENT = 4;
/** 上级路径提示最多向上回溯的祖先跳数。 */
const MAX_ANCESTOR_HOPS = 12;


//==========================================================
// 2. 层级防环校验与父子关系纯函数
//==========================================================

/** 提取知识条目最新更新时间戳（用于目录与卡片墙倒序排列）。 */
export function getKnowUpdateTime(node: mapTypes.ThinkingNodeItem): number {
  const upd = Number.isFinite(node.updatedAt) && node.updatedAt > 0 ? node.updatedAt : 0;
  const crt = Number.isFinite(node.createdAt) && node.createdAt > 0 ? node.createdAt : 0;
  return Math.max(upd, crt);
}

/** 解析知识文档展示分类名（优先自定义 category，缺失回退 nodeType 中文名）。 */
function getCategoryLabel(node: mapTypes.ThinkingNodeItem): string {
  if (typeof node.category === 'string' && node.category.trim().length > 0) return node.category.trim();
  return KNOW_TYPE_LABELS[node.nodeType];
}

/** 统计每个知识节点包含的直属子内容数量（供卡片墙与子内容列表共用）。 */
export function buildKnowChildCounts(
  allNodes: readonly mapTypes.ThinkingNodeItem[], validIds?: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const n of allNodes) {
    if (n.parentId.length === 0 || n.parentId === n.id) continue;
    if (validIds !== undefined && !validIds.has(n.parentId)) continue;
    counts.set(n.parentId, (counts.get(n.parentId) ?? 0) + 1);
  }
  return counts;
}

/** 构建带环路防护的「子节点 ID -> 有效父节点 ID」安全映射。 */
function buildSafeKnowParentMap(allNodes: readonly mapTypes.ThinkingNodeItem[]): {
  readonly nodeById: ReadonlyMap<string, mapTypes.ThinkingNodeItem>;
  readonly parentById: ReadonlyMap<string, string>;
} {
  // 1. 建立节点索引与初步候选父子映射（剔除自引用与不存在的父节点）
  const nodeById = new Map<string, mapTypes.ThinkingNodeItem>();
  for (const n of allNodes) { if (n.id.length > 0) nodeById.set(n.id, n); }
  const candParent = new Map<string, string>();
  for (const n of allNodes) {
    const pid = n.parentId.trim();
    if (n.id.length > 0 && pid.length > 0 && pid !== n.id && nodeById.has(pid)) candParent.set(n.id, pid);
  }


  // 2. 沿候选父链向上探查环路，仅保留无环的有效父级关系
  const parentById = new Map<string, string>();
  for (const n of allNodes) {
    const firstPid = candParent.get(n.id);
    if (firstPid === undefined) continue;
    const seen = new Set<string>([n.id]);
    let cur: string | undefined = firstPid;
    for (let steps = 0; cur !== undefined && steps < MAX_TREE_DEPTH && !seen.has(cur); steps += 1) {
      seen.add(cur); cur = candParent.get(cur);
    }
    if (cur === undefined || !seen.has(cur)) parentById.set(n.id, firstPid);
  }
  return { nodeById, parentById };
}

/** 基于 BFS 收集指定知识节点的全部后代子孙节点 ID 集合（含环路免疫，不含 rootId 自身）。 */
export function collectDescendantIds(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly rootId: string;
}): ReadonlySet<string> {
  // 1. 构造父节点到直属子节点的邻接表
  const cleanRoot = input.rootId.trim();
  const descendants = new Set<string>();
  if (cleanRoot.length === 0) return descendants;
  const childrenMap = new Map<string, string[]>();
  for (const n of input.allNodes) {
    const pid = n.parentId.trim();
    if (n.id.length === 0 || pid.length === 0 || pid === n.id) continue;
    const list = childrenMap.get(pid) ?? [];
    list.push(n.id); childrenMap.set(pid, list);
  }


  // 2. 从 rootId 广度优先展开全部去重后代
  const queue: string[] = [cleanRoot];
  for (let i = 0; i < queue.length; i += 1) {
    const kids = childrenMap.get(queue[i] ?? '');
    if (kids === undefined) continue;
    kids.forEach((kidId) => {
      if (!descendants.has(kidId) && kidId !== cleanRoot) { descendants.add(kidId); queue.push(kidId); }
    });
  }
  return descendants;
}

/** 校验将 `nodeId` 重新挂载到 `nextParentId`（空串表示顶层）是否合法且无环路。 */
export function isValidReparentTarget(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly nodeId: string; readonly nextParentId: string;
}): boolean {
  const cleanNodeId = input.nodeId.trim();
  const cleanTarget = input.nextParentId.trim();
  if (cleanNodeId.length === 0 || cleanTarget === cleanNodeId) return false;
  const current = input.allNodes.find((item) => item.id === cleanNodeId);
  if (current === undefined || current.parentId.trim() === cleanTarget) return false;
  if (cleanTarget.length === 0) return true;
  if (!input.allNodes.some((item) => item.id === cleanTarget)) return false;
  return !collectDescendantIds({ allNodes: input.allNodes, rootId: cleanNodeId }).has(cleanTarget);
}

/** 提取目标知识节点从根文档到直接父文档的有序祖先链（供面包屑导航）。 */
export function collectKnowledgeAncestors(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly targetId: string;
}): readonly mapTypes.ThinkingNodeItem[] {
  const { nodeById, parentById } = buildSafeKnowParentMap(input.allNodes);
  const chain: mapTypes.ThinkingNodeItem[] = [];
  const seen = new Set<string>([input.targetId]);
  let cur = parentById.get(input.targetId);
  for (let s = 0; cur !== undefined && s < MAX_TREE_DEPTH && !seen.has(cur); s += 1) {
    seen.add(cur);
    const parentNode = nodeById.get(cur);
    if (parentNode === undefined) break;
    chain.push(parentNode); cur = parentById.get(cur);
  }
  return chain.reverse();
}

/** 为指定知识节点构造合法「所属上级」可搜索下拉选项列表（剔除自身及子孙，附带路径提示）。 */
export function buildValidParentOptions(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly currentNodeId: string;
}): KnowledgeSelectOption[] {
  const cleanCurrent = input.currentNodeId.trim();
  const blockedIds = collectDescendantIds({ allNodes: input.allNodes, rootId: cleanCurrent });
  const nodeById = new Map(input.allNodes.map((item) => [item.id, item]));
  const getHint = (node: mapTypes.ThinkingNodeItem): string => {
    const trail: string[] = [];
    const seen = new Set<string>([node.id]);
    let pid = node.parentId.trim();
    for (let hops = 0; pid.length > 0 && hops < MAX_ANCESTOR_HOPS && !seen.has(pid); hops += 1) {
      seen.add(pid);
      const pNode = nodeById.get(pid);
      if (pNode === undefined) break;
      trail.push(pNode.title); pid = pNode.parentId.trim();
    }
    return trail.length === 0 ? '顶层' : trail.reverse().join(' / ');
  };
  const candidates = input.allNodes
    .filter((item) => item.id.length > 0 && item.id !== cleanCurrent && !blockedIds.has(item.id))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
    .map((item) => ({ value: item.id, label: `${item.title}（${getHint(item)}）` }));
  return [{ value: '', label: '顶层知识（无上级）' }, ...candidates];
}

/** 生成可建立双向链接 `[[关联知识]]` 的候选文档选项列表（剔除当前自身文档）。 */
export function buildKnowledgeLinkOptions(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly currentNodeId: string;
}): KnowledgeSelectOption[] {
  return input.allNodes
    .filter((other) => other.id !== input.currentNodeId)
    .map((other) => ({ value: other.id, label: `[[${other.title}]]` }));
}

//==========================================================
// 3. 标签聚合、多维过滤与 Obsidian 树形行展开
//==========================================================

/** 聚合全量知识文档中的 #标签 出现频次并输出下拉筛选选项（频次降序、中文字典序）。 */
export function buildKnowledgeTagOptions(input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[];
}): readonly { readonly value: string; readonly label: string; readonly rawTag: string }[] {
  const counts = new Map<string, number>();
  for (const item of input.nodes) {
    for (const tag of utils.normalizeTagList({ raw: item.tags })) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (a[1] !== b[1] ? b[1] - a[1] : a[0].localeCompare(b[0], 'zh-CN')))
    .map(([tag, cnt]) => ({ value: tag, label: `#${tag} (${String(cnt)})`, rawTag: tag }));
}

/** 按分类、N 个标签（支持且 AND / 或 OR）与关键词过滤知识文档并按最新更新时间降序排列。 */
export function filterAndSortKnowledgeNodes(input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[]; readonly selectedCategory: string;
  readonly selectedTags: readonly string[]; readonly tagMatchMode: KnowledgeTagMatchMode;
  readonly searchKeyword: string;
}): readonly mapTypes.ThinkingNodeItem[] {
  const cleanKw = input.searchKeyword.trim().toLowerCase();
  const cleanCat = input.selectedCategory.trim();
  const filtered = input.nodes.filter((item) => {
    if (cleanCat.length > 0 && getCategoryLabel(item) !== cleanCat && !item.tags.includes(cleanCat)) return false;
    if (input.selectedTags.length > 0) {
      let hit: boolean;
      if (input.tagMatchMode === 'and') hit = input.selectedTags.every((t) => item.tags.includes(t));
      else hit = input.selectedTags.some((t) => item.tags.includes(t));
      if (!hit) return false;
    }
    if (cleanKw.length === 0) return true;
    const hay = `${item.title} ${item.summary} ${getCategoryLabel(item)} ${item.tags.join(' ')} ${item.toolName}`;
    return hay.toLowerCase().includes(cleanKw);
  });
  return [...filtered].sort((a, b) => {
    const diff = getKnowUpdateTime(b) - getKnowUpdateTime(a);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
}

/** 按掌握度过滤条件筛选基础过滤结果。 */
export function filterNodesByMastery(input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[];
  readonly masteryFilter: hierarchyLayout.KnowledgeMasteryFilter;
}): readonly mapTypes.ThinkingNodeItem[] {
  return input.nodes.filter(
    (item) => hierarchyLayout.matchesMasteryFilter({ tags: item.tags, filter: input.masteryFilter }),
  );
}

/** 按父子层级排序并展开 Obsidian 目录树渲染行。 */
function buildKnowledgeTreeRows(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly directMatchIds: ReadonlySet<string>;
  readonly collapsedIds: ReadonlySet<string>; readonly forceExpand: boolean;
}): readonly KnowledgeTreeRow[] {
  if (input.allNodes.length === 0 || input.directMatchIds.size === 0) return [];
  const { parentById } = buildSafeKnowParentMap(input.allNodes);
  const totalChildCounts = new Map<string, number>();
  for (const pid of parentById.values()) totalChildCounts.set(pid, (totalChildCounts.get(pid) ?? 0) + 1);


  // 1. 从直接命中节点向上补齐祖先路径，确保筛选命中子孙节点时目录树不断层
  const keptIds = new Set<string>();
  for (const hitId of input.directMatchIds) {
    let cur: string | undefined = hitId;
    for (let s = 0; cur !== undefined && s < MAX_TREE_DEPTH && !keptIds.has(cur); s += 1) {
      keptIds.add(cur); cur = parentById.get(cur);
    }
  }


  // 2. 分离顶层节点与子级分组桶并按 sortOrder 升序、更新时间倒序排列
  const roots: mapTypes.ThinkingNodeItem[] = [];
  const childrenMap = new Map<string, mapTypes.ThinkingNodeItem[]>();
  for (const n of input.allNodes) {
    if (!keptIds.has(n.id)) continue;
    const pid = parentById.get(n.id);
    if (pid !== undefined && keptIds.has(pid)) {
      const bucket = childrenMap.get(pid) ?? [];
      bucket.push(n); childrenMap.set(pid, bucket);
    } else roots.push(n);
  }
  const cmp = (a: mapTypes.ThinkingNodeItem, b: mapTypes.ThinkingNodeItem): number => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    const diff = getKnowUpdateTime(b) - getKnowUpdateTime(a);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  };
  roots.sort(cmp);
  for (const kids of childrenMap.values()) kids.sort(cmp);


  // 3. 深度优先展开树形行，有激活筛选条件时强制展开全路径以便直达命中项
  const rows: KnowledgeTreeRow[] = [];
  const visited = new Set<string>();
  const visit = (
    cur: mapTypes.ThinkingNodeItem, depth: number, isLastChild: boolean, guides: readonly boolean[],
  ): void => {
    if (visited.has(cur.id)) return;
    visited.add(cur.id);
    const kids = childrenMap.get(cur.id);
    const hasChildren = kids !== undefined && kids.length > 0;
    const isCollapsed = hasChildren && !input.forceExpand && input.collapsedIds.has(cur.id);
    rows.push({
      node: cur, depth, hasChildren, childCount: totalChildCounts.get(cur.id) ?? 0,
      isCollapsed, isDirectMatch: input.directMatchIds.has(cur.id), guideContinues: guides,
    });
    if (!hasChildren || isCollapsed || kids === undefined) return;
    const nextGuides = depth > 0 ? [...guides, !isLastChild] : guides;
    kids.forEach((kid, idx) => visit(kid, depth + 1, idx === kids.length - 1, nextGuides));
  };
  roots.forEach((r, idx) => visit(r, 0, idx === roots.length - 1, []));
  return rows;
}

//==========================================================
// 4. 知识库左侧树形目录组件
//==========================================================

/** 知识库左侧目录组件属性契约。 */
export interface KnowledgeSidebarProps {
  /** 当前作用域下知识文档总篇数。 */
  readonly totalCount: number;
  /** 未筛选前的全量知识文档节点列表（用于父子防环与祖先链回溯）。 */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  /** 经分类、标签与关键词过滤后的命中知识节点列表。 */
  readonly filteredNodes: readonly mapTypes.ThinkingNodeItem[];
  /** 当前右侧正在打开编辑的知识文档 ID（空串代表总览态）。 */
  readonly selectedNodeId: string;
  /** 全部可用标签及计数下拉选项列表。 */
  readonly tagOptions: readonly { readonly value: string; readonly label: string }[];
  /** 当前已选中的多标签筛选数组。 */
  readonly selectedTags: readonly string[];
  /** 多标签筛选组合逻辑（且 AND / 或 OR）。 */
  readonly tagMatchMode: KnowledgeTagMatchMode;
  /** 当前激活的知识分类过滤值。 */
  readonly selectedCategory: string;
  /** 顶部目录检索输入框关键词。 */
  readonly searchKeyword: string;
  /** 知识库数据是否正处于加载状态。 */
  readonly loading: boolean;
  /** 修改多标签筛选集合回调。 */
  readonly onChangeTags: (input: { readonly tags: readonly string[] }) => void;
  /** 切换多标签且/或组合逻辑回调。 */
  readonly onToggleTagMatchMode: () => void;
  /** 变更目录检索关键词回调。 */
  readonly onChangeSearch: (input: { readonly keyword: string }) => void;
  /** 选中目标知识文档（传空串返回知识库总览）回调。 */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void;
  /** 点击顶部新建按钮打开新建知识弹窗回调。 */
  readonly onOpenCreate: () => void;
  /** 点击行内快捷加号为指定父文档新增子内容回调。 */
  readonly onQuickAddChild: (input: { readonly parentNode: mapTypes.ThinkingNodeItem }) => void;
  /** 拖拽调整知识文档所属上级节点回调。 */
  readonly onReparentNode: (input: { readonly nodeId: string; readonly nextParentId: string }) => void;
}

/**
 * 渲染知识库左侧 Obsidian 文件夹树形目录（含可点击 `知识库 (N)` 总览标题、且/或标签切换与拖拽挂载）。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
export function KnowledgeSidebar(props: KnowledgeSidebarProps): react.JSX.Element {
  // 1. 折叠状态、拖拽态与禁拖放防环集合
  const [collapsedIds, setCollapsedIds] = react.useState<ReadonlySet<string>>(() => new Set());
  const [draggingNodeId, setDraggingNodeId] = react.useState('');
  const [dropTargetId, setDropTargetId] = react.useState<string | null>(null);

  const hasActiveFilter = props.selectedTags.length > 0
    || props.selectedCategory.trim().length > 0 || props.searchKeyword.trim().length > 0;

  const blockedDropIds = react.useMemo(() => {
    if (draggingNodeId.length === 0) return new Set<string>();
    const desc = collectDescendantIds({ allNodes: props.allNodes, rootId: draggingNodeId });
    return new Set<string>([draggingNodeId, ...desc]);
  }, [draggingNodeId, props.allNodes]);

  const resetDrag = react.useCallback((): void => { setDraggingNodeId(''); setDropTargetId(null); }, []);

  // 兜底监听全局 dragend/drop：若被拖拽行在刷新或筛选中卸载，仍保证清理拖拽悬停态
  react.useEffect(() => {
    if (draggingNodeId.length === 0) return undefined;
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('drop', resetDrag);
    return () => { window.removeEventListener('dragend', resetDrag); window.removeEventListener('drop', resetDrag); };
  }, [draggingNodeId, resetDrag]);


  // 2. 计算扁平化树形渲染行并定义折叠与拖拽事件处理器
  const treeRows = react.useMemo(() => buildKnowledgeTreeRows({
    allNodes: props.allNodes, directMatchIds: new Set(props.filteredNodes.map((n) => n.id)),
    collapsedIds, forceExpand: hasActiveFilter,
  }), [props.allNodes, props.filteredNodes, collapsedIds, hasActiveFilter]);

  /** 切换指定父级文档的树形折叠状态（阻止冒泡以免触发选中打开）。 */
  const toggleCollapse = (ev: react.MouseEvent, nodeId: string): void => {
    ev.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev); if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId); return next;
    });
  };
  const resolveDragId = (ev: react.DragEvent): string => (
    draggingNodeId.length > 0 ? draggingNodeId : ev.dataTransfer.getData('text/plain').trim()
  );
  const handleLeave = (ev: react.DragEvent, id: string): void => {
    if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
    if (dropTargetId === id) setDropTargetId(null);
  };
  const handleOver = (ev: react.DragEvent, id: string, allowed: boolean): void => {
    if (!allowed) return;
    ev.preventDefault(); ev.dataTransfer.dropEffect = 'move';
    if (dropTargetId !== id) setDropTargetId(id);
  };

  const isOr = props.tagMatchMode === 'or';
  let tagModeTitle = '当前：同时包含全部所选标签（且 AND），点击切换为「或」';
  if (isOr) tagModeTitle = '当前：包含任一所选标签（或 OR），点击切换为「且」';


  // 3. 渲染顶部工具筛选栏与可拖拽树形目录列表

  return (
    <div className="jb-know-sidebar__inner">
      <div className="jb-know-sidebar__top">
        <div className="jb-section-head">
          <button type="button" className="jb-know-title-btn" data-active={props.selectedNodeId === ''}
            aria-pressed={props.selectedNodeId === ''} title="点击返回全部知识总览"
            onClick={() => props.onSelectNode({ nodeId: '' })}>
            <ReadOutlined /><span>知识库 ({String(props.totalCount)})</span>
          </button>
          <span className="jb-section-head__actions">
            <Button size="small" type="primary" icon={<PlusOutlined />} onClick={props.onOpenCreate}>新建知识</Button>
          </span>
        </div>

        <div className="jb-know-sidebar__tag-row">
          <Select<string[]> mode="multiple" size="small" allowClear showSearch={{ optionFilterProp: 'label' }} virtual
            maxTagCount="responsive" popupMatchSelectWidth={false} className="jb-know-sidebar__tag-select"
            placeholder={`筛选 #标签 (全部 ${String(props.tagOptions.length)})`} aria-label="按标签筛选知识库条目"
            value={[...props.selectedTags]} options={[...props.tagOptions]}
            onChange={(tags) => props.onChangeTags({ tags })} />
          <button type="button" className="jb-tag-mode-btn" data-mode={props.tagMatchMode}
            aria-label="切换标签且/或组合筛选" title={tagModeTitle} onClick={props.onToggleTagMatchMode}>
            {isOr ? '或' : '且'}
          </button>
        </div>

        <Input size="small" allowClear prefix={<SearchOutlined />} placeholder="搜索标题、正文或标签…"
          aria-label="关键词检索知识库" value={props.searchKeyword}
          onChange={(ev) => props.onChangeSearch({ keyword: ev.target.value })} />
      </div>

      <div className="jb-know-sidebar__list" role="tree" aria-label="知识库树形文件夹目录">
        {draggingNodeId.length > 0 && (
          <div className="jb-know-sidebar__root-drop" data-drop-target={dropTargetId === ''}
            onDragOver={(ev) => handleOver(ev, '', true)} onDragLeave={(ev) => handleLeave(ev, '')}
            onDrop={(ev) => {
              ev.preventDefault(); ev.stopPropagation();
              const srcId = resolveDragId(ev); resetDrag();
              if (srcId.length > 0) props.onReparentNode({ nodeId: srcId, nextParentId: '' });
            }}>
            <VerticalAlignTopOutlined /><span>拖放到此处设为顶层知识</span>
          </div>
        )}

        {props.loading && treeRows.length === 0 && (
          <div className="jb-know-sidebar__empty"><Spin size="small" /><span>正在加载知识库…</span></div>
        )}
        {!props.loading && treeRows.length === 0 && (
          <div className="jb-empty-hint">
            {props.totalCount === 0 && '暂无知识条目，点击上方「+ 新建知识」开始沉淀'}
            {props.totalCount > 0 && '未找到匹配的知识条目，可调整筛选条件'}
          </div>
        )}

        {treeRows.map((row) => {
          const item = row.node;
          const isSelected = item.id === props.selectedNodeId;
          const visualDepth = Math.min(row.depth, MAX_VISUAL_INDENT);
          const canDropHere = draggingNodeId.length > 0 && !blockedDropIds.has(item.id);
          return (
            <div key={item.id} role="treeitem" tabIndex={0} draggable aria-selected={isSelected}
              className="jb-know-tree-row" data-active={isSelected} data-context-only={!row.isDirectMatch}
              data-dragging={draggingNodeId === item.id} data-drop-target={canDropHere && dropTargetId === item.id}
              title={`${item.title}（支持拖拽调整所属上级）`}
              onClick={() => props.onSelectNode({ nodeId: item.id })}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault(); props.onSelectNode({ nodeId: item.id });
                }
              }}
              onDragStart={(ev) => {
                ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', item.id);
                setDraggingNodeId(item.id); setDropTargetId(null);
              }}
              onDragEnd={resetDrag}
              onDragOver={(ev) => handleOver(ev, item.id, canDropHere)}
              onDragLeave={(ev) => handleLeave(ev, item.id)}
              onDrop={(ev) => {
                if (!canDropHere) return;
                ev.preventDefault(); ev.stopPropagation();
                const srcId = resolveDragId(ev); resetDrag();
                if (srcId.length === 0 || srcId === item.id || blockedDropIds.has(item.id)) return;
                setCollapsedIds((prev) => {
                  if (!prev.has(item.id)) return prev;
                  const next = new Set(prev); next.delete(item.id); return next;
                });
                props.onReparentNode({ nodeId: srcId, nextParentId: item.id });
              }}>
              {visualDepth > 0 && (
                <span className="jb-know-tree-row__guides" aria-hidden="true">
                  {Array.from({ length: visualDepth }, (_, idx) => (
                    <span key={String(idx)} className="jb-know-tree-row__indent" />
                  ))}
                </span>
              )}
              {row.hasChildren && (
                <button type="button" className="jb-know-tree-row__chevron"
                  aria-label={row.isCollapsed ? '展开子内容' : '收起子内容'}
                  onClick={(ev) => toggleCollapse(ev, item.id)}>
                  {row.isCollapsed && <CaretRightOutlined />}
                  {!row.isCollapsed && <CaretDownOutlined />}
                </button>
              )}
              {!row.hasChildren && <span className="jb-know-tree-row__leaf-spacer" aria-hidden="true" />}

              <span className={`jb-know-dot jb-know-dot--${item.nodeType}`} aria-hidden="true" />
              <span className="jb-know-tree-row__title">{item.title}</span>
              {row.childCount > 0 && <span className="jb-know-tree-row__count">{String(row.childCount)}</span>}

              <button type="button" className="jb-know-tree-row__add" aria-label={`在 ${item.title} 下添加子内容`}
                title="添加子内容"
                onClick={(ev) => { ev.stopPropagation(); props.onQuickAddChild({ parentNode: item }); }}>
                <PlusOutlined />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
