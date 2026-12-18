/**
 * 积木 AI 独立手机端「工作清单」主视图、新建弹窗与全屏详情编辑页组件（`MobileChecklistView`）。
 * 1. 清单主视图：提供状态分段切换、标签过滤条、关键词检索、`#标签` 极速快建栏与父子树形任务列表。
 * 2. 新建与详情：`MobileChecklistCreateModal` 托管完整表单创建；`MobileChecklistDetailPage` 提供全屏右滑编辑/预览、祖先面包屑与进展块。
 * 3. 挂载方：`web/mobile/App.tsx`（`React.lazy` 独立分包），协同 `ChecklistStore` 与 `ChecklistTreeHelper`。
 */
import * as I from '@ant-design/icons';
import { Alert, App as AntdApp, Button, Input, Popconfirm, Segmented, Tag } from 'antd';
import { Fragment, useEffect, useMemo, useState, type JSX, type MouseEvent } from 'react';
import { ChecklistBlockList } from '../../../plugins/checklist/ChecklistBlockList.tsx';
import {
  buildParentTaskOptions, buildTagCloudCounts, extractMarkdownPreview, filterChecklistItems, parseQuickCreateInput,
} from '../../../plugins/checklist/ChecklistHelpers.ts';
import {
  buildChecklistQuadrants, CHECKLIST_QUADRANTS,
} from '../../../plugins/checklist/ChecklistQuadrantView.tsx';
import { ChecklistSubtaskSection } from '../../../plugins/checklist/ChecklistSubtaskSection.tsx';
import { buildChecklistTreeRows, getChecklistAncestors } from '../../../plugins/checklist/ChecklistTreeHelper.ts';
import { useDocAutosave } from '../../../shared/AutosaveDocHook.ts';
import { MarkdownBody } from '../../../shared/MarkdownBody.tsx';
import { RichTextEditor } from '../../../shared/RichTextEditor.tsx';
import { useChecklistNavigation, useChecklistStore } from '../../../stores/ChecklistStore.ts';
import type { ChecklistItem } from '../../../types/DomainTypes.ts';
import { formatRelativeTimeLabel, normalizeTagList } from '../../../utils/CommonUtils.ts';
import {
  copyWithToast, MobileCenterSpin, MobileEmptyState, MobileField, MobileFormModal, MobileFullDrawer, MobileSelect,
  MobileTreeGuides, onEv, runWithToast,
} from '../../shared/MobileSharedParts.tsx';


// ======================================= 新建任务表单弹窗与全屏右滑任务详情编辑页 =======================================

/** 渲染手机端「新建工作清单任务」完整表单弹窗。 */
function MobileChecklistCreateModal(p: { readonly open: boolean; readonly onClose: () => void }): JSX.Element {
  const { message: antdMsg } = AntdApp.useApp();
  const items = useChecklistStore((s) => s.items); const createItem = useChecklistStore((s) => s.createItem);
  const [form, setForm] = useState({ title: '', parentId: '', tagsRaw: '', content: '' });
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => { if (p.open) setForm({ title: '', parentId: '', tagsRaw: '', content: '' }); }, [p.open]);
  const parentOpts = useMemo(() => buildParentTaskOptions({ items, currentItemId: '' }), [items]);
  const patch = (next: Partial<typeof form>): void => setForm((prev) => ({ ...prev, ...next }));

  const handleSubmit = async (): Promise<void> => {
    const title = form.title.trim();
    if (!title) { void antdMsg.warning('请输入任务标题'); return; }
    const tags = normalizeTagList({ raw: form.tagsRaw.split(/[\s,，;；]+/u) });
    const created = await runWithToast(antdMsg, () => createItem({
      title, content: form.content.trim(), tags, done: false, parentId: form.parentId.trim() || null, openDetail: true,
    }), { ok: (c) => `已创建任务「${c.title}」`, fallback: '创建任务失败', setBusy: setSubmitting });
    if (created !== undefined) p.onClose();
  };

  return (
    <MobileFormModal title="新建清单任务" open={p.open} loading={submitting} okText="创建任务"
      onCancel={p.onClose} onOk={() => void handleSubmit()}>
      <MobileField label="任务标题（必填）"><Input placeholder="例如：补充移动端无障碍测试清单" value={form.title}
        onChange={onEv((title) => patch({ title }))} /></MobileField>
      <MobileField label="父任务归属（可选）"><MobileSelect searchable value={form.parentId} options={parentOpts}
        onChange={(parentId) => patch({ parentId })} /></MobileField>
      <MobileField label="标签（空格或逗号分隔，可选）"><Input placeholder="例如：移动端 优化 P1" value={form.tagsRaw}
        onChange={onEv((tagsRaw) => patch({ tagsRaw }))} /></MobileField>
      <MobileField label="详细说明（富文本 / 图片 / 附件）"><RichTextEditor compact minHeightPx={84} value={form.content}
        placeholder="填写验收标准、背景或上传参考截图…" onChange={(content) => patch({ content })} /></MobileField>
    </MobileFormModal>
  );
}

/** 渲染手机端工作清单全屏滑出任务详情编辑页。 */
function MobileChecklistDetailPage(p: { readonly item: ChecklistItem | undefined }): JSX.Element {
  // 1. 初始化清单详情本地编辑草稿、忙碌态与父任务/祖先链派生数据
  const { message: antdMsg } = AntdApp.useApp();
  const { items, updateItem, toggleItemDone, deleteItem, selectItem, closeDetail } = useChecklistStore();
  const { item } = p;
  const itemId = item?.id ?? ''; const itemTitle = item?.title ?? ''; const itemContent = item?.content ?? '';
  // 详情按任务 ID 挂载。共享自动保存队列只同步已确认且本地未改动的字段。
  const doc = useDocAutosave({
    docId: itemId, enabled: !!itemId, title: itemTitle, body: itemContent, meta: null, trimBody: false,
    titleOkMsg: '已更新任务标题', titleErrMsg: '更新任务标题失败',
    bodyOkMsg: '已保存任务正文', bodyErrMsg: '保存任务正文失败',
    onSaveBody: async (id, content) => { await updateItem({ id, content }); },
    onSaveTitle: async (id, title) => { await updateItem({ id, title }); },
  });
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const [busy, setBusy] = useState<'none' | 'header' | 'root'>('none');

  const parentOpts = useMemo(() => buildParentTaskOptions({ items, currentItemId: itemId }), [items, itemId]);
  const ancestors = useMemo(() => {
    if (!itemId) return [];
    return getChecklistAncestors({ items, targetId: itemId });
  }, [items, itemId]);
  if (item === undefined) return <MobileFullDrawer open={false} onClose={closeDetail} />;


  // 2. 封装标题失焦保存、标签追加、正文保存及顶部完成/删除操作
  const hasUnsaved = doc.hasUnsavedBody;
  const hasParentId = item.parentId !== null && item.parentId.trim().length > 0;
  const updatedText = formatRelativeTimeLabel({ timestamp: item.updatedAt });
  const getBusySetter = (k: 'header' | 'root') => (v: boolean): void => {
    if (v) setBusy(k); else setBusy('none');
  };
  const patchItem = (
    patch: { parentId?: string | null; tags?: readonly string[] }, ok?: string, busyKind?: 'root',
  ): Promise<unknown> => runWithToast(antdMsg, () => updateItem({ id: item.id, ...patch }), {
    ok, setBusy: busyKind ? getBusySetter(busyKind) : undefined,
  });

  const addTag = (): void => {
    void runWithToast(antdMsg, () => doc.addTags(item.tags, async (tags) => {
      await updateItem({ id: item.id, tags });
    }));
  };
  const removeItem = async (): Promise<void> => {
    doc.markDeleted(item.id);
    try {
      await deleteItem({ id: item.id });
    } catch (err: unknown) {
      doc.clearDeleted(item.id);
      throw err;
    }
  };
  const runHeader = (fn: () => Promise<unknown>, ok?: string): void => {
    if (busy !== 'header') void runWithToast(antdMsg, fn, { ok, setBusy: getBusySetter('header') });
  };
  const doneType = item.done ? 'default' : 'primary';
  const doneIcon = item.done ? <I.ClockCircleOutlined /> : <I.CheckCircleOutlined />;


  // 3. 渲染全屏滑出详情顶栏、面包屑、基础表单、正文编辑/预览区及子任务与进展块
  return (
    <MobileFullDrawer open onClose={closeDetail}>
      <div className="jb-m-chk-detail">
        <header className="jb-m-admin-drawer__head">
          <button type="button" className="jb-m-ws-back-btn" onClick={closeDetail}>
            <I.LeftOutlined /><span>清单</span></button>
          <button type="button" className="jb-mono-chip jb-mono-chip--btn"
            onClick={() => copyWithToast(antdMsg, item.id, '已复制任务编号')}>
            <span>{item.id.slice(0, 8)}…</span><I.CopyOutlined /></button>
          <div className="jb-m-chk-detail__head-btns">
            <Button size="small" type={doneType} ghost={!item.done} loading={busy === 'header'} icon={doneIcon}
              onClick={() => runHeader(() => toggleItemDone({ id: item.id, done: !item.done }))}>
              {item.done ? '已完成' : '标记完成'}</Button>
            <Popconfirm title="确定删除这条任务吗？" description="删除后进展记录块也会一并移除。" okText="删除"
              cancelText="取消" okButtonProps={{ danger: true }}
              onConfirm={() => runHeader(removeItem, '已删除该条任务')}>
              <Button size="small" danger icon={<I.DeleteOutlined />} aria-label="删除任务" /></Popconfirm>
          </div>
        </header>
        <div className="jb-m-chk-detail__body">
          {hasParentId && (
            <nav className="jb-m-chk-breadcrumb" aria-label="父任务路径面包屑">
              <div className="jb-m-chk-breadcrumb__trail">
                <span className="jb-m-chk-breadcrumb__label">上级：</span>
                {ancestors.length === 0 && <span className="jb-m-chk-breadcrumb__missing">原父任务已移除</span>}
                {ancestors.map((anc, idx) => (
                  <Fragment key={anc.id}>
                    {idx > 0 && <span className="jb-m-chk-breadcrumb__sep">›</span>}
                    <button type="button" className="jb-m-chk-breadcrumb__link"
                      onClick={() => selectItem({ itemId: anc.id })}>{anc.title}</button></Fragment>
                ))}</div>
              <Button size="small" loading={busy === 'root'} icon={<I.ArrowUpOutlined />} onClick={() => {
                if (item.parentId !== null && busy !== 'root') {
                  void patchItem({ parentId: null }, '已升为顶层根任务', 'root');
                }
              }}>升为根任务</Button></nav>
          )}
          <div className="jb-m-chk-detail__title-block">
            <Input className="jb-chk-detail__title-input" value={doc.renderedTitle} placeholder="输入任务标题…"
              onChange={onEv(doc.setTitleDraft)} onBlur={() => void doc.commitTitle()}
              onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) ev.currentTarget.blur(); }} />
            {updatedText && <div className="jb-m-chk-detail__time">更新于 {updatedText}</div>}</div>
          <MobileField label="父任务归属">
            <MobileSelect searchable value={item.parentId ?? ''} options={parentOpts} onChange={(v) => {
              const nextPid = v.trim() || null;
              if (nextPid !== item.parentId) void patchItem({ parentId: nextPid }, '已更新父任务归属');
            }} /></MobileField>
          <MobileField label="标签">
            <div className="jb-m-chk-tags-edit">
              {item.tags.map((tag) => (
                <Tag key={tag} closable color="cyan" onClose={(ev) => {
                  ev.preventDefault(); void patchItem({ tags: item.tags.filter((t) => t !== tag) });
                }}>#{tag}</Tag>
              ))}
              <div className="jb-m-chk-tags-add">
                <Input size="small" placeholder="新增标签，回车添加…" value={doc.tagDraft}
                  onChange={onEv(doc.setTagDraft)} onPressEnter={(ev) => {
                    if (!ev.nativeEvent.isComposing) addTag();
                  }} />
                <Button size="small" disabled={!doc.tagDraft.trim()} onClick={addTag}>添加</Button></div></div>
          </MobileField>
          <section className="jb-m-chk-content-sec" aria-label="任务详细正文">
            <div className="jb-chk-detail-section-head">
              <span className="jb-chk-detail-section-head__title"><I.FileMarkdownOutlined /><span>详细说明</span></span>
              <Segmented size="small" value={mode}
                options={[{ label: '编辑', value: 'edit' }, { label: '预览', value: 'preview' }]}
                onChange={(v) => { if (v === 'edit' || v === 'preview') setMode(v); }} /></div>
            {mode === 'edit' && (
              <div className="jb-m-chk-content-editor">
                <RichTextEditor key={itemId} value={doc.renderedBody} placeholder="编写需求说明、验收条件，或点击 📷/📎 传图挂附件…"
                  onChange={doc.handleBodyChange} onBlur={doc.handleBodyBlur} />
                <div className="jb-m-chk-content-editor__foot">
                  {hasUnsaved && <span className="jb-m-chk-unsaved">存在未保存修改</span>}
                  <Button type="primary" size="small" icon={<I.SaveOutlined />} loading={doc.savingBody}
                    disabled={!hasUnsaved} onClick={() => void doc.commitBody(true)}>保存正文</Button></div></div>
            )}
            {mode === 'preview' && (
              <div className="jb-m-chk-content-preview">
                {doc.renderedBody.trim() && <MarkdownBody markdownText={doc.renderedBody} />}
                {!doc.renderedBody.trim() && <div className="jb-empty-hint">暂无详细说明正文</div>}</div>
            )}
          </section>
          <ChecklistSubtaskSection item={item} /><ChecklistBlockList item={item} />
        </div>
      </div>
    </MobileFullDrawer>
  );
}


// ======================================= 手机端「工作清单」树形主界面（MobileChecklistView） =======================================

/** 渲染手机端「工作清单」树形主界面与全屏详情滑出编辑页。 */
export function MobileChecklistView(): JSX.Element {
  // 1. 订阅清单 Store，初始化快建草稿、折叠集合与就地子任务输入状态
  const { message: antdMsg } = AntdApp.useApp();
  const {
    items, selectedItemId, statusFilter, selectedTags, tagMatchMode, searchKeyword, loading, errorMessage,
    loadItems, clearError, selectItem, setStatusFilter, toggleTagFilter, setSearchKeyword,
    clearAllFilters, createItem, toggleItemDone,
  } = useChecklistStore();

  useChecklistNavigation();
  const [quickInput, setQuickInput] = useState(''); const [quickCreating, setQuickCreating] = useState(false);
  const [viewMode, setViewMode] = useState<'quadrant' | 'tree'>('quadrant');
  const [createOpen, setCreateOpen] = useState(false); const [togglingId, setTogglingId] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [sub, setSub] = useState({ parentId: '', draft: '', creating: false });
  useEffect(() => { if (items.length === 0) void loadItems({ silent: false }); }, [items.length, loadItems]);


  // 2. 派生待办计数、标签云与树形行列表，并绑定快建/勾选/子任务创建交互
  const todoCount = useMemo(() => items.filter((item) => !item.done).length, [items]);
  const tagCounts = useMemo(() => buildTagCloudCounts({ items }), [items]);
  const { treeRows, quadBuckets, noResults } = useMemo(() => {
    const filter = { items, statusFilter, selectedTags, tagMatchMode, searchKeyword };
    if (viewMode === 'tree') {
      const rows = buildChecklistTreeRows({ ...filter, collapsedIds });
      return { treeRows: rows, quadBuckets: undefined, noResults: rows.length === 0 };
    }
    const matched = filterChecklistItems(filter);
    const buckets = buildChecklistQuadrants(matched, new Set());
    return { treeRows: [], quadBuckets: buckets, noResults: matched.length === 0 };
  }, [items, statusFilter, selectedTags, tagMatchMode, searchKeyword, collapsedIds, viewMode]);
  const parsedQuick = useMemo(() => parseQuickCreateInput({ rawText: quickInput }), [quickInput]);
  const selectedItem = useMemo(() => items.find((it) => it.id === selectedItemId), [items, selectedItemId]);

  const updateCollapse = (id: string, mode: 'expand' | 'toggle'): void => {
    setCollapsedIds((prev) => {
      if (mode === 'expand' && !prev.has(id)) return prev;
      const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next;
    });
  };
  const handleQuickCreate = async (): Promise<void> => {
    const cleanRaw = quickInput.trim(); if (quickCreating || !cleanRaw) return;
    const parsed = parseQuickCreateInput({ rawText: cleanRaw });
    if (!parsed.title) { void antdMsg.warning('请输入任务标题，再通过 #标签 自动归类'); return; }
    const created = await runWithToast(antdMsg,
      () => createItem({ title: parsed.title, tags: parsed.tags, done: false }),
      { ok: (c) => `已创建任务「${c.title}」`, setBusy: setQuickCreating });
    if (created !== undefined) setQuickInput('');
  };
  const handleToggleDone = async (ev: MouseEvent<HTMLButtonElement>, item: ChecklistItem): Promise<void> => {
    ev.stopPropagation(); if (togglingId === item.id) return;
    await runWithToast(antdMsg, () => toggleItemDone({ id: item.id, done: !item.done }),
      { setBusy: (busy) => setTogglingId(busy ? item.id : '') });
  };
  const resetSub = (): void => setSub({ parentId: '', draft: '', creating: false });
  const openQuickSub = (parentId: string): void => {
    if (sub.parentId === parentId) { resetSub(); return; }
    updateCollapse(parentId, 'expand'); setSub({ parentId, draft: '', creating: false });
  };
  const submitQuickSub = async (parentId: string): Promise<void> => {
    const cleanTitle = sub.draft.trim(); if (!cleanTitle || sub.creating) return;
    let okTip = '已添加子任务';
    if (statusFilter === 'done') okTip = '已添加子任务（切换至「未完成」或「全部」即可查看）';
    const created = await runWithToast(antdMsg,
      () => createItem({ title: cleanTitle, parentId, done: false, openDetail: false }),
      { ok: okTip, fallback: '添加子任务失败', setBusy: (creating) => setSub((p) => ({ ...p, creating })) });
    if (created !== undefined) { updateCollapse(parentId, 'expand'); resetSub(); }
  };


  // 3. 渲染顶部筛选/快建栏、父子树形任务卡片列表、新建弹窗与全屏详情页
  return (
    <section className="jb-m-checklist-view" aria-label="手机端工作清单视图">
      <div className="jb-m-chk-filters">
        <div className="jb-m-chk-status-row">
          <Segmented block value={statusFilter} options={[
            { label: `未完成 (${String(todoCount)})`, value: 'todo' },
            { label: `全部 (${String(items.length)})`, value: 'all' },
            { label: `已完成 (${String(items.length - todoCount)})`, value: 'done' },
          ]} onChange={(v) => { if (v === 'todo' || v === 'all' || v === 'done') setStatusFilter({ status: v }); }} />
        </div>
        <div className="jb-m-chk-status-row">
          <Segmented block size="small" value={viewMode} options={[
            { label: '四象限视角', value: 'quadrant' },
            { label: '树形列表', value: 'tree' },
          ]} onChange={(v) => { if (v === 'quadrant' || v === 'tree') setViewMode(v); }} />
        </div>
        <div className="jb-m-chk-search-row">
          <Input allowClear prefix={<I.SearchOutlined />} placeholder="搜索标题、正文、#标签或进展…"
            value={searchKeyword} onChange={onEv((keyword) => setSearchKeyword({ keyword }))} />
          <Button type="primary" icon={<I.PlusOutlined />} onClick={() => setCreateOpen(true)}>新建</Button></div>
        {tagCounts.length > 0 && (
          <div className="jb-m-chk-tag-strip" role="group" aria-label="标签多选筛选">
            {tagCounts.map((tc) => {
              const active = selectedTags.includes(tc.tag);
              const cls = active ? 'jb-m-chk-tag-pill is-active' : 'jb-m-chk-tag-pill';
              return (
                <button key={tc.tag} type="button" className={cls} onClick={() => toggleTagFilter({ tag: tc.tag })}>
                  <span>#{tc.tag}</span><span className="jb-m-chk-tag-pill__cnt">{String(tc.count)}</span></button>
              );
            })}
            {(selectedTags.length > 0 || searchKeyword.trim().length > 0) && (
              <button type="button" className="jb-m-chk-tag-pill jb-m-chk-tag-pill--clear" onClick={clearAllFilters}>
                <I.ClearOutlined /><span>清空</span></button>
            )}</div>
        )}
        <div className="jb-m-chk-quickbar">
          <div className="jb-m-chk-quickbar__row">
            <Input value={quickInput} disabled={quickCreating} prefix={<I.PlusOutlined className="jb-icon-cyan" />}
              placeholder="快速添加：输入标题 #标签，回车即建…"
              onChange={onEv(setQuickInput)} onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) void handleQuickCreate();
              }} />
            <Button type="primary" ghost loading={quickCreating} disabled={!quickInput.trim()}
              onClick={() => void handleQuickCreate()}>快建</Button></div>
          <div className="jb-m-chk-quickbar__tags" data-empty={parsedQuick.tags.length === 0}>
            <span>识别标签：</span>
              {parsedQuick.tags.map((tag) => <Tag key={tag} color="cyan" className="jb-tag-tight">#{tag}</Tag>)}</div>
        </div>
      </div>
      {errorMessage && (
        <div className="jb-m-alert-wrap">
          <Alert type="error" showIcon closable message={errorMessage} onClose={clearError}
            action={<Button size="small" onClick={() => void loadItems({ silent: false })}>重试</Button>} /></div>
      )}
      <div className="jb-m-chk-list" role="list" aria-label="手机端树形任务卡片列表">
        {loading && items.length === 0 && <MobileCenterSpin text="正在加载工作清单任务…" />}
        {!loading && items.length === 0 && (
          <MobileEmptyState icon={<I.InboxOutlined className="jb-m-ws-empty__icon" />}
            text="工作清单还是空的，使用上方快建栏或「新建」按钮添加第一条任务。" />)}
        {!loading && items.length > 0 && noResults && (
          <MobileEmptyState icon={<I.SearchOutlined className="jb-m-ws-empty__icon" />} text="当前筛选条件下暂无匹配任务。"
            action={<Button size="small" icon={<I.ClearOutlined />} onClick={clearAllFilters}>恢复默认筛选</Button>} />)}
        {quadBuckets && !noResults && (
          <div className="jb-m-quad-list">
            {CHECKLIST_QUADRANTS.map((q) => {
              const bucket = quadBuckets[q.key];
              const list = [...bucket.todo, ...bucket.done];
              return (
                <section key={q.key} className="jb-m-quad-card" data-tone={q.tone}>
                  <div className="jb-m-quad-card__head">
                    <span className="jb-m-quad-badge" data-tone={q.tone}>{q.roman}</span>
                    <span className="jb-m-quad-title">{q.title}</span>
                    <span className="jb-mono-chip">{String(list.length)}</span>
                  </div>
                  {list.length === 0 && <div className="jb-empty-hint">暂无任务</div>}
                  {list.map(({ item, depth }) => (
                    <div key={item.id} className="jb-m-quad-row" data-done={item.done}
                      style={{ paddingInlineStart: Math.min(depth, 5) * 14 }}
                      onClick={() => selectItem({ itemId: item.id })}>
                      <button type="button" className="jb-m-chk-card__check" aria-pressed={item.done}
                        aria-label={item.done ? '重新标为未完成' : '标记为已完成'}
                        disabled={togglingId === item.id} onClick={(ev) => void handleToggleDone(ev, item)}>
                        <span className="jb-m-chk-card__check-circle">{item.done && <I.CheckOutlined />}</span>
                      </button>
                      <span className="jb-m-quad-row__title">{item.title}</span>
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
        )}
        {viewMode === 'tree' && treeRows.map((row) => {
          const { item } = row;
          const preview = extractMarkdownPreview({ markdownText: item.content });
          const timeText = formatRelativeTimeLabel({ timestamp: item.updatedAt });
          const allDone = row.stats.subtaskTotal > 0 && row.stats.subtaskDone >= row.stats.subtaskTotal;
          const cardCls = row.isDirectMatch ? 'jb-m-chk-card' : 'jb-m-chk-card is-context-only';
          const progCls = allDone ? 'jb-m-chk-progress is-all-done' : 'jb-m-chk-progress';
          const foldLabel = row.isCollapsed ? '展开子任务' : '折叠子任务';
          const foldIcon = row.isCollapsed ? <I.CaretRightOutlined /> : <I.CaretDownOutlined />;
          return (
            <div key={item.id} className="jb-m-chk-tree-node" data-depth={row.depth}>
              <div className="jb-m-chk-tree-row" role="listitem">
                {row.depth > 0 && (
                  <MobileTreeGuides id={item.id} wrapClass="jb-m-chk-tree-guides" slotClass="jb-m-chk-guide-slot"
                    elbowClass="jb-m-chk-guide-elbow" guideContinues={row.guideContinues}
                    isLastChild={row.isLastChild} />)}
                <article className={cardCls} data-done={item.done} onClick={() => selectItem({ itemId: item.id })}>
                  <button type="button" className="jb-m-chk-card__check" aria-pressed={item.done}
                    aria-label={item.done ? '重新标为未完成' : '标记为已完成'} disabled={togglingId === item.id}
                    onClick={(ev) => void handleToggleDone(ev, item)}>
                    <span className="jb-m-chk-card__check-circle">{item.done && <I.CheckOutlined />}</span></button>
                  <div className="jb-m-chk-card__content">
                    <div className="jb-m-chk-card__title-row">
                      {row.hasChildren && (
                        <button type="button" className="jb-m-chk-fold-btn" aria-expanded={!row.isCollapsed}
                          aria-label={foldLabel}
                          onClick={(ev) => { ev.stopPropagation(); updateCollapse(item.id, 'toggle'); }}>
                          {foldIcon}</button>)}
                      <div className="jb-m-chk-card__title">{item.title}</div>
                      {row.stats.subtaskTotal > 0 && (
                        <span className={progCls} title="已完成子任务 / 子任务总数">
                          {String(row.stats.subtaskDone)}/{String(row.stats.subtaskTotal)}</span>)}</div>
                    {preview && <div className="jb-m-chk-card__preview">{preview}</div>}
                    <div className="jb-m-chk-card__foot">
                      {row.depth > 3 && <span className="jb-mono-chip">L{String(row.depth + 1)}</span>}
                      {item.tags.map((tag) => <span key={tag} className="jb-m-chk-card__tag">#{tag}</span>)}
                      {item.blocks.length > 0 && <span className="jb-mono-chip">记录 {String(item.blocks.length)}</span>}
                      <button type="button" className="jb-m-chk-sub-add-btn"
                        onClick={(ev) => { ev.stopPropagation(); openQuickSub(item.id); }}>
                        <I.PlusOutlined /><span>子任务</span></button>
                      {timeText && <span className="jb-m-chk-card__time">{timeText}</span>}</div></div></article></div>
              {sub.parentId === item.id && (
                <div className="jb-m-chk-inline-sub" onClick={(ev) => ev.stopPropagation()}>
                  <Input size="small" autoFocus disabled={sub.creating} value={sub.draft}
                    placeholder={`为「${item.title}」添加子任务…`}
                    onChange={onEv((draft) => setSub((p) => ({ ...p, draft })))}
                    onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) void submitQuickSub(item.id);
              }} />
                  <Button size="small" type="primary" loading={sub.creating} disabled={!sub.draft.trim()}
                    onClick={() => void submitQuickSub(item.id)}>添加</Button>
                  <Button size="small" disabled={sub.creating} onClick={resetSub}>取消</Button></div>)}
            </div>
          );
        })}
      </div>
      <MobileChecklistCreateModal open={createOpen} onClose={() => setCreateOpen(false)} />
      <MobileChecklistDetailPage key={selectedItemId} item={selectedItem} />
    </section>
  );
}
export default MobileChecklistView;
