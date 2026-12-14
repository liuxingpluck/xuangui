/**
 * 积木 AI 机器人对话区「聚焦舞台（FocusStagePane）」与「对话态 6 卡位翼展画布层（ChatWingCanvasLayer）」：
 * 1. FocusStagePane：基于 @xyflow/react 呈现 1~5 张自由拖拽工作卡 + 低噪卫星知识小圆点、左侧分栏与右侧详情抽屉；
 * 2. ChatWingCanvasLayer：对话态贴合左右两侧的 6 卡位独立滚动翼展画布层，支持自由拖拽、双击归位与详情抽屉联动；
 * 3. 包含 FocusComposerPill、FocusFloatingPool、FocusCreateCardModal 与 FocusDetailDrawer。
 */
import * as I from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import { Alert, App, Button, Checkbox, Input, Modal, Segmented, Spin, Tooltip } from 'antd';
import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
  type ChangeEvent, type JSX, type ReactNode,
} from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import { useChatStore, useVoiceInput } from '../../flow.ts';
import { useI18n } from '../../i18n/I18nStore.ts';
import { MarkdownBody } from '../../shared/MarkdownBody.tsx';
import { buildPaneResizerProps, usePaneResize } from '../../shared/PaneResizeHook.ts';
import * as posHelper from '../../stores/MapStore.ts';
import { useUiStore } from '../../stores/UiStore.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import { extractErrorMessage, formatRelativeTimeLabel } from '../../utils/CommonUtils.ts';
import * as focusHelpers from './FocusStageHelpers.ts';

export type { FocusedCardRef } from './FocusStageHelpers.ts';
export { buildFocusedCardPromptPrefix } from './FocusStageHelpers.ts';


// ======================================= 1. 模块常量、节点数据结构与基础排版原子 =======================================

const FOCUS_POS_KEY = 'jb.focus.cardPositions.v1';
const WING_OFFSET_KEY = 'jb:focus:wingOffsets:v1';
const VISIBLE_SUBTASKS_LIMIT = 4;
const PRO_OPTIONS: xyflow.ProOptions = { hideAttribution: true };
const FIT_VIEW_OPTS: xyflow.FitViewOptions = { padding: 0.2, maxZoom: 1.05 };
const WING_SLOTS: readonly { readonly side: 'left' | 'right'; readonly row: 0 | 1 | 2 }[] = [
  { side: 'left', row: 0 }, { side: 'right', row: 0 }, { side: 'left', row: 1 },
  { side: 'right', row: 1 }, { side: 'left', row: 2 }, { side: 'right', row: 2 },
];

type SatelliteTone = 'verified' | 'blocker' | 'gap';
type WingDragOffset = { readonly x: number; readonly y: number };
type FocusFlowNodeData = {
  readonly card: focusHelpers.FocusCardItem;
  readonly referencedNodes: readonly domainTypes.ThinkingNodeItem[];
  readonly linkedChecklist: domainTypes.ChecklistItem | undefined;
  readonly selected: boolean; readonly busyKeys: ReadonlySet<string>;
  readonly onOpenKnowledge: (card: focusHelpers.FocusCardItem, nodeId: string) => void;
  readonly onHide: (cardId: string) => void;
  readonly onToggleSubtask: (cardId: string, subtaskId: string) => void;
  readonly onToggleChecklistDone: (item: domainTypes.ChecklistItem) => void;
};
type FocusSatelliteNodeData = {
  readonly card: focusHelpers.FocusCardItem; readonly knowledgeNode: domainTypes.ThinkingNodeItem;
  readonly tier: 1 | 2; readonly tone: SatelliteTone; readonly selected: boolean;
  readonly onOpenKnowledge: (card: focusHelpers.FocusCardItem, nodeId: string) => void;
};
type FocusCardFlowNode = xyflow.Node<FocusFlowNodeData, 'focusCard'>;
type FocusSatelliteFlowNode = xyflow.Node<FocusSatelliteNodeData, 'satelliteDot'>;
type FocusCanvasNode = FocusCardFlowNode | FocusSatelliteFlowNode;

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
      id: `edge:${src}:${id}`, source: src, target: id, type: 'smoothstep', animated: false,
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
    const baseY = pos.y + 278;
    primaryKn.forEach((kNode, idx) => {
      const satId = `sat:${card.id}:${kNode.id}`;
      const x = Math.round(centerX + (idx - (primaryKn.length - 1) / 2) * 112 - 54);
      const y = idx === 1 && primaryKn.length === 3 ? baseY + 12 : baseY;
      addSat(satId, card.id, { x, y }, 1, card, kNode, '0.24');
      if (idx !== 0 || kNode.links.length === 0) return;
      const subKn = pickKn(kNode.links, 2, new Set(primarySeen));
      subKn.forEach((subNode, sIdx) => {
        const subX = Math.round(x + 36 + (sIdx - (subKn.length - 1) / 2) * 44);
        addSat(`sat2:${card.id}:${subNode.id}`, satId, { x: subX, y: y + 58 }, 2, card, subNode, '0.14');
      });
    });
  }
  return { nodes, edges };
}

function FocusCardNodeRenderer(nodeProps: xyflow.NodeProps<FocusCardFlowNode>): JSX.Element {
  const { data } = nodeProps;
  const { card, referencedNodes, linkedChecklist } = data;
  const points = focusHelpers.extractCleanSummaryPoints(card.summary, 2);
  const updatedText = formatRelativeTimeLabel({ timestamp: card.updatedAt });
  const badge = focusHelpers.getFocusCardBadge(card);
  const subDone = card.subtasks.filter((s) => s.done).length;
  const subPct = card.subtasks.length > 0 ? Math.round((subDone / card.subtasks.length) * 100) : 0;

  return (
    <>
      <article className="jb-focus-card" data-selected={data.selected} data-overflow={card.isOverflowBucket}>
        <div className="jb-focus-card__head">
          <div className="jb-focus-card__badges">
            <span className="jb-focus-type-pill" data-tone={badge.tone}>{badge.label}</span>
            {updatedText.length > 0 && <span className="jb-focus-time">{updatedText}</span>}</div>
          {!card.isOverflowBucket && (
            <Tooltip title="取消聚焦，隐藏至左侧悬浮池（绝不删除）">
              <button type="button" className="jb-focus-icon-mini nodrag nopan"
                aria-label={`隐藏聚焦卡：${card.title}`} disabled={data.busyKeys.has(`hide:${card.id}`)}
                onClick={(ev) => { ev.stopPropagation(); data.onHide(card.id); }}>
                <I.EyeInvisibleOutlined /></button></Tooltip>)}</div>
        <h3 className="jb-focus-card__title">{card.title}</h3>
        {points.length > 0 && (
          <div className="jb-focus-card__summary">
            {points.map((l, i) => <p key={`${card.id}-pt-${String(i)}`} className="jb-focus-card__point">{l}</p>)}
          </div>)}
        <TagPills tags={card.tags} limit={3} />
        {card.subtasks.length > 0 && (
          <div className="jb-focus-card__tasks">
            <div className="jb-focus-card__tasks-head">
              <span className="jb-focus-card__tasks-label"><I.CheckSquareOutlined /><span>子任务进度</span></span>
              <span className="jb-focus-count-chip">{String(subDone)}/{String(card.subtasks.length)}</span></div>
            <div className="jb-focus-progress" aria-hidden="true">
              <div className="jb-focus-progress__bar" style={{ width: `${String(subPct)}%` }} /></div>
            <div className="jb-focus-card__task-list">
              {card.subtasks.slice(0, VISIBLE_SUBTASKS_LIMIT).map((sub) => (
                <SubtaskCheckRow key={sub.id} nodrag done={sub.done}
                  disabled={data.busyKeys.has(`sub:${card.id}:${sub.id}`)} ariaLabel={`勾选子任务：${sub.title}`}
                  text={sub.title} rowClass="jb-focus-card__task-row" labelClass="jb-focus-card__task-name"
                  onClick={() => data.onToggleSubtask(card.id, sub.id)} />
              ))}
              {card.subtasks.length > VISIBLE_SUBTASKS_LIMIT && (
                <div className="jb-focus-card__more-hint">
                  还有 {String(card.subtasks.length - VISIBLE_SUBTASKS_LIMIT)} 项子任务，点击查看全部 →</div>)}</div></div>)}
        {card.subtasks.length === 0 && linkedChecklist !== undefined && (
          <div className="jb-focus-card__tasks">
            <SubtaskCheckRow nodrag done={linkedChecklist.done}
              disabled={data.busyKeys.has(`chk:${linkedChecklist.id}`)}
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
      <xyflow.Handle type="source" position={xyflow.Position.Bottom} className="jb-sat-dot__handle" /></>
  );
}

const FOCUS_FLOW_NODE_TYPES: xyflow.NodeTypes = {
  focusCard: memo(FocusCardNodeRenderer), satelliteDot: memo(SatelliteDotNodeRenderer),
};


// ======================================= 3. 未聚焦卡片池、新建弹窗与右侧滑出详情抽屉 =======================================

function FocusFloatingPool(props: {
  readonly botId: string; readonly hiddenCards: readonly focusHelpers.FocusCardItem[];
  readonly unlitChecklists: readonly domainTypes.ChecklistItem[]; readonly busyKeys: ReadonlySet<string>;
  readonly onShowHiddenCard: (cardId: string) => void;
  readonly onAddChecklistCard: (item: domainTypes.ChecklistItem) => void;
}): JSX.Element {
  const [searchText, setSearchText] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  useEffect(() => { setSearchText(''); setTagFilter(''); }, [props.botId]);

  const kw = searchText.trim().toLowerCase();
  const tagOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tags of [...props.hiddenCards.map((c) => c.tags), ...props.unlitChecklists.map((i) => i.tags)]) {
      for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map((e) => e[0]);
  }, [props.hiddenCards, props.unlitChecklists]);

  const matches = (title: string, tags: readonly string[]): boolean => {
    if (tagFilter.length > 0 && !tags.includes(tagFilter)) return false;
    if (kw.length === 0) return true;
    return title.toLowerCase().includes(kw) || tags.some((t) => t.toLowerCase().includes(kw));
  };
  const hiddenList = props.hiddenCards.filter((c) => matches(c.title, c.tags));
  const unlitList = props.unlitChecklists.filter((i) => matches(i.title, i.tags));

  type PoolEntry = {
    readonly id: string; readonly title: string; readonly tags: readonly string[];
    readonly busy: boolean; readonly onClick: () => void;
  };
  const renderGroup = (title: string, emptyText: string, entries: readonly PoolEntry[], overflowCount?: number) => (
    <div className="jb-focus-pool__group">
      <div className="jb-focus-pool__group-title">{title}</div>
      {entries.length === 0 && <div className="jb-focus-muted-hint">{emptyText}</div>}
      {entries.map((e) => (
        <button key={e.id} type="button" className="jb-focus-pool__item" disabled={e.busy} onClick={e.onClick}>
          <div className="jb-focus-pool__item-top">
            <span className="jb-focus-pool__item-title">{e.title}</span>
            <I.PlusCircleOutlined className="jb-focus-pool__item-add" /></div>
          {e.tags.length > 0 && (
            <div className="jb-focus-pool__item-tags">{e.tags.slice(0, 3).map((t) => <span key={t}>#{t}</span>)}</div>
          )}</button>
      ))}
      {overflowCount !== undefined && overflowCount > 0 && (
        <div className="jb-focus-muted-hint">仅展示前 30 项，还有 {String(overflowCount)} 项可通过上方检索定位</div>)}</div>
  );

  return (
    <div className="jb-focus-pool-inline" aria-label="待聚焦任务列表">
      <div className="jb-focus-pool__search">
        <Input size="small" allowClear prefix={<I.SearchOutlined />} placeholder="搜隐藏卡、工作清单或标签…"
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
        {renderGroup(`已隐藏聚焦卡 (${String(hiddenList.length)})`, '暂无已隐藏的聚焦卡片', hiddenList.map((c) => ({
          id: c.id, title: c.title, tags: c.tags, busy: props.busyKeys.has(`show:${c.id}`),
          onClick: () => props.onShowHiddenCard(c.id),
        })))}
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
  const handleOk = async (): Promise<void> => {
    if (props.submitting) return;
    if (await props.onSubmit(form)) setForm({ title: '', tagsText: '', subtasksText: '', summary: '' });
  };
  return (
    <Modal open={props.open} title="新建聚焦工作卡" okText="点亮到画布" cancelText="取消"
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

function FocusDetailDrawer(
  props: ReturnType<typeof focusHelpers.useFocusBoardState>['drawerProps'],
): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { card, knowledgeNode, linkedChecklistItem } = props;
  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [knDraft, setKnDraft] = useState({ title: '', category: '', tagsText: '', summary: '' });
  const syncedKnRef = useRef({ id: '', updatedAt: 0 });
  const setK = (patch: Partial<typeof knDraft>): void => setKnDraft((p) => ({ ...p, ...patch }));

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

  const handleSaveKnowledge = async (): Promise<void> => {
    if (knowledgeNode === undefined || saving) return;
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

  const isOpen = card !== undefined || knowledgeNode !== undefined;
  const cardBadge = card ? focusHelpers.getFocusCardBadge(card) : { label: 'AI 聚焦', tone: 'accent' };
  const subDoneCount = card ? card.subtasks.filter((s) => s.done).length : 0;
  let knBadge = { label: '', tone: 'accent' };
  if (knowledgeNode !== undefined) knBadge = focusHelpers.getFocusNodeBadgeMeta(knowledgeNode);
  const closeBtn = (
    <Button type="text" size="small" icon={<I.CloseOutlined />} aria-label="关闭详情抽屉" onClick={props.onClose} />
  );

  return (
    <aside className="jb-focus-drawer" data-open={isOpen} aria-label="聚焦详情抽屉" aria-hidden={!isOpen}>
      {knowledgeNode !== undefined && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head">
            <div className="jb-focus-drawer__head-left">
              {card !== undefined && (
                <Button size="small" type="text" icon={<I.ArrowLeftOutlined />}
                  onClick={props.onBackToCard}>返回卡片</Button>)}
              <Segmented size="small" value={editMode ? 'edit' : 'read'} options={[
                { label: '阅读知识', value: 'read', icon: <I.ReadOutlined /> },
                { label: '编辑知识', value: 'edit', icon: <I.EditOutlined /> },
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

      {knowledgeNode === undefined && card !== undefined && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head">
            <div className="jb-focus-drawer__head-left">
              <span className="jb-focus-type-pill" data-tone={cardBadge.tone}>{cardBadge.label}</span>
              {card.updatedAt > 0 && (
                <span className="jb-focus-time">{formatRelativeTimeLabel({ timestamp: card.updatedAt })}</span>)}</div>
            <div className="jb-focus-drawer__head-actions">
              {!card.isOverflowBucket && (
                <Tooltip title="取消聚焦并隐藏至左侧悬浮池（绝不删除）">
                  <Button size="small" type="text" loading={props.busyKeys.has(`hide:${card.id}`)}
                    icon={<I.EyeInvisibleOutlined />} onClick={() => void props.onHideCard(card.id)}>隐藏</Button>
                </Tooltip>)}
              {closeBtn}</div></div>
          <div className="jb-focus-drawer__body">
            <h2 className="jb-focus-drawer__title">{card.title}</h2>
            <TagPills tags={card.tags} />
            {card.summary.trim().length > 0 && (
              <div className="jb-focus-drawer__md-shell"><MarkdownBody markdownText={card.summary} /></div>)}
            {card.subtasks.length > 0 && (
              <DrawerSec ariaLabel="聚焦子任务清单" icon={<I.CheckSquareOutlined />} title={(
                <><span>推进子任务</span><span className="jb-focus-count-chip">
                  {String(subDoneCount)}/{String(card.subtasks.length)}</span></>)}>
                <div className="jb-focus-drawer__task-list">
                  {card.subtasks.map((sub) => (
                    <div key={sub.id} className="jb-focus-drawer__task-card" data-done={sub.done}>
                      <SubtaskCheckRow done={sub.done} disabled={props.busyKeys.has(`sub:${card.id}:${sub.id}`)}
                        ariaLabel={`勾选子任务：${sub.title}`} text={sub.title} rowClass="jb-focus-drawer__task-row"
                        labelClass="jb-focus-drawer__sub-label"
                        onClick={() => void props.onToggleSubtask({ cardId: card.id, subtaskId: sub.id })} /></div>
                  ))}</div></DrawerSec>)}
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
                    disabled={props.busyKeys.has(`chk:${linkedChecklistItem.id}`)}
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
                    ))}</div>)}</DrawerSec>)}</div></div>)}</aside>
  );
}


// ======================================= 4. 聚焦舞台主画布（@xyflow/react + 左侧分栏） =======================================

function computeCenteredFocusPositions(
  cards: readonly focusHelpers.FocusCardItem[],
): { readonly width: number; readonly positions: ReadonlyMap<string, domainTypes.MapPosition> } {
  const count = cards.length;
  const width = count === 1 ? 460 : 340;
  const rows: number[] = [];
  if (count > 0 && count <= 3) rows.push(count);
  else if (count === 4) rows.push(2, 2);
  else if (count >= 5) { rows.push(3, 2); for (let r = count - 5; r > 0; r -= 3) rows.push(Math.min(3, r)); }
  const positions = new Map<string, domainTypes.MapPosition>();
  let cursor = 0;
  rows.forEach((cols, rowIdx) => {
    const y = Math.round((rowIdx - (rows.length - 1) / 2) * 340) - 140;
    for (let c = 0; c < cols; c += 1) {
      const card = cards[cursor++];
      if (card) positions.set(card.id, { x: Math.round((c - (cols - 1) / 2) * (width + 36) - width / 2), y });
    }
  });
  return { width, positions };
}

function CanvasVoiceCapsule(props: {
  readonly botId: string; readonly hotwords: readonly string[];
  readonly getSpatialPrefix: () => string; readonly onVoiceCommand?: (text: string) => void;
}): JSX.Element {
  const [caption, setCaption] = useState('');
  const { listening, connecting, speaking, missingRuntime, start, stop } = useVoiceInput({
    botId: props.botId, hotwords: props.hotwords,
    onText: ({ text, final }) => {
      setCaption(text);
      if (final) props.onVoiceCommand?.(props.getSpatialPrefix() + text);
    },
  });
  const jumpToPlugins = (): void => {
    try { window.sessionStorage.setItem('jb:settings:jumpCategory', 'plugins'); } catch { /* ignore */ }
    useUiStore.getState().setActiveNav({ nav: 'settings' });
  };
  return (
    <div className="jb-voice-capsule" data-active={listening} data-speaking={speaking}
      role="region" aria-label="画布离线口喷指挥">
      {!listening && (
        <button type="button" className="jb-voice-capsule__btn" disabled={props.botId.length === 0 || connecting}
          onClick={() => { setCaption(''); void start(); }}>
          <I.AudioOutlined /><span>{connecting ? '连接中…' : '口喷指挥'}</span></button>)}
      {listening && (
        <>
          <span className="jb-voice-capsule__dot" data-speaking={speaking} aria-hidden="true" />
          <span className="jb-voice-capsule__text" title={caption}>{caption || '离线倾听中…'}</span>
          <button type="button" className="jb-voice-capsule__stop" onClick={stop}>
            <I.BorderOutlined /><span>结束</span></button></>)}
      {missingRuntime && !listening && (
        <button type="button" className="jb-voice-capsule__install" onClick={jumpToPlugins}>
          去插件服务下载离线语音</button>)}</div>
  );
}

/** 渲染机器人对话区「聚焦舞台」：左侧分栏 + @xyflow/react 可自由拖拽聚焦画布 + 右侧详情抽屉。 */
export function FocusStagePane(props: {
  readonly botId: string; readonly botName: string; readonly focusedCardId?: string;
  readonly chatPanelSlot?: ReactNode;
  readonly onSelectFocusedCard?: (card: focusHelpers.FocusedCardRef | null) => void;
  readonly onVoiceCommand?: (text: string) => void;
}): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { t } = useI18n();
  const runningCount = Object.keys(useChatStore((s) => s.runningTurns)).length;
  const timelineLength = useChatStore((s) => s.timelineEntries.length);

  const [dockTab, setDockTab] = useState<'chat' | 'pool'>('chat');
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const dockResize = usePaneResize({
    storageKey: 'jb:focus:dock-width:v1', defaultWidth: 400, minWidth: 280,
    getMaxWidth: () => Math.max(480, Math.min(720, Math.floor(window.innerWidth * 0.54))), edge: 'right',
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [creatingCard, setCreatingCard] = useState(false);
  const [savedPositionsByBot, setSavedPositionsByBot] = useState<domainTypes.ScopedManualPositionsMap>(
    () => posHelper.loadScopedPositionsFromStorage({ storageKey: FOCUS_POS_KEY }),
  );
  const [flowNodes, setFlowNodes] = useState<FocusCanvasNode[]>([]);
  const [flowEdges, setFlowEdges] = useState<xyflow.Edge[]>([]);
  const prevSyncRef = useRef({ botId: props.botId, running: runningCount, len: timelineLength });
  const flowInstRef = useRef<xyflow.ReactFlowInstance<FocusCanvasNode> | null>(null);
  const flowNodesRef = useRef<FocusCanvasNode[]>(flowNodes);
  flowNodesRef.current = flowNodes;
  const hoveredCardRef = useRef<focusHelpers.FocusedCardRef | null>(null);
  const fitTimerRef = useRef<number | undefined>(undefined);

  const handleViewportCommand = useCallback((cmd: focusHelpers.FocusViewportEvent): void => {
    const inst = flowInstRef.current;
    if (inst === null) return;
    if (cmd.centerCardId || cmd.centerTitle) {
      const wantTitle = (cmd.centerTitle ?? '').trim().toLowerCase();
      const targetNode = flowNodesRef.current.find((n) => {
        if (n.type !== 'focusCard') return false;
        if (cmd.centerCardId && n.id === cmd.centerCardId) return true;
        return wantTitle.length > 0 && n.data.card.title.toLowerCase().includes(wantTitle);
      });
      if (targetNode !== undefined) {
        const w = typeof targetNode.style?.width === 'number' ? targetNode.style.width : 340;
        const h = targetNode.measured?.height ?? 240;
        void inst.setCenter(targetNode.position.x + w / 2, targetNode.position.y + h / 2, {
          zoom: cmd.zoom ?? 1.05, duration: 360,
        });
        return;
      }
    }
    if (cmd.zoomAction === 'fit') { void inst.fitView({ padding: 0.2, maxZoom: 1.05, duration: 340 }); return; }
    if (cmd.zoomAction === 'in') { void inst.zoomIn({ duration: 260 }); return; }
    if (cmd.zoomAction === 'out') { void inst.zoomOut({ duration: 260 }); return; }
    if (cmd.zoomAction === 'reset') { void inst.zoomTo(1, { duration: 260 }); return; }
    if (typeof cmd.zoom === 'number') void inst.zoomTo(cmd.zoom, { duration: 280 });
  }, []);

  const stage = focusHelpers.useFocusBoardState({
    botId: props.botId, focusedCardId: props.focusedCardId, notifyToast: true,
    onSelectFocusedCard: props.onSelectFocusedCard, onViewportCommand: handleViewportCommand,
  });

  const scheduleFitView = useCallback((durationMs: number): void => {
    if (fitTimerRef.current !== undefined) window.clearTimeout(fitTimerRef.current);
    fitTimerRef.current = window.setTimeout(() => {
      fitTimerRef.current = undefined;
      if (flowInstRef.current) void flowInstRef.current.fitView({ padding: 0.2, maxZoom: 1.05, duration: durationMs });
    }, 70);
  }, []);

  useEffect(() => { setCreateOpen(false); }, [props.botId]);
  useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      if (cmd === undefined) return;
      if (typeof cmd.dockCollapsed === 'boolean') { setDockCollapsed(cmd.dockCollapsed); scheduleFitView(220); }
      if (typeof cmd.openCardId === 'string' && cmd.openCardId.length > 0) {
        stage.setDrawerSel({ cardId: cmd.openCardId, knowledgeId: cmd.openKnowledgeId ?? '' });
      } else if (typeof cmd.openKnowledgeId === 'string' && cmd.openKnowledgeId.length > 0) {
        const knId = cmd.openKnowledgeId;
        stage.setDrawerSel((prev) => ({
          cardId: prev.cardId || (stage.board.activeCards[0]?.id ?? ''), knowledgeId: knId,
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
  }, [props.botId, scheduleFitView, handleViewportCommand, stage.setDrawerSel, stage.board.activeCards]);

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
        .map((title, idx) => ({ id: `sub_${String(idx + 1)}`, title, done: false }));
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

  useEffect(() => {
    const auto = computeCenteredFocusPositions(stage.board.activeCards);
    const saved = savedPositionsByBot[props.botId];
    const basePos = new Map<string, domainTypes.MapPosition>();
    for (const c of stage.board.activeCards) {
      basePos.set(c.id, saved?.[c.id] ?? auto.positions.get(c.id) ?? { x: 0, y: 0 });
    }
    const openKn = (c: focusHelpers.FocusCardItem, nodeId: string): void => {
      stage.setDrawerSel({ cardId: c.id, knowledgeId: nodeId }); stage.notifyFocusedCard(c);
    };
    const satCommon = {
      cards: stage.board.activeCards, cardWidth: auto.width, knowledgeById: stage.knowledgeById,
      selectedKnowledgeId: stage.drawerSel.knowledgeId, onOpenKnowledge: openKn,
    };
    setFlowEdges(buildSatelliteNodesAndEdges({ ...satCommon, cardPositions: basePos }).edges);
    setFlowNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      const resolved = new Map<string, domainTypes.MapPosition>();
      const cardNodes: FocusCanvasNode[] = stage.board.activeCards.map((card) => {
        const ex = prevById.get(card.id);
        let pos = basePos.get(card.id) ?? { x: 0, y: 0 };
        if (ex?.dragging === true) pos = ex.position;
        resolved.set(card.id, pos);
        const linked = card.checklistItemId ? stage.checklistById.get(card.checklistItemId) : undefined;
        const node: FocusCardFlowNode = {
          id: card.id, type: 'focusCard', position: pos, draggable: true, selectable: false,
          style: { width: auto.width },
          data: {
            card, linkedChecklist: linked, busyKeys: stage.busyKeys,
            referencedNodes: focusHelpers.resolveReferencedKnowledgeNodes(card.knowledgeIds, stage.knowledgeById),
            selected: stage.drawerSel.cardId === card.id || props.focusedCardId === card.id,
            onOpenKnowledge: openKn, onHide: (id) => void stage.handleHideCard(id),
            onToggleSubtask: (cid, sid) => void stage.handleToggleSubtask({ cardId: cid, subtaskId: sid }),
            onToggleChecklistDone: (item) => void stage.handleToggleChecklistDone(item),
          },
        };
        if (ex?.measured !== undefined) node.measured = ex.measured;
        if (ex?.dragging !== undefined) node.dragging = ex.dragging;
        return node;
      });
      return [...cardNodes, ...buildSatelliteNodesAndEdges({ ...satCommon, cardPositions: resolved }).nodes];
    });
  }, [
    stage.board.activeCards, savedPositionsByBot, props.botId, props.focusedCardId, stage.drawerSel.cardId,
    stage.drawerSel.knowledgeId, stage.busyKeys, stage.knowledgeById, stage.checklistById,
    stage.notifyFocusedCard, stage.handleHideCard, stage.handleToggleSubtask, stage.handleToggleChecklistDone,
  ]);

  const activeIdsKey = stage.board.activeCards.map((c) => c.id).join(',');
  useEffect(() => {
    if (stage.board.activeCards.length > 0) scheduleFitView(220);
    return () => { if (fitTimerRef.current !== undefined) window.clearTimeout(fitTimerRef.current); };
  }, [props.botId, activeIdsKey, stage.board.activeCards.length, scheduleFitView]);

  const handleNodesChange: xyflow.OnNodesChange<FocusCanvasNode> = useCallback(
    (changes) => setFlowNodes((prev) => changes.applyTo(prev)), [],
  );
  const handleNodeDragStop: xyflow.OnNodeDrag<FocusCanvasNode> = useCallback((_ev, node) => {
    if (props.botId.trim().length === 0 || node.type !== 'focusCard') return;
    setSavedPositionsByBot((prev) => posHelper.updateScopedPositionMap({
      storageKey: FOCUS_POS_KEY, prevAll: prev, scopeId: props.botId, sessionId: node.id,
      position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
    }));
  }, [props.botId]);
  const handleNodeClick: xyflow.NodeMouseHandler<FocusCanvasNode> = useCallback((_ev, node) => {
    if (node.type !== 'focusCard') return;
    stage.setDrawerSel({ cardId: node.data.card.id, knowledgeId: '' });
    stage.notifyFocusedCard(node.data.card);
  }, [stage.setDrawerSel, stage.notifyFocusedCard]);
  const handleNodeMouseEnter: xyflow.NodeMouseHandler<FocusCanvasNode> = useCallback((_ev, node) => {
    if (node.type !== 'focusCard') return;
    const c = node.data.card;
    hoveredCardRef.current = { id: c.id, title: c.title, checklistItemId: c.checklistItemId };
  }, []);
  const handleNodeMouseLeave: xyflow.NodeMouseHandler<FocusCanvasNode> = useCallback((_ev, node) => {
    if (node.type === 'focusCard' && hoveredCardRef.current?.id === node.id) hoveredCardRef.current = null;
  }, []);
  const activeCardHotwords = useMemo(
    () => stage.board.activeCards.map((c) => c.title).filter((w) => w.trim().length >= 2),
    [stage.board.activeCards],
  );
  const buildSpatialPrefix = useCallback((): string => {
    const parts: string[] = [];
    const hov = hoveredCardRef.current;
    if (hov !== null) parts.push(`鼠标指向卡片=《${hov.title}》(id=${hov.id})`);
    const zoom = flowInstRef.current?.getZoom();
    if (typeof zoom === 'number' && Number.isFinite(zoom)) parts.push(`缩放=${String(Math.round(zoom * 100))}%`);
    return parts.length > 0 ? `【画布视角：${parts.join('；')}】\n` : '';
  }, []);
  const handleResetCenter = useCallback((): void => {
    if (props.botId.trim().length > 0) {
      setSavedPositionsByBot((prev) => posHelper.clearScopedPositionMap({
        storageKey: FOCUS_POS_KEY, prevAll: prev, scopeId: props.botId,
      }));
    }
    scheduleFitView(260); void antdMsg.success('已恢复自动居中布局');
  }, [props.botId, scheduleFitView, antdMsg]);

  const overloadText = stage.board.overloadMessage
    || '提醒：您当前关注的事情过多，已保留前 4 个核心主题，其余归入「混杂」卡。';
  const dockClass = dockResize.isResizing ? 'jb-focus-dock is-resizing' : 'jb-focus-dock';
  const poolCount = stage.board.hiddenCards.length + unlitChecklistItems.length;
  const poolLabel = `${t('common.focusTasks')} (${String(poolCount)})`;

  return (
    <section className="jb-focus-stage" aria-label="聚焦画布分屏工作台">
      {!dockCollapsed && (
        <div className={dockClass} style={{ width: dockResize.width, flexBasis: dockResize.width }}
          aria-label="左侧对话与未聚焦池分栏">
          <div className="jb-focus-dock__tabs">
            <Segmented size="small" block value={dockTab} options={[
              { label: t('common.chat'), value: 'chat', icon: <I.MessageOutlined /> },
              { label: poolLabel, value: 'pool', icon: <I.InboxOutlined /> },
            ]} onChange={(val) => { if (val === 'chat' || val === 'pool') setDockTab(val); }} /></div>
          <div className="jb-focus-dock__body">
            {dockTab === 'chat' && props.chatPanelSlot}
            {dockTab === 'pool' && (
              <FocusFloatingPool botId={props.botId} hiddenCards={stage.board.hiddenCards}
                unlitChecklists={unlitChecklistItems} busyKeys={stage.busyKeys}
                onShowHiddenCard={(cardId) => void stage.patchBoardAction({
                  busyKey: `show:${cardId}`, body: { action: 'show', cardId },
                  reason: `从未聚焦池拉回聚焦卡 ${cardId}`, errorFallback: '拉回聚焦卡失败',
                })}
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
                })} />)}</div>
          <div {...buildPaneResizerProps(dockResize, 'right', '拖动调整左侧对话与未聚焦池宽度（双击恢复默认）')} /></div>)}

      <div className="jb-focus-canvas">
        <div className="jb-focus-corner-tools">
          <Tooltip title={dockCollapsed ? '展开左侧对话栏' : '收起左侧对话栏（手动全屏画布）'}>
            <Button size="small" type="text" className="jb-focus-reset-btn"
              icon={dockCollapsed ? <I.MenuUnfoldOutlined /> : <I.MenuFoldOutlined />}
              onClick={() => { setDockCollapsed((prev) => !prev); scheduleFitView(220); }}>
              {dockCollapsed ? '展开对话' : '收起对话'}</Button></Tooltip>
          {runningCount > 0 && (
            <span className="jb-focus-toolbar__live"><Spin size="small" /><span>同步中</span></span>)}
          {stage.board.activeCards.length > 0 && (
            <Tooltip title="恢复聚焦工作卡居中摆位">
              <Button size="small" type="text" className="jb-focus-reset-btn" icon={<I.AimOutlined />}
                onClick={handleResetCenter}>居中</Button></Tooltip>)}
          <Button size="small" type="primary" icon={<I.PlusOutlined />}
            disabled={props.botId.length === 0} onClick={() => setCreateOpen(true)}>新建聚焦卡</Button>
          <Tooltip title="刷新聚焦画布">
            <Button size="small" type="text" loading={stage.loading} icon={<I.ReloadOutlined />}
              aria-label="刷新聚焦画布" onClick={() => void stage.loadStageData({ silent: false })} /></Tooltip></div>
        {stage.board.overloadWarning && (
          <div className="jb-focus-overload-banner jb-focus-overload-banner--corner" role="status">
            <I.AlertOutlined className="jb-focus-overload-banner__icon" /><span>{overloadText}</span></div>)}
        {stage.loadError.length > 0 && (
          <div className="jb-focus-error"><Alert type="error" showIcon message={stage.loadError} /></div>)}
        {stage.loading && stage.board.activeCards.length === 0 && (
          <div className="jb-focus-loading"><Spin /><span>正在加载 {props.botName} 的画布…</span></div>)}
        <xyflow.ReactFlow className="jb-focus-flow" nodes={flowNodes} edges={flowEdges}
          nodeTypes={FOCUS_FLOW_NODE_TYPES} nodesDraggable panOnDrag zoomOnScroll
          nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null}
          fitView fitViewOptions={FIT_VIEW_OPTS} minZoom={0.45} maxZoom={1.6}
          proOptions={PRO_OPTIONS} onInit={(inst) => { flowInstRef.current = inst; }}
          onNodesChange={handleNodesChange} onNodeDragStop={handleNodeDragStop} onNodeClick={handleNodeClick}
          onNodeMouseEnter={handleNodeMouseEnter} onNodeMouseLeave={handleNodeMouseLeave}>
          <xyflow.Background variant={xyflow.BackgroundVariant.Dots} gap={24} size={1.2} /></xyflow.ReactFlow>
        <CanvasVoiceCapsule botId={props.botId} hotwords={activeCardHotwords}
          getSpatialPrefix={buildSpatialPrefix} onVoiceCommand={props.onVoiceCommand} /></div>

      <FocusDetailDrawer {...stage.drawerProps} />
      <FocusCreateCardModal open={createOpen} submitting={creatingCard}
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

function WingFocusCard(props: {
  readonly card: focusHelpers.FocusCardItem; readonly side: 'left' | 'right'; readonly row: 0 | 1 | 2;
  readonly offset: WingDragOffset; readonly selected: boolean;
  readonly onCommitOffset: (next: WingDragOffset) => void; readonly onResetOffset: () => void;
  readonly onSelect: () => void; readonly onToggleSubtask: (subtaskId: string) => void;
}): JSX.Element {
  const [liveOffset, setLiveOffset] = useState(props.offset);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const movedRef = useRef(false);
  useEffect(() => { setLiveOffset(props.offset); }, [props.offset]);
  const doneCount = props.card.subtasks.filter((s) => s.done).length;

  return (
    <article className="jb-wing-card" data-side={props.side} data-row={String(props.row)} data-selected={props.selected}
      style={{ transform: `translate3d(${String(liveOffset.x)}px, ${String(liveOffset.y)}px, 0)` }}>
      <div className="jb-wing-card__head" title="按住拖动到画布任意位置（双击归回默认卡位）"
        onDoubleClick={props.onResetOffset}
        onPointerDown={(ev) => {
          if ((ev.target as HTMLElement).closest('button, input') !== null) return;
          ev.currentTarget.setPointerCapture(ev.pointerId); movedRef.current = false;
          dragRef.current = { startX: ev.clientX, startY: ev.clientY, origX: liveOffset.x, origY: liveOffset.y };
        }}
        onPointerMove={(ev) => {
          if (dragRef.current === null) return;
          const dx = ev.clientX - dragRef.current.startX;
          const dy = ev.clientY - dragRef.current.startY;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedRef.current = true;
          setLiveOffset({ x: Math.round(dragRef.current.origX + dx), y: Math.round(dragRef.current.origY + dy) });
        }}
        onPointerUp={() => {
          if (dragRef.current === null) return;
          dragRef.current = null;
          if (movedRef.current) props.onCommitOffset(liveOffset);
        }}>
        <span className="jb-wing-card__drag" aria-hidden="true"><I.HolderOutlined /></span>
        <button type="button" className="jb-wing-card__title-btn" onClick={props.onSelect}>
          <span className="jb-wing-card__title">{props.card.title}</span></button>
        {props.card.subtasks.length > 0 && (
          <span className="jb-wing-card__progress">
            {String(doneCount)}/{String(props.card.subtasks.length)}</span>)}</div>
      <div className="jb-wing-card__scroll" onClick={props.onSelect}>
        {props.card.summary.length > 0 && <p className="jb-wing-card__summary">{props.card.summary}</p>}
        {props.card.subtasks.length > 0 && (
          <ul className="jb-wing-card__subtasks">
            {props.card.subtasks.map((sub) => (
              <li key={sub.id} className="jb-wing-card__subtask" data-done={sub.done}
                onClick={(ev) => { ev.stopPropagation(); props.onToggleSubtask(sub.id); }}>
                <Checkbox checked={sub.done} /><span>{sub.title}</span></li>
            ))}</ul>)}</div></article>
  );
}

/** 渲染对话态左右 6 卡位翼展画布层（独立滚动 + 自由拖拽 + 点击右侧详情抽屉）。 */
export function ChatWingCanvasLayer(props: {
  readonly botId: string; readonly focusedCardId: string;
  readonly onSelectFocusedCard: (card: focusHelpers.FocusedCardRef | null) => void;
}): JSX.Element | null {
  const stage = focusHelpers.useFocusBoardState({
    botId: props.botId, focusedCardId: props.focusedCardId, silentErrors: true,
    onSelectFocusedCard: props.onSelectFocusedCard,
  });
  const [offsetsByKey, setOffsetsByKey] = useState(readSavedWingOffsets);
  const visibleCards = stage.board.activeCards.slice(0, WING_SLOTS.length);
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

  return (
    <>
      <div className="jb-wing-layer" aria-label="对话态左右 6 卡位翼展画布">
        {visibleCards.map((card, idx) => {
          const slot = WING_SLOTS[idx];
          if (slot === undefined) return null;
          const key = `${props.botId}:${card.id}`;
          return (
            <WingFocusCard key={card.id} card={card} side={slot.side} row={slot.row}
              offset={offsetsByKey[key] ?? { x: 0, y: 0 }}
              selected={props.focusedCardId === card.id || stage.drawerSel.cardId === card.id}
              onCommitOffset={(next) => updateOffset(key, next)} onResetOffset={() => updateOffset(key, null)}
              onSelect={() => {
                stage.setDrawerSel({ cardId: card.id, knowledgeId: '' }); stage.notifyFocusedCard(card);
              }}
              onToggleSubtask={(subtaskId) => void stage.handleToggleSubtask({ cardId: card.id, subtaskId })} />
          );
        })}</div>
      <FocusDetailDrawer {...stage.drawerProps} /></>
  );
}
