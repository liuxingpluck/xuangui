/**
 * 积木 AI 独立手机端全屏 5 层树形执行轨迹弹层组件（`MobileTraceOverlay`）。
 * 1. 全屏展示：通过 Portal 以 100vw × 100vh 弹层呈现指定 20 位会话的 N 层树形轨迹与原始日志。
 * 2. 交互与追帧：支持「关键主干 / 全部展开 / 全部折叠」、步骤 JSON 弹窗查看，运行中会话每 1.5 秒自动静默追帧。
 * 3. 挂载方：`web/mobile/App.tsx`（`React.lazy` 独立分包），协同 `SessionLogStore`、`TraceTreeBuilder`、`TraceStepCards`。
 */
import * as I from '@ant-design/icons';
import { Alert, App as AntdApp, Button, Modal, Segmented, Spin, Tag } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactPortal } from 'react';
import { createPortal } from 'react-dom';
import { fetchLogPayload } from '../../core/ApiClient.ts';
import { TraceTreeView } from '../../shared/TraceStepCards.tsx';
import {
  buildTraceTree, collectDefaultExpandedBranchIds, computeTreeStats, type TraceTreeNode,
} from '../../shared/TraceTreeBuilder.ts';
import { useSessionLogStore } from '../../stores/SessionLogStore.ts';
import type { TracePayloadRef } from '../../types/Types.ts';
import { copyWithToast, MobileIconBtn, useVisiblePoll } from './MobileSharedParts.tsx';

//==========================================================
// 常量定义与 JSON 格式化/展开集翻转辅助
//==========================================================

/** 轨迹弹层自动追帧周期（1.5 秒）与载荷 JSON 最大展示字符上限（64KB）。 */
const LIVE_LOG_POLL_MS = 1_500;
const MAX_PAYLOAD_CHARS = 65_536;

/** 安全序列化 JSON 并按需截断超大载荷（防手机浏览器卡顿）。 */
function formatPrettyJson(data: unknown, truncate = false): string {
  let full = '';
  try { const raw: unknown = JSON.stringify(data, null, 2); if (typeof raw === 'string') full = raw; }
  catch { full = String(data); }
  if (truncate && full.length > MAX_PAYLOAD_CHARS) {
    return `${full.slice(0, MAX_PAYLOAD_CHARS)}\n…（已截断，共 ${String(full.length)} 字符）`;
  }
  return full;
}

/** 翻转展开集合中的单个节点状态。 */
function flipKey(prev: Record<string, true>, id: string): Record<string, true> {
  const next: Record<string, true> = { ...prev };
  if (next[id] === true) delete next[id]; else next[id] = true;
  return next;
}

//==========================================================
// 手机端全屏树形执行轨迹弹层主组件
//==========================================================

/** 渲染手机端全屏 5 层线条树形执行轨迹弹层。 */
export function MobileTraceOverlay(): ReactPortal | null {
  // 1. 订阅轨迹 Store、派生 N 层调用树与统计，并在会话切换/运行态下自动初始化主干展开与 1.5s 追帧
  const { message: antdMsg } = AntdApp.useApp();
  const [branchIds, setBranchIds] = useState<Record<string, true>>({});
  const [detailIds, setDetailIds] = useState<Record<string, true>>({});
  const [jsonModal, setJsonModal] = useState<{ readonly title: string; readonly text: string } | undefined>();
  const initSidRef = useRef('');

  const {
    open, targetSessionId: sid, sessionModel, targetRunning: isRunning, viewMode,
    lines, treeSteps, loading, error, setViewMode, refreshSessionLog, closeSessionLog,
  } = useSessionLogStore();

  const roots = useMemo(() => buildTraceTree({ treeSteps, lines }), [treeSteps, lines]);
  const stats = useMemo(() => computeTreeStats({ roots }), [roots]);

  useEffect(() => { initSidRef.current = ''; setBranchIds({}); setDetailIds({}); }, [sid]);
  useEffect(() => {
    if (!sid || roots.length === 0 || initSidRef.current === sid) return;
    initSidRef.current = sid; setBranchIds(collectDefaultExpandedBranchIds({ roots }));
  }, [sid, roots]);
  useVisiblePoll(open && isRunning, LIVE_LOG_POLL_MS, () => void refreshSessionLog({ silent: true }));


  // 2. 定义分支/摘要切换及脱敏载荷与单步 JSON 查看弹窗回调
  const toggleBranch = useCallback((id: string) => setBranchIds((p) => flipKey(p, id)), []);
  const toggleDetail = useCallback((id: string) => setDetailIds((p) => flipKey(p, id)), []);
  const expandAll = useCallback(() => {
    const map: Record<string, true> = {}; for (const id of stats.branchIds) map[id] = true; setBranchIds(map);
  }, [stats.branchIds]);
  const inspectPayload = useCallback((ref: TracePayloadRef) => {
    void fetchLogPayload({ date: ref.date, file: ref.file }).then(
      (data) => setJsonModal({ title: `载荷快照：${ref.file}`, text: formatPrettyJson(data, true) }),
      () => { void antdMsg.error('读取载荷 JSON 快照失败'); },
    );
  }, [antdMsg]);
  const inspectStepJson = useCallback((n: TraceTreeNode) => {
    const payload: unknown = n.rawStep ?? {
      id: n.id, time: n.time, tag: n.tag, from: n.from, target: n.target, source: n.source,
      reason: n.reason, durationText: n.durationText, summary: n.summary, template: n.template,
    };
    setJsonModal({ title: `步骤 JSON · ${n.tag}`, text: formatPrettyJson(payload) });
  }, []);


  // 3. 通过 Portal 挂载全屏轨迹视图（头部工具栏、分段切换、树/原始日志区与 JSON 模态框）
  if (!open || typeof document === 'undefined') return null;
  const hasTrace = roots.length > 0 || lines.length > 0;
  let copyText = lines.join('\n');
  if (!copyText && treeSteps.length > 0) copyText = JSON.stringify(treeSteps, null, 2);
  const modalText = jsonModal?.text ?? '';
  const resetMain = (): void => setBranchIds(collectDefaultExpandedBranchIds({ roots }));

  return createPortal(
    <div className="jb-m-trace-overlay" role="dialog" aria-modal="true" aria-label="会话全屏执行轨迹">
      <header className="jb-m-trace-overlay__head">
        <MobileIconBtn label="关闭执行轨迹" onClick={closeSessionLog} icon={<I.LeftOutlined />} />
        <div className="jb-m-trace-overlay__title-wrap">
          <span className="jb-m-trace-overlay__title">
            <I.BranchesOutlined className="jb-icon-cyan" /><span>执行轨迹</span></span>
          {isRunning && <Tag color="processing">追踪中</Tag>}</div>
        <div className="jb-m-trace-overlay__actions">
          <Button size="small" icon={<I.CopyOutlined />} disabled={!copyText} aria-label="复制完整轨迹"
            onClick={() => copyWithToast(antdMsg, copyText, '已复制完整会话轨迹', '复制失败，请手动选中复制')}>复制</Button>
          <Button size="small" icon={<I.ReloadOutlined />} loading={loading} aria-label="刷新执行轨迹"
            onClick={() => void refreshSessionLog({ silent: false })} />
          <Button size="small" type="text" icon={<I.CloseOutlined />} aria-label="关闭轨迹弹层" onClick={closeSessionLog} />
        </div>
      </header>
      <div className="jb-m-trace-overlay__subbar">
        <Segmented size="small" block value={viewMode}
          options={[{ label: '树形轨迹', value: 'timeline' }, { label: '原始日志', value: 'raw' }]}
          onChange={(v) => { if (v === 'timeline' || v === 'raw') setViewMode({ viewMode: v }); }} />
        <div className="jb-m-trace-overlay__meta">
          <button type="button" className="jb-mono-chip jb-mono-chip--btn"
            onClick={() => copyWithToast(antdMsg, sid, '已复制会话 ID')}>会话：{sid.slice(0, 8)}…</button>
          {sessionModel && <span className="jb-mono-chip">{sessionModel}</span>}
          <span className="jb-mono-chip">{String(stats.totalCount)} 步 · {String(stats.maxDepth + 1)} 层</span>
        </div>
      </div>
      <div className="jb-m-trace-overlay__body">
        {error && <Alert type="error" showIcon message="加载轨迹失败" description={error} />}
        {loading && !hasTrace && <div className="jb-pending-card"><Spin size="small" /><span>正在读取执行轨迹…</span></div>}
        {!loading && !hasTrace && !error && <div className="jb-empty-hint">当前会话尚未产生执行轨迹记录。</div>}
        {hasTrace && viewMode === 'timeline' && (
          <div className="jb-trace-tree-wrap">
            {stats.branchIds.length > 0 && (
              <div className="jb-trace-tree__toolbar">
                <Button size="small" onClick={resetMain}>关键主干</Button>
                <Button size="small" onClick={expandAll}>全部展开</Button>
                <Button size="small" onClick={() => setBranchIds({})}>全部折叠</Button></div>
            )}
            <TraceTreeView roots={roots} branchExpandedIds={branchIds} detailExpandedIds={detailIds}
              onToggleBranch={toggleBranch} onToggleDetail={toggleDetail}
              onInspectPayload={inspectPayload} onInspectStepJson={inspectStepJson} /></div>
        )}
        {hasTrace && viewMode === 'raw' && (
          <div className="jb-session-log__lines" role="log" aria-label="单会话原始轨迹日志">
            {lines.length === 0 && <div className="jb-empty-hint">当前仅有结构化 JSON 轨迹，尚无纯文本切片行。</div>}
            {lines.map((lineText, idx) => (
              <div key={`${String(idx)}-${lineText.slice(0, 24)}`} className="jb-log-line">
                <span className="jb-log-line__no">{String(idx + 1).padStart(3, ' ')}</span>
                <span className="jb-log-line__text">{lineText}</span></div>
            ))}</div>
        )}
      </div>
      <Modal title={jsonModal?.title ?? '完整 JSON'} open={jsonModal !== undefined}
        onCancel={() => setJsonModal(undefined)} width="94vw" footer={<Button type="primary" icon={<I.CopyOutlined />}
          onClick={() => copyWithToast(antdMsg, modalText, 'JSON 内容已复制')}>复制 JSON</Button>}>
        <pre className="jb-trace-json-pre">{modalText}</pre></Modal>
    </div>, document.body,
  );
}
export default MobileTraceOverlay;
