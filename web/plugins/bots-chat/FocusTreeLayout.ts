/**
 * 玄圭 AI 聚焦画布「模型树式左→右水平排版引擎、树编辑纯函数与自动伸缩淡虚线分组框计算模块（FocusTreeLayout）」：
 * 1. 自适应子叶宽度估算、圆圈折叠角标、递归追加/重命名子任务与模型树节点转聚焦卡；
 * 2. 确定性左→右水平树排版（支持多主卡纵向防重叠与手动微调偏移 + 最小缝隙硬保底）；
 * 3. 多类型组合画布分组归类与自动跟随展开/折叠/拖动的淡虚线分组框（focusGroupFrame）几何计算。
 */
import type * as xyflow from '@xyflow/react';
import type * as apiClient from '../../core/ApiClient.ts';
import type * as canvasEngine from '../../shared/ChatCanvasParser.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import * as focusHelpers from './FocusStageHelpers.ts';


// ======================================= 1. 排版常量、类型契约与语义徽章元数据 =======================================

export const FOCUS_CARD_W = 308;
export const FOCUS_TITLE_MAX_UNITS = 8;
export const LEAF_MIN_W = 108;
export const LEAF_MAX_W = 256;
const LEAF_DISPATCHER_EXTRA_W = 86;
const LEAF_CAUSAL_EXTRA_W = 48;
export const LEAF_NODE_H = 38;
export const LEAF_COL_GAP = 84;
export const LEAF_MIN_GAP_X = 44;
export const LEAF_ROW_GAP = 16;
export const CARD_STACK_GAP_Y = 64;
export const MAX_SUBTASK_DEPTH = 4;

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;
const FRAME_PAD_X = 18;
const FRAME_PAD_TOP = 40;
const FRAME_PAD_BOTTOM = 16;
const CARD_SAT_HEADROOM_Y = 76;

const CAUSAL_ROLE_LABEL: Readonly<Record<apiClient.ModelTreeCausalRole, string>> = {
  root: '果', cause_pos: '+因', cause_neg: '-阻', axiom: '公理', gap: '?',
};

export type FocusGroupCategory = 'focus' | 'explain' | 'causal' | 'execution';

export interface LeafManualOffset {
  readonly dx: number;
  readonly dy: number;
}

export type ScopedLeafOffsetsMap = Readonly<Record<string, Readonly<Record<string, LeafManualOffset>>>>;

export interface FocusGroupFrameData extends Record<string, unknown> {
  readonly groupKey: string;
  readonly category: FocusGroupCategory;
  readonly badgeLabel: string;
  readonly title: string;
  readonly memberCount: number;
}

export type FocusGroupFrameFlowNode = xyflow.Node<FocusGroupFrameData, 'focusGroupFrame'>;

type RightwardSmoothEdge = xyflow.Edge & { readonly pathOptions?: xyflow.SmoothStepPathOptions };

export interface RightwardLeafSpec {
  readonly id: string;
  readonly card: focusHelpers.FocusCardItem;
  readonly kind: 'subtask' | 'point';
  readonly subtask?: focusHelpers.FocusSubtaskItem;
  readonly pathLabel: string;
  readonly label: string;
  readonly dispatcherSessionId: string;
  readonly done: boolean;
  readonly hasChildren: boolean;
  readonly childrenExpanded: boolean;
  readonly hiddenDescendantCount: number;
  readonly depth: number;
  readonly width: number;
  readonly autoPos: domainTypes.MapPosition;
  readonly position: domainTypes.MapPosition;
  readonly parentNodeId: string;
  readonly parentRight: number;
  readonly ancestorLeafIds: readonly string[];
}

export interface ModelTreeFocusCardPayload {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly subtasks: readonly focusHelpers.FocusSubtaskItem[];
}

export interface GroupableCanvasNode {
  readonly id: string;
  readonly type?: string;
  readonly position: domainTypes.MapPosition;
  readonly measured?: { readonly width?: number; readonly height?: number };
  readonly style?: { readonly width?: number | string; readonly height?: number | string };
  readonly data: unknown;
}


// ======================================= 2. 子叶宽度估算、树纯函数、模型树转换与分类归属 =======================================

/** 历史画布和模型树沿用八字上限，标点不计数。 */
export function truncateFocusNodeTitle(raw: string, maxUnits = FOCUS_TITLE_MAX_UNITS): string {
  const clean = raw.replace(/\s+/gu, ' ').trim();
  if (clean.length === 0 || maxUnits <= 0) return clean;
  let units = 0;
  let out = '';
  for (const ch of clean) {
    const step = /[\p{P}\p{S}\s]/u.test(ch) ? 0 : 1;
    if (units + step > maxUnits) return `${out.trimEnd()}…`;
    units += step;
    out += ch;
  }
  return out;
}

/** 根据 CJK（13.5px）与 ASCII（8px）估算自适应子叶节点宽度并钳位到 [LEAF_MIN_W, maxW]。 */
export function estimateFocusLeafWidth(
  label: string, pathLabel: string, hasCheck: boolean, hasTail: boolean,
  hasDispatcher = false, hasKindIcon = false, hasCausalRole = false,
): number {
  const shown = truncateFocusNodeTitle(label, FOCUS_TITLE_MAX_UNITS);
  let textPx = 0;
  for (const ch of shown) {
    textPx += ch.charCodeAt(0) > 127 ? 13.5 : 8;
  }
  const pathPx = pathLabel.length > 0 ? Math.round(pathLabel.length * 6.5) + 14 : 0;
  const checkPx = hasCheck ? 22 : 12;
  const tailPx = hasTail ? 24 : 0;
  const dispPx = hasDispatcher ? LEAF_DISPATCHER_EXTRA_W : 0;
  const kindIconPx = hasKindIcon ? 20 : 0;
  const causalPx = hasCausalRole ? LEAF_CAUSAL_EXTRA_W : 0;
  const total = Math.round(textPx + pathPx + checkPx + tailPx + dispPx + kindIconPx + causalPx + 26);
  const maxW = LEAF_MAX_W + dispPx + causalPx;
  return Math.max(LEAF_MIN_W, Math.min(maxW, total));
}

/** 估算聚焦主卡默认渲染高度（首帧未完成 DOM 测量时用于防重叠排布）。 */
export function estimateFocusCardHeight(
  card: focusHelpers.FocusCardItem, leavesExpanded: boolean,
): number {
  let h = 112;
  const maxLines = leavesExpanded && card.subtasks.length > 0 ? 1 : 2;
  const pts = focusHelpers.extractCleanSummaryPoints(card.summary, maxLines);
  h += pts.length * 24;
  if (card.tags.length > 0) h += 28;
  if (card.subtasks.length > 0) {
    h += 54;
    if (!leavesExpanded) h += Math.min(4, card.subtasks.length) * 26;
  } else if (card.checklistItemId.length > 0) {
    h += 38;
  }
  if (card.knowledgeIds.length > 0) h += 36;
  return Math.max(204, h);
}

/** 递归统计某子任务节点折叠后隐藏的全部下级子孙数量。 */
export function countHiddenSubtaskDescendants(
  item: focusHelpers.FocusSubtaskItem, depth = 1,
): number {
  if (depth >= MAX_SUBTASK_DEPTH || !item.children || item.children.length === 0) return 0;
  let total = 0;
  for (const child of item.children) {
    total += 1 + countHiddenSubtaskDescendants(child, depth + 1);
  }
  return total;
}

/** 将正整数格式化为模型树同款圆圈数字（①..⑩，超过 10 返回阿拉伯数字）。 */
export function formatCircledCount(n: number): string {
  if (n >= 1 && n <= CIRCLED_NUMS.length) return CIRCLED_NUMS[n - 1] ?? String(n);
  return String(n);
}

function appendChildRecursive(
  items: readonly focusHelpers.FocusSubtaskItem[], targetParentId: string,
  newChild: focusHelpers.FocusSubtaskItem, depth: number,
): readonly focusHelpers.FocusSubtaskItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.id === targetParentId) {
      if (depth >= MAX_SUBTASK_DEPTH) return item;
      changed = true;
      return { ...item, children: [...(item.children ?? []), newChild] };
    }
    if (item.children && item.children.length > 0 && depth < MAX_SUBTASK_DEPTH) {
      const subNext = appendChildRecursive(item.children, targetParentId, newChild, depth + 1);
      if (subNext !== item.children) { changed = true; return { ...item, children: subNext }; }
    }
    return item;
  });
  return changed ? next : items;
}

/** 向子任务树追加新子节点（targetParentId 为空追加至一级，否则递归追加至指定父节点且限 4 层）。 */
export function appendChildSubtaskInTree(
  items: readonly focusHelpers.FocusSubtaskItem[], targetParentId: string,
  newChild: focusHelpers.FocusSubtaskItem,
): readonly focusHelpers.FocusSubtaskItem[] {
  if (targetParentId.trim().length === 0) return [...items, newChild];
  return appendChildRecursive(items, targetParentId, newChild, 1);
}

/** 在子任务树中递归修改指定节点的标题。 */
export function renameSubtaskInTree(
  items: readonly focusHelpers.FocusSubtaskItem[], targetId: string, nextTitle: string,
): readonly focusHelpers.FocusSubtaskItem[] {
  const clean = nextTitle.trim();
  if (clean.length === 0) return items;
  let changed = false;
  const next = items.map((item) => {
    if (item.id === targetId) {
      if (item.title === clean) return item;
      changed = true;
      return { ...item, title: clean };
    }
    if (item.children && item.children.length > 0) {
      const subNext = renameSubtaskInTree(item.children, targetId, clean);
      if (subNext !== item.children) { changed = true; return { ...item, children: subNext }; }
    }
    return item;
  });
  return changed ? next : items;
}

/** 将模型树及其全部节点（最多 4 层）转换为聚焦工作卡提交体，保留因果角色标签与节点详情。 */
export function convertModelTreeToFocusCard(
  treeRoot: apiClient.ModelTreeNodeItem, allNodes: readonly apiClient.ModelTreeNodeItem[],
): ModelTreeFocusCardPayload {
  const treeNodes = allNodes
    .filter((n) => n.treeId === treeRoot.id && n.id !== treeRoot.id)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const byId = new Map(treeNodes.map((n) => [n.id, n]));
  const childrenMap = new Map<string, apiClient.ModelTreeNodeItem[]>();
  const topNodes: apiClient.ModelTreeNodeItem[] = [];

  for (const node of treeNodes) {
    if (node.parentId === treeRoot.id || !byId.has(node.parentId)) {
      topNodes.push(node);
      continue;
    }
    const list = childrenMap.get(node.parentId) ?? [];
    list.push(node);
    childrenMap.set(node.parentId, list);
  }

  let seedNodes: readonly apiClient.ModelTreeNodeItem[] = topNodes;
  let summaryText = treeRoot.content.trim();
  if (topNodes.length === 1) {
    const sole = topNodes[0]!;
    const soleKids = childrenMap.get(sole.id) ?? [];
    if (soleKids.length > 0 && (sole.causalRole === 'root' || sole.title.trim() === treeRoot.title.trim())) {
      seedNodes = soleKids;
      if (summaryText.length === 0 && sole.content.trim().length > 0) summaryText = sole.content.trim();
    }
  }

  const convertNode = (node: apiClient.ModelTreeNodeItem, depth: number): focusHelpers.FocusSubtaskItem => {
    const roleTag = CAUSAL_ROLE_LABEL[node.causalRole] ?? '+因';
    const body = node.content.trim();
    const detail = body.length > 0 ? `[${roleTag}]\n\n${body}` : `[${roleTag}]`;
    const isPivot = node.causalRole === 'gap' || node.causalRole === 'cause_neg';
    const kids = depth < MAX_SUBTASK_DEPTH ? (childrenMap.get(node.id) ?? []) : [];
    const convertedKids = kids.map((k) => convertNode(k, depth + 1));
    return {
      id: `mt_${node.id}`,
      title: node.title.trim() || '未命名节点',
      done: node.truthState === 'verified',
      detail,
      kind: isPivot ? 'pivot' : 'task',
      causalRole: node.causalRole,
      ...(convertedKids.length > 0 ? { children: convertedKids } : {}),
    };
  };

  return {
    id: `mtcard_${treeRoot.id}`,
    title: treeRoot.title.trim() || '模型树',
    summary: summaryText || `来自模型树「${treeRoot.title.trim()}」的因果推理结构。`,
    tags: ['模型树', '因果'],
    subtasks: seedNodes.map((n) => convertNode(n, 1)),
  };
}

function inferMindmapLabelCausalRole(label: string): focusHelpers.FocusCausalRole {
  const clean = label.trim();
  if (/^(?:-|−)|阻碍|调节|抑制|风险|瓶颈/u.test(clean)) return 'cause_neg';
  if (/^[?？]|待验|缺口|假设/u.test(clean)) return 'gap';
  return 'cause_pos';
}

function convertMindmapNodeToSubtask(
  node: domainTypes.MindmapNodeSpec, depth: number,
): focusHelpers.FocusSubtaskItem {
  const role = inferMindmapLabelCausalRole(node.label);
  let kids: focusHelpers.FocusSubtaskItem[] = [];
  if (depth < MAX_SUBTASK_DEPTH) {
    kids = node.children.map((ch) => convertMindmapNodeToSubtask(ch, depth + 1));
  }
  const fullLabel = node.label.trim() || '未命名因素';
  const shortTitle = truncateFocusNodeTitle(fullLabel, FOCUS_TITLE_MAX_UNITS) || fullLabel;
  return {
    id: `diagsub_${node.id}`,
    title: shortTitle,
    done: false,
    causalRole: role,
    kind: role === 'cause_neg' || role === 'gap' ? 'pivot' : 'task',
    ...(fullLabel !== shortTitle ? { detail: fullLabel } : {}),
    ...(kids.length > 0 ? { children: kids } : {}),
  };
}

function inferFlowNodeRole(
  node: domainTypes.FlowchartNodeSpec,
  specType: domainTypes.FlowchartCanvasSpec['type'],
  outEdges: readonly domainTypes.FlowchartEdgeSpec[],
  inEdges: readonly domainTypes.FlowchartEdgeSpec[],
): focusHelpers.FocusCausalRole {
  const outNeg = outEdges.filter((e) => e.polarity === '-').length;
  const outPos = outEdges.filter((e) => e.polarity === '+').length;
  const inNeg = inEdges.filter((e) => e.polarity === '-').length;
  const inPos = inEdges.filter((e) => e.polarity === '+').length;
  if (outNeg > 0 && outNeg >= outPos) return 'cause_neg';
  if (outPos > 0) return 'cause_pos';
  if (inNeg > 0 && inPos === 0) return 'cause_neg';
  if (specType === 'causal' && inEdges.length > 0 && outEdges.length === 0) return 'root';
  if (node.kind === 'decision') return 'gap';
  return 'cause_pos';
}

/** 将对话内嵌导图（因果回路图/流程图/思维导图）转为可增删改的聚焦拼图因素卡提交体。 */
export function convertChatDiagramToFocusCard(
  diagram: canvasEngine.ExtractedChatDiagram,
): Omit<ModelTreeFocusCardPayload, 'id'> & { readonly id?: string } {
  const title = diagram.title.trim() || '商业因果拼图';
  if (diagram.spec.type === 'mindmap') {
    const root = diagram.spec.root;
    const seeds = root.children.length > 0 ? root.children : [root];
    const subtasks = seeds.map((n) => convertMindmapNodeToSubtask(n, 1));
    return {
      title,
      summary: `由思维导图「${title}」转入的拼图因素卡，可在画布继续增删改因素与因果极性。`,
      tags: ['因果模型', '拼图思考'],
      subtasks,
    };
  }

  const spec = diagram.spec;
  const nodeLabelById = new Map(spec.nodes.map((n) => [n.id, n.label]));
  const outById = new Map<string, domainTypes.FlowchartEdgeSpec[]>();
  const inById = new Map<string, domainTypes.FlowchartEdgeSpec[]>();
  for (const e of spec.edges) {
    const outList = outById.get(e.from) ?? [];
    outList.push(e);
    outById.set(e.from, outList);
    const inList = inById.get(e.to) ?? [];
    inList.push(e);
    inById.set(e.to, inList);
  }

  const subtasks: focusHelpers.FocusSubtaskItem[] = spec.nodes.map((n, idx) => {
    const outEdges = outById.get(n.id) ?? [];
    const inEdges = inById.get(n.id) ?? [];
    const role = inferFlowNodeRole(n, spec.type, outEdges, inEdges);
    const lines: string[] = [];
    const fullLabel = n.label.trim() || `因素${String(idx + 1)}`;
    const shortTitle = truncateFocusNodeTitle(fullLabel, FOCUS_TITLE_MAX_UNITS) || fullLabel;
    if (fullLabel !== shortTitle) lines.push(fullLabel);
    for (const oe of outEdges) {
      const targetName = nodeLabelById.get(oe.to) ?? oe.to;
      const edgeHint = oe.polarity === '-' ? '−阻碍/调节' : '+促进/增强';
      const lbl = oe.label.trim() ? `（${oe.label.trim()}）` : '';
      lines.push(`${edgeHint} → ${targetName}${lbl}`);
    }
    for (const ie of inEdges) {
      const srcName = nodeLabelById.get(ie.from) ?? ie.from;
      const edgeHint = ie.polarity === '-' ? '−抑制自' : '+受驱于';
      const lbl = ie.label.trim() ? `（${ie.label.trim()}）` : '';
      lines.push(`${edgeHint} ← ${srcName}${lbl}`);
    }
    return {
      id: `diag_${String(idx + 1)}_${n.id.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 16) || 'n'}`,
      title: shortTitle,
      done: false,
      causalRole: role,
      kind: role === 'cause_neg' || role === 'gap' ? 'pivot' : 'task',
      ...(lines.length > 0 ? { detail: lines.join('\n') } : {}),
    };
  });

  return {
    title,
    summary: `由「${title}」因果回路/导图转入的可编辑拼图因素卡（共 ${String(subtasks.length)} 个因素）。`,
    tags: ['因果模型', '拼图思考'],
    subtasks,
  };
}

function hasSubtaskCausalRole(items: readonly focusHelpers.FocusSubtaskItem[]): boolean {
  for (const item of items) {
    if (item.causalRole !== undefined) return true;
    if (item.children && item.children.length > 0 && hasSubtaskCausalRole(item.children)) return true;
  }
  return false;
}

/** 按标签与来源归类聚焦卡的组合视觉类别（focus / explain / causal / execution）。 */
export function classifyFocusCardCategory(card: focusHelpers.FocusCardItem): FocusGroupCategory {
  const joinedTags = card.tags.join(' ');
  if (
    card.id.startsWith('mt_')
    || card.id.startsWith('mtcard_')
    || /模型树|因果|商业|因素|拼图|回路/u.test(joinedTags)
    || hasSubtaskCausalRole(card.subtasks)
  ) {
    return 'causal';
  }
  if (/解释|说明|示例|流程说明/u.test(joinedTags)) return 'explain';
  if (/执行轨迹|话题路由/u.test(joinedTags)) return 'execution';
  return 'focus';
}

/** 获取组合视觉分类对应的中文分组徽章文案。 */
export function getFocusGroupCategoryLabel(category: FocusGroupCategory): string {
  if (category === 'explain') return '流程与说明';
  if (category === 'causal') return '因果与拼图因素';
  if (category === 'execution') return '执行轨迹';
  return '聚焦';
}


// ======================================= 3. 左→右水平树排版引擎（防重叠主卡栈 + 逐层子叶布局） =======================================

function getVisibleSubtaskChildren(
  item: focusHelpers.FocusSubtaskItem, cardId: string, depth: number, collapsedSubKeys: ReadonlySet<string>,
): readonly focusHelpers.FocusSubtaskItem[] {
  if (depth >= MAX_SUBTASK_DEPTH || !item.children || item.children.length === 0) return [];
  if (collapsedSubKeys.has(`${cardId}:${item.id}`)) return [];
  return item.children;
}

function measureSubtaskTreeMetrics(
  item: focusHelpers.FocusSubtaskItem, cardId: string, isCausalCard: boolean, depth: number,
  prefix: string, idx: number, collapsedSubKeys: ReadonlySet<string>,
): { readonly height: number; readonly spanWidth: number } {
  const pathLabel = prefix ? `${prefix}.${String(idx + 1)}` : String(idx + 1);
  const hasDetail = (typeof item.detail === 'string' && item.detail.trim().length > 0)
    || (typeof item.userNote === 'string' && item.userNote.trim().length > 0);
  const hasChildren = Boolean(item.children && item.children.length > 0 && depth < MAX_SUBTASK_DEPTH);
  const hasDispatcher = focusHelpers.resolveSubtaskDispatcherSessionId(item).length > 0;
  const hasKindIcon = item.kind === 'tool' || item.kind === 'pivot';
  const hasCausal = item.causalRole !== undefined || isCausalCard;
  const nodeW = estimateFocusLeafWidth(
    item.title, pathLabel, true, hasDetail || hasChildren, hasDispatcher, hasKindIcon, hasCausal,
  );
  const kids = getVisibleSubtaskChildren(item, cardId, depth, collapsedSubKeys);
  if (kids.length === 0) return { height: LEAF_NODE_H, spanWidth: nodeW };

  let totalH = (kids.length - 1) * LEAF_ROW_GAP;
  let maxChildSpan = 0;
  kids.forEach((kid, kIdx) => {
    const m = measureSubtaskTreeMetrics(kid, cardId, isCausalCard, depth + 1, pathLabel, kIdx, collapsedSubKeys);
    totalH += m.height;
    if (m.spanWidth > maxChildSpan) maxChildSpan = m.spanWidth;
  });
  return {
    height: Math.max(LEAF_NODE_H, totalH),
    spanWidth: nodeW + LEAF_COL_GAP + maxChildSpan,
  };
}

function measureCardRightTree(
  card: focusHelpers.FocusCardItem,
  collapsedCardIds: ReadonlySet<string>,
  collapsedSubKeys: ReadonlySet<string>,
): { readonly height: number; readonly width: number } {
  if (collapsedCardIds.has(card.id)) return { height: 0, width: 0 };
  if (card.subtasks.length > 0) {
    const isCausalCard = classifyFocusCardCategory(card) === 'causal';
    let totalH = (card.subtasks.length - 1) * LEAF_ROW_GAP;
    let maxSpan = 0;
    card.subtasks.forEach((sub, idx) => {
      const m = measureSubtaskTreeMetrics(sub, card.id, isCausalCard, 1, '', idx, collapsedSubKeys);
      totalH += m.height;
      if (m.spanWidth > maxSpan) maxSpan = m.spanWidth;
    });
    return { height: Math.max(LEAF_NODE_H, totalH), width: LEAF_COL_GAP + maxSpan };
  }
  const pts = focusHelpers.extractCleanSummaryPoints(card.summary, 5);
  if (pts.length >= 2) {
    let maxW = LEAF_MIN_W;
    pts.forEach((label, idx) => {
      const w = estimateFocusLeafWidth(label, String(idx + 1), false, false);
      if (w > maxW) maxW = w;
    });
    const totalH = pts.length * LEAF_NODE_H + (pts.length - 1) * LEAF_ROW_GAP;
    return { height: totalH, width: LEAF_COL_GAP + maxW };
  }
  return { height: 0, width: 0 };
}

/** 计算多张聚焦主卡纵向排布位置（沿 x=0 排布，块高取主卡高与右向树高较大值，彻底防重叠）。 */
export function computeRightwardFocusCardPositions(
  cards: readonly focusHelpers.FocusCardItem[],
  cardHeights: ReadonlyMap<string, number>,
  collapsedCardIds: ReadonlySet<string>,
  collapsedSubKeys: ReadonlySet<string>,
): {
  readonly width: number;
  readonly positions: ReadonlyMap<string, domainTypes.MapPosition>;
  readonly rightSpanByCardId: ReadonlyMap<string, number>;
} {
  const positions = new Map<string, domainTypes.MapPosition>();
  const rightSpanByCardId = new Map<string, number>();
  let cursorY = 0;

  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i]!;
    const leavesExpanded = !collapsedCardIds.has(card.id);
    const cardH = cardHeights.get(card.id) ?? estimateFocusCardHeight(card, leavesExpanded);
    const tree = measureCardRightTree(card, collapsedCardIds, collapsedSubKeys);
    const topExtra = card.knowledgeIds.length > 0 ? CARD_SAT_HEADROOM_Y : 0;
    const bandTop = cursorY + topExtra;
    const blockH = Math.max(cardH, tree.height);
    const cardY = Math.round(bandTop + (blockH - cardH) / 2);

    positions.set(card.id, { x: 0, y: cardY });
    rightSpanByCardId.set(card.id, tree.width);
    cursorY = bandTop + blockH + CARD_STACK_GAP_Y;
  }

  return { width: FOCUS_CARD_W, positions, rightSpanByCardId };
}

function resolveRightwardEdgeStyle(
  item: focusHelpers.FocusSubtaskItem | undefined,
): {
  readonly animated: boolean;
  readonly style: { readonly stroke: string; readonly strokeWidth: number; readonly strokeDasharray?: string };
} {
  if (item?.status === 'error') {
    return { animated: false, style: { stroke: 'var(--jb-err)', strokeWidth: 1.5 } };
  }
  if (item?.causalRole === 'cause_neg') {
    return { animated: false, style: { stroke: 'var(--jb-warn)', strokeWidth: 1.6, strokeDasharray: '5 4' } };
  }
  if (item?.causalRole === 'cause_pos') {
    return { animated: false, style: { stroke: 'var(--jb-cyan)', strokeWidth: 1.6 } };
  }
  if (item?.causalRole === 'gap') {
    return { animated: false, style: { stroke: 'var(--jb-warn)', strokeWidth: 1.4, strokeDasharray: '3 3' } };
  }
  if (item?.causalRole === 'axiom') {
    return { animated: false, style: { stroke: 'var(--jb-accent-bright)', strokeWidth: 1.5 } };
  }
  if (item?.kind === 'pivot') {
    return { animated: false, style: { stroke: 'var(--jb-warn)', strokeWidth: 1.5, strokeDasharray: '5 4' } };
  }
  if (item?.status === 'running') {
    return { animated: true, style: { stroke: 'var(--jb-cyan)', strokeWidth: 1.6 } };
  }
  const stroke = item?.done ? 'var(--jb-ok-border)' : 'var(--jb-cyan-border)';
  return { animated: false, style: { stroke, strokeWidth: 1.4 } };
}

/** 计算全部未折叠聚焦卡的 1~4 级右向子叶坐标与正交圆角连线（含手动偏移传递与最小缝隙硬保底）。 */
export function computeRightwardLeafLayout(input: {
  readonly cards: readonly focusHelpers.FocusCardItem[];
  readonly cardPositions: ReadonlyMap<string, domainTypes.MapPosition>;
  readonly cardHeights?: ReadonlyMap<string, number>;
  readonly cardWidth: number;
  readonly collapsedCardIds: ReadonlySet<string>;
  readonly collapsedSubKeys: ReadonlySet<string>;
  readonly leafOffsets?: Readonly<Record<string, LeafManualOffset>>;
}): { readonly leaves: readonly RightwardLeafSpec[]; readonly edges: readonly xyflow.Edge[] } {
  const leaves: RightwardLeafSpec[] = [];
  const edges: RightwardSmoothEdge[] = [];
  const offsets = input.leafOffsets ?? {};

  const placeSubtasks = (
    card: focusHelpers.FocusCardItem, items: readonly focusHelpers.FocusSubtaskItem[],
    parentNodeId: string, parentIsCard: boolean, parentActualRight: number,
    parentActualCenterY: number, depth: number, prefix: string, ancestorLeafIds: readonly string[],
    isCausalCard: boolean,
  ): void => {
    if (items.length === 0 || depth > MAX_SUBTASK_DEPTH) return;
    const heights = items.map((sub, idx) => measureSubtaskTreeMetrics(
      sub, card.id, isCausalCard, depth, prefix, idx, input.collapsedSubKeys,
    ).height);
    let groupH = (items.length - 1) * LEAF_ROW_GAP;
    for (const h of heights) groupH += h;
    let cursorY = parentActualCenterY - groupH / 2;

    items.forEach((sub, idx) => {
      const spanH = heights[idx] ?? LEAF_NODE_H;
      const centerY = cursorY + spanH / 2;
      cursorY += spanH + LEAF_ROW_GAP;

      const pathLabel = prefix ? `${prefix}.${String(idx + 1)}` : String(idx + 1);
      const leafId = `leaf:${card.id}:${sub.id}`;
      const subKey = `${card.id}:${sub.id}`;
      const hasChildren = Boolean(sub.children && sub.children.length > 0 && depth < MAX_SUBTASK_DEPTH);
      const childrenExpanded = hasChildren && !input.collapsedSubKeys.has(subKey);
      let hiddenDescendantCount = 0;
      if (hasChildren && !childrenExpanded) hiddenDescendantCount = countHiddenSubtaskDescendants(sub, depth);
      const hasDetail = (typeof sub.detail === 'string' && sub.detail.trim().length > 0)
        || (typeof sub.userNote === 'string' && sub.userNote.trim().length > 0);
      const dispatcherSessionId = focusHelpers.resolveSubtaskDispatcherSessionId(sub);
      const hasKindIcon = sub.kind === 'tool' || sub.kind === 'pivot';
      const hasCausal = sub.causalRole !== undefined || isCausalCard;
      const width = estimateFocusLeafWidth(
        sub.title, pathLabel, true, hasDetail || hasChildren, dispatcherSessionId.length > 0, hasKindIcon, hasCausal,
      );

      const autoX = Math.round(parentActualRight + LEAF_COL_GAP);
      const autoY = Math.round(centerY - LEAF_NODE_H / 2);
      const manual = offsets[leafId];
      const dx = manual?.dx ?? 0;
      const dy = manual?.dy ?? 0;
      const finalX = Math.max(Math.round(parentActualRight + LEAF_MIN_GAP_X), Math.round(autoX + dx));
      const finalY = Math.round(autoY + dy);

      leaves.push({
        id: leafId, card, kind: 'subtask', subtask: sub, pathLabel, label: sub.title, dispatcherSessionId,
        done: sub.done, hasChildren, childrenExpanded, hiddenDescendantCount, depth, width,
        autoPos: { x: autoX, y: autoY }, position: { x: finalX, y: finalY },
        parentNodeId, parentRight: parentActualRight, ancestorLeafIds,
      });

      const edgeStyle = resolveRightwardEdgeStyle(sub);
      edges.push({
        id: `edge:${parentNodeId}:${leafId}`,
        source: parentNodeId,
        target: leafId,
        ...(parentIsCard ? { sourceHandle: 'card-right' } : {}),
        type: 'smoothstep',
        pathOptions: { borderRadius: 10, offset: 20 },
        animated: edgeStyle.animated,
        style: edgeStyle.style,
      });

      if (childrenExpanded && sub.children) {
        placeSubtasks(
          card, sub.children, leafId, false, finalX + width, finalY + LEAF_NODE_H / 2,
          depth + 1, pathLabel, [...ancestorLeafIds, leafId], isCausalCard,
        );
      }
    });
  };

  for (const card of input.cards) {
    if (input.collapsedCardIds.has(card.id)) continue;
    const cardPos = input.cardPositions.get(card.id);
    if (!cardPos) continue;
    const cardH = input.cardHeights?.get(card.id) ?? estimateFocusCardHeight(card, true);
    const cardRight = Math.round(cardPos.x + input.cardWidth);
    const cardCenterY = cardPos.y + cardH / 2;

    if (card.subtasks.length > 0) {
      const isCausalCard = classifyFocusCardCategory(card) === 'causal';
      placeSubtasks(card, card.subtasks, card.id, true, cardRight, cardCenterY, 1, '', [], isCausalCard);
      continue;
    }

    const pts = focusHelpers.extractCleanSummaryPoints(card.summary, 5);
    if (pts.length < 2) continue;
    const groupH = pts.length * LEAF_NODE_H + (pts.length - 1) * LEAF_ROW_GAP;
    let cursorY = cardCenterY - groupH / 2;
    pts.forEach((label, idx) => {
      const leafId = `leaf:${card.id}:pt_${String(idx)}`;
      const pathLabel = String(idx + 1);
      const width = estimateFocusLeafWidth(label, pathLabel, false, false);
      const autoX = Math.round(cardRight + LEAF_COL_GAP);
      const autoY = Math.round(cursorY);
      cursorY += LEAF_NODE_H + LEAF_ROW_GAP;
      const manual = offsets[leafId];
      const finalX = Math.max(Math.round(cardRight + LEAF_MIN_GAP_X), Math.round(autoX + (manual?.dx ?? 0)));
      const finalY = Math.round(autoY + (manual?.dy ?? 0));

      leaves.push({
        id: leafId, card, kind: 'point', pathLabel, label, dispatcherSessionId: '', done: false,
        hasChildren: false, childrenExpanded: false, hiddenDescendantCount: 0, depth: 1, width,
        autoPos: { x: autoX, y: autoY }, position: { x: finalX, y: finalY },
        parentNodeId: card.id, parentRight: cardRight, ancestorLeafIds: [],
      });
      const edgeStyle = resolveRightwardEdgeStyle(undefined);
      edges.push({
        id: `edge:${card.id}:${leafId}`,
        source: card.id,
        target: leafId,
        sourceHandle: 'card-right',
        type: 'smoothstep',
        pathOptions: { borderRadius: 10, offset: 20 },
        animated: false,
        style: edgeStyle.style,
      });
    });
  }

  return { leaves, edges };
}


// ======================================= 4. 自动跟随伸缩与拖动的淡虚线分组框 =======================================

interface GroupBoundsAcc {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  memberCount: number;
  category: FocusGroupCategory;
  title: string;
}

function resolveNodeRect(node: GroupableCanvasNode): { readonly w: number; readonly h: number } {
  let w = 0;
  let h = 0;
  if (typeof node.measured?.width === 'number' && node.measured.width > 0) w = node.measured.width;
  if (typeof node.measured?.height === 'number' && node.measured.height > 0) h = node.measured.height;
  if (w === 0 && typeof node.style?.width === 'number') w = node.style.width;
  if (h === 0 && typeof node.style?.height === 'number') h = node.style.height;

  const data = node.data as Record<string, unknown> | undefined;
  if (node.type === 'focusCard') {
    const card = data?.card as focusHelpers.FocusCardItem | undefined;
    const expanded = data?.leavesExpanded === true;
    if (w === 0) w = FOCUS_CARD_W;
    if (h === 0) h = card ? estimateFocusCardHeight(card, expanded) : 220;
    return { w, h };
  }
  if (node.type === 'focusLeaf') {
    if (w === 0) w = LEAF_MIN_W;
    if (h === 0) h = LEAF_NODE_H;
    return { w, h };
  }
  if (node.type === 'satelliteDot') {
    const tier = data?.tier === 2 ? 2 : 1;
    if (w === 0) w = tier === 1 ? 108 : 36;
    if (h === 0) h = tier === 1 ? 30 : 12;
    return { w, h };
  }
  if (node.type === 'diagramNode') {
    const ln = data?.layoutNode as { readonly width?: number; readonly height?: number } | undefined;
    if (w === 0) w = ln?.width ?? 160;
    if (h === 0) h = ln?.height ?? 44;
    return { w, h };
  }
  return { w: w || 160, h: h || 44 };
}

function mergeGroupBound(
  groups: Map<string, GroupBoundsAcc>, key: string, category: FocusGroupCategory, title: string,
  x: number, y: number, w: number, h: number,
): void {
  const existing = groups.get(key);
  if (!existing) {
    groups.set(key, { minX: x, minY: y, maxX: x + w, maxY: y + h, memberCount: 1, category, title });
    return;
  }
  existing.minX = Math.min(existing.minX, x);
  existing.minY = Math.min(existing.minY, y);
  existing.maxX = Math.max(existing.maxX, x + w);
  existing.maxY = Math.max(existing.maxY, y + h);
  existing.memberCount += 1;
}

/** 按卡片组与导图组聚合全部画布节点，生成随展开/收起/拖动实时伸缩的底层淡虚线分组框节点。 */
export function buildAutoSizingGroupFrames(nodes: readonly GroupableCanvasNode[]): FocusGroupFrameFlowNode[] {
  const groups = new Map<string, GroupBoundsAcc>();

  for (const node of nodes) {
    if (node.type === 'focusGroupFrame') continue;
    const data = node.data as Record<string, unknown> | undefined;
    const rect = resolveNodeRect(node);

    if (node.type === 'focusCard' || node.type === 'focusLeaf' || node.type === 'satelliteDot') {
      const card = data?.card as focusHelpers.FocusCardItem | undefined;
      if (!card) continue;
      mergeGroupBound(
        groups, `card:${card.id}`, classifyFocusCardCategory(card), card.title,
        node.position.x, node.position.y, rect.w, rect.h,
      );
      continue;
    }
    if (node.type === 'diagramNode') {
      const diagram = data?.diagram as {
        readonly id?: string; readonly title?: string; readonly kind?: string;
      } | undefined;
      if (!diagram?.id) continue;
      const diagCategory: FocusGroupCategory = diagram.kind === 'causal' ? 'causal' : 'explain';
      mergeGroupBound(
        groups, `diag:${diagram.id}`, diagCategory, diagram.title ?? '流程与说明',
        node.position.x, node.position.y, rect.w, rect.h,
      );
    }
  }

  const frames: FocusGroupFrameFlowNode[] = [];
  for (const [groupKey, acc] of groups.entries()) {
    if (acc.memberCount <= 0) continue;
    const width = Math.max(120, Math.round(acc.maxX - acc.minX + FRAME_PAD_X * 2));
    const height = Math.max(80, Math.round(acc.maxY - acc.minY + FRAME_PAD_TOP + FRAME_PAD_BOTTOM));
    frames.push({
      id: `frame:${groupKey}`,
      type: 'focusGroupFrame',
      position: { x: Math.round(acc.minX - FRAME_PAD_X), y: Math.round(acc.minY - FRAME_PAD_TOP) },
      width,
      height,
      measured: { width, height },
      zIndex: 0,
      draggable: false,
      selectable: false,
      focusable: false,
      style: { width, height, pointerEvents: 'none' },
      data: {
        groupKey,
        category: acc.category,
        badgeLabel: getFocusGroupCategoryLabel(acc.category),
        title: acc.title,
        memberCount: acc.memberCount,
      },
    });
  }
  return frames;
}
