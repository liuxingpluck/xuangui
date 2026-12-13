/**
 * 积木 AI 「工作清单 / 工作台」右侧任务详情极简编辑面板组件（ChecklistDetailPane）：
 * 1. 顶部保留返回卡片、父任务面包屑跳转与「升为根任务」、标题直改、完成切换、复制 ID/链接、删除与关闭；
 * 2. 标题正下方嵌入单行标签条（支持行内增删标签），主体直出全高 TipTap Markdown 编辑器（失焦与 1.2s 自动保存）；
 * 3. 底部嵌入直属子任务管理区（ChecklistSubtaskSection）与进展记录块（ChecklistBlockList）；
 * 4. 挂载方：web/plugins/checklist/ChecklistView.tsx。
 */
import {
  ArrowLeftOutlined, CheckCircleOutlined, ClockCircleOutlined, CloseOutlined, CopyOutlined, DeleteOutlined,
  LinkOutlined, SaveOutlined, TagOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Popconfirm, Tag } from 'antd';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import { useChecklistStore } from '../../stores/ChecklistStore.ts';
import type { ChecklistItem } from '../../types/DomainTypes.ts';
import {
  buildChecklistItemUrl, copyTextSafe, extractErrorMessage, formatRelativeTimeLabel, normalizeTagList,
} from '../../utils/CommonUtils.ts';
import { ChecklistBlockList } from './ChecklistBlockList.tsx';
import { ChecklistParentBreadcrumb, ChecklistSubtaskSection } from './ChecklistSubtaskSection.tsx';

//==========================================================
// 1. 常量与属性契约
//==========================================================

/** 任务正文停手防抖自动保存延迟（1.2 秒）。 */
const CONTENT_AUTOSAVE_DEBOUNCE_MS = 1_200;

/** 右侧详情编辑面板组件属性契约。 */
export interface ChecklistDetailPaneProps {
  readonly item: ChecklistItem;    /** 当前选中并展示的任务条目对象 */
}


//==========================================================
// 2. 右侧任务详情极简编辑主面板
//==========================================================

/** 渲染工作清单右侧任务详情编辑面板。 */
export function ChecklistDetailPane(props: ChecklistDetailPaneProps): JSX.Element {
  // 1. 订阅清单动作、本地草稿态与防切篇串写快照引用
  const { message: antdMsg } = App.useApp();
  const { updateItem, toggleItemDone, deleteItem, closeDetail } = useChecklistStore();
  const { item } = props;

  const [titleDraft, setTitleDraft] = useState(item.title);
  const [contentDraft, setContentDraft] = useState(item.content);
  const [tagDraft, setTagDraft] = useState('');
  const [savingContent, setSavingContent] = useState(false);
  const [mutatingHeader, setMutatingHeader] = useState(false);

  // 聚合自动保存定时器、并发锁、删除保护与最新草稿/基线快照引用，防止切任务或卸载时串写
  const ref = useRef({
    id: item.id, savedContent: item.content, titleDraft: item.title, contentDraft: item.content,
    syncedId: item.id, syncedTitle: item.title, syncedContent: item.content,
    timer: undefined as number | undefined, savingLock: false, needsResave: false, deletedId: '',
  });
  Object.assign(ref.current, { id: item.id, savedContent: item.content, titleDraft, contentDraft });

  const clearTimer = (): void => {
    if (ref.current.timer !== undefined) { window.clearTimeout(ref.current.timer); ref.current.timer = undefined; }
  };


  // 2. 切换任务/远端刷新同步草稿，并在离开与卸载前兜底落盘脏正文
  useEffect(() => {
    const r = ref.current;
    if (r.syncedId !== item.id) {
      clearTimer();
      if (r.syncedId.length > 0 && r.deletedId !== r.syncedId && r.contentDraft !== r.syncedContent) {
        void updateItem({ id: r.syncedId, content: r.contentDraft }).catch(() => undefined);
      }
      r.needsResave = false;
      setTitleDraft(item.title); setContentDraft(item.content); setTagDraft('');
    } else {
      if (item.title !== r.syncedTitle && (r.titleDraft === r.syncedTitle || r.titleDraft.trim() === item.title)) {
        setTitleDraft(item.title);
      }
      if (item.content !== r.syncedContent && (r.contentDraft === r.syncedContent || r.contentDraft === item.content)) {
        setContentDraft(item.content);
      }
    }
    Object.assign(r, { syncedId: item.id, syncedTitle: item.title, syncedContent: item.content });
  }, [item.id, item.title, item.content, updateItem]);

  useEffect(() => () => {
    clearTimer();
    const r = ref.current;
    if (r.deletedId !== r.id && !r.savingLock && r.contentDraft !== r.savedContent) {
      void updateItem({ id: r.id, content: r.contentDraft }).catch(() => undefined);
    }
  }, [updateItem]);


  // 3. 标题直改、状态切换、删除、标签维护、正文防抖保存与链接复制处理器
  const hasUnsaved = contentDraft !== item.content;

  /** 提交行内任务标题修改（为空自动回滚原值）。 */
  const handleCommitTitle = async (): Promise<void> => {
    const clean = titleDraft.trim();
    if (clean.length === 0) { setTitleDraft(item.title); return; }
    if (clean === item.title) { if (titleDraft !== clean) setTitleDraft(clean); return; }
    try { await updateItem({ id: item.id, title: clean }); void antdMsg.success('已更新任务标题'); }
    catch (err: unknown) { setTitleDraft(item.title); void antdMsg.error(extractErrorMessage({ err })); }
  };

  /** 执行顶栏完成状态切换或删除任务动作（加锁防连点）。 */
  const runHeaderAction = async (isDelete: boolean): Promise<void> => {
    if (mutatingHeader) return;
    setMutatingHeader(true);
    if (isDelete) ref.current.deletedId = item.id;
    try {
      if (isDelete) { await deleteItem({ id: item.id }); void antdMsg.success('已删除该条任务'); }
      else await toggleItemDone({ id: item.id, done: !item.done });
    } catch (err: unknown) {
      if (isDelete) ref.current.deletedId = '';
      void antdMsg.error(extractErrorMessage({ err }));
    } finally { setMutatingHeader(false); }
  };

  const updateTags = async (tags: readonly string[]): Promise<void> => {
    try { await updateItem({ id: item.id, tags }); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
  };

  const handleAddTag = async (): Promise<void> => {
    const incoming = normalizeTagList({ raw: tagDraft.split(/[\s,，;；]+/u) });
    setTagDraft('');
    if (incoming.length === 0) return;
    const merged = normalizeTagList({ raw: [...item.tags, ...incoming] });
    if (merged.length > item.tags.length) await updateTags(merged);
  };

  /** 保存任务正文草稿，若期间继续编辑则在完成后自动续存。 */
  const commitContent = useCallback(async (showToast: boolean): Promise<void> => {
    clearTimer();
    const r = ref.current;
    const { id: targetId, contentDraft: latestDraft } = r;
    if (latestDraft === r.savedContent) return;
    if (r.savingLock) { r.needsResave = true; return; }
    r.savingLock = true; setSavingContent(true);
    try {
      await updateItem({ id: targetId, content: latestDraft });
      if (showToast) void antdMsg.success('已保存任务正文');
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally {
      r.savingLock = false; setSavingContent(false);
      if (r.needsResave && r.deletedId !== r.id && r.contentDraft !== r.savedContent) {
        r.needsResave = false; void commitContent(false);
      }
    }
  }, [antdMsg, updateItem]);

  /** 正文变动时更新本地草稿并重置 1.2 秒防抖自动保存计时器。 */
  const handleContentChange = (nextMd: string): void => {
    setContentDraft(nextMd); ref.current.contentDraft = nextMd; clearTimer();
    if (nextMd === item.content) return;
    const scheduledId = item.id;
    ref.current.timer = window.setTimeout(() => {
      ref.current.timer = undefined;
      if (ref.current.id === scheduledId) void commitContent(false);
    }, CONTENT_AUTOSAVE_DEBOUNCE_MS);
  };

  const handleCopy = async (text: string, label: string): Promise<void> => {
    const ok = await copyTextSafe({ text });
    if (ok) void antdMsg.success(`已复制${label}`);
  };


  // 4. 派生保存徽章与顶栏按钮状态，渲染全高编辑器、子任务与进展记录区

  let saveLabel = '已自动保存'; let saveCls = 'jb-chk-detail__time';
  if (savingContent) { saveLabel = '保存中…'; saveCls = 'jb-chk-detail__save-status is-saving'; }
  else if (hasUnsaved) { saveLabel = '待保存'; saveCls = 'jb-chk-dirty-dot'; }

  const updatedText = formatRelativeTimeLabel({ timestamp: item.updatedAt });
  const statusIcon = item.done ? <ClockCircleOutlined /> : <CheckCircleOutlined />;
  const statusType = item.done ? 'default' : 'primary';
  const saveType = hasUnsaved ? 'primary' : 'default';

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

          <Input className="jb-chk-detail__title-input" value={titleDraft} placeholder="输入任务标题…" aria-label="任务标题"
            onChange={(ev) => setTitleDraft(ev.target.value)} onBlur={() => void handleCommitTitle()}
            onPressEnter={(ev) => ev.currentTarget.blur()} />
          <div className="jb-chk-detail__tags-inline" aria-label="任务标签管理">
            <TagOutlined className="jb-chk-detail__tags-icon" />
            {item.tags.map((tag) => (
              <Tag key={tag} color="blue" closable className="jb-chk-detail__tag-chip"
                onClose={(ev) => { ev.preventDefault(); void updateTags(item.tags.filter((e) => e !== tag)); }}>
                #{tag}
              </Tag>
            ))}
            <Input size="small" className="jb-chk-detail__tag-input" value={tagDraft} placeholder="+ 标签"
              aria-label="行内新增标签" onChange={(ev) => setTagDraft(ev.target.value)}
              onPressEnter={() => void handleAddTag()} />
          </div>
        </header>

        <div className="jb-chk-detail__scroll">
          <section className="jb-chk-detail__content-section" aria-label="任务正文全高富文本编辑器">
            <div className="jb-chk-detail__content-bar">
              <span className={saveCls}>{saveLabel}</span>
              <Button type={saveType} size="small" className="jb-chk-detail__save-btn" icon={<SaveOutlined />}
                loading={savingContent} disabled={!hasUnsaved} onClick={() => void commitContent(true)}>保存</Button>
            </div>
            <div className="jb-chk-detail__editor-wrap">
              <RichTextEditor value={contentDraft} minHeightPx={320} ariaLabel="任务正文富文本编辑器"
                placeholder="直接书写任务背景、步骤或验收要点（支持标题、列表、代码块、粘贴图片与拖入附件，停手自动保存）…"
                onChange={handleContentChange} onSubmitShortcut={() => void commitContent(true)}
                onBlur={() => {
                  if (ref.current.contentDraft !== ref.current.savedContent) void commitContent(false);
                }} />
            </div>
          </section>
          <ChecklistSubtaskSection item={item} />
          <ChecklistBlockList item={item} />
        </div>
      </div>
    </main>
  );
}
