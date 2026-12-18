/**
 * 玄圭 AI 本地文件与文件夹链接悬浮预览弹窗（`LocalFsPreviewModal`）：
 * 1. 拦截对话中点击 `file://` 链接，调用受鉴权 `GET ./api/fs/inspect` 自动区分文件或文件夹；
 * 2. 目录模式支持逐级钻取子目录/文件与返回上级；文件模式支持 Markdown/代码/文本/图片预览；
 * 3. 顶部始终展示完整绝对路径、一键复制路径按钮，以及本机桌面环境下的「本地打开」按钮。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as zustand from 'zustand';
import * as httpBase from '../core/HttpBase.ts';
import * as feedback from './CopyFeedback.ts';
import * as commonUtils from '../utils/CommonUtils.ts';


// ======================================= 1. 数据契约与 Zustand 5 全局预览 Store =======================================

export interface FsDirEntryItem {
  readonly name: string;
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly size: number;
  readonly mtimeMs: number;
}

export interface FsInspectResponse {
  readonly ok: boolean;
  readonly kind: 'dir' | 'file';
  readonly path: string;
  readonly parentPath?: string;
  readonly canOpenLocal?: boolean;
  readonly totalCount?: number;
  readonly truncated?: boolean;
  readonly entries?: readonly FsDirEntryItem[];
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly encoding?: string;
  readonly binary?: boolean;
  readonly isImage?: boolean;
  readonly imageDataUrl?: string;
  readonly note?: string;
  readonly content?: string;
}

interface LocalFsPreviewStoreState {
  readonly open: boolean;
  readonly targetPath: string;
  readonly title: string;
  readonly loading: boolean;
  readonly error: string;
  readonly data: FsInspectResponse | undefined;
  readonly reqSeq: number;
  readonly openPath: (input: { readonly path: string; readonly label?: string }) => void;
  readonly close: () => void;
}

/** 将 `file://` 链接解码为可读系统绝对路径（兼容 Windows 盘符与 POSIX 路径，剥离行号锚点）。 */
export function decodeFileHrefToPath(rawHref: string): string {
  let clean = rawHref.trim();
  const hashIdx = clean.indexOf('#');
  if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
  const qIdx = clean.indexOf('?');
  if (qIdx >= 0) clean = clean.slice(0, qIdx);
  const fileLink = /^file:\/\//iu.test(clean);
  clean = clean.replace(/^file:\/\//iu, '');
  try { clean = decodeURIComponent(clean); } catch { /* 畸形转义时保留原样 */ }
  if (fileLink) {
    clean = clean.replace(/^localhost(?=[\\/])/iu, '');
    if (!/^(?:[\\/]|[A-Za-z]:[\\/])/u.test(clean)) clean = `//${clean}`;
  }
  clean = clean.replace(/^\/([A-Za-z]:[\\/])/u, '$1');
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(clean)) return clean.replace(/\//gu, '\\');
  return clean;
}

function getBaseName(fullPath: string): string {
  const trimmed = fullPath.replace(/[\\/]+$/u, '');
  const parts = trimmed.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] || fullPath;
}

/** 全局 `file://` 本地文件与目录悬浮预览 Store 实例。 */
export const useLocalFsPreviewStore = zustand.create<LocalFsPreviewStoreState>((set, get) => ({
  open: false, targetPath: '', title: '', loading: false, error: '', data: undefined, reqSeq: 0,

  openPath(input): void {
    const cleanPath = input.path.trim();
    const title = input.label?.trim() || getBaseName(cleanPath) || '本地路径预览';
    const nextSeq = get().reqSeq + 1;
    if (!cleanPath) {
      set({
        open: true, targetPath: '', title, loading: false,
        error: '无效的本地路径链接。', data: undefined, reqSeq: nextSeq,
      });
      return;
    }
    set({ open: true, targetPath: cleanPath, title, loading: true, error: '', data: undefined, reqSeq: nextSeq });
    const reqPath = httpBase.buildQueryPath('./api/fs/inspect', [['path', cleanPath]]);
    void httpBase.requestJson<FsInspectResponse>({
      path: reqPath, reason: '预览对话中点击的本地文件或目录链接',
    }).then(
      (res) => {
        if (get().reqSeq !== nextSeq) return;
        set({
          loading: false, data: res, targetPath: res.path || cleanPath,
          title: getBaseName(res.path || cleanPath) || title, error: '',
        });
      },
      (err: unknown) => {
        if (get().reqSeq !== nextSeq) return;
        set({
          loading: false, data: undefined,
          error: commonUtils.extractErrorMessage({ err, fallback: '无法读取该路径（可能不存在、位于远端或无访问权限）' }),
        });
      },
    );
  },

  close(): void {
    set({
      open: false, targetPath: '', title: '', loading: false, error: '', data: undefined, reqSeq: get().reqSeq + 1,
    });
  },
}));


// ======================================= 2. 轻量悬浮文件与目录预览弹窗组件 =======================================

function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdx)$/iu.test(p.trim());
}

/** 渲染全局唯一 `file://` 本地文件与目录悬浮预览弹窗。 */
export function LocalFsPreviewModal(props: {
  readonly renderMarkdown?: (input: { readonly markdownText: string }) => react.JSX.Element;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const st = useLocalFsPreviewStore();
  const { copied, copy } = feedback.useCopyFeedback(`${String(st.reqSeq)}:${st.targetPath}`);
  const pathRef = react.useRef<HTMLSpanElement>(null);
  const [openingLocal, setOpeningLocal] = react.useState(false);
  const [viewMode, setViewMode] = react.useState<'markdown' | 'raw'>('raw');

  react.useLayoutEffect(() => {
    setOpeningLocal(false);
    setViewMode(isMarkdownPath(st.targetPath) ? 'markdown' : 'raw');
  }, [st.open, st.targetPath, st.reqSeq]);

  const navigate = (path: string): void => {
    // 目录项会随下次加载卸载，先把焦点交给常驻的路径栏。
    pathRef.current?.focus({ preventScroll: true });
    st.openPath({ path });
  };

  const handleOpenLocal = async (): Promise<void> => {
    if (openingLocal || !st.targetPath) return;
    const isCurrent = (): boolean => {
      const current = useLocalFsPreviewStore.getState();
      return current.reqSeq === st.reqSeq && current.targetPath === st.targetPath && current.open;
    };
    setOpeningLocal(true);
    try {
      await httpBase.requestJson<{ readonly ok: boolean }>({
        path: './api/fs/open-local', method: 'POST', body: { path: st.targetPath },
        reason: '在系统资源管理器中打开本地文件或文件夹',
      });
      if (isCurrent()) void antdMsg.success('已在本地资源管理器中打开');
    } catch (err: unknown) {
      if (!isCurrent()) return;
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '调用本地资源管理器失败' }));
    } finally {
      if (isCurrent()) setOpeningLocal(false);
    }
  };

  const data = st.data;
  const isDir = data?.kind === 'dir';
  const isFile = data?.kind === 'file';
  const canMd = isFile && isMarkdownPath(st.targetPath) && typeof data.content === 'string' && !data.binary;
  const parentPath = data?.parentPath?.trim() ?? '';
  let headIcon = <antdIcons.FileTextOutlined className="jb-icon-cyan" />;
  if (isDir) headIcon = <antdIcons.FolderOpenOutlined className="jb-icon-cyan" />;
  const openLocalLabel = isDir ? '打开文件夹' : '定位文件';
  let filePreviewNode: react.JSX.Element = (
    <pre className="jb-inapp-modal__pre">{data?.content || '（空文件）'}</pre>
  );
  if (canMd && viewMode === 'markdown' && props.renderMarkdown && data?.content) {
    filePreviewNode = props.renderMarkdown({ markdownText: data.content });
  }

  return (
    <antd.Modal open={st.open} onCancel={st.close} footer={null} destroyOnHidden={false} width={820}
      title={
        <div className="jb-inapp-modal__head-title">
          {headIcon}
          <span className="jb-inapp-modal__title-text" title={st.targetPath}>{st.title}</span>
        </div>
      }>
      <div className="jb-inapp-modal">
        <div className="jb-inapp-modal__toolbar">
          <div className="jb-inapp-modal__meta">
            {parentPath && (
              <antd.Button size="small" icon={<antdIcons.ArrowUpOutlined />}
                onClick={() => navigate(parentPath)}>上级</antd.Button>
            )}
            <span ref={pathRef} tabIndex={-1} className="jb-mono-chip jb-inapp-modal__path"
              title={st.targetPath}>{st.targetPath}</span>
            {isFile && typeof data.size === 'number' && (
              <span className="jb-mono-chip">{commonUtils.formatFileSize({ bytes: data.size })}</span>
            )}
            {isDir && typeof data.totalCount === 'number' && (
              <span className="jb-mono-chip">{String(data.totalCount)} 项</span>
            )}
          </div>
          <div className="jb-inapp-modal__actions">
            {canMd && (
              <antd.Segmented size="small" value={viewMode}
                options={[{ label: 'Markdown', value: 'markdown' }, { label: '原文', value: 'raw' }]}
                onChange={(v) => { if (v === 'markdown' || v === 'raw') setViewMode(v); }} />
            )}
            {data?.canOpenLocal === true && (
              <antd.Button size="small" icon={<antdIcons.FolderOpenOutlined />} loading={openingLocal}
                onClick={() => void handleOpenLocal()}>{openLocalLabel}</antd.Button>
            )}
            <antd.Button size="small" type="primary" disabled={!st.targetPath}
              icon={copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
              onClick={() => void copy({ text: st.targetPath, success: '已复制完整路径' })}>
              {copied ? '已复制' : '复制路径'}</antd.Button>
          </div>
        </div>

        {st.loading && (
          <div className="jb-pending-card"><antd.Spin size="small" /><span>正在读取本地路径信息…</span></div>
        )}
        {!st.loading && st.error && (
          <antd.Alert type="warning" showIcon message="路径无法直接在线预览"
            description={`${st.error}（可点击上方「复制路径」直接在本机打开）`} />
        )}

        {!st.loading && !st.error && isDir && (
          <ul className="jb-fs-dir-list" aria-label="目录文件列表">
            {data.truncated === true && (
              <li className="jb-fs-truncated-tip">目录项较多，已展示前 200 项（共 {String(data.totalCount)} 项）。</li>
            )}
            {(data.entries ?? []).length === 0 && <li className="jb-empty-hint">该文件夹为空。</li>}
            {(data.entries ?? []).map((entry) => (
              <li key={entry.path}>
                <button type="button" className="jb-fs-dir-row" onClick={() => navigate(entry.path)}>
                  <span className="jb-fs-dir-row__icon" aria-hidden="true">
                    {entry.kind === 'dir' ? <antdIcons.FolderFilled /> : <antdIcons.FileTextOutlined />}
                  </span>
                  <span className="jb-fs-dir-row__name" title={entry.path}>{entry.name}</span>
                  <span className="jb-fs-dir-row__size">
                    {entry.kind === 'dir' ? '文件夹' : commonUtils.formatFileSize({ bytes: entry.size })}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {!st.loading && !st.error && isFile && (
          <div className="jb-inapp-modal__body">
            {data.imageDataUrl && (
              <div className="jb-fs-img-preview">
                <img src={data.imageDataUrl} alt={st.title} className="jb-fs-img-preview__img" />
              </div>
            )}
            {!data.imageDataUrl && data.binary === true && (
              <div className="jb-empty-hint">
                {data.note || '该文件为二进制格式，暂不支持纯文本预览；请复制路径或点击本地打开查看。'}
              </div>
            )}
            {!data.imageDataUrl && data.binary !== true && (
              <>
                {data.truncated === true && (
                  <div className="jb-fs-truncated-tip">文件超过 200 KB，当前仅预览前 200 KB 内容。</div>
                )}
                {filePreviewNode}
              </>
            )}
          </div>
        )}
      </div>
    </antd.Modal>
  );
}
