/**
 * 积木 AI 独立手机端工作区二级全屏多轮对话、输入栏与节点分叉抽屉组件（`MobileWorkspaceSessionView`）。
 * 1. `MobileWorkspaceSessionView`：全屏展示单会话多轮历史（用户气泡、配对工具卡、画布与运行胶囊）及顶部操作栏。
 * 2. `MobileWorkspaceSessionComposer`：支持新对话选 Bot+模型发起根会话、已有会话多轮续聊与附件富文本输入。
 * 3. `MobileWorkspaceForkSheet`：支持从一级目录与二级会话顶栏发起「从此节点分叉」。
 * 4. 挂载方：`web/mobile/views/workspaces/MobileWorkspacesView.tsx`。
 */
import * as I from '@ant-design/icons';
import { Alert, App as AntdApp, Button, Input, Select, Tag } from 'antd';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { appendSessionMessage, stopSession } from '../../../core/ApiClient.ts';
import { logLine } from '../../../core/Logger.ts';
import { useWorkspaceSessionDetail } from '../../../plugins/workspaces/useWorkspaceSessionDetail.ts';
import { isNodeArchived } from '../../../plugins/workspaces/WorkspaceTreeHelper.ts';
import {
  AssistantTurnCard, RunningStatusTurnCard, ToolResultTurnCard, UserTurnCard,
} from '../../../shared/ChatTurnCards.tsx';
import { ModelSearchSelect } from '../../../shared/ModelSearchSelect.tsx';
import { useBotStore } from '../../../stores/BotStore.ts';
import { useSessionLogStore } from '../../../stores/SessionLogStore.ts';
import { useWorkspaceStore } from '../../../stores/WorkspaceStore.ts';
import type { SessionState } from '../../../types/Types.ts';
import { extractErrorMessage, formatClockTime, formatCompactModelName } from '../../../utils/CommonUtils.ts';
import { buildBotSelectOptions, buildModelSelectOptions, resolveBotAttribution } from '../../../utils/DomainUtils.ts';
import {
  composeMessageWithAttachments, copyWithToast, mkAction, MobileActionSheet, MobileBottomSheet, MobileCenterSpin,
  MobileComposerInput, MobileField, MobileIconBtn, MobileRenameSessionModal, MobileRunningActions, MobileSelect,
  onEv, onStr, runWithToast, useComposerAttachments, type MobileActionSheetItem,
} from '../../shared/MobileSharedParts.tsx';

//==========================================================
// 状态徽章查表与「从此节点分叉」抽屉组件
//==========================================================

/** 节点运行状态到展示文案与 Tag 色彩的查表映射。 */
const STATE_BADGE_MAP: Readonly<Record<SessionState, { readonly label: string; readonly color: string }>> = {
  running: { label: '运行中', color: 'processing' }, done: { label: '已完成', color: 'success' },
  stopped: { label: '已停止', color: 'warning' }, failed: { label: '失败', color: 'error' },
  idle: { label: '空闲', color: 'default' }, archived: { label: '已删除', color: 'default' },
};

/** 渲染手机端「从此节点分叉」底部滑出抽屉（供工作区目录与会话页共用）。 */
export function MobileWorkspaceForkSheet(p: {
  readonly open: boolean; readonly workspaceId: string; readonly defaultBotId: string;
  readonly sourceSessionId: string; readonly sourceTitle: string; readonly defaultBotGuess: string;
  readonly onClose: () => void;
}): JSX.Element {
  const { message: antdMsg } = AntdApp.useApp();
  const [draft, setDraft] = useState(''); const [botId, setBotId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const bots = useBotStore((s) => s.bots); const startOrForkSession = useWorkspaceStore((s) => s.startOrForkSession);

  useEffect(() => {
    if (!p.open) return;
    setBotId(p.defaultBotGuess.trim() || p.defaultBotId.trim() || bots[0]?.id || ''); setDraft('');
  }, [p.open, p.sourceSessionId, p.defaultBotGuess, p.defaultBotId, bots]);

  const botOpts = useMemo(() => buildBotSelectOptions({ bots }), [bots]);
  const handleSubmit = async (): Promise<void> => {
    const cleanText = draft.trim(); if (!cleanText || !p.workspaceId || submitting) return;
    const res = await runWithToast(antdMsg, () => startOrForkSession({
      workspaceId: p.workspaceId, text: cleanText, kind: 'front', botId, forkFromSessionId: p.sourceSessionId,
    }), { ok: (s) => `已分叉新分支 #${s.sessionId.slice(-4)}`, errPrefix: '分叉失败：', setBusy: setSubmitting });
    if (res !== undefined) p.onClose();
  };

  return (
    <MobileBottomSheet open={p.open} title="从此节点分叉新分支" subtitle={p.sourceTitle} onClose={p.onClose}>
      <div className="jb-m-fork-sheet">
        <MobileField label="执行机器人"><MobileSelect value={botId || undefined} options={botOpts}
          placeholder="选择执行 Bot" onChange={setBotId} /></MobileField>
        <MobileField label="新分支首条任务指令"><Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} value={draft}
          placeholder="基于当前节点上下文开启独立分支对话…" onChange={onEv(setDraft)} /></MobileField>
        <div className="jb-m-fork-sheet__actions">
          <Button size="large" onClick={p.onClose}>取消</Button>
          <Button size="large" type="primary" icon={<I.ForkOutlined />} loading={submitting}
            disabled={!draft.trim()} onClick={() => void handleSubmit()}>立即分叉并进入</Button></div>
      </div>
    </MobileBottomSheet>
  );
}

//==========================================================
// 工作区多轮输入与模型选择底栏（MobileWorkspaceSessionComposer）
//==========================================================

/** 渲染工作区二级会话页面底部机器人/模型选择器与吸底安全区输入发送栏。 */
function MobileWorkspaceSessionComposer(p: {
  readonly workspaceId: string; readonly selectedSessionId: string; readonly resolvedBotId: string;
  readonly botDefaultModel: string; readonly displayModel: string; readonly isArchived: boolean;
  readonly baselineLen: number;
  readonly onAppendAccepted: (input: {
    readonly sessionId: string; readonly text: string; readonly baselineLen: number; readonly responseModel: string;
  }) => void;
}): JSX.Element {
  const { message: antdMsg } = AntdApp.useApp();
  const { bots, models } = useBotStore();
  const { startOrForkSession, loadWorkspaceMap, loadWorkspaces } = useWorkspaceStore();

  const [text, setText] = useState(''); const [pickedBot, setPickedBot] = useState<string | null>(null);
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const [sending, setSending] = useState(false); const [sendError, setSendError] = useState('');
  const sendLockRef = useRef(false); const mountedRef = useRef(true);
  const ctxRef = useRef({ ws: p.workspaceId, sid: p.selectedSessionId });
  ctxRef.current = { ws: p.workspaceId, sid: p.selectedSessionId };
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const isNew = p.selectedSessionId.length === 0;
  const disabled = !p.workspaceId || sending || (!isNew && p.isArchived);
  const att = useComposerAttachments(disabled); const clearAtt = att.clearAttachments;
  useEffect(() => {
    setPickedBot(null); setPickedModel(null); setSendError(''); clearAtt();
  }, [p.workspaceId, p.selectedSessionId, clearAtt]);

  let effBotId = p.resolvedBotId; if (isNew && pickedBot?.trim()) effBotId = pickedBot.trim();
  let effBotDefModel = p.botDefaultModel;
  if (isNew && pickedBot !== null) effBotDefModel = bots.find((b) => b.id === effBotId)?.model.trim() || effBotDefModel;
  let effModel = pickedModel ?? p.displayModel;
  if (pickedModel === null && isNew && pickedBot !== null) effModel = effBotDefModel;

  const botOpts = useMemo(() => buildBotSelectOptions({ bots }), [bots]);
  const modelOpts = useMemo(() => buildModelSelectOptions({
    models, preferredModel: effModel, defaultModel: effBotDefModel,
    defaultOptionLabel: isNew ? '跟随 Bot 默认' : '跟随会话默认',
  }), [models, effModel, effBotDefModel, isNew]);

  let placeholder = isNew ? '发起新对话（选择上方 Bot 与模型后直接发送）…' : '向当前会话继续提问…';
  if (!isNew && p.isArchived) placeholder = '该会话已删除归档，请恢复后再继续对话';

  const handleSend = async (): Promise<void> => {
    // 1. 校验附件上传完成、文本非空与非归档冻结状态
    if (att.uploadingCount > 0) return;
    const cleanText = composeMessageWithAttachments(text, att.pendingAttachments);
    const reqWs = p.workspaceId; const reqSid = p.selectedSessionId;
    if (!cleanText || !reqWs || sendLockRef.current || sending) return;
    if (reqSid && p.isArchived) { void antdMsg.warning('已归档会话处于冻结状态，请先恢复或开启新对话'); return; }


    // 2. 分流执行「开启新根会话」或「已有会话多轮续发」，并按当前会话上下文安全清空草稿
    sendLockRef.current = true; setSending(true); setSendError('');
    const chosenModel = effModel.trim();
    const isSame = (): boolean => mountedRef.current && ctxRef.current.ws === reqWs && ctxRef.current.sid === reqSid;
    const clearIfSameWs = (targetSid: string): void => {
      const still = !ctxRef.current.sid || ctxRef.current.sid === targetSid;
      if (mountedRef.current && ctxRef.current.ws === reqWs && still) { setText(''); clearAtt(); }
    };
    try {
      if (!reqSid) {
        const started = await startOrForkSession({
          workspaceId: reqWs, text: cleanText, kind: 'front', botId: effBotId, model: chosenModel,
        });
        clearIfSameWs(started.sessionId);
        return;
      }
      const baselineLen = p.baselineLen;
      const res = await appendSessionMessage({ sessionId: reqSid, text: cleanText, model: chosenModel || undefined });
      if (isSame()) {
        setText(''); clearAtt();
        p.onAppendAccepted({ sessionId: reqSid, text: cleanText, baselineLen, responseModel: res.model });
      }
      logLine({
        tag: 'ACTION', from: 'MobileWorkspaceSessionComposer', target: 'appendSessionMessage',
        reason: '用户在手机端工作区多轮聊天区续发消息', detail: `ws=${reqWs} session=${reqSid} model=${res.model}`,
      });
      void loadWorkspaceMap({ workspaceId: reqWs, silent: true }); void loadWorkspaces({ silent: true });
    } catch (err: unknown) {
      const msg = extractErrorMessage({ err, fallback: '发送消息失败，请稍后重试' });
      if (isSame()) setSendError(msg); void antdMsg.error(msg);
    } finally { sendLockRef.current = false; if (mountedRef.current) setSending(false); }
  };

  const hasText = text.trim().length > 0 || att.pendingAttachments.length > 0;
  return (
    <footer className="jb-m-composer jb-m-ws-composer" aria-label="工作区多轮消息输入与模型选择">
      {sendError && <Alert type="error" showIcon closable message={sendError} onClose={() => setSendError('')} />}
      <div className="jb-m-ws-composer__selects">
        {isNew && (
          <Select size="small" className="jb-m-ws-composer__bot" popupMatchSelectWidth={false}
            disabled={disabled || botOpts.length === 0} value={effBotId || undefined}
            options={botOpts} placeholder="选择 Bot" onChange={onStr(setPickedBot)} />
        )}
        <ModelSearchSelect
          size="small" className="jb-m-ws-composer__model" popupMatchSelectWidth={false}
          disabled={disabled} value={effModel} options={modelOpts}
          placeholder="选择执行模型" ariaLabel="选择执行模型" onChange={setPickedModel}
        /></div>
      <MobileComposerInput att={att} value={text} disabled={disabled}
        canSend={!disabled && att.uploadingCount === 0 && hasText} sending={sending}
        placeholder={placeholder} sendAriaLabel="发送工作区消息" onChange={setText} onSubmit={() => void handleSend()} />
    </footer>
  );
}

//==========================================================
// 手机端工作区二级全屏对话主视图（MobileWorkspaceSessionView）
//==========================================================

/** 渲染手机端工作区二级全屏对话页面。 */
export function MobileWorkspaceSessionView(): JSX.Element {
  // 1. 订阅工作区/机器人/轨迹 Store，拉取当前会话多轮详情并维持自动滚底
  const { message: antdMsg } = AntdApp.useApp();
  const {
    workspaces, selectedWorkspaceId, mapSnapshot, selectedNodeId,
    exitSessionView, patchSession, loadWorkspaceMap, loadWorkspaces,
  } = useWorkspaceStore();
  const openSessionLog = useSessionLogStore((s) => s.openSessionLog); const bots = useBotStore((s) => s.bots);

  const selectedWs = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId), [workspaces, selectedWorkspaceId],
  );
  const selectedNode = useMemo(() => {
    if (!mapSnapshot || !selectedNodeId) return undefined;
    return mapSnapshot.nodes.find((n) => n.id === selectedNodeId);
  }, [mapSnapshot, selectedNodeId]);
  const defaultBotId = selectedWs?.defaultBotId ?? '';
  const detail = useWorkspaceSessionDetail({
    workspaceId: selectedWorkspaceId, defaultBotId, selectedSessionId: selectedNodeId, node: selectedNode,
  });

  const [sheet, setSheet] = useState<'none' | 'more' | 'fork' | 'rename'>('none');
  const [stopping, setStopping] = useState(false); const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (scrollBodyRef.current !== null) scrollBodyRef.current.scrollTop = scrollBodyRef.current.scrollHeight;
  }, [detail.selectedId, detail.turnItems.length, detail.optimisticTurns.length]);


  // 2. 定义查看轨迹、停止执行、归档/恢复回调并组装底部「更多」操作表
  const openTrace = (): void => {
    if (!detail.selectedId) return;
    void openSessionLog({
      sessionId: detail.selectedId, viewMode: 'timeline', model: detail.displayModel, isRunning: detail.isRunning,
    });
  };
  const stopRunning = async (): Promise<void> => {
    if (!detail.selectedId || stopping) return; setSheet('none');
    await runWithToast(antdMsg, async () => {
      await stopSession({ sessionId: detail.selectedId });
      void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: true });
      void loadWorkspaces({ silent: true }); detail.retryLoadDetail();
    }, { ok: '已请求停止会话执行', fallback: '停止会话失败', setBusy: setStopping });
  };
  const toggleArchive = async (archived: boolean): Promise<void> => {
    if (!detail.selectedId) return; setSheet('none');
    await runWithToast(antdMsg, () => patchSession({ sessionId: detail.selectedId, archived }), {
      ok: archived ? '已移入已删除归档' : '已恢复会话', fallback: '更新状态失败',
    });
  };

  const isNew = detail.selectedId.length === 0;
  const fallbackBot = bots.find((b) => b.id === (defaultBotId || bots[0]?.id));
  const botSummaryModel = fallbackBot?.model ?? '';
  const stateMeta = STATE_BADGE_MAP[detail.effectiveState];
  const attribution = selectedNode ? resolveBotAttribution({ node: selectedNode }) : undefined;
  const nodeArchived = selectedNode ? isNodeArchived(selectedNode) : detail.isArchived;

  // 组装更多会话底部操作表项
  const moreActions: MobileActionSheetItem[] = [
    mkAction('rename', '重命名会话', <I.EditOutlined />, () => setSheet('rename')),
  ];
  if (!nodeArchived) {
    moreActions.push(mkAction('fork', '从此节点分叉新分支', <I.ForkOutlined />, () => setSheet('fork')));
  }
  if (detail.isRunning) {
    moreActions.push(mkAction('stop', '停止模型生成', <I.StopOutlined />, () => void stopRunning(), 'danger'));
  }
  if (nodeArchived) {
    moreActions.push(mkAction('restore', '恢复会话', <I.UndoOutlined />, () => void toggleArchive(false), 'primary'));
  } else {
    moreActions.push(
      mkAction('archive', '删除（移入已删除）', <I.DeleteOutlined />, () => void toggleArchive(true), 'danger'),
    );
  }

  const sheetBotName = isNew ? fallbackBot?.name ?? '默认助手' : detail.botDisplayName;
  const compactModel = formatCompactModelName({ model: detail.displayModel });
  let renameTarget: { readonly id: string; readonly title: string } | null = null;
  if (sheet === 'rename' && detail.selectedId) renameTarget = { id: detail.selectedId, title: detail.displayTitle };

  return (
    <section className="jb-m-ws-session-view" aria-label="工作区会话多轮对话页">
      <header className="jb-m-ws-session-head">
        <button type="button" className="jb-m-ws-back-btn" onClick={exitSessionView}>
          <I.LeftOutlined /><span>目录</span></button>
        <button type="button" className="jb-m-ws-session-title-btn" disabled={isNew} onClick={() => setSheet('rename')}>
          <span className="jb-m-ws-session-title-text">{isNew ? '新对话' : detail.displayTitle}</span>
          {!isNew && <I.EditOutlined className="jb-m-ws-session-title-edit" />}</button>
        {!isNew && (
          <div className="jb-m-ws-session-head__actions">
            <Button size="small" icon={<I.BranchesOutlined />} onClick={openTrace}>轨迹</Button>
            <MobileIconBtn label="更多会话操作" onClick={() => setSheet('more')} icon={<I.MoreOutlined />} /></div>
        )}
      </header>
      {!isNew && (
        <div className="jb-m-ws-session-meta">
          <Tag color={stateMeta.color} className="jb-tag-tight">{stateMeta.label}</Tag>
          {detail.displayModel && <span className="jb-mono-chip">{compactModel}</span>}
          <span className="jb-m-ws-session-meta__activity">
            {detail.activityLabel} · {String(detail.shownSteps)} 步</span>
          {attribution?.isMulti && <span className="jb-mono-chip">{attribution.compactLabel}</span>}</div>
      )}
      {!isNew && detail.isArchived && (
        <div className="jb-m-alert-wrap">
          <Alert type="warning" showIcon message="该会话已移入已删除归档，当前仅只读查看"
            action={<Button size="small" onClick={() => void toggleArchive(false)}>恢复</Button>} /></div>
      )}
      <div ref={scrollBodyRef} className="jb-m-ws-session-body">
        {isNew && (
          <div className="jb-m-welcome">
            <div className="jb-m-welcome__avatar"><I.AppstoreOutlined /></div>
            <h2 className="jb-m-welcome__title">开启工作区新对话</h2>
            <p className="jb-m-welcome__desc">
              当前工作区：<code>{selectedWs?.name ?? selectedWorkspaceId}</code>（<code>{selectedWorkspaceId}</code>）。
              在底部选择执行机器人与模型后发送消息，即可创建独立根会话并实时追踪 5 层执行轨迹。</p></div>
        )}
        {!isNew && detail.loadingDetail && detail.turnItems.length === 0 && (
          <MobileCenterSpin text="正在加载会话多轮历史记录…" />)}
        {!isNew && detail.detailError && (
          <Alert type="error" showIcon message="加载会话详情失败" description={detail.detailError}
            action={<Button size="small" onClick={detail.retryLoadDetail}>重试</Button>} />)}
        {!isNew && detail.turnItems.map((item) => {
          const clockStr = formatClockTime({ timestampMs: item.timestamp });
          if (item.role === 'user') {
            return <UserTurnCard key={item.id} markdownText={item.text} clockStr={clockStr}
              footerExtra={item.text.trim().length > 0 && (
                <button type="button" className="jb-turn__foot-btn"
                  onClick={() => copyWithToast(antdMsg, item.text, '已复制用户消息')}>
                  <I.CopyOutlined /><span>复制</span></button>)} />;
          }
          if (item.role === 'toolResult') {
            const callLabel = item.toolCallId?.trim() ? `#${item.toolCallId.trim()}` : '';
            return <ToolResultTurnCard key={item.id} statusLabel={item.isError ? '工具报错' : '工具返回'}
              statusTagColor={item.isError ? 'error' : 'cyan'}
              callLabel={callLabel} clockStr={clockStr} isError={item.isError} text={item.text} />;
          }
          const hasBody = item.text.trim().length > 0;
          if (!hasBody && item.pairedTools.length === 0) return null;
          let errLabel: string | undefined; let errColor: string | undefined;
          if (item.isError) { errLabel = '异常'; errColor = 'error'; }
          return <AssistantTurnCard key={item.id} botName={detail.botDisplayName} model={compactModel}
            modelTitle={detail.displayModel} statusTagLabel={errLabel} statusTagColor={errColor}
            tools={item.pairedTools} markdownText={item.text}
            headActions={hasBody && (
              <MobileIconBtn cls="jb-turn__foot-btn jb-turn__foot-btn--icon" label="复制助手回复"
                icon={<I.CopyOutlined />} onClick={() => copyWithToast(antdMsg, item.text, '已复制助手回复')} />)}
            footerContent={clockStr ? <span>{clockStr}</span> : undefined} />;
        })}
        {!isNew && detail.optimisticTurns.map((opt) => (
          <UserTurnCard key={opt.id} markdownText={opt.text}
            clockStr={formatClockTime({ timestampMs: opt.timestamp })} />))}
        {!isNew && detail.isRunning && (
          <RunningStatusTurnCard ariaLabel="工作区会话正在运行" model={compactModel}
            fallbackLabel={detail.botDisplayName}
            modelTitle={`${detail.displayModel} · ${String(detail.shownSteps)} 步`}
            actions={<MobileRunningActions stopping={stopping} onTrace={openTrace}
              onStop={() => void stopRunning()} />} />)}
      </div>
      <MobileWorkspaceSessionComposer workspaceId={selectedWorkspaceId} selectedSessionId={detail.selectedId}
        resolvedBotId={isNew ? defaultBotId : detail.resolvedBotId}
        botDefaultModel={isNew ? botSummaryModel : detail.botDefaultModel}
        displayModel={isNew ? botSummaryModel : detail.displayModel}
        isArchived={!isNew && detail.isArchived} baselineLen={detail.baselineTranscriptLen}
        onAppendAccepted={detail.markAppendAccepted} />
      <MobileActionSheet open={sheet === 'more'} title="会话操作"
        subtitle={`#${detail.selectedId.slice(-8)} · ${sheetBotName}`}
        items={moreActions} onClose={() => setSheet('none')} />
      <MobileRenameSessionModal target={renameTarget} okTip="已更新会话标题" onClose={() => setSheet('none')} />
      <MobileWorkspaceForkSheet open={sheet === 'fork'} workspaceId={selectedWorkspaceId} defaultBotId={defaultBotId}
        sourceSessionId={detail.selectedId} sourceTitle={detail.displayTitle}
        defaultBotGuess={detail.resolvedBotId} onClose={() => setSheet('none')} />
    </section>
  );
}
