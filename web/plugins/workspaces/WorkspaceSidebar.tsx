/**
 * 积木 AI 左侧工作区列表与全局跨工作区树形会话目录组件（WorkspaceSidebar）：
 * 1. 顶栏提供「工作区 (N)」标题 + 新建工作区与全量刷新图标按钮；
 * 2. 全局统一搜索框与「显示已删除 (总计 N)」复选框，支持同时展开多个工作区及搜索/归档自动展开；
 * 3. 内嵌紧凑树形会话目录（WorkspaceSessionTree），支持层级引导线、悬停重命名/分叉/归档恢复；
 * 4. 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 */
import {
  ApiOutlined, DeleteOutlined, DownOutlined, EditOutlined, FolderOpenOutlined, FolderOutlined, ForkOutlined,
  PlusOutlined, ReloadOutlined, RightOutlined, RollbackOutlined, SearchOutlined,
} from '@ant-design/icons';
import { Alert, App, Button, Checkbox, Input, Modal, Spin, Tooltip } from 'antd';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import type {
  SessionMapEdge, SessionMapNode, WorkspaceSessionMapSnapshot,
} from '../../types/DomainTypes.ts';
import {
  copyTextSafe, extractErrorMessage, formatClockTime, formatRelativeTimeLabel,
  formatSessionTimeTooltip, getSessionDisplayTitle,
} from '../../utils/CommonUtils.ts';
import {
  formatThinkingEffortLabel, formatThinkingEffortTreeLabel, normalizeThinkingEffort,
} from '../../utils/DomainUtils.ts';
import { buildSessionTreeRows, buildWorkspaceAgentApiUrl, isNodeArchived } from './WorkspaceTreeHelper.ts';

//==========================================================
// 1. 常量、属性契约与辅助纯函数
//==========================================================

/** 工作区 ID 安全校验正则（1~48 位字母、数字、下划线或短横线）。 */
const SAFE_WS_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;
/** Windows 系统保留设备名拦截正则（避免在宿主机建目录失败）。 */
const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;
/** 树形会话列表最大可视化缩进层级。 */
const MAX_VISUAL_INDENT_DEPTH = 4;

/** 左侧工作区栏组件属性契约。 */
export interface WorkspaceSidebarProps {
  readonly onForkNode: (input: { readonly sessionId: string }) => void;    /** 点击树行分叉回调 */
  readonly onAfterSelect?: () => void;                                     /** 选中或新建后可选回调（收起移动抽屉） */
}

/** 为树形会话行生成精简活跃时间戳（当日显示 HH:mm，跨日显示相对时间）。 */
function formatTreeRowTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const target = new Date(ts);
  const now = new Date();
  const sameDay = target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  if (sameDay) {
    const clock = formatClockTime({ timestampMs: ts });
    if (clock.length >= 5) return clock.slice(0, 5);
  }
  return formatRelativeTimeLabel({ timestamp: ts });
}

/** 解析指定工作区在缓存映射中的最新会话快照（优先读 mapsByWorkspaceId，回退当前 mapSnapshot）。 */
function resolveSnap(
  wsId: string, maps: Readonly<Record<string, WorkspaceSessionMapSnapshot>>,
  selId: string, snap: WorkspaceSessionMapSnapshot | undefined,
): WorkspaceSessionMapSnapshot | undefined {
  if (maps[wsId] !== undefined) return maps[wsId];
  return wsId === selId && snap?.workspaceId === wsId ? snap : undefined;
}

//==========================================================
// 2. 内嵌紧凑树形会话目录子组件
//==========================================================

/** 渲染工作区左侧紧凑树形会话列表（支持层级引导线、悬停重命名/分叉/归档恢复）。 */
function WorkspaceSessionTree(props: {
  readonly nodes: readonly SessionMapNode[]; readonly edges: readonly SessionMapEdge[];
  readonly selectedNodeId: string; readonly searchKeyword: string; readonly includeArchived: boolean;
  readonly loadingMap: boolean; readonly mapError: string;
  readonly onSelectNode: (input: { readonly sessionId: string }) => void;
  readonly onForkNode: (input: { readonly sessionId: string }) => void;
  readonly onRenameSession: (input: { readonly sessionId: string; readonly title: string }) => Promise<void>;
  readonly onArchiveSession: (input: { readonly sessionId: string; readonly archived: boolean }) => Promise<void>;
}): JSX.Element {
  // 1. 维护行内重命名草稿、加锁状态与扁平树形渲染行
  const [editingId, setEditingId] = useState('');
  const [editDraft, setEditDraft] = useState('');
  const [busyId, setBusyId] = useState('');
  const renameLockRef = useRef(false);
  const editInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editingId.length > 0 && editInputRef.current !== null) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const treeRows = useMemo(() => buildSessionTreeRows({
    nodes: props.nodes, edges: props.edges, searchKeyword: props.searchKeyword, includeArchived: props.includeArchived,
  }), [props.nodes, props.edges, props.searchKeyword, props.includeArchived]);


  // 2. 行内重命名提交与归档/恢复切换处理器
  const startRename = (node: SessionMapNode): void => {
    setEditingId(node.id);
    setEditDraft(getSessionDisplayTitle({ title: node.title, promptPreview: node.promptPreview, fallback: '' }));
  };

  const commitRename = async (node: SessionMapNode): Promise<void> => {
    if (renameLockRef.current || editingId !== node.id) return;
    const cleanNext = editDraft.trim();
    const prevTitle = getSessionDisplayTitle({ title: node.title, promptPreview: node.promptPreview, fallback: '' });
    if (cleanNext.length === 0 || cleanNext === prevTitle) { setEditingId(''); return; }
    renameLockRef.current = true; setBusyId(node.id);
    try { await props.onRenameSession({ sessionId: node.id, title: cleanNext }); }
    finally { renameLockRef.current = false; setBusyId(''); setEditingId(''); }
  };

  const toggleArchive = async (sessionId: string, archived: boolean): Promise<void> => {
    if (busyId.length > 0) return;
    setBusyId(sessionId);
    try { await props.onArchiveSession({ sessionId, archived }); }
    finally { setBusyId(''); }
  };


  // 3. 渲染树形连接线、状态圆点、徽标与悬停快捷操作栏
  return (
    <div className="jb-ws-tree" role="tree" aria-label="工作区树形会话目录">
      {props.mapError.length > 0 && <div className="jb-ws-tree__err" role="alert">{props.mapError}</div>}
      {props.loadingMap && treeRows.length === 0 && (
        <div className="jb-ws-tree__empty"><Spin size="small" /><span>加载会话目录…</span></div>
      )}
      {!props.loadingMap && props.mapError.length === 0 && treeRows.length === 0 && (
        <div className="jb-ws-tree__empty">
          {props.searchKeyword.trim().length > 0 ? '未找到匹配会话，可清空筛选词' : '暂无历史对话，可在右侧直接提问'}
        </div>
      )}
      {treeRows.length > 0 && (
        <div className="jb-ws-tree__rows">
          {treeRows.map((row) => {
            const { node } = row;
            const archived = isNodeArchived(node);
            const selected = props.selectedNodeId === node.id;
            const isEd = editingId === node.id;
            const isBusy = busyId === node.id;
            const vDepth = Math.min(row.depth, MAX_VISUAL_INDENT_DEPTH);

            let dotVariant = 'done';
            if (archived) dotVariant = 'archived';
            else if (node.state === 'running' || node.state === 'failed' || node.state === 'stopped') {
              dotVariant = node.state;
            }
            const dotClass = `jb-ws-tree-row__dot jb-ws-tree-row__dot--${dotVariant}`;
            const titleText = getSessionDisplayTitle({
              title: node.title, promptPreview: node.promptPreview, fallback: `会话 #${node.id.slice(-4)}`,
            });
            let activeTs = node.createdAt;
            if (Number.isFinite(node.updatedAt) && node.updatedAt > 0) activeTs = node.updatedAt;
            const compactTime = formatTreeRowTime(activeTs);
            const fullTime = formatSessionTimeTooltip({ updatedAt: node.updatedAt, createdAt: node.createdAt });
            let rowTip = `${titleText}\nID: ${node.id}`;
            if (fullTime.length > 0) rowTip = `${titleText}\n${fullTime} · ${node.id}`;

            let effNorm = undefined;
            if (node.thinkingEffort !== undefined) effNorm = normalizeThinkingEffort({ value: node.thinkingEffort });
            const effFull = effNorm !== undefined ? formatThinkingEffortLabel({ effort: effNorm }) : '';
            let effTag = '';
            if (effNorm !== undefined) effTag = formatThinkingEffortTreeLabel({ effort: effNorm });
            if (effTag.length > 0) rowTip = `${rowTip}\n思考强度：${effFull}`;

            const isWork = node.kind === 'work';
            const showForkTag = !isWork && (row.hasParent || node.forkFromSessionId !== null);
            const guides = row.guideContinues.slice(0, Math.max(0, vDepth - 1));
            let rowClass = 'jb-ws-tree-row';
            if (archived) rowClass += ' is-archived';
            if (isEd) rowClass += ' is-editing';

            return (
              <div key={node.id} role="treeitem" aria-selected={selected} aria-level={row.depth + 1}
                className={rowClass} data-active={selected}>
                {vDepth > 0 && (
                  <span className="jb-ws-tree-row__guides" aria-hidden="true">
                    {guides.map((c, idx) => {
                      let cls = 'jb-ws-tree-row__guide-col';
                      if (c) cls += ' has-line';
                      return <span key={String(idx)} className={cls} />;
                    })}
                    <span className="jb-ws-tree-row__elbow" data-last={row.isLastChild} />
                  </span>
                )}

                {!isEd && (
                  <button type="button" className="jb-ws-tree-row__main" title={rowTip}
                    onClick={() => props.onSelectNode({ sessionId: node.id })}>
                    <span className={dotClass} aria-hidden="true" />
                    <span className="jb-ws-tree-row__title">{titleText}</span>
                    <span className="jb-ws-tree-row__tags">
                      {isWork && <span className="jb-ws-tree-tag jb-ws-tree-tag--work">后台</span>}
                      {effNorm !== undefined && effTag.length > 0 && (
                        <Tooltip title={`思考强度：${effFull}`}>
                          <span className={`jb-ws-tree-tag jb-ws-tree-tag--effort-${effNorm}`}>{effTag}</span>
                        </Tooltip>
                      )}
                      {showForkTag && <span className="jb-ws-tree-tag jb-ws-tree-tag--fork">分叉</span>}
                      {node.state === 'running' && <span className="jb-ws-tree-tag jb-ws-tree-tag--run">运行中</span>}
                      {node.state === 'failed' && <span className="jb-ws-tree-tag jb-ws-tree-tag--fail">失败</span>}
                      {archived && <span className="jb-ws-tree-tag jb-ws-tree-tag--arch">已归档</span>}
                    </span>
                    {compactTime.length > 0 && <span className="jb-ws-tree-row__time">{compactTime}</span>}
                  </button>
                )}

                {isEd && (
                  <div className="jb-ws-tree-row__edit-wrap" onClick={(ev) => ev.stopPropagation()}>
                    <input ref={editInputRef} type="text" className="jb-ws-tree-row__rename-input" value={editDraft}
                      disabled={isBusy} maxLength={120} aria-label="重命名会话标题"
                      onChange={(ev) => setEditDraft(ev.target.value)} onBlur={() => void commitRename(node)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter') { ev.preventDefault(); void commitRename(node); }
                        else if (ev.key === 'Escape') { ev.preventDefault(); setEditingId(''); }
                      }} />
                  </div>
                )}

                {!isEd && (
                  <span className="jb-ws-tree-row__actions" onClick={(ev) => ev.stopPropagation()}>
                    <Tooltip title="重命名">
                      <button type="button" className="jb-ws-tree-act" aria-label="重命名会话" disabled={isBusy}
                        onClick={() => startRename(node)}><EditOutlined /></button>
                    </Tooltip>
                    {!archived && (
                      <>
                        <Tooltip title="从此节点分叉">
                          <button type="button" className="jb-ws-tree-act jb-ws-tree-act--fork"
                            aria-label="从此节点分叉" disabled={isBusy}
                            onClick={() => props.onForkNode({ sessionId: node.id })}><ForkOutlined /></button>
                        </Tooltip>
                        <Tooltip title="删除（归档隐藏）">
                          <button type="button" className="jb-ws-tree-act jb-ws-tree-act--del"
                            aria-label="删除并归档会话" disabled={isBusy}
                            onClick={() => void toggleArchive(node.id, true)}><DeleteOutlined /></button>
                        </Tooltip>
                      </>
                    )}
                    {archived && (
                      <Tooltip title="恢复会话">
                        <button type="button" className="jb-ws-tree-act jb-ws-tree-act--restore"
                          aria-label="恢复已归档会话" disabled={isBusy}
                          onClick={() => void toggleArchive(node.id, false)}><RollbackOutlined /></button>
                      </Tooltip>
                    )}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

//==========================================================
// 3. 左侧工作区目录与新建弹窗主组件
//==========================================================

/** 渲染左侧支持全局跨区批量检索、多工作区同时展开与行级操作的侧边栏及新建工作区弹窗。 */
export function WorkspaceSidebar(props: WorkspaceSidebarProps): JSX.Element {
  // 1. 订阅工作区 Store，维护多区展开映射与新建弹窗状态
  const { message: antdMsg } = App.useApp();
  const st = useWorkspaceStore();

  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>(() => {
    if (st.selectedWorkspaceId.length > 0) return { [st.selectedWorkspaceId]: true };
    return {};
  });
  const [modal, setModal] = useState({ open: false, id: '', name: '', desc: '', busy: false, err: '' });
  const createLockRef = useRef(false);
  const autoRef = useRef({ kw: '', kwSet: new Set<string>(), archPrev: false, archSet: new Set<string>() });


  // 2. 自动展开选中工作区以及命中关键词/归档筛选的工作区（保留用户手动折叠权）
  useEffect(() => {
    if (st.selectedWorkspaceId.length === 0) return;
    setExpandedIds((p) => {
      if (p[st.selectedWorkspaceId] === true) return p;
      return { ...p, [st.selectedWorkspaceId]: true };
    });
  }, [st.selectedWorkspaceId]);

  useEffect(() => {
    const a = autoRef.current;
    const cleanKw = st.searchKeyword.trim();
    if (a.kw !== cleanKw) { a.kw = cleanKw; a.kwSet.clear(); }
    if (a.archPrev !== st.includeArchived) { a.archPrev = st.includeArchived; a.archSet.clear(); }
    if (cleanKw.length === 0 && !st.includeArchived) return;

    const toExpand: string[] = [];
    st.workspaces.forEach((ws) => {
      const snap = resolveSnap(ws.id, st.mapsByWorkspaceId, st.selectedWorkspaceId, st.mapSnapshot);
      if (snap === undefined) return;
      if (cleanKw.length > 0 && !a.kwSet.has(ws.id)) {
        const hits = buildSessionTreeRows({
          nodes: snap.nodes, edges: snap.edges, searchKeyword: cleanKw, includeArchived: st.includeArchived,
        });
        if (hits.length > 0) { a.kwSet.add(ws.id); toExpand.push(ws.id); }
      }
      if (st.includeArchived && !a.archSet.has(ws.id)) {
        const hasArch = (typeof snap.archivedCount === 'number' && snap.archivedCount > 0)
          || snap.nodes.some((n) => isNodeArchived(n));
        if (hasArch) { a.archSet.add(ws.id); toExpand.push(ws.id); }
      }
    });
    if (toExpand.length === 0) return;
    setExpandedIds((prev) => {
      let changed = false;
      const next: Record<string, boolean> = { ...prev };
      for (const id of toExpand) { if (next[id] !== true) { next[id] = true; changed = true; } }
      return changed ? next : prev;
    });
  }, [
    st.searchKeyword, st.includeArchived, st.workspaces, st.mapsByWorkspaceId, st.selectedWorkspaceId, st.mapSnapshot,
  ]);


  // 3. 汇总归档计数并定义工作区切换、复制会话 API、新建对话、文件浏览及创建工作区提交处理器

  let totalArchived = 0; let hasArchStats = false;
  for (const ws of st.workspaces) {
    const snap = resolveSnap(ws.id, st.mapsByWorkspaceId, st.selectedWorkspaceId, st.mapSnapshot);
    if (snap !== undefined && typeof snap.archivedCount === 'number' && snap.archivedCount >= 0) {
      totalArchived += snap.archivedCount; hasArchStats = true;
    }
  }
  const archLabel = hasArchStats ? ` (总计 ${String(totalArchived)})` : '';

  const handleRefreshAll = (): void => {
    void st.loadWorkspaces({ silent: false }).then(() => { void st.loadAllWorkspaceMaps({ silent: false }); });
  };
  const toggleExpandOnly = (wsId: string): void => setExpandedIds((p) => ({ ...p, [wsId]: p[wsId] !== true }));
  const toggleWorkspaceRow = (wsId: string): void => {
    if (wsId === st.selectedWorkspaceId) { toggleExpandOnly(wsId); return; }
    setExpandedIds((p) => ({ ...p, [wsId]: true })); st.selectWorkspace({ workspaceId: wsId });
  };
  const handleQuickNewChat = (wsId: string): void => {
    setExpandedIds((p) => ({ ...p, [wsId]: true }));
    if (wsId !== st.selectedWorkspaceId) st.selectWorkspace({ workspaceId: wsId });
    else st.selectNode({ sessionId: '' });
    props.onAfterSelect?.();
  };
  const handleQuickFiles = (wsId: string): void => {
    if (wsId !== st.selectedWorkspaceId) st.selectWorkspace({ workspaceId: wsId });
    st.openFilesDrawer(); props.onAfterSelect?.();
  };
  const handleCopyApiUrl = (wsId: string, wsName: string): void => {
    const apiUrl = buildWorkspaceAgentApiUrl(wsId);
    void copyTextSafe({ text: apiUrl }).then((copied) => {
      if (copied) void antdMsg.success(`已复制「${wsName}」会话 API：${apiUrl}`);
      else void antdMsg.warning(`复制失败，请手动复制：${apiUrl}`);
    });
  };

  const handleRenameSession = async (args: { readonly sessionId: string; readonly title: string }): Promise<void> => {
    try { await st.patchSession({ sessionId: args.sessionId, title: args.title }); void antdMsg.success('已更新会话标题'); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err, fallback: '重命名失败' })); }
  };
  const handleArchiveSession = async (
    input: { readonly sessionId: string; readonly archived: boolean },
  ): Promise<void> => {
    try {
      await st.patchSession({ sessionId: input.sessionId, archived: input.archived });
      void antdMsg.success(input.archived ? '已归档隐藏，可在「显示已删除」中恢复' : '已恢复会话');
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err, fallback: '更新会话状态失败' })); }
  };

  const handleCreateSubmit = async (): Promise<void> => {
    const cleanId = modal.id.trim();
    if (!SAFE_WS_ID_RE.test(cleanId) || RESERVED_DEVICE_RE.test(cleanId)) {
      setModal((m) => ({ ...m, err: '工作区 ID 仅允许 1~48 位字母、数字、下划线或短横线，且禁止系统保留设备名' }));
      return;
    }
    if (createLockRef.current || modal.busy) return;
    createLockRef.current = true; setModal((m) => ({ ...m, busy: true, err: '' }));
    try {
      const created = await st.createWorkspace({
        id: cleanId, name: modal.name.trim(), description: modal.desc.trim(),
      });
      setModal((m) => ({ ...m, open: false }));
      void antdMsg.success(`已创建工作区「${created.name}」`);
      props.onAfterSelect?.();
    } catch (err: unknown) {
      setModal((m) => ({ ...m, err: extractErrorMessage({ err, fallback: '创建工作区失败' }) }));
    } finally { createLockRef.current = false; setModal((m) => ({ ...m, busy: false })); }
  };


  // 4. 渲染侧栏顶栏、全局筛选条、可折叠工作区树列表及新建工作区弹窗
  return (
    <section className="jb-sidebar__bots jb-ws-sidebar" aria-label="工作区与树形会话目录">
      <div className="jb-section-head">
        <span className="jb-section-head__title">
          <FolderOpenOutlined /><span>工作区 ({String(st.workspaces.length)})</span>
        </span>
        <span className="jb-section-head__actions">
          <Tooltip title="新建工作区">
            <Button type="text" size="small" icon={<PlusOutlined />} aria-label="新建工作区"
              onClick={() => setModal({ open: true, id: '', name: '', desc: '', busy: false, err: '' })} />
          </Tooltip>
          <Tooltip title="刷新工作区与会话目录">
            <Button type="text" size="small" loading={st.loadingWorkspaces || st.loadingMap} icon={<ReloadOutlined />}
              aria-label="刷新工作区与会话目录" onClick={handleRefreshAll} />
          </Tooltip>
        </span>
      </div>

      <div className="jb-ws-sidebar__filter">
        <Input size="small" allowClear className="jb-ws-sidebar__search" prefix={<SearchOutlined />}
          placeholder="搜索全部工作区对话标题或编号…" value={st.searchKeyword}
          onChange={(ev) => st.setSearchKeyword({ keyword: ev.target.value })} />
        <label className="jb-ws-sidebar__arch-toggle">
          <Checkbox checked={st.includeArchived}
            onChange={(ev) => st.setIncludeArchived({ includeArchived: ev.target.checked })}>
            <span>显示已删除{archLabel}</span>
          </Checkbox>
        </label>
      </div>

      <div className="jb-scroll-list jb-ws-groups" role="list" aria-label="工作区目录列表">
        {st.workspaces.length === 0 && (
          <div className="jb-empty-hint">
            {st.loadingWorkspaces ? '正在加载工作区列表…' : '暂无工作区，点击右上角 + 创建'}
          </div>
        )}
        {st.workspaces.map((ws) => {
          const isSelected = ws.id === st.selectedWorkspaceId;
          const isExpanded = expandedIds[ws.id] === true;
          const wsSnap = resolveSnap(ws.id, st.mapsByWorkspaceId, st.selectedWorkspaceId, st.mapSnapshot);
          let activeRun = ws.runningCount;
          if (wsSnap !== undefined) activeRun = wsSnap.nodes.filter((n) => n.state === 'running').length;
          const avatarChar = ws.name.trim().slice(0, 1) || '工';
          let dirLabel = ws.id;
          if (ws.rootRelPath.trim().length > 0) dirLabel = `workspaces/${ws.rootRelPath.trim()}`;
          return (
            <div key={ws.id} role="listitem" className="jb-ws-group"
              data-active={isSelected} data-expanded={isExpanded}>
              <div className="jb-ws-group__head">
                <button type="button" className="jb-ws-group__chevron-btn" aria-expanded={isExpanded}
                  aria-label={`展开或收起 ${ws.name}`} onClick={() => toggleExpandOnly(ws.id)}>
                  {isExpanded ? <DownOutlined /> : <RightOutlined />}
                </button>
                <button type="button" className="jb-ws-group__trigger" title={`${ws.name} (${ws.id}) · ${dirLabel}`}
                  onClick={() => toggleWorkspaceRow(ws.id)}>
                  <span className="jb-ws-group__avatar" aria-hidden="true">{avatarChar}</span>
                  <span className="jb-ws-group__name">{ws.name}</span>
                </button>
                <span className="jb-ws-group__right">
                  {activeRun > 0 && (
                    <span className="jb-ws-badge jb-ws-badge--run" title={`运行中 ${String(activeRun)} 个会话`}>
                      <span className="jb-smap-badge__pulse" aria-hidden="true" /><span>{String(activeRun)}</span>
                    </span>
                  )}
                  <span className="jb-ws-group__count" title={`会话数：${String(ws.sessionCount)}`}>
                    {String(ws.sessionCount)}
                  </span>
                  <span className="jb-ws-group__quick">
                    <Tooltip title="复制该工作区会话 API 地址（粘贴到语舱 AI 等外部程序）">
                      <button type="button" className="jb-ws-group__icon-btn" aria-label={`复制 ${ws.name} 会话 API`}
                        onClick={(ev) => { ev.stopPropagation(); handleCopyApiUrl(ws.id, ws.name); }}>
                        <ApiOutlined />
                      </button>
                    </Tooltip>
                    <Tooltip title="新建对话">
                      <button type="button" className="jb-ws-group__icon-btn" aria-label={`在 ${ws.name} 发起新对话`}
                        onClick={(ev) => { ev.stopPropagation(); handleQuickNewChat(ws.id); }}><PlusOutlined /></button>
                    </Tooltip>
                    <Tooltip title="工作区文件">
                      <button type="button" className="jb-ws-group__icon-btn" aria-label={`浏览 ${ws.name} 工作区文件`}
                        onClick={(ev) => { ev.stopPropagation(); handleQuickFiles(ws.id); }}><FolderOutlined /></button>
                    </Tooltip>
                  </span>
                </span>
              </div>
              {isExpanded && (
                <div className="jb-ws-group__body">
                  <WorkspaceSessionTree
                    nodes={wsSnap?.nodes ?? []} edges={wsSnap?.edges ?? []}
                    selectedNodeId={isSelected ? st.selectedNodeId : ''} searchKeyword={st.searchKeyword}
                    includeArchived={st.includeArchived} loadingMap={st.loadingMap && wsSnap === undefined}
                    mapError={isSelected ? st.mapError : ''}
                    onSelectNode={(args) => {
                      if (ws.id !== st.selectedWorkspaceId) st.selectWorkspace({ workspaceId: ws.id });
                      st.selectNode(args); props.onAfterSelect?.();
                    }}
                    onForkNode={(args) => {
                      if (ws.id !== st.selectedWorkspaceId) st.selectWorkspace({ workspaceId: ws.id });
                      props.onForkNode(args); props.onAfterSelect?.();
                    }}
                    onRenameSession={handleRenameSession} onArchiveSession={handleArchiveSession}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <Modal title="新建工作区" open={modal.open} closable={!modal.busy} maskClosable={!modal.busy}
        cancelButtonProps={{ disabled: modal.busy }} confirmLoading={modal.busy} okText="创建工作区" cancelText="取消"
        onCancel={() => { if (!modal.busy) setModal((m) => ({ ...m, open: false })); }}
        onOk={() => void handleCreateSubmit()}>
        <div className="jb-modal-form">
          {modal.err.length > 0 && <Alert type="error" showIcon message={modal.err} />}
          {([
            ['工作区标识 ID（必填）', '例如 ins（仅字母、数字、_、-，将固化进会话 API 路径）', 'id'],
            ['显示名称', '例如：INS 入境游咨询（留空默认同 ID）', 'name'],
          ] as const).map(([label, ph, key]) => (
            <div key={key} className="jb-modal-field">
              <label className="jb-modal-label">{label}</label>
              <Input disabled={modal.busy} placeholder={ph} value={modal[key]}
                onChange={(ev) => setModal((m) => ({ ...m, [key]: ev.target.value }))} />
            </div>
          ))}
          <div className="jb-modal-field">
            <label className="jb-modal-label">说明描述（可选）</label>
            <Input.TextArea disabled={modal.busy} autoSize={{ minRows: 2, maxRows: 3 }} placeholder="简要说明该工作区用途…"
              value={modal.desc} onChange={(ev) => setModal((m) => ({ ...m, desc: ev.target.value }))} />
          </div>
        </div>
      </Modal>
    </section>
  );
}
