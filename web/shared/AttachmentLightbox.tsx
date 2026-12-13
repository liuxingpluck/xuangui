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
import * as commonUtils from '../utils/CommonUtils.ts';

//==========================================================
// 缩放常量与灯箱属性契约
//==========================================================

/** 缩放倍率步进增量（25%）及上下限常量。 */
const ZOOM_STEP = 0.25;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3.0;

/** 灯箱待展示的单个图片目标结构。 */
export interface LightboxImageTarget {
  readonly rawSrc: string; /** 原始图片地址（./api/attachments/... 或外部图床 URL） */
  readonly alt: string;    /** 图片替代描述或文件名 */
}

/** 高清图片灯箱组件属性契约。 */
export interface AttachmentLightboxProps {
  readonly target: LightboxImageTarget | undefined; /** 当前打开预览的图片目标 */
  readonly onClose: () => void;                     /** 关闭灯箱回调 */
}

//==========================================================
// 全屏高清图片灯箱组件（AttachmentLightbox）
//==========================================================

/**
 * 渲染全屏高清图片灯箱预览浮层（支持缩放、下载、复制地址与 ESC 关闭）。
 * @param props 当前图片目标与关闭回调。
 * @returns Portal 挂载的全屏灯箱元素或 null。
 */
export function AttachmentLightbox(props: AttachmentLightboxProps): react.ReactPortal | null {
  // 1. 维护缩放倍率、复制反馈态及目标变更重置与 ESC 快捷键监听
  const [zoom, setZoom] = react.useState<number>(1);
  const [copiedUrl, setCopiedUrl] = react.useState<boolean>(false);
  const { target, onClose } = props;

  react.useEffect(() => {
    setZoom(1);
    setCopiedUrl(false);
  }, [target]);

  react.useEffect(() => {
    if (target === undefined || typeof window === 'undefined') return undefined;
    const handleKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [target, onClose]);

  if (target === undefined || typeof document === 'undefined') return null;


  // 2. 解析带鉴权令牌的查看/下载地址并通过 Portal 渲染灯箱浮层
  const viewHref = apiClient.resolveAttachmentHref({ rawUrl: target.rawSrc, download: false });
  const downloadHref = apiClient.resolveAttachmentHref({ rawUrl: target.rawSrc, download: true });
  const titleText = target.alt.trim() || '图片预览';
  const zoomIn = (): void => setZoom((prev) => Math.min(MAX_ZOOM, Number((prev + ZOOM_STEP).toFixed(2))));
  const zoomOut = (): void => setZoom((prev) => Math.max(MIN_ZOOM, Number((prev - ZOOM_STEP).toFixed(2))));

  return reactDom.createPortal(
    <div
      className="jb-lightbox-backdrop" role="dialog" aria-modal="true" aria-label={`图片预览：${titleText}`}
      onClick={(ev) => {
        ev.stopPropagation();
        onClose();
      }}
      onWheel={(ev) => {
        if (ev.deltaY < 0) zoomIn();
        else if (ev.deltaY > 0) zoomOut();
      }}
    >
      <div className="jb-lightbox-bar" onClick={(ev) => ev.stopPropagation()}>
        <span className="jb-lightbox-bar__title" title={titleText}>{titleText}</span>
        <div className="jb-lightbox-bar__tools">
          <button
            type="button" className="jb-lightbox-btn" title="缩小 (滚轮向下)" aria-label="缩小图片"
            disabled={zoom <= MIN_ZOOM} onClick={zoomOut}
          >
            <antdIcons.ZoomOutOutlined />
          </button>
          <button
            type="button" className="jb-lightbox-btn jb-lightbox-btn--text" title="恢复 100%"
            aria-label="恢复原始缩放" onClick={() => setZoom(1)}
          >
            {String(Math.round(zoom * 100))}%
          </button>
          <button
            type="button" className="jb-lightbox-btn" title="放大 (滚轮向上)" aria-label="放大图片"
            disabled={zoom >= MAX_ZOOM} onClick={zoomIn}
          >
            <antdIcons.ZoomInOutlined />
          </button>
          <button
            type="button" className="jb-lightbox-btn" aria-label="复制图片地址"
            title={copiedUrl ? '已复制图片地址' : '复制图片地址'}
            onClick={() => {
              void commonUtils.copyTextSafe({ text: viewHref }).then((ok) => {
                if (!ok) return;
                setCopiedUrl(true);
                window.setTimeout(() => setCopiedUrl(false), 1500);
              });
            }}
          >
            {copiedUrl ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
          </button>
          <a
            className="jb-lightbox-btn" href={downloadHref} download={titleText} title="下载图片到本地"
            aria-label="下载图片"
          >
            <antdIcons.DownloadOutlined />
          </a>
          <button
            type="button" className="jb-lightbox-btn jb-lightbox-btn--close" title="关闭预览 (ESC)"
            aria-label="关闭预览" onClick={onClose}
          >
            <antdIcons.CloseOutlined />
          </button>
        </div>
      </div>
      <div className="jb-lightbox-stage" onClick={(ev) => ev.stopPropagation()}>
        <img
          src={viewHref} alt={titleText} className="jb-lightbox-stage__img"
          style={{ transform: `scale(${String(zoom)})` }} referrerPolicy="no-referrer"
        />
      </div>
    </div>,
    document.body,
  );
}
