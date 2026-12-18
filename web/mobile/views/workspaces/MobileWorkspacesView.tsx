/**
 * 积木 AI 独立手机端「工作区」两级钻取主视图与一级树形会话目录（`MobileWorkspacesView`）。
 * 1. 目录与轮询：自动加载选中工作区会话树并开启 4 秒可见态静默轮询，一体挂载文件抽屉与新建工作区弹窗。
 * 2. 树形钻取：提供顶部工作区胶囊切换、「新对话 / 文件」、关键词搜索、已删除开关与底部操作表（进入/轨迹/改名/分叉/归档）。
 * 3. 挂载方：`web/mobile/App.tsx`（`React.lazy` 独立分包），协同 `WorkspaceStore` 与 `MobileWorkspaceSessionView`。
 */
import * as I from '@ant-design/icons';
import { Alert, App as AntdApp, Button, Input, Tag } from 'antd';
import { useEffect, useMemo, useState, type JSX } from 'react';
import { useWorkspaceSender } from '../../../flow.ts';
import { WorkspaceFilesDrawer } from '../../../plugins/workspaces/WorkspaceFilesDrawer.tsx';
import {
  buildSessionTreeRows, buildWorkspaceAgentApiUrl, isNodeArchived,
} from '../../../plugins/workspaces/WorkspaceTreeHelper.ts';
import { useScopedDraft } from '../../../shared/ComposerDraft.ts';
import { useWorkspaceStore } from '../../../stores/WorkspaceStore.ts';
import type { SessionMapNode } from '../../../types/DomainTypes.ts';
import type { SessionState } from '../../../types/Types.ts';
import {
  copyTextSafe, formatCompactModelName, formatRelativeTimeLabel, getSessionDisplayTitle,
} from '../../../utils/CommonUtils.ts';
import {
  jumpToWorkspaceSessionTrace, mkAction, MobileActionSheet, MobileCenterSpin, MobileEmptyState, MobileField,
  MobileFormModal, MobileIconBtn, MobileRenameSessionModal, MobileTreeGuides, onEv, runWithToast,
  useComposerAttachments, useVisiblePoll, type MobileActionSheetItem,
} from '../../shared/MobileSharedParts.tsx';
import { MobileWorkspaceForkSheet, MobileWorkspaceSessionView } from './MobileWorkspaceSessionView.tsx';


// ======================================= 轮询与校验常量、状态圆点映射与新建工作区弹窗 =======================================

/** 工作区树静默轮询周期（4 秒）与安全短 ID 校验正则。 */
const WORKSPACE_POLL_MS = 4_000;
const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/u;

/** 会话运行状态到树行圆点修饰类名的查表。 */
const STATE_DOT_CLASS: Readonly<Record<SessionState, string>> = {
  running: 'is-running', done: 'is-done', stopped: 'is-stopped',
  failed: 'is-failed', idle: 'is-idle', archived: 'is-archived',
};

/** 格式化会话节点的展示短标题。 */
const getNodeTitle = (n: SessionMapNode): string => (
  getSessionDisplayTitle({ title: n.title, promptPreview: n.promptPreview, fallback: `会话 #${n.id.slice(-4)}` })
);

/** 渲染手机端「新建工作区」弹窗（工作区不绑默认 Bot，与桌面端一致）。 */
function MobileWorkspaceCreateModal(p: { readonly open: boolean; readonly onClose: () => void }): JSX.Element {
  const { message: antdMsg } = AntdApp.useApp();
  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const [form, setForm] = useState({ id: '', name: '', desc: '' });
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => { if (p.open) setForm({ id: '', name: '', desc: '' }); }, [p.open]);
  const patch = (next: Partial<typeof form>): void => setForm((prev) => ({ ...prev, ...next }));

  const handleSubmit = async (): Promise<void> => {
    const cleanId = form.id.trim();
    if (!WORKSPACE_ID_RE.test(cleanId)) {
      void antdMsg.warning('工作区 ID 仅支持 1~48 位字母、数字、下划线或短横线'); return;
    }
    const created = await runWithToast(antdMsg, () => createWorkspace({
      id: cleanId, name: form.name.trim(), description: form.desc.trim(),
    }), { ok: (w) => `已创建并切换至工作区「${w.name}」`, errPrefix: '创建失败：', setBusy: setSubmitting });
    if (created !== undefined) p.onClose();
  };

  return (
    <MobileFormModal title="新建工作区" open={p.open} loading={submitting} okText="创建并切换"
      onCancel={p.onClose} onOk={() => void handleSubmit()}>
      <MobileField label="工作区标识 ID（必填，字母/数字/-/_）"><Input placeholder="例如：ins" value={form.id}
        onChange={onEv((id) => patch({ id }))} /></MobileField>
      <MobileField label="显示名称（可选）"><Input placeholder="例如：INS 客户咨询工作区" value={form.name}
        onChange={onEv((name) => patch({ name }))} /></MobileField>
      <MobileField label="用途描述（可选）"><Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} value={form.desc}
        placeholder="简要说明该隔离工作区的业务范围…" onChange={onEv((desc) => patch({ desc }))} /></MobileField>
    </MobileFormModal>
  );
}


// ======================================= 手机端工作区两级钻取主视图（MobileWorkspacesView） =======================================

/** 渲染手机端工作区两级钻取主视图（一级树形目录 + 二级全屏对话 + 4 秒静默轮询 + 文件抽屉）。 */
export function MobileWorkspacesView(): JSX.Element {
  // 1. 订阅工作区 Store，挂载目录初始加载与 4 秒可见态静默轮询
  const { message: antdMsg } = AntdApp.useApp();
  const {
    workspaces, selectedWorkspaceId, selectedNodeId, inSessionView, mapSnapshot, loadingMap, mapError, searchKeyword,
    includeArchived, loadWorkspaces, selectWorkspace, loadWorkspaceMap, enterSessionView, enterNewSessionView,
    openFilesDrawer, setSearchKeyword, setIncludeArchived, patchSession,
  } = useWorkspaceStore();

  const [createOpen, setCreateOpen] = useState(false); const [busySid, setBusySid] = useState('');
  const [menuNode, setMenuNode] = useState<SessionMapNode | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ readonly id: string; readonly title: string } | null>(null);
  const [forkTarget, setForkTarget] = useState<SessionMapNode | null>(null);

  useEffect(() => {
    if (workspaces.length === 0) void loadWorkspaces({ silent: false });
  }, [workspaces.length, loadWorkspaces]);
  useEffect(() => {
    if (selectedWorkspaceId) void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: false });
  }, [selectedWorkspaceId, loadWorkspaceMap]);
  useVisiblePoll(selectedWorkspaceId.length > 0, WORKSPACE_POLL_MS, () => (
    loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: true })
  ));


  // 2. 派生树形会话行、归档计数及选中节点底部操作表动作项
  const defaultBotId = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId)?.defaultBotId ?? '', [workspaces, selectedWorkspaceId],
  );
  const validSnap = mapSnapshot?.workspaceId === selectedWorkspaceId ? mapSnapshot : undefined;
  const nodes = validSnap?.nodes ?? []; const edges = validSnap?.edges ?? [];
  // 返回目录时二级页会卸载。发送锁、草稿和上传计数留在目录，按工作区与会话分开。
  const activeNode = nodes.find((node) => node.id === selectedNodeId);
  const sender = useWorkspaceSender({
    workspaceId: selectedWorkspaceId, selectedSessionId: selectedNodeId,
    isArchived: activeNode !== undefined && isNodeArchived(activeNode),
  });
  const [text, setText] = useScopedDraft(sender.scope, '');
  const att = useComposerAttachments(!inSessionView || sender.sending, sender.scope, selectedWorkspaceId);
  const archivedCount = validSnap?.archivedCount ?? nodes.filter((n) => isNodeArchived(n)).length;
  const treeRows = useMemo(
    () => buildSessionTreeRows({ nodes, edges, searchKeyword, includeArchived }),
    [nodes, edges, searchKeyword, includeArchived],
  );

  const toggleArchive = async (node: SessionMapNode, archived: boolean): Promise<void> => {
    setMenuNode(null);
    await runWithToast(antdMsg, () => patchSession({ sessionId: node.id, archived }), {
      ok: archived ? '已删除并归档该会话' : '已恢复会话', fallback: '更新归档状态失败',
      setBusy: (busy) => setBusySid(busy ? node.id : ''),
    });
  };

  const menuActions: MobileActionSheetItem[] = [];
  if (menuNode !== null) {
    const n = menuNode;
    menuActions.push(
      mkAction('enter', '进入对话', <I.MessageOutlined />, () => {
        setMenuNode(null); enterSessionView({ sessionId: n.id });
      }, 'primary'),
      mkAction('trace', '查看 5 层树形轨迹', <I.BranchesOutlined />, () => {
        setMenuNode(null);
        jumpToWorkspaceSessionTrace({
          sessionId: n.id, workspaceId: selectedWorkspaceId, botId: n.botId,
          model: n.model, isRunning: n.state === 'running', openTrace: true,
        });
      }),
      mkAction('rename', '重命名会话', <I.EditOutlined />, () => {
        setRenameTarget({ id: n.id, title: getNodeTitle(n) }); setMenuNode(null);
      }),
    );
    if (!isNodeArchived(n)) {
      menuActions.push(
        mkAction('fork', '从此节点分叉', <I.ForkOutlined />, () => { setMenuNode(null); setForkTarget(n); }),
        mkAction('archive', '删除（移入已删除）', <I.DeleteOutlined />, () => void toggleArchive(n, true), 'danger'),
      );
    } else {
      menuActions.push(mkAction('restore', '恢复会话', <I.UndoOutlined />, () => void toggleArchive(n, false), 'primary'));
    }
  }


  // 3. 按钻取状态渲染一级树形目录或二级全屏对话，并挂载文件抽屉与新建工作区弹窗
  let emptyHint = '该工作区暂无会话记录，点击上方「+ 新对话」立即开始。';
  if (searchKeyword.trim()) emptyHint = '未搜到匹配会话，可清空搜索词或开启「显示已删除」。';
  const archivedText = archivedCount > 0 ? ` (${String(archivedCount)})` : '';
  const reloadMap = (): void => { void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: false }); };
  const forkBotGuess = forkTarget ? forkTarget.currentBotId || forkTarget.botId : '';

  return (
    <section className="jb-m-workspaces-view" aria-label="手机端工作区视图">
      {inSessionView && <MobileWorkspaceSessionView sender={sender} text={text} setText={setText} att={att} />}
      {!inSessionView && (
        <section className="jb-m-ws-tree-view" aria-label="工作区树形会话目录">
          <div className="jb-m-ws-strip" role="tablist" aria-label="切换工作区">
            {workspaces.map((ws) => (
              <button key={ws.id} type="button" onClick={() => selectWorkspace({ workspaceId: ws.id })}
                className={ws.id === selectedWorkspaceId ? 'jb-m-ws-pill is-active' : 'jb-m-ws-pill'}>
                <span>{ws.name}</span>
                {ws.runningCount > 0 && <span className="jb-m-ws-pill__run">{String(ws.runningCount)}</span>}</button>
            ))}
            <button type="button" className="jb-m-ws-pill jb-m-ws-pill--add" onClick={() => setCreateOpen(true)}>
              <I.PlusOutlined /><span>新建</span></button></div>
          <div className="jb-m-ws-toolbar">
            <div className="jb-m-ws-toolbar__btns">
              <Button type="primary" icon={<I.PlusOutlined />} className="jb-m-ws-new-btn"
                disabled={!selectedWorkspaceId} onClick={enterNewSessionView}>新对话</Button>
              <Button icon={<I.FolderOpenOutlined />} disabled={!selectedWorkspaceId}
                onClick={openFilesDrawer}>文件</Button>
              <Button icon={<I.ApiOutlined />} disabled={!selectedWorkspaceId}
                onClick={() => {
                  const apiUrl = buildWorkspaceAgentApiUrl(selectedWorkspaceId);
                  void copyTextSafe({ text: apiUrl }).then((copied) => {
                    if (copied) void antdMsg.success(`已复制会话 API：${apiUrl}`);
                    else void antdMsg.warning(`请手动复制：${apiUrl}`);
                  });
                }}>API</Button></div>
            <div className="jb-m-ws-toolbar__search-row">
              <Input allowClear prefix={<I.SearchOutlined />} placeholder="搜索标题、提示词或会话编号…"
                value={searchKeyword} onChange={onEv((keyword) => setSearchKeyword({ keyword }))} />
              <button type="button" className="jb-m-ws-arch-toggle" data-active={includeArchived}
                aria-pressed={includeArchived}
                onClick={() => setIncludeArchived({ includeArchived: !includeArchived })}>
                <span>显示已删除{archivedText}</span></button></div>
          </div>
          {mapError && <div className="jb-m-alert-wrap"><Alert type="error" showIcon message={mapError}
            action={<Button size="small" onClick={reloadMap}>重试</Button>} /></div>}
          <div className="jb-m-ws-tree-list" role="tree" aria-label="工作区会话树列表">
            {loadingMap && treeRows.length === 0 && <MobileCenterSpin text="正在加载工作区会话树…" />}
            {!loadingMap && treeRows.length === 0 && !mapError && (
              <MobileEmptyState icon={<I.BranchesOutlined className="jb-m-ws-empty__icon" />} text={emptyHint} />)}
            {treeRows.map((row) => {
              const { node } = row; const archived = isNodeArchived(node);
              const isFork = row.hasParent || node.forkFromSessionId !== null; const shortTitle = getNodeTitle(node);
              let rowClass = 'jb-m-ws-row';
              if (archived) rowClass += ' is-archived';
              if (busySid === node.id) rowClass += ' is-busy';
              return (
                <div key={node.id} className={rowClass} data-depth={row.depth} role="treeitem"
                  aria-level={row.depth + 1}>
                  {row.depth > 0 && (
                    <MobileTreeGuides id={node.id} wrapClass="jb-m-ws-row__guides" slotClass="jb-m-ws-guide-slot"
                      elbowClass="jb-m-ws-guide-elbow" guideContinues={row.guideContinues}
                      isLastChild={row.isLastChild} />)}
                  <button type="button" className="jb-m-ws-row__main"
                    onClick={() => enterSessionView({ sessionId: node.id })}>
                    <div className="jb-m-ws-row__top">
                      <span className={`jb-m-ws-dot ${STATE_DOT_CLASS[node.state]}`} aria-hidden="true" />
                      <span className="jb-m-ws-row__title">{shortTitle}</span></div>
                    <div className="jb-m-ws-row__meta">
                      {node.kind === 'work' && <Tag color="purple" className="jb-tag-tight">后台</Tag>}
                      {isFork && <Tag color="cyan" className="jb-tag-tight">分叉</Tag>}
                      {archived && <Tag className="jb-tag-tight">已删除</Tag>}
                      <span>{formatCompactModelName({ model: node.model })}</span><span>·</span>
                      <span>{formatRelativeTimeLabel({ timestamp: node.updatedAt || node.createdAt })}</span>
                      {node.steps > 0 && <><span>·</span><span>{String(node.steps)} 步</span></>}</div></button>
                  <MobileIconBtn cls="jb-m-ws-row__more" label={`操作会话 ${shortTitle}`} icon={<I.MoreOutlined />}
                    onClick={(ev) => { ev.stopPropagation(); setMenuNode(node); }} /></div>);
            })}</div>
          <MobileActionSheet open={menuNode !== null} title={menuNode ? getNodeTitle(menuNode) : ''}
            subtitle={menuNode ? `会话 #${menuNode.id.slice(-8)}` : undefined}
            items={menuActions} onClose={() => setMenuNode(null)} />
          <MobileRenameSessionModal target={renameTarget} onClose={() => setRenameTarget(null)} />
          <MobileWorkspaceForkSheet open={forkTarget !== null} workspaceId={selectedWorkspaceId}
            defaultBotId={defaultBotId} sourceSessionId={forkTarget?.id ?? ''}
            sourceTitle={forkTarget ? getNodeTitle(forkTarget) : ''} defaultBotGuess={forkBotGuess}
            onClose={() => setForkTarget(null)} />
        </section>
      )}
      <WorkspaceFilesDrawer fullWidth />
      <MobileWorkspaceCreateModal open={createOpen} onClose={() => setCreateOpen(false)} />
    </section>
  );
}
export default MobileWorkspacesView;
