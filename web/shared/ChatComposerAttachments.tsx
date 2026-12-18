/**
 * 玄圭 AI 全站对话输入区共用附件挂载、@ 提及选人与极简单栏输入面板（`ChatComposerAttachments`）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as composerKeyHelper from './ComposerKeyHelper.ts';
import * as markdownBody from './MarkdownBody.tsx';


// ======================================= 属性契约与文件/提及解析辅助函数 =======================================

export interface MentionCandidateItem { readonly id: string; readonly label: string; readonly subtitle?: string; }
interface ChatComposerPanelProps {
  readonly scope: string;
  readonly uploadCounter: readonly [number, react.Dispatch<react.SetStateAction<number>>];
  readonly draft: string; readonly onChangeDraft: (nextText: string) => void;
  readonly attachments: readonly types.UploadedAttachment[];
  readonly onChangeAttachments: (
    updater: (prev: readonly types.UploadedAttachment[]) => readonly types.UploadedAttachment[],
  ) => void;
  readonly disabled: boolean; readonly sending?: boolean; readonly placeholder: string; readonly ariaLabel: string;
  readonly topControls?: react.ReactNode; readonly toolbarExtra?: react.ReactNode;
  readonly voiceSlot?: react.ReactNode; readonly hintText?: react.ReactNode;
  readonly compactBar?: boolean; readonly botId?: string; readonly workspaceId?: string;
  readonly mentionCandidates?: readonly MentionCandidateItem[];
  readonly autoSize?: { readonly minRows: number; readonly maxRows: number };
  readonly textAreaRef?: (el: HTMLTextAreaElement | null) => void; readonly onSubmit: () => void;
}
type MentionTrigger = { readonly start: number; readonly end: number; readonly query: string };

const DRAG_OVER_RESET_MS = 180;
const COMPOSER_CLICK_IGNORE =
  'button, a, input, textarea, [role="listbox"], .ant-select, .ant-select-dropdown,'
  + ' .jb-composer-attachments, .jb-reply-quote-bar';

function extractTransferFiles(transfer: DataTransfer | null): File[] {
  return transfer ? Array.from(transfer.files) : [];
}

function hasFileTransfer(dt: DataTransfer | null): dt is DataTransfer {
  return Boolean(dt && Array.from(dt.types).includes('Files'));
}

function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(?:^|\s)@([^\s@]{0,24})$/u.exec(before);
  const atIndex = match ? before.lastIndexOf('@') : -1;
  if (!match || atIndex < 0) return null;
  return { start: atIndex, end: safeCaret, query: match[1] ?? '' };
}

/** 将输入文本与待发送附件列表拼合为最终发送的 Markdown 消息正文。 */
export function mergeMessageWithAttachments(input: {
  readonly text: string; readonly attachments: readonly types.UploadedAttachment[];
}): string {
  const cleanText = input.text.trim();
  if (input.attachments.length === 0) return cleanText;
  const attBlock = input.attachments.map((att) => apiClient.formatAttachmentMarkdown({ attachment: att })).join('\n');
  return cleanText ? `${cleanText}\n\n${attBlock}` : attBlock;
}


// ======================================= 统一对话输入与附件挂载面板组件（ChatComposerPanel） =======================================

/** 渲染统一对话输入面板（支持无套框单栏样式、@ 提及选人、附件上传与语音输入）。 */
export function ChatComposerPanel(props: ChatComposerPanelProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [uploadCount, setUploadCount] = props.uploadCounter;
  const uploading = uploadCount > 0;
  const [dragOver, setDragOver] = react.useState(false);
  const [lightboxTarget, setLightboxTarget] = react.useState<attachmentLightbox.LightboxImageTarget | undefined>();
  const [mentionTrigger, setMentionTrigger] = react.useState<MentionTrigger | null>(null);
  const [mentionIdx, setMentionIdx] = react.useState(0);

  const fileInputRef = react.useRef<HTMLInputElement | null>(null);
  const innerTextAreaRef = react.useRef<HTMLTextAreaElement | null>(null);
  const dragTimerRef = react.useRef<number | undefined>(undefined);
  const mentionBlurTimerRef = react.useRef<number | undefined>(undefined);
  const activeScope = react.useRef<string | undefined>(props.scope);

  const clearDragOver = react.useCallback((): void => {
    if (dragTimerRef.current !== undefined) {
      window.clearTimeout(dragTimerRef.current);
      dragTimerRef.current = undefined;
    }
    setDragOver(false);
  }, []);

  react.useLayoutEffect(() => {
    activeScope.current = props.scope;
    clearDragOver();
    setLightboxTarget(undefined);
    setMentionTrigger(null);
    return () => {
      activeScope.current = undefined;
      if (dragTimerRef.current !== undefined) {
        window.clearTimeout(dragTimerRef.current);
        dragTimerRef.current = undefined;
      }
      window.clearTimeout(mentionBlurTimerRef.current);
    };
  }, [props.scope, clearDragOver]);

  react.useEffect(() => {
    if (!dragOver) return undefined;
    window.addEventListener('dragend', clearDragOver);
    window.addEventListener('drop', clearDragOver);
    window.addEventListener('blur', clearDragOver);
    return () => {
      window.removeEventListener('dragend', clearDragOver);
      window.removeEventListener('drop', clearDragOver);
      window.removeEventListener('blur', clearDragOver);
    };
  }, [dragOver, clearDragOver]);

  const filteredMentions = react.useMemo((): readonly MentionCandidateItem[] => {
    const list = props.mentionCandidates ?? [];
    if (!mentionTrigger || list.length === 0) return [];
    const q = mentionTrigger.query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((i) => i.label.toLowerCase().includes(q) || i.id.toLowerCase().includes(q));
  }, [mentionTrigger, props.mentionCandidates]);
  const mentionOpen = mentionTrigger !== null && filteredMentions.length > 0;

  const insertMentionItem = react.useCallback((item: MentionCandidateItem): void => {
    if (props.disabled || !mentionTrigger) return;
    if (mentionBlurTimerRef.current !== undefined) {
      window.clearTimeout(mentionBlurTimerRef.current);
      mentionBlurTimerRef.current = undefined;
    }
    const prefix = props.draft.slice(0, mentionTrigger.start);
    const inserted = `@${item.label} `;
    const nextCaret = prefix.length + inserted.length;
    props.onChangeDraft(`${prefix}${inserted}${props.draft.slice(mentionTrigger.end)}`);
    setMentionTrigger(null);
    setMentionIdx(0);
    window.requestAnimationFrame(() => {
      if (activeScope.current !== props.scope) return;
      const el = innerTextAreaRef.current;
      if (el) { el.focus(); el.setSelectionRange(nextCaret, nextCaret); }
    });
  }, [mentionTrigger, props]);

  const uploadFilesToPending = react.useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || props.disabled) return;
    setUploadCount((count) => count + 1);
    const added: types.UploadedAttachment[] = [];
    try {
      for (const file of files) {
        const item = await apiClient.uploadAttachmentFile({ file, botId: props.botId, workspaceId: props.workspaceId });
        added.push(item);
      }
    } catch (err: unknown) {
      if (activeScope.current === props.scope) {
        void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
      }
    } finally {
      setUploadCount((count) => count - 1);
    }
    // 输入面板切入浮动窗口时会重新挂载。计数器和附件均由外层原会话持有。
    if (added.length > 0) props.onChangeAttachments((prev) => [...prev, ...added]);
  }, [antdMsg, props.botId, props.disabled, props.onChangeAttachments, props.scope, props.workspaceId, setUploadCount]);

  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const picked = Array.from(ev.target.files ?? []);
    ev.target.value = '';
    if (picked.length > 0) void uploadFilesToPending(picked);
  };
  const handleRemovePending = (targetId: string): void =>
    props.onChangeAttachments((prev) => prev.filter((att) => att.id !== targetId));

  const canSend = !props.disabled && !uploading && props.sending !== true
    && (props.draft.trim().length > 0 || props.attachments.length > 0);
  const isCompactBar = props.compactBar === true;
  let resolvedAutoSize = isCompactBar ? { minRows: 3, maxRows: 10 } : { minRows: 2, maxRows: 10 };
  if (props.autoSize) resolvedAutoSize = props.autoSize;
  let wrapperClass = 'jb-composer jb-composer-panel';
  if (isCompactBar) wrapperClass += ' jb-composer--compact';

  const textAreaEl = (
    <antd.Input.TextArea
      ref={(inst) => {
        const textEl = inst?.resizableTextArea?.textArea ?? null;
        innerTextAreaRef.current = textEl;
        props.textAreaRef?.(textEl);
      }}
      className="jb-composer__textarea" variant="borderless" value={props.draft} disabled={props.disabled}
      autoSize={resolvedAutoSize} placeholder={props.placeholder} aria-label={props.ariaLabel}
      onChange={(ev) => {
        if (mentionBlurTimerRef.current !== undefined) {
          window.clearTimeout(mentionBlurTimerRef.current);
          mentionBlurTimerRef.current = undefined;
        }
        const nextVal = ev.target.value;
        props.onChangeDraft(nextVal);
        setMentionTrigger(detectMentionTrigger(nextVal, ev.target.selectionStart ?? nextVal.length));
        setMentionIdx(0);
      }}
      onBlur={() => {
        if (mentionBlurTimerRef.current !== undefined) window.clearTimeout(mentionBlurTimerRef.current);
        mentionBlurTimerRef.current = window.setTimeout(() => {
          mentionBlurTimerRef.current = undefined;
          setMentionTrigger(null);
        }, 150);
      }}
      onPaste={(ev) => {
        const files = extractTransferFiles(ev.clipboardData);
        if (files.length === 0) return;
        ev.preventDefault();
        void uploadFilesToPending(files);
      }}
      onKeyDown={(ev) => {
        if (ev.nativeEvent.isComposing) return;
        if (!mentionOpen) {
          composerKeyHelper.handleEnterSubmitKeyDown({ event: ev, onSubmit: () => { if (canSend) props.onSubmit(); } });
          return;
        }
        if (ev.key === 'ArrowDown') {
          ev.preventDefault(); setMentionIdx((p) => (p + 1) % filteredMentions.length); return;
        }
        if (ev.key === 'ArrowUp') {
          ev.preventDefault();
          setMentionIdx((p) => (p - 1 + filteredMentions.length) % filteredMentions.length);
          return;
        }
        if (ev.key === 'Enter' || ev.key === 'Tab') {
          ev.preventDefault();
          const picked = filteredMentions[mentionIdx] ?? filteredMentions[0];
          if (picked) insertMentionItem(picked);
          return;
        }
        if (ev.key === 'Escape') { ev.preventDefault(); setMentionTrigger(null); }
      }} />
  );

  const handleComposerDragOver = (ev: react.DragEvent<HTMLDivElement>): void => {
    if (props.disabled || !hasFileTransfer(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    setDragOver(true);
    if (dragTimerRef.current !== undefined) window.clearTimeout(dragTimerRef.current);
    dragTimerRef.current = window.setTimeout(() => {
      dragTimerRef.current = undefined;
      setDragOver(false);
    }, DRAG_OVER_RESET_MS);
  };

  const handleComposerDragLeave = (ev: react.DragEvent<HTMLDivElement>): void => {
    const related = ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
    if (!ev.currentTarget.contains(related)) clearDragOver();
  };

  const handleComposerDrop = (ev: react.DragEvent<HTMLDivElement>): void => {
    clearDragOver();
    if (props.disabled) return;
    const files = extractTransferFiles(ev.dataTransfer);
    if (files.length === 0) return;
    ev.preventDefault();
    void uploadFilesToPending(files);
  };

  const handleComposerClick = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if (props.disabled) return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (target?.closest(COMPOSER_CLICK_IGNORE) != null) return;
    innerTextAreaRef.current?.focus();
  };

  return (
    <div className={wrapperClass} data-drag-over={dragOver}
      onClick={handleComposerClick}
      onDragOver={handleComposerDragOver}
      onDragLeave={handleComposerDragLeave}
      onDrop={handleComposerDrop}>
      {mentionOpen && <div className="jb-mention-menu" role="listbox" aria-label="选择要 @ 提及的成员">
        <div className="jb-mention-menu__head">选择 @ 提及对象</div>
        {filteredMentions.map((item, idx) => (
          <button key={item.id} type="button" role="option" aria-selected={idx === mentionIdx}
            className="jb-mention-menu__item" data-active={idx === mentionIdx}
            onMouseDown={(ev) => { ev.preventDefault(); insertMentionItem(item); }}>
            <span className="jb-mention-menu__label">@{item.label}</span>
            {item.subtitle && <span className="jb-mention-menu__sub">{item.subtitle}</span>}</button>))}</div>}
      <input ref={fileInputRef} type="file" multiple className="jb-rt-hidden-input"
        aria-hidden="true" tabIndex={-1} onChange={handleFileInputChange} />
      {dragOver && <div className="jb-composer-drop-float" aria-hidden="true">松开即可添加附件</div>}
      {props.topControls}

      {props.attachments.length > 0 && <div className="jb-composer-attachments" aria-label="待发送附件列表">
        {props.attachments.map((att) => {
          const removeBtn = (title: string) => (
            <button type="button" className="jb-composer-att-remove" title={title}
              aria-label={`移除 ${att.fileName}`} onClick={() => handleRemovePending(att.id)}>
              <antdIcons.CloseOutlined /></button>
          );
          if (att.isImage) {
            const thumbSrc = apiClient.resolveAttachmentHref({ rawUrl: att.url, download: false });
            return (
              <div key={att.id} className="jb-composer-att-thumb">
                <button type="button" className="jb-composer-att-thumb__preview" title={`预览图片：${att.fileName}`}
                  onClick={() => setLightboxTarget({ rawSrc: att.url, alt: att.fileName })}>
                  <img src={thumbSrc} alt={att.fileName} /></button>
                <span className="jb-composer-att-thumb__name" title={att.fileName}>{att.fileName}</span>
                {removeBtn('移除图片')}</div>
            );
          }
          return (
            <div key={att.id} className="jb-composer-att-pill">
              <span className="jb-composer-att-pill__icon" aria-hidden="true">
                {markdownBody.renderFileTypeIcon({ fileName: att.fileName })}</span>
              <span className="jb-composer-att-pill__name" title={att.fileName}>{att.fileName}</span>
              <span className="jb-composer-att-pill__size">{commonUtils.formatFileSize({ bytes: att.size })}</span>
              {removeBtn('移除附件')}</div>
          );
        })}</div>}

      {isCompactBar && (<>
        <div className="jb-composer__single-input">{textAreaEl}</div>
        <div className="jb-composer__single-row">
          <div className="jb-composer__single-left">
            <antd.Tooltip title="添加图片或文件（支持 Ctrl+V 贴图或拖拽）">
              <button type="button" className="jb-composer-icon-btn" aria-label="添加图片或文件附件"
                disabled={props.disabled || uploading} onClick={() => fileInputRef.current?.click()}>
                {uploading ? <antd.Spin size="small" /> : <antdIcons.PaperClipOutlined />}
              </button></antd.Tooltip>
            <span className="jb-composer__key-hint">Enter 发送 · Shift+Enter 换行</span></div>
          <div className="jb-composer__single-right">{props.voiceSlot}
            <antd.Tooltip title="发送（Enter）">
              <button type="button" className="jb-composer-circle-send" aria-label="发送消息"
                disabled={!canSend} onClick={props.onSubmit}>
                {props.sending === true ? <antd.Spin size="small" /> : <antdIcons.ArrowUpOutlined />}
              </button></antd.Tooltip></div></div></>)}

      {!isCompactBar && (<>
        {textAreaEl}
        <div className="jb-composer__foot">
          <div className="jb-composer__tools-left">
            <antd.Tooltip title="添加图片或文件（亦支持 Ctrl+V 粘贴或拖拽上传）">
              <button type="button" className="jb-composer-tool-btn jb-composer-tool-btn--add"
                aria-label="添加图片或文件附件" disabled={props.disabled || uploading}
                onClick={() => fileInputRef.current?.click()}><antdIcons.PlusOutlined /></button></antd.Tooltip>
            {props.voiceSlot}{props.toolbarExtra}
            {uploading && <span className="jb-composer-uploading-pill">
              <antd.Spin size="small" /><span>上传中…</span></span>}
            {props.hintText !== undefined && <span className="jb-composer__hint">{props.hintText}</span>}</div>
          <span className="jb-composer__actions">
            <antd.Button type="primary" size="small" className="jb-composer__send-btn"
              icon={<antdIcons.SendOutlined />} loading={props.sending === true}
              disabled={!canSend} onClick={props.onSubmit}>发送</antd.Button></span></div></>)}
      <attachmentLightbox.AttachmentLightbox target={lightboxTarget} onClose={() => setLightboxTarget(undefined)} />
    </div>
  );
}
