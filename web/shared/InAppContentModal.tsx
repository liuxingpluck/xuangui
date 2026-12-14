/**
 * 积木 AI 全站统一应用内内容弹窗与状态切片（`InAppContentModal`）。
 * 1. 全局 Store：导出 Zustand 5 `useInAppModalStore`，提供 `openArtifact`/`openMarkdown`/`openExternalLink`/`close`。
 * 2. 零子窗口策略：拦截外部链接、系统提示词快照与超长工具输出在当前窗口内弹窗查看并支持 Markdown/原文切换与一键复制。
 * 3. 挂载与调用：由 `web/App.tsx` 全局唯一挂载；由 `MarkdownBody.tsx`、`SessionLogDrawer.tsx` 触发打开。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as commonUtils from '../utils/CommonUtils.ts';


// ======================================= 弹窗模式契约与 Zustand 5 全局 Store =======================================

type InAppModalMode = 'artifact' | 'markdown' | 'external-link';
type InAppModalViewMode = 'markdown' | 'raw';

interface InAppModalStoreState {
  readonly open: boolean; readonly mode: InAppModalMode; readonly title: string;
  readonly sessionId: string; readonly filePath: string; readonly content: string;
  readonly charCount: number; readonly loading: boolean; readonly error: string;
  readonly viewMode: InAppModalViewMode; readonly externalUrl: string;
  readonly externalLabel: string; readonly reqSeq: number;
  readonly openArtifact: (
    input: { readonly sessionId: string; readonly file: string; readonly title?: string },
  ) => void;
  readonly openMarkdown: (input: { readonly title: string; readonly content: string }) => void;
  readonly openExternalLink: (input: { readonly url: string; readonly label?: string }) => void;
  readonly setViewMode: (input: { readonly viewMode: InAppModalViewMode }) => void;
  readonly close: () => void;
}

const BASE_MODAL_RESET = {
  sessionId: '', filePath: '', content: '', charCount: 0, loading: false, error: '',
  viewMode: 'markdown' as InAppModalViewMode, externalUrl: '', externalLabel: '',
};

/** 全局应用内内容弹窗 Zustand 5 Store 实例。 */
export const useInAppModalStore = zustand.create<InAppModalStoreState>((set, get) => ({
  open: false, mode: 'markdown', title: '', reqSeq: 0, ...BASE_MODAL_RESET,

  openArtifact(input): void {
    const cleanSid = input.sessionId.trim();
    const cleanFile = input.file.trim();
    const title = input.title?.trim() || cleanFile;
    const viewMode: InAppModalViewMode = cleanFile.toLowerCase().endsWith('.txt') ? 'raw' : 'markdown';
    const nextSeq = get().reqSeq + 1;
    if (!cleanSid || !cleanFile) {
      set({
        ...BASE_MODAL_RESET, open: true, mode: 'artifact', title, sessionId: cleanSid, filePath: cleanFile,
        viewMode, error: '缺少有效的 20 位会话编号或相对文件路径，无法读取正文内容。', reqSeq: nextSeq,
      });
      return;
    }
    set({
      ...BASE_MODAL_RESET, open: true, mode: 'artifact', title, sessionId: cleanSid, filePath: cleanFile,
      loading: true, viewMode, reqSeq: nextSeq,
    });
    void apiClient.fetchSessionPromptArtifact({ sessionId: cleanSid, file: cleanFile }).then(
      (res) => {
        if (get().reqSeq === nextSeq) {
          set({ loading: false, content: res.content, charCount: res.charCount, filePath: res.file, error: '' });
        }
      },
      (err: unknown) => {
        if (get().reqSeq === nextSeq) {
          set({ loading: false, error: commonUtils.extractErrorMessage({ err, fallback: '读取会话关联文件正文失败' }) });
        }
      },
    );
  },

  openMarkdown(input): void {
    set({
      ...BASE_MODAL_RESET, open: true, mode: 'markdown', title: input.title.trim() || '内容详情',
      content: input.content, charCount: input.content.length, reqSeq: get().reqSeq + 1,
    });
  },

  openExternalLink(input): void {
    const cleanUrl = input.url.trim();
    set({
      ...BASE_MODAL_RESET, open: true, mode: 'external-link', title: '外部链接详情', viewMode: 'raw',
      externalUrl: cleanUrl, externalLabel: input.label?.trim() || cleanUrl, reqSeq: get().reqSeq + 1,
    });
  },

  setViewMode(input): void { set({ viewMode: input.viewMode }); },
  close(): void { set({ open: false, loading: false, reqSeq: get().reqSeq + 1 }); },
}));


// ======================================= 全站统一应用内内容弹窗组件（InAppContentModal） =======================================

interface InAppContentModalProps {
  readonly renderMarkdown?: (
    input: { readonly markdownText: string; readonly sessionId?: string },
  ) => react.JSX.Element;
}

/** 渲染全站统一的零子窗口应用内内容浏览弹窗。 */
export function InAppContentModal(props: InAppContentModalProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState(false);
  const st = useInAppModalStore();

  react.useEffect(() => setCopied(false), [st.open, st.mode, st.title, st.content, st.externalUrl]);

  const handleCopy = async (): Promise<void> => {
    const isExt = st.mode === 'external-link';
    const ok = await commonUtils.copyTextSafe({ text: isExt ? st.externalUrl : st.content });
    if (!ok) { void antdMsg.error('复制失败，当前环境不支持剪贴板写入'); return; }
    setCopied(true);
    void antdMsg.success(isExt ? '已复制外部链接到剪贴板' : '已复制完整正文到剪贴板');
    window.setTimeout(() => setCopied(false), 1600);
  };

  const isTextMode = st.mode === 'artifact' || st.mode === 'markdown';
  const copyDisabled = (isTextMode && !st.content) || (st.mode === 'external-link' && !st.externalUrl);
  let copyLabel = st.mode === 'external-link' ? '复制链接' : '复制内容';
  if (copied) copyLabel = '已复制';

  let renderedMdNode: react.JSX.Element | null = null;
  if (isTextMode && st.viewMode === 'markdown' && st.content) {
    if (props.renderMarkdown) {
      renderedMdNode = props.renderMarkdown({ markdownText: st.content, sessionId: st.sessionId || undefined });
    } else {
      renderedMdNode = (
        <div className="jb-markdown">
          <reactMarkdown.default remarkPlugins={[remarkGfm.default]}>{st.content}</reactMarkdown.default>
        </div>
      );
    }
  }

  let modalIcon = <antdIcons.FileTextOutlined className="jb-icon-cyan" />;
  if (st.mode === 'external-link') modalIcon = <antdIcons.LinkOutlined className="jb-icon-cyan" />;
  const copyIcon = copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />;

  return (
    <antd.Modal open={st.open} onCancel={st.close} footer={null} destroyOnHidden={false}
      width={st.mode === 'external-link' ? 580 : 860}
      title={
        <div className="jb-inapp-modal__head-title">
          {modalIcon}<span className="jb-inapp-modal__title-text" title={st.title}>{st.title}</span>
        </div>
      }>
      <div className="jb-inapp-modal">
        <div className="jb-inapp-modal__toolbar">
          <div className="jb-inapp-modal__meta">
            {st.filePath && (
              <span className="jb-mono-chip jb-inapp-modal__path" title={st.filePath}>{st.filePath}</span>
            )}
            {isTextMode && st.charCount > 0 && (
              <span className="jb-mono-chip">{st.charCount.toLocaleString()} 字符</span>
            )}
          </div>
          <div className="jb-inapp-modal__actions">
            {isTextMode && (
              <antd.Segmented size="small" value={st.viewMode}
                options={[{ label: 'Markdown', value: 'markdown' }, { label: '原文', value: 'raw' }]}
                onChange={(val) => { if (val === 'markdown' || val === 'raw') st.setViewMode({ viewMode: val }); }} />
            )}
            <antd.Button size="small" type="primary" disabled={copyDisabled} onClick={() => void handleCopy()}
              icon={copyIcon}>{copyLabel}</antd.Button>
          </div>
        </div>

        {st.loading && <div className="jb-pending-card"><antd.Spin size="small" /><span>正在加载完整正文内容…</span></div>}
        {!st.loading && st.error && <antd.Alert type="error" showIcon message="内容加载失败" description={st.error} />}
        {!st.loading && !st.error && st.mode === 'external-link' && (
          <div className="jb-inapp-modal__link-box">
            <div className="jb-inapp-modal__link-hint">
              <antdIcons.SafetyOutlined className="jb-icon-cyan" />
              <span>为避免应用内弹出子窗口干扰工作流，外链已安全拦截为本窗查看；请一键复制后在浏览器打开。</span>
            </div>
            {st.externalLabel && st.externalLabel !== st.externalUrl && (
              <div className="jb-inapp-modal__link-row">
                <span className="jb-inapp-modal__link-key">链接标题</span>
                <span className="jb-inapp-modal__link-val">{st.externalLabel}</span>
              </div>
            )}
            <div className="jb-inapp-modal__link-row">
              <span className="jb-inapp-modal__link-key">完整地址</span>
              <code className="jb-inapp-modal__link-url">{st.externalUrl}</code>
            </div>
          </div>
        )}
        {!st.loading && !st.error && isTextMode && (
          <div className="jb-inapp-modal__body">
            {!st.content && <div className="jb-empty-hint">文件内容为空。</div>}
            {st.viewMode === 'markdown' && renderedMdNode}
            {st.viewMode === 'raw' && st.content && <pre className="jb-inapp-modal__pre">{st.content}</pre>}
          </div>
        )}
      </div>
    </antd.Modal>
  );
}
