/**
 * 玄圭 AI 全站对话输入区共用附件挂载、@ 提及选人与极简单栏输入面板（`ChatComposerAttachments`）。
 * 1. 核心职责：统一服务单聊/多 AI 群聊与工作区会话，提供文件选择/拖拽/剪贴板上传、图片灯箱预览与 `@` 成员联想。
 * 2. 布局形态：`compactBar` 启用无套框单栏样式（左附件 | 中输入框 + `@` 弹窗 | 右语音 + 发送），默认提供底栏工具条形态。
 * 3. 调用方：`web/plugins/bots-chat/ChatPane.tsx`、`web/plugins/workspaces/WorkspaceSessionComposer.tsx`。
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

//==========================================================
// 属性契约与文件/提及解析辅助函数
//==========================================================

/** @ 提及候选项定义。 */
export interface MentionCandidateItem {
  readonly id: string;       /** 成员唯一 ID */
  readonly label: string;    /** 展示名称 */
  readonly subtitle?: string; /** 可选副标题说明 */
}

/** 共享对话输入与附件挂载面板属性契约。 */
export interface ChatComposerPanelProps {
  readonly draft: string;                                       /** 当前输入草稿文本 */
  readonly onChangeDraft: (nextText: string) => void;           /** 草稿变更回调 */
  readonly attachments: readonly types.UploadedAttachment[];    /** 待发送附件列表 */
  readonly onChangeAttachments: (
    updater: (prev: readonly types.UploadedAttachment[]) => readonly types.UploadedAttachment[],
  ) => void;                                                    /** 附件列表更新回调 */
  readonly disabled: boolean;                                   /** 是否禁用输入 */
  readonly sending?: boolean;                                   /** 是否正在发送 */
  readonly placeholder: string;                                 /** 占位提示文案 */
  readonly ariaLabel: string;                                   /** 无障碍区域名称 */
  readonly topControls?: react.ReactNode;                       /** 顶部附加控制区 */
  readonly toolbarExtra?: react.ReactNode;                      /** 底部工具栏附加区 */
  readonly voiceSlot?: react.ReactNode;                         /** 语音输入按钮插槽 */
  readonly hintText?: react.ReactNode;                          /** 底部提示文案 */
  readonly compactBar?: boolean;                                /** 是否启用极简单栏模式 */
  readonly botId?: string;                                      /** 当前归属机器人或群聊 ID */
  readonly workspaceId?: string;                                /** 当前归属工作区 ID */
  readonly mentionCandidates?: readonly MentionCandidateItem[]; /** 可选 @ 提及候选列表 */
  readonly autoSize?: {
    readonly minRows: number; /** 最小行数 */
    readonly maxRows: number; /** 最大行数 */
  };                                                            /** 输入框自适应行数 */
  readonly textAreaRef?: (el: HTMLTextAreaElement | null) => void; /** 原生 textarea 引用回调 */
  readonly onSubmit: () => void;                                /** 提交发送回调 */
}

/**
 * 从拖拽或剪贴板 DataTransfer 中提取文件对象列表。
 * @param transfer 浏览器 DataTransfer 对象。
 * @returns 文件数组。
 */
function extractTransferFiles(transfer: DataTransfer | null): File[] {
  if (transfer === null) return [];
  const result: File[] = [];
  for (let idx = 0; idx < transfer.files.length; idx += 1) {
    const fileItem = transfer.files.item(idx);
    if (fileItem !== null) result.push(fileItem);
  }
  return result;
}

/**
 * 探测光标前是否存在未完成的 `@关键词` 触发片段。
 * @param text 完整草稿文本。
 * @param caret 当前光标索引。
 * @returns 命中触发区间与查询词，未命中返回 null。
 */
function detectMentionTrigger(text: string, caret: number): {
  readonly start: number; /** @ 起始索引 */
  readonly end: number;   /** 光标结束索引 */
  readonly query: string; /** @ 后过滤词 */
} | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(?:^|\s)@([^\s@]{0,24})$/u.exec(before);
  if (match === null) return null;
  const atIndex = before.lastIndexOf('@');
  if (atIndex < 0) return null;
  return { start: atIndex, end: safeCaret, query: match[1] ?? '' };
}

/**
 * 将输入文本与待发送附件列表拼合为最终发送的 Markdown 消息正文。
 * 调用方：web/plugins/bots-chat/ChatPane.tsx、web/plugins/workspaces/WorkspaceSessionComposer.tsx。
 * @param input 文本草稿与待发送附件列表。
 * @returns 拼合后的 Markdown 消息正文（纯空白返回空串）。
 */
export function mergeMessageWithAttachments(input: {
  readonly text: string;                                    /** 文本草稿 */
  readonly attachments: readonly types.UploadedAttachment[]; /** 待发送附件列表 */
}): string {
  const cleanText = input.text.trim();
  if (input.attachments.length === 0) return cleanText;
  const attBlock = input.attachments.map((att) => apiClient.formatAttachmentMarkdown({ attachment: att })).join('\n');
  return cleanText.length === 0 ? attBlock : `${cleanText}\n\n${attBlock}`;
}

//==========================================================
// 统一对话输入与附件挂载面板组件（ChatComposerPanel）
//==========================================================

/**
 * 渲染统一对话输入面板（支持无套框单栏样式、@ 提及选人、附件上传与语音输入）。
 * @param props 输入面板属性。
 * @returns 对话输入面板 JSX 元素。
 */
export function ChatComposerPanel(props: ChatComposerPanelProps): react.JSX.Element {
  // 1. 初始化上传态、拖拽高亮、图片灯箱与 @ 提及联想弹窗状态
  const { message: antdMsg } = antd.App.useApp();
  const [uploading, setUploading] = react.useState<boolean>(false);
  const [dragOver, setDragOver] = react.useState<boolean>(false);
  const [lightboxTarget, setLightboxTarget] = react.useState<
    attachmentLightbox.LightboxImageTarget | undefined
  >(undefined);
  const [mentionTrigger, setMentionTrigger] = react.useState<{
    readonly start: number; /** @ 起始位置 */
    readonly end: number;   /** 光标结束位置 */
    readonly query: string; /** 查询词 */
  } | null>(null);
  const [mentionIdx, setMentionIdx] = react.useState<number>(0);

  const fileInputRef = react.useRef<HTMLInputElement | null>(null);
  const innerTextAreaRef = react.useRef<HTMLTextAreaElement | null>(null);
  const dragDepthRef = react.useRef<number>(0);
  const mentionBlurTimerRef = react.useRef<number | undefined>(undefined);
  const mountedRef = react.useRef<boolean>(true);

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (mentionBlurTimerRef.current !== undefined) window.clearTimeout(mentionBlurTimerRef.current);
    };
  }, []);


  // 2. 计算 @ 提及候选过滤结果，并封装插入提及与文件串行上传回调
  const filteredMentions = react.useMemo((): readonly MentionCandidateItem[] => {
    const list = props.mentionCandidates ?? [];
    if (mentionTrigger === null || list.length === 0) return [];
    const q = mentionTrigger.query.trim().toLowerCase();
    if (q.length === 0) return list;
    return list.filter((item) => item.label.toLowerCase().includes(q) || item.id.toLowerCase().includes(q));
  }, [mentionTrigger, props.mentionCandidates]);

  const mentionOpen = mentionTrigger !== null && filteredMentions.length > 0;

  /** 选中候选成员替换 `@关键词` 片段，并在下一帧把光标恢复到插入文本末尾。 */
  const insertMentionItem = react.useCallback((item: MentionCandidateItem): void => {
    if (props.disabled || mentionTrigger === null) return;
    if (mentionBlurTimerRef.current !== undefined) {
      window.clearTimeout(mentionBlurTimerRef.current);
      mentionBlurTimerRef.current = undefined;
    }
    const prefix = props.draft.slice(0, mentionTrigger.start);
    const suffix = props.draft.slice(mentionTrigger.end);
    const inserted = `@${item.label} `;
    const nextCaret = prefix.length + inserted.length;
    props.onChangeDraft(`${prefix}${inserted}${suffix}`);
    setMentionTrigger(null);
    setMentionIdx(0);
    window.requestAnimationFrame(() => {
      const el = innerTextAreaRef.current;
      if (el !== null) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }, [mentionTrigger, props]);

  /** 串行上传选中/拖入/粘贴的文件并追加到待发送附件列表（部分成功亦保留）。 */
  const uploadFilesToPending = react.useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || props.disabled) return;
    setUploading(true);
    const added: types.UploadedAttachment[] = [];
    try {
      for (const file of files) {
        const item = await apiClient.uploadAttachmentFile({
          file, botId: props.botId, workspaceId: props.workspaceId,
        });
        added.push(item);
      }
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
    } finally {
      if (mountedRef.current) setUploading(false);
    }
    if (mountedRef.current && added.length > 0) props.onChangeAttachments((prev) => [...prev, ...added]);
  }, [antdMsg, props.botId, props.disabled, props.onChangeAttachments, props.workspaceId]);

  /** 处理隐藏文件选择框变动并复位 input 值，支持重复挑选同名文件。 */
  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const fileList = ev.target.files;
    if (fileList === null || fileList.length === 0) return;
    const picked: File[] = [];
    for (let idx = 0; idx < fileList.length; idx += 1) {
      const f = fileList.item(idx);
      if (f !== null) picked.push(f);
    }
    ev.target.value = '';
    if (picked.length > 0) void uploadFilesToPending(picked);
  };

  /** 从待发送附件列表中移除指定 ID 的附件条目。 */
  const handleRemovePending = (targetId: string): void => {
    props.onChangeAttachments((prev) => prev.filter((att) => att.id !== targetId));
  };

  const canSend = !props.disabled && !uploading && props.sending !== true
    && (props.draft.trim().length > 0 || props.attachments.length > 0);
  const isCompactBar = props.compactBar === true;
  let resolvedAutoSize = { minRows: 2, maxRows: 10 };
  if (isCompactBar) resolvedAutoSize = { minRows: 1, maxRows: 8 };
  if (props.autoSize !== undefined) resolvedAutoSize = props.autoSize;
  let wrapperClass = 'jb-composer jb-composer-panel';
  if (isCompactBar) wrapperClass += ' jb-composer--compact';

  const textAreaEl = (
    <antd.Input.TextArea
      ref={(inst) => {
        const textEl = inst?.resizableTextArea?.textArea ?? null;
        innerTextAreaRef.current = textEl;
        props.textAreaRef?.(textEl);
      }}
      className="jb-composer__textarea" variant="borderless" value={props.draft}
      disabled={props.disabled} autoSize={resolvedAutoSize} placeholder={props.placeholder}
      aria-label={props.ariaLabel}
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
        if (!mentionOpen) {
          composerKeyHelper.handleEnterSubmitKeyDown({
            event: ev, onSubmit: () => { if (canSend) props.onSubmit(); },
          });
          return;
        }
        if (ev.key === 'ArrowDown') {
          ev.preventDefault();
          setMentionIdx((prev) => (prev + 1) % filteredMentions.length);
          return;
        }
        if (ev.key === 'ArrowUp') {
          ev.preventDefault();
          setMentionIdx((prev) => (prev - 1 + filteredMentions.length) % filteredMentions.length);
          return;
        }
        if (ev.key === 'Enter' || ev.key === 'Tab') {
          ev.preventDefault();
          const picked = filteredMentions[mentionIdx] ?? filteredMentions[0];
          if (picked !== undefined) insertMentionItem(picked);
          return;
        }
        if (ev.key === 'Escape') {
          ev.preventDefault();
          setMentionTrigger(null);
        }
      }}
    />
  );

  return (
    <div
      className={wrapperClass} data-drag-over={dragOver}
      onDragEnter={(ev) => {
        if (!props.disabled && ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
          dragDepthRef.current += 1;
          setDragOver(true);
        }
      }}
      onDragOver={(ev) => {
        if (!props.disabled && ev.dataTransfer.types.includes('Files')) ev.preventDefault();
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(ev) => {
        dragDepthRef.current = 0;
        setDragOver(false);
        if (props.disabled) return;
        const files = extractTransferFiles(ev.dataTransfer);
        if (files.length === 0) return;
        ev.preventDefault();
        void uploadFilesToPending(files);
      }}
    >
      {mentionOpen && (
        <div className="jb-mention-menu" role="listbox" aria-label="选择要 @ 提及的成员">
          <div className="jb-mention-menu__head">选择 @ 提及对象</div>
          {filteredMentions.map((item, idx) => (
            <button
              key={item.id} type="button" role="option" aria-selected={idx === mentionIdx}
              className="jb-mention-menu__item" data-active={idx === mentionIdx}
              onMouseDown={(ev) => {
                ev.preventDefault();
                insertMentionItem(item);
              }}
            >
              <span className="jb-mention-menu__label">@{item.label}</span>
              {item.subtitle && item.subtitle.length > 0 && (
                <span className="jb-mention-menu__sub">{item.subtitle}</span>
              )}
            </button>
          ))}
        </div>
      )}

      <input
        ref={fileInputRef} type="file" multiple className="jb-rt-hidden-input" aria-hidden="true" tabIndex={-1}
        onChange={handleFileInputChange}
      />

      {dragOver && <div className="jb-rt-drop-overlay" aria-hidden="true"><span>松开即可添加到待发送附件</span></div>}
      {props.topControls}

      {props.attachments.length > 0 && (
        <div className="jb-composer-attachments" aria-label="待发送附件列表">
          {props.attachments.map((att) => {
            if (att.isImage) {
              const thumbSrc = apiClient.resolveAttachmentHref({ rawUrl: att.url, download: false });
              return (
                <div key={att.id} className="jb-composer-att-thumb">
                  <button
                    type="button" className="jb-composer-att-thumb__preview" title={`预览图片：${att.fileName}`}
                    onClick={() => setLightboxTarget({ rawSrc: att.url, alt: att.fileName })}
                  >
                    <img src={thumbSrc} alt={att.fileName} />
                  </button>
                  <span className="jb-composer-att-thumb__name" title={att.fileName}>{att.fileName}</span>
                  <button
                    type="button" className="jb-composer-att-remove" title="移除图片"
                    aria-label={`移除 ${att.fileName}`} onClick={() => handleRemovePending(att.id)}
                  >
                    <antdIcons.CloseOutlined />
                  </button>
                </div>
              );
            }
            return (
              <div key={att.id} className="jb-composer-att-pill">
                <span className="jb-composer-att-pill__icon" aria-hidden="true">
                  {markdownBody.renderFileTypeIcon({ fileName: att.fileName })}
                </span>
                <span className="jb-composer-att-pill__name" title={att.fileName}>{att.fileName}</span>
                <span className="jb-composer-att-pill__size">{commonUtils.formatFileSize({ bytes: att.size })}</span>
                <button
                  type="button" className="jb-composer-att-remove" title="移除附件"
                  aria-label={`移除 ${att.fileName}`} onClick={() => handleRemovePending(att.id)}
                >
                  <antdIcons.CloseOutlined />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {isCompactBar && (
        <div className="jb-composer__single-row">
          <antd.Tooltip title="添加图片或文件（支持 Ctrl+V 贴图或拖拽）">
            <button
              type="button" className="jb-composer-icon-btn" aria-label="添加图片或文件附件"
              disabled={props.disabled || uploading} onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? <antd.Spin size="small" /> : <antdIcons.PaperClipOutlined />}
            </button>
          </antd.Tooltip>
          <div className="jb-composer__single-input">{textAreaEl}</div>
          <div className="jb-composer__single-right">
            {props.voiceSlot}
            <antd.Tooltip title="发送（Enter）">
              <button
                type="button" className="jb-composer-circle-send" aria-label="发送消息"
                disabled={!canSend} onClick={props.onSubmit}
              >
                {props.sending === true ? <antd.Spin size="small" /> : <antdIcons.ArrowUpOutlined />}
              </button>
            </antd.Tooltip>
          </div>
        </div>
      )}

      {!isCompactBar && (
        <>
          {textAreaEl}
          <div className="jb-composer__foot">
            <div className="jb-composer__tools-left">
              <antd.Tooltip title="添加图片或文件（亦支持 Ctrl+V 粘贴或拖拽上传）">
                <button
                  type="button" className="jb-composer-tool-btn jb-composer-tool-btn--add"
                  aria-label="添加图片或文件附件" disabled={props.disabled || uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <antdIcons.PlusOutlined />
                </button>
              </antd.Tooltip>
              {props.voiceSlot}
              {props.toolbarExtra}
              {uploading && (
                <span className="jb-composer-uploading-pill"><antd.Spin size="small" /><span>上传中…</span></span>
              )}
              {props.hintText !== undefined && <span className="jb-composer__hint">{props.hintText}</span>}
            </div>
            <span className="jb-composer__actions">
              <antd.Button
                type="primary" size="small" className="jb-composer__send-btn"
                icon={<antdIcons.SendOutlined />} loading={props.sending === true}
                disabled={!canSend} onClick={props.onSubmit}
              >
                发送
              </antd.Button>
            </span>
          </div>
        </>
      )}

      <attachmentLightbox.AttachmentLightbox target={lightboxTarget} onClose={() => setLightboxTarget(undefined)} />
    </div>
  );
}
