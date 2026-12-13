/**
 * 积木 AI 全站通用 TipTap 富文本编辑器组件（`RichTextEditor`）。
 * 1. 核心职责：基于 TipTap 3 + `@tiptap/markdown` 实现所见即所得与 Markdown 源码一键切换与无损双向同步。
 * 2. 附件与图片：支持 `Ctrl+V` 贴图与拖拽文件自动上传并插入 `ImageNode` / `AttachmentNode`，内置高清大图灯箱。
 * 3. 调用方：`ChecklistDetailPane.tsx`、`ChecklistBlockList.tsx` 及知识库正文编辑面板，协同 `RichTextParts.tsx`。
 */
import * as tiptapReact from '@tiptap/react';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as richTextParts from './RichTextParts.tsx';

//==========================================================
// 属性契约与文件提取/节点组装辅助函数
//==========================================================

/** 通用 TipTap 富文本编辑器属性契约。 */
export interface RichTextEditorProps {
  readonly value: string;                         /** 外部受控 Markdown 文本值 */
  readonly onChange: (nextMarkdown: string) => void; /** 内容变更时回传最新 Markdown 文本 */
  readonly placeholder?: string;                  /** 空编辑器占位提示文案 */
  readonly compact?: boolean;                     /** 是否启用紧凑工具栏与较矮高度 */
  readonly disabled?: boolean;                    /** 是否处于禁用不可编辑态 */
  readonly onBlur?: () => void;                   /** 可选失焦回调（用于自动保存场景） */
  readonly onSubmitShortcut?: () => void;         /** 可选 Ctrl+Enter / Cmd+Enter 快捷提交回调 */
  readonly ariaLabel?: string;                    /** 无障碍区域名称 */
  readonly minHeightPx?: number;                  /** 编辑区最小高度（像素，默认常规 164 / 紧凑 84） */
}

/**
 * 从原生剪贴板 DataTransfer 中提取文件列表（优先提取 files，其次扫描 items）。
 * @param data 剪贴板或拖拽 DataTransfer 对象。
 * @returns 规范化后的浏览器 File 数组。
 */
export function extractDataTransferFiles(data: DataTransfer | null): readonly File[] {
  if (data === null) return [];
  if (data.files.length > 0) return Array.from(data.files);
  const result: File[] = [];
  for (let idx = 0; idx < data.items.length; idx += 1) {
    const item = data.items[idx];
    if (item?.kind !== 'file') continue;
    const f = item.getAsFile();
    if (f !== null) result.push(f);
  }
  return result;
}

/**
 * 将已上传附件数组转换为 TipTap 可插入的 JSON 节点片段数组。
 * @param attachments 上传成功返回的附件列表。
 * @returns TipTap JSONContent 节点列表（图片为 image，其余为 attachment + 空格）。
 */
function buildInsertNodesFromAttachments(
  attachments: readonly types.UploadedAttachment[],
): Array<Record<string, unknown>> {
  const nodes: Array<Record<string, unknown>> = [];
  for (const att of attachments) {
    if (att.isImage) {
      nodes.push({ type: 'image', attrs: { src: att.url, alt: att.fileName, title: null } });
      continue;
    }
    let formattedSize = `${String(Math.max(0, att.size))} B`;
    if (att.size >= 1024 * 1024) formattedSize = `${(att.size / (1024 * 1024)).toFixed(2)} MB`;
    else if (att.size >= 1024) formattedSize = `${(att.size / 1024).toFixed(1)} KB`;
    nodes.push({ type: 'attachment', attrs: { href: att.url, fileName: att.fileName, sizeLabel: formattedSize } });
    nodes.push({ type: 'text', text: ' ' });
  }
  return nodes;
}

//==========================================================
// TipTap 富文本与 Markdown 源码双模编辑器主组件
//==========================================================

/**
 * 渲染支持所见即所得、Markdown 源码切换、粘贴发图与拖拽附件上传的 TipTap 富文本编辑器。
 * 调用方：ChecklistDetailPane.tsx、ChecklistBlockList.tsx。
 * @param props 受控 Markdown 值、变更回调、紧凑开关与快捷键钩子。
 * @returns 富文本编辑器容器 JSX 元素。
 */
export function RichTextEditor(props: RichTextEditorProps): react.JSX.Element {
  // 1. 初始化视图模式、上传态、拖拽高亮与最新回调引用（避免 ProseMirror 闭包过期）
  const { message: antdMsg } = antd.App.useApp();
  const [mode, setMode] = react.useState<'wysiwyg' | 'source'>('wysiwyg');
  const [uploading, setUploading] = react.useState<boolean>(false);
  const [dragOver, setDragOver] = react.useState<boolean>(false);
  const [lightboxTarget, setLightboxTarget] = react.useState<
    attachmentLightbox.LightboxImageTarget | undefined
  >(undefined);

  const valueRef = react.useRef<string>(props.value);
  valueRef.current = props.value;
  const onChangeRef = react.useRef<(next: string) => void>(props.onChange);
  onChangeRef.current = props.onChange;
  const onBlurRef = react.useRef<(() => void) | undefined>(props.onBlur);
  onBlurRef.current = props.onBlur;
  const onSubmitRef = react.useRef<(() => void) | undefined>(props.onSubmitShortcut);
  onSubmitRef.current = props.onSubmitShortcut;
  const modeRef = react.useRef<'wysiwyg' | 'source'>(mode);
  modeRef.current = mode;
  const lastEmittedRef = react.useRef<string>(props.value);
  const dragDepthRef = react.useRef<number>(0);
  const mountedRef = react.useRef<boolean>(true);
  const editorRef = react.useRef<tiptapReact.Editor | null>(null);

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);


  // 2. 构建扩展集与批量文件上传插入管线，初始化 TipTap Editor 实例并同步外部受控值
  const placeholderText = props.placeholder?.trim()
    || '输入内容（支持标题、列表、代码块、Ctrl+V 贴图或拖拽附件）…';

  const extensions = react.useMemo(
    () => richTextParts.buildRichTextExtensions({ placeholder: placeholderText, onOpenImage: setLightboxTarget }),
    [placeholderText],
  );

  /** 批量上传文件并按当前编辑模式插入对应节点或 Markdown 片段。 */
  const uploadAndInsertFiles = react.useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || props.disabled === true) return;
    setUploading(true);
    const uploaded: types.UploadedAttachment[] = [];
    try {
      for (const file of files) {
        const att = await apiClient.uploadAttachmentFile({ file });
        uploaded.push(att);
      }
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
    } finally {
      if (mountedRef.current) setUploading(false);
    }
    if (!mountedRef.current || uploaded.length === 0) return;

    if (modeRef.current === 'source') {
      const joined = uploaded.map((att) => apiClient.formatAttachmentMarkdown({ attachment: att })).join('\n');
      let nextText = joined;
      if (valueRef.current.trim().length > 0) nextText = `${valueRef.current.replace(/\s+$/u, '')}\n\n${joined}`;
      lastEmittedRef.current = nextText;
      onChangeRef.current(nextText);
      return;
    }

    const activeEditor = editorRef.current;
    if (activeEditor !== null && !activeEditor.isDestroyed) {
      activeEditor.chain().focus().insertContent(buildInsertNodesFromAttachments(uploaded)).run();
    }
  }, [antdMsg, props.disabled]);

  const uploadFnRef = react.useRef(uploadAndInsertFiles);
  uploadFnRef.current = uploadAndInsertFiles;

  const editor = tiptapReact.useEditor({
    extensions, content: props.value, contentType: 'markdown',
    editable: props.disabled !== true, immediatelyRender: true,
    onUpdate: ({ editor: activeEd }) => {
      const nextMd = activeEd.getMarkdown();
      lastEmittedRef.current = nextMd;
      onChangeRef.current(nextMd);
    },
    onBlur: () => onBlurRef.current?.(),
    editorProps: {
      handleKeyDown: (_view, event) => {
        if (onSubmitRef.current !== undefined && (event.ctrlKey || event.metaKey)
          && event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          onSubmitRef.current();
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const files = extractDataTransferFiles(event.clipboardData);
        const imageFiles = files.filter((f) => apiClient.isImageFile({ file: f }));
        if (imageFiles.length === 0) return false;
        event.preventDefault();
        void uploadFnRef.current(imageFiles);
        return true;
      },
      handleDrop: (_view, event) => {
        const files = extractDataTransferFiles(event.dataTransfer);
        if (files.length === 0) return false;
        event.preventDefault();
        dragDepthRef.current = 0;
        setDragOver(false);
        void uploadFnRef.current(files);
        return true;
      },
    },
  }, [extensions]);
  editorRef.current = editor;

  react.useEffect(() => {
    if (editor !== null) editor.setEditable(props.disabled !== true);
  }, [editor, props.disabled]);

  // 仅当外部 value 确实异于最近一次派发文本时回填编辑器，避免打字期间重置游标
  react.useEffect(() => {
    if (editor === null || mode !== 'wysiwyg' || props.value === lastEmittedRef.current) return;
    if (props.value !== editor.getMarkdown()) {
      editor.commands.setContent(props.value, { contentType: 'markdown', emitUpdate: false });
    }
    lastEmittedRef.current = props.value;
  }, [editor, props.value, mode]);

  // 3. 在可视化与 Markdown 源码视图之间无损切换，并渲染编辑器主体与图片灯箱
  /** 在所见即所得与 Markdown 源码视图间切换，并同步两边内容快照。 */
  const handleToggleMode = (): void => {
    if (mode === 'wysiwyg' && editor !== null) {
      const latestMd = editor.getMarkdown();
      lastEmittedRef.current = latestMd;
      if (latestMd !== props.value) props.onChange(latestMd);
    }
    if (mode === 'wysiwyg') { setMode('source'); return; }
    if (editor !== null) {
      editor.commands.setContent(props.value, { contentType: 'markdown', emitUpdate: false });
      lastEmittedRef.current = props.value;
    }
    setMode('wysiwyg');
  };

  let resolvedMinH = props.compact === true ? 84 : 164;
  if (props.minHeightPx !== undefined && props.minHeightPx > 0) resolvedMinH = props.minHeightPx;
  const ariaLabelText = props.ariaLabel?.trim() || '富文本编辑器';
  const sourceMinRows = props.compact === true ? 3 : 6;

  return (
    <div
      className="jb-rt-editor" data-compact={props.compact === true}
      data-disabled={props.disabled === true} data-drag-over={dragOver} aria-label={ariaLabelText}
      onDragEnter={(ev) => {
        if (props.disabled !== true && ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
          dragDepthRef.current += 1;
          setDragOver(true);
        }
      }}
      onDragOver={(ev) => {
        if (props.disabled !== true && ev.dataTransfer.types.includes('Files')) ev.preventDefault();
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(ev) => {
        dragDepthRef.current = 0;
        setDragOver(false);
        if (ev.defaultPrevented || props.disabled === true) return;
        const files = extractDataTransferFiles(ev.dataTransfer);
        if (files.length === 0) return;
        ev.preventDefault();
        void uploadAndInsertFiles(files);
      }}
    >
      <richTextParts.RichTextToolbar
        editor={editor} mode={mode} compact={props.compact} disabled={props.disabled} uploading={uploading}
        onToggleMode={handleToggleMode} onPickFiles={(files) => void uploadAndInsertFiles(files)}
      />

      {dragOver && (
        <div className="jb-rt-drop-overlay" aria-hidden="true"><span>松开即可上传图片或附件</span></div>
      )}

      {mode === 'wysiwyg' && (
        <div
          className="jb-rt-editor__surface" style={{ minHeight: resolvedMinH }}
          onClick={(ev) => {
            const targetEl = ev.target instanceof HTMLElement ? ev.target : null;
            const anchor = targetEl?.closest('a[href]:not([data-jb-attachment])') ?? null;
            if (anchor instanceof HTMLAnchorElement
              && commonUtils.tryNavigateInternalDeepLink(anchor.getAttribute('href') ?? '')) {
              ev.preventDefault();
              ev.stopPropagation();
              return;
            }
            if (editor !== null && props.disabled !== true && !editor.isFocused) editor.chain().focus().run();
          }}
        >
          <tiptapReact.EditorContent editor={editor} />
        </div>
      )}

      {mode === 'source' && (
        <div className="jb-rt-editor__source">
          <antd.Input.TextArea
            disabled={props.disabled} value={props.value}
            autoSize={{ minRows: sourceMinRows, maxRows: 16 }} placeholder={placeholderText}
            onChange={(ev) => {
              lastEmittedRef.current = ev.target.value;
              props.onChange(ev.target.value);
            }}
            onBlur={props.onBlur}
            onPaste={(ev) => {
              const files = extractDataTransferFiles(ev.clipboardData);
              const imageFiles = files.filter((f) => apiClient.isImageFile({ file: f }));
              if (imageFiles.length === 0) return;
              ev.preventDefault();
              void uploadAndInsertFiles(imageFiles);
            }}
            onKeyDown={(ev) => {
              if (props.onSubmitShortcut !== undefined && (ev.ctrlKey || ev.metaKey)
                && ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                props.onSubmitShortcut();
              }
            }}
          />
        </div>
      )}

      <attachmentLightbox.AttachmentLightbox target={lightboxTarget} onClose={() => setLightboxTarget(undefined)} />
    </div>
  );
}
