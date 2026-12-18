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
import * as clipboardFiles from './ClipboardFiles.ts';
import * as richTextParts from './RichTextParts.tsx';


// ======================================= 属性契约与文件提取/节点组装辅助函数 =======================================

const DRAG_OVER_RESET_MS = 180;

function hasFileTransfer(dt: DataTransfer | null): dt is DataTransfer {
  return Boolean(dt && Array.from(dt.types).includes('Files'));
}

interface RichTextEditorProps {
  readonly value: string; readonly onChange: (nextMarkdown: string) => void;
  readonly placeholder?: string; readonly compact?: boolean; readonly disabled?: boolean;
  readonly onBlur?: () => void; readonly onSubmitShortcut?: () => void;
  readonly ariaLabel?: string; readonly minHeightPx?: number;
}

function buildInsertNodesFromAttachments(
  attachments: readonly types.UploadedAttachment[],
): Array<Record<string, unknown>> {
  const nodes: Array<Record<string, unknown>> = [];
  for (const att of attachments) {
    if (att.isImage) {
      nodes.push({ type: 'image', attrs: { src: att.url, alt: att.fileName, title: null } });
      continue;
    }
    let sizeLabel = `${String(Math.max(0, att.size))} B`;
    if (att.size >= 1024 * 1024) sizeLabel = `${(att.size / (1024 * 1024)).toFixed(2)} MB`;
    else if (att.size >= 1024) sizeLabel = `${(att.size / 1024).toFixed(1)} KB`;
    nodes.push({ type: 'attachment', attrs: { href: att.url, fileName: att.fileName, sizeLabel } });
    nodes.push({ type: 'text', text: ' ' });
  }
  return nodes;
}

function tryHandleSubmitKey(
  ev: { ctrlKey: boolean; metaKey: boolean; key: string; preventDefault: () => void },
  isComposing: boolean,
  onSubmit?: () => void,
): boolean {
  if (!onSubmit || !(ev.ctrlKey || ev.metaKey) || ev.key !== 'Enter' || isComposing) return false;
  ev.preventDefault();
  onSubmit();
  return true;
}

function tryHandleImagePaste(
  data: DataTransfer | null, preventDefault: () => void, upload: (files: readonly File[]) => Promise<void>,
): boolean {
  const imageFiles = clipboardFiles.extractDataTransferFiles(data).filter((f) => apiClient.isImageFile({ file: f }));
  if (imageFiles.length === 0) return false;
  preventDefault();
  void upload(imageFiles);
  return true;
}


// ======================================= TipTap 富文本与 Markdown 源码双模编辑器主组件 =======================================

/** 渲染支持所见即所得、Markdown 源码切换、粘贴发图与拖拽附件上传的 TipTap 富文本编辑器。 */
export function RichTextEditor(props: RichTextEditorProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [mode, setMode] = react.useState<'wysiwyg' | 'source'>('wysiwyg');
  const [pendingUploads, setPendingUploads] = react.useState(0);
  const [dragOver, setDragOver] = react.useState(false);
  const [lightboxTarget, setLightboxTarget] = react.useState<attachmentLightbox.LightboxImageTarget>();

  const st = react.useRef({
    value: props.value, onChange: props.onChange, onBlur: props.onBlur, onSubmit: props.onSubmitShortcut,
    mode, lastEmitted: props.value, baselineMd: null as string | null,
    userInteracted: false, syncing: false, mounted: true,
    editor: null as tiptapReact.Editor | null,
    disabled: props.disabled,
  });
  const dragTimerRef = react.useRef<number | undefined>(undefined);
  const uploadRef = react.useRef<(files: readonly File[]) => Promise<void>>(async () => undefined);
  st.current.value = props.value;
  st.current.onChange = props.onChange;
  st.current.onBlur = props.onBlur;
  st.current.onSubmit = props.onSubmitShortcut;
  st.current.mode = mode;
  st.current.disabled = props.disabled;

  const clearDragOver = react.useCallback((): void => {
    if (dragTimerRef.current !== undefined) {
      window.clearTimeout(dragTimerRef.current);
      dragTimerRef.current = undefined;
    }
    setDragOver(false);
  }, []);

  react.useLayoutEffect(() => {
    st.current.mounted = true;
    return () => {
      st.current.mounted = false;
      if (dragTimerRef.current !== undefined) {
        window.clearTimeout(dragTimerRef.current);
        dragTimerRef.current = undefined;
      }
    };
  }, []);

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

  const placeholderText = props.placeholder?.trim() || '输入内容（支持标题、列表、代码块、Ctrl+V 贴图或拖拽附件）…';
  const extensions = react.useMemo(
    () => richTextParts.buildRichTextExtensions({ placeholder: placeholderText, onOpenImage: setLightboxTarget }),
    [placeholderText],
  );

  const uploadAndInsertFiles = react.useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || props.disabled === true) return;
    // 各文档按 ID 挂载独立编辑器，上传回执只能写回发起操作的实例。
    const owner = st.current.editor;
    setPendingUploads((count) => count + 1);
    const uploaded: types.UploadedAttachment[] = [];
    try {
      for (const file of files) {
        const att = await apiClient.uploadAttachmentFile({ file });
        uploaded.push(att);
      }
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
    } finally {
      if (st.current.mounted) setPendingUploads((count) => count - 1);
    }
    if (!st.current.mounted || st.current.disabled || uploaded.length === 0) return;
    if (owner !== st.current.editor || owner?.isDestroyed) return;

    if (st.current.mode === 'source') {
      const joined = uploaded.map((att) => apiClient.formatAttachmentMarkdown({ attachment: att })).join('\n');
      const prev = st.current.value.trim();
      const nextText = prev ? `${st.current.value.replace(/\s+$/u, '')}\n\n${joined}` : joined;
      st.current.lastEmitted = nextText;
      st.current.onChange(nextText);
      return;
    }
    const ed = st.current.editor;
    if (ed !== null && !ed.isDestroyed) {
      st.current.userInteracted = true;
      // TipTap 仍保留原选区。直接插入，不将已转移到其他控件的焦点拉回。
      ed.commands.insertContent(buildInsertNodesFromAttachments(uploaded));
    }
  }, [antdMsg, props.disabled]);
  uploadRef.current = uploadAndInsertFiles;

  const editor = tiptapReact.useEditor({
    extensions, content: props.value, contentType: 'markdown',
    editable: props.disabled !== true, immediatelyRender: true,
    onCreate: ({ editor: createdEd }) => { st.current.baselineMd = createdEd.getMarkdown(); },
    onUpdate: ({ editor: activeEd, transaction }) => {
      if (!st.current.mounted || activeEd.isDestroyed || !transaction.docChanged) return;
      const nextMd = activeEd.getMarkdown();
      const hasFocus = activeEd.isFocused || activeEd.view.dom.contains(document.activeElement);
      const isSystemTx = st.current.syncing
        || transaction.getMeta('addToHistory') === false
        || transaction.getMeta('preventAutolink') === true
        || (!hasFocus && !st.current.userInteracted);
      if (isSystemTx || (st.current.baselineMd !== null && nextMd === st.current.baselineMd)) {
        st.current.baselineMd = nextMd;
        if (!st.current.syncing) st.current.lastEmitted = nextMd;
        return;
      }
      st.current.baselineMd = nextMd;
      st.current.lastEmitted = nextMd;
      st.current.onChange(nextMd);
    },
    onBlur: () => st.current.onBlur?.(),
    editorProps: {
      handleKeyDown: (_view, ev) => tryHandleSubmitKey(ev, ev.isComposing, st.current.onSubmit),
      handlePaste: (_view, ev) => tryHandleImagePaste(ev.clipboardData, () => ev.preventDefault(), uploadRef.current),
      handleDrop: (_view, ev) => {
        const files = clipboardFiles.extractDataTransferFiles(ev.dataTransfer);
        if (files.length === 0) return false;
        ev.preventDefault();
        clearDragOver();
        void uploadRef.current(files);
        return true;
      },
    },
  }, [extensions]);
  st.current.editor = editor;

  const syncEditorContent = (ed: tiptapReact.Editor, md: string): void => {
    st.current.syncing = true;
    try { ed.commands.setContent(md, { contentType: 'markdown', emitUpdate: false }); }
    finally { st.current.syncing = false; }
    st.current.baselineMd = ed.getMarkdown();
    st.current.lastEmitted = md;
    st.current.userInteracted = false;
  };
  react.useEffect(() => {
    if (editor !== null) editor.setEditable(props.disabled !== true);
  }, [editor, props.disabled]);
  react.useEffect(() => {
    if (editor === null || mode !== 'wysiwyg' || props.value === st.current.lastEmitted) return;
    st.current.userInteracted = false;
    if (props.value !== editor.getMarkdown()) { syncEditorContent(editor, props.value); return; }
    st.current.baselineMd = props.value;
    st.current.lastEmitted = props.value;
  }, [editor, props.value, mode]);

  const handleToggleMode = (): void => {
    if (mode === 'wysiwyg') {
      if (editor !== null) {
        const latestMd = editor.getMarkdown();
        st.current.lastEmitted = latestMd;
        const baseline = st.current.baselineMd ?? props.value;
        if (latestMd !== baseline) props.onChange(latestMd);
      }
      setMode('source');
      return;
    }
    if (editor !== null) syncEditorContent(editor, props.value);
    setMode('wysiwyg');
  };

  let resolvedMinH = props.compact === true ? 84 : 164;
  if (props.minHeightPx !== undefined && props.minHeightPx > 0) resolvedMinH = props.minHeightPx;
  const sourceMinRows = props.compact === true ? 3 : 6;

  const markInteracted = (): void => { st.current.userInteracted = true; };

  const handleEditorDragOver = (ev: react.DragEvent<HTMLDivElement>): void => {
    if (props.disabled === true || !hasFileTransfer(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    setDragOver(true);
    if (dragTimerRef.current !== undefined) window.clearTimeout(dragTimerRef.current);
    dragTimerRef.current = window.setTimeout(() => {
      dragTimerRef.current = undefined;
      setDragOver(false);
    }, DRAG_OVER_RESET_MS);
  };

  return (
    <div className="jb-rt-editor" data-compact={props.compact === true} data-disabled={props.disabled === true}
      data-drag-over={dragOver} aria-label={props.ariaLabel?.trim() || '富文本编辑器'}
      onPointerDownCapture={markInteracted} onKeyDownCapture={markInteracted}
      onBeforeInputCapture={markInteracted} onPasteCapture={markInteracted} onCutCapture={markInteracted}
      onDragOver={handleEditorDragOver}
      onDragLeave={(ev) => {
        const related = ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
        if (!ev.currentTarget.contains(related)) clearDragOver();
      }}
      onDrop={(ev) => {
        clearDragOver();
        if (ev.defaultPrevented || props.disabled === true) return;
        const files = clipboardFiles.extractDataTransferFiles(ev.dataTransfer);
        if (files.length === 0) return;
        ev.preventDefault();
        void uploadAndInsertFiles(files);
      }}>
      <richTextParts.RichTextToolbar editor={editor} mode={mode} compact={props.compact} disabled={props.disabled}
        uploading={pendingUploads > 0} onToggleMode={handleToggleMode}
        onPickFiles={(files) => void uploadAndInsertFiles(files)} />
      {dragOver && <div className="jb-rt-drop-overlay" aria-hidden="true"><span>松开即可上传图片或附件</span></div>}
      {mode === 'wysiwyg' && (
        <div className="jb-rt-editor__surface" style={{ minHeight: resolvedMinH }}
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
          }}>
          <tiptapReact.EditorContent editor={editor} />
        </div>
      )}
      {mode === 'source' && (
        <div className="jb-rt-editor__source">
          <antd.Input.TextArea disabled={props.disabled} value={props.value}
            autoSize={{ minRows: sourceMinRows, maxRows: 16 }} placeholder={placeholderText}
            onChange={(ev) => { st.current.lastEmitted = ev.target.value; props.onChange(ev.target.value); }}
            onBlur={props.onBlur}
            onPaste={(ev) => {
              tryHandleImagePaste(ev.clipboardData, () => ev.preventDefault(), uploadAndInsertFiles);
            }}
            onKeyDown={(ev) => { tryHandleSubmitKey(ev, ev.nativeEvent.isComposing, props.onSubmitShortcut); }} />
        </div>
      )}
      <attachmentLightbox.AttachmentLightbox target={lightboxTarget} onClose={() => setLightboxTarget(undefined)} />
    </div>
  );
}
