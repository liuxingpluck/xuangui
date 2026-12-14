/**
 * 积木 AI 「知识库」左侧 Obsidian 折叠树目录、父子防环校验与多维过滤模块（KnowledgeSidebar）：
 * 1. 导出层级防环校验、祖先链/后代集合、子项计数、标签统计、双链选项与支持 AND/OR 的多维过滤纯函数；
 * 2. 渲染左侧树形目录：顶部 `知识库 (N)` 可点击返回总览，`#标签` 多选旁支持「且 / 或」组合逻辑切换；
 * 3. 基于 parentId 渲染可折叠父子层级树，支持行内拖拽挂载到合法上级或「拖放到此处设为顶层知识」。
 */
import * as I from '@ant-design/icons';
import { Button, Input, Select, Spin } from 'antd';
import { useCallback, useEffect, useMemo, useState, type DragEvent, type JSX, type MouseEvent } from 'react';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import type * as mapTypes from '../../types/DomainTypes.ts';
import * as utils from '../../utils/CommonUtils.ts';


// ======================================= 1. 类型契约与树形常量 =======================================

export type KnowledgeTagMatchMode = 'and' | 'or';
interface KnowledgeSelectOption { readonly value: string; readonly label: string; }
interface KnowledgeTreeRow {
  readonly node: mapTypes.ThinkingNodeItem; readonly depth: number; readonly hasChildren: boolean;
  readonly childCount: number; readonly isCollapsed: boolean; readonly isDirectMatch: boolean;
  readonly guideContinues: readonly boolean[];
}

const KNOW_TYPE_LABELS: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀', constraint: '强行约束', tool: '工具档案', topic: '核心主题', execution: '执行经验',
};
const MAX_TREE_DEPTH = 48;
const MAX_VISUAL_INDENT = 4;
const MAX_ANCESTOR_HOPS = 12;


// ======================================= 2. 层级防环校验与父子关系纯函数 =======================================

/** 稳定目录与子内容排序器（按 sortOrder 升序、创建时间升序、标题自然序与 ID 兜底，避免点击/编辑后跳位）。 */
export function compareStableKnowOrder(a: mapTypes.ThinkingNodeItem, b: mapTypes.ThinkingNodeItem): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const aCrt = Number.isFinite(a.createdAt) && a.createdAt > 0 ? a.createdAt : 0;
  const bCrt = Number.isFinite(b.createdAt) && b.createdAt > 0 ? b.createdAt : 0;
  if (aCrt !== bCrt) return aCrt - bCrt;
  const titleCmp = a.title.localeCompare(b.title, 'zh-CN', { numeric: true });
  return titleCmp !== 0 ? titleCmp : a.id.localeCompare(b.id);
}

/** 提取知识条目最新更新时间戳（用于目录与卡片墙倒序排列）。 */
export function getKnowUpdateTime(node: mapTypes.ThinkingNodeItem): number {
  const upd = Number.isFinite(node.updatedAt) && node.updatedAt > 0 ? node.updatedAt : 0;
  const crt = Number.isFinite(node.createdAt) && node.createdAt > 0 ? node.createdAt : 0;
  return Math.max(upd, crt);
}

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

function buildSafeKnowParentMap(allNodes: readonly mapTypes.ThinkingNodeItem[]): {
  readonly nodeById: ReadonlyMap<string, mapTypes.ThinkingNodeItem>; readonly parentById: ReadonlyMap<string, string>;
} {
  const nodeById = new Map<string, mapTypes.ThinkingNodeItem>();
  for (const n of allNodes) if (n.id.length > 0) nodeById.set(n.id, n);
  const candParent = new Map<string, string>();
  for (const n of allNodes) {
    const pid = n.parentId.trim();
    if (n.id.length > 0 && pid.length > 0 && pid !== n.id && nodeById.has(pid)) candParent.set(n.id, pid);
  }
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

function collectDescendantIds(
  allNodes: readonly mapTypes.ThinkingNodeItem[], rootId: string,
): ReadonlySet<string> {
  const cleanRoot = rootId.trim();
  const descendants = new Set<string>();
  if (cleanRoot.length === 0) return descendants;
  const childrenMap = new Map<string, string[]>();
  for (const n of allNodes) {
    const pid = n.parentId.trim();
    if (n.id.length === 0 || pid.length === 0 || pid === n.id) continue;
    const list = childrenMap.get(pid) ?? [];
    list.push(n.id); childrenMap.set(pid, list);
  }
  const queue: string[] = [cleanRoot];
  for (let i = 0; i < queue.length; i += 1) {
    for (const kidId of childrenMap.get(queue[i] ?? '') ?? []) {
      if (!descendants.has(kidId) && kidId !== cleanRoot) { descendants.add(kidId); queue.push(kidId); }
    }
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
  return !collectDescendantIds(input.allNodes, cleanNodeId).has(cleanTarget);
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
  const blockedIds = collectDescendantIds(input.allNodes, cleanCurrent);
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
export const buildKnowledgeLinkOptions = (input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly currentNodeId: string;
}): KnowledgeSelectOption[] => input.allNodes
  .filter((other) => other.id !== input.currentNodeId)
  .map((other) => ({ value: other.id, label: `[[${other.title}]]` }));


// ======================================= 3. 标签聚合、多维过滤与 Obsidian 树形行展开 =======================================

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
export const filterNodesByMastery = (input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[];
  readonly masteryFilter: hierarchyLayout.KnowledgeMasteryFilter;
}): readonly mapTypes.ThinkingNodeItem[] => input.nodes.filter(
  (item) => hierarchyLayout.matchesMasteryFilter({ tags: item.tags, filter: input.masteryFilter }),
);

function buildKnowledgeTreeRows(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; readonly directMatchIds: ReadonlySet<string>;
  readonly collapsedIds: ReadonlySet<string>; readonly forceExpand: boolean;
}): readonly KnowledgeTreeRow[] {
  if (input.allNodes.length === 0 || input.directMatchIds.size === 0) return [];
  const { parentById } = buildSafeKnowParentMap(input.allNodes);
  const totalChildCounts = new Map<string, number>();
  for (const pid of parentById.values()) totalChildCounts.set(pid, (totalChildCounts.get(pid) ?? 0) + 1);

  const keptIds = new Set<string>();
  for (const hitId of input.directMatchIds) {
    let cur: string | undefined = hitId;
    for (let s = 0; cur !== undefined && s < MAX_TREE_DEPTH && !keptIds.has(cur); s += 1) {
      keptIds.add(cur); cur = parentById.get(cur);
    }
  }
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
  roots.sort(compareStableKnowOrder);
  for (const kids of childrenMap.values()) kids.sort(compareStableKnowOrder);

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


// ======================================= 4. 知识库左侧树形目录组件 =======================================

export interface KnowledgeSidebarProps {
  readonly totalCount: number; readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly filteredNodes: readonly mapTypes.ThinkingNodeItem[]; readonly selectedNodeId: string;
  readonly tagOptions: readonly { readonly value: string; readonly label: string }[];
  readonly selectedTags: readonly string[]; readonly tagMatchMode: KnowledgeTagMatchMode;
  readonly selectedCategory: string; readonly searchKeyword: string; readonly loading: boolean;
  readonly onChangeTags: (input: { readonly tags: readonly string[] }) => void;
  readonly onToggleTagMatchMode: () => void;
  readonly onChangeSearch: (input: { readonly keyword: string }) => void;
  readonly onSelectNode: (input: { readonly nodeId: string }) => void;
  readonly onOpenCreate: () => void;
  readonly onQuickAddChild: (input: { readonly parentNode: mapTypes.ThinkingNodeItem }) => void;
  readonly onReparentNode: (input: { readonly nodeId: string; readonly nextParentId: string }) => void;
}

/** 渲染知识库左侧 Obsidian 文件夹树形目录（含可点击 `知识库 (N)` 总览标题、且/或标签切换与拖拽挂载）。 */
export function KnowledgeSidebar(props: KnowledgeSidebarProps): JSX.Element {
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [draggingNodeId, setDraggingNodeId] = useState('');
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const hasActiveFilter = props.selectedTags.length > 0
    || props.selectedCategory.trim().length > 0 || props.searchKeyword.trim().length > 0;
  const blockedDropIds = useMemo(() => {
    if (draggingNodeId.length === 0) return new Set<string>();
    return new Set<string>([draggingNodeId, ...collectDescendantIds(props.allNodes, draggingNodeId)]);
  }, [draggingNodeId, props.allNodes]);
  const resetDrag = useCallback((): void => { setDraggingNodeId(''); setDropTargetId(null); }, []);

  useEffect(() => {
    if (draggingNodeId.length === 0) return undefined;
    window.addEventListener('dragend', resetDrag); window.addEventListener('drop', resetDrag);
    return () => { window.removeEventListener('dragend', resetDrag); window.removeEventListener('drop', resetDrag); };
  }, [draggingNodeId, resetDrag]);

  const treeRows = useMemo(() => buildKnowledgeTreeRows({
    allNodes: props.allNodes, directMatchIds: new Set(props.filteredNodes.map((n) => n.id)),
    collapsedIds, forceExpand: hasActiveFilter,
  }), [props.allNodes, props.filteredNodes, collapsedIds, hasActiveFilter]);

  const toggleCollapse = (ev: MouseEvent, nodeId: string): void => {
    ev.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev); if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId); return next;
    });
  };
  const resolveDragId = (ev: DragEvent): string =>
    (draggingNodeId.length > 0 ? draggingNodeId : ev.dataTransfer.getData('text/plain').trim());
  const handleLeave = (ev: DragEvent, id: string): void => {
    if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
    if (dropTargetId === id) setDropTargetId(null);
  };
  const handleOver = (ev: DragEvent, id: string, allowed: boolean): void => {
    if (!allowed) return;
    ev.preventDefault(); ev.dataTransfer.dropEffect = 'move';
    if (dropTargetId !== id) setDropTargetId(id);
  };

  const isOr = props.tagMatchMode === 'or';
  let tagModeTitle = '当前：同时包含全部所选标签（且 AND），点击切换为「或」';
  if (isOr) tagModeTitle = '当前：包含任一所选标签（或 OR），点击切换为「且」';

  return (
    <div className="jb-know-sidebar__inner">
      <div className="jb-know-sidebar__top">
        <div className="jb-section-head">
          <button type="button" className="jb-know-title-btn" data-active={props.selectedNodeId === ''}
            aria-pressed={props.selectedNodeId === ''} title="点击返回全部知识总览"
            onClick={() => props.onSelectNode({ nodeId: '' })}>
            <I.ReadOutlined /><span>知识库 ({String(props.totalCount)})</span></button>
          <span className="jb-section-head__actions">
            <Button size="small" type="primary" icon={<I.PlusOutlined />}
              onClick={props.onOpenCreate}>新建知识</Button></span></div>

        <div className="jb-know-sidebar__tag-row">
          <Select<string[]> mode="multiple" size="small" allowClear showSearch={{ optionFilterProp: 'label' }} virtual
            maxTagCount="responsive" popupMatchSelectWidth={false} className="jb-know-sidebar__tag-select"
            placeholder={`筛选 #标签 (全部 ${String(props.tagOptions.length)})`} aria-label="按标签筛选知识库条目"
            value={[...props.selectedTags]} options={[...props.tagOptions]}
            onChange={(tags) => props.onChangeTags({ tags })} />
          <button type="button" className="jb-tag-mode-btn" data-mode={props.tagMatchMode}
            aria-label="切换标签且/或组合筛选" title={tagModeTitle} onClick={props.onToggleTagMatchMode}>
            {isOr ? '或' : '且'}</button></div>

        <Input size="small" allowClear prefix={<I.SearchOutlined />} placeholder="搜索标题、正文或标签…"
          aria-label="关键词检索知识库" value={props.searchKeyword}
          onChange={(ev) => props.onChangeSearch({ keyword: ev.target.value })} /></div>

      <div className="jb-know-sidebar__list" role="tree" aria-label="知识库树形文件夹目录">
        {draggingNodeId.length > 0 && (
          <div className="jb-know-sidebar__root-drop" data-drop-target={dropTargetId === ''}
            onDragOver={(ev) => handleOver(ev, '', true)} onDragLeave={(ev) => handleLeave(ev, '')}
            onDrop={(ev) => {
              ev.preventDefault(); ev.stopPropagation();
              const srcId = resolveDragId(ev); resetDrag();
              if (srcId.length > 0) props.onReparentNode({ nodeId: srcId, nextParentId: '' });
            }}>
            <I.VerticalAlignTopOutlined /><span>拖放到此处设为顶层知识</span></div>)}

        {props.loading && treeRows.length === 0 && (
          <div className="jb-know-sidebar__empty"><Spin size="small" /><span>正在加载知识库…</span></div>)}
        {!props.loading && treeRows.length === 0 && (
          <div className="jb-empty-hint">
            {props.totalCount === 0 ? '暂无知识条目，点击上方「+ 新建知识」开始沉淀' : '未找到匹配的知识条目，可调整筛选条件'}
          </div>)}

        {treeRows.map((row) => {
          const item = row.node;
          const isSelected = item.id === props.selectedNodeId;
          const visualDepth = Math.min(row.depth, MAX_VISUAL_INDENT);
          const canDropHere = draggingNodeId.length > 0 && !blockedDropIds.has(item.id);
          return (
            <div key={item.id} role="treeitem" tabIndex={0} aria-selected={isSelected}
              className="jb-know-tree-row" data-active={isSelected} data-context-only={!row.isDirectMatch}
              data-dragging={draggingNodeId === item.id} data-drop-target={canDropHere && dropTargetId === item.id}
              title={item.title}
              onClick={() => props.onSelectNode({ nodeId: item.id })}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault(); props.onSelectNode({ nodeId: item.id });
                }
              }}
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
                  ))}</span>)}
              {row.hasChildren && (
                <button type="button" className="jb-know-tree-row__chevron"
                  aria-label={row.isCollapsed ? '展开子内容' : '收起子内容'}
                  onClick={(ev) => toggleCollapse(ev, item.id)}>
                  {row.isCollapsed ? <I.CaretRightOutlined /> : <I.CaretDownOutlined />}</button>)}
              {!row.hasChildren && <span className="jb-know-tree-row__leaf-spacer" aria-hidden="true" />}
              <span className={`jb-know-dot jb-know-dot--${item.nodeType}`} aria-hidden="true" />
              <span className="jb-know-tree-row__title">{item.title}</span>
              {row.childCount > 0 && <span className="jb-know-tree-row__count">{String(row.childCount)}</span>}
              <span className="jb-know-tree-row__drag" draggable title="按住拖拽调整所属上级"
                onClick={(ev) => ev.stopPropagation()}
                onDragStart={(ev) => {
                  ev.stopPropagation(); ev.dataTransfer.effectAllowed = 'move';
                  ev.dataTransfer.setData('text/plain', item.id);
                  setDraggingNodeId(item.id); setDropTargetId(null);
                }}
                onDragEnd={resetDrag}><I.HolderOutlined /></span>
              <button type="button" className="jb-know-tree-row__add" aria-label={`在 ${item.title} 下添加子内容`}
                title="添加子内容" onClick={(ev) => { ev.stopPropagation(); props.onQuickAddChild({ parentNode: item }); }}>
                <I.PlusOutlined /></button></div>
          );
        })}</div></div>
  );
}
