/**
 * 积木 AI 「工作清单 / 工作台」主视图与工作台合集（ChecklistView）：
 * 1. 左侧可拖宽筛选栏（ChecklistSidebar，180~380px 持久化宽度，移动端自动降级为 antd.Drawer）；
 * 2. 中间居中工作台（ChecklistBoard）：自定义标签卡片、单行 #标签快建、卡片墙/树形列表双视图与新建弹窗；
 * 3. 选中任务时展示详情编辑面板（ChecklistDetailPane），并双向联动 URL 深度直达参数。
 */
import * as I from '@ant-design/icons';
import { Alert, App, Button, Drawer, Input, Modal, Spin, Tag } from 'antd';
import { useEffect, useMemo, useState, type JSX, type MouseEvent } from 'react';
import { CustomTagCardsBar } from '../../shared/CustomTagCardsBar.tsx';
import {
  buildPaneResizerProps, DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, useCompactSidebar, usePaneResize,
} from '../../shared/PaneResizeHook.ts';
import { useChecklistNavigation, useChecklistStore } from '../../stores/ChecklistStore.ts';
import type { ChecklistItem, ChecklistStatusFilter } from '../../types/DomainTypes.ts';
import {
  extractErrorMessage, formatRelativeTimeLabel, normalizeTagList, normalizeTagText,
} from '../../utils/CommonUtils.ts';
import * as focusHelpers from '../bots-chat/FocusStageHelpers.ts';
import { ChecklistDetailPane } from './ChecklistDetailPane.tsx';
import {
  buildTagCloudCounts, extractMarkdownPreview, filterChecklistItems, parseQuickCreateInput,
} from './ChecklistHelpers.ts';
import { ChecklistQuadrantView } from './ChecklistQuadrantView.tsx';
import { buildChecklistTreeRows, computeChecklistStatsMap } from './ChecklistTreeHelper.ts';


// ======================================= 1. 模块常量与属性契约 =======================================

const CHECKLIST_SIDEBAR_KEY = 'jb:checklist:sidebar-width';
const CHECKLIST_VIEW_MODE_KEY = 'jb:checklist:view-mode';
const CHECKLIST_TITLE_MAX_CHARS = 20;
const MAX_VISUAL_INDENT = 4;

type ChecklistViewMode = 'quadrant' | 'grid' | 'tree';

function readSavedViewMode(): ChecklistViewMode {
  try {
    const raw = window.localStorage.getItem(CHECKLIST_VIEW_MODE_KEY);
    if (raw === 'grid' || raw === 'tree' || raw === 'quadrant') return raw;
  } catch { /* ignore storage errors */ }
  return 'quadrant';
}

function splitGraphemes(text: string): readonly string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('zh', { granularity: 'grapheme' });
    return [...seg.segment(text)].map((entry) => entry.segment);
  }
  return Array.from(text);
}
const STATUS_TITLES: Readonly<Record<ChecklistStatusFilter, string>> = {
  todo: '未完成任务', all: '全部任务', done: '已完成任务',
};

export interface ChecklistViewProps {
  readonly mobileSidebarOpen: boolean;
  readonly onCloseMobileSidebar: () => void;
}


// ======================================= 2. 左侧筛选栏与新建任务弹窗子组件 =======================================

function ChecklistSidebar(props: { readonly onAfterSelectFilter?: () => void }): JSX.Element {
  const s = useChecklistStore();
  const [tagFilter, setTagFilter] = useState('');
  const { doneCount, allTags } = useMemo(() => ({
    doneCount: s.items.filter((it) => it.done).length,
    allTags: buildTagCloudCounts({ items: s.items }),
  }), [s.items]);
  const visibleTags = useMemo(() => {
    const clean = normalizeTagText({ raw: tagFilter }).toLowerCase();
    return clean.length === 0 ? allTags : allTags.filter((e) => e.tag.toLowerCase().includes(clean));
  }, [allTags, tagFilter]);

  const statusOpts: readonly [ChecklistStatusFilter, string, JSX.Element, number][] = [
    ['todo', '未完成', <I.ClockCircleOutlined key="t" />, s.items.length - doneCount],
    ['all', '全部任务', <I.UnorderedListOutlined key="a" />, s.items.length],
    ['done', '已完成', <I.CheckCircleOutlined key="d" />, doneCount],
  ];
  const hasActive = s.searchKeyword.trim().length > 0 || s.selectedTags.length > 0
    || s.tagMatchMode !== 'and' || s.statusFilter !== 'todo' || tagFilter.trim().length > 0;
  const isOr = s.tagMatchMode === 'or';
  let modeTitle = '当前：同时包含全部所选标签（且 AND），点击切换为「或」';
  if (isOr) modeTitle = '当前：包含任一所选标签（或 OR），点击切换为「且」';

  return (
    <div className="jb-chk-sidebar-body">
      <div className="jb-chk-sidebar-section">
        <div className="jb-section-head">
          <span className="jb-section-head__title"><I.CheckSquareOutlined /><span>工作清单筛选</span></span>
          {hasActive && (
            <Button type="link" size="small" className="jb-chk-clear-btn" icon={<I.ClearOutlined />}
              onClick={() => { setTagFilter(''); s.clearAllFilters(); s.closeDetail(); }}>清空筛选</Button>)}</div>
        <Input size="small" allowClear value={s.searchKeyword} aria-label="搜索工作清单任务"
          prefix={<I.SearchOutlined className="jb-chk-search-icon" />} placeholder="搜索标题、正文、标签或进展…"
          onChange={(ev) => s.setSearchKeyword({ keyword: ev.target.value })} /></div>

      <div className="jb-chk-sidebar-section">
        <div className="jb-chk-subhead"><span>任务状态</span></div>
        <div className="jb-chk-status-list" role="tablist" aria-label="按状态筛选任务">
          {statusOpts.map(([val, label, icon, count]) => (
            <button key={val} type="button" role="tab" aria-selected={s.statusFilter === val}
              className="jb-chk-status-item" data-active={s.statusFilter === val}
              onClick={() => { s.setStatusFilter({ status: val }); s.closeDetail(); props.onAfterSelectFilter?.(); }}>
              <span className="jb-chk-status-item__main">
                <span className="jb-chk-status-item__icon">{icon}</span><span>{label}</span></span>
              <span className="jb-chk-status-item__count">{String(count)}</span></button>
          ))}</div></div>

      <div className="jb-chk-sidebar-section jb-chk-sidebar-section--grow">
        <div className="jb-chk-subhead">
          <span className="jb-chk-subhead__title">
            <I.TagOutlined /><span>标签筛选（{isOr ? '多选并集' : '多选交集'}）</span></span>
          <span className="jb-chk-subhead__right">
            <button type="button" className="jb-tag-mode-btn" data-mode={s.tagMatchMode}
              aria-label="切换标签且/或组合筛选" title={modeTitle} onClick={s.toggleTagMatchMode}>
              {isOr ? '或' : '且'}</button>
            <span className="jb-chk-subhead__meta">{String(allTags.length)}</span></span></div>
        {allTags.length > 0 && (
          <Input size="small" allowClear value={tagFilter} placeholder="过滤标签名…" aria-label="过滤标签列表"
            className="jb-chk-tag-search" onChange={(ev) => setTagFilter(ev.target.value)} />)}
        <div className="jb-chk-tag-cloud" aria-label="标签筛选云">
          {allTags.length === 0 && <div className="jb-empty-hint">暂无标签，新建任务时输入 #标签 即可自动聚合</div>}
          {allTags.length > 0 && visibleTags.length === 0 && (
            <div className="jb-empty-hint">未找到匹配「{tagFilter.trim()}」的标签</div>)}
          {visibleTags.map(({ tag, count }) => (
            <button key={tag} type="button" className="jb-chk-tag-pill" data-active={s.selectedTags.includes(tag)}
              aria-pressed={s.selectedTags.includes(tag)} title={`点击筛选含 #${tag} 的任务（共 ${String(count)} 条）`}
              onClick={() => { s.toggleTagFilter({ tag }); s.closeDetail(); }}>
              <span className="jb-chk-tag-pill__name">#{tag}</span>
              <span className="jb-chk-tag-pill__count">{String(count)}</span></button>
          ))}</div></div></div>
  );
}

function ChecklistCreateModal(props: { readonly open: boolean; readonly onClose: () => void }): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const createItem = useChecklistStore((s) => s.createItem);
  const [f, setF] = useState({ title: '', tags: '', content: '', busy: false, err: '' });
  useEffect(() => { if (props.open) setF({ title: '', tags: '', content: '', busy: false, err: '' }); }, [props.open]);
  const previewTags = useMemo(() => normalizeTagList({ raw: f.tags.split(/[\s,，;；]+/u) }), [f.tags]);

  const handleSubmit = async (): Promise<void> => {
    const clean = f.title.trim();
    if (clean.length === 0) { setF((p) => ({ ...p, err: '请输入任务标题' })); return; }
    if (f.busy) return;
    setF((p) => ({ ...p, busy: true, err: '' }));
    try {
      const created = await createItem({ title: clean, content: f.content, tags: previewTags, done: false });
      void antdMsg.success(`已创建任务「${created.title}」`); props.onClose();
    } catch (err: unknown) { setF((p) => ({ ...p, err: extractErrorMessage({ err }) })); }
    finally { setF((p) => ({ ...p, busy: false })); }
  };

  return (
    <Modal title="新建工作清单任务" open={props.open} closable={!f.busy} maskClosable={!f.busy} confirmLoading={f.busy}
      cancelButtonProps={{ disabled: f.busy }} okText="创建任务" cancelText="取消"
      onCancel={() => { if (!f.busy) props.onClose(); }} onOk={() => void handleSubmit()}>
      <div className="jb-modal-form">
        {f.err.length > 0 && <Alert type="error" showIcon message={f.err} />}
        <div className="jb-modal-field">
          <label className="jb-modal-label">任务标题（必填，最多 20 字）</label>
          <Input disabled={f.busy} maxLength={CHECKLIST_TITLE_MAX_CHARS}
            showCount={{ formatter: ({ count }) => `${String(count)}/${String(CHECKLIST_TITLE_MAX_CHARS)}` }}
            placeholder="简明描述要完成的事项…" value={f.title}
            onChange={(ev) => setF((p) => ({ ...p, title: ev.target.value }))}
            onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) void handleSubmit();
              }} /></div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">标签（可选，空格或逗号分隔，自动去除井号）</label>
          <Input disabled={f.busy} placeholder="例如：架构 前端 待跟进" value={f.tags}
            onChange={(ev) => setF((p) => ({ ...p, tags: ev.target.value }))} />
          {previewTags.length > 0 && (
            <div className="jb-chk-preview-tags">
              {previewTags.map((t) => <span key={t} className="jb-chk-card-tag jb-chk-card-tag--preview">#{t}</span>)}
            </div>)}</div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">正文说明（可选，支持 Markdown）</label>
          <Input.TextArea disabled={f.busy} autoSize={{ minRows: 4, maxRows: 10 }}
            placeholder="补充背景上下文、验收要点或参考链接…" value={f.content}
            onChange={(ev) => setF((p) => ({ ...p, content: ev.target.value }))} /></div></div>
    </Modal>
  );
}


// ======================================= 3. 中间工作台（卡片墙 / 树形列表双视图） =======================================

function ChecklistBoard(): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const s = useChecklistStore();
  const [viewMode, setViewModeState] = useState<ChecklistViewMode>(readSavedViewMode);
  const setViewMode = (mode: ChecklistViewMode): void => {
    setViewModeState(mode);
    try { window.localStorage.setItem(CHECKLIST_VIEW_MODE_KEY, mode); } catch { /* ignore */ }
  };
  useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      const next = cmd?.checklistView;
      if (next === 'quadrant' || next === 'grid' || next === 'tree') {
        setViewModeState(next);
        try { window.localStorage.setItem(CHECKLIST_VIEW_MODE_KEY, next); } catch { /* ignore */ }
      }
    };
    window.addEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
  }, []);
  const [quickInput, setQuickInput] = useState('');
  const [quickCreating, setQuickCreating] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [togglingId, setTogglingId] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());

  const { treeRows, directMatches } = useMemo(() => {
    const base = {
      items: s.items, statusFilter: s.statusFilter, selectedTags: s.selectedTags,
      tagMatchMode: s.tagMatchMode, searchKeyword: s.searchKeyword,
    };
    return { treeRows: buildChecklistTreeRows({ ...base, collapsedIds }), directMatches: filterChecklistItems(base) };
  }, [s.items, s.statusFilter, s.selectedTags, s.tagMatchMode, s.searchKeyword, collapsedIds]);

  const { itemById, directChildrenById, statsById, allTagNames } = useMemo(() => {
    const childrenMap = new Map<string, ChecklistItem[]>();
    for (const it of s.items) {
      if (it.parentId !== null && it.parentId.length > 0) {
        const children = childrenMap.get(it.parentId) ?? [];
        children.push(it);
        childrenMap.set(it.parentId, children);
      }
    }
    return {
      itemById: new Map(s.items.map((it) => [it.id, it])),
      directChildrenById: childrenMap,
      statsById: computeChecklistStatsMap({ items: s.items }),
      allTagNames: buildTagCloudCounts({ items: s.items }).map((e) => e.tag),
    };
  }, [s.items]);

  const flatGrid = s.searchKeyword.trim().length > 0 || s.selectedTags.length > 0 || s.statusFilter === 'done';
  const gridItems = flatGrid ? directMatches : treeRows.filter((r) => r.depth === 0).map((r) => r.item);
  let visibleCount = gridItems.length;
  if (viewMode === 'tree') visibleCount = treeRows.length;
  else if (viewMode === 'quadrant') visibleCount = directMatches.length;
  const parsedQuick = useMemo(() => parseQuickCreateInput({ rawText: quickInput }), [quickInput]);

  const handleQuickCreate = async (): Promise<void> => {
    const cleanRaw = quickInput.trim();
    if (quickCreating || cleanRaw.length === 0) return;
    const parsed = parseQuickCreateInput({ rawText: cleanRaw });
    if (parsed.title.length === 0) { void antdMsg.warning('请输入任务标题，再通过 #标签 自动归类'); return; }
    setQuickCreating(true);
    try {
      const graphemes = splitGraphemes(parsed.title);
      const overflowed = graphemes.length > CHECKLIST_TITLE_MAX_CHARS;
      let title = parsed.title;
      if (overflowed) {
        const sliced = graphemes.slice(0, CHECKLIST_TITLE_MAX_CHARS).join('').trim();
        title = sliced.length > 0 ? sliced : parsed.title.slice(0, CHECKLIST_TITLE_MAX_CHARS);
      }
      const content = overflowed ? parsed.title : undefined;
      const created = await s.createItem({ title, content, tags: parsed.tags, done: false });
      setQuickInput(''); void antdMsg.success(`已创建任务「${created.title}」`);
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally { setQuickCreating(false); }
  };

  const handleToggleDone = async (ev: MouseEvent<HTMLButtonElement>, item: ChecklistItem): Promise<void> => {
    ev.stopPropagation();
    if (togglingId === item.id) return;
    setTogglingId(item.id);
    try { await s.toggleItemDone({ id: item.id, done: !item.done }); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally { setTogglingId((prev) => (prev === item.id ? '' : prev)); }
  };

  const handleToggleCollapse = (ev: MouseEvent<HTMLButtonElement>, itemId: string): void => {
    ev.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev); if (next.has(itemId)) next.delete(itemId); else next.add(itemId); return next;
    });
  };

  const renderCheck = (item: ChecklistItem): JSX.Element => {
    const aria = item.done ? '将任务重新标为未完成' : '标记任务为已完成';
    return (
      <button type="button" className="jb-chk-card__check" data-checked={item.done} disabled={togglingId === item.id}
        aria-label={aria} title={aria} onClick={(ev) => void handleToggleDone(ev, item)}>
        {item.done && <I.CheckOutlined />}</button>
    );
  };
  const renderAddSub = (itemId: string): JSX.Element => (
    <button type="button" className="jb-chk-card__add-sub" title="为该任务快速添加子任务"
      onClick={(ev) => { ev.stopPropagation(); s.requestSubtaskFocus({ itemId }); }}>
      <I.PlusOutlined /><span>子任务</span></button>
  );
  const renderFooter = (item: ChecklistItem, subTotal: number, subDone: number, maxTags?: number): JSX.Element => {
    const hasMore = maxTags !== undefined && item.tags.length > maxTags;
    const visTags = hasMore ? item.tags.slice(0, maxTags) : item.tags;
    const extra = hasMore ? item.tags.length - maxTags : 0;
    const timeText = formatRelativeTimeLabel({ timestamp: item.updatedAt });
    return (
      <div className="jb-chk-card__footer">
        <div className="jb-chk-card__tags">
          {visTags.map((tag) => (
            <button key={tag} type="button" className="jb-chk-card-tag" data-active={s.selectedTags.includes(tag)}
              title={`点击切换 #${tag} 标签筛选`}
              onClick={(ev) => { ev.stopPropagation(); s.toggleTagFilter({ tag }); }}>#{tag}</button>
          ))}
          {extra > 0 && <span className="jb-chk-grid-card__tagmore">+{String(extra)}</span>}</div>
        <div className="jb-chk-card__meta">
          {subTotal > 0 && (
            <span className="jb-chk-subtask-progress-pill" data-all-done={subDone === subTotal}
              title={`已完成 ${String(subDone)} / 共 ${String(subTotal)} 个子任务`}>
              <I.NodeIndexOutlined /><span>子任务 {String(subDone)}/{String(subTotal)}</span></span>)}
          {item.blocks.length > 0 && (
            <span className="jb-chk-card__blocks-badge" title="关联进展记录块数量">
              <I.MessageOutlined /><span>{String(item.blocks.length)}</span></span>)}
          {timeText.length > 0 && <span className="jb-chk-card__time">{timeText}</span>}</div></div>
    );
  };

  return (
    <main className="jb-chat-stage jb-chk-stage" aria-label="工作清单工作台">
      <div className="jb-chk-board__inner" data-quadrant={viewMode === 'quadrant'}>
        <header className="jb-chk-board__header">
          <div className="jb-context-bar__bot">
            <I.CheckSquareOutlined className="jb-chk-context-bar__icon" />
            <span className="jb-context-bar__bot-name">{STATUS_TITLES[s.statusFilter]}</span>
            <span className="jb-mono-chip">{String(visibleCount)} / {String(s.items.length)}</span>
            {s.selectedTags.length > 1 && (
              <button type="button" className="jb-tag-mode-btn" data-mode={s.tagMatchMode}
                title="点击切换标签「且 / 或」组合逻辑" onClick={s.toggleTagMatchMode}>
                {s.tagMatchMode === 'or' ? '或' : '且'}</button>)}
            {s.selectedTags.map((tag) => (
              <Tag key={tag} color="cyan" closable className="jb-chk-active-filter-tag"
                onClose={(ev) => { ev.preventDefault(); s.toggleTagFilter({ tag }); }}>#{tag}</Tag>
            ))}</div>
          <div className="jb-context-bar__actions">
            <div className="jb-chk-view-switch" role="group" aria-label="切换任务视图模式">
              <button type="button" className="jb-chk-view-switch__btn" data-active={viewMode === 'quadrant'}
                onClick={() => setViewMode('quadrant')}><I.BorderOuterOutlined /><span>四象限</span></button>
              <button type="button" className="jb-chk-view-switch__btn" data-active={viewMode === 'grid'}
                onClick={() => setViewMode('grid')}><I.AppstoreOutlined /><span>卡片墙</span></button>
              <button type="button" className="jb-chk-view-switch__btn" data-active={viewMode === 'tree'}
                onClick={() => setViewMode('tree')}><I.ApartmentOutlined /><span>树形列表</span></button></div>
            <Button type="primary" size="small" icon={<I.PlusOutlined />}
              onClick={() => setCreateModalOpen(true)}>新建任务</Button>
            <Button size="small" icon={<I.ReloadOutlined />} loading={s.loading}
              onClick={() => void s.loadItems({ silent: false })}>刷新</Button></div></header>

        <div className="jb-chk-custom-cards-wrap">
          <CustomTagCardsBar prefKey="checklistCustomCards" activeTags={s.selectedTags} activeTagMode={s.tagMatchMode}
            availableTags={allTagNames}
            onApplyFilter={({ tags, tagMode }) => s.applyTagFilter({ tags, tagMode })} /></div>

        <section className="jb-chk-quickbar" aria-label="快速创建任务栏">
          <div className="jb-chk-quickbar__row">
            <Input value={quickInput} disabled={quickCreating} aria-label="单行快速创建任务"
              prefix={<I.PlusOutlined className="jb-chk-quickbar__plus" />}
              placeholder="快速创建任务，输入 #标签 自动归类（例如：完善文档 #架构 #核心），回车提交…"
              onChange={(ev) => setQuickInput(ev.target.value)} onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) void handleQuickCreate();
              }} />
            <Button type="primary" loading={quickCreating} disabled={quickInput.trim().length === 0}
              onClick={() => void handleQuickCreate()}>快建</Button></div>
          <div className="jb-chk-quickbar__preview" data-empty={parsedQuick.tags.length === 0}>
              <span className="jb-chk-quickbar__preview-label">将自动附加标签：</span>
              {parsedQuick.tags.map((t) => (
                <span key={t} className="jb-chk-card-tag jb-chk-card-tag--preview">#{t}</span>
              ))}</div></section>

        {s.errorMessage.length > 0 && (
          <div className="jb-chk-error-wrap">
            <Alert type="error" showIcon closable message={s.errorMessage} onClose={s.clearError}
              action={<Button size="small" onClick={() => void s.loadItems({ silent: false })}>重试</Button>} /></div>)}
        {s.loading && s.items.length === 0 && (
          <div className="jb-chk-empty-state"><Spin /><span>正在加载工作清单任务…</span></div>)}
        {!s.loading && s.items.length === 0 && (
          <div className="jb-chk-empty-state">
            <I.InboxOutlined className="jb-chk-empty-state__icon" />
            <div className="jb-chk-empty-state__title">工作清单还是空的</div>
            <div className="jb-chk-empty-state__desc">
              在上方输入框键入标题并回车即可快建任务，输入 #标签 会自动聚合到左侧筛选云。</div>
            <Button type="primary" size="small" icon={<I.PlusOutlined />}
              onClick={() => setCreateModalOpen(true)}>新建第一条任务</Button></div>)}
        {!s.loading && s.items.length > 0 && visibleCount === 0 && (
          <div className="jb-chk-empty-state">
            <I.SearchOutlined className="jb-chk-empty-state__icon" />
            <div className="jb-chk-empty-state__title">当前筛选条件下没有匹配的任务</div>
            <div className="jb-chk-empty-state__desc">
              可以放宽关键词、调整标签组合条件，或切换到「全部任务」查看已完成事项。</div>
            <Button size="small" icon={<I.ClearOutlined />} onClick={s.clearAllFilters}>清空筛选</Button></div>)}

        {viewMode === 'quadrant' && directMatches.length > 0 && (
          <ChecklistQuadrantView
            items={directMatches}
            togglingId={togglingId}
            selectedItemId={s.selectedItemId}
            onToggleDone={handleToggleDone}
          />
        )}

        {viewMode === 'grid' && gridItems.length > 0 && (
          <div className="jb-chk-grid" role="list" aria-label="任务卡片墙">
            {gridItems.map((item) => {
              const preview = extractMarkdownPreview({ markdownText: item.content, maxLength: 140 });
              const subs = directChildrenById.get(item.id) ?? [];
              const stats = statsById.get(item.id);
              let parentTitle = '';
              if (item.parentId !== null) parentTitle = itemById.get(item.parentId)?.title ?? '';
              return (
                <article key={item.id} role="listitem" className="jb-chk-grid-card" data-done={item.done}
                  data-active={item.id === s.selectedItemId} onClick={() => s.selectItem({ itemId: item.id })}>
                  <div className="jb-chk-grid-card__top">
                    {renderCheck(item)}
                    <div className="jb-chk-grid-card__heading">
                      <div className="jb-chk-card__title">{item.title}</div>
                      {parentTitle.length > 0 && <div className="jb-chk-grid-card__parent">↳ {parentTitle}</div>}</div>
                    {renderAddSub(item.id)}</div>
                  {preview.length > 0 && <div className="jb-chk-grid-card__preview">{preview}</div>}
                  {subs.length > 0 && (
                    <div className="jb-chk-grid-card__sublist" aria-label="直属子任务预览">
                      {subs.slice(0, 2).map((sub) => (
                        <div key={sub.id} className="jb-chk-grid-card__subitem" data-done={sub.done}>
                          <span className="jb-chk-grid-card__subdot" aria-hidden="true">
                            {sub.done && <I.CheckOutlined />}</span>
                          <span className="jb-chk-grid-card__subtitle">{sub.title}</span></div>
                      ))}
                      {subs.length > 2 && (
                        <div className="jb-chk-grid-card__submore">还有 {String(subs.length - 2)} 项子任务…</div>)}</div>)}
                  {renderFooter(item, stats?.subtaskTotal ?? 0, stats?.subtaskDone ?? 0, 4)}</article>
              );
            })}</div>)}

        {viewMode === 'tree' && treeRows.length > 0 && (
          <div className="jb-chk-card-list" role="list" aria-label="父子树形任务列表">
            {treeRows.map((row) => {
              const { item } = row;
              const preview = extractMarkdownPreview({ markdownText: item.content });
              const vDepth = Math.min(row.depth, MAX_VISUAL_INDENT);
              const guides = row.guideContinues.slice(0, Math.max(0, vDepth - 1));
              const collapseLabel = row.isCollapsed ? '展开子任务' : '折叠子任务';
              return (
                <div key={item.id} role="listitem" className="jb-chk-tree-row">
                  {vDepth > 0 && (
                    <span className="jb-chk-tree-row__guides" aria-hidden="true">
                      {guides.map((c, idx) => {
                        let gCls = 'jb-chk-tree-row__guide-col';
                        if (c) gCls += ' has-line';
                        return <span key={String(idx)} className={gCls} />;
                      })}
                      <span className="jb-chk-tree-row__elbow" data-last={row.isLastChild} /></span>)}
                  <article className="jb-chk-card" data-active={item.id === s.selectedItemId} data-done={item.done}
                    data-child={vDepth > 0} data-context-only={!row.isDirectMatch}
                    onClick={() => s.selectItem({ itemId: item.id })}>
                    <div className="jb-chk-card__lead">
                      {row.hasChildren && (
                        <button type="button" className="jb-chk-card__collapse" aria-expanded={!row.isCollapsed}
                          aria-label={collapseLabel} title={collapseLabel}
                          onClick={(ev) => handleToggleCollapse(ev, item.id)}>
                          {row.isCollapsed && <I.CaretRightOutlined />}
                          {!row.isCollapsed && <I.CaretDownOutlined />}</button>)}
                      {renderCheck(item)}</div>
                    <div className="jb-chk-card__body">
                      <div className="jb-chk-card__title-row">
                        <div className="jb-chk-card__title">{item.title}</div>{renderAddSub(item.id)}</div>
                      {preview.length > 0 && <div className="jb-chk-card__preview">{preview}</div>}
                      {renderFooter(item, row.stats.subtaskTotal, row.stats.subtaskDone)}</div></article></div>
              );
            })}</div>)}</div>
      <ChecklistCreateModal open={createModalOpen} onClose={() => setCreateModalOpen(false)} /></main>
  );
}


// ======================================= 4. 工作清单主视图容器组件 =======================================

/** 渲染工作清单原生三栏可拖宽工作台视图。挂载方：web/App.tsx。 */
export function ChecklistView(props: ChecklistViewProps): JSX.Element {
  const compact = useCompactSidebar();
  const resize = usePaneResize({
    storageKey: CHECKLIST_SIDEBAR_KEY, defaultWidth: DEFAULT_SIDEBAR_WIDTH,
    minWidth: MIN_SIDEBAR_WIDTH, getMaxWidth: () => MAX_SIDEBAR_WIDTH, edge: 'right',
  });
  const { items, selectedItemId, loadItems } = useChecklistStore();
  useChecklistNavigation();
  useEffect(() => { void loadItems({ silent: useChecklistStore.getState().lastLoadedAt > 0 }); }, [loadItems]);

  const selectedItem = useMemo(() => items.find((it) => it.id === selectedItemId), [items, selectedItemId]);
  let sidebarClass = 'jb-sidebar jb-chk-sidebar';
  if (resize.isResizing) sidebarClass += ' is-resizing';

  return (
    <div className="jb-workspace jb-chk-workspace">
      {!compact && <aside className={sidebarClass} style={{ width: resize.width, flexBasis: resize.width }}
        aria-label="工作清单筛选侧边栏">
        <ChecklistSidebar />
        <div {...buildPaneResizerProps(resize, 'right', '拖动调整工作清单筛选栏宽度（双击恢复默认）')} /></aside>}
      {compact && <Drawer title="工作清单筛选" placement="left" size={280} open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}>
        <ChecklistSidebar onAfterSelectFilter={props.onCloseMobileSidebar} /></Drawer>}
      {selectedItem === undefined && <ChecklistBoard />}
      {selectedItem !== undefined && <ChecklistDetailPane key={selectedItem.id} item={selectedItem} />}</div>
  );
}
