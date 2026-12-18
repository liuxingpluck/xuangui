/**
 * 积木 AI 全站通用高清图片灯箱预览组件（`AttachmentLightbox`）。
 * 1. 挂载策略：基于 `ReactDom.createPortal` 挂载至 `document.body` 顶层，摆脱 Virtuoso/抽屉等溢出裁剪容器约束。
 * 2. 交互能力：支持滚轮与按钮缩放（50% ~ 300%）、重置 100%、复制链接、带鉴权令牌原地下载与 ESC/遮罩点击关闭。
 * 3. 调用方：`MarkdownBody.tsx`、`RichTextEditor.tsx`、`ChatComposerAttachments.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import * as reactDom from 'react-dom';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import * as feedback from './CopyFeedback.ts';
import * as keyboard from './OverlayKeyboard.ts';


// ======================================= 缩放常量与灯箱属性契约 =======================================

const ZOOM_STEP = 0.25;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3.0;

export interface LightboxImageTarget {
  readonly rawSrc: string; readonly alt: string;
}
interface AttachmentLightboxProps {
  readonly target: LightboxImageTarget | undefined; readonly onClose: () => void;
}


// ======================================= 全屏高清图片灯箱组件（AttachmentLightbox） =======================================

/** 剪贴板地址独立于预览地址构造，禁止把链接自带的令牌或用户信息带出页面。 */
function getCopyHref(rawUrl: string): string {
  try {
    let path = rawUrl;
    if (apiClient.isAttachmentApiUrl({ rawUrl })) path = logger.resolveApiRequestPath(rawUrl);
    const url = new URL(path, document.baseURI);
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase() === 'token') url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return '';
  }
}


/** 渲染全屏高清图片灯箱预览浮层（支持缩放、下载、复制地址与 ESC 关闭）。 */
export function AttachmentLightbox(props: AttachmentLightboxProps): react.ReactPortal | null {
  const [zoom, setZoom] = react.useState(1);
  const { target, onClose } = props;
  const panel = react.useRef<HTMLDivElement>(null);
  const stage = react.useRef<HTMLDivElement>(null);
  const image = react.useRef<HTMLImageElement>(null);
  const [fitWidth, setFitWidth] = react.useState(0);
  const { copied: copiedUrl, copy } = feedback.useCopyFeedback(target?.rawSrc ?? '');
  keyboard.useOverlayKeyboard({ open: !!target, ref: panel, onClose });

  react.useLayoutEffect(() => {
    const box = stage.current;
    const img = image.current;
    if (!target || !box || !img) return;
    setZoom(1);
    setFitWidth(0);
    box.scrollTo(0, 0);
    // 按真实图片尺寸改变布局宽度，溢出时自动外边距归零，左上角始终可滚动到达。
    const measure = (): void => {
      if (!img.naturalWidth || !img.naturalHeight) return;
      const css = getComputedStyle(box);
      const width = box.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      const height = box.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
      setFitWidth(Math.min(img.naturalWidth, width, height * img.naturalWidth / img.naturalHeight));
    };
    const onWheel = (ev: WheelEvent): void => {
      const overflow = box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth;
      if (!ev.deltaY || (overflow && !ev.ctrlKey && !ev.metaKey)) return;
      ev.preventDefault();
      const step = ev.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
      setZoom((prev) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, prev + step)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    img.addEventListener('load', measure);
    box.addEventListener('wheel', onWheel, { passive: false });
    measure();
    return () => {
      observer.disconnect();
      img.removeEventListener('load', measure);
      box.removeEventListener('wheel', onWheel);
    };
  }, [target?.rawSrc]);

  if (!target || typeof document === 'undefined') return null;

  const viewHref = apiClient.resolveAttachmentHref({ rawUrl: target.rawSrc, download: false });
  const downloadHref = apiClient.resolveAttachmentHref({ rawUrl: target.rawSrc, download: true });
  const copyHref = getCopyHref(target.rawSrc);
  let imageStyle: react.CSSProperties | undefined;
  if (fitWidth > 0) imageStyle = { width: fitWidth * zoom, maxWidth: 'none', maxHeight: 'none' };
  const titleText = target.alt.trim() || '图片预览';
  const zoomIn = (): void => setZoom((prev) => Math.min(MAX_ZOOM, Number((prev + ZOOM_STEP).toFixed(2))));
  const zoomOut = (): void => setZoom((prev) => Math.max(MIN_ZOOM, Number((prev - ZOOM_STEP).toFixed(2))));

  return reactDom.createPortal(
    <div ref={panel} className="jb-lightbox-backdrop" role="dialog" aria-modal="true" aria-label={`图片预览：${titleText}`}
      onClick={(ev) => { ev.stopPropagation(); onClose(); }}>
      <div className="jb-lightbox-bar" onClick={(ev) => ev.stopPropagation()}>
        <span className="jb-lightbox-bar__title" title={titleText}>{titleText}</span>
        <div className="jb-lightbox-bar__tools">
          <button type="button" className="jb-lightbox-btn" title="缩小 (滚轮向下)" aria-label="缩小图片"
            disabled={zoom <= MIN_ZOOM} onClick={zoomOut}><antdIcons.ZoomOutOutlined /></button>
          <button type="button" className="jb-lightbox-btn jb-lightbox-btn--text" title="恢复 100%"
            aria-label="恢复原始缩放" onClick={() => setZoom(1)}>{String(Math.round(zoom * 100))}%</button>
          <button type="button" className="jb-lightbox-btn" title="放大 (滚轮向上)" aria-label="放大图片"
            disabled={zoom >= MAX_ZOOM} onClick={zoomIn}><antdIcons.ZoomInOutlined /></button>
          <button type="button" className="jb-lightbox-btn" aria-label="复制图片地址"
            disabled={!copyHref} title={copiedUrl ? '已复制图片地址' : '复制图片地址'}
            onClick={() => void copy({ text: copyHref })}>
            {copiedUrl ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
          </button>
          <a className="jb-lightbox-btn" href={downloadHref} download={titleText} title="下载图片到本地"
            aria-label="下载图片"><antdIcons.DownloadOutlined /></a>
          <button type="button" className="jb-lightbox-btn jb-lightbox-btn--close" title="关闭预览 (ESC)"
            aria-label="关闭预览" onClick={onClose}><antdIcons.CloseOutlined /></button>
        </div>
      </div>
      <div ref={stage} className="jb-lightbox-stage" onClick={(ev) => ev.stopPropagation()}>
        <img ref={image} key={viewHref} src={viewHref} alt={titleText} className="jb-lightbox-stage__img"
          style={imageStyle}
          referrerPolicy="no-referrer" />
      </div>
    </div>,
    document.body,
  );
}
