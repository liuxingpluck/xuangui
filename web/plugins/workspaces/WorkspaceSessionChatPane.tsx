/**
 * 积木 AI 工作区右侧宽屏真多轮 Harness 聊天与会话级内嵌「思考网」组件（WorkspaceSessionChatPane）：
 * 1. 顶栏同步提供「对话 (Chat) / 思考网」切换 Segmented、元数据操作条与可折叠「从此节点分叉」表单；
 * 2. 对话模式下展示多轮消息流（含工具调用折叠卡片、乐观气泡、运行中卡片）与底部模型/Bot/附件/语音输入栏；
 * 3. 思考网模式下以当前会话与归属 botId 渲染内嵌 KnowledgeDotCanvas 与 ThinkingNodeInspector；
 * 4. 挂载方：web/plugins/workspaces/WorkspacesView.tsx。
 */
import {
  ApiOutlined, CopyOutlined, DeleteOutlined, DeploymentUnitOutlined, FolderOpenOutlined, FolderOutlined, ForkOutlined,
  MessageOutlined, PlusOutlined, ProfileOutlined, RollbackOutlined, StopOutlined, TableOutlined,
} from '@ant-design/icons';
import { Alert, App, Button, Input, Segmented, Select, Spin, Tag, Tooltip } from 'antd';
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { appendSessionMessage } from '../../core/ApiClient.ts';
import { logLine } from '../../core/Logger.ts';
import { ChatComposerPanel, mergeMessageWithAttachments } from '../../shared/ChatComposerAttachments.tsx';
import {
  AssistantTurnCard, RunningStatusTurnCard, ToolResultTurnCard, UserTurnCard,
} from '../../shared/ChatTurnCards.tsx';
import { handleEnterSubmitKeyDown } from '../../shared/ComposerKeyHelper.ts';
import { KnowledgeDotCanvas } from '../../shared/knowledge-graph/KnowledgeDotCanvas.tsx';
import { useThinkingGraphData } from '../../shared/knowledge-graph/useThinkingGraphData.ts';
import { ModelSearchSelect } from '../../shared/ModelSearchSelect.tsx';
import { SessionMetaHeader } from '../../shared/session-map/MapInspectorParts.tsx';
import {
  resolveModelReasoningSpec, ThinkingEffortSelect, useScopedThinkingEffort,
} from '../../shared/ThinkingEffortSelect.tsx';
import { useBotStore } from '../../stores/BotStore.ts';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import type { SessionMapNode } from '../../types/DomainTypes.ts';
import type { SessionLogViewMode, ThinkingEffort, ToolCatalogEntry, UploadedAttachment } from '../../types/Types.ts';
import { copyTextSafe, extractErrorMessage, formatClockTime } from '../../utils/CommonUtils.ts';
import {
  buildBotSelectOptions, buildModelSelectOptions, type SessionTurnDisplayItem,
} from '../../utils/DomainUtils.ts';
import { ThinkingNodeInspector } from '../session-map/ThinkingNodeInspector.tsx';
import { ComposerVoiceDock } from '../voice/ComposerVoiceDock.tsx';
import { useWorkspaceSessionDetail, type OptimisticUserTurn } from './useWorkspaceSessionDetail.ts';
import { buildWorkspaceAgentApiUrl } from './WorkspaceTreeHelper.ts';

//==========================================================
// 1. 模块常量与主面板属性契约
//==========================================================

/** 自动滚到底部时允许距离底部的吸附像素阈值。 */
const SCROLL_STICKY_THRESHOLD_PX = 120;

/** 工作区右侧真多轮聊天面板组件属性契约。 */
export interface WorkspaceSessionChatPaneProps {
  /** 当前激活工作区唯一标识。 */
  readonly workspaceId: string;
  /** 当前工作区展示标题。 */
  readonly workspaceTitle: string;
  /** 当前工作区相对路径说明。 */
  readonly workspaceRelPath: string;
  /** 当前工作区默认绑定的执行机器人 ID。 */
  readonly defaultBotId: string;
  /** 当前工作区正在运行的并发会话总数。 */
  readonly runningCount: number;
  /** 当前选中的会话地图节点（未选中时为空）。 */
  readonly node: SessionMapNode | undefined;
  /** 当前工作区下全部会话地图节点列表。 */
  readonly workspaceNodes: readonly SessionMapNode[];
  /** 递增以触发分叉输入框自动聚焦的信号计数。 */
  readonly focusForkTick: number;
  /** 点击打开当前工作区文件浏览抽屉回调。 */
  readonly onOpenFiles: () => void;
  /** 选中并切换至目标会话节点回调。 */
  readonly onSelectNode: (input: { readonly sessionId: string }) => void;
  /** 跳回对应机器人聊天流定位该会话回调。 */
  readonly onLocateChat: (input: { readonly sessionId: string }) => void;
  /** 打开右侧会话执行日志/轨迹检查抽屉回调。 */
  readonly onInspectLog: (input: { readonly sessionId: string; readonly viewMode?: SessionLogViewMode }) => void;
  /** 中止指定正在运行会话的回调。 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;
}


//==========================================================
// 2. 分叉表单、多轮消息流与底部输入栏子组件
//==========================================================

/** 渲染工作区节点「从此节点分叉」嵌入式表单。 */
function WorkspaceForkBox(props: {
  readonly workspaceId: string; readonly defaultBotId: string; readonly sourceSessionId: string;
  readonly defaultBotGuess: string; readonly focusTick: number; readonly isArchived?: boolean;
  readonly onForked?: (input: { readonly newSessionId: string }) => void;
}): JSX.Element {
  // 1. 维护分叉草稿、执行机器人与思考强度选择，并随来源节点与聚焦信号同步
  const { message: antdMsg } = App.useApp();
  const [forkDraft, setForkDraft] = useState('');
  const [forkBotId, setForkBotId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lockRef = useRef(false);
  const mountedRef = useRef(true);
  const bots = useBotStore((s) => s.bots);
  const models = useBotStore((s) => s.models);
  const startOrForkSession = useWorkspaceStore((s) => s.startOrForkSession);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    const preferred = [props.defaultBotGuess, props.defaultBotId, bots[0]?.id]
      .map((v) => v?.trim() ?? '').find((v) => v.length > 0) ?? '';
    setForkBotId(preferred);
  }, [props.sourceSessionId, props.defaultBotGuess, props.defaultBotId, bots]);
  useEffect(() => { if (props.focusTick > 0) inputRef.current?.focus(); }, [props.focusTick]);

  const botOptions = useMemo(() => buildBotSelectOptions({ bots }), [bots]);
  const archived = props.isArchived === true;
  const forkBotModel = bots.find((it) => it.id === forkBotId)?.model.trim() ?? '';
  const spec = useMemo(() => resolveModelReasoningSpec({ models, modelId: forkBotModel }), [models, forkBotModel]);
  const scopeKey = props.workspaceId.trim().length > 0 ? `workspace:${props.workspaceId.trim()}` : '';
  const { thinkingEffort, setThinkingEffort } = useScopedThinkingEffort({
    scopeKey, modelId: forkBotModel, reasoningLevels: spec.reasoningLevels, defaultLevel: spec.defaultReasoningLevel,
  });


  // 2. 定义防重入分叉提交逻辑与分叉表单控件渲染
  const handleSubmit = async (): Promise<void> => {
    const clean = forkDraft.trim();
    if (archived || clean.length === 0 || props.workspaceId.length === 0 || lockRef.current || submitting) return;
    lockRef.current = true; setSubmitting(true);
    try {
      const started = await startOrForkSession({
        workspaceId: props.workspaceId, text: clean, kind: 'front', botId: forkBotId, thinkingEffort,
        forkFromSessionId: props.sourceSessionId,
      });
      if (mountedRef.current) setForkDraft('');
      void antdMsg.success(`已从节点 #${props.sourceSessionId.slice(-4)} 分叉新对话 #${started.sessionId.slice(-4)}`);
      props.onForked?.({ newSessionId: started.sessionId });
    } catch (err: unknown) { void antdMsg.error(`分叉失败：${extractErrorMessage({ err })}`); }
    finally { lockRef.current = false; if (mountedRef.current) setSubmitting(false); }
  };

  const disabled = submitting || archived;
  const placeholder = archived ? '已归档会话处于冻结状态，禁止继续分叉' : '输入分叉指令，立即从此节点长出独立对话分支…';
  return (
    <div className="jb-smap-inspector__fork-box jb-ws-chat-fork-box">
      <div className="jb-smap-inspector__fork-head">
        <ForkOutlined className="jb-icon-cyan" /><span>从此节点分叉（基于当前上下文开启新分支）</span>
      </div>
      <div className="jb-ws-fork-controls">
        <Select size="small" disabled={disabled} className="jb-ws-fork-controls__bot" placeholder="选择执行 Bot"
          value={forkBotId.length > 0 ? forkBotId : undefined} options={botOptions}
          onChange={(val) => { if (typeof val === 'string') setForkBotId(val); }} />
        <ThinkingEffortSelect value={thinkingEffort} reasoningLevels={spec.reasoningLevels}
          defaultLevel={spec.defaultReasoningLevel} disabled={disabled} onChange={setThinkingEffort} />
      </div>
      <Input.TextArea
        ref={(inst) => { inputRef.current = inst?.resizableTextArea?.textArea ?? null; }}
        disabled={disabled} value={forkDraft} autoSize={{ minRows: 2, maxRows: 4 }} placeholder={placeholder}
        onChange={(ev) => setForkDraft(ev.target.value)}
        onKeyDown={(ev) => handleEnterSubmitKeyDown({ event: ev, onSubmit: () => void handleSubmit() })}
      />
      <div className="jb-smap-inspector__fork-foot">
        <Button type="primary" size="small" icon={<ForkOutlined />} loading={submitting}
          disabled={archived || forkDraft.trim().length === 0 || props.workspaceId.length === 0}
          onClick={() => void handleSubmit()}>立即分叉</Button>
      </div>
    </div>
  );
}

/** 渲染工作区右侧选中会话的完整多轮消息流、可折叠工具调用与实时运行卡片。 */
function WorkspaceChatTurnList(props: {
  readonly node: SessionMapNode; readonly turnItems: readonly SessionTurnDisplayItem[];
  readonly optimisticTurns: readonly OptimisticUserTurn[]; readonly loadingDetail: boolean;
  readonly detailError: string; readonly isRunning: boolean; readonly botDisplayName: string;
  readonly displayModel: string; readonly displayThinkingEffort?: ThinkingEffort;
  readonly onRetryLoadDetail: () => void;
  readonly onInspectLog: (input: { readonly sessionId: string; readonly viewMode?: SessionLogViewMode }) => void;
  readonly onStopSession: (input: { readonly sessionId: string }) => void;
}): JSX.Element {
  // 1. 计算空态/摘要兜底显示条件并构造剪贴板复制辅助函数
  const { message: antdMsg } = App.useApp();
  const handleCopy = (text: string, label: string): void => {
    void copyTextSafe({ text }).then((ok) => { if (ok) void antdMsg.success(`已复制${label}`); });
  };

  const hasFormal = props.turnItems.length > 0;
  const fallbackPrompt = props.node.promptPreview.trim();
  const fallbackReply = props.node.replyPreview.trim();
  const showFallback = !hasFormal && !props.loadingDetail && props.optimisticTurns.length === 0
    && (fallbackPrompt.length > 0 || fallbackReply.length > 0);
  const showEmpty = !props.loadingDetail && props.detailError.length === 0 && !hasFormal
    && props.optimisticTurns.length === 0 && !showFallback && !props.isRunning;

  const renderCopyIcon = (text: string): JSX.Element => (
    <Tooltip title="复制完整回复">
      <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--icon" aria-label="复制助手回复"
        onClick={() => handleCopy(text, '助手回复')}><CopyOutlined /></button>
    </Tooltip>
  );


  // 2. 渲染加载/错误/兜底摘要、持久化多轮消息流、乐观气泡与运行状态卡片
  return (
    <div className="jb-ws-chat-turns">
      {props.loadingDetail && !hasFormal && props.optimisticTurns.length === 0 && (
        <div className="jb-pending-card"><Spin size="small" /><span>正在加载会话多轮历史与工具调用记录…</span></div>
      )}
      {props.detailError.length > 0 && (
        <Alert type="error" showIcon message="加载会话多轮记录失败" description={props.detailError}
          action={<Button size="small" onClick={props.onRetryLoadDetail}>重试</Button>} />
      )}
      {showFallback && (
        <>
          {fallbackPrompt.length > 0 && (
            <UserTurnCard markdownText={fallbackPrompt} footerExtra={<span>首条提问摘要</span>} />
          )}
          {fallbackReply.length > 0 && (
            <AssistantTurnCard botName={props.botDisplayName} model={props.displayModel}
              modelTitle={`当前会话模型：${props.displayModel}`} thinkingEffort={props.displayThinkingEffort}
              markdownText={fallbackReply} headActions={renderCopyIcon(fallbackReply)} />
          )}
        </>
      )}
      {showEmpty && <div className="jb-empty-hint">当前会话尚无持久化消息记录，可在下方直接输入并发送消息。</div>}

      {props.turnItems.map((item) => {
        const clockStr = formatClockTime({ timestampMs: item.timestamp });
        if (item.role === 'user') {
          let copyBtn: ReactNode;
          if (item.text.trim().length > 0) {
            copyBtn = (
              <button type="button" className="jb-turn__foot-btn" onClick={() => handleCopy(item.text, '用户消息')}>
                <CopyOutlined /><span>复制</span>
              </button>
            );
          }
          return <UserTurnCard key={item.id} markdownText={item.text} clockStr={clockStr} footerExtra={copyBtn} />;
        }
        if (item.role === 'toolResult') {
          const callId = item.toolCallId?.trim() ?? '';
          const tagColor = item.isError ? 'error' : 'cyan';
          const callLbl = callId.length > 0 ? `#${callId}` : '';
          return (
            <ToolResultTurnCard key={item.id} statusLabel={item.isError ? '工具报错' : '工具返回'}
              statusTagColor={tagColor} callLabel={callLbl} clockStr={clockStr} isError={item.isError}
              text={item.text} />
          );
        }
        const hasBody = item.text.trim().length > 0;
        const hasTools = item.pairedTools.length > 0;
        if (!hasBody && !hasTools) return null;
        const statusLbl = item.isError ? '异常' : undefined;
        const statusClr = item.isError ? 'error' : undefined;
        let toolsFoot: ReactNode;
        if (hasTools) toolsFoot = <span>调用 {String(item.pairedTools.length)} 个工具</span>;
        return (
          <AssistantTurnCard key={item.id} botName={props.botDisplayName} clockStr={clockStr}
            model={props.displayModel} modelTitle={`执行模型：${props.displayModel}`}
            thinkingEffort={item.thinkingEffort ?? props.displayThinkingEffort} statusTagLabel={statusLbl}
            statusTagColor={statusClr} tools={item.pairedTools} compactTools markdownText={item.text}
            headActions={hasBody ? renderCopyIcon(item.text) : undefined} footerContent={toolsFoot} />
        );
      })}

      {props.optimisticTurns.map((opt) => (
        <UserTurnCard key={opt.id} markdownText={opt.text} clockStr={formatClockTime({ timestampMs: opt.timestamp })}
          footerExtra={<>, <span>·</span>, <span>已送达会话</span>, </>} />
      ))}

      {props.isRunning && (
        <RunningStatusTurnCard ariaLabel="当前会话运行中" model={props.displayModel} fallbackLabel={props.botDisplayName}
          modelTitle={`模型：${props.displayModel} · 已执行 ${String(props.node.steps)} 步`}
          thinkingEffort={props.displayThinkingEffort} actions={
            <>
              <Tooltip title="查看实时执行轨迹">
                <button type="button" className="jb-running-turn__icon-btn" aria-label="查看实时轨迹" onClick={(ev) => {
                  ev.stopPropagation(); props.onInspectLog({ sessionId: props.node.id, viewMode: 'timeline' });
                }}><ProfileOutlined /></button>
              </Tooltip>
              <Tooltip title="停止生成">
                <button type="button" className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
                  aria-label="停止生成"
                  onClick={(ev) => { ev.stopPropagation(); props.onStopSession({ sessionId: props.node.id }); }}>
                  <span className="jb-running-turn__stop-sq" aria-hidden="true" />
                </button>
              </Tooltip>
            </>
          } />
      )}
    </div>
  );
}

/** 渲染工作区右侧聊天面板底部的可选机器人/模型/思考强度选择器、语音与发送栏。 */
function WorkspaceSessionComposer(props: {
  readonly workspaceId: string; readonly selectedSessionId: string; readonly resolvedBotId: string;
  readonly botDefaultModel: string; readonly displayModel: string; readonly isArchived: boolean;
  readonly baselineTranscriptLen: number;
  readonly onAppendAccepted: (input: {
    readonly sessionId: string; readonly text: string; readonly baselineLen: number;
    readonly responseModel: string; readonly responseThinkingEffort?: ThinkingEffort;
  }) => void;
}): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const bots = useBotStore((s) => s.bots);
  const models = useBotStore((s) => s.models);
  const { startOrForkSession, loadWorkspaceMap, loadWorkspaces } = useWorkspaceStore();

  const [composerText, setComposerText] = useState('');
  const [attachments, setAttachments] = useState<readonly UploadedAttachment[]>([]);
  const [sel, setSel] = useState({ botId: '', botTouched: false, model: '', modelTouched: false });
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lockRef = useRef(false);
  const mountedRef = useRef(true);
  const ctxRef = useRef({ workspaceId: props.workspaceId, sessionId: props.selectedSessionId });
  ctxRef.current = { workspaceId: props.workspaceId, sessionId: props.selectedSessionId };

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    setSel({ botId: '', botTouched: false, model: '', modelTouched: false }); setSendError('');
  }, [props.workspaceId, props.selectedSessionId]);

  const isNew = props.selectedSessionId.length === 0;
  let effectiveBotId = props.resolvedBotId;
  if (isNew && sel.botTouched && sel.botId.trim().length > 0) effectiveBotId = sel.botId.trim();

  let effectiveBotDefaultModel = props.botDefaultModel;
  if (isNew && sel.botTouched) {
    const m = bots.find((it) => it.id === effectiveBotId)?.model.trim() ?? '';
    if (m.length > 0) effectiveBotDefaultModel = m;
  }

  let effectiveModel = sel.model;
  if (!sel.modelTouched) {
    effectiveModel = props.displayModel;
    if (isNew && sel.botTouched) effectiveModel = effectiveBotDefaultModel;
  }
  let resolvedModelForEffort = effectiveModel.trim();
  if (resolvedModelForEffort.length === 0 && !isNew) resolvedModelForEffort = props.displayModel.trim();
  if (resolvedModelForEffort.length === 0) resolvedModelForEffort = effectiveBotDefaultModel.trim();

  const spec = useMemo(
    () => resolveModelReasoningSpec({ models, modelId: resolvedModelForEffort }),
    [models, resolvedModelForEffort],
  );
  const scopeKey = props.workspaceId.trim().length > 0 ? `workspace:${props.workspaceId.trim()}` : '';
  const { thinkingEffort, setThinkingEffort } = useScopedThinkingEffort({
    scopeKey, modelId: resolvedModelForEffort, reasoningLevels: spec.reasoningLevels,
    defaultLevel: spec.defaultReasoningLevel,
  });

  const botOptions = useMemo(() => buildBotSelectOptions({ bots }), [bots]);
  const modelOptions = useMemo(() => buildModelSelectOptions({
    models, preferredModel: effectiveModel, defaultModel: effectiveBotDefaultModel,
    defaultOptionLabel: isNew ? '跟随机器人默认模型' : '跟随当前会话默认模型',
  }), [models, effectiveModel, effectiveBotDefaultModel, isNew]);

  let placeholder = '向当前工作区发起新对话（Enter 发送，Shift+Enter 换行）…';
  if (!isNew) placeholder = '向当前会话继续提问（可切换模型，Enter 发送，Shift+Enter 换行）…';
  if (!isNew && props.isArchived) placeholder = '该会话已归档，恢复后可继续对话';
  const disabled = props.workspaceId.length === 0 || sending || (!isNew && props.isArchived);

  const handleSend = async (): Promise<void> => {
    const cleanText = mergeMessageWithAttachments({ text: composerText, attachments });
    const { workspaceId: reqWsId, selectedSessionId: reqSid } = props;
    if (cleanText.length === 0 || reqWsId.length === 0 || lockRef.current || sending) return;
    if (reqSid.length > 0 && props.isArchived) {
      void antdMsg.warning('已归档会话处于冻结状态，请先恢复或开启新对话'); return;
    }
    lockRef.current = true; setSending(true); setSendError('');
    const chosenModel = effectiveModel.trim();
    const appendModel = chosenModel.length > 0 ? chosenModel : undefined;


    // 1. 按是否已有会话分别执行新建会话或续发消息请求
    let shouldClear = false;
    let appendAccept: Parameters<typeof props.onAppendAccepted>[0] | undefined;
    try {
      if (reqSid.length === 0) {
        const started = await startOrForkSession({
          workspaceId: reqWsId, text: cleanText, kind: 'front', botId: effectiveBotId,
          model: chosenModel, thinkingEffort,
        });
        const stillRoot = ctxRef.current.sessionId.length === 0 || ctxRef.current.sessionId === started.sessionId;
        shouldClear = mountedRef.current && ctxRef.current.workspaceId === reqWsId && stillRoot;
      } else {
        const baselineLen = props.baselineTranscriptLen;
        const res = await appendSessionMessage({
          sessionId: reqSid, text: cleanText, model: appendModel, thinkingEffort,
        });
        const sameCtx = ctxRef.current.workspaceId === reqWsId && ctxRef.current.sessionId === reqSid;
        shouldClear = mountedRef.current && sameCtx;
        appendAccept = {
          sessionId: reqSid, text: cleanText, baselineLen, responseModel: res.model,
          responseThinkingEffort: res.thinkingEffort ?? thinkingEffort,
        };
        logLine({
          tag: 'ACTION', from: 'WorkspaceSessionChatPane', target: 'appendSessionMessage',
          reason: '用户在工作区右侧真多轮聊天区续发消息', detail: `ws=${reqWsId} session=${reqSid} model=${res.model}`,
        });
        void loadWorkspaceMap({ workspaceId: reqWsId, silent: true });
        void loadWorkspaces({ silent: true });
      }
    } catch (err: unknown) {
      const msg = extractErrorMessage({ err, fallback: '发送消息失败，请稍后重试' });
      if (mountedRef.current && ctxRef.current.workspaceId === reqWsId && ctxRef.current.sessionId === reqSid) {
        setSendError(msg);
      }
      void antdMsg.error(msg);
    } finally { lockRef.current = false; if (mountedRef.current) setSending(false); }


    // 2. 请求成功且仍停留在原会话上下文时清空草稿并写入乐观消息气泡
    if (shouldClear) { setComposerText(''); setAttachments([]); }
    if (shouldClear && appendAccept !== undefined) props.onAppendAccepted(appendAccept);
  };

  return (
    <footer className="jb-ws-chat-pane__composer" aria-label="多轮消息输入与模型选择区">
      <div className="jb-ws-composer-inner">
        {sendError.length > 0 && (
          <Alert type="error" showIcon closable message={sendError} onClose={() => setSendError('')}
            className="jb-ws-chat-pane__error-alert" />
        )}
        <ChatComposerPanel
          workspaceId={props.workspaceId} draft={composerText} onChangeDraft={setComposerText}
          attachments={attachments} onChangeAttachments={setAttachments} disabled={disabled} sending={sending}
          autoSize={{ minRows: 2, maxRows: 8 }} placeholder={placeholder} ariaLabel="输入工作区多轮对话消息"
          textAreaRef={(el) => { inputRef.current = el; }}
          voiceSlot={
            <ComposerVoiceDock
              draft={composerText} onChangeDraft={setComposerText} botId={effectiveBotId} disabled={disabled}
            />
          }
          toolbarExtra={
            <>
              {isNew && (
                <Select size="small" className="jb-ws-chat-pane__bot-select" showSearch={{ optionFilterProp: 'label' }}
                  popupMatchSelectWidth={false} disabled={disabled || botOptions.length === 0}
                  value={effectiveBotId.length > 0 ? effectiveBotId : undefined} options={botOptions}
                  placeholder="选择执行 Bot" aria-label="选择执行 Bot" onChange={(v) => {
                    if (typeof v === 'string') setSel((p) => ({ ...p, botId: v, botTouched: true }));
                  }} />
              )}
              <ModelSearchSelect
                size="small" className="jb-ws-chat-pane__model-select" popupMatchSelectWidth={false}
                disabled={disabled} value={effectiveModel} options={modelOptions}
                placeholder="选择本轮执行模型" ariaLabel="选择本轮执行模型"
                onChange={(v) => setSel((p) => ({ ...p, model: v, modelTouched: true }))}
              />
              <ThinkingEffortSelect value={thinkingEffort} reasoningLevels={spec.reasoningLevels}
                defaultLevel={spec.defaultReasoningLevel} disabled={disabled} onChange={setThinkingEffort} />
            </>
          }
          onSubmit={() => void handleSend()}
        />
      </div>
    </footer>
  );
}

//==========================================================
// 3. 工作区右侧多轮对话与会话级思考网主舞台组件
//==========================================================

/** 渲染工作区右侧占满剩余宽屏的真多轮对话与会话级内嵌「思考网」主舞台。 */
export function WorkspaceSessionChatPane(props: WorkspaceSessionChatPaneProps): JSX.Element {
  // 1. 维护视图切换（对话/思考网）、分叉表单开关并接入详情与思考网数据 Hook
  const { message: antdMsg } = App.useApp();
  const [paneView, setPaneView] = useState<'chat' | 'map'>('chat');
  const [selectedDotId, setSelectedDotId] = useState('');
  const [forkBoxOpen, setForkBoxOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const ref = useRef<{
    mounted: boolean; forkTick: number; paneView: 'chat' | 'map'; scrollCtx: string; pendingScrollId: string;
  }>({ mounted: true, forkTick: props.focusForkTick, paneView: 'chat', scrollCtx: '', pendingScrollId: '' });

  const tools = useBotStore((s) => s.tools);
  const patchSession = useWorkspaceStore((s) => s.patchSession);
  const { node } = props;

  const d = useWorkspaceSessionDetail({ workspaceId: props.workspaceId, defaultBotId: props.defaultBotId, node });
  const graph = useThinkingGraphData({ botId: d.resolvedBotId, enabled: paneView === 'map' });
  const { thinkingNodes: tNodes, thinkingChecks: tChecks, loadingThinking, refreshThinkingGraph } = graph;


  // 2. 同步外部树行分叉脉冲与对话流自动滚底吸附行为

  useEffect(() => { ref.current.mounted = true; return () => { ref.current.mounted = false; }; }, []);
  useEffect(() => { setSelectedDotId(''); }, [props.workspaceId, d.resolvedBotId]);

  // 合并处理外部树行分叉脉冲与切工作区/切会话重置：同帧触发分叉与换节点时优先展开分叉框
  useEffect(() => {
    const forkTriggered = props.focusForkTick > 0 && props.focusForkTick !== ref.current.forkTick;
    ref.current.forkTick = props.focusForkTick;
    if (forkTriggered && d.selectedId.length > 0) { setPaneView('chat'); setForkBoxOpen(true); return; }
    setForkBoxOpen(false);
  }, [props.workspaceId, d.selectedId, props.focusForkTick]);

  // 初次打开长会话或从思考网切回对话流时直滚底部；后续仅在贴近底部或新发消息时自动吸附
  useEffect(() => {
    const r = ref.current;
    const ctxKey = `${props.workspaceId}:${d.selectedId}`;
    const switched = r.scrollCtx !== ctxKey;
    const returned = r.paneView === 'map' && paneView === 'chat';
    r.scrollCtx = ctxKey; r.paneView = paneView;
    if ((switched || returned) && d.selectedId.length > 0) r.pendingScrollId = d.selectedId;
    if (paneView !== 'chat' || scrollRef.current === null) return;
    const el = scrollRef.current;
    if (r.pendingScrollId === d.selectedId && d.selectedId.length > 0) {
      if (d.turnItems.length > 0) { el.scrollTop = el.scrollHeight; r.pendingScrollId = ''; return; }
      if (!d.loadingDetail && d.detail?.id === d.selectedId) r.pendingScrollId = '';
    }
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist <= SCROLL_STICKY_THRESHOLD_PX || d.optimisticTurns.length > 0) el.scrollTop = el.scrollHeight;
  }, [
    props.workspaceId, paneView, d.selectedId, d.loadingDetail,
    d.detail, d.turnItems.length, d.optimisticTurns.length, d.isRunning,
  ]);


  // 3. 重命名/归档处理器及思考网选中节点（含虚工具）解析

  const handleRename = async (args: { readonly sessionId: string; readonly nextTitle: string }): Promise<void> => {
    try { await patchSession({ sessionId: args.sessionId, title: args.nextTitle }); void antdMsg.success('已更新会话标题'); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err, fallback: '更新会话标题失败' })); }
  };
  const handleToggleArchive = async (nextArchived: boolean): Promise<void> => {
    if (node === undefined || archiving) return;
    setArchiving(true);
    try {
      await patchSession({ sessionId: node.id, archived: nextArchived });
      void antdMsg.success(nextArchived ? '已归档隐藏，可在左侧勾选「显示已删除」恢复' : '已恢复会话');
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err, fallback: '更新会话状态失败' })); }
    finally { if (ref.current.mounted) setArchiving(false); }
  };

  const selectedThinkingNode = useMemo(
    () => (selectedDotId.length === 0 ? undefined : tNodes.find((it) => it.id === selectedDotId)),
    [tNodes, selectedDotId],
  );
  const selectedVirtualTool = useMemo((): ToolCatalogEntry | undefined => {
    if (selectedThinkingNode !== undefined || !selectedDotId.startsWith('vtool::')) return undefined;
    return tools.find((t) => `vtool::${t.name.trim()}` === selectedDotId);
  }, [selectedThinkingNode, selectedDotId, tools]);
  const hasInspector = selectedThinkingNode !== undefined || selectedVirtualTool !== undefined;

  const handleCopyWorkspaceApi = (): void => {
    if (props.workspaceId.length === 0) return;
    const apiUrl = buildWorkspaceAgentApiUrl(props.workspaceId);
    void copyTextSafe({ text: apiUrl }).then((copied) => {
      if (copied) void antdMsg.success(`已复制工作区会话 API：${apiUrl}`);
      else void antdMsg.warning(`复制失败，请手动复制：${apiUrl}`);
    });
  };

  const viewSegmented = (
    <Segmented size="small" value={paneView} options={[
      { label: '对话 (Chat)', value: 'chat', icon: <MessageOutlined /> },
      { label: '思考网', value: 'map', icon: <DeploymentUnitOutlined /> },
    ]} onChange={(val) => { if (val === 'chat' || val === 'map') setPaneView(val); }} />
  );


  // 4. 渲染新对话顶栏或会话元信息顶栏、思考网画布与多轮消息流+输入栏
  return (
    <main className="jb-chat-stage jb-ws-chat-pane" aria-label="工作区多轮对话与思考网主舞台">
      {node === undefined && (
        <header className="jb-context-bar jb-ws-chat-pane__new-bar">
          <div className="jb-context-bar__bot">
            <FolderOpenOutlined className="jb-icon-cyan-md" />
            <span className="jb-context-bar__bot-name">{props.workspaceTitle}</span>
            {props.workspaceRelPath.length > 0 && (
              <span className="jb-mono-chip" title="工作区相对隔离目录">workspaces/{props.workspaceRelPath}</span>
            )}
          </div>
          <div className="jb-context-bar__switch">{viewSegmented}</div>
          <div className="jb-context-bar__actions">
            {props.runningCount > 0 && (
              <Tag color="processing" className="jb-tag-tight">运行中 {String(props.runningCount)} 路</Tag>
            )}
            <Tooltip title="复制该工作区专属会话 API 地址（供语舱 AI 等外部程序直接粘贴）">
              <Button size="small" icon={<ApiOutlined />} disabled={props.workspaceId.length === 0}
                onClick={handleCopyWorkspaceApi}>复制会话 API</Button>
            </Tooltip>
            <Button size="small" icon={<FolderOutlined />} disabled={props.workspaceId.length === 0}
              onClick={props.onOpenFiles}>工作区文件</Button>
          </div>
        </header>
      )}

      {node !== undefined && (
        <header className="jb-ws-chat-pane__head">
          <SessionMetaHeader node={node} sessionTitle={d.displayTitle} effectiveState={d.effectiveState}
            steps={d.shownSteps} messageCount={d.shownMessageCount} displayModel={d.displayModel}
            displayThinkingEffort={d.displayThinkingEffort} titleRowClassName="jb-ws-chat-pane__title-row"
            inlineAttributionRow onSelectNode={props.onSelectNode} onRenameTitle={handleRename} titleAction={
              <div className="jb-ws-chat-pane__head-right">
                {viewSegmented}
                <span className="jb-mono-chip" title="当前所属工作区">{props.workspaceTitle}</span>
                <Tooltip title="复制该工作区专属会话 API 地址（供语舱 AI 等外部程序直接粘贴）">
                  <Button size="small" icon={<ApiOutlined />} disabled={props.workspaceId.length === 0}
                    onClick={handleCopyWorkspaceApi}>会话 API</Button>
                </Tooltip>
                <Tooltip title="浏览当前工作区文件">
                  <Button size="small" icon={<FolderOutlined />} onClick={props.onOpenFiles}>文件</Button>
                </Tooltip>
                <Button size="small" type="primary" ghost icon={<PlusOutlined />}
                  onClick={() => props.onSelectNode({ sessionId: '' })}>新对话</Button>
              </div>
            } />
          <div className="jb-ws-chat-pane__actions">
            <Button size="small" icon={<ProfileOutlined />}
              onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'timeline' })}>时间轨迹</Button>
            <Button size="small" icon={<TableOutlined />}
              onClick={() => props.onInspectLog({ sessionId: node.id, viewMode: 'matrix' })}>链路矩阵</Button>
            <Button size="small" type={forkBoxOpen ? 'primary' : 'default'} ghost={forkBoxOpen}
              icon={<ForkOutlined />} disabled={d.isArchived}
              onClick={() => { setPaneView('chat'); setForkBoxOpen((p) => !p); }}>从此节点分叉</Button>
            {!d.isArchived && (
              <Button size="small" icon={<DeleteOutlined />} loading={archiving}
                onClick={() => void handleToggleArchive(true)}>删除</Button>
            )}
            {d.isArchived && (
              <Button size="small" type="primary" ghost icon={<RollbackOutlined />} loading={archiving}
                onClick={() => void handleToggleArchive(false)}>恢复</Button>
            )}
            <Button size="small" icon={<MessageOutlined />}
              onClick={() => props.onLocateChat({ sessionId: node.id })}>Bot 对话流</Button>
            {d.isRunning && (
              <Button size="small" danger icon={<StopOutlined />}
                onClick={() => props.onStopSession({ sessionId: node.id })}>停止会话</Button>
            )}
          </div>
          {forkBoxOpen && paneView === 'chat' && (
            <div className="jb-ws-chat-pane__fork-collapse">
              <WorkspaceForkBox key={`${props.workspaceId}:${node.id}`} workspaceId={props.workspaceId}
                defaultBotId={props.defaultBotId} sourceSessionId={node.id} defaultBotGuess={d.resolvedBotId}
                focusTick={props.focusForkTick} isArchived={d.isArchived} onForked={() => setForkBoxOpen(false)} />
            </div>
          )}
        </header>
      )}

      {paneView === 'map' && (
        <div className="jb-kb-stage-main jb-ws-thinking-stage" aria-label="工作区会话级思考网画布">
          <KnowledgeDotCanvas botId={d.resolvedBotId} thinkingNodes={tNodes} tools={tools} checks={tChecks}
            activeSessionId={d.selectedId} selectedDotId={selectedDotId} loading={loadingThinking}
            hasInspector={hasInspector} safeLeftInsetPx={0} onSelectDot={({ nodeId }) => setSelectedDotId(nodeId)}
            onRefresh={() => { refreshThinkingGraph({ silent: false }); void antdMsg.success('已刷新思考网图谱'); }}
            onNodeCreated={({ nodeId }) => { refreshThinkingGraph({ silent: true }); setSelectedDotId(nodeId); }} />
          {hasInspector && (
            <ThinkingNodeInspector botId={d.resolvedBotId} node={selectedThinkingNode} virtualTool={selectedVirtualTool}
              activeSessionId={d.selectedId} allThinkingNodes={tNodes} allChecks={tChecks}
              sessionNodes={props.workspaceNodes} locateLabel="回对话流" onClose={() => setSelectedDotId('')}
              onSelectDot={({ nodeId }) => setSelectedDotId(nodeId)}
              onSelectSession={({ sessionId }) => props.onSelectNode({ sessionId })}
              onLocateChat={({ sessionId }) => {
                setPaneView('chat');
                if (sessionId.length > 0 && sessionId !== d.selectedId) props.onSelectNode({ sessionId });
              }} onGraphMutated={() => refreshThinkingGraph({ silent: true })} />
          )}
        </div>
      )}

      {paneView === 'chat' && (
        <>
          <div ref={scrollRef} className="jb-ws-chat-pane__stream" aria-label="多轮对话消息记录">
            {node !== undefined && (
              <div className="jb-ws-turns-inner">
                <WorkspaceChatTurnList node={node} turnItems={d.turnItems} optimisticTurns={d.optimisticTurns}
                  loadingDetail={d.loadingDetail} detailError={d.detailError} isRunning={d.isRunning}
                  botDisplayName={d.botDisplayName} displayModel={d.displayModel}
                  displayThinkingEffort={d.displayThinkingEffort} onRetryLoadDetail={d.retryLoadDetail}
                  onInspectLog={props.onInspectLog} onStopSession={props.onStopSession} />
              </div>
            )}
          </div>
          <WorkspaceSessionComposer workspaceId={props.workspaceId} selectedSessionId={d.selectedId}
            resolvedBotId={d.resolvedBotId} botDefaultModel={d.botDefaultModel} displayModel={d.displayModel}
            isArchived={d.isArchived} baselineTranscriptLen={d.baselineTranscriptLen}
            onAppendAccepted={d.markAppendAccepted} />
        </>
      )}
    </main>
  );
}
