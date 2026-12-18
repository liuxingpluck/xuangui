/**
 * 积木 AI 机器人对话区「聚焦舞台（FocusStagePane）」与「对话态 6 卡位翼展画布层（ChatWingCanvasLayer）」：
 * 1. FocusStagePane：基于 @xyflow/react 呈现 1~5 张自由拖拽工作卡 + 低噪卫星知识小圆点、左侧分栏与右侧详情抽屉；
 * 2. ChatWingCanvasLayer：对话态贴合左右两侧的 6 卡位独立滚动翼展画布层，支持自由拖拽、双击归位与详情抽屉联动；
 * 3. 包含 FocusComposerPill、FocusFloatingPool、FocusCreateCardModal 与 FocusDetailDrawer。
 */
import * as I from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import { Alert, App, Button, Checkbox, Input, Modal, Segmented, Select, Spin, Tooltip } from 'antd';
import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ChangeEvent, type JSX, type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import { useChatStore } from '../../flow.ts';
import { useI18n } from '../../i18n/I18nStore.ts';
import * as canvasEngine from '../../shared/ChatCanvasParser.ts';
import { MarkdownBody } from '../../shared/MarkdownBody.tsx';
import * as overlay from '../../shared/OverlayKeyboard.ts';
import * as posHelper from '../../stores/MapStore.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import { copyTextSafe, extractErrorMessage, formatRelativeTimeLabel } from '../../utils/CommonUtils.ts';
import * as focusHelpers from './FocusStageHelpers.ts';
import { useFocusBoardState } from '../../flow.ts';
import * as treeLayout from './FocusTreeLayout.ts';

export type { FocusedCardRef } from './FocusStageHelpers.ts';
export { buildFocusedCardPromptPrefix } from './FocusStageHelpers.ts';


// ======================================= 1. 模块常量、节点数据结构与基础排版原子 =======================================

const FOCUS_POS_KEY = 'jb.focus.cardPositions.v2';
const LEAF_OFFSET_KEY = 'jb:focus:leafOffsets:v1';
const AUTO_ALIGN_KEY = 'jb:focus:autoAlign:v1';
const WING_OFFSET_KEY = 'jb:focus:wingOffsets:v1';
const VISIBLE_SUBTASKS_LIMIT = 4;
const MAX_SUBTASK_DEPTH = treeLayout.MAX_SUBTASK_DEPTH;
const VOICE_TOGGLE_EVENT = 'jb:voice-toggle';
const VOICE_STATE_EVENT = 'jb:voice-state';
const VOICE_STATE_REQUEST_EVENT = 'jb:voice-state-request';
const PRO_OPTIONS: xyflow.ProOptions = { hideAttribution: true };
const WING_SLOTS: readonly { readonly side: 'left' | 'right'; readonly row: 0 | 1 | 2 }[] = [
  { side: 'left', row: 0 }, { side: 'right', row: 0 }, { side: 'left', row: 1 },
  { side: 'right', row: 1 }, { side: 'left', row: 2 }, { side: 'right', row: 2 },
];

type SatelliteTone = 'verified' | 'blocker' | 'gap';
type WingDragOffset = { readonly x: number; readonly y: number };
type FloatRect = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
type ResizeEdge = 'e' | 'w' | 's' | 'se' | 'sw';
interface DiagramDetailView {
  readonly diagram: canvasEngine.ExtractedChatDiagram;
  readonly selectedLabel: string;
  readonly nodeCount: number;
}
interface SubtaskDetailView {
  readonly card: focusHelpers.FocusCardItem;
  readonly pathLabel: string;
  readonly subtask: focusHelpers.FocusSubtaskItem;
}
type FocusFlowNodeData = {
  readonly card: focusHelpers.FocusCardItem;
  readonly referencedNodes: readonly domainTypes.ThinkingNodeItem[];
  readonly linkedChecklist: domainTypes.ChecklistItem | undefined;
  readonly selected: boolean; readonly hasDetail: boolean;
  readonly leafCount: number; readonly leavesExpanded: boolean;
  readonly readonly: boolean;
  readonly busyKeys: ReadonlySet<string>;
  readonly onOpenKnowledge: (card: focusHelpers.FocusCardItem, nodeId: string) => void;
  readonly onToggleLeaves: (cardId: string) => void;
  readonly onAddRootSubtask: (card: focusHelpers.FocusCardItem) => void;
  readonly onDoubleClickEdit: (card: focusHelpers.FocusCardItem) => void;
  readonly onHide: (cardId: string) => void;
  readonly onToggleSubtask: (cardId: string, subtaskId: string) => void;
  readonly onToggleChecklistDone: (item: domainTypes.ChecklistItem) => void;
};
type FocusLeafNodeData = {
  readonly card: focusHelpers.FocusCardItem; readonly kind: 'subtask' | 'point';
  readonly subtask?: focusHelpers.FocusSubtaskItem;
  readonly pathLabel: string; readonly label: string; readonly dispatcherSessionId: string;
  readonly done: boolean; readonly busy: boolean;
  readonly hasDetail: boolean; readonly hasChildren: boolean; readonly childrenExpanded: boolean;
  readonly hiddenDescendantCount: number; readonly depth: number; readonly isCausalCard: boolean;
  readonly selected: boolean; readonly onTrace: boolean; readonly editing: boolean; readonly readonly: boolean;
  readonly autoPos: domainTypes.MapPosition; readonly parentRight: number;
  readonly ancestorLeafIds: readonly string[];
  readonly onToggle: () => void; readonly onToggleChildren: () => void;
  readonly onOpenDetail: () => void; readonly onDoubleClickEdit: () => void; readonly onAddChild: () => void;
  readonly onCycleCausalRole: () => void; readonly onDelete: () => void;
  readonly onJumpDispatcher: (sessionId: string) => void;
  readonly onStartRename: () => void; readonly onCommitRename: (nextTitle: string) => void;
  readonly onCancelRename: () => void; readonly onHoverChange: (hovered: boolean) => void;
};
type FocusSatelliteNodeData = {
  readonly card: focusHelpers.FocusCardItem; readonly knowledgeNode: domainTypes.ThinkingNodeItem;
  readonly tier: 1 | 2; readonly tone: SatelliteTone; readonly selected: boolean;
  readonly onOpenKnowledge: (card: focusHelpers.FocusCardItem, nodeId: string) => void;
};
type FocusDiagramNodeData = {
  readonly diagram: canvasEngine.ExtractedChatDiagram; readonly layoutNode: domainTypes.CanvasLayoutNode;
  readonly nodeCount: number; readonly selected: boolean;
  readonly onInspect: (detail: DiagramDetailView) => void;
};
type FocusGroupFrameFlowNode = treeLayout.FocusGroupFrameFlowNode;
type FocusCardFlowNode = xyflow.Node<FocusFlowNodeData, 'focusCard'>;
type FocusLeafFlowNode = xyflow.Node<FocusLeafNodeData, 'focusLeaf'>;
type FocusSatelliteFlowNode = xyflow.Node<FocusSatelliteNodeData, 'satelliteDot'>;
type FocusDiagramFlowNode = xyflow.Node<FocusDiagramNodeData, 'diagramNode'>;
type FocusCanvasNode =
  | FocusGroupFrameFlowNode
  | FocusCardFlowNode
  | FocusLeafFlowNode
  | FocusSatelliteFlowNode
  | FocusDiagramFlowNode;

/** 每次布局、拖动或指针选择变化都从同一份节点和边派生高亮，不把颜色写回布局状态。 */
function traceFocusPath(
  nodes: FocusCanvasNode[], edges: xyflow.Edge[], byId: ReadonlyMap<string, FocusCanvasNode>, tracedLeafId: string,
) {
  const hit = byId.get(tracedLeafId);
  if (hit?.type !== 'focusLeaf') return { nodes, edges };
  const traceIds = new Set([hit.id, hit.data.card.id, ...hit.data.ancestorLeafIds]);
  return {
    nodes: nodes.map((node) => {
      if (node.type !== 'focusLeaf' || !traceIds.has(node.id)) return node;
      return { ...node, data: { ...node.data, onTrace: true } };
    }),
    edges: edges.map((edge) => {
      if (!traceIds.has(edge.source) || !traceIds.has(edge.target)) return edge;
      const stroke = edge.style?.stroke === 'var(--jb-warn)' ? 'var(--jb-warn)' : 'var(--jb-cyan)';
      return { ...edge, style: { ...edge.style, stroke, strokeWidth: 2.3 } };
    }),
  };
}


function clampFloatRect(r: FloatRect, cw: number, ch: number, minW: number, maxW: number, minH: number): FloatRect {
  const w = Math.min(maxW, Math.max(1, cw - 16), Math.max(minW, Math.round(r.w)));
  const h = Math.min(Math.max(1, ch - 16), Math.max(minH, Math.round(r.h)));
  const x = Math.max(8, Math.min(Math.max(8, cw - w - 8), Math.round(r.x)));
  const y = Math.max(8, Math.min(Math.max(8, ch - h - 8), Math.round(r.y)));
  return { x, y, w, h };
}

function readStoredFloatRect(storageKey: string): FloatRect | null {
  const raw = focusHelpers.readStorageJson(storageKey) as Partial<FloatRect> | null;
  if (raw && typeof raw.x === 'number' && typeof raw.y === 'number'
    && typeof raw.w === 'number' && typeof raw.h === 'number') {
    return { x: raw.x, y: raw.y, w: raw.w, h: raw.h };
  }
  return null;
}

/** 通用悬浮面板自由拖拽 + 四边/角宽高校准 Hook（持久化至 localStorage，双击顶栏复原）。 */
function useFloatingBox<T extends HTMLElement = HTMLElement>(opts: {
  readonly storageKey: string; readonly minW: number; readonly maxW: number; readonly minH: number;
  readonly active?: boolean; readonly getDefault: (cw: number, ch: number) => FloatRect;
}) {
  const boxRef = useRef<T | null>(null);
  const hasStorageRef = useRef(false);
  const getDefaultRef = useRef(opts.getDefault);
  getDefaultRef.current = opts.getDefault;
  const active = opts.active ?? true;

  const bounds = (): { cw: number; ch: number } => {
    const parent = boxRef.current?.offsetParent as HTMLElement | null | undefined;
    if (parent && parent.clientWidth > 0 && parent.clientHeight > 0) {
      return { cw: parent.clientWidth, ch: parent.clientHeight };
    }
    const cw = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const ch = typeof window !== 'undefined' ? window.innerHeight : 760;
    return { cw, ch };
  };
  const [rect, setRect] = useState<FloatRect>(() => {
    const { cw, ch } = bounds();
    const saved = readStoredFloatRect(opts.storageKey);
    hasStorageRef.current = saved !== null;
    return clampFloatRect(saved ?? opts.getDefault(cw, ch), cw, ch, opts.minW, opts.maxW, opts.minH);
  });
  const [interacting, setInteracting] = useState(false);
  const rectRef = useRef(rect);
  rectRef.current = rect;

  const cancelPointer = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (typeof window === 'undefined' || !active) return undefined;
    const calibrate = (useDef: boolean): void => {
      const { cw, ch } = bounds();
      setRect((prev) => {
        let src = prev;
        if (useDef) src = getDefaultRef.current(cw, ch);
        const next = clampFloatRect(src, cw, ch, opts.minW, opts.maxW, opts.minH);
        if (next.x === prev.x && next.y === prev.y && next.w === prev.w && next.h === prev.h) return prev;
        return next;
      });
    };
    calibrate(!hasStorageRef.current);
    const onResize = (): void => calibrate(false);
    window.addEventListener('resize', onResize);
    const parent = boxRef.current?.offsetParent as HTMLElement | null | undefined;
    let ro: ResizeObserver | undefined;
    if (parent && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(parent);
    }
    return () => {
      cancelPointer.current?.();
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [active, opts.minW, opts.maxW, opts.minH]);

  const startPointer = (ev: ReactPointerEvent<HTMLElement>, mode: 'drag' | ResizeEdge): void => {
    if (ev.button !== 0 || cancelPointer.current) return;
    const targetEl = ev.target as HTMLElement;
    if (mode === 'drag' && targetEl.closest('button, input, textarea, .ant-segmented') !== null) return;
    ev.preventDefault(); ev.stopPropagation();
    const startX = ev.clientX; const startY = ev.clientY;
    const orig = rectRef.current;
    const { pointerId, currentTarget } = ev;
    currentTarget.setPointerCapture(pointerId);
    setInteracting(true);
    const onMove = (m: PointerEvent): void => {
      if (m.pointerId !== pointerId) return;
      const { cw, ch } = bounds();
      const dx = m.clientX - startX; const dy = m.clientY - startY;
      let { x, w, h } = orig;
      let { y } = orig;
      if (mode === 'drag') { x = orig.x + dx; y = orig.y + dy; }
      else {
        if (mode === 'e' || mode === 'se') w = orig.w + dx;
        if (mode === 's' || mode === 'se' || mode === 'sw') h = orig.h + dy;
        if (mode === 'w' || mode === 'sw') {
          const nw = Math.max(opts.minW, Math.min(opts.maxW, orig.w - dx));
          x = orig.x + (orig.w - nw); w = nw;
        }
      }
      rectRef.current = clampFloatRect({ x, y, w, h }, cw, ch, opts.minW, opts.maxW, opts.minH);
      setRect(rectRef.current);
    };
    const finish = (event?: Event): void => {
      if (event instanceof PointerEvent && event.pointerId !== pointerId) return;
      cancelPointer.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      currentTarget.removeEventListener('lostpointercapture', finish);
      if (currentTarget.hasPointerCapture(pointerId)) currentTarget.releasePointerCapture(pointerId);
      setInteracting(false);
      if (event?.type !== 'pointerup') return;
      hasStorageRef.current = true;
      focusHelpers.writeStorageJson(opts.storageKey, rectRef.current);
    };
    cancelPointer.current = finish;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    currentTarget.addEventListener('lostpointercapture', finish);
  };

  const resetRect = (): void => {
    const { cw, ch } = bounds();
    const def = clampFloatRect(opts.getDefault(cw, ch), cw, ch, opts.minW, opts.maxW, opts.minH);
    setRect(def); hasStorageRef.current = true;
    focusHelpers.writeStorageJson(opts.storageKey, def);
  };

  return {
    boxRef, rect, interacting,
    onDragStart: (ev: ReactPointerEvent<HTMLElement>) => startPointer(ev, 'drag'),
    onResizeStart: (edge: ResizeEdge) => (ev: ReactPointerEvent<HTMLElement>) => startPointer(ev, edge),
    resetRect,
  };
}

function FloatResizeHandles(props: {
  readonly onResizeStart: (edge: ResizeEdge) => (ev: ReactPointerEvent<HTMLElement>) => void;
}): JSX.Element {
  return (
    <>
      {(['w', 'e', 's', 'sw', 'se'] as const).map((edge) => (
        <div key={edge} className={`jb-float-resize jb-float-resize--${edge}`}
          onPointerDown={props.onResizeStart(edge)} />
      ))}</>
  );
}

/** 渲染底部对话框正上方的低调聚焦状态胶囊（展示当前聚焦工作卡标题并提供取消锁定按钮）。 */
export function FocusComposerPill(props: {
  readonly card: focusHelpers.FocusedCardRef | null; readonly onClear: () => void;
}): JSX.Element | null {
  if (props.card === null) return null;
  return (
    <div className="jb-focus-composer-pill" role="status" aria-label="当前聚焦工作卡锁定提示">
      <span className="jb-focus-composer-pill__label">🎯 当前聚焦：{props.card.title}</span>
      <button type="button" className="jb-focus-composer-pill__clear" onClick={props.onClear}>× 取消锁定</button></div>
  );
}

function TagPills(props: { readonly tags: readonly string[]; readonly limit?: number }): JSX.Element | null {
  const list = props.limit !== undefined ? props.tags.slice(0, props.limit) : props.tags;
  if (list.length === 0) return null;
  return <div className="jb-focus-tags">{list.map((t) => <span key={t} className="jb-focus-tag">#{t}</span>)}</div>;
}

function FocusTextField(props: {
  readonly id: string; readonly label: string; readonly value: string; readonly placeholder?: string;
  readonly autoSize?: { readonly minRows: number; readonly maxRows: number }; readonly onChange: (v: string) => void;
}): JSX.Element {
  const common = {
    id: props.id, value: props.value, placeholder: props.placeholder,
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => props.onChange(e.target.value),
  };
  let ctrl: JSX.Element;
  if (props.autoSize) ctrl = <Input.TextArea {...common} autoSize={props.autoSize} />;
  else ctrl = <Input {...common} />;
  return (
    <div className="jb-focus-field">
      <label className="jb-focus-field__label" htmlFor={props.id}>{props.label}</label>{ctrl}</div>
  );
}

function SubtaskCheckRow(props: {
  readonly done: boolean; readonly disabled: boolean; readonly ariaLabel: string; readonly text: string;
  readonly nodrag?: boolean; readonly rowClass: string; readonly labelClass: string; readonly onClick: () => void;
}): JSX.Element {
  const btnCls = props.nodrag ? 'jb-focus-check-btn nodrag nopan' : 'jb-focus-check-btn';
  return (
    <div className={props.rowClass} data-done={props.done}>
      <button type="button" className={btnCls} data-done={props.done} disabled={props.disabled}
        aria-label={props.ariaLabel} onClick={(ev) => { ev.stopPropagation(); props.onClick(); }}>
        {props.done && <I.CheckOutlined />}</button>
      <span className={props.labelClass} data-done={props.done}>{props.text}</span></div>
  );
}

function DrawerSec(props: {
  readonly ariaLabel: string; readonly icon: ReactNode; readonly title: ReactNode;
  readonly extra?: ReactNode; readonly children: ReactNode;
}): JSX.Element {
  return (
    <section className="jb-focus-drawer__sec" aria-label={props.ariaLabel}>
      <div className="jb-focus-drawer__sec-head">
        <span className="jb-focus-drawer__sec-title">{props.icon}{props.title}</span>{props.extra}</div>
      {props.children}</section>
  );
}


// ======================================= 2. 聚焦工作卡与卫星知识圆点节点渲染器 =======================================

function inferSatelliteTone(node: domainTypes.ThinkingNodeItem): SatelliteTone {
  const joined = `${node.title} ${node.tags.join(' ')}`.toLowerCase();
  if (/避坑|阻碍|反例|风险|警示|禁止/u.test(joined)) return 'blocker';
  if (/待解|问题|缺口|待办|探索/u.test(joined)) return 'gap';
  return 'verified';
}

function SatelliteDotNodeRenderer(props: xyflow.NodeProps<FocusSatelliteFlowNode>): JSX.Element {
  const { data } = props;
  const isPrimary = data.tier === 1;
  const rawTitle = data.knowledgeNode.title.trim();
  const shortLabel = rawTitle.length > 10 ? `${rawTitle.slice(0, 10)}…` : rawTitle;
  return (
    <Tooltip title={data.knowledgeNode.title} placement="bottom">
      <button type="button" className="jb-sat-dot nodrag nopan" data-tier={String(data.tier)} data-tone={data.tone}
        data-selected={data.selected} aria-label={`查看关联知识：${data.knowledgeNode.title}`}
        onClick={(ev) => { ev.stopPropagation(); data.onOpenKnowledge(data.card, data.knowledgeNode.id); }}>
        <xyflow.Handle type="target" position={xyflow.Position.Top} className="jb-sat-dot__handle" />
        <span className="jb-sat-dot__orb" aria-hidden="true">{data.tone === 'gap' && isPrimary && '?'}</span>
        {isPrimary && <span className="jb-sat-dot__label">{shortLabel}</span>}
        <xyflow.Handle type="source" position={xyflow.Position.Bottom} className="jb-sat-dot__handle" /></button>
    </Tooltip>
  );
}

function buildSatelliteNodesAndEdges(input: {
  readonly cards: readonly focusHelpers.FocusCardItem[];
  readonly cardPositions: ReadonlyMap<string, domainTypes.MapPosition>;
  readonly cardWidth: number; readonly knowledgeById: ReadonlyMap<string, domainTypes.ThinkingNodeItem>;
  readonly selectedKnowledgeId: string;
  readonly onOpenKnowledge: (card: focusHelpers.FocusCardItem, nodeId: string) => void;
}): { readonly nodes: FocusSatelliteFlowNode[]; readonly edges: xyflow.Edge[] } {
  const nodes: FocusSatelliteFlowNode[] = [];
  const edges: xyflow.Edge[] = [];
  const addSat = (
    id: string, src: string, pos: domainTypes.MapPosition, tier: 1 | 2, card: focusHelpers.FocusCardItem,
    kNode: domainTypes.ThinkingNodeItem, alpha: string,
  ): void => {
    nodes.push({
      id, type: 'satelliteDot', position: pos, draggable: false, selectable: false,
      data: {
        card, knowledgeNode: kNode, tier, tone: inferSatelliteTone(kNode),
        selected: input.selectedKnowledgeId === kNode.id, onOpenKnowledge: input.onOpenKnowledge,
      },
    });
    edges.push({
      id: `edge:${src}:${id}`, source: src, target: id,
      ...(tier === 1 ? { sourceHandle: 'card-top' } : {}),
      type: 'smoothstep', animated: false,
      style: { stroke: `rgba(155, 175, 195, ${alpha})`, strokeWidth: 1 },
    });
  };
  const pickKn = (ids: readonly string[], limit: number, skip: Set<string>): domainTypes.ThinkingNodeItem[] => {
    const out: domainTypes.ThinkingNodeItem[] = [];
    for (const id of ids) {
      if (skip.has(id) || out.length >= limit) continue;
      const kn = input.knowledgeById.get(id);
      if (kn !== undefined) { skip.add(id); out.push(kn); }
    }
    return out;
  };
  for (const card of input.cards) {
    const pos = input.cardPositions.get(card.id);
    if (pos === undefined) continue;
    const primarySeen = new Set<string>();
    const primaryKn = pickKn(card.knowledgeIds, 3, primarySeen);
    if (primaryKn.length === 0) continue;
    const centerX = pos.x + Math.round(input.cardWidth / 2);
    const baseY = pos.y - 76;
    primaryKn.forEach((kNode, idx) => {
      const satId = `sat:${card.id}:${kNode.id}`;
      const x = Math.round(centerX + (idx - (primaryKn.length - 1) / 2) * 112 - 54);
      const y = idx === 1 && primaryKn.length === 3 ? baseY - 12 : baseY;
      addSat(satId, card.id, { x, y }, 1, card, kNode, '0.24');
      if (idx !== 0 || kNode.links.length === 0) return;
      const subKn = pickKn(kNode.links, 2, new Set(primarySeen));
      subKn.forEach((subNode, sIdx) => {
        const subX = Math.round(x + 36 + (sIdx - (subKn.length - 1) / 2) * 44);
        addSat(`sat2:${card.id}:${subNode.id}`, satId, { x: subX, y: y - 54 }, 2, card, subNode, '0.14');
      });
    });
  }
  return { nodes, edges };
}

function hasSubtaskDetail(item: focusHelpers.FocusSubtaskItem): boolean {
  return (item.detail?.trim().length ?? 0) > 0 || (item.userNote?.trim().length ?? 0) > 0;
}

function hasFocusCardDetail(card: focusHelpers.FocusCardItem, referencedCount: number): boolean {
  return (card.aiDetail?.trim().length ?? 0) > 0
    || (card.userNote?.trim().length ?? 0) > 0
    || referencedCount > 0
    || card.summary.trim().length > 96;
}

function resolveCardAiDetail(card: focusHelpers.FocusCardItem): string {
  if ((card.aiDetail?.trim().length ?? 0) > 0) return card.aiDetail ?? '';
  if (card.summary.trim().length > 96) return card.summary;
  return '';
}

function getCardTotalLeafCount(card: focusHelpers.FocusCardItem): number {
  if (card.subtasks.length > 0) return focusHelpers.countSubtaskTree(card.subtasks).total;
  const pts = focusHelpers.extractCleanSummaryPoints(card.summary, 5);
  return pts.length >= 2 ? pts.length : 0;
}

function getSubtaskKindMeta(
  kind: focusHelpers.FocusSubtaskItem['kind'],
): { readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn' } {
  if (kind === 'tool') return { label: '工具调用', tone: 'cyan' };
  if (kind === 'pivot') return { label: '关键拐点', tone: 'warn' };
  return { label: '子任务', tone: 'accent' };
}

function getSubtaskStatusMeta(
  sub: focusHelpers.FocusSubtaskItem,
): { readonly label: string; readonly tone: 'accent' | 'cyan' | 'warn' | 'ok' } {
  if (sub.status === 'error') return { label: '异常', tone: 'warn' };
  if (sub.status === 'running') return { label: '执行中', tone: 'cyan' };
  if (sub.status === 'done' || sub.done) return { label: '已完成', tone: 'ok' };
  return { label: '待开始', tone: 'accent' };
}

function renderGroupCategoryIcon(category: treeLayout.FocusGroupCategory): JSX.Element {
  if (category === 'explain') return <I.BulbOutlined />;
  if (category === 'causal') return <I.ApartmentOutlined />;
  if (category === 'execution') return <I.ThunderboltOutlined />;
  return <I.AimOutlined />;
}

function FocusGroupFrameNodeRenderer(props: xyflow.NodeProps<FocusGroupFrameFlowNode>): JSX.Element {
  const { data } = props;
  return (
    <div className="jb-focus-group-frame" data-category={data.category}
      aria-label={`${data.badgeLabel}分组：${data.title}`}>
      <div className="jb-focus-group-frame__head" data-category={data.category}>
        <span className="jb-focus-group-frame__icon" aria-hidden="true">
          {renderGroupCategoryIcon(data.category)}</span>
        <span className="jb-focus-group-frame__badge">{data.badgeLabel}</span>
        <span className="jb-focus-group-frame__sep" aria-hidden="true">·</span>
        <span className="jb-focus-group-frame__title">{data.title}</span></div></div>
  );
}

const SUBTASK_CAUSAL_PILL_META: Readonly<Record<
  focusHelpers.FocusCausalRole,
  { readonly label: string; readonly title: string }
>> = {
  root: { label: '果', title: '核心结果/目标（点击切换为 +促进）' },
  cause_pos: { label: '+促进', title: '正向促进因（点击切换为 −阻碍）' },
  cause_neg: { label: '−阻碍', title: '负向阻碍/调节因（点击切换为 ?拼图）' },
  gap: { label: '?拼图', title: '待验证拼图（点击切换为 公理）' },
  axiom: { label: '公理', title: '底层公理/约束（点击切换为 +促进）' },
};

const DRAWER_CAUSAL_ROLE_OPTIONS: ReadonlyArray<{
  readonly value: focusHelpers.FocusCausalRolePatch;
  readonly label: string;
}> = [
  { value: '', label: '无' },
  { value: 'cause_pos', label: '+促进因' },
  { value: 'cause_neg', label: '−阻碍因' },
  { value: 'gap', label: '?待验拼图' },
  { value: 'axiom', label: '公理' },
];

function getNextCausalRoleCycle(
  cur: focusHelpers.FocusCausalRole | undefined,
): focusHelpers.FocusCausalRole {
  if (cur === 'cause_pos') return 'cause_neg';
  if (cur === 'cause_neg') return 'gap';
  if (cur === 'gap') return 'axiom';
  return 'cause_pos';
}

function getDrawerCausalRoleOptions(
  curRole: focusHelpers.FocusCausalRolePatch,
): ReadonlyArray<{ readonly value: focusHelpers.FocusCausalRolePatch; readonly label: string }> {
  if (curRole === 'root') return [...DRAWER_CAUSAL_ROLE_OPTIONS, { value: 'root', label: '果/目标' }];
  return DRAWER_CAUSAL_ROLE_OPTIONS;
}

function canInspectSubtaskItem(
  card: focusHelpers.FocusCardItem, subtask: focusHelpers.FocusSubtaskItem,
): boolean {
  return hasSubtaskDetail(subtask)
    || subtask.causalRole !== undefined
    || treeLayout.classifyFocusCardCategory(card) === 'causal';
}

function FocusLeafNodeRenderer(props: xyflow.NodeProps<FocusLeafFlowNode>): JSX.Element {
  const { data } = props;
  const [draft, setDraft] = useState(data.label);
  useEffect(() => { if (data.editing) setDraft(data.label); }, [data.editing, data.label]);

  const subKind = data.subtask?.kind ?? 'task';
  let subStatus: string = data.done ? 'done' : 'pending';
  if (data.subtask?.status) subStatus = data.subtask.status;
  const causalRole = data.subtask?.causalRole;
  const showRolePill = !data.editing && data.kind === 'subtask'
    && (causalRole !== undefined || data.isCausalCard);
  const roleMeta = causalRole ? SUBTASK_CAUSAL_PILL_META[causalRole] : undefined;
  const rolePillLabel = roleMeta ? roleMeta.label : '+设极性';
  const rolePillTitle = roleMeta ? roleMeta.title : '设置因果极性（点击设为 +促进）';
  const canGrow = data.kind === 'subtask' && !data.readonly && data.depth < MAX_SUBTASK_DEPTH;
  const canDeleteLeaf = data.kind === 'subtask' && !data.readonly;
  const displayLabel = treeLayout.truncateFocusNodeTitle(data.label, treeLayout.FOCUS_TITLE_MAX_UNITS);
  const hasDispatcher = data.dispatcherSessionId.length > 0;

  const commitRename = (): void => {
    const clean = draft.trim();
    if (clean.length > 0 && clean !== data.label) data.onCommitRename(clean);
    else data.onCancelRename();
  };

  return (
    <div className="jb-focus-leaf" data-done={data.done} data-kind={data.kind}
      data-sub-kind={subKind} data-causal-role={causalRole ?? 'none'} data-status={subStatus}
      data-has-detail={data.hasDetail} data-selected={data.selected} data-trace={data.onTrace}
      data-editing={data.editing}
      onMouseEnter={() => data.onHoverChange(true)} onMouseLeave={() => data.onHoverChange(false)}
      onClick={(ev) => {
        ev.stopPropagation();
        if (data.editing) return;
        data.onOpenDetail();
      }}
      onDoubleClick={(ev) => {
        if ((ev.target as HTMLElement).closest('button, input, textarea') !== null) return;
        ev.stopPropagation();
        if (data.editing || data.readonly) return;
        data.onDoubleClickEdit();
      }}>
      <xyflow.Handle type="target" position={xyflow.Position.Left} className="jb-sat-dot__handle" />
      <div className="jb-focus-leaf__main">
        {data.kind === 'subtask' && (
          <button type="button" className="jb-focus-check-btn nodrag nopan" data-done={data.done}
            disabled={data.busy || data.readonly} aria-label={`勾选子任务：${data.label}`}
            onClick={(ev) => { ev.stopPropagation(); data.onToggle(); }}>
            {data.done && <I.CheckOutlined />}</button>)}
        {data.kind === 'point' && <span className="jb-focus-leaf__dot" aria-hidden="true" />}
        <span className="jb-focus-leaf__path">{data.pathLabel}</span>
        {subKind === 'tool' && <I.ToolOutlined className="jb-focus-leaf__kind-icon jb-focus-leaf__kind-icon--tool" />}
        {subKind === 'pivot' && (
          <I.BranchesOutlined className="jb-focus-leaf__kind-icon jb-focus-leaf__kind-icon--pivot" />)}
        {data.editing && (
          <input className="jb-focus-leaf__input nodrag nopan" autoFocus value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
            onBlur={commitRename}
            onClick={(ev) => ev.stopPropagation()}
            onKeyDown={(ev) => {
              ev.stopPropagation();
              if (ev.nativeEvent.isComposing) return;
              if (ev.key === 'Enter') commitRename();
              if (ev.key === 'Escape') data.onCancelRename();
            }} />)}
        {!data.editing && (
          <Tooltip title={data.label} mouseEnterDelay={0.3}>
            <span className="jb-focus-leaf__label">{displayLabel}</span></Tooltip>)}
        {showRolePill && (
          <Tooltip title={data.readonly ? rolePillLabel : rolePillTitle} mouseEnterDelay={0.35}>
            <button type="button" className="jb-focus-leaf__role-pill nodrag nopan"
              data-role={causalRole ?? 'none'} disabled={data.readonly || data.busy}
              aria-label={`因果极性：${rolePillLabel}`}
              onClick={(ev) => { ev.stopPropagation(); data.onCycleCausalRole(); }}>
              {rolePillLabel}</button></Tooltip>)}
        {!data.editing && (hasDispatcher || data.hasDetail) && (
          <span className="jb-focus-leaf__tail">
            {hasDispatcher && (
              <Tooltip title={`查看分配总控对话（#${data.dispatcherSessionId.slice(-8)}）`}>
                <button type="button" className="jb-focus-leaf__disp-btn nodrag nopan" aria-label="查看分配对话"
                  onClick={(ev) => { ev.stopPropagation(); data.onJumpDispatcher(data.dispatcherSessionId); }}>
                  <span aria-hidden="true">🔀</span><span>查看分配对话</span></button></Tooltip>)}
            {data.hasDetail && (
              <I.FileTextOutlined className="jb-focus-leaf__detail-icon" aria-label="点击查看详细内容" />)}</span>)}</div>
      {canDeleteLeaf && (
        <Tooltip title="移除该因素（AI 下一轮将按最新画布思考）" mouseEnterDelay={0.4}>
          <button type="button" className="jb-focus-leaf__del nodrag nopan"
            disabled={data.busy} aria-label={`移除因素：${data.label}`}
            onClick={(ev) => { ev.stopPropagation(); data.onDelete(); }}>
            <I.CloseOutlined /></button></Tooltip>)}
      {canGrow && (
        <button type="button" className="jb-focus-leaf__add nodrag nopan"
          title="生长下一层子节点" aria-label={`为 ${data.label} 新增子节点`}
          onClick={(ev) => { ev.stopPropagation(); data.onAddChild(); }}>
          <I.PlusOutlined /></button>)}
      {data.hasChildren && data.childrenExpanded && (
        <button type="button" className="jb-focus-leaf__fold-btn nodrag nopan"
          title="折叠此分支" aria-label={`折叠 ${data.label} 下级分支`}
          onClick={(ev) => { ev.stopPropagation(); data.onToggleChildren(); }}>−</button>)}
      {data.hasChildren && !data.childrenExpanded && data.hiddenDescendantCount > 0 && (
        <button type="button" className="jb-focus-leaf__circle-badge nodrag nopan"
          title={`点击展开隐藏的 ${String(data.hiddenDescendantCount)} 个子节点`}
          aria-label={`展开 ${data.label} 隐藏子节点`}
          onClick={(ev) => { ev.stopPropagation(); data.onToggleChildren(); }}>
          {treeLayout.formatCircledCount(data.hiddenDescendantCount)}</button>)}
      <xyflow.Handle type="source" position={xyflow.Position.Right} className="jb-sat-dot__handle" />
    </div>
  );
}

function DiagramCanvasNodeRenderer(props: xyflow.NodeProps<FocusDiagramFlowNode>): JSX.Element {
  const { layoutNode, diagram, nodeCount, selected, onInspect } = props.data;
  let cls = `jb-rf-chat-node jb-rf-chat-node--${layoutNode.variant} jb-stage-diag-node`;
  if (layoutNode.branchIndex >= 0) cls += ` jb-rf-chat-node--branch-${String(layoutNode.branchIndex % 4)}`;
  return (
    <div className={cls} data-selected={selected}
      style={{ width: layoutNode.width, minHeight: layoutNode.height, fontSize: layoutNode.fontSize }}
      title={layoutNode.label}
      onClick={(ev) => { ev.stopPropagation(); onInspect({ diagram, selectedLabel: layoutNode.label, nodeCount }); }}>
      <xyflow.Handle type="target" position={xyflow.Position.Top} className="jb-sat-dot__handle" />
      <span>{layoutNode.lines.join('\n')}</span>
      <xyflow.Handle type="source" position={xyflow.Position.Bottom} className="jb-sat-dot__handle" />
    </div>
  );
}

function buildFocusLeafNodesAndEdges(input: {
  readonly cards: readonly focusHelpers.FocusCardItem[];
  readonly cardPositions: ReadonlyMap<string, domainTypes.MapPosition>;
  readonly cardHeights?: ReadonlyMap<string, number>;
  readonly cardWidth: number;
  readonly collapsedCardIds: ReadonlySet<string>;
  readonly collapsedSubKeys: ReadonlySet<string>;
  readonly leafOffsets?: Readonly<Record<string, treeLayout.LeafManualOffset>>;
  readonly editingLeafId: string;
  readonly readonly: boolean;
  readonly knowledgeById: ReadonlyMap<string, domainTypes.ThinkingNodeItem>;
  readonly selectedSubtaskKey: string;
  readonly busyKeys: ReadonlySet<string>;
  readonly onToggleSubtask: (cardId: string, subtaskId: string) => void;
  readonly onToggleSubChildren: (subKey: string) => void;
  readonly onOpenSubtaskDetail: (detail: SubtaskDetailView) => void;
  readonly onEditSubtaskDetail: (detail: SubtaskDetailView) => void;
  readonly onSelectLeafTrace: (leafId: string) => void;
  readonly onHoverLeaf: (leafId: string, hovered: boolean) => void;
  readonly onAddChildSubtask: (card: focusHelpers.FocusCardItem, parentSubtaskId: string) => void;
  readonly onCycleSubtaskRole: (
    card: focusHelpers.FocusCardItem, subtaskId: string, nextRole: focusHelpers.FocusCausalRole,
  ) => void;
  readonly onDeleteSubtask: (cardId: string, subtaskId: string) => void;
  readonly onStartRenameLeaf: (leafId: string) => void;
  readonly onCommitRenameLeaf: (card: focusHelpers.FocusCardItem, subtaskId: string, nextTitle: string) => void;
  readonly onCancelRenameLeaf: () => void;
  readonly onJumpDispatcher: (sessionId: string) => void;
  readonly onSelectCard: (card: focusHelpers.FocusCardItem) => void;
  readonly onEditCard: (card: focusHelpers.FocusCardItem) => void;
}): { readonly nodes: FocusLeafFlowNode[]; readonly edges: xyflow.Edge[] } {
  const built = treeLayout.computeRightwardLeafLayout({
    cards: input.cards, cardPositions: input.cardPositions, cardHeights: input.cardHeights,
    cardWidth: input.cardWidth, collapsedCardIds: input.collapsedCardIds,
    collapsedSubKeys: input.collapsedSubKeys, leafOffsets: input.leafOffsets,
  });

  const nodes: FocusLeafFlowNode[] = built.leaves.map((spec) => {
    const sub = spec.kind === 'subtask' ? spec.subtask : undefined;
    const subKey = sub ? `${spec.card.id}:${sub.id}` : '';
    const refCount = focusHelpers.resolveReferencedKnowledgeNodes(spec.card.knowledgeIds, input.knowledgeById).length;
    const isCausalCard = treeLayout.classifyFocusCardCategory(spec.card) === 'causal';
    let detailFlag = hasFocusCardDetail(spec.card, refCount);
    if (sub !== undefined) detailFlag = hasSubtaskDetail(sub);
    const canOpenSubDetail = sub !== undefined && (detailFlag || isCausalCard || sub.causalRole !== undefined);
    const isLeafBusy = sub !== undefined && (
      input.busyKeys.has(`sub:${spec.card.id}:${sub.id}`)
      || input.busyKeys.has(`role:${spec.card.id}:${sub.id}`)
      || input.busyKeys.has(`delsub:${spec.card.id}:${sub.id}`)
    );

    return {
      id: spec.id,
      type: 'focusLeaf',
      position: spec.position,
      zIndex: 2,
      draggable: !input.readonly,
      selectable: false,
      style: { width: spec.width },
      data: {
        card: spec.card, kind: spec.kind, subtask: sub, pathLabel: spec.pathLabel,
        label: spec.label, dispatcherSessionId: spec.dispatcherSessionId, done: spec.done,
        busy: isLeafBusy,
        hasDetail: detailFlag, hasChildren: spec.hasChildren, childrenExpanded: spec.childrenExpanded,
        hiddenDescendantCount: spec.hiddenDescendantCount, depth: spec.depth, isCausalCard,
        selected: sub !== undefined && input.selectedSubtaskKey === subKey,
        onTrace: false, editing: !input.readonly && input.editingLeafId === spec.id, readonly: input.readonly,
        autoPos: spec.autoPos, parentRight: spec.parentRight, ancestorLeafIds: spec.ancestorLeafIds,
        onToggle: () => { if (sub !== undefined) input.onToggleSubtask(spec.card.id, sub.id); },
        onToggleChildren: () => { if (sub !== undefined) input.onToggleSubChildren(subKey); },
        onOpenDetail: () => {
          input.onSelectLeafTrace(spec.id);
          if (canOpenSubDetail) {
            input.onOpenSubtaskDetail({ card: spec.card, pathLabel: spec.pathLabel, subtask: sub });
          } else if (sub === undefined && detailFlag) {
            input.onSelectCard(spec.card);
          }
        },
        onDoubleClickEdit: () => {
          input.onSelectLeafTrace(spec.id);
          if (sub !== undefined) {
            input.onEditSubtaskDetail({ card: spec.card, pathLabel: spec.pathLabel, subtask: sub });
          } else {
            input.onEditCard(spec.card);
          }
        },
        onAddChild: () => { if (sub !== undefined) input.onAddChildSubtask(spec.card, sub.id); },
        onCycleCausalRole: () => {
          if (sub !== undefined) input.onCycleSubtaskRole(spec.card, sub.id, getNextCausalRoleCycle(sub.causalRole));
        },
        onDelete: () => { if (sub !== undefined) input.onDeleteSubtask(spec.card.id, sub.id); },
        onJumpDispatcher: input.onJumpDispatcher,
        onStartRename: () => { if (sub !== undefined) input.onStartRenameLeaf(spec.id); },
        onCommitRename: (nextTitle: string) => {
          if (sub !== undefined) input.onCommitRenameLeaf(spec.card, sub.id, nextTitle);
        },
        onCancelRename: input.onCancelRenameLeaf,
        onHoverChange: (hovered: boolean) => input.onHoverLeaf(spec.id, hovered),
      },
    };
  });
  return { nodes, edges: [...built.edges] };
}

function buildMultiDiagramNodesAndEdges(input: {
  readonly diagrams: readonly canvasEngine.ExtractedChatDiagram[];
  readonly startOffset: domainTypes.MapPosition;
  readonly selectedLabel: string;
  readonly onInspect: (detail: DiagramDetailView) => void;
}): { readonly nodes: FocusDiagramFlowNode[]; readonly edges: xyflow.Edge[] } {
  if (input.diagrams.length === 0) return { nodes: [], edges: [] };
  const nodes: FocusDiagramFlowNode[] = [];
  const edges: xyflow.Edge[] = [];
  let cursorY = input.startOffset.y;

  for (const diagram of input.diagrams) {
    const layout = canvasEngine.computeChatCanvasLayout({ spec: diagram.spec });
    const prefix = `diag:${diagram.id}:`;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const ln of layout.nodes) {
      if (ln.y < minY) minY = ln.y;
      if (ln.y + ln.height > maxY) maxY = ln.y + ln.height;
    }
    const baseShiftY = Number.isFinite(minY) ? cursorY - minY : cursorY;
    for (const ln of layout.nodes) {
      nodes.push({
        id: `${prefix}${ln.id}`, type: 'diagramNode', zIndex: 2,
        position: { x: Math.round(input.startOffset.x + ln.x), y: Math.round(baseShiftY + ln.y) },
        draggable: true, selectable: false,
        data: {
          diagram, layoutNode: ln, nodeCount: layout.nodeCount,
          selected: input.selectedLabel === ln.label, onInspect: input.onInspect,
        },
      });
    }
    let diagEdgeType = 'default';
    if (layout.kind === 'flowchart' || layout.kind === 'causal') diagEdgeType = 'smoothstep';
    for (const e of layout.edges) {
      const isNeg = e.polarity === '-' || e.isBackEdge;
      const isPos = !isNeg && e.polarity === '+';
      let stroke = 'var(--jb-accent-border)';
      if (isNeg) stroke = 'var(--jb-warn)';
      else if (isPos) stroke = 'var(--jb-cyan)';
      let markerEnd: xyflow.EdgeMarkerType | undefined;
      if (e.hasArrow) markerEnd = { type: xyflow.MarkerType.ArrowClosed, width: 15, height: 15, color: stroke };
      edges.push({
        id: `${prefix}${e.id}`, source: `${prefix}${e.source}`, target: `${prefix}${e.target}`,
        type: diagEdgeType,
        label: e.label || undefined, animated: e.isBackEdge, markerEnd,
        style: {
          stroke,
          strokeWidth: isNeg || isPos ? 1.8 : 1.6,
          strokeDasharray: isNeg ? '5 4' : undefined,
        },
      });
    }
    let diagH = 220;
    if (Number.isFinite(minY) && Number.isFinite(maxY)) diagH = Math.max(180, maxY - minY);
    cursorY += Math.round(diagH + 88);
  }
  return { nodes, edges };
}

function FocusCardNodeRenderer(nodeProps: xyflow.NodeProps<FocusCardFlowNode>): JSX.Element {
  const { data } = nodeProps;
  const { card, referencedNodes, linkedChecklist } = data;
  let maxSummaryLines = 2;
  if (data.leavesExpanded && data.leafCount > 0) maxSummaryLines = 1;
  const points = focusHelpers.extractCleanSummaryPoints(card.summary, maxSummaryLines);
  const updatedText = formatRelativeTimeLabel({ timestamp: card.updatedAt });
  const isTrace = focusHelpers.isTraceFocusCard(card);
  const cardKind = isTrace ? 'trace' : 'focus';
  const badge = focusHelpers.getFocusCardBadge(card);
  const subStats = focusHelpers.countSubtaskTree(card.subtasks);
  const subPct = subStats.total > 0 ? Math.round((subStats.done / subStats.total) * 100) : 0;
  // 原生 disabled 会让按钮失焦，新增成功时就无法判断用户是否仍停在这里。
  const addingChild = data.busyKeys.has(`addsub:${card.id}`);

  return (
    <>
      <xyflow.Handle id="card-top" type="source" position={xyflow.Position.Top} className="jb-sat-dot__handle" />
      <article className="jb-focus-card" data-card-kind={cardKind} data-selected={data.selected}
        data-overflow={card.isOverflowBucket} data-has-detail={data.hasDetail}
        onDoubleClick={(ev) => {
          if ((ev.target as HTMLElement).closest('button, input, textarea') !== null) return;
          ev.stopPropagation();
          if (!data.readonly) data.onDoubleClickEdit(card);
        }}>
        <div className="jb-focus-card__head">
          <div className="jb-focus-card__badges">
            <span className="jb-focus-type-pill" data-tone={badge.tone}>{badge.label}</span>
            {updatedText.length > 0 && <span className="jb-focus-time">{updatedText}</span>}</div>
          <div className="jb-focus-card__actions">
            {!data.readonly && !card.isOverflowBucket && (
              <Tooltip title="在右侧生长一级子节点">
                <button type="button" className="jb-focus-icon-mini nodrag nopan"
                  aria-label={`为 ${card.title} 在右侧生长一级子节点`}
                  aria-disabled={addingChild}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (!addingChild) data.onAddRootSubtask(card);
                  }}>
                  <I.PlusOutlined /></button></Tooltip>)}
            {data.leafCount > 0 && (
              <Tooltip title={data.leavesExpanded ? '收起画布子叶节点' : '在画布展开子叶节点'}>
                <button type="button" className="jb-focus-icon-mini nodrag nopan" data-active={data.leavesExpanded}
                  aria-label="切换画布子叶节点" onClick={(ev) => { ev.stopPropagation(); data.onToggleLeaves(card.id); }}>
                  <I.ApartmentOutlined /></button></Tooltip>)}
            {!data.readonly && !card.isOverflowBucket && (
              <Tooltip title="取消聚焦，隐藏至待聚焦池（绝不删除）">
                <button type="button" className="jb-focus-icon-mini nodrag nopan"
                  aria-label={`隐藏聚焦卡：${card.title}`} disabled={data.busyKeys.has(`hide:${card.id}`)}
                  onClick={(ev) => { ev.stopPropagation(); data.onHide(card.id); }}>
                  <I.EyeInvisibleOutlined /></button></Tooltip>)}</div></div>
        <h3 className="jb-focus-card__title">{card.title}</h3>
        {points.length > 0 && (
          <div className="jb-focus-card__summary">
            {points.map((l, i) => <p key={`${card.id}-pt-${String(i)}`} className="jb-focus-card__point">{l}</p>)}
          </div>)}
        <TagPills tags={card.tags} limit={3} />
        {card.subtasks.length > 0 && (
          <div className="jb-focus-card__tasks">
            <div className="jb-focus-card__tasks-head">
              <span className="jb-focus-card__tasks-label">
                {isTrace ? <I.ApartmentOutlined /> : <I.CheckSquareOutlined />}
                <span>{isTrace ? '执行步骤' : '子叶进度'}</span></span>
              <span className="jb-focus-count-chip">{String(subStats.done)}/{String(subStats.total)}</span></div>
            <div className="jb-focus-progress" aria-hidden="true">
              <div className="jb-focus-progress__bar" style={{ width: `${String(subPct)}%` }} /></div>
            {!data.leavesExpanded && (
              <div className="jb-focus-card__task-list">
                {card.subtasks.slice(0, VISIBLE_SUBTASKS_LIMIT).map((sub) => (
                  <SubtaskCheckRow key={sub.id} nodrag done={sub.done}
                    disabled={data.readonly || data.busyKeys.has(`sub:${card.id}:${sub.id}`)}
                    ariaLabel={`勾选子任务：${sub.title}`}
                    text={sub.title} rowClass="jb-focus-card__task-row" labelClass="jb-focus-card__task-name"
                    onClick={() => data.onToggleSubtask(card.id, sub.id)} />
                ))}</div>)}</div>)}
        {card.subtasks.length === 0 && linkedChecklist !== undefined && (
          <div className="jb-focus-card__tasks">
            <SubtaskCheckRow nodrag done={linkedChecklist.done}
              disabled={data.readonly || data.busyKeys.has(`chk:${linkedChecklist.id}`)}
              ariaLabel={`切换工作清单完成态：${linkedChecklist.title}`} text={`关联清单：${linkedChecklist.title}`}
              rowClass="jb-focus-card__task-row" labelClass="jb-focus-card__task-name"
              onClick={() => data.onToggleChecklistDone(linkedChecklist)} /></div>)}
        {referencedNodes.length > 0 && (
          <div className="jb-focus-card__refs">
            {referencedNodes.map((kn) => (
              <button key={kn.id} type="button" className="jb-focus-kn-pill nodrag nopan"
                title={`点击阅读引用知识：${kn.title}`}
                onClick={(ev) => { ev.stopPropagation(); data.onOpenKnowledge(card, kn.id); }}>
                <I.BookOutlined /><span className="jb-focus-kn-pill__text">{kn.title}</span></button>
            ))}</div>)}</article>
      <xyflow.Handle id="card-right" type="source" position={xyflow.Position.Right} className="jb-sat-dot__handle" /></>
  );
}

const FOCUS_FLOW_NODE_TYPES: xyflow.NodeTypes = {
  focusGroupFrame: memo(FocusGroupFrameNodeRenderer),
  focusCard: memo(FocusCardNodeRenderer),
  focusLeaf: memo(FocusLeafNodeRenderer),
  satelliteDot: memo(SatelliteDotNodeRenderer),
  diagramNode: memo(DiagramCanvasNodeRenderer),
};


// ======================================= 3. 未聚焦卡片池、新建弹窗与右侧滑出详情抽屉 =======================================

function FocusFloatingPool(props: {
  readonly botId: string; readonly hiddenCards: readonly focusHelpers.FocusCardItem[];
  readonly unlitChecklists: readonly domainTypes.ChecklistItem[];
  readonly modelTrees: readonly apiClient.ModelTreeNodeItem[];
  readonly modelTreeNodes: readonly apiClient.ModelTreeNodeItem[];
  readonly busyKeys: ReadonlySet<string>;
  readonly onShowHiddenCard: (cardId: string) => void;
  readonly onAddChecklistCard: (item: domainTypes.ChecklistItem) => void;
  readonly onAddModelTreeCard: (tree: apiClient.ModelTreeNodeItem) => void;
}): JSX.Element {
  const [searchText, setSearchText] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [tracePoolOpen, setTracePoolOpen] = useState(false);
  useEffect(() => { setSearchText(''); setTagFilter(''); setTracePoolOpen(false); }, [props.botId]);

  const kw = searchText.trim().toLowerCase();
  const tagOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tags of [...props.hiddenCards.map((c) => c.tags), ...props.unlitChecklists.map((i) => i.tags)]) {
      for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    if (props.modelTrees.length > 0) counts.set('模型树', props.modelTrees.length);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map((e) => e[0]);
  }, [props.hiddenCards, props.unlitChecklists, props.modelTrees.length]);

  const matches = (title: string, tags: readonly string[]): boolean => {
    if (tagFilter.length > 0 && !tags.includes(tagFilter)) return false;
    if (kw.length === 0) return true;
    return title.toLowerCase().includes(kw) || tags.some((t) => t.toLowerCase().includes(kw));
  };
  const hiddenList = props.hiddenCards.filter((c) => matches(c.title, c.tags));
  const hiddenFocusList = hiddenList.filter((c) => !focusHelpers.isTraceFocusCard(c));
  const hiddenTraceList = hiddenList.filter((c) => focusHelpers.isTraceFocusCard(c));
  const modelTreeList = props.modelTrees.filter((t) => matches(t.title, ['模型树']));
  const unlitList = props.unlitChecklists.filter((i) => matches(i.title, i.tags));

  const nodeCountByTreeId = useMemo(() => {
    const map = new Map<string, number>();
    for (const n of props.modelTreeNodes) {
      map.set(n.treeId, (map.get(n.treeId) ?? 0) + 1);
    }
    return map;
  }, [props.modelTreeNodes]);

  type PoolEntry = {
    readonly id: string; readonly title: string; readonly tags: readonly string[];
    readonly busy: boolean; readonly onClick: () => void;
  };
  const renderPoolItem = (e: PoolEntry): JSX.Element => (
    <button key={e.id} type="button" className="jb-focus-pool__item" disabled={e.busy} onClick={e.onClick}>
      <div className="jb-focus-pool__item-top">
        <span className="jb-focus-pool__item-title">{e.title}</span>
        <I.PlusCircleOutlined className="jb-focus-pool__item-add" /></div>
      {e.tags.length > 0 && (
        <div className="jb-focus-pool__item-tags">{e.tags.slice(0, 3).map((t) => <span key={t}>#{t}</span>)}</div>
      )}</button>
  );
  const renderGroup = (title: string, emptyText: string, entries: readonly PoolEntry[], overflowCount?: number) => (
    <div className="jb-focus-pool__group">
      <div className="jb-focus-pool__group-title">{title}</div>
      {entries.length === 0 && <div className="jb-focus-muted-hint">{emptyText}</div>}
      {entries.map(renderPoolItem)}
      {overflowCount !== undefined && overflowCount > 0 && (
        <div className="jb-focus-muted-hint">仅展示前 30 项，还有 {String(overflowCount)} 项可通过上方检索定位</div>)}</div>
  );
  const toHiddenEntry = (c: focusHelpers.FocusCardItem): PoolEntry => ({
    id: c.id, title: c.title, tags: c.tags, busy: props.busyKeys.has(`show:${c.id}`),
    onClick: () => props.onShowHiddenCard(c.id),
  });
  const traceToggleIcon = tracePoolOpen ? <I.DownOutlined /> : <I.RightOutlined />;

  return (
    <div className="jb-focus-pool-inline" aria-label="待聚焦任务列表">
      <div className="jb-focus-pool__search">
        <Input size="small" allowClear prefix={<I.SearchOutlined />} placeholder="搜隐藏卡、模型树、工作清单或标签…"
          value={searchText} onChange={(ev) => setSearchText(ev.target.value)} />
        {tagOptions.length > 0 && (
          <div className="jb-focus-pool__tags">
            <button type="button" className="jb-focus-pool__tag-btn" data-active={tagFilter.length === 0}
              onClick={() => setTagFilter('')}>全部</button>
            {tagOptions.map((tag) => (
              <button key={tag} type="button" className="jb-focus-pool__tag-btn" data-active={tagFilter === tag}
                onClick={() => setTagFilter((prev) => (prev === tag ? '' : tag))}>#{tag}</button>
            ))}</div>)}</div>
      <div className="jb-focus-pool__body">
        {renderGroup(`重点聚焦卡 (${String(hiddenFocusList.length)})`, '暂无已隐藏的重点聚焦卡片',
          hiddenFocusList.map(toHiddenEntry))}
        <div className="jb-focus-pool__group">
          <button type="button" className="jb-focus-pool__group-toggle" aria-expanded={tracePoolOpen}
            onClick={() => setTracePoolOpen((prev) => !prev)}>
            {traceToggleIcon}
            <span>历史执行步骤 ({String(hiddenTraceList.length)})</span></button>
          {tracePoolOpen && hiddenTraceList.length === 0 && (
            <div className="jb-focus-muted-hint">暂无已隐藏的历史执行步骤卡片</div>)}
          {tracePoolOpen && hiddenTraceList.map((c) => renderPoolItem(toHiddenEntry(c)))}</div>
        {renderGroup(`模型树库（一键上画布） (${String(modelTreeList.length)})`, '暂无已保存的模型树',
          modelTreeList.map((tree) => {
            const cnt = nodeCountByTreeId.get(tree.id) ?? 0;
            return {
              id: tree.id, title: tree.title, tags: ['模型树', `${String(cnt)}节点`],
              busy: props.busyKeys.has(`mt:${tree.id}`),
              onClick: () => props.onAddModelTreeCard(tree),
            };
          }))}
        {renderGroup(`工作清单未亮起 (${String(unlitList.length)})`, '暂无可拉入的待办工作清单卡',
          unlitList.slice(0, 30).map((i) => ({
            id: i.id, title: i.title, tags: i.tags, busy: props.busyKeys.has(`add:${i.id}`),
            onClick: () => props.onAddChecklistCard(i),
          })), unlitList.length - 30)}</div></div>
  );
}

function FocusCreateCardModal(props: {
  readonly open: boolean; readonly submitting: boolean; readonly onCancel: () => void;
  readonly onSubmit: (input: {
    readonly title: string; readonly tagsText: string; readonly subtasksText: string; readonly summary: string;
  }) => Promise<boolean>;
}): JSX.Element {
  const [form, setForm] = useState({ title: '', tagsText: '', subtasksText: '', summary: '' });
  const setF = (patch: Partial<typeof form>): void => setForm((p) => ({ ...p, ...patch }));
  const applyCausalTemplate = (): void => {
    setForm((p) => ({
      title: p.title.trim() || '新商业因果模型',
      tagsText: '因果模型, 拼图思考',
      subtasksText: [
        '核心价值主张 (+促进)',
        '获客渠道效率 (+促进)',
        '获客与履约成本 (−阻碍)',
        '关键复购阈值 (?拼图)',
      ].join('\n'),
      summary: '用商业因果与拼图框架拆解核心增长驱动力（+促进）、调节阻碍（−阻碍）与待验拼图（?拼图）。',
    }));
  };
  const handleOk = async (): Promise<void> => {
    if (props.submitting) return;
    if (await props.onSubmit(form)) setForm({ title: '', tagsText: '', subtasksText: '', summary: '' });
  };
  const modalTitle = (
    <div className="jb-focus-create-head">
      <span>新建聚焦工作卡</span>
      <Button size="small" type="dashed" icon={<I.ApartmentOutlined />} onClick={applyCausalTemplate}>
        + 商业因果/拼图卡模板</Button></div>
  );
  return (
    <Modal open={props.open} title={modalTitle} okText="点亮到画布" cancelText="取消"
      confirmLoading={props.submitting} width={540} onOk={() => void handleOk()} onCancel={props.onCancel}>
      <div className="jb-focus-create-form">
        <FocusTextField id="jb-focus-new-title" label="工作卡标题" placeholder="例如：本地 AI 生图 1K 极速优化"
          value={form.title} onChange={(title) => setF({ title })} />
        <FocusTextField id="jb-focus-new-tags" label="标签（逗号或空格分隔，可选）"
          placeholder="例如：性能优化, Blackwell, 生图" value={form.tagsText} onChange={(tagsText) => setF({ tagsText })} />
        <FocusTextField id="jb-focus-new-subs" label="子任务清单（每行一条，可选）"
          autoSize={{ minRows: 3, maxRows: 6 }} placeholder={'盘点模型基准耗时\n验证 FP4/SageAttention 提速倍数'}
          value={form.subtasksText} onChange={(subtasksText) => setF({ subtasksText })} />
        <FocusTextField id="jb-focus-new-summary" label="核心要点 / 背景说明（支持 Markdown，可选）"
          autoSize={{ minRows: 4, maxRows: 10 }} placeholder="写下当前目标、边界约束或推进要点…"
          value={form.summary} onChange={(summary) => setF({ summary })} /></div>
    </Modal>
  );
}

function DrawerSubtaskTreeRows(props: {
  readonly card: focusHelpers.FocusCardItem;
  readonly items: readonly focusHelpers.FocusSubtaskItem[];
  readonly prefix: string; readonly depth: number;
  readonly busyKeys: ReadonlySet<string>;
  readonly readonly?: boolean;
  readonly onToggleSubtask: (args: { readonly cardId: string; readonly subtaskId: string }) => Promise<void>;
  readonly onOpenSubtask?: (detail: SubtaskDetailView) => void;
  readonly onJumpDispatcher?: (sessionId: string) => void;
}): JSX.Element {
  return (
    <div className="jb-focus-drawer__task-list">
      {props.items.map((sub, idx) => {
        const pathLabel = props.prefix ? `${props.prefix}.${String(idx + 1)}` : String(idx + 1);
        const detailOk = canInspectSubtaskItem(props.card, sub);
        const dispSid = focusHelpers.resolveSubtaskDispatcherSessionId(sub);
        const indentPx = Math.min(3, props.depth) * 14;
        return (
          <div key={sub.id} className="jb-focus-drawer__task-branch" style={{ marginLeft: indentPx }}>
            <div className="jb-focus-drawer__task-card" data-done={sub.done} data-has-detail={detailOk}>
              <div className="jb-focus-drawer__task-head">
                <SubtaskCheckRow done={sub.done}
                  disabled={props.readonly || props.busyKeys.has(`sub:${props.card.id}:${sub.id}`)}
                  ariaLabel={`勾选子任务：${sub.title}`} text={`${pathLabel} ${sub.title}`}
                  rowClass="jb-focus-drawer__task-row" labelClass="jb-focus-drawer__sub-label"
                  onClick={() => void props.onToggleSubtask({ cardId: props.card.id, subtaskId: sub.id })} />
                <div className="jb-focus-drawer__task-btns">
                  {dispSid.length > 0 && props.onJumpDispatcher && (
                    <Tooltip title={`查看分配对话（#${dispSid.slice(-8)}）`}>
                      <button type="button" className="jb-focus-disp-mini" aria-label="查看分配对话"
                        onClick={() => props.onJumpDispatcher?.(dispSid)}>
                        <span aria-hidden="true">🔀</span><span>分配对话</span></button></Tooltip>)}
                  {detailOk && props.onOpenSubtask && (
                    <button type="button" className="jb-focus-icon-mini" title="查看子节点详细说明"
                      aria-label={`查看 ${sub.title} 详情`}
                      onClick={() => props.onOpenSubtask?.({ card: props.card, pathLabel, subtask: sub })}>
                      <I.FileTextOutlined /></button>)}</div></div></div>
            {sub.children && sub.children.length > 0 && props.depth + 1 < MAX_SUBTASK_DEPTH && (
              <DrawerSubtaskTreeRows readonly={props.readonly} card={props.card} items={sub.children} prefix={pathLabel}
                depth={props.depth + 1} busyKeys={props.busyKeys} onToggleSubtask={props.onToggleSubtask}
                onOpenSubtask={props.onOpenSubtask} onJumpDispatcher={props.onJumpDispatcher} />)}</div>
        );
      })}</div>
  );
}

function DualNoteReadBlocks(props: {
  readonly aiText: string; readonly userText: string;
  readonly aiEmptyHint: string; readonly userEmptyHint: string;
}): JSX.Element {
  const aiClean = props.aiText.trim();
  const userClean = props.userText.trim();
  return (
    <div className="jb-focus-dual-grid">
      <section className="jb-focus-dual-block jb-focus-dual-block--ai" aria-label="AI 内容">
        <div className="jb-focus-dual-block__head">
          <span className="jb-focus-dual-block__tag jb-focus-dual-block__tag--ai">🤖 AI 内容</span></div>
        <div className="jb-focus-dual-block__body">
          {aiClean.length > 0 && <MarkdownBody markdownText={aiClean} />}
          {aiClean.length === 0 && <div className="jb-focus-muted-hint">{props.aiEmptyHint}</div>}</div></section>
      <section className="jb-focus-dual-block jb-focus-dual-block--user" aria-label="我的内容">
        <div className="jb-focus-dual-block__head">
          <span className="jb-focus-dual-block__tag jb-focus-dual-block__tag--user">✍️ 我的内容</span></div>
        <div className="jb-focus-dual-block__body">
          {userClean.length > 0 && <MarkdownBody markdownText={userClean} />}
          {userClean.length === 0 && <div className="jb-focus-muted-hint">{props.userEmptyHint}</div>}</div></section>
    </div>
  );
}

function DrawerTimelineFooter(): JSX.Element {
  return (
    <footer className="jb-focus-drawer__timeline-foot" aria-label="时间轴归档说明">
      <I.HistoryOutlined />
      <span>每次保存将自动归档至当前时间轴节点，互不覆盖</span></footer>
  );
}

function getDiagramBadgeLabel(kind: domainTypes.ChatCanvasKind): string {
  if (kind === 'causal') return '因果回路节点';
  if (kind === 'flowchart') return '流程图节点';
  return '思维导图节点';
}

function parseSubtaskLineWithRole(rawLine: string, idx: number): focusHelpers.FocusSubtaskItem {
  const baseId = `sub_${String(idx + 1)}`;
  let text = rawLine.trim();
  let causalRole: focusHelpers.FocusCausalRole | undefined;
  const suffixRe = /\s*[（([【]\s*(\+?促进|[-−]阻碍|\?拼图|公理|果)\s*[）)\]】]\s*$/u;
  const hit = suffixRe.exec(text);
  if (hit !== null) {
    const token = (hit[1] ?? '').trim();
    text = text.slice(0, hit.index).trim();
    if (token.includes('促进')) causalRole = 'cause_pos';
    else if (token.includes('阻碍')) causalRole = 'cause_neg';
    else if (token.includes('拼图')) causalRole = 'gap';
    else if (token === '公理') causalRole = 'axiom';
    else if (token === '果') causalRole = 'root';
  }
  const cleanTitle = focusHelpers.cleanFocusDisplayText(text) || text || rawLine.trim();
  return {
    id: baseId, title: cleanTitle, done: false,
    ...(causalRole !== undefined ? { causalRole } : {}),
  };
}

function FocusDetailDrawer(
  props: ReturnType<typeof useFocusBoardState>['drawerProps'] & {
    readonly diagramDetail?: DiagramDetailView | null;
    readonly onCloseDiagram?: () => void;
    readonly onConvertDiagramToCard?: (diagram: canvasEngine.ExtractedChatDiagram) => Promise<boolean>;
    readonly subtaskDetail?: SubtaskDetailView | null;
    readonly onCloseSubtask?: () => void;
    readonly onOpenSubtaskDetail?: (detail: SubtaskDetailView) => void;
    readonly onOpenCardFromSubtask?: (card: focusHelpers.FocusCardItem) => void;
    readonly onJumpDispatcher?: (sessionId: string) => void;
    readonly forceEdit?: boolean;
    readonly forceEditTick?: number;
    readonly readonly?: boolean;
  },
): JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const { card, knowledgeNode, linkedChecklistItem, diagramDetail, subtaskDetail } = props;
  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [knDraft, setKnDraft] = useState({ title: '', category: '', tagsText: '', summary: '' });
  const [cardEditMode, setCardEditMode] = useState(false);
  const [savingCard, setSavingCard] = useState(false);
  const [cardDraft, setCardDraft] = useState({ aiDetail: '', userNote: '' });
  const [subEditMode, setSubEditMode] = useState(false);
  const [savingSub, setSavingSub] = useState(false);
  const [subDraft, setSubDraft] = useState<{
    title: string; detail: string; userNote: string; causalRole: focusHelpers.FocusCausalRolePatch;
  }>({ title: '', detail: '', userNote: '', causalRole: '' });
  const syncedKnRef = useRef({ id: '', updatedAt: 0 });
  const syncedCardIdRef = useRef('');
  const syncedSubKeyRef = useRef('');
  const lastForceTickRef = useRef(0);
  const setK = (patch: Partial<typeof knDraft>): void => setKnDraft((p) => ({ ...p, ...patch }));
  const isOpen = card !== undefined || knowledgeNode !== undefined || Boolean(diagramDetail) || Boolean(subtaskDetail);
  const floatBox = useFloatingBox<HTMLElement>({
    storageKey: 'jb:focus:inspector:v2', minW: 300, maxW: 780, minH: 240, active: isOpen,
    getDefault: (cw, ch) => ({ x: Math.max(20, cw - 436), y: 58, w: 420, h: Math.min(600, Math.max(320, ch - 84)) }),
  });
  const handleCloseAll = (): void => {
    props.onClose();
    props.onCloseDiagram?.();
    props.onCloseSubtask?.();
  };
  overlay.useOverlayKeyboard({ open: isOpen, ref: floatBox.boxRef, onClose: handleCloseAll, modal: false });
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 768px)').matches);
  useLayoutEffect(() => {
    const media = window.matchMedia('(max-width: 768px)');
    const sync = (): void => setCompact(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  useEffect(() => {
    if (!props.readonly) return;
    setEditMode(false);
    setCardEditMode(false);
    setSubEditMode(false);
  }, [props.readonly]);

  useEffect(() => {
    if (knowledgeNode === undefined) { setEditMode(false); syncedKnRef.current = { id: '', updatedAt: 0 }; return; }
    const same = knowledgeNode.id === syncedKnRef.current.id;
    if (same && (editMode || knowledgeNode.updatedAt === syncedKnRef.current.updatedAt)) return;
    if (!same) setEditMode(false);
    syncedKnRef.current = { id: knowledgeNode.id, updatedAt: knowledgeNode.updatedAt };
    setKnDraft({
      title: knowledgeNode.title, category: knowledgeNode.category ?? '',
      tagsText: knowledgeNode.tags.join(', '), summary: knowledgeNode.summary,
    });
  }, [knowledgeNode, editMode]);

  useEffect(() => {
    const tick = props.forceEditTick ?? 0;
    const triggerEdit = props.forceEdit === true && props.readonly !== true
      && tick > 0 && tick !== lastForceTickRef.current;
    if (subtaskDetail !== undefined && subtaskDetail !== null) {
      const key = `${subtaskDetail.card.id}:${subtaskDetail.subtask.id}`;
      const switched = syncedSubKeyRef.current !== key;
      if (switched || triggerEdit || !subEditMode) {
        setSubDraft({
          title: subtaskDetail.subtask.title,
          detail: subtaskDetail.subtask.detail ?? '',
          userNote: subtaskDetail.subtask.userNote ?? '',
          causalRole: subtaskDetail.subtask.causalRole ?? '',
        });
      }
      if (triggerEdit) {
        lastForceTickRef.current = tick;
        setSubEditMode(true);
      } else if (switched) {
        setSubEditMode(false);
      }
      syncedSubKeyRef.current = key;
    } else {
      syncedSubKeyRef.current = '';
      setSubEditMode(false);
    }

    if (card !== undefined && !subtaskDetail && knowledgeNode === undefined) {
      const switched = syncedCardIdRef.current !== card.id;
      if (switched || triggerEdit || !cardEditMode) {
        setCardDraft({ aiDetail: resolveCardAiDetail(card), userNote: card.userNote ?? '' });
      }
      if (triggerEdit) {
        lastForceTickRef.current = tick;
        setCardEditMode(true);
      } else if (switched) {
        setCardEditMode(false);
      }
      syncedCardIdRef.current = card.id;
    } else if (card === undefined) {
      syncedCardIdRef.current = '';
      setCardEditMode(false);
    }
  }, [
    card, subtaskDetail, knowledgeNode, props.forceEdit, props.forceEditTick,
    props.readonly, cardEditMode, subEditMode,
  ]);

  const handleSaveCard = async (): Promise<void> => {
    if (card === undefined || savingCard || props.readonly === true) return;
    setSavingCard(true);
    try {
      const ok = await props.onSaveCardNotes({
        cardId: card.id, aiDetail: cardDraft.aiDetail.trim(), userNote: cardDraft.userNote.trim(),
      });
      if (ok) setCardEditMode(false);
    } finally { setSavingCard(false); }
  };

  const handleSaveSubtask = async (): Promise<void> => {
    if (!subtaskDetail || savingSub || props.readonly === true) return;
    const cleanTitle = subDraft.title.trim() || subtaskDetail.subtask.title;
    setSavingSub(true);
    try {
      const ok = await props.onSaveSubtaskNotes({
        cardId: subtaskDetail.card.id,
        subtaskId: subtaskDetail.subtask.id,
        title: cleanTitle,
        detail: subDraft.detail.trim(),
        userNote: subDraft.userNote.trim(),
        causalRole: subDraft.causalRole,
      });
      if (ok) setSubEditMode(false);
    } finally { setSavingSub(false); }
  };

  const handleDeleteSubtaskClick = async (): Promise<void> => {
    if (!subtaskDetail || props.readonly === true) return;
    const ok = await props.onDeleteSubtask({
      cardId: subtaskDetail.card.id,
      subtaskId: subtaskDetail.subtask.id,
    });
    if (ok) props.onCloseSubtask?.();
  };

  const handlePatchRoleInHead = (nextRole: focusHelpers.FocusCausalRolePatch): void => {
    if (!subtaskDetail || props.readonly === true) return;
    setSubDraft((p) => ({ ...p, causalRole: nextRole }));
    void props.onPatchSubtaskRole({
      cardId: subtaskDetail.card.id,
      subtaskId: subtaskDetail.subtask.id,
      causalRole: nextRole,
    });
  };

  const handleConvertDiagramClick = async (): Promise<void> => {
    if (!diagramDetail || props.readonly === true || !props.onConvertDiagramToCard) return;
    const ok = await props.onConvertDiagramToCard(diagramDetail.diagram);
    if (ok) props.onCloseDiagram?.();
  };

  const handleSaveKnowledge = async (): Promise<void> => {
    if (props.readonly || knowledgeNode === undefined || saving) return;
    const cleanTitle = knDraft.title.trim();
    if (cleanTitle.length === 0) { void antdMsg.warning('知识标题不能为空'); return; }
    setSaving(true);
    try {
      const res = await apiClient.upsertThinkingNode({
        id: knowledgeNode.id, botId: knowledgeNode.botId, parentId: knowledgeNode.parentId,
        nodeType: knowledgeNode.nodeType, category: knDraft.category.trim(), sourceUrl: knowledgeNode.sourceUrl,
        title: cleanTitle, summary: knDraft.summary, mandatory: knowledgeNode.mandatory,
        sortOrder: knowledgeNode.sortOrder, sessionIds: knowledgeNode.sessionIds,
        tags: focusHelpers.parseTagInputText(knDraft.tagsText), links: knowledgeNode.links,
        toolName: knowledgeNode.toolName, actor: 'human/focus-stage',
      });
      if (!res.ok) { void antdMsg.error('保存知识文档失败，请稍后重试'); return; }
      syncedKnRef.current = { id: res.node.id, updatedAt: res.node.updatedAt };
      props.onKnowledgeUpdated(res.node); setEditMode(false); void antdMsg.success('知识文档已保存');
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '保存知识文档失败' }));
    } finally { setSaving(false); }
  };

  if (!isOpen) return null;
  const cardBadge = card ? focusHelpers.getFocusCardBadge(card) : { label: '重点聚焦', tone: 'accent' };
  const subStats = card ? focusHelpers.countSubtaskTree(card.subtasks) : { total: 0, done: 0 };
  let knBadge = { label: '', tone: 'accent' };
  if (knowledgeNode !== undefined) knBadge = focusHelpers.getFocusNodeBadgeMeta(knowledgeNode);
  const { x, y, w, h } = floatBox.rect;
  const drawerStyle = compact ? undefined : { left: x, top: y, width: w, height: h };
  let drawerDragProps = {};
  if (!compact) drawerDragProps = {
    onPointerDown: floatBox.onDragStart, onDoubleClick: floatBox.resetRect,
    title: '按住拖动悬浮框位置（双击复原）',
  };
  const closeBtn = (
    <Button type="text" size="small" icon={<I.CloseOutlined />} aria-label="关闭悬浮详情" onClick={handleCloseAll} />
  );
  const drawerCls = floatBox.interacting ? 'jb-focus-drawer is-interacting' : 'jb-focus-drawer';
  const showSubtask = knowledgeNode === undefined && Boolean(subtaskDetail);
  const showCard = knowledgeNode === undefined && !subtaskDetail && card !== undefined;
  const showDiagram = knowledgeNode === undefined && !subtaskDetail && card === undefined && Boolean(diagramDetail);
  const subKindMeta = subtaskDetail ? getSubtaskKindMeta(subtaskDetail.subtask.kind) : undefined;
  const subStatusMeta = subtaskDetail ? getSubtaskStatusMeta(subtaskDetail.subtask) : undefined;
  const subDispatcherId = focusHelpers.resolveSubtaskDispatcherSessionId(subtaskDetail?.subtask);
  let canJumpParentCard = false;
  if (subtaskDetail && props.onOpenCardFromSubtask) {
    canJumpParentCard = hasFocusCardDetail(subtaskDetail.card, subtaskDetail.card.knowledgeIds.length);
  }

  return (
    <aside ref={floatBox.boxRef} className={drawerCls} data-open="true" aria-label="画布悬浮详情卡片"
      style={drawerStyle}>
      {knowledgeNode !== undefined && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head jb-float-drag-head" {...drawerDragProps}>
            <div className="jb-focus-drawer__head-left">
              <I.HolderOutlined className="jb-float-grip" />
              {card !== undefined && (
                <Button size="small" type="text" icon={<I.ArrowLeftOutlined />}
                  onClick={props.onBackToCard}>返回卡片</Button>)}
              <Segmented size="small" value={editMode ? 'edit' : 'read'} options={[
                { label: '阅读知识', value: 'read', icon: <I.ReadOutlined /> },
                { label: '编辑知识', value: 'edit', disabled: props.readonly, icon: <I.EditOutlined /> },
              ]} onChange={(val) => setEditMode(val === 'edit')} /></div>
            {closeBtn}</div>
          <div className="jb-focus-drawer__body">
            {!editMode && (
              <>
                <div className="jb-focus-drawer__meta-row">
                  <span className="jb-focus-type-pill" data-tone={knBadge.tone}>{knBadge.label}</span>
                  {knowledgeNode.category && <span className="jb-focus-cat-chip">{knowledgeNode.category}</span>}
                  <span className="jb-focus-time">
                    {formatRelativeTimeLabel({ timestamp: knowledgeNode.updatedAt })}</span></div>
                <h2 className="jb-focus-drawer__title">{knowledgeNode.title}</h2>
                <TagPills tags={knowledgeNode.tags} />
                <div className="jb-focus-drawer__md-shell">
                  {knowledgeNode.summary.trim().length > 0 && <MarkdownBody markdownText={knowledgeNode.summary} />}
                  {knowledgeNode.summary.trim().length === 0 && (
                    <div className="jb-focus-muted-hint">该引用知识暂无详细正文，可切至「编辑知识」补充。</div>)}</div></>)}
            {editMode && (
              <div className="jb-focus-drawer__editor">
                <FocusTextField id="jb-focus-kn-title" label="知识标题" value={knDraft.title}
                  onChange={(title) => setK({ title })} />
                <div className="jb-focus-field-row">
                  <FocusTextField id="jb-focus-kn-cat" label="分类" value={knDraft.category}
                    onChange={(category) => setK({ category })} />
                  <FocusTextField id="jb-focus-kn-tags" label="标签（逗号或空格分隔）" value={knDraft.tagsText}
                    onChange={(tagsText) => setK({ tagsText })} /></div>
                <FocusTextField id="jb-focus-kn-body" label="知识正文（Markdown）" value={knDraft.summary}
                  autoSize={{ minRows: 10, maxRows: 22 }} onChange={(summary) => setK({ summary })} />
                <div className="jb-focus-drawer__editor-actions">
                  <Button disabled={saving} onClick={() => setEditMode(false)}>取消</Button>
                  <Button type="primary" loading={saving} icon={<I.SaveOutlined />}
                    onClick={() => void handleSaveKnowledge()}>保存到知识库</Button></div></div>)}</div></div>)}

      {showSubtask && subtaskDetail && subKindMeta && subStatusMeta && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head jb-float-drag-head" {...drawerDragProps}>
            <div className="jb-focus-drawer__head-left">
              <I.HolderOutlined className="jb-float-grip" />
              {canJumpParentCard && (
                <Button size="small" type="text" icon={<I.ArrowLeftOutlined />}
                  onClick={() => props.onOpenCardFromSubtask?.(subtaskDetail.card)}>所属卡片</Button>)}
              <span className="jb-focus-count-chip">{subtaskDetail.pathLabel}</span>
              <span className="jb-focus-type-pill" data-tone={subKindMeta.tone}>{subKindMeta.label}</span>
              <span className="jb-focus-type-pill" data-tone={subStatusMeta.tone}>{subStatusMeta.label}</span>
              <Select<focusHelpers.FocusCausalRolePatch>
                size="small" className="jb-focus-drawer__role-select" aria-label="因果极性选择"
                disabled={props.readonly === true || props.busyKeys.has(
                  `role:${subtaskDetail.card.id}:${subtaskDetail.subtask.id}`,
                )}
                value={subtaskDetail.subtask.causalRole ?? ''}
                options={[...getDrawerCausalRoleOptions(subtaskDetail.subtask.causalRole ?? '')]}
                onChange={(val) => handlePatchRoleInHead(val)} /></div>
            <div className="jb-focus-drawer__head-actions">
              {props.readonly !== true && (
                <Tooltip title="删除此节点（AI 下一轮将按最新画布思考）">
                  <Button size="small" type="text" danger icon={<I.DeleteOutlined />}
                    loading={props.busyKeys.has(`delsub:${subtaskDetail.card.id}:${subtaskDetail.subtask.id}`)}
                    onClick={() => void handleDeleteSubtaskClick()}>删除此节点</Button></Tooltip>)}
              {props.readonly !== true && (
                <Button size="small" type={subEditMode ? 'primary' : 'text'} icon={<I.EditOutlined />}
                  onClick={() => {
                    if (!subEditMode) {
                      setSubDraft({
                        title: subtaskDetail.subtask.title,
                        detail: subtaskDetail.subtask.detail ?? '',
                        userNote: subtaskDetail.subtask.userNote ?? '',
                        causalRole: subtaskDetail.subtask.causalRole ?? '',
                      });
                    }
                    setSubEditMode((v) => !v);
                  }}>{subEditMode ? '返回阅读' : '编辑内容'}</Button>)}
              {closeBtn}</div></div>
          <div className="jb-focus-drawer__body">
            <h2 className="jb-focus-drawer__title">
              {subtaskDetail.pathLabel} {subtaskDetail.subtask.title}</h2>
            <div className="jb-focus-muted-hint">所属工作卡：{subtaskDetail.card.title}</div>
            {subDispatcherId.length > 0 && props.onJumpDispatcher && (
              <div className="jb-focus-disp-bar">
                <span className="jb-focus-disp-bar__id" title={subDispatcherId}>
                  分配对话 #{subDispatcherId.slice(-8)}</span>
                <button type="button" className="jb-focus-disp-jump-btn"
                  onClick={() => props.onJumpDispatcher?.(subDispatcherId)}>
                  <span aria-hidden="true">🔀</span><span>查看分配对话</span></button></div>)}
            {!subEditMode && (
              <DualNoteReadBlocks
                aiText={subtaskDetail.subtask.detail ?? ''}
                userText={subtaskDetail.subtask.userNote ?? ''}
                aiEmptyHint="暂无 AI 执行说明，可点击右上角「编辑内容」补充"
                userEmptyHint="暂无我的批注，双击节点或点击「编辑内容」记录" />)}
            {subEditMode && (
              <div className="jb-focus-drawer__editor">
                <FocusTextField id="jb-focus-sub-title" label="节点短标题（可选修改）" value={subDraft.title}
                  placeholder="输入简洁节点标题…" onChange={(title) => setSubDraft((p) => ({ ...p, title }))} />
                <div className="jb-focus-field">
                  <span className="jb-focus-field__label">因果极性</span>
                  <Segmented size="small" block className="jb-focus-drawer__role-seg"
                    value={subDraft.causalRole}
                    options={[...getDrawerCausalRoleOptions(subDraft.causalRole)]}
                    onChange={(val) => setSubDraft((p) => ({ ...p, causalRole: val }))} /></div>
                <FocusTextField id="jb-focus-sub-ai" label="🤖 AI 内容" value={subDraft.detail}
                  autoSize={{ minRows: 4, maxRows: 12 }} placeholder="补充或修订 AI 执行说明、参数或输出摘要…"
                  onChange={(detail) => setSubDraft((p) => ({ ...p, detail }))} />
                <FocusTextField id="jb-focus-sub-user" label="✍️ 我的内容" value={subDraft.userNote}
                  autoSize={{ minRows: 4, maxRows: 12 }} placeholder="写下你的批注、判断、验收结论或下一步想法…"
                  onChange={(userNote) => setSubDraft((p) => ({ ...p, userNote }))} />
                <div className="jb-focus-drawer__editor-actions">
                  <Button danger type="text" className="jb-focus-drawer__del-left" icon={<I.DeleteOutlined />}
                    disabled={savingSub}
                    loading={props.busyKeys.has(`delsub:${subtaskDetail.card.id}:${subtaskDetail.subtask.id}`)}
                    onClick={() => void handleDeleteSubtaskClick()}>删除此节点</Button>
                  <Button disabled={savingSub} onClick={() => setSubEditMode(false)}>取消</Button>
                  <Button type="primary" loading={savingSub} icon={<I.SaveOutlined />}
                    onClick={() => void handleSaveSubtask()}>保存并记入时间轴</Button></div></div>)}</div>
          <DrawerTimelineFooter /></div>)}

      {showCard && card !== undefined && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head jb-float-drag-head" {...drawerDragProps}>
            <div className="jb-focus-drawer__head-left">
              <I.HolderOutlined className="jb-float-grip" />
              <span className="jb-focus-type-pill" data-tone={cardBadge.tone}>{cardBadge.label}</span>
              {card.updatedAt > 0 && (
                <span className="jb-focus-time">{formatRelativeTimeLabel({ timestamp: card.updatedAt })}</span>)}</div>
            <div className="jb-focus-drawer__head-actions">
              {props.readonly !== true && (
                <Button size="small" type={cardEditMode ? 'primary' : 'text'} icon={<I.EditOutlined />}
                  onClick={() => {
                    if (!cardEditMode) {
                      setCardDraft({ aiDetail: resolveCardAiDetail(card), userNote: card.userNote ?? '' });
                    }
                    setCardEditMode((v) => !v);
                  }}>{cardEditMode ? '返回阅读' : '编辑内容'}</Button>)}
              {!props.readonly && !card.isOverflowBucket && (
                <Tooltip title="取消聚焦并隐藏至待聚焦池（绝不删除）">
                  <Button size="small" type="text" loading={props.busyKeys.has(`hide:${card.id}`)}
                    icon={<I.EyeInvisibleOutlined />} onClick={() => void props.onHideCard(card.id)}>隐藏</Button>
                </Tooltip>)}
              {closeBtn}</div></div>
          <div className="jb-focus-drawer__body">
            <h2 className="jb-focus-drawer__title">{card.title}</h2>
            <TagPills tags={card.tags} />
            {!cardEditMode && (
              <DualNoteReadBlocks
                aiText={resolveCardAiDetail(card)}
                userText={card.userNote ?? ''}
                aiEmptyHint="暂无 AI 扩展说明，双击卡片或点右上角「编辑内容」补充"
                userEmptyHint="暂无我的内容，双击卡片或点右上角「编辑内容」记录想法" />)}
            {cardEditMode && (
              <div className="jb-focus-drawer__editor">
                <FocusTextField id="jb-focus-card-ai" label="🤖 AI 内容" value={cardDraft.aiDetail}
                  autoSize={{ minRows: 4, maxRows: 12 }} placeholder="补充或修订 AI 生成的详细说明、分析要点…"
                  onChange={(aiDetail) => setCardDraft((p) => ({ ...p, aiDetail }))} />
                <FocusTextField id="jb-focus-card-user" label="✍️ 我的内容" value={cardDraft.userNote}
                  autoSize={{ minRows: 4, maxRows: 12 }} placeholder="写下你的批注、决策、约束或待确认事项…"
                  onChange={(userNote) => setCardDraft((p) => ({ ...p, userNote }))} />
                <div className="jb-focus-drawer__editor-actions">
                  <Button disabled={savingCard} onClick={() => setCardEditMode(false)}>取消</Button>
                  <Button type="primary" loading={savingCard} icon={<I.SaveOutlined />}
                    onClick={() => void handleSaveCard()}>保存并记入时间轴</Button></div></div>)}
            {card.subtasks.length > 0 && (
              <DrawerSec ariaLabel="聚焦子任务清单" icon={<I.CheckSquareOutlined />} title={(
                <><span>推进子任务</span><span className="jb-focus-count-chip">
                  {String(subStats.done)}/{String(subStats.total)}</span></>)}>
                <DrawerSubtaskTreeRows readonly={props.readonly} card={card} items={card.subtasks} prefix="" depth={0}
                  busyKeys={props.busyKeys} onToggleSubtask={props.onToggleSubtask}
                  onOpenSubtask={props.onOpenSubtaskDetail} onJumpDispatcher={props.onJumpDispatcher} /></DrawerSec>)}
            {props.referencedNodes.length > 0 && (
              <DrawerSec ariaLabel="本卡引用的知识库文档" icon={<I.BookOutlined />}
                title={<span>显式关联知识 ({String(props.referencedNodes.length)})</span>}>
                <div className="jb-focus-drawer__kn-list">
                  {props.referencedNodes.map((kn) => (
                    <button key={kn.id} type="button" className="jb-focus-kn-pill jb-focus-kn-pill--block"
                      onClick={() => props.onOpenKnowledgeNode(kn.id)}>
                      <I.BookOutlined /><span className="jb-focus-kn-pill__text">{kn.title}</span>
                      <I.RightOutlined className="jb-focus-kn-pill__arrow" /></button>
                  ))}</div></DrawerSec>)}
            {linkedChecklistItem !== undefined && (
              <DrawerSec ariaLabel="绑定工作清单详情" icon={<I.ProfileOutlined />} title={<span>关联工作清单</span>}
                extra={(
                  <button type="button" className="jb-focus-checklist-toggle" data-done={linkedChecklistItem.done}
                    disabled={props.readonly || props.busyKeys.has(`chk:${linkedChecklistItem.id}`)}
                    onClick={() => void props.onToggleChecklistDone(linkedChecklistItem)}>
                    {linkedChecklistItem.done ? <I.CheckCircleFilled /> : <I.ClockCircleOutlined />}
                    <span>{linkedChecklistItem.done ? '已完成' : '标记完成'}</span></button>)}>
                {linkedChecklistItem.content.trim().length > 0 && (
                  <div className="jb-focus-drawer__task-md">
                    <MarkdownBody markdownText={linkedChecklistItem.content} /></div>)}
                {linkedChecklistItem.blocks.length > 0 && (
                  <div className="jb-focus-drawer__task-blocks">
                    {linkedChecklistItem.blocks.slice(-3).map((block) => (
                      <div key={block.id} className="jb-focus-drawer__block-item">
                        <div className="jb-focus-drawer__block-head">
                          <span>{block.author}</span>
                          <span>{formatRelativeTimeLabel({ timestamp: block.updatedAt })}</span></div>
                        <MarkdownBody markdownText={block.content} /></div>
                    ))}</div>)}</DrawerSec>)}</div>
          <DrawerTimelineFooter /></div>)}
      {showDiagram && diagramDetail && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head jb-float-drag-head" {...drawerDragProps}>
            <div className="jb-focus-drawer__head-left">
              <I.HolderOutlined className="jb-float-grip" />
              <span className="jb-focus-type-pill" data-tone="cyan">
                {getDiagramBadgeLabel(diagramDetail.diagram.kind)}</span>
              <span className="jb-focus-count-chip">{String(diagramDetail.nodeCount)} 节点</span></div>
            <div className="jb-focus-drawer__head-actions">
              {props.readonly !== true && props.onConvertDiagramToCard && (
                <Button size="small" type="primary" ghost icon={<I.ApartmentOutlined />}
                  loading={props.busyKeys.has(`diag2card:${diagramDetail.diagram.id}`)}
                  onClick={() => void handleConvertDiagramClick()}>转为画布拼图因素卡</Button>)}
              <Button size="small" type="text" icon={<I.CopyOutlined />} onClick={() => {
                void copyTextSafe({ text: diagramDetail.diagram.rawCode }).then((ok) => {
                  if (ok) void antdMsg.success('导图 JSON 已复制');
                });
              }}>复制 JSON</Button>{closeBtn}</div></div>
          <div className="jb-focus-drawer__body">
            <h2 className="jb-focus-drawer__title">{diagramDetail.selectedLabel}</h2>
            <div className="jb-focus-muted-hint">所属画布导图：{diagramDetail.diagram.title}</div>
            <div className="jb-focus-drawer__md-shell"><pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 12 }}>
              <code>{diagramDetail.diagram.rawCode}</code></pre></div></div></div>)}
      {!compact && <FloatResizeHandles onResizeStart={floatBox.onResizeStart} />}</aside>
  );
}


// ======================================= 4. 聚焦舞台主画布（全幅模型树式右向画布 + 淡虚线分组框） =======================================

function readStoredAutoAlign(): boolean {
  const raw = focusHelpers.readStorageJson(AUTO_ALIGN_KEY);
  return typeof raw === 'boolean' ? raw : true;
}

function collectMeasuredCardHeights(nodesList: readonly FocusCanvasNode[]): Map<string, number> {
  const heights = new Map<string, number>();
  for (const n of nodesList) {
    if (n.type === 'focusCard' && typeof n.measured?.height === 'number' && n.measured.height > 0) {
      heights.set(n.id, Math.round(n.measured.height));
    }
  }
  return heights;
}

function findMatchingLeafDelta(
  ancestorIds: readonly string[],
  leafDeltas: ReadonlyMap<string, { readonly dx: number; readonly dy: number }>,
): { readonly dx: number; readonly dy: number } | undefined {
  for (const id of ancestorIds) {
    const delta = leafDeltas.get(id);
    if (delta !== undefined) return delta;
  }
  return undefined;
}

function applyLinkedFocusNodeChanges(
  prev: FocusCanvasNode[],
  changes: xyflow.NodeChangeset<FocusCanvasNode>,
): FocusCanvasNode[] {
  const posChanges = changes.getByType('position');
  const dimChanges = changes.getByType('dimensions');
  if (posChanges.length === 0 && dimChanges.length === 0) return changes.applyTo(prev);

  const prevById = new Map(prev.map((n) => [n.id, n]));
  const cardDeltas = new Map<string, { readonly dx: number; readonly dy: number }>();
  const leafDeltas = new Map<string, { readonly dx: number; readonly dy: number }>();
  const clampedPos = new Map<string, domainTypes.MapPosition>();

  for (const ch of posChanges) {
    if (!ch.position) continue;
    const old = prevById.get(ch.id);
    if (!old) continue;
    if (old.type === 'focusCard') {
      const dx = ch.position.x - old.position.x;
      const dy = ch.position.y - old.position.y;
      if (dx !== 0 || dy !== 0) cardDeltas.set(old.id, { dx, dy });
      continue;
    }
    if (old.type === 'focusLeaf') {
      const minX = old.data.parentRight + treeLayout.LEAF_MIN_GAP_X;
      const nextX = Math.max(minX, ch.position.x);
      const nextY = ch.position.y;
      if (nextX !== ch.position.x) clampedPos.set(old.id, { x: nextX, y: nextY });
      const dx = nextX - old.position.x;
      const dy = nextY - old.position.y;
      if (dx !== 0 || dy !== 0) leafDeltas.set(old.id, { dx, dy });
    }
  }

  const applied = changes.applyTo(prev);
  const contentNodes: FocusCanvasNode[] = [];
  for (const node of applied) {
    if (node.type === 'focusGroupFrame') continue;
    const clamped = clampedPos.get(node.id);
    if (clamped) { contentNodes.push({ ...node, position: clamped }); continue; }
    if (node.type === 'focusLeaf') {
      const delta = cardDeltas.get(node.data.card.id) ?? findMatchingLeafDelta(node.data.ancestorLeafIds, leafDeltas);
      if (delta) {
        contentNodes.push({
          ...node,
          position: { x: node.position.x + delta.dx, y: node.position.y + delta.dy },
          data: {
            ...node.data,
            autoPos: { x: node.data.autoPos.x + delta.dx, y: node.data.autoPos.y + delta.dy },
            parentRight: node.data.parentRight + delta.dx,
          },
        });
        continue;
      }
    } else if (node.type === 'satelliteDot') {
      const cardDelta = cardDeltas.get(node.data.card.id);
      if (cardDelta) {
        contentNodes.push({
          ...node,
          position: { x: node.position.x + cardDelta.dx, y: node.position.y + cardDelta.dy },
        });
        continue;
      }
    }
    contentNodes.push(node);
  }
  const frames = treeLayout.buildAutoSizingGroupFrames(contentNodes);
  return [...frames, ...contentNodes];
}

function selectActiveDiagrams(
  chatDiagrams: readonly canvasEngine.ExtractedChatDiagram[],
  diagramVisible: boolean,
  isReplayMode: boolean,
  selectedDiagramId: string,
): readonly canvasEngine.ExtractedChatDiagram[] {
  if (!diagramVisible || chatDiagrams.length === 0) return [];
  if (isReplayMode) return chatDiagrams.slice(-3);

  const picked: canvasEngine.ExtractedChatDiagram[] = [];
  const seenTitles = new Set<string>();
  const addUnique = (d: canvasEngine.ExtractedChatDiagram | undefined): void => {
    if (!d || picked.some((item) => item.id === d.id)) return;
    const key = d.title.trim().toLowerCase();
    if (seenTitles.has(key)) return;
    seenTitles.add(key);
    picked.push(d);
  };

  if (selectedDiagramId) addUnique(chatDiagrams.find((d) => d.id === selectedDiagramId));
  for (let i = chatDiagrams.length - 1; i >= 0 && picked.length < 2; i -= 1) {
    addUnique(chatDiagrams[i]);
  }
  return picked;
}

function CanvasVoiceCapsule(props: { readonly botId: string }): JSX.Element {
  const [voiceState, setVoiceState] = useState({
    listening: false, connecting: false, warming: false, warmingSec: 0, speaking: false,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onState = (ev: Event): void => {
      const detail = (ev as CustomEvent<{
        readonly listening?: boolean; readonly connecting?: boolean;
        readonly warming?: boolean; readonly warmingSec?: number; readonly speaking?: boolean;
      }>).detail;
      if (!detail) return;
      setVoiceState({
        listening: detail.listening === true,
        connecting: detail.connecting === true,
        warming: detail.warming === true,
        warmingSec: typeof detail.warmingSec === 'number' ? detail.warmingSec : 0,
        speaking: detail.speaking === true,
      });
    };
    window.addEventListener(VOICE_STATE_EVENT, onState);
    window.dispatchEvent(new CustomEvent(VOICE_STATE_REQUEST_EVENT));
    return () => window.removeEventListener(VOICE_STATE_EVENT, onState);
  }, []);

  const handleToggle = (): void => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(VOICE_TOGGLE_EVENT));
  };

  const isWaiting = voiceState.warming || voiceState.connecting;
  const waitSec = voiceState.warmingSec > 0 ? voiceState.warmingSec : 1;
  let label = '语控台';
  if (voiceState.listening) label = '语控中';
  else if (voiceState.warming) label = `模型加载中（约 ${String(waitSec)}s 后自动亮起）…`;
  else if (voiceState.connecting) label = '检测模型中…';

  let btnIcon = <I.AudioOutlined />;
  if (voiceState.listening) btnIcon = <I.AudioMutedOutlined />;
  else if (isWaiting) btnIcon = <I.LoadingOutlined spin />;

  return (
    <div className="jb-voice-capsule" data-active={voiceState.listening} data-warming={isWaiting}
      data-speaking={voiceState.speaking} role="region" aria-label="画布全局语控台">
      {voiceState.listening && (
        <span className="jb-voice-capsule__dot" data-speaking={voiceState.speaking} aria-hidden="true" />)}
      <button type="button" className="jb-voice-capsule__btn" disabled={props.botId.length === 0}
        onClick={handleToggle}>
        {btnIcon}
        <span>{label}</span></button></div>
  );
}

/** 渲染渠道对话区「聚焦舞台」：左→右模型树式聚焦画布 + 淡虚线分组框 + 右上角下拉待聚焦池。 */
export function FocusStagePane(props: {
  readonly botId: string; readonly botName: string; readonly focusedCardId?: string;
  readonly chatPanelSlot?: ReactNode;
  readonly inspectedTurn?: focusHelpers.InspectedTurnRef | null;
  readonly onClearInspectedTurn?: () => void;
  readonly onSelectFocusedCard?: (card: focusHelpers.FocusedCardRef | null) => void;
}): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { t } = useI18n();
  const runningCount = Object.keys(useChatStore((s) => s.runningTurns)).length;
  const timelineEntries = useChatStore((s) => s.timelineEntries);
  const timelineLength = timelineEntries.length;

  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [poolDropdownOpen, setPoolDropdownOpen] = useState(false);
  const [modelTreeSnap, setModelTreeSnap] = useState<apiClient.ModelTreeSnapshotResponse | null>(null);
  const dockFloat = useFloatingBox<HTMLDivElement>({
    storageKey: 'jb:focus:dock:v3', minW: 200, maxW: 500, minH: 260, active: !dockCollapsed,
    getDefault: (_cw, ch) => ({ x: 14, y: 14, w: 280, h: Math.max(360, ch - 28) }),
  });
  const stageElRef = useRef<HTMLElement | null>(null);
  const dockCollapsedRef = useRef(dockCollapsed);
  dockCollapsedRef.current = dockCollapsed;
  const dockRectRef = useRef(dockFloat.rect);
  dockRectRef.current = dockFloat.rect;
  const initialFittedBotRef = useRef('');
  const pendingReplayFitRef = useRef(false);
  const dragStartRef = useRef<{ readonly id: string; readonly x: number; readonly y: number } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [creatingCard, setCreatingCard] = useState(false);
  const [collapsedCardIds, setCollapsedCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedSubKeys, setCollapsedSubKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedDiagramId, setSelectedDiagramId] = useState('');
  const [diagramVisible, setDiagramVisible] = useState(true);
  const [diagramDetail, setDiagramDetail] = useState<DiagramDetailView | null>(null);
  const [subtaskDetail, setSubtaskDetail] = useState<SubtaskDetailView | null>(null);
  const [drawerEditSignal, setDrawerEditSignal] = useState({ forceEdit: false, tick: 0 });
  const [editingLeafId, setEditingLeafId] = useState('');
  const [hoveredLeafId, setHoveredLeafId] = useState('');
  const [clickedLeafId, setClickedLeafId] = useState('');
  const [measuredCardHeights, setMeasuredCardHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [autoAlign, setAutoAlign] = useState<boolean>(readStoredAutoAlign);
  const [savedPositionsByBot, setSavedPositionsByBot] = useState<domainTypes.ScopedManualPositionsMap>(
    () => posHelper.loadScopedPositionsFromStorage({ storageKey: FOCUS_POS_KEY }),
  );
  const [leafOffsetsByBot, setLeafOffsetsByBot] = useState<treeLayout.ScopedLeafOffsetsMap>(
    () => posHelper.readScopedCoordinates({
      storageKey: LEAF_OFFSET_KEY, axes: ['dx', 'dy'], build: (dx, dy) => ({ dx, dy }),
    }),
  );
  const [flowNodes, setFlowNodes] = useState<FocusCanvasNode[]>([]);
  const [flowEdges, setFlowEdges] = useState<xyflow.Edge[]>([]);
  const prevSyncRef = useRef({ botId: props.botId, running: runningCount, len: timelineLength });
  const flowInstRef = useRef<xyflow.ReactFlowInstance<FocusCanvasNode> | null>(null);
  const [viewportReady, setViewportReady] = useState(false);
  const flowNodesRef = useRef<FocusCanvasNode[]>(flowNodes);
  flowNodesRef.current = flowNodes;
  const nodesById = useMemo(() => new Map(flowNodes.map((node) => [node.id, node])), [flowNodes]);
  const pendingDiagram = posHelper.useMapStore((state) => state.pendingDiagram);
  const [projected, setProjected] = useState<canvasEngine.ExtractedChatDiagram | null>(null);
  const centerTimerRef = useRef<number | undefined>(undefined);
  const addIntent = useRef(0);
  const fitTimerRef = useRef<number | undefined>(undefined);
  const lastDiagIdRef = useRef('');
  const lastDiagOffsetKeyRef = useRef('');

  const inspectedTurn = props.inspectedTurn ?? null;
  const isReplayMode = inspectedTurn !== null;
  const inspectedEntryKey = inspectedTurn?.entryId ?? '';

  const allChatDiagrams = useMemo(
    () => canvasEngine.extractCanvasSpecsFromEntries(timelineEntries), [timelineEntries],
  );
  const chatDiagrams = useMemo(() => {
    if (inspectedTurn) {
      const { sessionId, entryId, turn } = inspectedTurn;
      const exact = allChatDiagrams.filter((diagram) => (
        diagram.entryId === entryId && (!sessionId || diagram.sessionId === sessionId)
      ));
      if (exact.length || !turn) return exact;
      return allChatDiagrams.filter((diagram) => (
        diagram.sessionId === sessionId && diagram.entryId && turn.ids.has(diagram.entryId)
      ));
    }
    const recent = allChatDiagrams.slice(-12);
    if (!projected || recent.some((diagram) => diagram.id === projected.id)) return recent;
    return [projected, ...recent];
  }, [allChatDiagrams, inspectedTurn, projected]);

  const activeDiagrams = useMemo(
    () => selectActiveDiagrams(chatDiagrams, diagramVisible, isReplayMode, selectedDiagramId),
    [chatDiagrams, diagramVisible, isReplayMode, selectedDiagramId],
  );
  const hasActiveDiagrams = activeDiagrams.length > 0;

  const refreshModelTrees = useCallback(async (): Promise<void> => {
    try {
      const snap = await apiClient.fetchModelTreeSnapshot({ silent: true });
      setModelTreeSnap(snap);
    } catch { /* 静默忽略未启用模型树插件 */ }
  }, []);

  useEffect(() => { void refreshModelTrees(); }, [props.botId, refreshModelTrees]);
  useEffect(() => { if (poolDropdownOpen) void refreshModelTrees(); }, [poolDropdownOpen, refreshModelTrees]);

  const poolRef = useRef<HTMLDivElement | null>(null);
  overlay.useOverlayKeyboard({
    open: poolDropdownOpen && !isReplayMode, ref: poolRef, onClose: () => setPoolDropdownOpen(false), modal: false,
  });

  const scheduleFitView = useCallback((durationMs: number): void => {
    if (fitTimerRef.current !== undefined) window.clearTimeout(fitTimerRef.current);
    fitTimerRef.current = window.setTimeout(() => {
      fitTimerRef.current = undefined;
      const inst = flowInstRef.current;
      const nodes = flowNodesRef.current;
      if (inst === null || nodes.length === 0) return;
      const stageW = stageElRef.current?.clientWidth || 1000;
      const stageH = stageElRef.current?.clientHeight || 700;
      const dr = dockRectRef.current;
      let leftPad = 24;
      if (!dockCollapsedRef.current) leftPad = Math.min(stageW * 0.55, dr.x + dr.w + 24);
      const rightPad = 28;
      const topPad = 68;
      const botPad = 56;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const n of nodes) {
        let nw = treeLayout.FOCUS_CARD_W;
        if (typeof n.measured?.width === 'number' && n.measured.width > 0) nw = n.measured.width;
        else if (typeof n.style?.width === 'number') nw = n.style.width;
        let nh = n.type === 'focusLeaf' ? treeLayout.LEAF_NODE_H : 220;
        if (typeof n.measured?.height === 'number' && n.measured.height > 0) nh = n.measured.height;
        else if (typeof n.style?.height === 'number') nh = n.style.height;
        minX = Math.min(minX, n.position.x);
        minY = Math.min(minY, n.position.y);
        maxX = Math.max(maxX, n.position.x + nw);
        maxY = Math.max(maxY, n.position.y + nh);
      }
      const boxW = Math.max(120, maxX - minX);
      const boxH = Math.max(120, maxY - minY);
      const availW = Math.max(240, stageW - leftPad - rightPad);
      const availH = Math.max(200, stageH - topPad - botPad);
      const zoom = Math.max(0.32, Math.min(1.0, Math.min(availW / boxW, availH / boxH)));
      const x = Math.round(leftPad + (availW - boxW * zoom) / 2 - minX * zoom);
      const y = Math.round(topPad + (availH - boxH * zoom) / 2 - minY * zoom);
      void inst.setViewport({ x, y, zoom }, { duration: durationMs });
    }, 80);
  }, []);

  const handleViewportCommand = useCallback((cmd: focusHelpers.FocusViewportEvent): void => {
    const inst = flowInstRef.current;
    if (inst === null) return;
    if (cmd.centerCardId || cmd.centerTitle) {
      const wantTitle = (cmd.centerTitle ?? '').trim().toLowerCase();
      const targetNode = flowNodesRef.current.find((n) => {
        if (n.type === 'focusCard') {
          if (cmd.centerCardId && n.id === cmd.centerCardId) return true;
          return wantTitle.length > 0 && n.data.card.title.toLowerCase().includes(wantTitle);
        }
        if (n.type === 'diagramNode' && n.data.diagram.id === cmd.centerCardId) return true;
        if (n.type === 'diagramNode' && wantTitle.length > 0) {
          return n.data.diagram.title.toLowerCase().includes(wantTitle);
        }
        return false;
      });
      if (targetNode !== undefined) {
        let w = treeLayout.FOCUS_CARD_W;
        if (typeof targetNode.style?.width === 'number') w = targetNode.style.width;
        const h = targetNode.measured?.height ?? 220;
        void inst.setCenter(targetNode.position.x + w / 2, targetNode.position.y + h / 2, {
          zoom: cmd.zoom ?? 0.95, duration: 360,
        });
        return;
      }
    }
    if (cmd.zoomAction === 'fit') { scheduleFitView(340); return; }
    if (cmd.zoomAction === 'in') { void inst.zoomIn({ duration: 260 }); return; }
    if (cmd.zoomAction === 'out') { void inst.zoomOut({ duration: 260 }); return; }
    if (cmd.zoomAction === 'reset') { void inst.zoomTo(1, { duration: 260 }); return; }
    if (typeof cmd.zoom === 'number') void inst.zoomTo(cmd.zoom, { duration: 280 });
  }, [scheduleFitView]);

  const stage = useFocusBoardState({
    botId: props.botId, focusedCardId: props.focusedCardId, notifyToast: true, replay: isReplayMode,
    onSelectFocusedCard: props.onSelectFocusedCard, onViewportCommand: handleViewportCommand,
  });

  const matchedSnapshot = useMemo(() => {
    if (!inspectedTurn) return null;
    return focusHelpers.matchFocusTurnSnapshot(stage.snapshots, inspectedTurn);
  }, [stage.snapshots, inspectedTurn]);

  const displayedCards = useMemo(() => {
    if (isReplayMode) return matchedSnapshot?.activeCards ?? [];
    return stage.board.activeCards;
  }, [isReplayMode, matchedSnapshot, stage.board.activeCards]);

  useEffect(() => {
    setCreateOpen(false);
    setPoolDropdownOpen(false);
    setSelectedDiagramId('');
    setDiagramDetail(null);
    setSubtaskDetail(null);
    setEditingLeafId('');
    setHoveredLeafId('');
    setClickedLeafId('');
    setCollapsedSubKeys(new Set());
    setMeasuredCardHeights(new Map());
    lastDiagIdRef.current = '';
  }, [props.botId]);

  useEffect(() => {
    addIntent.current += 1;
    setCreateOpen(false);
    setPoolDropdownOpen(false);
    setDiagramDetail(null);
    setSubtaskDetail(null);
    setEditingLeafId('');
    stage.setDrawerSel({ cardId: '', knowledgeId: '' });
    pendingReplayFitRef.current = true;
    scheduleFitView(240);
  }, [inspectedEntryKey, stage.setDrawerSel, scheduleFitView]);

  useEffect(() => {
    const newest = allChatDiagrams[allChatDiagrams.length - 1];
    if (!newest || newest.id === lastDiagIdRef.current) return;
    lastDiagIdRef.current = newest.id;
    setSelectedDiagramId(newest.id);
    setDiagramVisible(true);
  }, [allChatDiagrams]);

  // 跨视图展开必须等节点真正进入画布后才消费。原始数据同时覆盖已移出最近十二张的历史图。
  const projectedTarget = useMemo(() => {
    if (!pendingDiagram || pendingDiagram.botId !== props.botId) return null;
    const { diagram } = pendingDiagram;
    return allChatDiagrams.find((d) => d.entryId === diagram.entryId && d.rawCode === diagram.rawCode) ?? diagram;
  }, [pendingDiagram, props.botId, allChatDiagrams]);

  useEffect(() => {
    if (!projectedTarget) return;
    if (isReplayMode) props.onClearInspectedTurn?.();
    setProjected(projectedTarget);
    setSelectedDiagramId(projectedTarget.id);
    setDiagramVisible(true);
  }, [projectedTarget, isReplayMode, props.onClearInspectedTurn]);

  const targetId = projectedTarget?.id;
  const diagramReady = Boolean(targetId && flowNodes.some((n) => n.type === 'diagramNode'
    && n.data.diagram.id === targetId));
  useEffect(() => {
    if (!diagramReady || !viewportReady || !targetId || isReplayMode) return;
    const timer = window.setTimeout(() => {
      if (posHelper.useMapStore.getState().pendingDiagram !== pendingDiagram) return;
      window.clearTimeout(fitTimerRef.current);
      handleViewportCommand({ scopeId: props.botId, centerCardId: targetId, zoom: 0.9, at: Date.now() });
      posHelper.useMapStore.setState({ pendingDiagram: undefined });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [pendingDiagram, props.botId, targetId, diagramReady, viewportReady, isReplayMode, handleViewportCommand]);


  useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      if (cmd === undefined) return;
      if (typeof cmd.dockCollapsed === 'boolean') { setDockCollapsed(cmd.dockCollapsed); scheduleFitView(220); }
      if (typeof cmd.focusDiagramTitle === 'string' && cmd.focusDiagramTitle.trim().length > 0) {
        const kw = cmd.focusDiagramTitle.trim().toLowerCase();
        const hit = [...chatDiagrams].reverse().find((d) => d.title.toLowerCase().includes(kw));
        if (hit) { setSelectedDiagramId(hit.id); setDiagramVisible(true); }
        window.clearTimeout(centerTimerRef.current);
        centerTimerRef.current = window.setTimeout(() => handleViewportCommand({
          scopeId: props.botId, centerTitle: cmd.focusDiagramTitle, zoom: 0.9, at: Date.now(),
        }), 120);
      }
      if (typeof cmd.openCardId === 'string' && cmd.openCardId.length > 0) {
        setDiagramDetail(null); setSubtaskDetail(null);
        stage.setDrawerSel({ cardId: cmd.openCardId, knowledgeId: cmd.openKnowledgeId ?? '' });
      } else if (typeof cmd.openKnowledgeId === 'string' && cmd.openKnowledgeId.length > 0) {
        const knId = cmd.openKnowledgeId;
        setDiagramDetail(null); setSubtaskDetail(null);
        stage.setDrawerSel((prev) => ({
          cardId: prev.cardId || (displayedCards[0]?.id ?? ''), knowledgeId: knId,
        }));
      }
      if (cmd.canvasZoom !== undefined || cmd.centerCardId || cmd.centerTitle) {
        handleViewportCommand({
          scopeId: props.botId, zoom: typeof cmd.canvasZoom === 'number' ? cmd.canvasZoom : undefined,
          zoomAction: typeof cmd.canvasZoom === 'string' ? cmd.canvasZoom : undefined,
          centerCardId: cmd.centerCardId, centerTitle: cmd.centerTitle, at: Date.now(),
        });
      }
    };
    window.addEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
  }, [props.botId, chatDiagrams, scheduleFitView, handleViewportCommand, stage.setDrawerSel, displayedCards]);

  useEffect(() => {
    const prev = prevSyncRef.current;
    prevSyncRef.current = { botId: props.botId, running: runningCount, len: timelineLength };
    if (prev.botId !== props.botId) return;
    if ((prev.running > 0 && runningCount === 0) || timelineLength > prev.len) {
      void stage.loadStageData({ silent: true });
    }
  }, [props.botId, runningCount, timelineLength, stage.loadStageData]);

  const unlitChecklistItems = useMemo(() => {
    const occupied = new Set<string>();
    for (const c of [...stage.board.activeCards, ...stage.board.hiddenCards]) {
      occupied.add(c.id);
      if (c.checklistItemId.length > 0) occupied.add(c.checklistItemId);
    }
    return stage.checklistItems.filter((item) => !occupied.has(item.id) && !item.done);
  }, [stage.board.activeCards, stage.board.hiddenCards, stage.checklistItems]);

  const handleToggleCardLeaves = useCallback((cardId: string): void => {
    setCollapsedCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId); else next.add(cardId);
      return next;
    });
  }, []);

  const handleToggleSubChildren = useCallback((subKey: string): void => {
    setCollapsedSubKeys((prev) => {
      const next = new Set(prev);
      if (next.has(subKey)) next.delete(subKey); else next.add(subKey);
      return next;
    });
  }, []);

  const handleAddChildSubtask = useCallback((card: focusHelpers.FocusCardItem, parentSubtaskId: string): void => {
    if (isReplayMode || card.isOverflowBucket) return;
    const intent = ++addIntent.current;
    const trigger = document.activeElement;
    const newId = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const newChild: focusHelpers.FocusSubtaskItem = { id: newId, title: '新子节点', done: false };
    const nextSubtasks = treeLayout.appendChildSubtaskInTree(card.subtasks, parentSubtaskId, newChild);
    if (nextSubtasks === card.subtasks) { void antdMsg.warning('最多支持 4 层子节点展开'); return; }
    setCollapsedCardIds((prev) => {
      if (!prev.has(card.id)) return prev;
      const next = new Set(prev);
      next.delete(card.id);
      return next;
    });
    if (parentSubtaskId.length > 0) {
      const subKey = `${card.id}:${parentSubtaskId}`;
      setCollapsedSubKeys((prev) => {
        if (!prev.has(subKey)) return prev;
        const next = new Set(prev);
        next.delete(subKey);
        return next;
      });
    }
    void stage.patchBoardAction({
      busyKey: `addsub:${card.id}`,
      body: { action: 'update_card', cardId: card.id, patch: { subtasks: nextSubtasks } },
      reason: `向聚焦卡 ${card.title} 新增子节点`, errorFallback: '新增子节点失败',
      onSuccess: () => {
        if (intent !== addIntent.current || document.activeElement !== trigger || !document.hasFocus()) return;
        if (!trigger || !stageElRef.current?.contains(trigger)) return;
        setEditingLeafId(`leaf:${card.id}:${newId}`);
      },
    });
  }, [isReplayMode, stage.patchBoardAction, antdMsg]);

  const handleRenameSubtask = useCallback((
    card: focusHelpers.FocusCardItem, subtaskId: string, nextTitle: string,
  ): void => {
    setEditingLeafId('');
    if (isReplayMode) return;
    const nextSubtasks = treeLayout.renameSubtaskInTree(card.subtasks, subtaskId, nextTitle);
    if (nextSubtasks === card.subtasks) return;
    void stage.patchBoardAction({
      busyKey: `sub:${card.id}:${subtaskId}`,
      body: { action: 'update_card', cardId: card.id, patch: { subtasks: nextSubtasks } },
      reason: `修改聚焦子节点名称为 ${nextTitle}`, errorFallback: '保存子节点名称失败',
    });
  }, [isReplayMode, stage.patchBoardAction]);

  const handleHoverLeaf = useCallback((leafId: string, hovered: boolean): void => {
    setHoveredLeafId((prev) => {
      if (hovered) return leafId;
      return prev === leafId ? '' : prev;
    });
  }, []);

  const handleJumpDispatcher = useCallback((sessionId: string): void => {
    void focusHelpers.jumpToDispatcherSessionSafe({
      sessionId,
      botId: props.botId,
      onMissing: (msg) => void antdMsg.warning(msg),
    });
  }, [props.botId, antdMsg]);

  const handleAddModelTreeCard = useCallback((tree: apiClient.ModelTreeNodeItem): void => {
    const allNodes = modelTreeSnap?.nodes ?? [];
    const payload = treeLayout.convertModelTreeToFocusCard(tree, allNodes);
    void stage.patchBoardAction({
      busyKey: `mt:${tree.id}`,
      body: { action: 'add_card', card: payload },
      reason: `从模型树库投射「${tree.title}」到聚焦画布`, errorFallback: '载入模型树到画布失败',
      onSuccess: () => {
        setPoolDropdownOpen(false);
        void antdMsg.success(`已将模型树「${tree.title}」点亮到画布`);
      },
    });
  }, [modelTreeSnap?.nodes, stage.patchBoardAction, antdMsg]);

  const handleCreateCustomCard = async (input: {
    readonly title: string; readonly tagsText: string; readonly subtasksText: string; readonly summary: string;
  }): Promise<boolean> => {
    if (creatingCard) return false;
    const cleanTitle = input.title.trim();
    if (cleanTitle.length === 0 || props.botId.trim().length === 0) {
      void antdMsg.warning('请输入聚焦工作卡标题'); return false;
    }
    setCreatingCard(true);
    try {
      const subtasks = input.subtasksText.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean)
        .map((line, idx) => parseSubtaskLineWithRole(line, idx));
      return await stage.patchBoardAction({
        busyKey: 'create:custom',
        body: {
          action: 'add_card',
          card: {
            title: cleanTitle, summary: input.summary.trim(),
            tags: focusHelpers.parseTagInputText(input.tagsText), subtasks,
          },
        },
        reason: `新建手动聚焦工作卡 ${cleanTitle}`, errorFallback: '新建聚焦工作卡失败',
        onSuccess: () => { setCreateOpen(false); void antdMsg.success('已点亮新聚焦工作卡'); },
      });
    } finally { setCreatingCard(false); }
  };

  const handleConvertDiagramToCard = useCallback(async (
    diagram: canvasEngine.ExtractedChatDiagram,
  ): Promise<boolean> => {
    if (isReplayMode || props.botId.trim().length === 0) return false;
    const payload = treeLayout.convertChatDiagramToFocusCard(diagram);
    return stage.patchBoardAction({
      busyKey: `diag2card:${diagram.id}`,
      body: { action: 'add_card', card: payload },
      reason: `将导图「${diagram.title}」转为画布拼图因素卡`,
      errorFallback: '转为画布拼图因素卡失败',
      onSuccess: () => {
        setDiagramDetail(null);
        void antdMsg.success(`已将「${payload.title}」转为画布拼图因素卡`);
      },
    });
  }, [isReplayMode, props.botId, stage.patchBoardAction, antdMsg]);

  const handleCycleSubtaskRole = useCallback((
    card: focusHelpers.FocusCardItem, subtaskId: string, nextRole: focusHelpers.FocusCausalRole,
  ): void => {
    if (isReplayMode) return;
    void stage.handlePatchSubtaskRole({ cardId: card.id, subtaskId, causalRole: nextRole });
  }, [isReplayMode, stage.handlePatchSubtaskRole]);

  const handleDeleteSubtaskLeaf = useCallback((cardId: string, subtaskId: string): void => {
    if (isReplayMode) return;
    setSubtaskDetail((prev) => {
      if (prev && prev.card.id === cardId && prev.subtask.id === subtaskId) return null;
      return prev;
    });
    void stage.handleDeleteSubtask({ cardId, subtaskId });
  }, [isReplayMode, stage.handleDeleteSubtask]);

  useEffect(() => {
    const auto = treeLayout.computeRightwardFocusCardPositions(
      displayedCards, measuredCardHeights, collapsedCardIds, collapsedSubKeys,
    );
    let saved: Readonly<Record<string, domainTypes.MapPosition>> | undefined;
    let leafOffsets: Readonly<Record<string, treeLayout.LeafManualOffset>> | undefined;
    if (!isReplayMode && !autoAlign) {
      saved = savedPositionsByBot[props.botId];
      leafOffsets = leafOffsetsByBot[props.botId];
    }
    const basePos = new Map<string, domainTypes.MapPosition>();
    let maxRightEdge = -Infinity;
    let minTopY = 0;
    for (const c of displayedCards) {
      const p = saved?.[c.id] ?? auto.positions.get(c.id) ?? { x: 0, y: 0 };
      basePos.set(c.id, p);
      const rightSpan = auto.rightSpanByCardId.get(c.id) ?? 0;
      const rightEdge = p.x + auto.width + rightSpan;
      if (rightEdge > maxRightEdge) maxRightEdge = rightEdge;
      if (p.y < minTopY) minTopY = p.y;
    }
    let diagOffset: domainTypes.MapPosition = { x: 0, y: 0 };
    if (Number.isFinite(maxRightEdge)) {
      diagOffset = { x: Math.round(maxRightEdge + 128), y: Math.round(minTopY) };
    }
    const diagOffsetKey = `${String(diagOffset.x)},${String(diagOffset.y)}`;
    const diagOffsetChanged = lastDiagOffsetKeyRef.current !== diagOffsetKey;
    lastDiagOffsetKeyRef.current = diagOffsetKey;
    const prevById = new Map(flowNodesRef.current.map((node) => [node.id, node]));
    const cardHeights = new Map([...measuredCardHeights, ...collectMeasuredCardHeights(flowNodesRef.current)]);
    const openKn = (c: focusHelpers.FocusCardItem, nodeId: string): void => {
      setDiagramDetail(null); setSubtaskDetail(null);
      stage.setDrawerSel({ cardId: c.id, knowledgeId: nodeId }); stage.notifyFocusedCard(c);
    };
    const selectCard = (c: focusHelpers.FocusCardItem): void => {
      stage.notifyFocusedCard(c);
      const refCount = focusHelpers.resolveReferencedKnowledgeNodes(c.knowledgeIds, stage.knowledgeById).length;
      if (!hasFocusCardDetail(c, refCount)) return;
      setDiagramDetail(null); setSubtaskDetail(null);
      setDrawerEditSignal({ forceEdit: false, tick: 0 });
      stage.setDrawerSel({ cardId: c.id, knowledgeId: '' });
    };
    const editCard = (c: focusHelpers.FocusCardItem): void => {
      stage.notifyFocusedCard(c);
      setDiagramDetail(null); setSubtaskDetail(null);
      stage.setDrawerSel({ cardId: c.id, knowledgeId: '' });
      setDrawerEditSignal((p) => ({ forceEdit: !isReplayMode, tick: p.tick + 1 }));
    };
    const openSubtask = (detail: SubtaskDetailView): void => {
      if (!canInspectSubtaskItem(detail.card, detail.subtask)) return;
      setDiagramDetail(null);
      stage.setDrawerSel({ cardId: '', knowledgeId: '' });
      setDrawerEditSignal({ forceEdit: false, tick: 0 });
      setSubtaskDetail(detail);
    };
    const editSubtask = (detail: SubtaskDetailView): void => {
      setDiagramDetail(null);
      stage.setDrawerSel({ cardId: '', knowledgeId: '' });
      setSubtaskDetail(detail);
      setDrawerEditSignal((p) => ({ forceEdit: !isReplayMode, tick: p.tick + 1 }));
    };
    const inspectDiagram = (detail: DiagramDetailView): void => {
      setSubtaskDetail(null);
      stage.setDrawerSel({ cardId: '', knowledgeId: '' });
      setDiagramDetail(detail);
    };
    const selectedSubKey = subtaskDetail ? `${subtaskDetail.card.id}:${subtaskDetail.subtask.id}` : '';
    const satCommon = {
      cards: displayedCards, cardWidth: auto.width, knowledgeById: stage.knowledgeById,
      selectedKnowledgeId: stage.drawerSel.knowledgeId, onOpenKnowledge: openKn,
    };
    const leafCommon = {
      cards: displayedCards, cardWidth: auto.width, collapsedCardIds, collapsedSubKeys,
      leafOffsets, editingLeafId, readonly: isReplayMode,
      knowledgeById: stage.knowledgeById, selectedSubtaskKey: selectedSubKey, busyKeys: stage.busyKeys,
      onToggleSubtask: (cid: string, sid: string) => void stage.handleToggleSubtask({ cardId: cid, subtaskId: sid }),
      onToggleSubChildren: handleToggleSubChildren, onOpenSubtaskDetail: openSubtask,
      onEditSubtaskDetail: editSubtask,
      onSelectLeafTrace: setClickedLeafId, onHoverLeaf: handleHoverLeaf,
      onAddChildSubtask: handleAddChildSubtask,
      onCycleSubtaskRole: handleCycleSubtaskRole,
      onDeleteSubtask: handleDeleteSubtaskLeaf,
      onStartRenameLeaf: setEditingLeafId,
      onCommitRenameLeaf: handleRenameSubtask, onCancelRenameLeaf: () => setEditingLeafId(''),
      onJumpDispatcher: handleJumpDispatcher, onSelectCard: selectCard, onEditCard: editCard,
    };
    const diagBuilt = buildMultiDiagramNodesAndEdges({
      diagrams: activeDiagrams, startOffset: diagOffset,
      selectedLabel: diagramDetail?.selectedLabel ?? '', onInspect: inspectDiagram,
    });
    const resolved = new Map<string, domainTypes.MapPosition>();
    const cardNodes: FocusCanvasNode[] = displayedCards.map((card) => {
      const ex = prevById.get(card.id);
      let pos = basePos.get(card.id) ?? { x: 0, y: 0 };
      if (ex?.dragging === true) pos = ex.position;
      resolved.set(card.id, pos);
      const linked = card.checklistItemId ? stage.checklistById.get(card.checklistItemId) : undefined;
      const referencedNodes = focusHelpers.resolveReferencedKnowledgeNodes(card.knowledgeIds, stage.knowledgeById);
      const node: FocusCardFlowNode = {
        id: card.id, type: 'focusCard', position: pos, zIndex: 2, draggable: !isReplayMode, selectable: false,
        style: { width: auto.width },
        data: {
          card, linkedChecklist: linked, busyKeys: stage.busyKeys, referencedNodes,
          hasDetail: hasFocusCardDetail(card, referencedNodes.length),
          leafCount: getCardTotalLeafCount(card), leavesExpanded: !collapsedCardIds.has(card.id),
          readonly: isReplayMode,
          selected: stage.drawerSel.cardId === card.id || props.focusedCardId === card.id,
          onOpenKnowledge: openKn, onToggleLeaves: handleToggleCardLeaves,
          onAddRootSubtask: (c) => handleAddChildSubtask(c, ''),
          onDoubleClickEdit: editCard,
          onHide: (id) => void stage.handleHideCard(id),
          onToggleSubtask: (cid, sid) => void stage.handleToggleSubtask({ cardId: cid, subtaskId: sid }),
          onToggleChecklistDone: (item) => void stage.handleToggleChecklistDone(item),
        },
      };
      if (ex?.measured !== undefined) node.measured = ex.measured;
      if (ex?.dragging !== undefined) node.dragging = ex.dragging;
      return node;
    });
    const leaves = buildFocusLeafNodesAndEdges({ ...leafCommon, cardPositions: resolved, cardHeights });
    const satellites = buildSatelliteNodesAndEdges({ ...satCommon, cardPositions: resolved });
    setFlowEdges([...satellites.edges, ...leaves.edges, ...diagBuilt.edges]);
    const leafNodes = leaves.nodes.map((ln) => {
      const ex = prevById.get(ln.id);
      if (ex?.dragging === true) return { ...ln, position: ex.position, dragging: true, measured: ex.measured };
      if (ex?.measured !== undefined) return { ...ln, measured: ex.measured };
      return ln;
    });
    const diagNodes = diagBuilt.nodes.map((dn) => {
      const ex = prevById.get(dn.id);
      if (!ex) return dn;
      if (diagOffsetChanged) return { ...dn, measured: ex.measured };
      return { ...dn, position: ex.position, measured: ex.measured };
    });
    const contentNodes = [...cardNodes, ...leafNodes, ...satellites.nodes, ...diagNodes];
    const frames = treeLayout.buildAutoSizingGroupFrames(contentNodes);
    setFlowNodes([...frames, ...contentNodes]);
  }, [
    displayedCards, isReplayMode, autoAlign, savedPositionsByBot, leafOffsetsByBot, measuredCardHeights,
    props.botId, props.focusedCardId, stage.drawerSel.cardId, stage.drawerSel.knowledgeId, stage.busyKeys,
    stage.knowledgeById, stage.checklistById, collapsedCardIds, collapsedSubKeys, editingLeafId, activeDiagrams,
    diagramDetail?.selectedLabel, subtaskDetail, handleToggleCardLeaves, handleToggleSubChildren,
    handleAddChildSubtask, handleCycleSubtaskRole, handleDeleteSubtaskLeaf,
    handleRenameSubtask, handleHoverLeaf, handleJumpDispatcher,
    stage.notifyFocusedCard, stage.handleHideCard,
    stage.handleToggleSubtask, stage.handleToggleChecklistDone, stage.setDrawerSel,
  ]);

  let activeSubtaskLeafId = '';
  if (subtaskDetail) activeSubtaskLeafId = `leaf:${subtaskDetail.card.id}:${subtaskDetail.subtask.id}`;
  const tracedLeafId = hoveredLeafId || activeSubtaskLeafId || clickedLeafId;

  const traced = useMemo(
    () => traceFocusPath(flowNodes, flowEdges, nodesById, tracedLeafId),
    [flowNodes, flowEdges, nodesById, tracedLeafId],
  );

  const hasFlowNodes = flowNodes.length > 0;
  useEffect(() => {
    if (hasFlowNodes && flowInstRef.current !== null && initialFittedBotRef.current !== props.botId) {
      initialFittedBotRef.current = props.botId;
      scheduleFitView(220);
    } else if (pendingReplayFitRef.current && hasFlowNodes && flowInstRef.current !== null) {
      pendingReplayFitRef.current = false;
      scheduleFitView(240);
    }
  }, [props.botId, hasFlowNodes, inspectedEntryKey, scheduleFitView]);

  useEffect(() => () => {
    if (fitTimerRef.current !== undefined) window.clearTimeout(fitTimerRef.current);
    window.clearTimeout(centerTimerRef.current);
  }, []);

  const handleNodesChange: xyflow.OnNodesChange<FocusCanvasNode> = useCallback((changes) => {
    const dimChanges = changes.getByType('dimensions');
    setFlowNodes((prev) => applyLinkedFocusNodeChanges(prev, changes));
    if (dimChanges.length === 0) return;
    setMeasuredCardHeights((prevHeights) => {
      let changed = false;
      const next = new Map(prevHeights);
      for (const dc of dimChanges) {
        const h = dc.dimensions?.height;
        if (typeof h !== 'number' || h <= 40) continue;
        const node = nodesById.get(dc.id);
        if (node?.type !== 'focusCard') continue;
        const rounded = Math.round(h);
        if (Math.abs((next.get(dc.id) ?? 0) - rounded) > 3) {
          next.set(dc.id, rounded);
          changed = true;
        }
      }
      return changed ? next : prevHeights;
    });
  }, [nodesById]);

  const handleNodeDragStart: xyflow.OnNodeDrag<FocusCanvasNode> = useCallback((_ev, node) => {
    dragStartRef.current = { id: node.id, x: node.position.x, y: node.position.y };
  }, []);

  const handleNodeDragStop: xyflow.OnNodeDrag<FocusCanvasNode> = useCallback((_ev, node) => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (isReplayMode || props.botId.trim().length === 0) return;
    if (start && start.id === node.id
      && Math.abs(node.position.x - start.x) < 2 && Math.abs(node.position.y - start.y) < 2) {
      return;
    }
    if (node.type === 'focusCard') {
      setAutoAlign(false);
      focusHelpers.writeStorageJson(AUTO_ALIGN_KEY, false);
      setSavedPositionsByBot((prev) => posHelper.updateScopedPositionMap({
        storageKey: FOCUS_POS_KEY, prevAll: prev, scopeId: props.botId, sessionId: node.id,
        position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
      }));
      return;
    }
    if (node.type === 'focusLeaf') {
      const clampedX = Math.max(node.data.parentRight + treeLayout.LEAF_MIN_GAP_X, node.position.x);
      const dx = Math.round(clampedX - node.data.autoPos.x);
      const dy = Math.round(node.position.y - node.data.autoPos.y);
      setAutoAlign(false);
      focusHelpers.writeStorageJson(AUTO_ALIGN_KEY, false);
      setLeafOffsetsByBot((prev) => posHelper.updateScopedPositionMap({
        storageKey: LEAF_OFFSET_KEY, prevAll: prev, scopeId: props.botId, sessionId: node.id,
        position: { dx, dy },
      }));
    }
  }, [isReplayMode, props.botId]);

  const handleNodeClick: xyflow.NodeMouseHandler<FocusCanvasNode> = useCallback((_ev, node) => {
    setPoolDropdownOpen(false);
    if (node.type !== 'focusCard') return;
    stage.notifyFocusedCard(node.data.card);
    if (!node.data.hasDetail) return;
    setDiagramDetail(null);
    setSubtaskDetail(null);
    setDrawerEditSignal({ forceEdit: false, tick: 0 });
    stage.setDrawerSel({ cardId: node.data.card.id, knowledgeId: '' });
  }, [stage.setDrawerSel, stage.notifyFocusedCard]);

  const handleAutoAlign = useCallback((): void => {
    if (!isReplayMode && props.botId.trim().length > 0) {
      setSavedPositionsByBot((prev) => posHelper.clearScopedPositionMap({
        storageKey: FOCUS_POS_KEY, prevAll: prev, scopeId: props.botId,
      }));
      setLeafOffsetsByBot((prev) => posHelper.clearScopedPositionMap({
        storageKey: LEAF_OFFSET_KEY, prevAll: prev, scopeId: props.botId,
      }));
    }
    setAutoAlign(true);
    focusHelpers.writeStorageJson(AUTO_ALIGN_KEY, true);
    scheduleFitView(260);
    void antdMsg.success('已自动对齐聚焦画布与模型树');
  }, [isReplayMode, props.botId, scheduleFitView, antdMsg]);

  const overloadText = stage.board.overloadMessage
    || '提醒：您当前关注的事情过多，已保留前 4 个核心主题，其余归入「混杂」卡。';
  const dockClass = dockFloat.interacting ? 'jb-focus-dock is-interacting' : 'jb-focus-dock';
  const modelTrees = modelTreeSnap?.trees ?? [];
  const modelTreeNodes = modelTreeSnap?.nodes ?? [];
  const poolCount = stage.board.hiddenCards.length + modelTrees.length + unlitChecklistItems.length;
  const poolLabel = `${t('common.focusTasks')} (${String(poolCount)})`;
  const hasCustomCardPos = Object.keys(savedPositionsByBot[props.botId] ?? {}).length > 0;
  const hasCustomLeafOff = Object.keys(leafOffsetsByBot[props.botId] ?? {}).length > 0;
  const hasCustomOffsets = hasCustomCardPos || hasCustomLeafOff;
  let diagBtnText = '展开导图';
  if (diagramVisible && activeDiagrams.length > 1) diagBtnText = `导图 (${String(activeDiagrams.length)})`;
  else if (diagramVisible && activeDiagrams[0]) diagBtnText = `导图：${activeDiagrams[0].title.slice(0, 8)}`;

  const drawerCard = displayedCards.find((c) => c.id === stage.drawerSel.cardId);
  const resolvedSubtaskDetail = useMemo((): SubtaskDetailView | null => {
    if (!subtaskDetail) return null;
    const freshCard = displayedCards.find((c) => c.id === subtaskDetail.card.id);
    if (!freshCard) return null;
    const freshSub = focusHelpers.findSubtaskInTree(freshCard.subtasks, subtaskDetail.subtask.id);
    if (!freshSub) return null;
    return { card: freshCard, pathLabel: subtaskDetail.pathLabel, subtask: freshSub };
  }, [subtaskDetail, displayedCards]);
  const drawerRefs = useMemo(() => {
    if (!drawerCard) return [];
    return focusHelpers.resolveReferencedKnowledgeNodes(drawerCard.knowledgeIds, stage.knowledgeById);
  }, [drawerCard, stage.knowledgeById]);
  const drawerChkId = drawerCard?.checklistItemId ?? '';
  const mergedDrawerProps = {
    ...stage.drawerProps,
    card: drawerCard,
    referencedNodes: drawerRefs,
    linkedChecklistItem: drawerChkId ? stage.checklistById.get(drawerChkId) : undefined,
  };

  return (
    <section ref={stageElRef} className="jb-focus-stage" aria-label="全幅悬浮聚焦画布工作台">
      <div className="jb-focus-canvas">
        {isReplayMode && inspectedTurn && (
          <div className="jb-focus-replay-banner" role="status" aria-label="历史轮次回看提示">
            <span className="jb-focus-replay-banner__text" title={matchedSnapshot?.label || inspectedTurn.preview}>
              🕰️ 正在回看此轮画布</span>
            <span className="jb-focus-replay-banner__sep" aria-hidden="true">·</span>
            <button type="button" className="jb-focus-replay-banner__btn"
              onClick={() => props.onClearInspectedTurn?.()}>回到最新实时画布</button></div>)}
        <div className="jb-focus-corner-tools">
          <Tooltip title={dockCollapsed ? '展开悬浮对话框' : '收起悬浮对话框'}>
            <Button size="small" type="text" className="jb-focus-reset-btn"
              icon={dockCollapsed ? <I.MenuUnfoldOutlined /> : <I.MenuFoldOutlined />}
              onClick={() => { setDockCollapsed((prev) => !prev); scheduleFitView(240); }}>
              {dockCollapsed ? '展开对话' : '收起对话'}</Button></Tooltip>
          {chatDiagrams.length > 0 && (
            <Tooltip title={diagramVisible ? '点击隐藏主画布导图（随时可重新展开）' : '在主画布展开对话导图'}>
              <Button size="small" type="text" className="jb-focus-reset-btn" icon={<I.NodeIndexOutlined />}
                onClick={() => setDiagramVisible((v) => !v)}>{diagBtnText}</Button></Tooltip>)}
          {runningCount > 0 && (
            <span className="jb-focus-toolbar__live"><Spin size="small" /><span>同步中</span></span>)}
          <Tooltip title="一键恢复整齐的左→右模型树自动对齐摆位">
            <Button size="small" type="text" className="jb-focus-reset-btn jb-focus-auto-align-btn"
              data-active={autoAlign && !hasCustomOffsets} icon={<I.ApartmentOutlined />}
              onClick={handleAutoAlign}>自动对齐</Button></Tooltip>
          <Tooltip title="展开待聚焦任务、模型树库与未亮起工作清单">
            <Button size="small" type="text" className="jb-focus-reset-btn jb-focus-pool-trigger"
              disabled={isReplayMode} data-open={poolDropdownOpen} icon={<I.InboxOutlined />}
              aria-expanded={poolDropdownOpen}
              onClick={() => setPoolDropdownOpen((v) => !v)}>
              <span>{poolLabel}</span>
              <I.DownOutlined className="jb-focus-pool-trigger__caret" /></Button></Tooltip>
          <Button size="small" type="primary" icon={<I.PlusOutlined />}
            disabled={isReplayMode || props.botId.length === 0}
            onClick={() => { setPoolDropdownOpen(false); setCreateOpen(true); }}>新建聚焦卡</Button>
          <Tooltip title="刷新画布">
            <Button size="small" type="text" loading={stage.loading} icon={<I.ReloadOutlined />}
              aria-label="刷新画布" onClick={() => {
                void stage.loadStageData({ silent: false });
                void refreshModelTrees();
              }} /></Tooltip></div>
        {!isReplayMode && poolDropdownOpen && (
          <div ref={poolRef} className="jb-focus-pool-dropdown" role="dialog" aria-label="待聚焦任务下拉面板">
            <FocusFloatingPool botId={props.botId} hiddenCards={stage.board.hiddenCards}
              unlitChecklists={unlitChecklistItems} modelTrees={modelTrees} modelTreeNodes={modelTreeNodes}
              busyKeys={stage.busyKeys}
              onShowHiddenCard={(cardId) => void stage.patchBoardAction({
                busyKey: `show:${cardId}`, body: { action: 'show', cardId },
                reason: `从未聚焦池拉回聚焦卡 ${cardId}`, errorFallback: '拉回聚焦卡失败',
                onSuccess: () => setPoolDropdownOpen(false),
              })}
              onAddModelTreeCard={handleAddModelTreeCard}
              onAddChecklistCard={(item) => void stage.patchBoardAction({
                busyKey: `add:${item.id}`,
                body: {
                  action: 'add_card',
                  card: {
                    id: item.id, title: item.title, summary: item.content,
                    checklistItemId: item.id, tags: item.tags,
                  },
                },
                reason: `拉入工作清单卡 ${item.title} 至聚焦画布`, errorFallback: '拉入工作卡失败',
                onSuccess: () => setPoolDropdownOpen(false),
              })} /></div>)}
        {!isReplayMode && stage.board.overloadWarning && (
          <div className="jb-focus-overload-banner jb-focus-overload-banner--corner" role="status">
            <I.AlertOutlined className="jb-focus-overload-banner__icon" /><span>{overloadText}</span></div>)}
        {stage.loadError.length > 0 && (
          <div className="jb-focus-error"><Alert type="error" showIcon message={stage.loadError} /></div>)}
        {stage.loading && displayedCards.length === 0 && !hasActiveDiagrams && (
          <div className="jb-focus-loading"><Spin /><span>正在加载 {props.botName} 的画布…</span></div>)}
        {isReplayMode && !stage.loading && displayedCards.length === 0 && !hasActiveDiagrams && (
          <div className="jb-focus-replay-empty" role="status">
            <div className="jb-focus-replay-empty__card">
              <span className="jb-focus-replay-empty__title">该轮对话期间暂无画布记录</span>
              <span className="jb-focus-replay-empty__desc">点击其他对话气泡可继续回看历史演变，或返回实时画布。</span>
              <Button size="small" type="primary" onClick={() => props.onClearInspectedTurn?.()}>
                回到最新实时画布</Button></div></div>)}
        <xyflow.ReactFlow className="jb-focus-flow" nodes={traced.nodes} edges={traced.edges}
          nodeTypes={FOCUS_FLOW_NODE_TYPES} nodesDraggable panOnDrag zoomOnScroll
          nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null}
          minZoom={0.28} maxZoom={1.8} proOptions={PRO_OPTIONS}
          onInit={(inst) => {
            flowInstRef.current = inst;
            setViewportReady(true);
            if (flowNodesRef.current.length > 0 && initialFittedBotRef.current !== props.botId) {
              initialFittedBotRef.current = props.botId;
              scheduleFitView(220);
            }
          }}
          onPaneClick={() => { setPoolDropdownOpen(false); setClickedLeafId(''); }}
          onNodesChange={handleNodesChange} onNodeDragStart={handleNodeDragStart}
          onNodeDragStop={handleNodeDragStop} onNodeClick={handleNodeClick}>
          <xyflow.Background variant={xyflow.BackgroundVariant.Dots} gap={24} size={1.2} /></xyflow.ReactFlow>
        <CanvasVoiceCapsule botId={props.botId} /></div>

      {!dockCollapsed && (
        <div ref={dockFloat.boxRef} className={dockClass} aria-label="悬浮对话窗口"
          style={{ left: dockFloat.rect.x, top: dockFloat.rect.y, width: dockFloat.rect.w, height: dockFloat.rect.h }}>
          <div className="jb-focus-dock__tabs jb-float-drag-head" title="按住拖动窗口位置（双击恢复默认）"
            onPointerDown={dockFloat.onDragStart} onDoubleClick={dockFloat.resetRect}>
            <I.HolderOutlined className="jb-float-grip" />
            <span className="jb-focus-dock__title">
              <I.MessageOutlined />
              <span>{t('common.chat')}</span></span>
            <Tooltip title="收起悬浮对话窗口">
              <Button size="small" type="text" icon={<I.MinusOutlined />} aria-label="收起对话悬浮窗"
                onClick={() => setDockCollapsed(true)} /></Tooltip></div>
          <div className="jb-focus-dock__body">{props.chatPanelSlot}</div>
          <FloatResizeHandles onResizeStart={dockFloat.onResizeStart} /></div>)}

      <FocusDetailDrawer {...mergedDrawerProps} diagramDetail={diagramDetail} subtaskDetail={resolvedSubtaskDetail}
        forceEdit={drawerEditSignal.forceEdit} forceEditTick={drawerEditSignal.tick} readonly={isReplayMode}
        onCloseDiagram={() => setDiagramDetail(null)} onCloseSubtask={() => setSubtaskDetail(null)}
        onConvertDiagramToCard={handleConvertDiagramToCard}
        onJumpDispatcher={handleJumpDispatcher}
        onOpenSubtaskDetail={(detail) => {
          if (!canInspectSubtaskItem(detail.card, detail.subtask)) return;
          setDiagramDetail(null); stage.setDrawerSel({ cardId: '', knowledgeId: '' });
          setDrawerEditSignal({ forceEdit: false, tick: 0 }); setSubtaskDetail(detail);
        }}
        onOpenCardFromSubtask={(card) => {
          const refCount = focusHelpers.resolveReferencedKnowledgeNodes(card.knowledgeIds, stage.knowledgeById).length;
          if (!hasFocusCardDetail(card, refCount)) return;
          setSubtaskDetail(null); setDrawerEditSignal({ forceEdit: false, tick: 0 });
          stage.setDrawerSel({ cardId: card.id, knowledgeId: '' });
        }} />
      <FocusCreateCardModal open={!isReplayMode && createOpen} submitting={creatingCard}
        onCancel={() => setCreateOpen(false)} onSubmit={handleCreateCustomCard} /></section>
  );
}


// ======================================= 5. 对话态 6 卡位翼展画布层 =======================================

function readSavedWingOffsets(): Record<string, WingDragOffset> {
  const parsed = focusHelpers.readStorageJson(WING_OFFSET_KEY);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, WingDragOffset> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (v === null || typeof v !== 'object') continue;
    const rec = v as { readonly x?: unknown; readonly y?: unknown };
    if (typeof rec.x === 'number' && typeof rec.y === 'number') {
      out[k] = { x: Math.round(rec.x), y: Math.round(rec.y) };
    }
  }
  return out;
}

function clampWingOffset(el: HTMLElement | null, offset: WingDragOffset): WingDragOffset {
  const parent = el?.offsetParent;
  if (!el || !parent) return offset;
  const minX = 8 - el.offsetLeft;
  const minY = 8 - el.offsetTop;
  const maxX = parent.clientWidth - el.offsetWidth - 8 - el.offsetLeft;
  const maxY = parent.clientHeight - el.offsetHeight - 8 - el.offsetTop;
  const x = Math.max(minX, Math.min(maxX, offset.x));
  const y = Math.max(minY, Math.min(maxY, offset.y));
  return x === offset.x && y === offset.y ? offset : { x, y };
}


function WingFocusCard(props: {
  readonly card: focusHelpers.FocusCardItem; readonly side: 'left' | 'right'; readonly row: 0 | 1 | 2;
  readonly offset: WingDragOffset; readonly selected: boolean; readonly hasDetail: boolean;
  readonly onCommitOffset: (next: WingDragOffset) => void; readonly onResetOffset: () => void;
  readonly readonly: boolean;
  readonly onSelect: () => void; readonly onDoubleClickEdit: () => void;
  readonly onToggleSubtask: (subtaskId: string) => void;
}): JSX.Element {
  const cardElRef = useRef<HTMLElement | null>(null);
  const [liveOffset, setLiveOffset] = useState(props.offset);
  const liveOffsetRef = useRef(liveOffset);
  liveOffsetRef.current = liveOffset;
  const dragRef = useRef<{
    startX: number; startY: number; origX: number; origY: number;
    pointerId: number;
  } | null>(null);
  const movedRef = useRef(false);
  useLayoutEffect(() => {
    const el = cardElRef.current;
    if (!el) return;
    const restore = (): void => {
      const next = clampWingOffset(el, { x: props.offset.x, y: props.offset.y });
      setLiveOffset((prev) => prev.x === next.x && prev.y === next.y ? prev : next);
    };
    restore();
    const observer = new ResizeObserver(() => setLiveOffset((prev) => clampWingOffset(el, prev)));
    if (el.offsetParent) observer.observe(el.offsetParent);
    observer.observe(el);
    return () => observer.disconnect();
  }, [props.offset.x, props.offset.y, props.side, props.row]);
  const cancelDrag = (ev: ReactPointerEvent<HTMLElement>): void => {
    if (dragRef.current?.pointerId !== ev.pointerId) return;
    dragRef.current = null;
    setLiveOffset(clampWingOffset(cardElRef.current, props.offset));
  };
  const subStats = focusHelpers.countSubtaskTree(props.card.subtasks);
  const wingKind = focusHelpers.isTraceFocusCard(props.card) ? 'trace' : 'focus';

  return (
    <article ref={cardElRef} className="jb-wing-card" data-card-kind={wingKind} data-side={props.side}
      data-row={String(props.row)} data-selected={props.selected} data-has-detail={props.hasDetail}
      style={{ transform: `translate3d(${String(liveOffset.x)}px, ${String(liveOffset.y)}px, 0)` }}>
      <div className="jb-wing-card__head" title="按住拖动到画布任意位置（双击归回默认卡位）"
        onDoubleClick={props.onResetOffset}
        onPointerDown={(ev) => {
          if (dragRef.current || ev.button !== 0) return;
          if ((ev.target as HTMLElement).closest('button, input') !== null) return;
          ev.currentTarget.setPointerCapture(ev.pointerId); movedRef.current = false;
          dragRef.current = {
            startX: ev.clientX, startY: ev.clientY, origX: liveOffset.x, origY: liveOffset.y,
            pointerId: ev.pointerId,
          };
        }}
        onPointerMove={(ev) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== ev.pointerId) return;
          const dx = ev.clientX - d.startX;
          const dy = ev.clientY - d.startY;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedRef.current = true;
          liveOffsetRef.current = clampWingOffset(cardElRef.current, {
            x: Math.round(d.origX + dx), y: Math.round(d.origY + dy),
          });
          setLiveOffset(liveOffsetRef.current);
        }}
        onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}
        onPointerUp={(ev) => {
          if (dragRef.current?.pointerId !== ev.pointerId) return;
          dragRef.current = null;
          if (movedRef.current) props.onCommitOffset(liveOffsetRef.current);
        }}>
        <span className="jb-wing-card__drag" aria-hidden="true"><I.HolderOutlined /></span>
        <button type="button" className="jb-wing-card__title-btn"
          onClick={() => props.onSelect()}>
          <span className="jb-wing-card__title">{props.card.title}</span></button>
        {subStats.total > 0 && (
          <span className="jb-wing-card__progress">
            {String(subStats.done)}/{String(subStats.total)}</span>)}</div>
      <div className="jb-wing-card__scroll" onClick={() => props.onSelect()}
        onDoubleClick={(ev) => { ev.stopPropagation(); props.onDoubleClickEdit(); }}>
        {props.card.summary.length > 0 && <p className="jb-wing-card__summary">{props.card.summary}</p>}
        {props.card.subtasks.length > 0 && (
          <ul className="jb-wing-card__subtasks">
            {props.card.subtasks.map((sub) => (
              <li key={sub.id} className="jb-wing-card__subtask" data-done={sub.done}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (!props.readonly) props.onToggleSubtask(sub.id);
                }}>
                <Checkbox disabled={props.readonly} checked={sub.done} /><span>{sub.title}</span></li>
            ))}</ul>)}</div></article>
  );
}

/** 渲染对话态左右 6 卡位翼展画布层（独立滚动 + 自由拖拽 + 点击右侧详情抽屉）。 */
export function ChatWingCanvasLayer(props: {
  readonly botId: string; readonly focusedCardId: string;
  readonly inspectedTurn?: focusHelpers.InspectedTurnRef | null;
  readonly onClearInspectedTurn?: () => void;
  readonly onSelectFocusedCard: (card: focusHelpers.FocusedCardRef | null) => void;
}): JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const stage = useFocusBoardState({
    botId: props.botId, focusedCardId: props.focusedCardId, silentErrors: true, replay: props.inspectedTurn != null,
    onSelectFocusedCard: props.onSelectFocusedCard,
  });
  const handleWingJumpDispatcher = useCallback((sessionId: string): void => {
    void focusHelpers.jumpToDispatcherSessionSafe({
      sessionId,
      botId: props.botId,
      onMissing: (msg) => void antdMsg.warning(msg),
    });
  }, [props.botId, antdMsg]);
  const [offsetsByKey, setOffsetsByKey] = useState(readSavedWingOffsets);
  const [wingEditSignal, setWingEditSignal] = useState({ forceEdit: false, tick: 0 });
  const inspectedTurn = props.inspectedTurn ?? null;
  const matchedSnapshot = useMemo(() => {
    if (!inspectedTurn) return null;
    return focusHelpers.matchFocusTurnSnapshot(stage.snapshots, inspectedTurn);
  }, [stage.snapshots, inspectedTurn]);
  let sourceCards = stage.board.activeCards;
  if (inspectedTurn !== null) sourceCards = matchedSnapshot?.activeCards ?? [];
  const visibleCards = sourceCards.slice(0, WING_SLOTS.length);
  if (visibleCards.length === 0) return null;

  const updateOffset = (key: string, next: WingDragOffset | null): void => {
    setOffsetsByKey((prev) => {
      if (next === null && prev[key] === undefined) return prev;
      const updated = { ...prev };
      if (next === null) delete updated[key]; else updated[key] = next;
      focusHelpers.writeStorageJson(WING_OFFSET_KEY, updated);
      return updated;
    });
  };

  const drawerCard = sourceCards.find((c) => c.id === stage.drawerSel.cardId);
  let drawerRefs: readonly domainTypes.ThinkingNodeItem[] = [];
  if (drawerCard) {
    drawerRefs = focusHelpers.resolveReferencedKnowledgeNodes(drawerCard.knowledgeIds, stage.knowledgeById);
  }
  const drawerChkId = drawerCard?.checklistItemId ?? '';

  return (
    <>
      <div className="jb-wing-layer" aria-label="对话态左右 6 卡位翼展画布">
        {visibleCards.map((card, idx) => {
          const slot = WING_SLOTS[idx];
          if (slot === undefined) return null;
          const key = `${props.botId}:${card.id}`;
          const refCount = focusHelpers.resolveReferencedKnowledgeNodes(card.knowledgeIds, stage.knowledgeById).length;
          const cardDetailOk = hasFocusCardDetail(card, refCount);
          return (
            <WingFocusCard key={card.id} card={card} side={slot.side} row={slot.row}
              readonly={inspectedTurn !== null}
              offset={offsetsByKey[key] ?? { x: 0, y: 0 }} hasDetail={cardDetailOk}
              selected={props.focusedCardId === card.id || stage.drawerSel.cardId === card.id}
              onCommitOffset={(next) => updateOffset(key, next)} onResetOffset={() => updateOffset(key, null)}
              onSelect={() => {
                stage.notifyFocusedCard(card);
                if (!cardDetailOk) return;
                setWingEditSignal({ forceEdit: false, tick: 0 });
                stage.setDrawerSel({ cardId: card.id, knowledgeId: '' });
              }}
              onDoubleClickEdit={() => {
                stage.notifyFocusedCard(card);
                stage.setDrawerSel({ cardId: card.id, knowledgeId: '' });
                setWingEditSignal((p) => ({ forceEdit: inspectedTurn === null, tick: p.tick + 1 }));
              }}
              onToggleSubtask={(subtaskId) => void stage.handleToggleSubtask({ cardId: card.id, subtaskId })} />
          );
        })}</div>
      <FocusDetailDrawer {...stage.drawerProps} card={drawerCard} referencedNodes={drawerRefs}
        linkedChecklistItem={drawerChkId ? stage.checklistById.get(drawerChkId) : undefined}
        forceEdit={wingEditSignal.forceEdit} forceEditTick={wingEditSignal.tick} readonly={inspectedTurn !== null}
        onJumpDispatcher={handleWingJumpDispatcher} /></>
  );
}
