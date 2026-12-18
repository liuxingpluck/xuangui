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
import * as feedback from './CopyFeedback.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as chatCanvasCard from './ChatCanvasCard.tsx';
import * as canvasParser from './ChatCanvasParser.ts';
import * as chatChoiceCard from './ChatChoiceCard.tsx';
import * as inAppModal from './InAppContentModal.tsx';
import * as localFsPreview from './LocalFsPreviewModal.tsx';


// ======================================= 正则常量、文件类型图标映射与纯文本提取工具 =======================================

const CODE_LANG_CLASS_RE = /\blanguage-([a-zA-Z0-9_-]+)/u;
const CHOICE_CODE_LANGUAGES: ReadonlySet<string> = new Set(['options', 'choices']);
const ATTACHMENT_SIZE_SUFFIX_RE = /^(.*)\s+\((\d+(?:\.\d+)?\s*(?:B|KB|MB|GB))\)$/iu;
const ARTIFACT_SID_PREFIX_RE = /^(\d{20})_/u;

interface MarkdownBodyProps {
  readonly markdownText: string; readonly sessionId?: string;
}

const FILE_EXT_ICON_KIND = new Map<string, 'pdf' | 'image' | 'zip' | 'excel' | 'word' | 'text'>([
  ['pdf', 'pdf'], ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['gif', 'image'], ['webp', 'image'],
  ['svg', 'image'], ['zip', 'zip'], ['rar', 'zip'], ['7z', 'zip'], ['tar', 'zip'], ['gz', 'zip'],
  ['csv', 'excel'], ['xls', 'excel'], ['xlsx', 'excel'], ['doc', 'word'], ['docx', 'word'],
  ['md', 'text'], ['txt', 'text'], ['log', 'text'], ['json', 'text'], ['ts', 'text'], ['tsx', 'text'],
  ['js', 'text'], ['py', 'text'],
]);

const FILE_ICON_MAP = {
  pdf: () => <antdIcons.FilePdfOutlined />, image: () => <antdIcons.FileImageOutlined />,
  zip: () => <antdIcons.FileZipOutlined />, excel: () => <antdIcons.FileExcelOutlined />,
  word: () => <antdIcons.FileWordOutlined />, text: () => <antdIcons.FileTextOutlined />,
} as const;

/** 根据文件名扩展名返回对应的文件类型图标。 */
export function renderFileTypeIcon(input: { readonly fileName: string }): react.JSX.Element {
  const clean = input.fileName.trim().toLowerCase();
  const dotIdx = clean.lastIndexOf('.');
  let ext = '';
  if (dotIdx >= 0 && dotIdx + 1 < clean.length) ext = clean.slice(dotIdx + 1);
  const kind = FILE_EXT_ICON_KIND.get(ext);
  return kind ? FILE_ICON_MAP[kind]() : <antdIcons.FileOutlined />;
}

/** 从链接文本和地址中解析展示文件名与可选尺寸标签。 */
export function parseAttachmentLinkMeta(input: {
  readonly labelText: string; readonly href: string;
}): { readonly fileName: string; readonly sizeLabel: string } {
  const stripped = input.labelText.replace(/^📎\s*/u, '').trim();
  const matched = ATTACHMENT_SIZE_SUFFIX_RE.exec(stripped);
  if (matched !== null) {
    return { fileName: matched[1]?.trim() || '附件', sizeLabel: matched[2]?.trim() ?? '' };
  }
  if (stripped.length > 0) return { fileName: stripped, sizeLabel: '' };
  const tail = input.href.split('?')[0]?.split('/').pop()?.trim() ?? '';
  return { fileName: tail || '附件', sizeLabel: '' };
}

function extractNodeText(node: react.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return (node as readonly react.ReactNode[]).map(extractNodeText).join('');
  if (react.isValidElement<{ readonly children?: react.ReactNode }>(node)) return extractNodeText(node.props.children);
  return '';
}

function detectFencedCodeBlock(children: react.ReactNode): {
  readonly lang: string; readonly rawCode: string;
} | undefined {
  const candidates = Array.isArray(children) ? (children as readonly react.ReactNode[]) : [children];
  for (const child of candidates) {
    if (!react.isValidElement<{ readonly className?: unknown; readonly children?: react.ReactNode }>(child)) continue;
    if (typeof child.props.className !== 'string') continue;
    const lang = CODE_LANG_CLASS_RE.exec(child.props.className)?.[1];
    if (lang === undefined) continue;
    return { lang, rawCode: extractNodeText(child.props.children).replace(/\n$/u, '') };
  }
  return undefined;
}

function deriveArtifactSessionId(propSessionId: string | undefined, href: string): string {
  if (propSessionId?.trim()) return propSessionId.trim();
  const fileName = href.split('?')[0]?.split('/').pop()?.trim() ?? '';
  return ARTIFACT_SID_PREFIX_RE.exec(fileName)?.[1] ?? '';
}


// ======================================= 代码块复制容器、缩略图预览与自定义 Markdown 组件映射 =======================================

function CodeBlockPre(props: { readonly children?: react.ReactNode }): react.JSX.Element {
  const text = extractNodeText(props.children).replace(/\n$/u, '');
  const { copied, copy } = feedback.useCopyFeedback(text);

  return (
    <div className="jb-pre-wrap" onClick={(ev) => ev.stopPropagation()}>
      <antd.Button size="small" type="text" className="jb-pre-copy" aria-label="复制代码块"
        icon={copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
        onClick={(ev) => { ev.stopPropagation(); void copy({ text, success: '代码已复制到剪贴板' }); }} />
      <pre>{props.children}</pre></div>
  );
}

function MarkdownImagePreview(props: {
  readonly rawSrc: string; readonly altText: string;
  readonly onOpenLightbox: (target: attachmentLightbox.LightboxImageTarget) => void;
}): react.JSX.Element {
  const [loadFailed, setLoadFailed] = react.useState(false);
  const resolvedSrc = apiClient.resolveAttachmentHref({ rawUrl: props.rawSrc, download: false });
  react.useEffect(() => setLoadFailed(false), [resolvedSrc]);

  if (loadFailed) {
    if (apiClient.isAttachmentApiUrl({ rawUrl: props.rawSrc })) {
      const dlHref = apiClient.resolveAttachmentHref({ rawUrl: props.rawSrc, download: true });
      return (
        <a className="jb-md-img-fallback" href={dlHref} download={props.altText} onClick={(ev) => ev.stopPropagation()}>
          <antdIcons.PictureOutlined /><span>图片加载失败（点击下载）：{props.altText}</span></a>
      );
    }
    return (
      <button type="button" className="jb-md-img-fallback" onClick={(ev) => {
        ev.preventDefault(); ev.stopPropagation();
        inAppModal.useInAppModalStore.getState().openExternalLink({ url: resolvedSrc, label: props.altText });
      }}><antdIcons.PictureOutlined /><span>图片加载失败：{props.altText}</span></button>
    );
  }

  const triggerOpen = (): void => props.onOpenLightbox({ rawSrc: props.rawSrc, alt: props.altText });
  return (
    <span role="button" tabIndex={0} className="jb-md-img-wrap" title="点击放大查看高清大图"
      aria-label={`放大查看图片：${props.altText}`}
      onClick={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        ev.currentTarget.focus({ preventScroll: true });
        triggerOpen();
      }}
      onKeyDown={(ev) => {
        if (ev.nativeEvent.isComposing || ev.target !== ev.currentTarget) return;
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault(); ev.stopPropagation(); triggerOpen();
      }}>
      <img className="jb-md-img-thumb" src={resolvedSrc} alt={props.altText} loading="lazy"
        referrerPolicy="no-referrer" onError={() => setLoadFailed(true)} />
      <span className="jb-md-img-wrap__badge" aria-hidden="true"><antdIcons.ZoomInOutlined /></span></span>
  );
}

function buildMarkdownComponents(
  onOpenImage: (target: attachmentLightbox.LightboxImageTarget) => void, sessionId?: string,
): MarkdownComponents {
  return {
    a: (anchorProps) => {
      const hrefText = typeof anchorProps.href === 'string' ? anchorProps.href.trim() : '';
      const labelText = extractNodeText(anchorProps.children).trim();
      const linkTitle = labelText || hrefText;

      if (hrefText.startsWith('./prompts/') || hrefText.startsWith('prompts/')) {
        return (
          <a href={hrefText} onClick={(ev) => {
            ev.preventDefault(); ev.stopPropagation();
            inAppModal.useInAppModalStore.getState().openArtifact({
              sessionId: deriveArtifactSessionId(sessionId, hrefText), file: hrefText, title: linkTitle,
            });
          }}>{anchorProps.children}</a>
        );
      }
      if (/^file:\/\//iu.test(hrefText)) {
        const decodedPath = localFsPreview.decodeFileHrefToPath(hrefText);
        return (
          <a href={hrefText} title={`预览本地路径：${decodedPath}`} onClick={(ev) => {
            ev.preventDefault(); ev.stopPropagation();
            localFsPreview.useLocalFsPreviewStore.getState().openPath({ path: decodedPath, label: linkTitle });
          }}>{anchorProps.children}</a>
        );
      }
      if ((apiClient.isAttachmentApiUrl({ rawUrl: hrefText }) || labelText.startsWith('📎')) && hrefText) {
        const meta = parseAttachmentLinkMeta({ labelText, href: hrefText });
        const dlHref = apiClient.resolveAttachmentHref({ rawUrl: hrefText, download: true });
        return (
          <a className="jb-md-attachment-card" href={dlHref} download={meta.fileName}
            title={`下载附件：${meta.fileName}`} onClick={(ev) => ev.stopPropagation()}>
            <span className="jb-md-attachment-card__icon" aria-hidden="true">
              {renderFileTypeIcon({ fileName: meta.fileName })}</span>
            <span className="jb-md-attachment-card__name">{meta.fileName}</span>
            {meta.sizeLabel && <span className="jb-md-attachment-card__size">{meta.sizeLabel}</span>}
            <span className="jb-md-attachment-card__dl"><antdIcons.DownloadOutlined /><span>下载</span></span></a>
        );
      }
      if (hrefText.startsWith('#')) {
        return <a href={hrefText} onClick={(ev) => ev.stopPropagation()}>{anchorProps.children}</a>;
      }
      return (
        <a href={hrefText} onClick={(ev) => {
          ev.preventDefault(); ev.stopPropagation();
          if (!hrefText || commonUtils.tryNavigateInternalDeepLink(hrefText)) return;
          inAppModal.useInAppModalStore.getState().openExternalLink({ url: hrefText, label: linkTitle });
        }}>{anchorProps.children}</a>
      );
    },
    img: (imgProps) => {
      const altText = (typeof imgProps.alt === 'string' && imgProps.alt.trim()) || '图片';
      const srcText = typeof imgProps.src === 'string' ? imgProps.src.trim() : '';
      if (!srcText) return <span className="jb-md-img-blocked">[无效图片：{altText}]</span>;
      return <MarkdownImagePreview rawSrc={srcText} altText={altText} onOpenLightbox={onOpenImage} />;
    },
    table: (tableProps) => <div className="jb-table-wrap"><table>{tableProps.children}</table></div>,
    pre: (preProps) => {
      const fenced = detectFencedCodeBlock(preProps.children);
      if (fenced !== undefined) {
        if (CHOICE_CODE_LANGUAGES.has(fenced.lang.trim().toLowerCase())) {
          return <chatChoiceCard.ChatChoiceCard rawCode={fenced.rawCode} sessionId={sessionId} />;
        }
        if (canvasParser.isChatCanvasLanguage({ lang: fenced.lang })) {
          return <chatCanvasCard.ChatCanvasCard rawCode={fenced.rawCode} lang={fenced.lang} />;
        }
      }
      return <CodeBlockPre>{preProps.children}</CodeBlockPre>;
    },
  };
}


// ======================================= 全站通用 Markdown 渲染入口组件（MarkdownBody） =======================================

/** 修复中文标点紧贴 `**` 与加粗首尾空格导致的 CommonMark 解析失效（跳过代码块与行内代码）。 */
function normalizeWebMarkdown(raw: string): string {
  if (!raw.includes('**')) return raw;
  return raw.split(/(`{3,}[\s\S]*?`{3,}|`[^`\n]+`)/gu).map((seg, idx) => {
    if (idx % 2 === 1) return seg;
    let out = seg.replace(/\*\*((?:(?!\*\*)[^\n])+?)\*\*/gu, (full, inner: string) => {
      const trimmed = inner.trim();
      if (!trimmed) return full;
      const lead = inner.startsWith(' ') ? ' ' : '';
      const trail = inner.endsWith(' ') ? ' ' : '';
      return `${lead}**${trimmed}**${trail}`;
    });
    out = out.replace(/(?<=[\p{L}\p{N}])(\*\*[\p{P}\p{S}](?:(?!\*\*)[^\n])*?\*\*)/gu, ' $1');
    return out.replace(/(\*\*(?:(?!\*\*)[^\n])*?[\p{P}\p{S}]\*\*)(?=[\p{L}\p{N}])/gu, '$1 ');
  }).join('');
}

/** 放行常规安全协议与 `file://` 本地文件/目录链接（拦截 `javascript:` 等危险协议）。 */
function allowSafeAndFileUrlTransform(rawUrl: string): string {
  const clean = rawUrl.trim();
  if (/^file:\/\//iu.test(clean)) return clean;
  return reactMarkdown.defaultUrlTransform(rawUrl);
}

/** 渲染支持 GFM、交互式画布、代码复制、缩略图灯箱与下载附件卡片的通用 Markdown 正文块。 */
export function MarkdownBody(props: MarkdownBodyProps): react.JSX.Element {
  const [lightboxTarget, setLightboxTarget] = react.useState<attachmentLightbox.LightboxImageTarget>();
  const components = react.useMemo(
    () => buildMarkdownComponents(setLightboxTarget, props.sessionId), [props.sessionId],
  );
  const normalizedText = react.useMemo(() => normalizeWebMarkdown(props.markdownText), [props.markdownText]);

  return (
    <div className="jb-markdown">
      <reactMarkdown.default remarkPlugins={[remarkGfm.default]} urlTransform={allowSafeAndFileUrlTransform}
        components={components}>
        {normalizedText}</reactMarkdown.default>
      <attachmentLightbox.AttachmentLightbox target={lightboxTarget}
        onClose={() => setLightboxTarget(undefined)} /></div>
  );
}
