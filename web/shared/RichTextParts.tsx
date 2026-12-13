/**
 * 积木 AI TipTap 3 富文本扩展集、自定义节点视图与工具栏组件（`RichTextParts`）。
 * 1. 自定义节点：实现 `ImageNode` 与 `AttachmentNode` 及对应 React NodeView，与 `@tiptap/markdown` 双向无损往返。
 * 2. 段落桥接：`ParagraphMarkdownBridge` 修复单图段落序列化与空段落保留。
 * 3. 格式化工具栏：`RichTextToolbar` 提供完整/紧凑双形态工具栏、超链接弹窗、图片/附件上传与源码切换。
 * 4. 调用方：`web/shared/RichTextEditor.tsx`。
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

//==========================================================
// 扩展配置契约、正则常量与图片/附件 React NodeView
//==========================================================

/** 图片节点扩展配置项契约（用于传递编辑器内点击图片触发灯箱的回调）。 */
export interface ImageNodeExtensionOptions {
  readonly onOpenImage?: (target: attachmentLightbox.LightboxImageTarget) => void; /** 点击缩略图打开大图灯箱回调 */
}

/** 站内附件与曲别针前缀链接匹配正则。 */
const ATTACHMENT_API_MD_RE = /^\[([^\]]+)\]\(((?:\.\/|\/)api\/attachments\/[^)\s]+)\)/u;
const ATTACHMENT_ICON_MD_RE = /^\[(📎\s+[^\]]+)\]\(([^)\s]+)\)/u;

/**
 * 安全读取节点属性字符串字段。
 * @param attrs 节点 attrs 字典。
 * @param key 目标属性键名。
 * @param fallback 缺失或非字符串时的默认返回值。
 * @returns 字符串属性值。
 */
function readAttr(attrs: Record<string, unknown> | undefined, key: string, fallback = ''): string {
  const raw = attrs?.[key];
  return typeof raw === 'string' ? raw : fallback;
}

/**
 * TipTap 编辑区内的内联图片节点 React NodeView 组件（缩略预览、点击灯箱放大与移除）。
 * @param props TipTap ReactNodeViewProps 注入属性。
 * @returns 图片卡片 JSX 元素。
 */
function ImageNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  // 1. 解析节点属性、附带鉴权的预览地址并注册灯箱打开回调
  const [loadFailed, setLoadFailed] = react.useState<boolean>(false);
  const attrs = props.node.attrs as Record<string, unknown>;
  const rawSrc = readAttr(attrs, 'src').trim();
  const displayAlt = readAttr(attrs, 'alt', '图片').trim() || '图片';
  const resolvedSrc = attachmentApi.resolveAttachmentHref({ rawUrl: rawSrc, download: false });

  react.useEffect(() => setLoadFailed(false), [resolvedSrc]);

  const extOpts = props.extension.options as ImageNodeExtensionOptions | undefined;
  /** 点击缩略图或放大按钮触发灯箱大图预览。 */
  const handleOpenZoom = (): void => {
    if (extOpts?.onOpenImage !== undefined && rawSrc.length > 0) extOpts.onOpenImage({ rawSrc, alt: displayAlt });
  };


  // 2. 渲染内联图片缩略预览、降级占位与底部放大/移除操作条
  return (
    <tiptapReact.NodeViewWrapper
      as="span" className="jb-rt-image-node" data-selected={props.selected} contentEditable={false}
    >
      {!loadFailed && resolvedSrc.length > 0 && (
        <img
          src={resolvedSrc} alt={displayAlt} className="jb-rt-image-node__img" referrerPolicy="no-referrer"
          onClick={handleOpenZoom} onError={() => setLoadFailed(true)}
        />
      )}
      {(loadFailed || resolvedSrc.length === 0) && (
        <span className="jb-rt-image-node__broken">
          <antdIcons.PictureOutlined />
          <span>{displayAlt}</span>
        </span>
      )}
      <span className="jb-rt-image-node__bar">
        <span className="jb-rt-image-node__name" title={displayAlt}>{displayAlt}</span>
        <span className="jb-rt-image-node__ops">
          {resolvedSrc.length > 0 && (
            <button
              type="button" className="jb-rt-node-btn" title="放大查看原图" aria-label="放大查看图片"
              onClick={handleOpenZoom}
            >
              <antdIcons.ZoomInOutlined />
            </button>
          )}
          <button
            type="button" className="jb-rt-node-btn jb-rt-node-btn--del" title="移除图片" aria-label="移除图片"
            onClick={() => props.deleteNode()}
          >
            <antdIcons.CloseOutlined />
          </button>
        </span>
      </span>
    </tiptapReact.NodeViewWrapper>
  );
}

/**
 * TipTap 编辑区内的通用文件附件胶囊卡片 React NodeView 组件（文件图标、体积、下载与移除）。
 * @param props TipTap ReactNodeViewProps 注入属性。
 * @returns 附件卡片 JSX 元素。
 */
function AttachmentNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const attrs = props.node.attrs as Record<string, unknown>;
  const rawHref = readAttr(attrs, 'href').trim();
  const displayName = readAttr(attrs, 'fileName', '附件').trim() || '附件';
  const sizeLabel = readAttr(attrs, 'sizeLabel').trim();
  const downloadHref = attachmentApi.resolveAttachmentHref({ rawUrl: rawHref, download: true });

  return (
    <tiptapReact.NodeViewWrapper
      as="span" className="jb-rt-attachment-node" data-selected={props.selected} contentEditable={false}
    >
      <span className="jb-rt-attachment-node__icon" aria-hidden="true">
        {markdownBody.renderFileTypeIcon({ fileName: displayName })}
      </span>
      <span className="jb-rt-attachment-node__name" title={displayName}>{displayName}</span>
      {sizeLabel.length > 0 && <span className="jb-rt-attachment-node__size">{sizeLabel}</span>}
      {downloadHref.length > 0 && (
        <a
          className="jb-rt-node-btn" href={downloadHref} download={displayName} title="下载附件"
          aria-label={`下载 ${displayName}`}
        >
          <antdIcons.DownloadOutlined />
        </a>
      )}
      <button
        type="button" className="jb-rt-node-btn jb-rt-node-btn--del" title="移除附件"
        aria-label={`移除 ${displayName}`} onClick={() => props.deleteNode()}
      >
        <antdIcons.CloseOutlined />
      </button>
    </tiptapReact.NodeViewWrapper>
  );
}

//==========================================================
// TipTap 自定义扩展定义（ImageNode / AttachmentNode / 段落桥接）
//==========================================================

/** 自定义内联图片原子节点（支持带鉴权缩略图预览、灯箱放大与 `![alt](src)` 无损双向往返）。 */
const ImageNode = tiptapCore.Node.create<ImageNodeExtensionOptions>({
  name: 'image', inline: true, group: 'inline', atom: true, selectable: true, draggable: true,
  /** 声明默认可配置灯箱回调项。 */
  addOptions() {
    return { onOpenImage: undefined };
  },
  /** 声明图片节点属性契约。 */
  addAttributes() {
    return { src: { default: '' }, alt: { default: '' }, title: { default: null } };
  },
  /** 解析粘贴或剪贴板中的 HTML img 标签。 */
  parseHTML() {
    return [{ tag: 'img[src]' }];
  },
  /** 序列化为标准 HTML img 元素。 */
  renderHTML({ HTMLAttributes }) {
    return ['img', tiptapCore.mergeAttributes(HTMLAttributes)];
  },
  /** 挂载 React NodeView 在编辑器中呈现缩略预览与放大/删除按钮。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(ImageNodeView);
  },
  markdownTokenName: 'image',
  /** 将 Marked image token 转换为 TipTap ImageNode JSON。 */
  parseMarkdown(token, helpers) {
    const rec = token as Record<string, unknown>;
    const src = readAttr(rec, 'href').trim();
    const alt = readAttr(rec, 'text');
    const rawTitle = readAttr(rec, 'title');
    return helpers.createNode('image', { src, alt, title: rawTitle.length > 0 ? rawTitle : null });
  },
  /** 将 ImageNode 序列化回标准 Markdown 图片语法。 */
  renderMarkdown(node) {
    const attrs = node.attrs as Record<string, unknown> | undefined;
    const alt = readAttr(attrs, 'alt');
    const src = readAttr(attrs, 'src');
    const title = readAttr(attrs, 'title');
    return title.length > 0 ? `![${alt}](${src} "${title}")` : `![${alt}](${src})`;
  },
});

/** 自定义内联通用文件附件节点（识别站内附件与 `[📎 文件名](url)`，绝不抢占 `![alt](url)` 图片语法）。 */
const AttachmentNode = tiptapCore.Node.create({
  name: 'attachment', inline: true, group: 'inline', atom: true, selectable: true, draggable: true,
  /** 声明附件链接、文件名与体积属性契约。 */
  addAttributes() {
    return { href: { default: '' }, fileName: { default: '附件' }, sizeLabel: { default: '' } };
  },
  /** 解析带 data-jb-attachment 标记的锚点 HTML。 */
  parseHTML() {
    return [{ tag: 'a[data-jb-attachment]' }];
  },
  /** 序列化为标准可点击附件锚点标签。 */
  renderHTML({ HTMLAttributes }) {
    const labelText = readAttr(HTMLAttributes as Record<string, unknown>, 'fileName') || '附件';
    return ['a', tiptapCore.mergeAttributes(HTMLAttributes, { 'data-jb-attachment': '1' }), labelText];
  },
  /** 挂载 React NodeView 在编辑器中呈现文件类型图标、体积、下载与移除操作。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(AttachmentNodeView);
  },
  markdownTokenName: 'attachment',
  markdownTokenizer: {
    name: 'attachment', level: 'inline',
    /** 查找首个非图片起头的附件链接起点索引。 */
    start(src: string): number {
      let pos = src.indexOf('[');
      while (pos >= 0) {
        const slice = pos === 0 || src[pos - 1] !== '!' ? src.slice(pos) : '';
        if (slice.length > 0 && (ATTACHMENT_API_MD_RE.test(slice) || ATTACHMENT_ICON_MD_RE.test(slice))) return pos;
        pos = src.indexOf('[', pos + 1);
      }
      return -1;
    },
    /** 从当前字符串头部抽取附件链接 token。 */
    tokenize(src: string) {
      const matched = ATTACHMENT_API_MD_RE.exec(src) ?? ATTACHMENT_ICON_MD_RE.exec(src);
      if (matched?.[1] === undefined || matched[2] === undefined) return undefined;
      return { type: 'attachment', raw: matched[0], text: matched[1], href: matched[2], tokens: [] };
    },
  },
  /** 将附件 Markdown token 解析为 TipTap AttachmentNode 节点。 */
  parseMarkdown(token, helpers) {
    const rec = token as Record<string, unknown>;
    const href = readAttr(rec, 'href').trim();
    const meta = markdownBody.parseAttachmentLinkMeta({ labelText: readAttr(rec, 'text'), href });
    return helpers.createNode('attachment', { href, fileName: meta.fileName, sizeLabel: meta.sizeLabel });
  },
  /** 将 AttachmentNode 序列化回 `[📎 文件名 (大小)](url)` 标准 Markdown 语法。 */
  renderMarkdown(node) {
    const attrs = node.attrs as Record<string, unknown> | undefined;
    const fileName = readAttr(attrs, 'fileName').trim() || '附件';
    const sizeLabel = readAttr(attrs, 'sizeLabel').trim();
    const href = readAttr(attrs, 'href').trim();
    const label = sizeLabel.length > 0 ? `📎 ${fileName} (${sizeLabel})` : `📎 ${fileName}`;
    return `[${label}](${href})`;
  },
});

/** 段落 Markdown 桥接扩展：保持单图段落 `![alt](src)` 仍包裹在 paragraph 内并保留空段落 `&nbsp;`。 */
const ParagraphMarkdownBridge = tiptapCore.Extension.create({
  name: 'paragraphImageMarkdown', priority: 1050, markdownTokenName: 'paragraph',
  /** 拦截仅包含单张图片的段落 token 并按行内节点包裹为 paragraph。 */
  parseMarkdown(token, helpers) {
    const tokens = token.tokens;
    if (tokens?.length !== 1 || tokens[0]?.type !== 'image') return [];
    return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
  },
  /** 完整兼容 StarterKit Paragraph 的 Markdown 序列化规则。 */
  renderMarkdown(node, helpers, ctx) {
    const content = node.content;
    if (!Array.isArray(content) || content.length === 0) {
      const prev = ctx.previousNode;
      if (prev?.type === 'paragraph' && (!Array.isArray(prev.content) || prev.content.length === 0)) return '&nbsp;';
      return '';
    }
    return helpers.renderChildren(content);
  },
});

/**
 * 组装 TipTap 富文本编辑器完整扩展数组（StarterKit + Placeholder + Markdown + ImageNode + AttachmentNode）。
 * 调用方：web/shared/RichTextEditor.tsx。
 * @param input 占位符文本与点击图片灯箱预览回调配置。
 * @returns TipTap Extensions 数组。
 */
export function buildRichTextExtensions(input: {
  readonly placeholder: string;                                                   /** 空编辑器占位提示文本 */
  readonly onOpenImage: (target: attachmentLightbox.LightboxImageTarget) => void; /** 点击图片打开灯箱回调 */
}): tiptapCore.Extensions {
  return [
    starterKit.StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false, autolink: true } }),
    tiptapExtensions.Placeholder.configure({ placeholder: input.placeholder }),
    tiptapMarkdown.Markdown,
    ParagraphMarkdownBridge,
    ImageNode.configure({ onOpenImage: input.onOpenImage }),
    AttachmentNode,
  ];
}

//==========================================================
// 富文本格式化工具栏组件（RichTextToolbar）
//==========================================================

/** 工具栏当前格式激活态快照结构。 */
interface ToolbarActiveState {
  readonly h1: boolean;          /** 一级标题激活态 */
  readonly h2: boolean;          /** 二级标题激活态 */
  readonly h3: boolean;          /** 三级标题激活态 */
  readonly bold: boolean;        /** 加粗激活态 */
  readonly italic: boolean;      /** 斜体激活态 */
  readonly strike: boolean;      /** 删除线激活态 */
  readonly code: boolean;        /** 行内代码激活态 */
  readonly bulletList: boolean;  /** 无序列表激活态 */
  readonly orderedList: boolean; /** 有序列表激活态 */
  readonly blockquote: boolean;  /** 引用块激活态 */
  readonly codeBlock: boolean;   /** 代码块激活态 */
  readonly link: boolean;        /** 超链接激活态 */
  readonly canUndo: boolean;     /** 是否可撤销 */
  readonly canRedo: boolean;     /** 是否可重做 */
}

/** 默认未就绪状态下的格式状态快照。 */
const EMPTY_TOOLBAR_STATE: ToolbarActiveState = {
  h1: false, h2: false, h3: false, bold: false, italic: false, strike: false, code: false,
  bulletList: false, orderedList: false, blockquote: false, codeBlock: false, link: false,
  canUndo: false, canRedo: false,
};

/**
 * 渲染单枚富文本工具栏图标按钮。
 * @param props 按钮标题、激活态、禁用态、点击回调与内容。
 * @returns 工具栏按钮 JSX 元素。
 */
function ToolbarBtn(props: {
  readonly title: string;           /** 鼠标悬停中文提示标题 */
  readonly active?: boolean;        /** 当前格式是否激活高亮 */
  readonly disabled?: boolean;      /** 按钮是否禁用 */
  readonly onClick: () => void;     /** 点击触发格式指令回调 */
  readonly children: react.ReactNode; /** 按钮内图标或短标签 */
}): react.JSX.Element {
  return (
    <antd.Tooltip title={props.title}>
      <button
        type="button" className="jb-rt-tool-btn" data-active={props.active === true}
        disabled={props.disabled === true} aria-label={props.title}
        onMouseDown={(ev) => ev.preventDefault()} onClick={props.onClick}
      >
        {props.children}
      </button>
    </antd.Tooltip>
  );
}

/**
 * 渲染 TipTap 富文本编辑器工具栏（支持完整版与紧凑版，内置链接弹窗与图片/附件上传按钮）。
 * 调用方：web/shared/RichTextEditor.tsx。
 * @param props 编辑器实例、模式状态、上传回调与紧凑开关。
 * @returns 工具栏 JSX 元素。
 */
export function RichTextToolbar(props: {
  readonly editor: tiptapReact.Editor | null;          /** 当前 TipTap 编辑器实例 */
  readonly mode: 'wysiwyg' | 'source';                 /** 当前展示模式 */
  readonly compact?: boolean;                          /** 是否启用紧凑工具栏 */
  readonly disabled?: boolean;                         /** 编辑器是否处于禁用只读态 */
  readonly uploading?: boolean;                        /** 是否正在上传附件或图片 */
  readonly onToggleMode: () => void;                   /** 切换「所见即所得 / 源码」回调 */
  readonly onPickFiles: (files: readonly File[]) => void; /** 选择本地图片或文件后回调 */
}): react.JSX.Element {
  // 1. 计算工具栏可用态、订阅编辑器格式激活快照与初始化本地输入引用
  const { editor } = props;
  const isSourceMode = props.mode === 'source';
  const formatDisabled = props.disabled === true || isSourceMode || editor === null;
  const uploadDisabled = props.disabled === true || props.uploading === true;
  const isCompact = props.compact === true;

  const [linkOpen, setLinkOpen] = react.useState<boolean>(false);
  const [linkUrlDraft, setLinkUrlDraft] = react.useState<string>('');
  const imageInputRef = react.useRef<HTMLInputElement | null>(null);
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);

  const state = tiptapReact.useEditorState({
    editor,
    selector: (ctx): ToolbarActiveState => {
      const ed = ctx.editor;
      if (ed === null) return EMPTY_TOOLBAR_STATE;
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


  // 2. 封装链式格式命令、超链接气泡回显提交及本地文件选择回调
  /** 聚焦编辑器并执行指定格式链式命令。 */
  const execCmd = (fn: (chain: ReturnType<tiptapReact.Editor['chain']>) => { run: () => boolean }): void => {
    if (editor !== null) fn(editor.chain().focus()).run();
  };

  /** 打开或关闭超链接编辑气泡，并在打开时回显选区已有链接。 */
  const handleOpenLinkPopover = (nextOpen: boolean): void => {
    if (nextOpen && editor !== null) {
      const attrs = editor.getAttributes('link') as Record<string, unknown>;
      setLinkUrlDraft(typeof attrs.href === 'string' ? attrs.href : '');
    }
    setLinkOpen(nextOpen);
  };

  /** 应用或移除当前选区的超链接。 */
  const handleApplyLink = (): void => {
    if (editor === null) return;
    const cleanUrl = linkUrlDraft.trim();
    if (cleanUrl.length === 0) editor.chain().focus().unsetLink().run();
    else editor.chain().focus().extendMarkRange('link').setLink({ href: cleanUrl }).run();
    setLinkOpen(false);
  };

  /** 读取文件选择器选中的文件并派发给上传管线。 */
  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const fileList = ev.target.files;
    if (fileList === null || fileList.length === 0) return;
    const picked: File[] = [];
    for (let idx = 0; idx < fileList.length; idx += 1) {
      const f = fileList.item(idx);
      if (f !== null) picked.push(f);
    }
    ev.target.value = '';
    if (picked.length > 0) props.onPickFiles(picked);
  };

  const headingLevels: readonly (1 | 2 | 3)[] = [1, 2, 3];
  const headingLabels = ['一级标题 (H1)', '二级标题 (H2)', '三级标题 (H3)'];
  const headingActives = [state.h1, state.h2, state.h3];


  // 3. 渲染分组格式按钮、超链接/图片/附件操作以及右侧模式切换按钮
  return (
    <div className="jb-rt-toolbar" data-compact={isCompact} role="toolbar" aria-label="富文本格式工具栏">
      <input
        ref={imageInputRef} type="file" accept="image/*" multiple className="jb-rt-hidden-input"
        aria-hidden="true" tabIndex={-1} onChange={handleFileInputChange}
      />
      <input
        ref={fileInputRef} type="file" multiple className="jb-rt-hidden-input"
        aria-hidden="true" tabIndex={-1} onChange={handleFileInputChange}
      />

      <div className="jb-rt-toolbar__left">
        {!isCompact && (
          <div className="jb-rt-toolbar__group">
            {headingLevels.map((lvl, idx) => (
              <ToolbarBtn
                key={lvl} title={headingLabels[idx] ?? `H${String(lvl)}`} active={headingActives[idx]}
                disabled={formatDisabled} onClick={() => execCmd((c) => c.toggleHeading({ level: lvl }))}
              >
                <span className="jb-rt-tool-btn__txt">H{String(lvl)}</span>
              </ToolbarBtn>
            ))}
          </div>
        )}

        <div className="jb-rt-toolbar__group">
          <ToolbarBtn
            title="加粗" active={state.bold} disabled={formatDisabled} onClick={() => execCmd((c) => c.toggleBold())}
          >
            <antdIcons.BoldOutlined />
          </ToolbarBtn>
          <ToolbarBtn
            title="斜体" active={state.italic} disabled={formatDisabled}
            onClick={() => execCmd((c) => c.toggleItalic())}
          >
            <antdIcons.ItalicOutlined />
          </ToolbarBtn>
          {!isCompact && (
            <ToolbarBtn
              title="删除线" active={state.strike} disabled={formatDisabled}
              onClick={() => execCmd((c) => c.toggleStrike())}
            >
              <antdIcons.StrikethroughOutlined />
            </ToolbarBtn>
          )}
          <ToolbarBtn
            title="行内代码" active={state.code} disabled={formatDisabled}
            onClick={() => execCmd((c) => c.toggleCode())}
          >
            <antdIcons.CodeOutlined />
          </ToolbarBtn>
        </div>

        <div className="jb-rt-toolbar__group">
          <ToolbarBtn
            title="无序列表" active={state.bulletList} disabled={formatDisabled}
            onClick={() => execCmd((c) => c.toggleBulletList())}
          >
            <antdIcons.UnorderedListOutlined />
          </ToolbarBtn>
          {!isCompact && (
            <ToolbarBtn
              title="有序列表" active={state.orderedList} disabled={formatDisabled}
              onClick={() => execCmd((c) => c.toggleOrderedList())}
            >
              <antdIcons.OrderedListOutlined />
            </ToolbarBtn>
          )}
          {!isCompact && (
            <ToolbarBtn
              title="引用块" active={state.blockquote} disabled={formatDisabled}
              onClick={() => execCmd((c) => c.toggleBlockquote())}
            >
              <antdIcons.MenuUnfoldOutlined />
            </ToolbarBtn>
          )}
          <ToolbarBtn
            title="代码块" active={state.codeBlock} disabled={formatDisabled}
            onClick={() => execCmd((c) => c.toggleCodeBlock())}
          >
            <antdIcons.FileTextOutlined />
          </ToolbarBtn>
          {!isCompact && (
            <ToolbarBtn title="分割线" disabled={formatDisabled} onClick={() => execCmd((c) => c.setHorizontalRule())}>
              <antdIcons.LineOutlined />
            </ToolbarBtn>
          )}
        </div>

        <div className="jb-rt-toolbar__group">
          <antd.Popover
            open={linkOpen} onOpenChange={handleOpenLinkPopover} trigger="click" title="插入或编辑超链接"
            content={
              <div className="jb-rt-link-pop">
                <antd.Input
                  size="small" value={linkUrlDraft} placeholder="https://..."
                  onChange={(ev) => setLinkUrlDraft(ev.target.value)} onPressEnter={handleApplyLink}
                />
                <div className="jb-rt-link-pop__actions">
                  {state.link && (
                    <antd.Button
                      size="small" danger
                      onClick={() => {
                        execCmd((c) => c.unsetLink());
                        setLinkOpen(false);
                      }}
                    >
                      移除
                    </antd.Button>
                  )}
                  <antd.Button size="small" type="primary" onClick={handleApplyLink}>确定</antd.Button>
                </div>
              </div>
            }
          >
            <span>
              <ToolbarBtn title="插入链接" active={state.link} disabled={formatDisabled} onClick={() => undefined}>
                <antdIcons.LinkOutlined />
              </ToolbarBtn>
            </span>
          </antd.Popover>
          <ToolbarBtn title="上传图片（支持粘贴或拖拽）" disabled={uploadDisabled} onClick={() => imageInputRef.current?.click()}>
            <antdIcons.PictureOutlined />
          </ToolbarBtn>
          <ToolbarBtn title="挂载文件附件（支持拖拽上传）" disabled={uploadDisabled} onClick={() => fileInputRef.current?.click()}>
            <antdIcons.PaperClipOutlined />
          </ToolbarBtn>
        </div>

        <div className="jb-rt-toolbar__group">
          <ToolbarBtn title="撤销" disabled={formatDisabled || !state.canUndo} onClick={() => execCmd((c) => c.undo())}>
            <antdIcons.UndoOutlined />
          </ToolbarBtn>
          <ToolbarBtn title="重做" disabled={formatDisabled || !state.canRedo} onClick={() => execCmd((c) => c.redo())}>
            <antdIcons.RedoOutlined />
          </ToolbarBtn>
        </div>
      </div>

      <div className="jb-rt-toolbar__right">
        {props.uploading === true && (
          <span className="jb-rt-toolbar__uploading">
            <antd.Spin size="small" />
            <span>上传中…</span>
          </span>
        )}
        <antd.Tooltip title={isSourceMode ? '切换回所见即所得富文本视图' : '切换为 Markdown 源码编辑'}>
          <button
            type="button" className="jb-rt-mode-btn" data-active={isSourceMode}
            disabled={props.disabled === true} onClick={props.onToggleMode}
          >
            {isSourceMode ? <antdIcons.FormOutlined /> : <antdIcons.CodeOutlined />}
            <span>{isSourceMode ? '可视化' : '源码'}</span>
          </button>
        </antd.Tooltip>
      </div>
    </div>
  );
}
