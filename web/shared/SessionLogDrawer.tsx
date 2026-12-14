/**
 * 积木 AI 工作区右侧单会话无遮罩执行轨迹分栏面板组件（`SessionLogDrawer`）。
 * 支持「树形轨迹 / 链路矩阵 / 可读详情 (.md) / 原始日志」四视图切换与拖拽记宽。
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


// ======================================= 轮询、尺寸常量与状态比较辅助函数 =======================================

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

function toggleKeyFlag(prev: Record<string, true>, key: string): Record<string, true> {
  const next: Record<string, true> = { ...prev };
  if (next[key] === true) delete next[key];
  else next[key] = true;
  return next;
}

function isSameReadablePayload(
  prev: types.SessionReadableMdResponse | undefined, next: types.SessionReadableMdResponse,
): boolean {
  if (!prev || prev.sessionId !== next.sessionId || prev.relPath !== next.relPath) return false;
  if (prev.markdown !== next.markdown || prev.promptSnapshots.length !== next.promptSnapshots.length) return false;
  return next.promptSnapshots.every((b, idx) => {
    const a = prev.promptSnapshots[idx];
    return a !== undefined && a.step === b.step && a.relPath === b.relPath
      && a.charCount === b.charCount && a.content === b.content;
  });
}


// ======================================= 「可读详情 (.md)」子面板与分步提示词快照区 =======================================

function SessionReadableMdPane(props: {
  readonly sessionId: string; readonly isTargetRunning: boolean; readonly externalRefreshTick: number;
  readonly onMarkdownLoaded?: (input: { readonly sessionId: string; readonly markdown: string }) => void;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [data, setData] = react.useState<types.SessionReadableMdResponse | undefined>(undefined);
  const [loading, setLoading] = react.useState(false);
  const [error, setError] = react.useState('');
  const [expandedMap, setExpandedMap] = react.useState<Record<string, true>>({});
  const reqSeqRef = react.useRef(0);
  const activeSidRef = react.useRef(props.sessionId);
  const mountedRef = react.useRef(true);
  const latestDataRef = react.useRef<types.SessionReadableMdResponse | undefined>(undefined);
  const onLoadedRef = react.useRef(props.onMarkdownLoaded);
  activeSidRef.current = props.sessionId;
  latestDataRef.current = data;
  onLoadedRef.current = props.onMarkdownLoaded;

  react.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; reqSeqRef.current += 1; };
  }, []);

  const loadReadableMd = react.useCallback(async (targetSessionId: string, silent: boolean): Promise<void> => {
    const cleanId = targetSessionId.trim();
    if (!cleanId) return;
    const mySeq = ++reqSeqRef.current;
    if (!silent) { setLoading(true); setError(''); }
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
      if (!silent || !latestDataRef.current) {
        setError(commonUtils.extractErrorMessage({ err, fallback: '加载可读审计详情失败' }));
      }
    }
  }, []);

  react.useEffect(() => {
    setData(undefined); setError(''); setExpandedMap({});
    void loadReadableMd(props.sessionId, false);
  }, [props.sessionId, loadReadableMd]);
  react.useEffect(() => {
    if (props.externalRefreshTick > 0) void loadReadableMd(props.sessionId, false);
  }, [props.externalRefreshTick, props.sessionId, loadReadableMd]);
  react.useEffect(() => {
    if (!props.isTargetRunning || !props.sessionId.trim()) return undefined;
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadReadableMd(props.sessionId, true);
    }, LIVE_READABLE_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [props.isTargetRunning, props.sessionId, loadReadableMd]);

  const copyWithToast = (text: string, okTip: string): void => {
    void commonUtils.copyTextSafe({ text }).then((ok) => {
      if (ok) void antdMsg.success(okTip);
      else void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
    });
  };

  const snapshots = data?.promptSnapshots ?? [];
  const relPathText = data?.relPath.trim() ?? '';
  const markdownText = data?.markdown ?? '';
  const pathDisplay = relPathText || '尚未生成相对落盘路径';

  return (
    <div className="jb-readable-md" aria-label="会话可读审计详情">
      <div className="jb-readable-md__bar">
        <span className="jb-mono-chip jb-readable-md__path" title={pathDisplay}>
          <antdIcons.FileMarkdownOutlined className="jb-icon-cyan" />
          <span className="jb-readable-md__path-text">{pathDisplay}</span>
        </span>
        <div className="jb-readable-md__bar-actions">
          <antd.Button size="small" icon={<antdIcons.CopyOutlined />} disabled={!relPathText}
            onClick={() => copyWithToast(relPathText, '已复制审计 Markdown 相对路径')}>复制路径</antd.Button>
          <antd.Button size="small" icon={<antdIcons.ReloadOutlined />} loading={loading}
            onClick={() => void loadReadableMd(props.sessionId, false)}>刷新</antd.Button>
        </div>
      </div>

      {error && (
        <antd.Alert type="error" showIcon message="加载可读详情失败" description={error}
          action={(
            <antd.Button size="small" onClick={() => void loadReadableMd(props.sessionId, false)}>重试</antd.Button>
          )} />
      )}
      {loading && !data && (
        <div className="jb-pending-card"><antd.Spin size="small" /><span>正在加载可读详情 (.md)…</span></div>
      )}

      {data && (
        <>
          <section className="jb-prompt-snapshots" aria-label="本轮注入的系统提示词快照">
            <div className="jb-prompt-snapshots__head">
              <div className="jb-prompt-snapshots__title">
                <antdIcons.FileTextOutlined className="jb-icon-cyan" />
                <span>本轮注入的系统提示词快照（{String(snapshots.length)} 步）</span>
              </div>
              {snapshots.length > 1 && (
                <div className="jb-prompt-snapshots__actions">
                  <antd.Button size="small" type="text" onClick={() => {
                    const next: Record<string, true> = {};
                    for (const item of snapshots) next[`${String(item.step)}:${item.relPath}`] = true;
                    setExpandedMap(next);
                  }}>全部展开</antd.Button>
                  <antd.Button size="small" type="text" onClick={() => setExpandedMap({})}>全部收起</antd.Button>
                </div>
              )}
            </div>
            {snapshots.length === 0 && <div className="jb-prompt-snapshots__empty">暂无分步系统提示词快照记录。</div>}
            {snapshots.length > 0 && (
              <div className="jb-prompt-snapshots__list">
                {snapshots.map((snap) => {
                  const snapKey = `${String(snap.step)}:${snap.relPath}`;
                  const expanded = expandedMap[snapKey] === true;
                  const hasContent = snap.content.length > 0;
                  const cardCls = expanded ? 'jb-prompt-snap-card is-expanded' : 'jb-prompt-snap-card';
                  return (
                    <div key={snapKey} className={cardCls} data-expanded={expanded}>
                      <div role="button" tabIndex={0} className="jb-prompt-snap-card__head" aria-expanded={expanded}
                        onClick={() => setExpandedMap((prev) => toggleKeyFlag(prev, snapKey))}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter' || ev.key === ' ') {
                            ev.preventDefault();
                            setExpandedMap((prev) => toggleKeyFlag(prev, snapKey));
                          }
                        }}>
                        <span className="jb-prompt-snap-card__caret" aria-hidden="true">
                          {expanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}
                        </span>
                        <span className="jb-prompt-snap-card__step">第 {String(snap.step)} 步</span>
                        <span className="jb-prompt-snap-card__path" title={snap.relPath}>{snap.relPath}</span>
                        <span className="jb-prompt-snap-card__chars">{snap.charCount.toLocaleString()} 字符</span>
                        <antd.Tooltip title="在应用内大窗查看本步系统提示词正文">
                          <antd.Button size="small" type="text" className="jb-prompt-snap-card__copy"
                            icon={<antdIcons.ExpandOutlined />} disabled={!hasContent}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              inAppModal.useInAppModalStore.getState().openMarkdown({
                                title: `第 ${String(snap.step)} 步系统提示词 · ${snap.relPath}`, content: snap.content,
                              });
                            }}>弹窗查看</antd.Button>
                        </antd.Tooltip>
                        <antd.Tooltip title="复制本步完整系统提示词">
                          <antd.Button size="small" type="text" className="jb-prompt-snap-card__copy"
                            icon={<antdIcons.CopyOutlined />} disabled={!hasContent}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              copyWithToast(snap.content, `已复制第 ${String(snap.step)} 步系统提示词`);
                            }}>复制</antd.Button>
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
            {markdownText.trim() && (
              <markdownBody.MarkdownBody markdownText={markdownText} sessionId={props.sessionId} />
            )}
            {!markdownText.trim() && <div className="jb-empty-hint">当前会话尚未生成可读审计 Markdown 正文。</div>}
          </section>
        </>
      )}
    </div>
  );
}


// ======================================= 工作区右侧执行轨迹主分栏面板（SessionLogDrawer） =======================================

/** 渲染工作区右侧单会话 20 位 ID 无遮罩按需执行轨迹分栏面板。 */
export function SessionLogDrawer(): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();
  const [branchExpandedIds, setBranchExpandedIds] = react.useState<Record<string, true>>({});
  const [detailExpandedIds, setDetailExpandedIds] = react.useState<Record<string, true>>({});
  const [readableRefreshTick, setReadableRefreshTick] = react.useState(0);
  const [cachedReadableMd, setCachedReadableMd] = react.useState({ sessionId: '', markdown: '' });
  const initBranchSidRef = react.useRef('');
  const payloadReqSeqRef = react.useRef(0);
  const drawerCtxRef = react.useRef({ open: false, sessionId: '' });
  const [payloadModal, setPayloadModal] = react.useState<
    { readonly title: string; readonly text: string } | undefined
  >(undefined);

  const logStore = sessionLogStoreMod.useSessionLogStore();
  const sourceAvailable = botStoreMod.useBotStore((state) => state.health?.sourceAvailable === true);
  const {
    open, targetSessionId: sessionId, sessionModel, targetRunning: isTargetRunning, viewMode,
    lines: logLines, treeSteps, loading: loadingLog, error: logError, expanded: isExpandedWide,
    setViewMode, toggleExpanded, setExpanded, refreshSessionLog, closeSessionLog,
  } = logStore;
  drawerCtxRef.current = { open, sessionId };

  const traceResize = paneResize.usePaneResize({
    storageKey: viewMode === 'matrix' ? TRACE_MATRIX_WIDTH_KEY : TRACE_TIMELINE_WIDTH_KEY,
    defaultWidth: viewMode === 'matrix' ? DEFAULT_MATRIX_PANE_WIDTH : DEFAULT_TRACE_PANE_WIDTH,
    minWidth: MIN_TRACE_PANE_WIDTH,
    getMaxWidth: () => Math.max(MIN_TRACE_PANE_WIDTH, Math.floor(window.innerWidth * MAX_TRACE_VIEWPORT_RATIO)),
    edge: 'left', disabled: !open, expanded: isExpandedWide,
    expandedViewportRatio: EXPANDED_VIEWPORT_RATIO, onExitExpanded: () => setExpanded({ expanded: false }),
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
  react.useEffect(() => { payloadReqSeqRef.current += 1; setPayloadModal(undefined); }, [sessionId, open]);
  react.useEffect(() => {
    if (!sessionId || traceRoots.length === 0 || initBranchSidRef.current === sessionId) return;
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

  const toggleBranch = react.useCallback((id: string) => setBranchExpandedIds((p) => toggleKeyFlag(p, id)), []);
  const toggleDetail = react.useCallback((id: string) => setDetailExpandedIds((p) => toggleKeyFlag(p, id)), []);
  const expandAllBranches = react.useCallback(() => {
    const allMap: Record<string, true> = {};
    for (const branchId of treeStats.branchIds) allMap[branchId] = true;
    setBranchExpandedIds(allMap);
  }, [treeStats.branchIds]);
  const expandMainlineBranches = react.useCallback(
    () => setBranchExpandedIds(traceTreeBuilder.collectDefaultExpandedBranchIds({ roots: traceRoots })), [traceRoots],
  );
  const collapseAllBranches = react.useCallback(() => setBranchExpandedIds({}), []);

  const inspectPayload = react.useCallback((ref: types.TracePayloadRef) => {
    const reqSeq = ++payloadReqSeqRef.current;
    const reqSid = drawerCtxRef.current.sessionId;
    void apiClient.fetchLogPayload({ date: ref.date, file: ref.file }).then((data) => {
      const ctx = drawerCtxRef.current;
      if (reqSeq !== payloadReqSeqRef.current || !ctx.open || ctx.sessionId !== reqSid) return;
      const rawFormatted: unknown = JSON.stringify(data, null, 2);
      const fullText = typeof rawFormatted === 'string' ? rawFormatted : '';
      let shownText = fullText;
      if (fullText.length > MAX_PAYLOAD_PREVIEW_CHARS) {
        shownText = `${fullText.slice(0, MAX_PAYLOAD_PREVIEW_CHARS)}\n…（已截断，共 ${String(fullText.length)} 字符）`;
      }
      setPayloadModal({ title: ref.file, text: shownText });
    }, () => { if (reqSeq === payloadReqSeqRef.current) void antdMsg.error('读取载荷 JSON 快照失败'); });
  }, [antdMsg]);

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
  if (traceResize.isResizing) { paneClass += ' is-resizing'; resizerClass += ' is-active'; }
  let bodyClass = 'jb-trace-pane__body';
  let sessionLogClass = 'jb-session-log';
  if (viewMode === 'matrix') {
    bodyClass += ' jb-trace-pane__body--matrix';
    sessionLogClass += ' jb-session-log--matrix';
  }
  let expandBtnTip = '展开至大屏宽度（85% 视口），方便浏览宽链路矩阵表格';
  let expandBtnIcon = <antdIcons.FullscreenOutlined />;
  if (isExpandedWide) { expandBtnTip = '还原为上次轨迹分栏宽度'; expandBtnIcon = <antdIcons.FullscreenExitOutlined />; }
  const hasTraceData = traceRoots.length > 0 || logLines.length > 0;

  let copyText = logLines.join('\n') || (treeSteps.length > 0 ? JSON.stringify(treeSteps, null, 2) : '');
  let copyBtnTip = '复制完整会话轨迹日志';
  let copySuccessTip = '已复制完整会话轨迹日志';
  if (viewMode === 'readable') {
    copyBtnTip = '复制当前会话可读详情 (.md)';
    copySuccessTip = '已复制可读详情 Markdown';
    copyText = cachedReadableMd.sessionId === sessionId ? cachedReadableMd.markdown : '';
  }

  return (
    <aside className={paneClass} style={{ width: traceResize.width }} aria-label="工作区会话右侧执行轨迹分栏面板">
      <div className={resizerClass} role="separator" aria-orientation="vertical"
        aria-label="拖动调整执行轨迹分栏宽度（双击恢复默认）" title="拖动调整宽度，双击恢复默认宽度"
        onPointerDown={traceResize.handlePointerDown} onDoubleClick={traceResize.handleResetWidth} />
      <div className="jb-trace-pane__inner">
        <header className="jb-trace-pane__header">
          <div className="jb-session-log__title">
            <antdIcons.BranchesOutlined className="jb-icon-cyan" /><span>执行轨迹</span>
            {isTargetRunning && <antd.Tag color="processing">实时追踪</antd.Tag>}
          </div>
          <div className="jb-trace-pane__controls">
            <antd.Segmented size="small" value={viewMode}
              options={[
                { label: '树形轨迹', value: 'timeline' }, { label: '链路矩阵', value: 'matrix' },
                { label: '可读详情 (.md)', value: 'readable' }, { label: '原始日志', value: 'raw' },
              ]}
              onChange={(val) => {
                if (val === 'timeline' || val === 'matrix' || val === 'readable' || val === 'raw') {
                  setViewMode({ viewMode: val });
                }
              }} />
            <antd.Tooltip title={expandBtnTip}>
              <antd.Button size="small" aria-label={expandBtnTip} onClick={toggleExpanded} icon={expandBtnIcon}>
                {isExpandedWide ? '还原' : '放大'}
              </antd.Button>
            </antd.Tooltip>
            <antd.Tooltip title={copyBtnTip}>
              <antd.Button size="small" icon={<antdIcons.CopyOutlined />} disabled={!copyText}
                onClick={() => {
                  void commonUtils.copyTextSafe({ text: copyText }).then((copied) => {
                    if (copied) void antdMsg.success(copySuccessTip);
                    else void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
                  });
                }}>复制</antd.Button>
            </antd.Tooltip>
            <antd.Tooltip title="刷新执行轨迹">
              <antd.Button size="small" icon={<antdIcons.ReloadOutlined />} loading={loadingLog} aria-label="刷新执行轨迹"
                onClick={() => {
                  if (viewMode === 'readable') {
                    setReadableRefreshTick((prev) => prev + 1);
                    void refreshSessionLog({ silent: true });
                    return;
                  }
                  void refreshSessionLog({ silent: false });
                }} />
            </antd.Tooltip>
            <antd.Tooltip title="收起执行轨迹分栏">
              <antd.Button size="small" type="text" icon={<antdIcons.CloseOutlined />}
                aria-label="关闭执行轨迹面板" onClick={closeSessionLog} />
            </antd.Tooltip>
          </div>
        </header>

        <div className={bodyClass}>
          <div className={sessionLogClass}>
            <div className="jb-session-log__meta">
              <span className="jb-mono-chip">会话：{sessionId}</span>
              {sessionModel && <span className="jb-mono-chip">模型：{sessionModel}</span>}
              <span className="jb-mono-chip">
                节点：{String(treeStats.totalCount)} · {String(treeStats.maxDepth + 1)} 层
              </span>
            </div>
            {viewMode !== 'readable' && logError && (
              <antd.Alert type="error" showIcon message="加载轨迹失败" description={logError} />
            )}
            {viewMode !== 'readable' && loadingLog && !hasTraceData && (
              <div className="jb-pending-card"><antd.Spin size="small" /><span>正在读取执行轨迹…</span></div>
            )}
            {viewMode !== 'readable' && !loadingLog && !hasTraceData && !logError && (
              <div className="jb-empty-hint">当前会话尚未产生执行轨迹记录。</div>
            )}
            {viewMode === 'readable' && (
              <SessionReadableMdPane sessionId={sessionId} isTargetRunning={isTargetRunning}
                externalRefreshTick={readableRefreshTick} onMarkdownLoaded={setCachedReadableMd} />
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
                <stepCards.TraceTreeView roots={traceRoots} branchExpandedIds={branchExpandedIds}
                  detailExpandedIds={detailExpandedIds} onToggleBranch={toggleBranch} onToggleDetail={toggleDetail}
                  onInspectPayload={inspectPayload} onOpenLocation={handleOpenLocation}
                  sourceAvailable={sourceAvailable} />
              </div>
            )}
            {hasTraceData && viewMode === 'matrix' && (
              <stepCards.TraceMatrixView nodes={matrixNodes} onInspectPayload={inspectPayload}
                onOpenLocation={handleOpenLocation} />
            )}
            {hasTraceData && viewMode === 'raw' && (
              <div className="jb-session-log__lines" role="log" aria-label="单会话原始轨迹日志">
                {logLines.length === 0 && <div className="jb-empty-hint">当前仅有结构化 JSON 轨迹，尚无纯文本切片行。</div>}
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

      <antd.Modal title={payloadModal ? `载荷快照：${payloadModal.title}` : '载荷快照'}
        open={payloadModal !== undefined} onCancel={() => setPayloadModal(undefined)} footer={null} width={680}>
        <pre className="jb-trace-json-pre">{payloadModal?.text ?? ''}</pre>
      </antd.Modal>
    </aside>
  );
}
