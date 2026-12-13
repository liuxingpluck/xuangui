/**
 * 积木 AI 工作区右侧单会话无遮罩执行轨迹分栏面板组件（`SessionLogDrawer`）。
 * 1. 核心职责：在工作区视图中按需展开右侧无遮罩轨迹分栏，支持「树形轨迹 / 链路矩阵 / 可读详情 (.md) / 原始日志」四视图切换。
 * 2. 记宽与大屏：按树形/矩阵双模式独立记忆拖拽宽度，支持 85% 视口一键放大与运行中自动静默轮询。
 * 3. 可读详情：内置 `SessionReadableMdPane` 展示审计 Markdown 与分步系统提示词快照，支持展开、大窗查看与复制。
 * 4. 挂载方：`web/plugins/workspaces/WorkspacesView.tsx`，协同 `SessionLogStore`、`TraceTreeBuilder`、`TraceStepCards`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import * as botStoreMod from '../stores/BotStore.ts';
import * as sessionLogStoreMod from '../stores/SessionLogStore.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as inAppModal from './InAppContentModal.tsx';
import * as markdownBody from './MarkdownBody.tsx';
import * as paneResize from './PaneResizeHook.ts';
import * as stepCards from './TraceStepCards.tsx';
import * as traceTreeBuilder from './TraceTreeBuilder.ts';

//==========================================================
// 轮询、尺寸常量与状态比较辅助函数
//==========================================================

/** 轨迹分栏定时刷新、载荷截断上限及双视图持久化宽度常量。 */
const LIVE_LOG_POLL_MS = 1500;
const LIVE_READABLE_POLL_MS = 2500;
const MAX_PAYLOAD_PREVIEW_CHARS = 65_536;
const DEFAULT_TRACE_PANE_WIDTH = 560;
const DEFAULT_MATRIX_PANE_WIDTH = 680;
const MIN_TRACE_PANE_WIDTH = 360;
const MAX_TRACE_VIEWPORT_RATIO = 0.88;
const EXPANDED_VIEWPORT_RATIO = 0.85;
const TRACE_TIMELINE_WIDTH_KEY = 'jb:layout:trace-timeline-width';
const TRACE_MATRIX_WIDTH_KEY = 'jb:layout:trace-matrix-width';

/**
 * 切换 Record<string, true> 集合中单个键的选中态（不可变更新）。
 * @param prev 旧映射表。
 * @param key 待切换键值。
 * @returns 新映射表。
 */
function toggleKeyFlag(prev: Record<string, true>, key: string): Record<string, true> {
  const next: Record<string, true> = { ...prev };
  if (next[key] === true) delete next[key];
  else next[key] = true;
  return next;
}

/**
 * 判断两次可读详情接口响应内容是否完全一致（防止无变化重绘打断滚动）。
 * @param prev 上一次已加载的可读详情响应。
 * @param next 最新拉取到的可读详情响应。
 * @returns 完全一致返回 true。
 */
function isSameReadablePayload(
  prev: types.SessionReadableMdResponse | undefined,
  next: types.SessionReadableMdResponse,
): boolean {
  if (prev === undefined || prev.sessionId !== next.sessionId || prev.relPath !== next.relPath) return false;
  if (prev.markdown !== next.markdown || prev.promptSnapshots.length !== next.promptSnapshots.length) return false;
  for (let idx = 0; idx < next.promptSnapshots.length; idx += 1) {
    const a = prev.promptSnapshots[idx];
    const b = next.promptSnapshots[idx];
    if (a === undefined || b === undefined) return false;
    if (a.step !== b.step || a.relPath !== b.relPath || a.charCount !== b.charCount || a.content !== b.content) {
      return false;
    }
  }
  return true;
}

//==========================================================
// 「可读详情 (.md)」子面板与分步提示词快照区
//==========================================================

/**
 * 渲染轨迹抽屉「可读详情 (.md)」页签内容（路径胶囊 + 分步提示词折叠区 + 审计 Markdown 正文）。
 * @param props 目标会话编号、运行态标识、外部刷新计数与加载回调。
 * @returns 可读详情面板 JSX 元素。
 */
function SessionReadableMdPane(props: {
  readonly sessionId: string;           /** 目标 20 位会话唯一编号 */
  readonly isTargetRunning: boolean;    /** 目标会话当前是否仍在运行中 */
  readonly externalRefreshTick: number; /** 外部顶栏点击刷新时递增的脉冲计数 */
  readonly onMarkdownLoaded?: (input: {
    readonly sessionId: string;         /** 对应 20 位会话编号 */
    readonly markdown: string;          /** 已加载的审计 Markdown 全文 */
  }) => void;                           /** 最新可读 Markdown 加载完成通知回调 */
}): react.JSX.Element {
  // 1. 初始化可读审计数据态、分步提示词展开字典与防乱序请求引用
  const { message: antdMsg } = antd.App.useApp();
  const [data, setData] = react.useState<types.SessionReadableMdResponse | undefined>(undefined);
  const [loading, setLoading] = react.useState<boolean>(false);
  const [error, setError] = react.useState<string>('');
  const [expandedMap, setExpandedMap] = react.useState<Record<string, true>>({});
  const reqSeqRef = react.useRef<number>(0);
  const activeSidRef = react.useRef<string>(props.sessionId);
  const mountedRef = react.useRef<boolean>(true);
  const latestDataRef = react.useRef<types.SessionReadableMdResponse | undefined>(undefined);
  const onLoadedRef = react.useRef(props.onMarkdownLoaded);

  activeSidRef.current = props.sessionId;
  latestDataRef.current = data;
  onLoadedRef.current = props.onMarkdownLoaded;

  react.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);


  // 2. 拉取会话可读审计 Markdown（含切换重载、手动刷新与运行中静默轮询）
  /** 拉取可读审计 Markdown 与系统提示词快照（带防乱序校验）。 */
  const loadReadableMd = react.useCallback(async (targetSessionId: string, silent: boolean): Promise<void> => {
    const cleanId = targetSessionId.trim();
    if (cleanId.length === 0) return;
    reqSeqRef.current += 1;
    const mySeq = reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const res = await apiClient.fetchSessionReadableMd({ sessionId: cleanId, silent });
      if (!mountedRef.current || reqSeqRef.current !== mySeq || activeSidRef.current !== cleanId) return;
      if (!isSameReadablePayload(latestDataRef.current, res)) setData(res);
      setError('');
      setLoading(false);
      onLoadedRef.current?.({ sessionId: cleanId, markdown: res.markdown });
    } catch (err: unknown) {
      if (!mountedRef.current || reqSeqRef.current !== mySeq || activeSidRef.current !== cleanId) return;
      setLoading(false);
      if (!silent || latestDataRef.current === undefined) {
        setError(commonUtils.extractErrorMessage({ err, fallback: '加载可读审计详情失败' }));
      }
    }
  }, []);

  react.useEffect(() => {
    setData(undefined);
    setError('');
    setExpandedMap({});
    void loadReadableMd(props.sessionId, false);
  }, [props.sessionId, loadReadableMd]);

  react.useEffect(() => {
    if (props.externalRefreshTick > 0) void loadReadableMd(props.sessionId, false);
  }, [props.externalRefreshTick, props.sessionId, loadReadableMd]);

  react.useEffect(() => {
    if (!props.isTargetRunning || props.sessionId.trim().length === 0) return undefined;
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadReadableMd(props.sessionId, true);
    }, LIVE_READABLE_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [props.isTargetRunning, props.sessionId, loadReadableMd]);

  /** 复制指定文本并弹出成功或失败提示。 */
  const copyWithToast = (text: string, okTip: string): void => {
    void commonUtils.copyTextSafe({ text }).then((ok) => {
      if (ok) void antdMsg.success(okTip);
      else void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
    });
  };


  // 3. 渲染顶部路径操作条、分步系统提示词快照折叠列表与审计 Markdown 正文
  const snapshots = data?.promptSnapshots ?? [];
  const relPathText = data !== undefined ? data.relPath.trim() : '';
  const markdownText = data !== undefined ? data.markdown : '';
  const pathDisplay = relPathText.length > 0 ? relPathText : '尚未生成相对落盘路径';

  return (
    <div className="jb-readable-md" aria-label="会话可读审计详情">
      <div className="jb-readable-md__bar">
        <span className="jb-mono-chip jb-readable-md__path" title={pathDisplay}>
          <antdIcons.FileMarkdownOutlined className="jb-icon-cyan" />
          <span className="jb-readable-md__path-text">{pathDisplay}</span>
        </span>
        <div className="jb-readable-md__bar-actions">
          <antd.Button
            size="small" icon={<antdIcons.CopyOutlined />} disabled={relPathText.length === 0}
            onClick={() => copyWithToast(relPathText, '已复制审计 Markdown 相对路径')}
          >
            复制路径
          </antd.Button>
          <antd.Button
            size="small" icon={<antdIcons.ReloadOutlined />} loading={loading}
            onClick={() => void loadReadableMd(props.sessionId, false)}
          >
            刷新
          </antd.Button>
        </div>
      </div>

      {error.length > 0 && (
        <antd.Alert
          type="error" showIcon message="加载可读详情失败" description={error}
          action={
            <antd.Button size="small" onClick={() => void loadReadableMd(props.sessionId, false)}>重试</antd.Button>
          }
        />
      )}

      {loading && data === undefined && (
        <div className="jb-pending-card">
          <antd.Spin size="small" />
          <span>正在加载可读详情 (.md)…</span>
        </div>
      )}

      {data !== undefined && (
        <>
          <section className="jb-prompt-snapshots" aria-label="本轮注入的系统提示词快照">
            <div className="jb-prompt-snapshots__head">
              <div className="jb-prompt-snapshots__title">
                <antdIcons.FileTextOutlined className="jb-icon-cyan" />
                <span>本轮注入的系统提示词快照（{String(snapshots.length)} 步）</span>
              </div>
              {snapshots.length > 1 && (
                <div className="jb-prompt-snapshots__actions">
                  <antd.Button
                    size="small" type="text"
                    onClick={() => {
                      const next: Record<string, true> = {};
                      for (const item of snapshots) next[`${String(item.step)}:${item.relPath}`] = true;
                      setExpandedMap(next);
                    }}
                  >
                    全部展开
                  </antd.Button>
                  <antd.Button size="small" type="text" onClick={() => setExpandedMap({})}>全部收起</antd.Button>
                </div>
              )}
            </div>

            {snapshots.length === 0 && (
              <div className="jb-prompt-snapshots__empty">暂无分步系统提示词快照记录。</div>
            )}

            {snapshots.length > 0 && (
              <div className="jb-prompt-snapshots__list">
                {snapshots.map((snap) => {
                  const snapKey = `${String(snap.step)}:${snap.relPath}`;
                  const expanded = expandedMap[snapKey] === true;
                  const hasContent = snap.content.length > 0;
                  const cardCls = expanded ? 'jb-prompt-snap-card is-expanded' : 'jb-prompt-snap-card';
                  return (
                    <div key={snapKey} className={cardCls} data-expanded={expanded}>
                      <div
                        role="button" tabIndex={0} className="jb-prompt-snap-card__head" aria-expanded={expanded}
                        onClick={() => setExpandedMap((prev) => toggleKeyFlag(prev, snapKey))}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter' || ev.key === ' ') {
                            ev.preventDefault();
                            setExpandedMap((prev) => toggleKeyFlag(prev, snapKey));
                          }
                        }}
                      >
                        <span className="jb-prompt-snap-card__caret" aria-hidden="true">
                          {expanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}
                        </span>
                        <span className="jb-prompt-snap-card__step">第 {String(snap.step)} 步</span>
                        <span className="jb-prompt-snap-card__path" title={snap.relPath}>{snap.relPath}</span>
                        <span className="jb-prompt-snap-card__chars">{snap.charCount.toLocaleString()} 字符</span>
                        <antd.Tooltip title="在应用内大窗查看本步系统提示词正文">
                          <antd.Button
                            size="small" type="text" className="jb-prompt-snap-card__copy"
                            icon={<antdIcons.ExpandOutlined />} disabled={!hasContent}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              inAppModal.useInAppModalStore.getState().openMarkdown({
                                title: `第 ${String(snap.step)} 步系统提示词 · ${snap.relPath}`,
                                content: snap.content,
                              });
                            }}
                          >
                            弹窗查看
                          </antd.Button>
                        </antd.Tooltip>
                        <antd.Tooltip title="复制本步完整系统提示词">
                          <antd.Button
                            size="small" type="text" className="jb-prompt-snap-card__copy"
                            icon={<antdIcons.CopyOutlined />} disabled={!hasContent}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              copyWithToast(snap.content, `已复制第 ${String(snap.step)} 步系统提示词`);
                            }}
                          >
                            复制
                          </antd.Button>
                        </antd.Tooltip>
                      </div>
                      {expanded && (
                        <div className="jb-prompt-snap-card__body">
                          {hasContent && <pre className="jb-prompt-snap-card__pre">{snap.content}</pre>}
                          {!hasContent && <div className="jb-prompt-snap-card__empty">本步提示词快照内容为空。</div>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="jb-readable-md__body" aria-label="人类可读审计正文">
            {markdownText.trim().length > 0 && (
              <markdownBody.MarkdownBody markdownText={markdownText} sessionId={props.sessionId} />
            )}
            {markdownText.trim().length === 0 && (
              <div className="jb-empty-hint">当前会话尚未生成可读审计 Markdown 正文。</div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

//==========================================================
// 工作区右侧执行轨迹主分栏面板（SessionLogDrawer）
//==========================================================

/**
 * 渲染工作区右侧单会话 20 位 ID 无遮罩按需执行轨迹分栏面板。
 * 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 * @returns 右侧执行轨迹分栏 JSX 元素（未开启时不占用任何界面宽度）。
 */
export function SessionLogDrawer(): react.JSX.Element | null {
  // 1. 订阅轨迹 Store、维护树分支展开集合与 JSON 载荷预览弹窗状态
  const { message: antdMsg } = antd.App.useApp();
  const [branchExpandedIds, setBranchExpandedIds] = react.useState<Record<string, true>>({});
  const [detailExpandedIds, setDetailExpandedIds] = react.useState<Record<string, true>>({});
  const [readableRefreshTick, setReadableRefreshTick] = react.useState<number>(0);
  const [cachedReadableMd, setCachedReadableMd] = react.useState<{
    readonly sessionId: string; /** 缓存归属的 20 位会话编号 */
    readonly markdown: string;  /** 已加载的 Markdown 正文文本 */
  }>({ sessionId: '', markdown: '' });
  const initBranchSidRef = react.useRef<string>('');
  const payloadReqSeqRef = react.useRef<number>(0);
  const drawerCtxRef = react.useRef<{
    readonly open: boolean;     /** 抽屉开启状态 */
    readonly sessionId: string; /** 当前会话编号 */
  }>({ open: false, sessionId: '' });
  const [payloadModal, setPayloadModal] = react.useState<{
    readonly title: string; /** 载荷快照文件名标题 */
    readonly text: string;  /** 格式化截断后的 JSON 正文文本 */
  } | undefined>(undefined);

  const logStore = sessionLogStoreMod.useSessionLogStore();
  const sourceAvailable = botStoreMod.useBotStore((state) => state.health?.sourceAvailable === true);
  const {
    open, targetSessionId: sessionId, sessionModel, targetRunning: isTargetRunning, viewMode,
    lines: logLines, treeSteps, loading: loadingLog, error: logError, expanded: isExpandedWide,
    setViewMode, toggleExpanded, setExpanded, refreshSessionLog, closeSessionLog,
  } = logStore;
  drawerCtxRef.current = { open, sessionId };


  // 2. 绑定双视图独立拖拽记宽、派生调用树/矩阵模型及运行中静默轮询副作用
  const traceResize = paneResize.usePaneResize({
    storageKey: viewMode === 'matrix' ? TRACE_MATRIX_WIDTH_KEY : TRACE_TIMELINE_WIDTH_KEY,
    defaultWidth: viewMode === 'matrix' ? DEFAULT_MATRIX_PANE_WIDTH : DEFAULT_TRACE_PANE_WIDTH,
    minWidth: MIN_TRACE_PANE_WIDTH,
    getMaxWidth: () => Math.max(MIN_TRACE_PANE_WIDTH, Math.floor(window.innerWidth * MAX_TRACE_VIEWPORT_RATIO)),
    edge: 'left', disabled: !open, expanded: isExpandedWide,
    expandedViewportRatio: EXPANDED_VIEWPORT_RATIO,
    onExitExpanded: () => setExpanded({ expanded: false }),
  });

  const traceRoots = react.useMemo(
    () => traceTreeBuilder.buildTraceTree({ treeSteps, lines: logLines }), [treeSteps, logLines],
  );
  const treeStats = react.useMemo(() => traceTreeBuilder.computeTreeStats({ roots: traceRoots }), [traceRoots]);
  const matrixNodes = react.useMemo(() => {
    if (logLines.length > 0) return traceTreeBuilder.parseTraceTimeline({ lines: logLines });
    return traceTreeBuilder.convertTreeToMatrixNodes({ roots: traceRoots });
  }, [logLines, traceRoots]);

  react.useEffect(() => {
    initBranchSidRef.current = '';
    setBranchExpandedIds({});
    setDetailExpandedIds({});
    setCachedReadableMd({ sessionId: '', markdown: '' });
  }, [sessionId]);

  react.useEffect(() => {
    payloadReqSeqRef.current += 1;
    setPayloadModal(undefined);
  }, [sessionId, open]);

  react.useEffect(() => {
    if (sessionId.length === 0 || traceRoots.length === 0 || initBranchSidRef.current === sessionId) return;
    initBranchSidRef.current = sessionId;
    setBranchExpandedIds(traceTreeBuilder.collectDefaultExpandedBranchIds({ roots: traceRoots }));
  }, [sessionId, traceRoots]);

  react.useEffect(() => {
    if (!open || !isTargetRunning) return undefined;
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshSessionLog({ silent: true });
    }, LIVE_LOG_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [open, isTargetRunning, refreshSessionLog]);


  // 3. 定义分支展开/折叠、JSON 载荷查看与 VSCode 源码跳转回调
  /** 切换单个树形分支节点的展开/折叠状态。 */
  const toggleBranch = react.useCallback((id: string) => setBranchExpandedIds((p) => toggleKeyFlag(p, id)), []);
  /** 切换单个轨迹节点的原文摘要展开/收起状态。 */
  const toggleDetail = react.useCallback((id: string) => setDetailExpandedIds((p) => toggleKeyFlag(p, id)), []);
  /** 展开当前树中全部带子节点的分支。 */
  const expandAllBranches = react.useCallback(() => {
    const allMap: Record<string, true> = {};
    for (const branchId of treeStats.branchIds) allMap[branchId] = true;
    setBranchExpandedIds(allMap);
  }, [treeStats.branchIds]);
  /** 仅恢复展开包含模型回复或关键工具调用的主干分支。 */
  const expandMainlineBranches = react.useCallback(
    () => setBranchExpandedIds(traceTreeBuilder.collectDefaultExpandedBranchIds({ roots: traceRoots })), [traceRoots],
  );
  /** 折叠全部分支节点，仅保留顶层根步骤。 */
  const collapseAllBranches = react.useCallback(() => setBranchExpandedIds({}), []);

  /** 拉取单条轨迹关联的脱敏 JSON 载荷并在弹窗内截断预览（防跨会话竞态回写）。 */
  const inspectPayload = react.useCallback((ref: types.TracePayloadRef) => {
    payloadReqSeqRef.current += 1;
    const reqSeq = payloadReqSeqRef.current;
    const reqSid = drawerCtxRef.current.sessionId;
    void apiClient.fetchLogPayload({ date: ref.date, file: ref.file }).then(
      (data) => {
        if (
          reqSeq !== payloadReqSeqRef.current
          || !drawerCtxRef.current.open
          || drawerCtxRef.current.sessionId !== reqSid
        ) {
          return;
        }
        const rawFormatted: unknown = JSON.stringify(data, null, 2);
        const fullText = typeof rawFormatted === 'string' ? rawFormatted : '';
        let shownText = fullText;
        if (fullText.length > MAX_PAYLOAD_PREVIEW_CHARS) {
          shownText = `${fullText.slice(0, MAX_PAYLOAD_PREVIEW_CHARS)}\n…（已截断，共 ${String(fullText.length)} 字符）`;
        }
        setPayloadModal({ title: ref.file, text: shownText });
      },
      () => {
        if (reqSeq === payloadReqSeqRef.current) void antdMsg.error('读取载荷 JSON 快照失败');
      },
    );
  }, [antdMsg]);

  /** 在源码映射激活时调用后端打开对应 VSCode 文件与行号。 */
  const handleOpenLocation = react.useCallback((location: string) => {
    if (!stepCards.canShowSourceLocation({ location, sourceAvailable })) return;
    void apiClient.openInVscode({ location }).then(
      (res) => void antdMsg.success(`已在 VSCode 打开 ${res.opened}`),
      (err: unknown) => void antdMsg.error(`打开 VSCode 失败：${commonUtils.extractErrorMessage({ err })}`),
    );
  }, [antdMsg, sourceAvailable]);

  if (!open) return null;

  let paneClass = 'jb-trace-pane jb-trace-pane--open';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--left jb-trace-pane__resizer';
  if (traceResize.isResizing) {
    paneClass += ' is-resizing';
    resizerClass += ' is-active';
  }
  let bodyClass = 'jb-trace-pane__body';
  let sessionLogClass = 'jb-session-log';
  if (viewMode === 'matrix') {
    bodyClass += ' jb-trace-pane__body--matrix';
    sessionLogClass += ' jb-session-log--matrix';
  }
  let expandBtnTip = '展开至大屏宽度（85% 视口），方便浏览宽链路矩阵表格';
  if (isExpandedWide) expandBtnTip = '还原为上次轨迹分栏宽度';
  let expandBtnIcon = <antdIcons.FullscreenOutlined />;
  if (isExpandedWide) expandBtnIcon = <antdIcons.FullscreenExitOutlined />;
  const hasTraceData = traceRoots.length > 0 || logLines.length > 0;

  let copyText = logLines.join('\n');
  if (copyText.length === 0 && treeSteps.length > 0) copyText = JSON.stringify(treeSteps, null, 2);
  let copyBtnTip = '复制完整会话轨迹日志';
  let copySuccessTip = '已复制完整会话轨迹日志';
  if (viewMode === 'readable') {
    copyBtnTip = '复制当前会话可读详情 (.md)';
    copySuccessTip = '已复制可读详情 Markdown';
    copyText = cachedReadableMd.sessionId === sessionId ? cachedReadableMd.markdown : '';
  }

  return (
    <aside className={paneClass} style={{ width: traceResize.width }} aria-label="工作区会话右侧执行轨迹分栏面板">
      <div
        className={resizerClass} role="separator" aria-orientation="vertical"
        aria-label="拖动调整执行轨迹分栏宽度（双击恢复默认）" title="拖动调整宽度，双击恢复默认宽度"
        onPointerDown={traceResize.handlePointerDown} onDoubleClick={traceResize.handleResetWidth}
      />
      <div className="jb-trace-pane__inner">
        <header className="jb-trace-pane__header">
          <div className="jb-session-log__title">
            <antdIcons.BranchesOutlined className="jb-icon-cyan" />
            <span>执行轨迹</span>
            {isTargetRunning && <antd.Tag color="processing">实时追踪</antd.Tag>}
          </div>
          <div className="jb-trace-pane__controls">
            <antd.Segmented
              size="small" value={viewMode}
              options={[
                { label: '树形轨迹', value: 'timeline' },
                { label: '链路矩阵', value: 'matrix' },
                { label: '可读详情 (.md)', value: 'readable' },
                { label: '原始日志', value: 'raw' },
              ]}
              onChange={(val) => {
                if (val === 'timeline' || val === 'matrix' || val === 'readable' || val === 'raw') {
                  setViewMode({ viewMode: val });
                }
              }}
            />
            <antd.Tooltip title={expandBtnTip}>
              <antd.Button
                size="small" aria-label={expandBtnTip} onClick={toggleExpanded} icon={expandBtnIcon}
              >
                {isExpandedWide ? '还原' : '放大'}
              </antd.Button>
            </antd.Tooltip>
            <antd.Tooltip title={copyBtnTip}>
              <antd.Button
                size="small" icon={<antdIcons.CopyOutlined />} disabled={copyText.length === 0}
                onClick={() => {
                  void commonUtils.copyTextSafe({ text: copyText }).then((copied) => {
                    if (copied) void antdMsg.success(copySuccessTip);
                    else void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
                  });
                }}
              >
                复制
              </antd.Button>
            </antd.Tooltip>
            <antd.Tooltip title="刷新执行轨迹">
              <antd.Button
                size="small" icon={<antdIcons.ReloadOutlined />} loading={loadingLog} aria-label="刷新执行轨迹"
                onClick={() => {
                  if (viewMode === 'readable') {
                    setReadableRefreshTick((prev) => prev + 1);
                    void refreshSessionLog({ silent: true });
                    return;
                  }
                  void refreshSessionLog({ silent: false });
                }}
              />
            </antd.Tooltip>
            <antd.Tooltip title="收起执行轨迹分栏">
              <antd.Button
                size="small" type="text" icon={<antdIcons.CloseOutlined />}
                aria-label="关闭执行轨迹面板" onClick={closeSessionLog}
              />
            </antd.Tooltip>
          </div>
        </header>

        <div className={bodyClass}>
          <div className={sessionLogClass}>
            <div className="jb-session-log__meta">
              <span className="jb-mono-chip">会话：{sessionId}</span>
              {sessionModel.length > 0 && <span className="jb-mono-chip">模型：{sessionModel}</span>}
              <span className="jb-mono-chip">
                节点：{String(treeStats.totalCount)} · {String(treeStats.maxDepth + 1)} 层
              </span>
            </div>

            {viewMode !== 'readable' && logError.length > 0 && (
              <antd.Alert type="error" showIcon message="加载轨迹失败" description={logError} />
            )}
            {viewMode !== 'readable' && loadingLog && !hasTraceData && (
              <div className="jb-pending-card">
                <antd.Spin size="small" />
                <span>正在读取执行轨迹…</span>
              </div>
            )}
            {viewMode !== 'readable' && !loadingLog && !hasTraceData && logError.length === 0 && (
              <div className="jb-empty-hint">当前会话尚未产生执行轨迹记录。</div>
            )}

            {viewMode === 'readable' && (
              <SessionReadableMdPane
                sessionId={sessionId} isTargetRunning={isTargetRunning}
                externalRefreshTick={readableRefreshTick} onMarkdownLoaded={(loaded) => setCachedReadableMd(loaded)}
              />
            )}

            {hasTraceData && viewMode === 'timeline' && (
              <div className="jb-trace-tree-wrap">
                {treeStats.branchIds.length > 0 && (
                  <div className="jb-trace-tree__toolbar">
                    <span className="jb-trace-tip">
                      {sourceAvailable ? '垂直与折角线展示嵌套调用链 · 点击位置直达 VSCode' : '垂直与折角线展示嵌套调用链'}
                    </span>
                    <div className="jb-trace-tree__tool-btns">
                      <antd.Button size="small" type="text" onClick={expandMainlineBranches}>关键主干</antd.Button>
                      <antd.Button size="small" type="text" onClick={expandAllBranches}>全部展开</antd.Button>
                      <antd.Button size="small" type="text" onClick={collapseAllBranches}>全部折叠</antd.Button>
                    </div>
                  </div>
                )}
                <stepCards.TraceTreeView
                  roots={traceRoots} branchExpandedIds={branchExpandedIds} detailExpandedIds={detailExpandedIds}
                  onToggleBranch={toggleBranch} onToggleDetail={toggleDetail} onInspectPayload={inspectPayload}
                  onOpenLocation={handleOpenLocation} sourceAvailable={sourceAvailable}
                />
              </div>
            )}

            {hasTraceData && viewMode === 'matrix' && (
              <stepCards.TraceMatrixView
                nodes={matrixNodes} onInspectPayload={inspectPayload} onOpenLocation={handleOpenLocation}
              />
            )}

            {hasTraceData && viewMode === 'raw' && (
              <div className="jb-session-log__lines" role="log" aria-label="单会话原始轨迹日志">
                {logLines.length === 0 && (
                  <div className="jb-empty-hint">当前仅有结构化 JSON 轨迹，尚无纯文本切片行。</div>
                )}
                {logLines.map((lineText, idx) => (
                  <div key={`${String(idx)}-${lineText.slice(0, 24)}`} className="jb-log-line">
                    <span className="jb-log-line__no">{String(idx + 1).padStart(3, ' ')}</span>
                    <span className="jb-log-line__text">{lineText}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <antd.Modal
        title={payloadModal !== undefined ? `载荷快照：${payloadModal.title}` : '载荷快照'}
        open={payloadModal !== undefined} onCancel={() => setPayloadModal(undefined)} footer={null} width={680}
      >
        <pre className="jb-trace-json-pre">{payloadModal !== undefined ? payloadModal.text : ''}</pre>
      </antd.Modal>
    </aside>
  );
}
