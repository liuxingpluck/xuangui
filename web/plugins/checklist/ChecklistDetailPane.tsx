/**
 * 积木 AI 「工作清单 / 工作台」右侧任务详情极简编辑面板组件（ChecklistDetailPane）：
 * 1. 顶部保留返回卡片、父任务面包屑跳转与「升为根任务」、标题直改、完成切换、复制 ID/链接、删除与关闭；
 * 2. 标题正下方嵌入单行标签条（支持行内增删标签），主体直出全高 TipTap Markdown 编辑器（失焦与 1.2s 自动保存）；
 * 3. 底部嵌入直属子任务管理区（ChecklistSubtaskSection）与进展记录块（ChecklistBlockList）。
 */
import {
  ArrowLeftOutlined, CheckCircleOutlined, ClockCircleOutlined, CloseOutlined, CopyOutlined, DeleteOutlined,
  LinkOutlined, SaveOutlined, TagOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Popconfirm, Tag } from 'antd';
import { useState, type JSX } from 'react';
import { useDocAutosave } from '../../shared/AutosaveDocHook.ts';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import { useChecklistStore } from '../../stores/ChecklistStore.ts';
import type { ChecklistItem } from '../../types/DomainTypes.ts';
import {
  buildChecklistItemUrl, copyTextSafe, extractErrorMessage, formatRelativeTimeLabel,
} from '../../utils/CommonUtils.ts';
import { ChecklistBlockList } from './ChecklistBlockList.tsx';
import {
  buildTagsForQuadrant, CHECKLIST_QUADRANTS, resolveChecklistQuadrant,
} from './ChecklistQuadrantView.tsx';
import { ChecklistParentBreadcrumb, ChecklistSubtaskSection } from './ChecklistSubtaskSection.tsx';


// ======================================= 1. 属性契约与主面板 =======================================

export interface ChecklistDetailPaneProps { readonly item: ChecklistItem; }

/** 渲染工作清单右侧任务详情编辑面板。 */
export function ChecklistDetailPane(props: ChecklistDetailPaneProps): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { updateItem, toggleItemDone, deleteItem, closeDetail } = useChecklistStore();
  const { item } = props;
  const [mutatingHeader, setMutatingHeader] = useState(false);

  const doc = useDocAutosave({
    docId: item.id, enabled: true, title: item.title, body: item.content, meta: null, trimBody: false,
    bodyOkMsg: '已保存任务正文', bodyErrMsg: '保存任务正文失败',
    titleOkMsg: '已更新任务标题', titleErrMsg: '更新任务标题失败',
    onSaveBody: async (id, content) => { await updateItem({ id, content }); },
    onSaveTitle: async (id, title) => { await updateItem({ id, title }); },
  });

  const runHeaderAction = async (isDelete: boolean): Promise<void> => {
    if (mutatingHeader) return;
    setMutatingHeader(true);
    if (isDelete) doc.markDeleted(item.id);
    try {
      if (isDelete) { await deleteItem({ id: item.id }); void antdMsg.success('已删除该条任务'); }
      else await toggleItemDone({ id: item.id, done: !item.done });
    } catch (err: unknown) {
      if (isDelete) doc.clearDeleted(item.id);
      void antdMsg.error(extractErrorMessage({ err }));
    } finally { setMutatingHeader(false); }
  };

  const updateTags = async (tags: readonly string[]): Promise<void> => {
    try { await updateItem({ id: item.id, tags }); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
  };

  const handleCopy = async (text: string, label: string): Promise<void> => {
    const ok = await copyTextSafe({ text });
    if (ok) void antdMsg.success(`已复制${label}`);
  };

  let saveLabel = '已自动保存';
  let saveCls = 'jb-chk-detail__time';
  if (doc.savingBody) { saveLabel = '保存中…'; saveCls = 'jb-chk-detail__save-status is-saving'; }
  else if (doc.hasUnsavedBody) { saveLabel = '待保存'; saveCls = 'jb-chk-dirty-dot'; }

  const updatedText = formatRelativeTimeLabel({ timestamp: item.updatedAt });
  const statusIcon = item.done ? <ClockCircleOutlined /> : <CheckCircleOutlined />;
  const statusType = item.done ? 'default' : 'primary';
  const saveType = doc.hasUnsavedBody ? 'primary' : 'default';

  return (
    <main className="jb-chk-detail" aria-label="任务详情编辑工作台">
      <div className="jb-chk-detail__inner">
        <header className="jb-chk-detail__head">
          <div className="jb-chk-detail__nav-row">
            <Button size="small" icon={<ArrowLeftOutlined />} onClick={closeDetail}>返回任务卡片</Button>
            <ChecklistParentBreadcrumb item={item} />
          </div>
          <div className="jb-chk-detail__top-actions">
            <div className="jb-chk-detail__meta">
              <button
                type="button" className="jb-mono-chip jb-mono-chip--btn" title="点击复制任务编号"
                onClick={() => void handleCopy(item.id, '任务编号')}
              ><span>{item.id}</span><CopyOutlined /></button>
              {updatedText.length > 0 && <span className="jb-chk-detail__time">更新于 {updatedText}</span>}
            </div>
            <div className="jb-chk-detail__btns">
              <Button size="small" icon={<LinkOutlined />} title="复制当前任务的站内直达链接"
                onClick={() => void handleCopy(buildChecklistItemUrl(item.id), '任务直达链接')}>复制链接</Button>
              <Button size="small" type={statusType} ghost={!item.done} loading={mutatingHeader} icon={statusIcon}
                onClick={() => void runHeaderAction(false)}>{item.done ? '已完成' : '标记完成'}</Button>
              <Popconfirm title="确定删除这条任务吗？"
                description="删除后其关联进展记录块会一并移除，直属子任务将自动升为上级/根任务。" okText="确认删除"
                cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void runHeaderAction(true)}>
                <Button size="small" danger icon={<DeleteOutlined />} aria-label="删除任务" />
              </Popconfirm>
              <Button type="text" size="small" icon={<CloseOutlined />} aria-label="关闭详情面板" onClick={closeDetail} />
            </div>
          </div>

          <div className="jb-chk-detail__title-tags-row">
            <Input className="jb-chk-detail__title-input" value={doc.renderedTitle} maxLength={20}
              showCount={{ formatter: ({ count }) => `${String(count)}/20` }}
              placeholder="输入任务标题…" aria-label="任务标题"
              onChange={(ev) => doc.setTitleDraft(ev.target.value)}
              onBlur={() => void doc.commitTitle()} onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) ev.currentTarget.blur();
              }} />
            <div className="jb-chk-detail__tags-inline" aria-label="任务标签管理">
              <span className="jb-chk-detail-quads" role="group" aria-label="快捷切换四象限">
                {CHECKLIST_QUADRANTS.map((q) => {
                  const active = resolveChecklistQuadrant(item) === q.key;
                  return (
                    <button
                      key={q.key}
                      type="button"
                      className="jb-chk-detail-quad-btn"
                      data-tone={q.tone}
                      data-active={active}
                      title={`归入「${q.roman} ${q.title}」`}
                      onClick={() => void updateTags(buildTagsForQuadrant(item.tags, q.key))}
                    >
                      {q.shortLabel}
                    </button>
                  );
                })}
              </span>
              <TagOutlined className="jb-chk-detail__tags-icon" />
              <Input size="small" className="jb-chk-detail__tag-input" value={doc.tagDraft} placeholder="+ 标签"
                aria-label="行内新增标签" onChange={(ev) => doc.setTagDraft(ev.target.value)}
                onPressEnter={(ev) => {
                  if (!ev.nativeEvent.isComposing) void doc.addTags(item.tags, updateTags);
                }} />
              {item.tags.map((tag) => (
                <Tag key={tag} color="blue" closable className="jb-chk-detail__tag-chip"
                  onClose={(ev) => { ev.preventDefault(); void updateTags(item.tags.filter((e) => e !== tag)); }}>
                  #{tag}
                </Tag>
              ))}
            </div>
          </div>
        </header>

        <div className="jb-chk-detail__scroll">
          <section className="jb-chk-detail__content-section" aria-label="任务正文全高富文本编辑器">
            <div className="jb-chk-detail__content-bar">
              <span className={saveCls}>{saveLabel}</span>
              <Button type={saveType} size="small" className="jb-chk-detail__save-btn" icon={<SaveOutlined />}
                loading={doc.savingBody} disabled={!doc.hasUnsavedBody}
                onClick={() => void doc.commitBody(true)}>保存</Button>
            </div>
            <div className="jb-chk-detail__editor-wrap">
              <RichTextEditor key={item.id} value={doc.renderedBody} minHeightPx={320} ariaLabel="任务正文富文本编辑器"
                placeholder="直接书写任务背景、步骤或验收要点（支持标题、列表、代码块、粘贴图片与拖入附件，停手自动保存）…"
                onChange={doc.handleBodyChange} onBlur={doc.handleBodyBlur}
                onSubmitShortcut={() => void doc.commitBody(true)} />
            </div>
          </section>
          <ChecklistSubtaskSection item={item} />
          <ChecklistBlockList key={item.id} item={item} />
        </div>
      </div>
    </main>
  );
}
