/**
 * 积木 AI 机器人对话区「聚焦舞台（FocusStagePane）」与「对话态 6 卡位翼展画布层（ChatWingCanvasLayer）」：
 * 1. FocusStagePane：基于 @xyflow/react 呈现 1~5 张自由拖拽工作卡 + 低噪卫星知识小圆点、左侧分栏与右侧详情抽屉；
 * 2. ChatWingCanvasLayer：对话态贴合左右两侧的 6 卡位独立滚动翼展画布层，支持自由拖拽、双击归位与详情抽屉联动；
 * 3. 包含 FocusComposerPill、FocusFloatingPool、FocusCreateCardModal 与 FocusDetailDrawer；
 * 4. 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as i18nStore from '../../i18n/I18nStore.ts';
import * as markdownBody from '../../shared/MarkdownBody.tsx';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as posHelper from '../../stores/MapStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as domainTypes from '../../types/DomainTypes.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as focusHelpers from './FocusStageHelpers.ts';

export type { FocusedCardRef } from './FocusStageHelpers.ts';
export { buildFocusedCardPromptPrefix } from './FocusStageHelpers.ts';

//==========================================================
//  0. 模块常量、节点数据结构与基础排版原子
//==========================================================

/** 聚焦舞台卡片手动拖拽坐标本地持久化键名。 */
const FOCUS_POS_STORAGE_KEY = 'jb.focus.cardPositions.v1';
/** 对话态左右翼展卡片拖拽偏移量本地持久化键名。 */
const WING_OFFSET_STORAGE_KEY = 'jb:focus:wingOffsets:v1';
/** 聚焦卡片内直接展示的子任务条目上限（超出折叠提示）。 */
const CARD_VISIBLE_SUBTASKS_LIMIT = 4;
/** React Flow 隐藏右下角水印选项常量。 */
const FOCUS_PRO_OPTIONS: xyflow.ProOptions = { hideAttribution: true };
/** React Flow 画布自适应居中缩放选项常量。 */
const FOCUS_FIT_VIEW_OPTIONS: xyflow.FitViewOptions = { padding: 0.2, maxZoom: 1.05 };
/** 对话态左右 6 卡位翼展布局槽位定义（左右交替排列 3 行）。 */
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
}): react.JSX.Element | null {
  if (props.card === null) return null;
  return (
    <div className="jb-focus-composer-pill" role="status" aria-label="当前聚焦工作卡锁定提示">
      <span className="jb-focus-composer-pill__label">🎯 当前聚焦：{props.card.title}</span>
      <button type="button" className="jb-focus-composer-pill__clear" onClick={props.onClear}>× 取消锁定</button></div>);
}

/** 复用标签胶囊列表、输入字段、子任务勾选行与抽屉分节外壳。 */
function TagPills(props: { readonly tags: readonly string[]; readonly limit?: number }): react.JSX.Element | null {
  const list = props.limit !== undefined ? props.tags.slice(0, props.limit) : props.tags;
  if (list.length === 0) return null;
  return <div className="jb-focus-tags">{list.map((t) => <span key={t} className="jb-focus-tag">#{t}</span>)}</div>;
}

/** 渲染聚焦舞台弹窗与抽屉复用的单行或自适应多行标签输入字段。 */
function FocusTextField(props: {
  readonly id: string; readonly label: string; readonly value: string; readonly placeholder?: string;
  readonly autoSize?: { readonly minRows: number; readonly maxRows: number }; readonly onChange: (v: string) => void;
}): react.JSX.Element {
  const common = {
    id: props.id, value: props.value, placeholder: props.placeholder,
    onChange: (e: react.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => props.onChange(e.target.value),
  };
  let ctrl: react.JSX.Element;
  if (props.autoSize) ctrl = <antd.Input.TextArea {...common} autoSize={props.autoSize} />;
  else ctrl = <antd.Input {...common} />;
  return (
    <div className="jb-focus-field">
      <label className="jb-focus-field__label" htmlFor={props.id}>{props.label}</label>{ctrl}</div>);
}

/** 渲染聚焦卡片与详情抽屉复用的子任务勾选行组件。 */
function SubtaskCheckRow(props: {
  readonly done: boolean; readonly disabled: boolean; readonly ariaLabel: string; readonly text: string;
  readonly nodrag?: boolean; readonly rowClass: string; readonly labelClass: string; readonly onClick: () => void;
}): react.JSX.Element {
  const btnCls = props.nodrag ? 'jb-focus-check-btn nodrag nopan' : 'jb-focus-check-btn';
  return (
    <div className={props.rowClass} data-done={props.done}>
      <button
        type="button" className={btnCls} data-done={props.done} disabled={props.disabled}
        aria-label={props.ariaLabel} onClick={(ev) => { ev.stopPropagation(); props.onClick(); }}
      >{props.done && <antdIcons.CheckOutlined />}</button>
      <span className={props.labelClass} data-done={props.done}>{props.text}</span></div>);
}

/** 渲染聚焦详情抽屉内的带图标标题分节外壳组件。 */
function DrawerSec(props: {
  readonly ariaLabel: string; readonly icon: react.ReactNode; readonly title: react.ReactNode;
  readonly extra?: react.ReactNode; readonly children: react.ReactNode;
}): react.JSX.Element {
  return (
    <section className="jb-focus-drawer__sec" aria-label={props.ariaLabel}>
      <div className="jb-focus-drawer__sec-head">
        <span className="jb-focus-drawer__sec-title">{props.icon}{props.title}</span>{props.extra}</div>
      {props.children}</section>);
}

//==========================================================
//  1. React Flow 聚焦工作卡与卫星知识圆点节点渲染器
//==========================================================

/** 根据知识标题与标签关键词推断卫星圆点视觉语义色调（避坑/缺口/常规）。 */
function inferSatelliteTone(node: domainTypes.ThinkingNodeItem): SatelliteTone {
  const joined = `${node.title} ${node.tags.join(' ')}`.toLowerCase();
  if (/避坑|阻碍|反例|风险|警示|禁止/u.test(joined)) return 'blocker';
  if (/待解|问题|缺口|待办|探索/u.test(joined)) return 'gap';
  return 'verified';
}

/** React Flow 卫星知识小圆点自定义节点渲染器（支持点击在右侧抽屉阅读知识）。 */
function SatelliteDotNodeRenderer(props: xyflow.NodeProps<FocusSatelliteFlowNode>): react.JSX.Element {
  const { data } = props;
  const isPrimary = data.tier === 1;
  const rawTitle = data.knowledgeNode.title.trim();
  const shortLabel = rawTitle.length > 10 ? `${rawTitle.slice(0, 10)}…` : rawTitle;
  return (
    <antd.Tooltip title={data.knowledgeNode.title} placement="bottom">
      <button
        type="button" className="jb-sat-dot nodrag nopan" data-tier={String(data.tier)} data-tone={data.tone}
        data-selected={data.selected} aria-label={`查看关联知识：${data.knowledgeNode.title}`}
        onClick={(ev) => { ev.stopPropagation(); data.onOpenKnowledge(data.card, data.knowledgeNode.id); }}
      >
        <xyflow.Handle type="target" position={xyflow.Position.Top} className="jb-sat-dot__handle" />
        <span className="jb-sat-dot__orb" aria-hidden="true">{data.tone === 'gap' && isPrimary && '?'}</span>
        {isPrimary && <span className="jb-sat-dot__label">{shortLabel}</span>}
        <xyflow.Handle type="source" position={xyflow.Position.Bottom} className="jb-sat-dot__handle" /></button>
    </antd.Tooltip>);
}

/** 为聚焦工作卡生成低噪卫星知识节点与极细微连线（零蜘蛛网、不抢工作卡主体视觉）。 */
function buildSatelliteNodesAndEdges(input: {
  readonly cards: readonly focusHelpers.FocusCardItem[];
  readonly cardPositions: ReadonlyMap<string, domainTypes.MapPosition>;
  readonly cardWidth: number;
  readonly knowledgeById: ReadonlyMap<string, domainTypes.ThinkingNodeItem>;
  readonly selectedKnowledgeId: string;
  readonly onOpenKnowledge: (card: focusHelpers.FocusCardItem, nodeId: string) => void;
}): { readonly nodes: FocusSatelliteFlowNode[]; readonly edges: xyflow.Edge[] } {
  // 1. 初始化卫星节点/连线结果集与通用追加辅助函数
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
        selected: input.selectedKnowledgeId === kNode.id, onOpenKnowledge: input.onOpenKnowledge,},});
    edges.push({
      id: `edge:${src}:${id}`, source: src, target: id, type: 'smoothstep', animated: false,
      style: { stroke: `rgba(155, 175, 195, ${alpha})`, strokeWidth: 1 },});
  };


  // 2. 遍历工作卡提取一、二级关联知识并计算低噪卫星摆位与连线
  input.cards.forEach((card) => {
    const pos = input.cardPositions.get(card.id);
    if (pos === undefined) return;
    const primaryKn: domainTypes.ThinkingNodeItem[] = [];
    const primarySeen = new Set<string>();
    for (const kid of card.knowledgeIds) {
      if (primarySeen.has(kid) || primaryKn.length >= 3) continue;
      const kn = input.knowledgeById.get(kid);
      if (kn !== undefined) { primarySeen.add(kid); primaryKn.push(kn); }
    }
    if (primaryKn.length === 0) return;
    const centerX = pos.x + Math.round(input.cardWidth / 2);
    const baseY = pos.y + 278;
    primaryKn.forEach((kNode, idx) => {
      const satId = `sat:${card.id}:${kNode.id}`;
      const x = Math.round(centerX + (idx - (primaryKn.length - 1) / 2) * 112 - 54);
      const y = idx === 1 && primaryKn.length === 3 ? baseY + 12 : baseY;
      addSat(satId, card.id, { x, y }, 1, card, kNode, '0.24');
      if (idx !== 0 || kNode.links.length === 0) return;
      const subKn: domainTypes.ThinkingNodeItem[] = [];
      const subSeen = new Set<string>();
      for (const subId of kNode.links) {
        if (primarySeen.has(subId) || subSeen.has(subId) || subKn.length >= 2) continue;
        const sub = input.knowledgeById.get(subId);
        if (sub !== undefined) { subSeen.add(subId); subKn.push(sub); }
      }
      subKn.forEach((subNode, sIdx) => {
        const subX = Math.round(x + 36 + (sIdx - (subKn.length - 1) / 2) * 44);
        addSat(`sat2:${card.id}:${subNode.id}`, satId, { x: subX, y: y + 58 }, 2, card, subNode, '0.14');});});
  });
  return { nodes, edges };
}

/** 渲染单张居中聚焦工作卡片（交互元素均标注 nodrag，拖拽卡身不误触）。 */
function FocusCardNodeRenderer(nodeProps: xyflow.NodeProps<FocusCardFlowNode>): react.JSX.Element {
  // 1. 提取卡片摘要要点、更新时间、类型徽章与子任务完成进度
  const { data } = nodeProps;
  const { card, referencedNodes, linkedChecklist } = data;
  const points = focusHelpers.extractCleanSummaryPoints(card.summary, 2);
  const updatedText = commonUtils.formatRelativeTimeLabel({ timestamp: card.updatedAt });
  const badge = focusHelpers.getFocusCardBadge(card);
  const subDone = card.subtasks.filter((s) => s.done).length;
  const subPct = card.subtasks.length > 0 ? Math.round((subDone / card.subtasks.length) * 100) : 0;


  // 2. 渲染卡片头部徽章、正文摘要、子任务清单及显式关联知识胶囊
  return (
    <>
      <article className="jb-focus-card" data-selected={data.selected} data-overflow={card.isOverflowBucket}>
        <div className="jb-focus-card__head">
          <div className="jb-focus-card__badges">
            <span className="jb-focus-type-pill" data-tone={badge.tone}>{badge.label}</span>
            {updatedText.length > 0 && <span className="jb-focus-time">{updatedText}</span>}</div>
          {!card.isOverflowBucket && (
            <antd.Tooltip title="取消聚焦，隐藏至左侧悬浮池（绝不删除）">
              <button
                type="button" className="jb-focus-icon-mini nodrag nopan" aria-label={`隐藏聚焦卡：${card.title}`}
                disabled={data.busyKeys.has(`hide:${card.id}`)}
                onClick={(ev) => { ev.stopPropagation(); data.onHide(card.id); }}
              ><antdIcons.EyeInvisibleOutlined /></button></antd.Tooltip>)}</div>
        <h3 className="jb-focus-card__title">{card.title}</h3>
        {points.length > 0 && (
          <div className="jb-focus-card__summary">
            {points.map((l, i) => <p key={`${card.id}-pt-${String(i)}`} className="jb-focus-card__point">{l}</p>)}
          </div>)}
        <TagPills tags={card.tags} limit={3} />
        {card.subtasks.length > 0 && (
          <div className="jb-focus-card__tasks">
            <div className="jb-focus-card__tasks-head">
              <span className="jb-focus-card__tasks-label"><antdIcons.CheckSquareOutlined /><span>子任务进度</span></span>
              <span className="jb-focus-count-chip">{String(subDone)}/{String(card.subtasks.length)}</span></div>
            <div className="jb-focus-progress" aria-hidden="true">
              <div className="jb-focus-progress__bar" style={{ width: `${String(subPct)}%` }} /></div>
            <div className="jb-focus-card__task-list">
              {card.subtasks.slice(0, CARD_VISIBLE_SUBTASKS_LIMIT).map((sub) => (
                <SubtaskCheckRow
                  key={sub.id} nodrag done={sub.done} disabled={data.busyKeys.has(`sub:${card.id}:${sub.id}`)}
                  ariaLabel={`勾选子任务：${sub.title}`} text={sub.title} rowClass="jb-focus-card__task-row"
                  labelClass="jb-focus-card__task-name" onClick={() => data.onToggleSubtask(card.id, sub.id)} />
              ))}
              {card.subtasks.length > CARD_VISIBLE_SUBTASKS_LIMIT && (
                <div className="jb-focus-card__more-hint">
                  还有 {String(card.subtasks.length - CARD_VISIBLE_SUBTASKS_LIMIT)} 项子任务，点击查看全部 →</div>)}</div></div>)}
        {card.subtasks.length === 0 && linkedChecklist !== undefined && (
          <div className="jb-focus-card__tasks">
            <SubtaskCheckRow
              nodrag done={linkedChecklist.done} disabled={data.busyKeys.has(`chk:${linkedChecklist.id}`)}
              ariaLabel={`切换工作清单完成态：${linkedChecklist.title}`} text={`关联清单：${linkedChecklist.title}`}
              rowClass="jb-focus-card__task-row" labelClass="jb-focus-card__task-name"
              onClick={() => data.onToggleChecklistDone(linkedChecklist)} /></div>)}
        {referencedNodes.length > 0 && (
          <div className="jb-focus-card__refs">
            {referencedNodes.map((kn) => (
              <button
                key={kn.id} type="button" className="jb-focus-kn-pill nodrag nopan"
                title={`点击阅读引用知识：${kn.title}`}
                onClick={(ev) => { ev.stopPropagation(); data.onOpenKnowledge(card, kn.id); }}
              ><antdIcons.BookOutlined /><span className="jb-focus-kn-pill__text">{kn.title}</span></button>
            ))}</div>)}</article>
      <xyflow.Handle type="source" position={xyflow.Position.Bottom} className="jb-sat-dot__handle" /></>);
}

/** React Flow 自定义节点类型注册表（模块级常量避免画布节点重挂）。 */
const FOCUS_FLOW_NODE_TYPES: xyflow.NodeTypes = {
  focusCard: react.memo(FocusCardNodeRenderer),
  satelliteDot: react.memo(SatelliteDotNodeRenderer),
};

//==========================================================
//  2. 未聚焦卡片池、新建弹窗与右侧滑出详情抽屉
//==========================================================

/** 渲染左侧「未聚焦 / 隐藏卡片池」（内置关键词搜索与热门标签筛选）。 */
function FocusFloatingPool(props: {
  readonly botId: string; readonly hiddenCards: readonly focusHelpers.FocusCardItem[];
  readonly unlitChecklists: readonly domainTypes.ChecklistItem[]; readonly busyKeys: ReadonlySet<string>;
  readonly onShowHiddenCard: (cardId: string) => void;
  readonly onAddChecklistCard: (item: domainTypes.ChecklistItem) => void;
}): react.JSX.Element {
  // 1. 维护检索关键词与标签筛选状态，统计高频标签并过滤待聚焦列表
  const [searchText, setSearchText] = react.useState<string>('');
  const [tagFilter, setTagFilter] = react.useState<string>('');
  react.useEffect(() => { setSearchText(''); setTagFilter(''); }, [props.botId]);

  const kw = searchText.trim().toLowerCase();
  const tagOptions = react.useMemo(() => {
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


  // 2. 定义分组条目渲染器并组装隐藏卡与未亮起工作清单列表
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
            <antdIcons.PlusCircleOutlined className="jb-focus-pool__item-add" /></div>
          {e.tags.length > 0 && (
            <div className="jb-focus-pool__item-tags">{e.tags.slice(0, 3).map((t) => <span key={t}>#{t}</span>)}</div>
          )}</button>
      ))}
      {overflowCount !== undefined && overflowCount > 0 && (
        <div className="jb-focus-muted-hint">仅展示前 30 项，还有 {String(overflowCount)} 项可通过上方检索定位</div>)}</div>);


  // 3. 渲染顶部搜索标签栏与两类待聚焦卡片分组列表
  return (
    <div className="jb-focus-pool-inline" aria-label="待聚焦任务列表">
      <div className="jb-focus-pool__search">
        <antd.Input
          size="small" allowClear prefix={<antdIcons.SearchOutlined />} placeholder="搜隐藏卡、工作清单或标签…"
          value={searchText} onChange={(ev) => setSearchText(ev.target.value)} />
        {tagOptions.length > 0 && (
          <div className="jb-focus-pool__tags">
            <button
              type="button" className="jb-focus-pool__tag-btn" data-active={tagFilter.length === 0}
              onClick={() => setTagFilter('')}
            >全部</button>
            {tagOptions.map((tag) => (
              <button
                key={tag} type="button" className="jb-focus-pool__tag-btn" data-active={tagFilter === tag}
                onClick={() => setTagFilter((prev) => (prev === tag ? '' : tag))}
              >#{tag}</button>
            ))}</div>)}</div>
      <div className="jb-focus-pool__body">
        {renderGroup(
          `已隐藏聚焦卡 (${String(hiddenList.length)})`, '暂无已隐藏的聚焦卡片',
          hiddenList.map((c) => ({
            id: c.id, title: c.title, tags: c.tags, busy: props.busyKeys.has(`show:${c.id}`),
            onClick: () => props.onShowHiddenCard(c.id),
          })),)}
        {renderGroup(
          `工作清单未亮起 (${String(unlitList.length)})`, '暂无可拉入的待办工作清单卡',
          unlitList.slice(0, 30).map((i) => ({
            id: i.id, title: i.title, tags: i.tags, busy: props.busyKeys.has(`add:${i.id}`),
            onClick: () => props.onAddChecklistCard(i),
          })),
          unlitList.length - 30,)}</div></div>);
}

/** 渲染新建聚焦工作卡弹窗（支持填写标题、标签、子任务与 Markdown 要点）。 */
function FocusCreateCardModal(props: {
  readonly open: boolean; readonly submitting: boolean; readonly onCancel: () => void;
  readonly onSubmit: (input: {
    readonly title: string; readonly tagsText: string; readonly subtasksText: string; readonly summary: string;
  }) => Promise<boolean>;
}): react.JSX.Element {
  const [form, setForm] = react.useState({ title: '', tagsText: '', subtasksText: '', summary: '' });
  const setF = (patch: Partial<typeof form>): void => setForm((p) => ({ ...p, ...patch }));
  const handleOk = async (): Promise<void> => {
    if (props.submitting) return;
    if (await props.onSubmit(form)) setForm({ title: '', tagsText: '', subtasksText: '', summary: '' });
  };
  return (
    <antd.Modal
      open={props.open} title="新建聚焦工作卡" okText="点亮到画布" cancelText="取消" confirmLoading={props.submitting}
      width={540} onOk={() => void handleOk()} onCancel={props.onCancel}
    >
      <div className="jb-focus-create-form">
        <FocusTextField
          id="jb-focus-new-title" label="工作卡标题" placeholder="例如：本地 AI 生图 1K 极速优化"
          value={form.title} onChange={(title) => setF({ title })} />
        <FocusTextField
          id="jb-focus-new-tags" label="标签（逗号或空格分隔，可选）" placeholder="例如：性能优化, Blackwell, 生图"
          value={form.tagsText} onChange={(tagsText) => setF({ tagsText })} />
        <FocusTextField
          id="jb-focus-new-subs" label="子任务清单（每行一条，可选）" autoSize={{ minRows: 3, maxRows: 6 }}
          placeholder={'盘点模型基准耗时\n验证 FP4/SageAttention 提速倍数'}
          value={form.subtasksText} onChange={(subtasksText) => setF({ subtasksText })} />
        <FocusTextField
          id="jb-focus-new-summary" label="核心要点 / 背景说明（支持 Markdown，可选）" autoSize={{ minRows: 4, maxRows: 10 }}
          placeholder="写下当前目标、边界约束或推进要点…" value={form.summary} onChange={(summary) => setF({ summary })} /></div>
    </antd.Modal>);
}

/** 渲染聚焦卡片或显式引用知识的右侧滑出详情阅读/编辑抽屉。 */
function FocusDetailDrawer(
  props: ReturnType<typeof focusHelpers.useFocusBoardState>['drawerProps'],
): react.JSX.Element {
  // 1. 维护知识编辑态与草稿状态，并在选中知识切换或更新时回填表单
  const { message: antdMsg } = antd.App.useApp();
  const { card, knowledgeNode, linkedChecklistItem } = props;
  const [editMode, setEditMode] = react.useState<boolean>(false);
  const [saving, setSaving] = react.useState<boolean>(false);
  const [knDraft, setKnDraft] = react.useState({ title: '', category: '', tagsText: '', summary: '' });
  const syncedKnRef = react.useRef({ id: '', updatedAt: 0 });
  const setK = (patch: Partial<typeof knDraft>): void => setKnDraft((p) => ({ ...p, ...patch }));

  react.useEffect(() => {
    if (knowledgeNode === undefined) { setEditMode(false); syncedKnRef.current = { id: '', updatedAt: 0 }; return; }
    const same = knowledgeNode.id === syncedKnRef.current.id;
    if (same && (editMode || knowledgeNode.updatedAt === syncedKnRef.current.updatedAt)) return;
    if (!same) setEditMode(false);
    syncedKnRef.current = { id: knowledgeNode.id, updatedAt: knowledgeNode.updatedAt };
    setKnDraft({
      title: knowledgeNode.title, category: knowledgeNode.category ?? '',
      tagsText: knowledgeNode.tags.join(', '), summary: knowledgeNode.summary,});
  }, [knowledgeNode, editMode]);


  // 2. 定义引用知识文档保存提交逻辑与抽屉徽章/关闭按钮派生数据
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
        toolName: knowledgeNode.toolName, actor: 'human/focus-stage',});
      if (!res.ok) { void antdMsg.error('保存知识文档失败，请稍后重试'); return; }
      syncedKnRef.current = { id: res.node.id, updatedAt: res.node.updatedAt };
      props.onKnowledgeUpdated(res.node); setEditMode(false); void antdMsg.success('知识文档已保存');
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '保存知识文档失败' }));
    } finally { setSaving(false); }
  };

  const isOpen = card !== undefined || knowledgeNode !== undefined;
  const cardBadge = card ? focusHelpers.getFocusCardBadge(card) : { label: 'AI 聚焦', tone: 'accent' };
  const subDoneCount = card ? card.subtasks.filter((s) => s.done).length : 0;
  let knBadge = { label: '', tone: 'accent' };
  if (knowledgeNode !== undefined) knBadge = focusHelpers.getFocusNodeBadgeMeta(knowledgeNode);
  const closeBtn = (
    <antd.Button
      type="text" size="small" icon={<antdIcons.CloseOutlined />} aria-label="关闭详情抽屉" onClick={props.onClose} />);


  // 3. 渲染右侧详情抽屉（引用知识阅读/编辑态与聚焦工作卡详情态）
  return (
    <aside className="jb-focus-drawer" data-open={isOpen} aria-label="聚焦详情抽屉" aria-hidden={!isOpen}>
      {knowledgeNode !== undefined && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head">
            <div className="jb-focus-drawer__head-left">
              {card !== undefined && (
                <antd.Button size="small" type="text" icon={<antdIcons.ArrowLeftOutlined />}
                  onClick={props.onBackToCard}>返回卡片</antd.Button>)}
              <antd.Segmented
                size="small" value={editMode ? 'edit' : 'read'}
                options={[
                  { label: '阅读知识', value: 'read', icon: <antdIcons.ReadOutlined /> },
                  { label: '编辑知识', value: 'edit', icon: <antdIcons.EditOutlined /> },
                ]}
                onChange={(val) => setEditMode(val === 'edit')} /></div>
            {closeBtn}</div>
          <div className="jb-focus-drawer__body">
            {!editMode && (
              <>
                <div className="jb-focus-drawer__meta-row">
                  <span className="jb-focus-type-pill" data-tone={knBadge.tone}>{knBadge.label}</span>
                  {knowledgeNode.category && <span className="jb-focus-cat-chip">{knowledgeNode.category}</span>}
                  <span className="jb-focus-time">
                    {commonUtils.formatRelativeTimeLabel({ timestamp: knowledgeNode.updatedAt })}</span></div>
                <h2 className="jb-focus-drawer__title">{knowledgeNode.title}</h2>
                <TagPills tags={knowledgeNode.tags} />
                <div className="jb-focus-drawer__md-shell">
                  {knowledgeNode.summary.trim().length > 0 && (
                    <markdownBody.MarkdownBody markdownText={knowledgeNode.summary} />)}
                  {knowledgeNode.summary.trim().length === 0 && (
                    <div className="jb-focus-muted-hint">该引用知识暂无详细正文，可切至「编辑知识」补充。</div>)}</div></>)}
            {editMode && (
              <div className="jb-focus-drawer__editor">
                <FocusTextField id="jb-focus-kn-title" label="知识标题" value={knDraft.title}
                  onChange={(title) => setK({ title })} />
                <div className="jb-focus-field-row">
                  <FocusTextField id="jb-focus-kn-cat" label="分类" value={knDraft.category}
                    onChange={(category) => setK({ category })} />
                  <FocusTextField
                    id="jb-focus-kn-tags" label="标签（逗号或空格分隔）" value={knDraft.tagsText}
                    onChange={(tagsText) => setK({ tagsText })} /></div>
                <FocusTextField
                  id="jb-focus-kn-body" label="知识正文（Markdown）" value={knDraft.summary}
                  autoSize={{ minRows: 10, maxRows: 22 }} onChange={(summary) => setK({ summary })} />
                <div className="jb-focus-drawer__editor-actions">
                  <antd.Button disabled={saving} onClick={() => setEditMode(false)}>取消</antd.Button>
                  <antd.Button
                    type="primary" loading={saving} icon={<antdIcons.SaveOutlined />}
                    onClick={() => void handleSaveKnowledge()}
                  >保存到知识库</antd.Button></div></div>)}</div></div>)}

      {knowledgeNode === undefined && card !== undefined && (
        <div className="jb-focus-drawer__inner">
          <div className="jb-focus-drawer__head">
            <div className="jb-focus-drawer__head-left">
              <span className="jb-focus-type-pill" data-tone={cardBadge.tone}>{cardBadge.label}</span>
              {card.updatedAt > 0 && (
                <span className="jb-focus-time">
                  {commonUtils.formatRelativeTimeLabel({ timestamp: card.updatedAt })}</span>)}</div>
            <div className="jb-focus-drawer__head-actions">
              {!card.isOverflowBucket && (
                <antd.Tooltip title="取消聚焦并隐藏至左侧悬浮池（绝不删除）">
                  <antd.Button
                    size="small" type="text" loading={props.busyKeys.has(`hide:${card.id}`)}
                    icon={<antdIcons.EyeInvisibleOutlined />} onClick={() => void props.onHideCard(card.id)}
                  >隐藏</antd.Button></antd.Tooltip>)}
              {closeBtn}</div></div>
          <div className="jb-focus-drawer__body">
            <h2 className="jb-focus-drawer__title">{card.title}</h2>
            <TagPills tags={card.tags} />
            {card.summary.trim().length > 0 && (
              <div className="jb-focus-drawer__md-shell"><markdownBody.MarkdownBody markdownText={card.summary} /></div>
            )}
            {card.subtasks.length > 0 && (
              <DrawerSec
                ariaLabel="聚焦子任务清单" icon={<antdIcons.CheckSquareOutlined />}
                title={(
                  <>
                    <span>推进子任务</span>
                    <span className="jb-focus-count-chip">{String(subDoneCount)}/{String(card.subtasks.length)}</span>
                  </>)}
              >
                <div className="jb-focus-drawer__task-list">
                  {card.subtasks.map((sub) => (
                    <div key={sub.id} className="jb-focus-drawer__task-card" data-done={sub.done}>
                      <SubtaskCheckRow
                        done={sub.done} disabled={props.busyKeys.has(`sub:${card.id}:${sub.id}`)}
                        ariaLabel={`勾选子任务：${sub.title}`} text={sub.title} rowClass="jb-focus-drawer__task-row"
                        labelClass="jb-focus-drawer__sub-label"
                        onClick={() => void props.onToggleSubtask({ cardId: card.id, subtaskId: sub.id })} /></div>
                  ))}</div></DrawerSec>)}
            {props.referencedNodes.length > 0 && (
              <DrawerSec
                ariaLabel="本卡引用的知识库文档" icon={<antdIcons.BookOutlined />}
                title={<span>显式关联知识 ({String(props.referencedNodes.length)})</span>}
              >
                <div className="jb-focus-drawer__kn-list">
                  {props.referencedNodes.map((kn) => (
                    <button
                      key={kn.id} type="button" className="jb-focus-kn-pill jb-focus-kn-pill--block"
                      onClick={() => props.onOpenKnowledgeNode(kn.id)}
                    >
                      <antdIcons.BookOutlined /><span className="jb-focus-kn-pill__text">{kn.title}</span>
                      <antdIcons.RightOutlined className="jb-focus-kn-pill__arrow" /></button>
                  ))}</div></DrawerSec>)}
            {linkedChecklistItem !== undefined && (
              <DrawerSec
                ariaLabel="绑定工作清单详情" icon={<antdIcons.ProfileOutlined />} title={<span>关联工作清单</span>}
                extra={(
                  <button
                    type="button" className="jb-focus-checklist-toggle" data-done={linkedChecklistItem.done}
                    disabled={props.busyKeys.has(`chk:${linkedChecklistItem.id}`)}
                    onClick={() => void props.onToggleChecklistDone(linkedChecklistItem)}
                  >
                    {linkedChecklistItem.done && <antdIcons.CheckCircleFilled />}
                    {!linkedChecklistItem.done && <antdIcons.ClockCircleOutlined />}
                    <span>{linkedChecklistItem.done ? '已完成' : '标记完成'}</span>
                  </button>)}
              >
                {linkedChecklistItem.content.trim().length > 0 && (
                  <div className="jb-focus-drawer__task-md">
                    <markdownBody.MarkdownBody markdownText={linkedChecklistItem.content} /></div>)}
                {linkedChecklistItem.blocks.length > 0 && (
                  <div className="jb-focus-drawer__task-blocks">
                    {linkedChecklistItem.blocks.slice(-3).map((block) => (
                      <div key={block.id} className="jb-focus-drawer__block-item">
                        <div className="jb-focus-drawer__block-head">
                          <span>{block.author}</span>
                          <span>{commonUtils.formatRelativeTimeLabel({ timestamp: block.updatedAt })}</span></div>
                        <markdownBody.MarkdownBody markdownText={block.content} /></div>
                    ))}</div>)}</DrawerSec>)}</div></div>)}</aside>);
}

//==========================================================
//  3. 聚焦舞台主画布（@xyflow/react + 左侧分栏）
//==========================================================

/** 按聚焦卡数量计算居中矩阵默认坐标与单卡推荐宽度。 */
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
    }});
  return { width, positions };
}

/** 将原始单声道 PCM 线性重采样为 16kHz（供离线语音指挥胶囊复用）。 */
function resampleCanvasPcm16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === 16_000 || samples.length === 0) return samples;
  const ratio = sourceRate / 16_000;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(low + 1, samples.length - 1);
    const v0 = samples[low] ?? 0;
    const v1 = samples[high] ?? 0;
    out[i] = v0 + (v1 - v0) * (srcIdx - low);
  }
  return out;
}

/** 构造本机 100% 离线语音指挥 WebSocket 地址（严禁接入任何云端 ASR）。 */
function buildOfflineVoiceWsUrl(botId: string): string {
  const customServer: unknown = Reflect.get(window, '__JIMUBOTS_SERVER__');
  let baseOrigin = window.location.origin;
  if (typeof customServer === 'string' && customServer.trim().startsWith('http')) {
    baseOrigin = customServer.trim().replace(/\/+$/u, '');
  }
  const wsOrigin = baseOrigin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:');
  const params = new URLSearchParams({ mode: 'dictate' });
  if (botId.length > 0) params.set('botId', botId);
  return `${wsOrigin}/api/voice/stream?${params.toString()}`;
}

/** 渲染画布底部悬浮「离线口喷指挥胶囊」：Silero VAD + SenseVoiceSmall 断句即派发并附带零开销画布视角。 */
function CanvasVoiceCapsule(props: {
  readonly botId: string;
  readonly hotwords: readonly string[];
  readonly getSpatialPrefix: () => string;
  readonly onVoiceCommand?: (text: string) => void;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [listening, setListening] = react.useState(false);
  const [connecting, setConnecting] = react.useState(false);
  const [speaking, setSpeaking] = react.useState(false);
  const [caption, setCaption] = react.useState('');
  const [missingRuntime, setMissingRuntime] = react.useState(false);
  const wsRef = react.useRef<WebSocket | null>(null);
  const streamRef = react.useRef<MediaStream | null>(null);
  const audioCtxRef = react.useRef<AudioContext | null>(null);
  const procRef = react.useRef<ScriptProcessorNode | null>(null);
  const hotwordsRef = react.useRef(props.hotwords);
  hotwordsRef.current = props.hotwords;
  const dispatchRef = react.useRef({ getSpatialPrefix: props.getSpatialPrefix, onVoiceCommand: props.onVoiceCommand });
  dispatchRef.current = { getSpatialPrefix: props.getSpatialPrefix, onVoiceCommand: props.onVoiceCommand };

  const stopListening = react.useCallback((): void => {
    if (procRef.current !== null) {
      procRef.current.disconnect(); procRef.current.onaudioprocess = null; procRef.current = null;
    }
    if (audioCtxRef.current !== null) { void audioCtxRef.current.close(); audioCtxRef.current = null; }
    if (streamRef.current !== null) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws !== null) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'flush' }));
        window.setTimeout(() => ws.close(), 220);
      } else ws.close();
    }
    setListening(false); setConnecting(false); setSpeaking(false); setCaption('');
  }, []);

  react.useEffect(() => () => stopListening(), [stopListening]);
  react.useEffect(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'context', botId: props.botId, hotwords: props.hotwords }));
    }
  }, [props.botId, props.hotwords]);

  const jumpToPluginSettings = (): void => {
    try { window.sessionStorage.setItem('jb:settings:jumpCategory', 'plugins'); } catch { /* 忽略受限存储 */ }
    uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'settings' });
  };

  const startListening = async (): Promise<void> => {
    if (props.botId.length === 0 || listening || connecting) return;
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      void antdMsg.warning('当前环境不支持麦克风采集'); return;
    }
    setMissingRuntime(false); setConnecting(true); setCaption('连接离线语音引擎…');
    const ws = new WebSocket(buildOfflineVoiceWsUrl(props.botId));
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'context', botId: props.botId, hotwords: hotwordsRef.current }));
    };
    ws.onmessage = (ev) => {
      let data: Record<string, unknown>;
      try { data = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
      const msgType = typeof data.type === 'string' ? data.type : '';
      if (msgType === 'ready' && data.asrAvailable !== true) {
        setMissingRuntime(true);
        let reason = '离线语音引擎未安装';
        if (typeof data.asrReason === 'string' && data.asrReason.length > 0) reason = data.asrReason;
        void antdMsg.warning(reason);
        stopListening();
        return;
      }
      if (msgType === 'vad') { setSpeaking(data.speaking === true); return; }
      if (msgType === 'partial' && typeof data.text === 'string') { setCaption(data.text); return; }
      if (msgType === 'final' && typeof data.text === 'string' && data.text.trim().length > 0) {
        const spoken = data.text.trim();
        setCaption(spoken);
        const prefix = dispatchRef.current.getSpatialPrefix();
        dispatchRef.current.onVoiceCommand?.(`${prefix}${spoken}`);
      }
    };
    ws.onclose = () => { if (wsRef.current === ws) stopListening(); };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (wsRef.current !== ws) { stream.getTracks().forEach((tr) => tr.stop()); return; }
      streamRef.current = stream;
      const ctx = new window.AudioContext();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      procRef.current = proc;
      proc.onaudioprocess = (audioEv) => {
        if (wsRef.current?.readyState !== WebSocket.OPEN) return;
        const pcm = resampleCanvasPcm16k(audioEv.inputBuffer.getChannelData(0), ctx.sampleRate);
        const copy = new Float32Array(pcm.length);
        copy.set(pcm);
        wsRef.current.send(copy.buffer);
      };
      src.connect(proc); proc.connect(ctx.destination);
      setConnecting(false); setListening(true); setCaption('离线倾听中…直接开口指挥画布');
    } catch {
      void antdMsg.warning('未能获取麦克风权限');
      stopListening();
    }
  };

  return (
    <div
      className="jb-voice-capsule" data-active={listening} data-speaking={speaking}
      role="region" aria-label="画布离线口喷指挥"
    >
      {!listening && (
        <button
          type="button" className="jb-voice-capsule__btn" disabled={props.botId.length === 0 || connecting}
          onClick={() => void startListening()}
        >
          <antdIcons.AudioOutlined />
          <span>{connecting ? '连接中…' : '口喷指挥'}</span>
        </button>
      )}
      {listening && (
        <>
          <span className="jb-voice-capsule__dot" data-speaking={speaking} aria-hidden="true" />
          <span className="jb-voice-capsule__text" title={caption}>{caption || '离线倾听中…'}</span>
          <button type="button" className="jb-voice-capsule__stop" onClick={stopListening}>
            <antdIcons.BorderOutlined /><span>结束</span>
          </button>
        </>
      )}
      {missingRuntime && !listening && (
        <button type="button" className="jb-voice-capsule__install" onClick={jumpToPluginSettings}>
          去插件服务下载离线语音
        </button>
      )}
    </div>
  );
}

/** 渲染机器人对话区「聚焦舞台」：左侧分栏 + @xyflow/react 可自由拖拽聚焦画布 + 右侧详情抽屉。 */
export function FocusStagePane(props: {
  readonly botId: string; readonly botName: string; readonly focusedCardId?: string;
  readonly chatPanelSlot?: react.ReactNode;
  readonly onSelectFocusedCard?: (card: focusHelpers.FocusedCardRef | null) => void;
  readonly onVoiceCommand?: (text: string) => void;
}): react.JSX.Element {
  // 1. 订阅聊天运行态与聚焦画布状态，初始化左分栏拖宽、手动折叠、零开销悬停与视口控制引用
  const { message: antdMsg } = antd.App.useApp();
  const { t } = i18nStore.useI18n();
  const runningCount = Object.keys(chatStoreMod.useChatStore((s) => s.runningTurns)).length;
  const timelineLength = chatStoreMod.useChatStore((s) => s.timelineEntries.length);

  const [dockTab, setDockTab] = react.useState<'chat' | 'pool'>('chat');
  const [dockCollapsed, setDockCollapsed] = react.useState<boolean>(false);
  const dockResize = paneResize.usePaneResize({
    storageKey: 'jb:focus:dock-width:v1', defaultWidth: 400, minWidth: 280,
    getMaxWidth: () => Math.max(480, Math.min(720, Math.floor(window.innerWidth * 0.54))), edge: 'right',});
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  const [creatingCard, setCreatingCard] = react.useState<boolean>(false);
  const [savedPositionsByBot, setSavedPositionsByBot] = react.useState<domainTypes.ScopedManualPositionsMap>(
    () => posHelper.loadScopedPositionsFromStorage({ storageKey: FOCUS_POS_STORAGE_KEY }),);
  const [flowNodes, setFlowNodes] = react.useState<FocusCanvasNode[]>([]);
  const [flowEdges, setFlowEdges] = react.useState<xyflow.Edge[]>([]);
  const prevSyncRef = react.useRef({ botId: props.botId, running: runningCount, len: timelineLength });
  const flowInstRef = react.useRef<xyflow.ReactFlowInstance<FocusCanvasNode> | null>(null);
  const flowNodesRef = react.useRef<FocusCanvasNode[]>(flowNodes);
  flowNodesRef.current = flowNodes;
  const hoveredCardRef = react.useRef<focusHelpers.FocusedCardRef | null>(null);
  const fitTimerRef = react.useRef<number | undefined>(undefined);

  const handleViewportCommand = react.useCallback((cmd: focusHelpers.FocusViewportEvent): void => {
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


  // 2. 自动跟随对话完成刷新、过滤未亮起清单与自定义新建聚焦卡提交

  const scheduleFitView = react.useCallback((durationMs: number): void => {
    if (fitTimerRef.current !== undefined) window.clearTimeout(fitTimerRef.current);
    fitTimerRef.current = window.setTimeout(() => {
      fitTimerRef.current = undefined;
      if (flowInstRef.current) void flowInstRef.current.fitView({ padding: 0.2, maxZoom: 1.05, duration: durationMs });
    }, 70);
  }, []);

  react.useEffect(() => { setCreateOpen(false); }, [props.botId]);
  react.useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      if (cmd === undefined) return;
      if (typeof cmd.dockCollapsed === 'boolean') {
        setDockCollapsed(cmd.dockCollapsed);
        scheduleFitView(220);
      }
      if (typeof cmd.openCardId === 'string' && cmd.openCardId.length > 0) {
        stage.setDrawerSel({ cardId: cmd.openCardId, knowledgeId: cmd.openKnowledgeId ?? '' });
      } else if (typeof cmd.openKnowledgeId === 'string' && cmd.openKnowledgeId.length > 0) {
        const knId = cmd.openKnowledgeId;
        stage.setDrawerSel((prev) => ({
          cardId: prev.cardId || (stage.board.activeCards[0]?.id ?? ''),
          knowledgeId: knId,
        }));
      }
      if (cmd.canvasZoom !== undefined || cmd.centerCardId || cmd.centerTitle) {
        handleViewportCommand({
          scopeId: props.botId,
          zoom: typeof cmd.canvasZoom === 'number' ? cmd.canvasZoom : undefined,
          zoomAction: typeof cmd.canvasZoom === 'string' ? cmd.canvasZoom : undefined,
          centerCardId: cmd.centerCardId,
          centerTitle: cmd.centerTitle,
          at: Date.now(),
        });
      }
    };
    window.addEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
  }, [props.botId, scheduleFitView, handleViewportCommand, stage.setDrawerSel, stage.board.activeCards]);
  react.useEffect(() => {
    const prev = prevSyncRef.current;
    prevSyncRef.current = { botId: props.botId, running: runningCount, len: timelineLength };
    if (prev.botId !== props.botId) return;
    if ((prev.running > 0 && runningCount === 0) || timelineLength > prev.len) {
      void stage.loadStageData({ silent: true });
    }
  }, [props.botId, runningCount, timelineLength, stage.loadStageData]);

  const unlitChecklistItems = react.useMemo(() => {
    const occupied = new Set<string>();
    for (const c of [...stage.board.activeCards, ...stage.board.hiddenCards]) {
      occupied.add(c.id); if (c.checklistItemId.length > 0) occupied.add(c.checklistItemId);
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
      const subtasks = input.subtasksText.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0)
        .map((title, idx) => ({ id: `sub_${String(idx + 1)}`, title, done: false }));
      return await stage.patchBoardAction({
        busyKey: 'create:custom',
        body: {
          action: 'add_card',
          card: {
            title: cleanTitle, summary: input.summary.trim(),
            tags: focusHelpers.parseTagInputText(input.tagsText), subtasks,},},
        reason: `新建手动聚焦工作卡 ${cleanTitle}`, errorFallback: '新建聚焦工作卡失败',
        onSuccess: () => { setCreateOpen(false); void antdMsg.success('已点亮新聚焦工作卡'); },});
    } finally { setCreatingCard(false); }
  };


  // 3. 同步 React Flow 空间画布节点、卫星知识小圆点与拖拽坐标落盘
  react.useEffect(() => {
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
            onToggleChecklistDone: (item) => void stage.handleToggleChecklistDone(item),},
        };
        if (ex?.measured !== undefined) node.measured = ex.measured;
        if (ex?.dragging !== undefined) node.dragging = ex.dragging;
        return node;});
      return [...cardNodes, ...buildSatelliteNodesAndEdges({ ...satCommon, cardPositions: resolved }).nodes];});
  }, [
    stage.board.activeCards, savedPositionsByBot, props.botId, props.focusedCardId, stage.drawerSel.cardId,
    stage.drawerSel.knowledgeId, stage.busyKeys, stage.knowledgeById, stage.checklistById,
    stage.notifyFocusedCard, stage.handleHideCard, stage.handleToggleSubtask, stage.handleToggleChecklistDone,]);

  const activeIdsKey = stage.board.activeCards.map((c) => c.id).join(',');
  react.useEffect(() => {
    if (stage.board.activeCards.length > 0) scheduleFitView(220);
    return () => { if (fitTimerRef.current !== undefined) window.clearTimeout(fitTimerRef.current); };
  }, [props.botId, activeIdsKey, stage.board.activeCards.length, scheduleFitView]);

  const handleNodesChange: xyflow.OnNodesChange<FocusCanvasNode> = react.useCallback(
    (changes) => setFlowNodes((prev) => changes.applyTo(prev)), [],);
  const handleNodeDragStop: xyflow.OnNodeDrag<FocusCanvasNode> = react.useCallback((_ev, node) => {
    if (props.botId.trim().length === 0 || node.type !== 'focusCard') return;
    setSavedPositionsByBot((prev) => posHelper.updateScopedPositionMap({
      storageKey: FOCUS_POS_STORAGE_KEY, prevAll: prev, scopeId: props.botId, sessionId: node.id,
      position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
    }));
  }, [props.botId]);
  const handleNodeClick: xyflow.NodeMouseHandler<FocusCanvasNode> = react.useCallback((_ev, node) => {
    if (node.type !== 'focusCard') return;
    stage.setDrawerSel({ cardId: node.data.card.id, knowledgeId: '' });
    stage.notifyFocusedCard(node.data.card);
  }, [stage.setDrawerSel, stage.notifyFocusedCard]);
  const handleNodeMouseEnter: xyflow.NodeMouseHandler<FocusCanvasNode> = react.useCallback((_ev, node) => {
    if (node.type !== 'focusCard') return;
    const c = node.data.card;
    hoveredCardRef.current = { id: c.id, title: c.title, checklistItemId: c.checklistItemId };
  }, []);
  const handleNodeMouseLeave: xyflow.NodeMouseHandler<FocusCanvasNode> = react.useCallback((_ev, node) => {
    if (node.type === 'focusCard' && hoveredCardRef.current?.id === node.id) hoveredCardRef.current = null;
  }, []);
  const activeCardHotwords = react.useMemo(
    () => stage.board.activeCards.map((c) => c.title).filter((w) => w.trim().length >= 2),
    [stage.board.activeCards],
  );
  const buildSpatialPrefix = react.useCallback((): string => {
    const parts: string[] = [];
    const hov = hoveredCardRef.current;
    if (hov !== null) parts.push(`鼠标指向卡片=《${hov.title}》(id=${hov.id})`);
    const zoom = flowInstRef.current?.getZoom();
    if (typeof zoom === 'number' && Number.isFinite(zoom)) parts.push(`缩放=${String(Math.round(zoom * 100))}%`);
    return parts.length > 0 ? `【画布视角：${parts.join('；')}】\n` : '';
  }, []);
  const handleResetCenter = react.useCallback((): void => {
    if (props.botId.trim().length > 0) {
      setSavedPositionsByBot((prev) => posHelper.clearScopedPositionMap({
        storageKey: FOCUS_POS_STORAGE_KEY, prevAll: prev, scopeId: props.botId,
      }));
    }
    scheduleFitView(260); void antdMsg.success('已恢复自动居中布局');
  }, [props.botId, scheduleFitView, antdMsg]);


  // 4. 渲染左侧分栏、@xyflow/react 主画布、右侧详情抽屉与新建工作卡弹窗

  const overloadText = stage.board.overloadMessage
    || '提醒：您当前关注的事情过多，已保留前 4 个核心主题，其余归入「混杂」卡。';
  const dockClass = dockResize.isResizing ? 'jb-focus-dock is-resizing' : 'jb-focus-dock';
  let dockResizerCls = 'jb-pane-resizer jb-pane-resizer--right';
  if (dockResize.isResizing) dockResizerCls += ' is-active';
  const poolCount = stage.board.hiddenCards.length + unlitChecklistItems.length;
  const poolLabel = `${t('common.focusTasks')} (${String(poolCount)})`;

  return (
    <section className="jb-focus-stage" aria-label="聚焦画布分屏工作台">
      {!dockCollapsed && (
        <div
          className={dockClass} style={{ width: dockResize.width, flexBasis: dockResize.width }}
          aria-label="左侧对话与未聚焦池分栏"
        >
          <div className="jb-focus-dock__tabs">
            <antd.Segmented
              size="small" block value={dockTab}
              options={[
                { label: t('common.chat'), value: 'chat', icon: <antdIcons.MessageOutlined /> },
                { label: poolLabel, value: 'pool', icon: <antdIcons.InboxOutlined /> },
              ]}
              onChange={(val) => { if (val === 'chat' || val === 'pool') setDockTab(val); }} /></div>
          <div className="jb-focus-dock__body">
            {dockTab === 'chat' && props.chatPanelSlot}
            {dockTab === 'pool' && (
              <FocusFloatingPool
                botId={props.botId} hiddenCards={stage.board.hiddenCards}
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
          <div
            className={dockResizerCls} role="separator" aria-orientation="vertical"
            aria-label="拖动调整左侧对话与未聚焦池宽度（双击恢复默认）" title="拖动调整宽度，双击恢复默认"
            onPointerDown={dockResize.handlePointerDown} onDoubleClick={dockResize.handleResetWidth} /></div>
      )}

      <div className="jb-focus-canvas">
        <div className="jb-focus-corner-tools">
          <antd.Tooltip title={dockCollapsed ? '展开左侧对话栏' : '收起左侧对话栏（手动全屏画布）'}>
            <antd.Button
              size="small" type="text" className="jb-focus-reset-btn"
              icon={dockCollapsed ? <antdIcons.MenuUnfoldOutlined /> : <antdIcons.MenuFoldOutlined />}
              onClick={() => { setDockCollapsed((prev) => !prev); scheduleFitView(220); }}
            >{dockCollapsed ? '展开对话' : '收起对话'}</antd.Button>
          </antd.Tooltip>
          {runningCount > 0 && (
            <span className="jb-focus-toolbar__live"><antd.Spin size="small" /><span>同步中</span></span>)}
          {stage.board.activeCards.length > 0 && (
            <antd.Tooltip title="恢复聚焦工作卡居中摆位">
              <antd.Button
                size="small" type="text" className="jb-focus-reset-btn" icon={<antdIcons.AimOutlined />}
                onClick={handleResetCenter}
              >居中</antd.Button></antd.Tooltip>)}
          <antd.Button
            size="small" type="primary" icon={<antdIcons.PlusOutlined />}
            disabled={props.botId.length === 0} onClick={() => setCreateOpen(true)}
          >新建聚焦卡</antd.Button>
          <antd.Tooltip title="刷新聚焦画布">
            <antd.Button
              size="small" type="text" loading={stage.loading} icon={<antdIcons.ReloadOutlined />}
              aria-label="刷新聚焦画布" onClick={() => void stage.loadStageData({ silent: false })} /></antd.Tooltip></div>
        {stage.board.overloadWarning && (
          <div className="jb-focus-overload-banner jb-focus-overload-banner--corner" role="status">
            <antdIcons.AlertOutlined className="jb-focus-overload-banner__icon" /><span>{overloadText}</span></div>)}
        {stage.loadError.length > 0 && (
          <div className="jb-focus-error"><antd.Alert type="error" showIcon message={stage.loadError} /></div>)}
        {stage.loading && stage.board.activeCards.length === 0 && (
          <div className="jb-focus-loading"><antd.Spin /><span>正在加载 {props.botName} 的画布…</span></div>)}
        <xyflow.ReactFlow
          className="jb-focus-flow" nodes={flowNodes} edges={flowEdges}
          nodeTypes={FOCUS_FLOW_NODE_TYPES} nodesDraggable panOnDrag zoomOnScroll
          nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null}
          fitView fitViewOptions={FOCUS_FIT_VIEW_OPTIONS} minZoom={0.45} maxZoom={1.6}
          proOptions={FOCUS_PRO_OPTIONS} onInit={(inst) => { flowInstRef.current = inst; }}
          onNodesChange={handleNodesChange} onNodeDragStop={handleNodeDragStop} onNodeClick={handleNodeClick}
          onNodeMouseEnter={handleNodeMouseEnter} onNodeMouseLeave={handleNodeMouseLeave}
        >
          <xyflow.Background variant={xyflow.BackgroundVariant.Dots} gap={24} size={1.2} /></xyflow.ReactFlow>
        <CanvasVoiceCapsule
          botId={props.botId} hotwords={activeCardHotwords}
          getSpatialPrefix={buildSpatialPrefix} onVoiceCommand={props.onVoiceCommand} /></div>

      <FocusDetailDrawer {...stage.drawerProps} />
      <FocusCreateCardModal
        open={createOpen} submitting={creatingCard}
        onCancel={() => setCreateOpen(false)} onSubmit={handleCreateCustomCard} /></section>);
}

//==========================================================
//  4. 对话态 6 卡位翼展画布层（独立滚动 + 自由拖拽 + 详情抽屉）
//==========================================================

/** 从 localStorage 读取并清洗对话态 6 卡位翼展卡片的手动拖拽偏移量。 */
function readSavedWingOffsets(): Record<string, WingDragOffset> {
  const parsed = focusHelpers.readStorageJson(WING_OFFSET_STORAGE_KEY);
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

/** 单张对话态翼展卡片（支持自由指针拖拽定位、双击归位、独立滚动与子任务勾选）。 */
function WingFocusCard(props: {
  readonly card: focusHelpers.FocusCardItem; readonly side: 'left' | 'right'; readonly row: 0 | 1 | 2;
  readonly offset: WingDragOffset; readonly selected: boolean;
  readonly onCommitOffset: (next: WingDragOffset) => void; readonly onResetOffset: () => void;
  readonly onSelect: () => void; readonly onToggleSubtask: (subtaskId: string) => void;
}): react.JSX.Element {
  // 1. 维护翼展卡片实时拖拽偏移量、指针拖拽引用与子任务完成计数
  const [liveOffset, setLiveOffset] = react.useState<WingDragOffset>(props.offset);
  const dragRef = react.useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const movedRef = react.useRef<boolean>(false);
  react.useEffect(() => { setLiveOffset(props.offset); }, [props.offset]);
  const doneCount = props.card.subtasks.filter((s) => s.done).length;


  // 2. 渲染支持指针自由拖拽与双击归位的翼展卡片头部及滚动内容区
  return (
    <article
      className="jb-wing-card" data-side={props.side} data-row={String(props.row)} data-selected={props.selected}
      style={{ transform: `translate3d(${String(liveOffset.x)}px, ${String(liveOffset.y)}px, 0)` }}
    >
      <div
        className="jb-wing-card__head" title="按住拖动到画布任意位置（双击归回默认卡位）"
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
        }}
      >
        <span className="jb-wing-card__drag" aria-hidden="true"><antdIcons.HolderOutlined /></span>
        <button type="button" className="jb-wing-card__title-btn" onClick={props.onSelect}>
          <span className="jb-wing-card__title">{props.card.title}</span></button>
        {props.card.subtasks.length > 0 && (
          <span className="jb-wing-card__progress">{String(doneCount)}/{String(props.card.subtasks.length)}</span>)}
      </div>
      <div className="jb-wing-card__scroll" onClick={props.onSelect}>
        {props.card.summary.length > 0 && <p className="jb-wing-card__summary">{props.card.summary}</p>}
        {props.card.subtasks.length > 0 && (
          <ul className="jb-wing-card__subtasks">
            {props.card.subtasks.map((sub) => (
              <li
                key={sub.id} className="jb-wing-card__subtask" data-done={sub.done}
                onClick={(ev) => { ev.stopPropagation(); props.onToggleSubtask(sub.id); }}
              ><antd.Checkbox checked={sub.done} /><span>{sub.title}</span></li>
            ))}</ul>)}</div></article>);
}

/** 渲染对话态左右 6 卡位翼展画布层（独立滚动 + 自由拖拽 + 点击右侧详情抽屉）。 */
export function ChatWingCanvasLayer(props: {
  readonly botId: string; readonly focusedCardId: string;
  readonly onSelectFocusedCard: (card: focusHelpers.FocusedCardRef | null) => void;
}): react.JSX.Element | null {
  const stage = focusHelpers.useFocusBoardState({
    botId: props.botId, focusedCardId: props.focusedCardId, silentErrors: true,
    onSelectFocusedCard: props.onSelectFocusedCard,});
  const [offsetsByKey, setOffsetsByKey] = react.useState<Record<string, WingDragOffset>>(() => readSavedWingOffsets());
  const visibleCards = stage.board.activeCards.slice(0, WING_SLOTS.length);
  if (visibleCards.length === 0) return null;
  return (
    <>
      <div className="jb-wing-layer" aria-label="对话态左右 6 卡位翼展画布">
        {visibleCards.map((card, idx) => {
          const slot = WING_SLOTS[idx];
          if (slot === undefined) return null;
          const key = `${props.botId}:${card.id}`;
          return (
            <WingFocusCard
              key={card.id} card={card} side={slot.side} row={slot.row}
              offset={offsetsByKey[key] ?? { x: 0, y: 0 }}
              selected={props.focusedCardId === card.id || stage.drawerSel.cardId === card.id}
              onCommitOffset={(next) => setOffsetsByKey((prev) => {
                const updated = { ...prev, [key]: next };
                focusHelpers.writeStorageJson(WING_OFFSET_STORAGE_KEY, updated);
                return updated;
              })}
              onResetOffset={() => setOffsetsByKey((prev) => {
                if (prev[key] === undefined) return prev;
                const updated = { ...prev }; delete updated[key];
                focusHelpers.writeStorageJson(WING_OFFSET_STORAGE_KEY, updated);
                return updated;
              })}
              onSelect={() => {
                stage.setDrawerSel({ cardId: card.id, knowledgeId: '' }); stage.notifyFocusedCard(card);
              }}
              onToggleSubtask={(subtaskId) => void stage.handleToggleSubtask({ cardId: card.id, subtaskId })} />);
        })}</div>
      <FocusDetailDrawer {...stage.drawerProps} /></>);
}
