/**
 * 积木 AI 「工作清单 / 工作台」任务进展 / 记录块列表与按需折叠追加组件（ChecklistBlockList）：
 * 1. 默认收起追加输入框，顶部单行展示「进展记录 (N)」与右侧「+ 添加记录块」切换按钮；
 * 2. 点击「+ 添加记录块」按需展开紧凑版 TipTap RichTextEditor，追加成功后自动收起；
 * 3. 紧凑渲染已有记录块列表（区分「人工 / AI」署名徽章、支持行内编辑与删除）；
 * 4. 挂载方：ChecklistDetailPane.tsx、MobileChecklistDetailPage.tsx。
 */
import {
  DeleteOutlined, EditOutlined, MessageOutlined, RobotOutlined, SaveOutlined, SendOutlined, UserOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Popconfirm, Tag } from 'antd';
import { useEffect, useState, type JSX } from 'react';
import { MarkdownBody } from '../../shared/MarkdownBody.tsx';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import { useChecklistStore } from '../../stores/ChecklistStore.ts';
import { useUiStore } from '../../stores/UiStore.ts';
import type { ChecklistItem } from '../../types/DomainTypes.ts';
import { extractErrorMessage, formatRelativeTimeLabel } from '../../utils/CommonUtils.ts';


// ======================================= 1. 属性契约 =======================================

/** 进展记录块区组件属性契约。 */
export interface ChecklistBlockListProps {
  readonly item: ChecklistItem;    /** 当前右侧详情面板正在查看的任务对象 */
}


// ======================================= 2. 进展记录块列表与按需折叠追加组件 =======================================

/** 渲染单条任务底部的「进展 / 记录块」时间列表与 TipTap 富文本追加框。 */
export function ChecklistBlockList(props: ChecklistBlockListProps): JSX.Element {
  // 1. 订阅用户署名与清单 Store，维护追加框开关与行内编辑草稿
  const { message: antdMsg } = App.useApp();
  const authMe = useUiStore((s) => s.authMe);
  const { addBlock, updateBlock, deleteBlock } = useChecklistStore();

  const [composerOpen, setComposerOpen] = useState(false);
  const [newContent, setNewContent] = useState('');
  const [adding, setAdding] = useState(false);
  const [edit, setEdit] = useState({ id: '', title: '', content: '', saving: false });

  // 切换任务时收起追加框并重置草稿与行内编辑态，防止跨任务串稿
  useEffect(() => {
    setComposerOpen(false);
    setNewContent('');
    setEdit({ id: '', title: '', content: '', saving: false });
  }, [props.item.id]);

  const rawName = authMe?.user.displayName.trim() ?? '';
  const humanAuthor = rawName.length > 0 ? rawName : '我';


  // 2. 追加、行内保存与删除进展记录块处理器
  /** 提交底部快速追加的新进展记录块。 */
  const handleAppend = async (): Promise<void> => {
    const clean = newContent.trim();
    if (clean.length === 0 || adding) return;
    setAdding(true);
    try {
      await addBlock({
        itemId: props.item.id, type: 'markdown', author: humanAuthor, authorRole: 'human', content: clean,
      });
      setNewContent(''); setComposerOpen(false); void antdMsg.success('已追加进展记录');
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally { setAdding(false); }
  };

  /** 保存正在行内编辑的记录块标题与正文修改。 */
  const handleSaveEdit = async (): Promise<void> => {
    const clean = edit.content.trim();
    if (edit.id.length === 0 || edit.saving) return;
    if (clean.length === 0) { void antdMsg.warning('记录块正文不能为空'); return; }
    setEdit((p) => ({ ...p, saving: true }));
    try {
      await updateBlock({ itemId: props.item.id, blockId: edit.id, title: edit.title.trim(), content: clean });
      setEdit((current) => {
        if (current.id !== edit.id) return current;
        if (current.title !== edit.title || current.content !== edit.content) return { ...current, saving: false };
        return { id: '', title: '', content: '', saving: false };
      });
      void antdMsg.success('已保存进展记录修改');
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err }));
      setEdit((p) => p.id === edit.id ? { ...p, saving: false } : p);
    }
  };

  /** 删除指定进展记录块。 */
  const handleDelete = async (blockId: string): Promise<void> => {
    try {
      await deleteBlock({ itemId: props.item.id, blockId });
      if (edit.id === blockId) setEdit({ id: '', title: '', content: '', saving: false });
      void antdMsg.success('已删除该条进展记录');
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
  };


  // 3. 渲染按需展开的富文本追加框与历史进展记录卡片流
  return (
    <section className="jb-chk-blocks" aria-label="任务进展与记录块区域">
      <div className="jb-chk-detail-section-head">
        <span className="jb-chk-detail-section-head__title">
          <MessageOutlined /><span>进展记录 ({String(props.item.blocks.length)})</span>
        </span>
        <Button size="small" type={composerOpen ? 'text' : 'default'} className="jb-chk-blocks__add-btn"
          aria-expanded={composerOpen} onClick={() => setComposerOpen((prev) => !prev)}>
          {composerOpen ? '收起' : '+ 添加记录块'}
        </Button>
      </div>

      {composerOpen && (
        <div className="jb-chk-block-composer">
          <RichTextEditor compact disabled={adding} value={newContent} minHeightPx={80}
            ariaLabel="快速追加进展记录富文本输入框"
            placeholder="快速追加进展、截图或附件（Ctrl+V 贴图，拖拽传附件，Ctrl+Enter 提交）…"
            onChange={setNewContent} onSubmitShortcut={() => void handleAppend()} />
          <div className="jb-chk-block-composer__foot">
            <span className="jb-chk-block-composer__hint">署名：{humanAuthor} · Ctrl+Enter 追加</span>
            <div className="jb-chk-block-composer__actions">
              <Button size="small" disabled={adding} onClick={() => setComposerOpen(false)}>取消</Button>
              <Button type="primary" size="small" loading={adding} disabled={newContent.trim().length === 0}
                icon={<SendOutlined />} onClick={() => void handleAppend()}>追加记录</Button>
            </div>
          </div>
        </div>
      )}

      {props.item.blocks.length > 0 && (
        <div className="jb-chk-blocks__list">
          {props.item.blocks.map((block) => {
            const isEd = edit.id === block.id;
            const isAi = block.authorRole === 'ai';
            const timeText = formatRelativeTimeLabel({ timestamp: block.updatedAt });
            const roleIcon = isAi ? <RobotOutlined /> : <UserOutlined />;
            const roleColor = isAi ? 'cyan' : 'blue';
            const onStart = (): void => {
              if (edit.saving) return;
              setEdit({ id: block.id, title: block.title, content: block.content, saving: false });
            };
            return (
              <div key={block.id} className="jb-chk-block-card" data-role={block.authorRole}>
                <div className="jb-chk-block-card__head">
                  <div className="jb-chk-block-card__author">
                    <Tag color={roleColor} icon={roleIcon} className="jb-chk-block-card__role-tag">
                      {isAi ? 'AI' : '人工'}
                    </Tag>
                    <span className="jb-chk-block-card__name">{block.author}</span>
                    {block.title.trim().length > 0 && <span className="jb-chk-block-card__title">{block.title}</span>}
                  </div>
                  <div className="jb-chk-block-card__ops">
                    {timeText.length > 0 && <span className="jb-chk-block-card__time">{timeText}</span>}
                    {!isAi && !isEd && (
                      <>
                        <Button disabled={edit.saving}
                          type="text" size="small" icon={<EditOutlined />} aria-label="编辑此条进展记录" onClick={onStart}
                        />
                        <Popconfirm
                          title="确定删除这条进展记录吗？" okText="删除" cancelText="取消"
                          okButtonProps={{ danger: true }} onConfirm={() => void handleDelete(block.id)}
                        >
                          <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label="删除此条进展记录" />
                        </Popconfirm>
                      </>
                    )}
                  </div>
                </div>
                {isEd && (
                    <div className="jb-chk-block-card__editor">
                      <Input size="small" disabled={edit.saving} value={edit.title} placeholder="可选小标题…"
                        onChange={(ev) => setEdit((p) => ({ ...p, title: ev.target.value }))} />
                      <RichTextEditor compact disabled={edit.saving} value={edit.content} minHeightPx={96}
                        ariaLabel="编辑进展记录内容" placeholder="编辑进展记录（支持贴图与拖入附件，Ctrl+Enter 保存）…"
                        onChange={(val) => setEdit((p) => ({ ...p, content: val }))}
                        onSubmitShortcut={() => void handleSaveEdit()} />
                      <div className="jb-chk-block-card__editor-actions">
                        <Button size="small" disabled={edit.saving}
                          onClick={() => setEdit((p) => ({ ...p, id: '' }))}>取消</Button>
                        <Button type="primary" size="small" loading={edit.saving} icon={<SaveOutlined />}
                          onClick={() => void handleSaveEdit()}>保存</Button>
                      </div>
                    </div>
                )}
                {!isEd && (
                  <div className="jb-chk-block-card__content"><MarkdownBody markdownText={block.content} /></div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
