/**
 * 积木 AI TipTap 3 富文本扩展集、自定义节点视图与工具栏组件（`RichTextParts`）。
 */
import * as antdIcons from '@ant-design/icons';
import * as tiptapCore from '@tiptap/core';
import * as tiptapExtensions from '@tiptap/extensions';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapReact from '@tiptap/react';
import * as starterKit from '@tiptap/starter-kit';
import * as antd from 'antd';
import * as react from 'react';
import * as attachmentApi from '../core/ApiClient.ts';
import type * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as markdownBody from './MarkdownBody.tsx';


// ======================================= 扩展配置契约、正则常量与图片/附件 React NodeView =======================================

interface ImageNodeExtensionOptions {
  readonly onOpenImage?: (target: attachmentLightbox.LightboxImageTarget) => void;
}
const ATTACHMENT_API_MD_RE = /^\[([^\]]+)\]\(((?:\.\/|\/)api\/attachments\/[^)\s]+)\)/u;
const ATTACHMENT_ICON_MD_RE = /^\[(📎\s+[^\]]+)\]\(([^)\s]+)\)/u;

function readAttr(attrs: Record<string, unknown> | undefined, key: string, fallback = ''): string {
  const raw = attrs?.[key];
  return typeof raw === 'string' ? raw : fallback;
}

function ImageNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const [loadFailed, setLoadFailed] = react.useState(false);
  const attrs = props.node.attrs as Record<string, unknown>;
  const rawSrc = readAttr(attrs, 'src').trim();
  const displayAlt = readAttr(attrs, 'alt', '图片').trim() || '图片';
  const resolvedSrc = attachmentApi.resolveAttachmentHref({ rawUrl: rawSrc, download: false });
  react.useEffect(() => setLoadFailed(false), [resolvedSrc]);

  const extOpts = props.extension.options as ImageNodeExtensionOptions | undefined;
  const handleOpenZoom = (): void => {
    if (extOpts?.onOpenImage && rawSrc) extOpts.onOpenImage({ rawSrc, alt: displayAlt });
  };
  return (
    <tiptapReact.NodeViewWrapper as="span" className="jb-rt-image-node"
      data-selected={props.selected} contentEditable={false}>
      {!loadFailed && resolvedSrc && (
        <img src={resolvedSrc} alt={displayAlt} className="jb-rt-image-node__img"
          referrerPolicy="no-referrer" onClick={handleOpenZoom} onError={() => setLoadFailed(true)} />
      )}
      {(loadFailed || !resolvedSrc) && (
        <span className="jb-rt-image-node__broken"><antdIcons.PictureOutlined /><span>{displayAlt}</span></span>
      )}
      <span className="jb-rt-image-node__bar">
        <span className="jb-rt-image-node__name" title={displayAlt}>{displayAlt}</span>
        <span className="jb-rt-image-node__ops">
          {resolvedSrc && (
            <button type="button" className="jb-rt-node-btn" title="放大查看原图" aria-label="放大查看图片"
              onClick={handleOpenZoom}><antdIcons.ZoomInOutlined /></button>
          )}
          <button type="button" className="jb-rt-node-btn jb-rt-node-btn--del" title="移除图片" aria-label="移除图片"
            onClick={() => props.deleteNode()}><antdIcons.CloseOutlined /></button>
        </span>
      </span>
    </tiptapReact.NodeViewWrapper>
  );
}

function AttachmentNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const attrs = props.node.attrs as Record<string, unknown>;
  const rawHref = readAttr(attrs, 'href').trim();
  const displayName = readAttr(attrs, 'fileName', '附件').trim() || '附件';
  const sizeLabel = readAttr(attrs, 'sizeLabel').trim();
  const downloadHref = attachmentApi.resolveAttachmentHref({ rawUrl: rawHref, download: true });
  return (
    <tiptapReact.NodeViewWrapper as="span" className="jb-rt-attachment-node"
      data-selected={props.selected} contentEditable={false}>
      <span className="jb-rt-attachment-node__icon" aria-hidden="true">
        {markdownBody.renderFileTypeIcon({ fileName: displayName })}
      </span>
      <span className="jb-rt-attachment-node__name" title={displayName}>{displayName}</span>
      {sizeLabel && <span className="jb-rt-attachment-node__size">{sizeLabel}</span>}
      {downloadHref && (
        <a className="jb-rt-node-btn" href={downloadHref} download={displayName} title="下载附件"
          aria-label={`下载 ${displayName}`}><antdIcons.DownloadOutlined /></a>
      )}
      <button type="button" className="jb-rt-node-btn jb-rt-node-btn--del" title="移除附件"
        aria-label={`移除 ${displayName}`} onClick={() => props.deleteNode()}><antdIcons.CloseOutlined /></button>
    </tiptapReact.NodeViewWrapper>
  );
}


// ================================= TipTap 自定义扩展定义（ImageNode / AttachmentNode / 段落桥接） =================================

const ImageNode = tiptapCore.Node.create<ImageNodeExtensionOptions>({
  name: 'image', inline: true, group: 'inline', atom: true, selectable: true, draggable: true,
  addOptions: () => ({ onOpenImage: undefined }),
  addAttributes: () => ({ src: { default: '' }, alt: { default: '' }, title: { default: null } }),
  parseHTML: () => [{ tag: 'img[src]' }],
  renderHTML: ({ HTMLAttributes }) => ['img', tiptapCore.mergeAttributes(HTMLAttributes)],
  addNodeView: () => tiptapReact.ReactNodeViewRenderer(ImageNodeView),
  markdownTokenName: 'image',
  parseMarkdown(token, helpers) {
    const rec = token as Record<string, unknown>;
    const rawTitle = readAttr(rec, 'title');
    return helpers.createNode('image', {
      src: readAttr(rec, 'href').trim(), alt: readAttr(rec, 'text'), title: rawTitle || null,
    });
  },
  renderMarkdown(node) {
    const attrs = node.attrs as Record<string, unknown> | undefined;
    const alt = readAttr(attrs, 'alt');
    const src = readAttr(attrs, 'src');
    const title = readAttr(attrs, 'title');
    return title ? `![${alt}](${src} "${title}")` : `![${alt}](${src})`;
  },
});

const AttachmentNode = tiptapCore.Node.create({
  name: 'attachment', inline: true, group: 'inline', atom: true, selectable: true, draggable: true,
  addAttributes: () => ({ href: { default: '' }, fileName: { default: '附件' }, sizeLabel: { default: '' } }),
  parseHTML: () => [{ tag: 'a[data-jb-attachment]' }],
  renderHTML({ HTMLAttributes }) {
    const labelText = readAttr(HTMLAttributes as Record<string, unknown>, 'fileName') || '附件';
    return ['a', tiptapCore.mergeAttributes(HTMLAttributes, { 'data-jb-attachment': '1' }), labelText];
  },
  addNodeView: () => tiptapReact.ReactNodeViewRenderer(AttachmentNodeView),
  markdownTokenName: 'attachment',
  markdownTokenizer: {
    name: 'attachment', level: 'inline',
    start(src: string): number {
      let pos = src.indexOf('[');
      while (pos >= 0) {
        let slice = '';
        if (pos === 0 || src[pos - 1] !== '!') slice = src.slice(pos);
        if (slice && (ATTACHMENT_API_MD_RE.test(slice) || ATTACHMENT_ICON_MD_RE.test(slice))) return pos;
        pos = src.indexOf('[', pos + 1);
      }
      return -1;
    },
    tokenize(src: string) {
      const m = ATTACHMENT_API_MD_RE.exec(src) ?? ATTACHMENT_ICON_MD_RE.exec(src);
      if (!m?.[1] || !m[2]) return undefined;
      return { type: 'attachment', raw: m[0], text: m[1], href: m[2], tokens: [] };
    },
  },
  parseMarkdown(token, helpers) {
    const rec = token as Record<string, unknown>;
    const href = readAttr(rec, 'href').trim();
    const meta = markdownBody.parseAttachmentLinkMeta({ labelText: readAttr(rec, 'text'), href });
    return helpers.createNode('attachment', { href, fileName: meta.fileName, sizeLabel: meta.sizeLabel });
  },
  renderMarkdown(node) {
    const attrs = node.attrs as Record<string, unknown> | undefined;
    const fileName = readAttr(attrs, 'fileName').trim() || '附件';
    const sizeLabel = readAttr(attrs, 'sizeLabel').trim();
    const label = sizeLabel ? `📎 ${fileName} (${sizeLabel})` : `📎 ${fileName}`;
    return `[${label}](${readAttr(attrs, 'href').trim()})`;
  },
});

const ParagraphMarkdownBridge = tiptapCore.Extension.create({
  name: 'paragraphImageMarkdown', priority: 1050, markdownTokenName: 'paragraph',
  parseMarkdown(token, helpers) {
    if (token.tokens?.length !== 1 || token.tokens[0]?.type !== 'image') return [];
    return helpers.createNode('paragraph', undefined, helpers.parseInline(token.tokens));
  },
  renderMarkdown(node, helpers, ctx) {
    if (!Array.isArray(node.content) || node.content.length === 0) {
      const prev = ctx.previousNode;
      if (prev?.type === 'paragraph' && (!Array.isArray(prev.content) || prev.content.length === 0)) return '&nbsp;';
      return '';
    }
    return helpers.renderChildren(node.content);
  },
});

/** 组装 TipTap 富文本编辑器完整扩展数组。 */
export function buildRichTextExtensions(input: {
  readonly placeholder: string; readonly onOpenImage: (target: attachmentLightbox.LightboxImageTarget) => void;
}): tiptapCore.Extensions {
  return [
    starterKit.StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false, autolink: true } }),
    tiptapExtensions.Placeholder.configure({ placeholder: input.placeholder }),
    tiptapMarkdown.Markdown, ParagraphMarkdownBridge,
    ImageNode.configure({ onOpenImage: input.onOpenImage }), AttachmentNode,
  ];
}


// ======================================= 富文本格式化工具栏组件（RichTextToolbar） =======================================

interface ToolbarActiveState {
  readonly h1: boolean; readonly h2: boolean; readonly h3: boolean; readonly bold: boolean; readonly italic: boolean;
  readonly strike: boolean; readonly code: boolean; readonly bulletList: boolean; readonly orderedList: boolean;
  readonly blockquote: boolean; readonly codeBlock: boolean; readonly link: boolean;
  readonly canUndo: boolean; readonly canRedo: boolean;
}
const EMPTY_TOOLBAR_STATE: ToolbarActiveState = {
  h1: false, h2: false, h3: false, bold: false, italic: false, strike: false, code: false,
  bulletList: false, orderedList: false, blockquote: false, codeBlock: false,
  link: false, canUndo: false, canRedo: false,
};

function ToolbarBtn(props: {
  readonly title: string; readonly active?: boolean; readonly disabled?: boolean;
  readonly onClick: () => void; readonly children: react.ReactNode;
}): react.JSX.Element {
  return (
    <antd.Tooltip title={props.title}>
      <button type="button" className="jb-rt-tool-btn" data-active={props.active === true}
        disabled={props.disabled === true} aria-label={props.title}
        onMouseDown={(ev) => ev.preventDefault()} onClick={props.onClick}>{props.children}</button>
    </antd.Tooltip>
  );
}

/** 渲染 TipTap 富文本编辑器工具栏（支持完整版与紧凑版，内置链接弹窗与图片/附件上传）。 */
export function RichTextToolbar(props: {
  readonly editor: tiptapReact.Editor | null; readonly mode: 'wysiwyg' | 'source'; readonly compact?: boolean;
  readonly disabled?: boolean; readonly uploading?: boolean;
  readonly onToggleMode: () => void; readonly onPickFiles: (files: readonly File[]) => void;
}): react.JSX.Element {
  const { editor } = props;
  const isSourceMode = props.mode === 'source';
  const formatDisabled = props.disabled === true || isSourceMode || editor === null;
  const uploadDisabled = props.disabled === true || props.uploading === true;
  const isCompact = props.compact === true;
  const [linkOpen, setLinkOpen] = react.useState(false);
  const [linkUrlDraft, setLinkUrlDraft] = react.useState('');
  const imageInputRef = react.useRef<HTMLInputElement | null>(null);
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);

  const state = tiptapReact.useEditorState({
    editor,
    selector: (ctx): ToolbarActiveState => {
      const ed = ctx.editor;
      if (!ed) return EMPTY_TOOLBAR_STATE;
      return {
        h1: ed.isActive('heading', { level: 1 }), h2: ed.isActive('heading', { level: 2 }),
        h3: ed.isActive('heading', { level: 3 }), bold: ed.isActive('bold'), italic: ed.isActive('italic'),
        strike: ed.isActive('strike'), code: ed.isActive('code'), bulletList: ed.isActive('bulletList'),
        orderedList: ed.isActive('orderedList'), blockquote: ed.isActive('blockquote'),
        codeBlock: ed.isActive('codeBlock'), link: ed.isActive('link'),
        canUndo: ed.can().chain().focus().undo().run(), canRedo: ed.can().chain().focus().redo().run(),
      };
    },
  }) ?? EMPTY_TOOLBAR_STATE;

  type ChainFn = (c: ReturnType<tiptapReact.Editor['chain']>) => { run: () => boolean };
  const execCmd = (fn: ChainFn): void => { if (editor) fn(editor.chain().focus()).run(); };

  const handleOpenLinkPopover = (nextOpen: boolean): void => {
    if (nextOpen && editor) {
      const attrs = editor.getAttributes('link') as Record<string, unknown>;
      setLinkUrlDraft(typeof attrs.href === 'string' ? attrs.href : '');
    }
    setLinkOpen(nextOpen);
  };
  const handleApplyLink = (): void => {
    if (!editor) return;
    const cleanUrl = linkUrlDraft.trim();
    if (!cleanUrl) editor.chain().focus().unsetLink().run();
    else editor.chain().focus().extendMarkRange('link').setLink({ href: cleanUrl }).run();
    setLinkOpen(false);
  };
  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const picked = Array.from(ev.target.files ?? []);
    ev.target.value = '';
    if (picked.length > 0) props.onPickFiles(picked);
  };

  type BtnSpec = {
    readonly key: string; readonly title: string; readonly active?: boolean;
    readonly hideCompact?: boolean; readonly icon: react.ReactNode; readonly run: ChainFn;
  };
  const inlineBtns: readonly BtnSpec[] = [
    { key: 'b', title: '加粗', active: state.bold, icon: <antdIcons.BoldOutlined />, run: (c) => c.toggleBold() },
    { key: 'i', title: '斜体', active: state.italic, icon: <antdIcons.ItalicOutlined />, run: (c) => c.toggleItalic() },
    {
      key: 's', title: '删除线', active: state.strike, hideCompact: true,
      icon: <antdIcons.StrikethroughOutlined />, run: (c) => c.toggleStrike(),
    },
    { key: 'c', title: '行内代码', active: state.code, icon: <antdIcons.CodeOutlined />, run: (c) => c.toggleCode() },
  ];
  const blockBtns: readonly BtnSpec[] = [
    {
      key: 'ul', title: '无序列表', active: state.bulletList,
      icon: <antdIcons.UnorderedListOutlined />, run: (c) => c.toggleBulletList(),
    },
    {
      key: 'ol', title: '有序列表', active: state.orderedList, hideCompact: true,
      icon: <antdIcons.OrderedListOutlined />, run: (c) => c.toggleOrderedList(),
    },
    {
      key: 'bq', title: '引用块', active: state.blockquote, hideCompact: true,
      icon: <antdIcons.MenuUnfoldOutlined />, run: (c) => c.toggleBlockquote(),
    },
    {
      key: 'cb', title: '代码块', active: state.codeBlock,
      icon: <antdIcons.FileTextOutlined />, run: (c) => c.toggleCodeBlock(),
    },
    {
      key: 'hr', title: '分割线', hideCompact: true,
      icon: <antdIcons.LineOutlined />, run: (c) => c.setHorizontalRule(),
    },
  ];
  const renderGroup = (items: readonly BtnSpec[]) => (
    <div className="jb-rt-toolbar__group">
      {items.filter((b) => !isCompact || !b.hideCompact).map((b) => (
        <ToolbarBtn key={b.key} title={b.title} active={b.active} disabled={formatDisabled}
          onClick={() => execCmd(b.run)}>{b.icon}</ToolbarBtn>
      ))}
    </div>
  );
  const headings: readonly [1 | 2 | 3, string, boolean][] = [
    [1, '一级标题 (H1)', state.h1], [2, '二级标题 (H2)', state.h2], [3, '三级标题 (H3)', state.h3],
  ];

  return (
    <div className="jb-rt-toolbar" data-compact={isCompact} role="toolbar" aria-label="富文本格式工具栏">
      <input ref={imageInputRef} type="file" accept="image/*" multiple className="jb-rt-hidden-input"
        aria-hidden="true" tabIndex={-1} onChange={handleFileInputChange} />
      <input ref={fileInputRef} type="file" multiple className="jb-rt-hidden-input"
        aria-hidden="true" tabIndex={-1} onChange={handleFileInputChange} />

      <div className="jb-rt-toolbar__left">
        {!isCompact && (
          <div className="jb-rt-toolbar__group">
            {headings.map(([lvl, label, act]) => (
              <ToolbarBtn key={lvl} title={label} active={act} disabled={formatDisabled}
                onClick={() => execCmd((c) => c.toggleHeading({ level: lvl }))}>
                <span className="jb-rt-tool-btn__txt">H{String(lvl)}</span>
              </ToolbarBtn>
            ))}
          </div>
        )}
        {renderGroup(inlineBtns)}
        {renderGroup(blockBtns)}
        <div className="jb-rt-toolbar__group">
          <antd.Popover open={linkOpen} onOpenChange={handleOpenLinkPopover} trigger="click" title="插入或编辑超链接"
            content={(
              <div className="jb-rt-link-pop">
                <antd.Input size="small" value={linkUrlDraft} placeholder="https://..."
                  onChange={(ev) => setLinkUrlDraft(ev.target.value)} onPressEnter={handleApplyLink} />
                <div className="jb-rt-link-pop__actions">
                  {state.link && (
                    <antd.Button size="small" danger
                      onClick={() => { execCmd((c) => c.unsetLink()); setLinkOpen(false); }}>移除</antd.Button>
                  )}
                  <antd.Button size="small" type="primary" onClick={handleApplyLink}>确定</antd.Button>
                </div>
              </div>
            )}>
            <span>
              <ToolbarBtn title="插入链接" active={state.link} disabled={formatDisabled} onClick={() => undefined}>
                <antdIcons.LinkOutlined />
              </ToolbarBtn>
            </span>
          </antd.Popover>
          <ToolbarBtn title="上传图片（支持粘贴或拖拽）" disabled={uploadDisabled}
            onClick={() => imageInputRef.current?.click()}><antdIcons.PictureOutlined /></ToolbarBtn>
          <ToolbarBtn title="挂载文件附件（支持拖拽上传）" disabled={uploadDisabled}
            onClick={() => fileInputRef.current?.click()}><antdIcons.PaperClipOutlined /></ToolbarBtn>
        </div>
        <div className="jb-rt-toolbar__group">
          <ToolbarBtn title="撤销" disabled={formatDisabled || !state.canUndo}
            onClick={() => execCmd((c) => c.undo())}><antdIcons.UndoOutlined /></ToolbarBtn>
          <ToolbarBtn title="重做" disabled={formatDisabled || !state.canRedo}
            onClick={() => execCmd((c) => c.redo())}><antdIcons.RedoOutlined /></ToolbarBtn>
        </div>
      </div>

      <div className="jb-rt-toolbar__right">
        {props.uploading === true && (
          <span className="jb-rt-toolbar__uploading"><antd.Spin size="small" /><span>上传中…</span></span>
        )}
        <antd.Tooltip title={isSourceMode ? '切换回所见即所得富文本视图' : '切换为 Markdown 源码编辑'}>
          <button type="button" className="jb-rt-mode-btn" data-active={isSourceMode}
            disabled={props.disabled === true} onClick={props.onToggleMode}>
            {isSourceMode ? <antdIcons.FormOutlined /> : <antdIcons.CodeOutlined />}
            <span>{isSourceMode ? '可视化' : '源码'}</span>
          </button>
        </antd.Tooltip>
      </div>
    </div>
  );
}
