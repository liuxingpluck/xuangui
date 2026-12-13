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

//==========================================================
// 弹窗模式契约与 Zustand 5 全局 Store
//==========================================================

/** 弹窗内容模式枚举（会话产物文件 / 静态 Markdown 正文 / 外部链接详情）。 */
export type InAppModalMode = 'artifact' | 'markdown' | 'external-link';

/** 文本查看模式枚举（富排版 Markdown / 原始纯文本）。 */
export type InAppModalViewMode = 'markdown' | 'raw';

/** 应用内内容弹窗 Zustand Store 状态与动作契约。 */
export interface InAppModalStoreState {
  readonly open: boolean;              /** 弹窗是否打开 */
  readonly mode: InAppModalMode;       /** 当前弹窗展示模式 */
  readonly title: string;              /** 弹窗顶部展示标题 */
  readonly sessionId: string;          /** 关联的 20 位会话编号 */
  readonly filePath: string;           /** 提示词或大工具输出相对路径 */
  readonly content: string;            /** 待展示的正文全文 */
  readonly charCount: number;          /** 正文字符总长度 */
  readonly loading: boolean;           /** 远端文件加载中标记 */
  readonly error: string;              /** 异常提示文本 */
  readonly viewMode: InAppModalViewMode; /** Markdown 与原文切换视图 */
  readonly externalUrl: string;        /** 外链完整 URL */
  readonly externalLabel: string;      /** 外链原始展示文案 */
  readonly reqSeq: number;             /** 防异步乱序覆盖的请求自增序号 */
  readonly openArtifact: (input: {
    readonly sessionId: string; /** 关联 20 位会话编号 */
    readonly file: string;      /** 相对提示词或工具返回路径 */
    readonly title?: string;    /** 可选自定义弹窗标题 */
  }) => void;                   /** 弹窗加载并展示会话提示词或工具全文 */
  readonly openMarkdown: (input: {
    readonly title: string;     /** 弹窗标题 */
    readonly content: string;   /** 完整 Markdown 或纯文本正文 */
  }) => void;                   /** 直接弹窗展示已有 Markdown 或文本正文 */
  readonly openExternalLink: (input: {
    readonly url: string;       /** 外部 HTTP(S) 链接地址 */
    readonly label?: string;    /** 可选链接锚文本 */
  }) => void;                   /** 弹窗展示外部链接并支持一键复制 */
  readonly setViewMode: (input: {
    readonly viewMode: InAppModalViewMode; /** 目标查看视图 */
  }) => void;                   /** 切换 Markdown 渲染与原文源码视图 */
  readonly close: () => void;   /** 关闭应用内弹窗 */
}

/** 弹窗初始重置态常量。 */
const BASE_MODAL_RESET = {
  sessionId: '', filePath: '', content: '', charCount: 0, loading: false, error: '',
  viewMode: 'markdown' as InAppModalViewMode, externalUrl: '', externalLabel: '',
};

/** 全局应用内内容弹窗 Zustand 5 Store 实例。 */
export const useInAppModalStore = zustand.create<InAppModalStoreState>((set, get) => ({
  open: false, mode: 'markdown', title: '', reqSeq: 0, ...BASE_MODAL_RESET,

  /** 弹窗拉取并查看会话关联的提示词快照或超长工具返回全文。 */
  openArtifact(input): void {
    const cleanSid = input.sessionId.trim();
    const cleanFile = input.file.trim();
    const title = input.title?.trim() || cleanFile;
    const viewMode: InAppModalViewMode = cleanFile.toLowerCase().endsWith('.txt') ? 'raw' : 'markdown';
    const nextSeq = get().reqSeq + 1;
    if (cleanSid.length === 0 || cleanFile.length === 0) {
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

  /** 直接在应用内弹窗展示已有 Markdown 或系统提示词全文。 */
  openMarkdown(input): void {
    set({
      ...BASE_MODAL_RESET, open: true, mode: 'markdown', title: input.title.trim() || '内容详情',
      content: input.content, charCount: input.content.length, reqSeq: get().reqSeq + 1,
    });
  },

  /** 在应用内弹窗展示外部链接详情并提供一键复制能力（绝不弹出子窗口）。 */
  openExternalLink(input): void {
    const cleanUrl = input.url.trim();
    set({
      ...BASE_MODAL_RESET, open: true, mode: 'external-link', title: '外部链接详情', viewMode: 'raw',
      externalUrl: cleanUrl, externalLabel: input.label?.trim() || cleanUrl, reqSeq: get().reqSeq + 1,
    });
  },

  /** 切换 Markdown 富渲染与原始文本视图。 */
  setViewMode(input): void {
    set({ viewMode: input.viewMode });
  },

  /** 关闭当前应用内弹窗并作废在途异步加载。 */
  close(): void {
    set({ open: false, loading: false, reqSeq: get().reqSeq + 1 });
  },
}));

//==========================================================
// 全站统一应用内内容弹窗组件（InAppContentModal）
//==========================================================

/** 应用内内容弹窗组件属性契约。 */
export interface InAppContentModalProps {
  readonly renderMarkdown?: (input: {
    readonly markdownText: string; /** 待渲染的 Markdown 文本 */
    readonly sessionId?: string;   /** 关联的 20 位会话编号 */
  }) => react.JSX.Element;         /** 可选由顶层传入的富 Markdown 渲染器 */
}

/**
 * 渲染全站统一的零子窗口应用内内容浏览弹窗。
 * 挂载方：web/App.tsx。
 * @param props 可选富 Markdown 渲染委托回调。
 * @returns AntD Modal JSX 元素。
 */
export function InAppContentModal(props: InAppContentModalProps): react.JSX.Element {
  // 1. 订阅弹窗全局状态并管理一键复制回执与重置副作用
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState<boolean>(false);
  const st = useInAppModalStore();

  react.useEffect(() => setCopied(false), [st.open, st.mode, st.title, st.content, st.externalUrl]);

  /** 复制当前正文内容或外部链接到剪贴板。 */
  const handleCopy = async (): Promise<void> => {
    const isExt = st.mode === 'external-link';
    const ok = await commonUtils.copyTextSafe({ text: isExt ? st.externalUrl : st.content });
    if (!ok) {
      void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
      return;
    }
    setCopied(true);
    void antdMsg.success(isExt ? '已复制外部链接到剪贴板' : '已复制完整正文到剪贴板');
    window.setTimeout(() => setCopied(false), 1600);
  };


  // 2. 派生复制按钮态、标题图标与可选富 Markdown 渲染节点
  const isTextMode = st.mode === 'artifact' || st.mode === 'markdown';
  const copyDisabled = (isTextMode && st.content.length === 0)
    || (st.mode === 'external-link' && st.externalUrl.length === 0);
  let copyLabel = st.mode === 'external-link' ? '复制链接' : '复制内容';
  if (copied) copyLabel = '已复制';

  let renderedMdNode: react.JSX.Element | null = null;
  if (isTextMode && st.viewMode === 'markdown' && st.content.length > 0) {
    if (props.renderMarkdown !== undefined) {
      renderedMdNode = props.renderMarkdown({
        markdownText: st.content, sessionId: st.sessionId.length > 0 ? st.sessionId : undefined,
      });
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


  // 3. 渲染统一应用内内容浏览弹窗（顶部工具栏、外链安全卡片与正文视图）
  return (
    <antd.Modal
      open={st.open} onCancel={st.close} footer={null} destroyOnHidden={false}
      width={st.mode === 'external-link' ? 580 : 860}
      title={
        <div className="jb-inapp-modal__head-title">
          {modalIcon}
          <span className="jb-inapp-modal__title-text" title={st.title}>{st.title}</span>
        </div>
      }
    >
      <div className="jb-inapp-modal">
        <div className="jb-inapp-modal__toolbar">
          <div className="jb-inapp-modal__meta">
            {st.filePath.length > 0 && (
              <span className="jb-mono-chip jb-inapp-modal__path" title={st.filePath}>{st.filePath}</span>
            )}
            {isTextMode && st.charCount > 0 && (
              <span className="jb-mono-chip">{st.charCount.toLocaleString()} 字符</span>
            )}
          </div>
          <div className="jb-inapp-modal__actions">
            {isTextMode && (
              <antd.Segmented
                size="small" value={st.viewMode}
                options={[{ label: 'Markdown', value: 'markdown' }, { label: '原文', value: 'raw' }]}
                onChange={(val) => {
                  if (val === 'markdown' || val === 'raw') st.setViewMode({ viewMode: val });
                }}
              />
            )}
            <antd.Button
              size="small" type="primary" disabled={copyDisabled} onClick={() => void handleCopy()}
              icon={copied ? <antdIcons.CheckOutlined /> : <antdIcons.CopyOutlined />}
            >
              {copyLabel}
            </antd.Button>
          </div>
        </div>

        {st.loading && (
          <div className="jb-pending-card"><antd.Spin size="small" /><span>正在加载完整正文内容…</span></div>
        )}
        {!st.loading && st.error.length > 0 && (
          <antd.Alert type="error" showIcon message="内容加载失败" description={st.error} />
        )}
        {!st.loading && st.error.length === 0 && st.mode === 'external-link' && (
          <div className="jb-inapp-modal__link-box">
            <div className="jb-inapp-modal__link-hint">
              <antdIcons.SafetyOutlined className="jb-icon-cyan" />
              <span>为避免应用内弹出子窗口干扰工作流，外链已安全拦截为本窗查看；请一键复制后在浏览器打开。</span>
            </div>
            {st.externalLabel.length > 0 && st.externalLabel !== st.externalUrl && (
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
        {!st.loading && st.error.length === 0 && isTextMode && (
          <div className="jb-inapp-modal__body">
            {st.content.length === 0 && <div className="jb-empty-hint">文件内容为空。</div>}
            {st.viewMode === 'markdown' && renderedMdNode}
            {st.viewMode === 'raw' && st.content.length > 0 && <pre className="jb-inapp-modal__pre">{st.content}</pre>}
          </div>
        )}
      </div>
    </antd.Modal>
  );
}
