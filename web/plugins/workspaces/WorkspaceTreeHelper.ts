/**
 * 积木 AI 左侧工作区树形会话列表纯数据构建辅助模块（WorkspaceTreeHelper）：
 * 1. 按 parentSessionId / forkFromSessionId（及 fork 边兜底）组装父子树形层级：
 *    根对话按最新活跃与创建时间倒序排列在第一层，后台 work 子会话与手动 fork 分叉按时间正序挂接在父节点下；
 * 2. 支持关键词搜索自动保留命中子节点及其全部祖先路径、已归档显隐过滤与环路防死循环保护；
 * 3. 调用方：WorkspaceSidebar.tsx、web/mobile/views/workspaces/*。
 */
import * as logger from '../../core/Logger.ts';
import type { SessionMapEdge, SessionMapNode } from '../../types/DomainTypes.ts';


// ======================================= 1. 数据结构契约与节点基础辅助函数 =======================================

/** 树行单节点渲染元数据。 */
export interface TreeRenderItem {
  readonly node: SessionMapNode;                  /** 对应的会话节点数据 */
  readonly depth: number;                         /** 树层级深度（根节点为 0） */
  readonly hasParent: boolean;                    /** 是否挂接在父节点下（非根节点） */
  readonly isLastChild: boolean;                  /** 在同级兄弟中是否为最后一个节点（用于绘制 ┘/├ 引导线） */
  readonly guideContinues: readonly boolean[];    /** 祖先各级是否仍有后续兄弟（true 表示需绘制竖向延续线） */
}

/** 提取会话节点用于排序的最新活跃/创建毫秒时间戳。 */
function getNodeSortTimeMs(node: SessionMapNode): number {
  const updated = Number.isFinite(node.updatedAt) && node.updatedAt > 0 ? node.updatedAt : 0;
  const created = Number.isFinite(node.createdAt) && node.createdAt > 0 ? node.createdAt : 0;
  return Math.max(updated, created);
}

/** 判断单个会话节点是否处于已归档隐藏态。 */
export function isNodeArchived(node: SessionMapNode): boolean {
  return node.archived === true || node.state === 'archived';
}

/** 解析节点指向的有效父会话编号（优先 parentSessionId，次选 forkFromSessionId，最后兜底 fork 边）。 */
function resolveValidParentId(
  node: SessionMapNode, nodeIds: ReadonlySet<string>, edgeParentById: ReadonlyMap<string, string>,
): string {
  const candidates = [node.parentSessionId?.trim(), node.forkFromSessionId?.trim(), edgeParentById.get(node.id)];
  for (const cand of candidates) {
    if (cand !== undefined && cand.length > 0 && cand !== node.id && nodeIds.has(cand)) return cand;
  }
  return '';
}

/** 判断节点是否匹配用户输入的搜索关键词（覆盖标题、首句、回复预览、编号、模型与机器人）。 */
function matchesSearchKeyword(node: SessionMapNode, kw: string): boolean {
  const fields = [node.title, node.promptPreview, node.replyPreview, node.id, node.model, node.botId, node.botName];
  return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(kw));
}


// ======================================= 2. 会话树形扁平渲染行构建主函数 =======================================

/** 按父子层级与时间顺序构建树形扁平渲染行序列（根会话时间倒序，子会话按创建顺序挂接）。 */
export function buildSessionTreeRows(input: {
  readonly nodes: readonly SessionMapNode[]; readonly edges: readonly SessionMapEdge[];
  readonly searchKeyword: string; readonly includeArchived: boolean;
}): readonly TreeRenderItem[] {
  // 1. 按归档开关过滤基线节点，并解析有效父会话映射（含 fork 边兜底）
  let baseNodes = input.nodes;
  if (!input.includeArchived) baseNodes = input.nodes.filter((it) => !isNodeArchived(it));
  if (baseNodes.length === 0) return [];

  const edgeParentById = new Map<string, string>();
  for (const edge of input.edges) {
    if (edge.kind === 'fork' && !edgeParentById.has(edge.target)) edgeParentById.set(edge.target, edge.source);
  }
  const baseIdSet = new Set(baseNodes.map((it) => it.id));
  const rawParentById = new Map<string, string>();
  for (const it of baseNodes) {
    const pId = resolveValidParentId(it, baseIdSet, edgeParentById);
    if (pId.length > 0) rawParentById.set(it.id, pId);
  }


  // 2. 若输入检索关键词，保留全部直接命中节点及其向上追溯的完整祖先路径
  let visibleNodes = baseNodes;
  const cleanKw = input.searchKeyword.trim().toLowerCase();
  if (cleanKw.length > 0) {
    const keptIds = new Set<string>();
    baseNodes.filter((it) => matchesSearchKeyword(it, cleanKw)).forEach((hit) => {
      let cur: string | undefined = hit.id;
      for (let g = 0; cur !== undefined && cur.length > 0 && g < 40 && !keptIds.has(cur); g += 1) {
        keptIds.add(cur); cur = rawParentById.get(cur);
      }
    });
    visibleNodes = baseNodes.filter((it) => keptIds.has(it.id));
  }
  if (visibleNodes.length === 0) return [];


  // 3. 切分顶层根会话与子会话桶：根节点按最新活跃倒序，子会话按创建顺序正序排列
  const visibleIds = new Set(visibleNodes.map((it) => it.id));
  const childrenByParent = new Map<string, SessionMapNode[]>();
  const roots: SessionMapNode[] = [];
  for (const it of visibleNodes) {
    const pId = rawParentById.get(it.id);
    if (pId !== undefined && visibleIds.has(pId)) childrenByParent.set(pId, [...(childrenByParent.get(pId) ?? []), it]);
    else roots.push(it);
  }

  roots.sort((a, b) => {
    const diff = getNodeSortTimeMs(b) - getNodeSortTimeMs(a);
    if (diff !== 0) return diff;
    return a.createdAt !== b.createdAt ? b.createdAt - a.createdAt : b.id.localeCompare(a.id);
  });
  for (const kids of childrenByParent.values()) {
    kids.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });
  }


  // 4. 深度优先遍历输出扁平树行，并对环路残留节点兜底平铺到顶层
  const rows: TreeRenderItem[] = [];
  const visited = new Set<string>();
  const visit = (cur: SessionMapNode, depth: number, isLast: boolean, guides: readonly boolean[]): void => {
    if (visited.has(cur.id)) return;
    visited.add(cur.id);
    rows.push({ node: cur, depth, hasParent: depth > 0, isLastChild: isLast, guideContinues: guides });
    const kids = childrenByParent.get(cur.id);
    if (kids === undefined || kids.length === 0) return;
    const nextGuides = depth > 0 ? [...guides, !isLast] : guides;
    kids.forEach((child, idx) => visit(child, depth + 1, idx === kids.length - 1, nextGuides));
  };

  roots.forEach((r, idx) => visit(r, 0, idx === roots.length - 1, []));
  for (const extra of visibleNodes) { if (!visited.has(extra.id)) visit(extra, 0, true, []); }
  return rows;
}

/** 统一构造固定工作区对外暴露的同步会话 HTTP API 完整地址（兼容 HTTP/HTTPS 反代与桌面壳回退）。 */
export function buildWorkspaceAgentApiUrl(wsId: string): string {
  const origin = 'http://127.0.0.1:30086';
  const hasHttpWin = typeof window !== 'undefined' && /^https?:$/iu.test(window.location.protocol);
  const path = `/api/workspaces/${encodeURIComponent(wsId)}/agent/reply`;
  if (!hasHttpWin) return origin + path;
  return new URL(logger.resolveApiRequestPath(path), window.location.origin).href;
}
