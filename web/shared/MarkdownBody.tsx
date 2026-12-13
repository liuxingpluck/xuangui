/**
 * 积木 AI 全站共用 GFM Markdown 渲染组件（`MarkdownBody`）。
 * 1. 代码与画布：代码块右上角提供一键复制；自动识别 `jimu-canvas` / `mindmap` / `flowchart` 围栏并委派 `ChatCanvasCard`。
 * 2. 图片与附件：图片自动渲染为自适应缩略预览，点击触发 `AttachmentLightbox` 高清灯箱；站内附件渲染为带图标与体积标签的下载卡片。
 * 3. 站内路由与安全拦截：站内深链原地无刷跳转，`prompts/` 与外链拦截至 `InAppContentModal` 应用内查看。
 * 4. 调用方：`App.tsx`、`ChatTurnCards.tsx`、`MapInspectorParts.tsx`、`SessionLogDrawer.tsx` 及知识库/清单视图。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import type { Components as MarkdownComponents } from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as apiClient from '../core/ApiClient.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as chatCanvasCard from './ChatCanvasCard.tsx';
import * as canvasParser from './ChatCanvasParser.ts';
import * as inAppModal from './InAppContentModal.tsx';

//==========================================================
// 正则常量、文件类型图标映射与纯文本提取工具
//==========================================================

/** 代码语言、附件体积后缀与产物会话编号提取正则。 */
const CODE_LANG_CLASS_RE = /\blanguage-([a-zA-Z0-9_-]+)/u;
const ATTACHMENT_SIZE_SUFFIX_RE = /^(.*)\s+\((\d+(?:\.\d+)?\s*(?:B|KB|MB|GB))\)$/iu;
const ARTIFACT_SID_PREFIX_RE = /^(\d{20})_/u;

/** Markdown 正文渲染组件属性。 */
export interface MarkdownBodyProps {
  readonly markdownText: string; /** 待渲染的 GFM Markdown 原文字符串 */
  readonly sessionId?: string;   /** 可选关联 20 位会话编号（用于解析提示词或大工具弹窗） */
}

/** 文件扩展名到图标类别的查表。 */
const FILE_EXT_ICON_KIND = new Map<string, 'pdf' | 'image' | 'zip' | 'excel' | 'word' | 'text'>([
  ['pdf', 'pdf'], ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['gif', 'image'], ['webp', 'image'],
  ['svg', 'image'], ['zip', 'zip'], ['rar', 'zip'], ['7z', 'zip'], ['tar', 'zip'], ['gz', 'zip'],
  ['csv', 'excel'], ['xls', 'excel'], ['xlsx', 'excel'], ['doc', 'word'], ['docx', 'word'],
  ['md', 'text'], ['txt', 'text'], ['log', 'text'], ['json', 'text'], ['ts', 'text'], ['tsx', 'text'],
  ['js', 'text'], ['py', 'text'],
]);

/**
 * 根据文件名扩展名返回对应的文件类型图标。
 * @param input 包含文件名的参数对象。
 * @returns Ant Design 文件图标元素。
 */
export function renderFileTypeIcon(input: {
  readonly fileName: string; /** 文件名称字符串 */
}): react.JSX.Element {
  const clean = input.fileName.trim().toLowerCase();
  const dotIdx = clean.lastIndexOf('.');
  const ext = dotIdx >= 0 && dotIdx + 1 < clean.length ? clean.slice(dotIdx + 1) : '';
  const kind = FILE_EXT_ICON_KIND.get(ext);
  if (kind === 'pdf') return <antdIcons.FilePdfOutlined />;
  if (kind === 'image') return <antdIcons.FileImageOutlined />;
  if (kind === 'zip') return <antdIcons.FileZipOutlined />;
  if (kind === 'excel') return <antdIcons.FileExcelOutlined />;
  if (kind === 'word') return <antdIcons.FileWordOutlined />;
  if (kind === 'text') return <antdIcons.FileTextOutlined />;
  return <antdIcons.FileOutlined />;
}

/**
 * 从链接文本和地址中解析展示文件名与可选尺寸标签。
 * @param input 链接纯文本与原始地址。
 * @returns 拆解后的文件名与可选体积标签。
 */
export function parseAttachmentLinkMeta(input: {
  readonly labelText: string; /** 链接纯文本内容 */
  readonly href: string;      /** 原始链接目标地址 */
}): {
  readonly fileName: string;  /** 干净文件名 */
  readonly sizeLabel: string; /** 可选文件体积标签 */
} {
  const stripped = input.labelText.replace(/^📎\s*/u, '').trim();
  const matched = ATTACHMENT_SIZE_SUFFIX_RE.exec(stripped);
  if (matched !== null) {
    return { fileName: matched[1]?.trim() || '附件', sizeLabel: matched[2]?.trim() ?? '' };
  }
  if (stripped.length > 0) return { fileName: stripped, sizeLabel: '' };
  const tail = input.href.split('?')[0]?.split('/').pop()?.trim() ?? '';
  return { fileName: tail.length > 0 ? tail : '附件', sizeLabel: '' };
}

/**
 * 递归提取 React 子节点中的纯文本内容（供代码块复制、画布与附件标签识别）。
 * @param node 待提取的 React 子节点。
 * @returns 拼接后的纯文本字符串。
 */
function extractNodeText(node: react.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return (node as readonly react.ReactNode[]).map(extractNodeText).join('');
  if (react.isValidElement<{ readonly children?: react.ReactNode }>(node)) return extractNodeText(node.props.children);
  return '';
}

/**
 * 从 pre 节点子树中检测是否属于 jimu-canvas / mindmap / flowchart 围栏代码块。
 * @param children pre 容器传入的直接子节点。
 * @returns 命中画布语言时返回语言与源码，否则返回 undefined。
 */
function detectCanvasCodeBlock(children: react.ReactNode): {
  readonly lang: string;    /** 围栏代码块语言标识 */
  readonly rawCode: string; /** 提取到的原始 JSON 源码文本 */
} | undefined {
  const candidates = Array.isArray(children) ? (children as readonly react.ReactNode[]) : [children];
  for (const child of candidates) {
    if (!react.isValidElement<{ readonly className?: unknown; readonly children?: react.ReactNode }>(child)) continue;
    if (typeof child.props.className !== 'string') continue;
    const lang = CODE_LANG_CLASS_RE.exec(child.props.className)?.[1];
    if (lang === undefined || !canvasParser.isChatCanvasLanguage({ lang })) continue;
    return { lang, rawCode: extractNodeText(child.props.children).replace(/\n$/u, '') };
  }
  return undefined;
}

/**
 * 从上下文会话编号或提示词/工具输出文件名 20 位前缀推导所属会话编号。
 * @param propSessionId 外层传入的 20 位会话编号。
 * @param href 原始链接相对路径。
 * @returns 推导得到的 20 位会话编号或空串。
 */
function deriveArtifactSessionId(propSessionId: string | undefined, href: string): string {
  if (propSessionId !== undefined && propSessionId.trim().length > 0) return propSessionId.trim();
  const fileName = href.split('?')[0]?.split('/').pop()?.trim() ?? '';
  return ARTIFACT_SID_PREFIX_RE.exec(fileName)?.[1] ?? '';
}

//==========================================================
// 代码块复制容器、缩略图预览与自定义 Markdown 组件映射
//==========================================================

/**
 * 带右上角复制按钮的 Markdown 围栏代码块容器。
 * @param props 包含代码子节点的属性对象。
 * @returns 带一键复制按钮的 pre 容器元素。
 */
function CodeBlockPre(props: {
  readonly children?: react.ReactNode; /** 围栏代码块子节点内容 */
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState<boolean>(false);

  /** 复制代码块纯文本并短暂展示成功对勾。 */
  const handleCopy = async (): Promise<void> => {
    const ok = await commonUtils.copyTextSafe({ text: extractNodeText(props.children).replace(/\n$/u, '') });
    if (!ok) return;
    setCopied(true);
    void antdMsg.success('代码已复制到剪贴板');
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="jb-pre-wrap" onClick={(ev) => ev.stopPropagation()}>
      <antd.Button
        size="small" type="text" className="jb-pre-copy" aria-label="复制代码块"
        icon={copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
        onClick={(ev) => {
          ev.stopPropagation();
          void handleCopy();
        }}
      />
      <pre>{props.children}</pre>
    </div>
  );
}

/**
 * 带加载失败优雅降级提示的圆角缩略图组件（点击触发高清灯箱预览）。
 * @param props 原始图片地址、描述文案与点击放大回调。
 * @returns 自适应缩略预览图 JSX 元素。
 */
function MarkdownImagePreview(props: {
  readonly rawSrc: string;                                                           /** Markdown 原始图片地址 */
  readonly altText: string;                                                          /** 图片替代文字或名称 */
  readonly onOpenLightbox: (target: attachmentLightbox.LightboxImageTarget) => void; /** 打开高清灯箱回调 */
}): react.JSX.Element {
  // 1. 解析附带鉴权的预览地址并在地址切换时复位失败状态
  const [loadFailed, setLoadFailed] = react.useState<boolean>(false);
  const resolvedSrc = apiClient.resolveAttachmentHref({ rawUrl: props.rawSrc, download: false });

  react.useEffect(() => setLoadFailed(false), [resolvedSrc]);


  // 2. 图片加载失败时按站内附件/外链分流渲染降级下载或外链弹窗按钮
  if (loadFailed) {
    if (apiClient.isAttachmentApiUrl({ rawUrl: props.rawSrc })) {
      const dlHref = apiClient.resolveAttachmentHref({ rawUrl: props.rawSrc, download: true });
      return (
        <a
          className="jb-md-img-fallback" href={dlHref} download={props.altText}
          onClick={(ev) => ev.stopPropagation()}
        >
          <antdIcons.PictureOutlined />
          <span>图片加载失败（点击下载）：{props.altText}</span>
        </a>
      );
    }
    return (
      <button
        type="button" className="jb-md-img-fallback"
        onClick={(ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          inAppModal.useInAppModalStore.getState().openExternalLink({ url: resolvedSrc, label: props.altText });
        }}
      >
        <antdIcons.PictureOutlined />
        <span>图片加载失败：{props.altText}</span>
      </button>
    );
  }


  // 3. 正常态渲染可点击与键盘激活的圆角缩略图及灯箱放大徽章
  const triggerOpen = (): void => props.onOpenLightbox({ rawSrc: props.rawSrc, alt: props.altText });
  return (
    <span
      role="button" tabIndex={0} className="jb-md-img-wrap" title="点击放大查看高清大图"
      aria-label={`放大查看图片：${props.altText}`}
      onClick={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        triggerOpen();
      }}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          ev.stopPropagation();
          triggerOpen();
        }
      }}
    >
      <img
        className="jb-md-img-thumb" src={resolvedSrc} alt={props.altText} loading="lazy"
        referrerPolicy="no-referrer" onError={() => setLoadFailed(true)}
      />
      <span className="jb-md-img-wrap__badge" aria-hidden="true"><antdIcons.ZoomInOutlined /></span>
    </span>
  );
}

/**
 * 构建绑定了高清大图灯箱触发器的 react-markdown 自定义组件映射表。
 * @param onOpenImage 点击图片打开高清灯箱回调。
 * @param sessionId 可选关联 20 位会话编号。
 * @returns react-markdown Components 映射表。
 */
function buildMarkdownComponents(
  onOpenImage: (target: attachmentLightbox.LightboxImageTarget) => void,
  sessionId?: string,
): MarkdownComponents {
  return {
    // 1. 自定义链接渲染：分流提示词工件弹窗、附件下载卡片、页内锚点与站内/外链跳转
    a: (anchorProps) => {
      const hrefText = typeof anchorProps.href === 'string' ? anchorProps.href.trim() : '';
      const labelText = extractNodeText(anchorProps.children).trim();
      const linkTitle = labelText.length > 0 ? labelText : hrefText;

      if (hrefText.startsWith('./prompts/') || hrefText.startsWith('prompts/')) {
        return (
          <a
            href={hrefText}
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              inAppModal.useInAppModalStore.getState().openArtifact({
                sessionId: deriveArtifactSessionId(sessionId, hrefText), file: hrefText, title: linkTitle,
              });
            }}
          >
            {anchorProps.children}
          </a>
        );
      }

      if ((apiClient.isAttachmentApiUrl({ rawUrl: hrefText }) || labelText.startsWith('📎')) && hrefText.length > 0) {
        const meta = parseAttachmentLinkMeta({ labelText, href: hrefText });
        const downloadHref = apiClient.resolveAttachmentHref({ rawUrl: hrefText, download: true });
        return (
          <a
            className="jb-md-attachment-card" href={downloadHref} download={meta.fileName}
            title={`下载附件：${meta.fileName}`} onClick={(ev) => ev.stopPropagation()}
          >
            <span className="jb-md-attachment-card__icon" aria-hidden="true">
              {renderFileTypeIcon({ fileName: meta.fileName })}
            </span>
            <span className="jb-md-attachment-card__name">{meta.fileName}</span>
            {meta.sizeLabel.length > 0 && <span className="jb-md-attachment-card__size">{meta.sizeLabel}</span>}
            <span className="jb-md-attachment-card__dl"><antdIcons.DownloadOutlined /><span>下载</span></span>
          </a>
        );
      }

      if (hrefText.startsWith('#')) {
        return <a href={hrefText} onClick={(ev) => ev.stopPropagation()}>{anchorProps.children}</a>;
      }

      return (
        <a
          href={hrefText}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (hrefText.length === 0 || commonUtils.tryNavigateInternalDeepLink(hrefText)) return;
            inAppModal.useInAppModalStore.getState().openExternalLink({ url: hrefText, label: linkTitle });
          }}
        >
          {anchorProps.children}
        </a>
      );
    },


    // 2. 自定义图片、滚动表格与交互式画布/代码块渲染
    img: (imgProps) => {
      let altText = '图片';
      if (typeof imgProps.alt === 'string' && imgProps.alt.trim().length > 0) altText = imgProps.alt.trim();
      const srcText = typeof imgProps.src === 'string' ? imgProps.src.trim() : '';
      if (srcText.length === 0) return <span className="jb-md-img-blocked">[无效图片：{altText}]</span>;
      return <MarkdownImagePreview rawSrc={srcText} altText={altText} onOpenLightbox={onOpenImage} />;
    },
    table: (tableProps) => <div className="jb-table-wrap"><table>{tableProps.children}</table></div>,
    pre: (preProps) => {
      const canvasBlock = detectCanvasCodeBlock(preProps.children);
      if (canvasBlock !== undefined) {
        return <chatCanvasCard.ChatCanvasCard rawCode={canvasBlock.rawCode} lang={canvasBlock.lang} />;
      }
      return <CodeBlockPre>{preProps.children}</CodeBlockPre>;
    },
  };
}

//==========================================================
// 全站通用 Markdown 渲染入口组件（MarkdownBody）
//==========================================================

/** 修复中文标点紧贴 `**` 与加粗首尾空格导致的 CommonMark 解析失效（跳过代码块与行内代码）。 */
function normalizeWebMarkdown(raw: string): string {
  if (!raw.includes('**')) return raw;
  const parts = raw.split(/(`{3,}[\s\S]*?`{3,}|`[^`\n]+`)/gu);
  return parts
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      let out = seg.replace(/\*\*((?:(?!\*\*)[^\n])+?)\*\*/gu, (full, inner: string) => {
        const trimmed = inner.trim();
        if (trimmed.length === 0) return full;
        const lead = inner.startsWith(' ') ? ' ' : '';
        const trail = inner.endsWith(' ') ? ' ' : '';
        return `${lead}**${trimmed}**${trail}`;
      });
      out = out.replace(/(?<=[\p{L}\p{N}])(\*\*[\p{P}\p{S}](?:(?!\*\*)[^\n])*?\*\*)/gu, ' $1');
      out = out.replace(/(\*\*(?:(?!\*\*)[^\n])*?[\p{P}\p{S}]\*\*)(?=[\p{L}\p{N}])/gu, '$1 ');
      return out;
    })
    .join('');
}

/**
 * 渲染支持 GFM、交互式画布、代码复制、缩略图灯箱与下载附件卡片的通用 Markdown 正文块。
 * @param props 包含 markdownText 的属性对象。
 * @returns Markdown 渲染容器 JSX 元素。
 */
export function MarkdownBody(props: MarkdownBodyProps): react.JSX.Element {
  const [lightboxTarget, setLightboxTarget] = react.useState<
    attachmentLightbox.LightboxImageTarget | undefined
  >(undefined);
  const components = react.useMemo(
    () => buildMarkdownComponents(setLightboxTarget, props.sessionId), [props.sessionId],
  );
  const normalizedText = react.useMemo(() => normalizeWebMarkdown(props.markdownText), [props.markdownText]);

  return (
    <div className="jb-markdown">
      <reactMarkdown.default remarkPlugins={[remarkGfm.default]} components={components}>
        {normalizedText}
      </reactMarkdown.default>
      <attachmentLightbox.AttachmentLightbox target={lightboxTarget} onClose={() => setLightboxTarget(undefined)} />
    </div>
  );
}
