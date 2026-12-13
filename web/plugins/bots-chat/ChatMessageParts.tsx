/**
 * 积木 AI 对话消息渲染、运行态/工具卡与 CLI 命令审核卡片组件模块（ChatMessageParts）：
 * 1. MessageBubble：渲染用户气泡（含 @ 提及微敲键盘动效）、并发运行胶囊、透明助手回复与工具回执；
 * 2. ExecutionModeToggle & PendingApprovalCardsBar：工具执行模式切换与待审核 CLI 命令卡片停靠栏；
 * 3. 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as chatTurnCards from '../../shared/ChatTurnCards.tsx';
import type * as chatStoreMod from '../../stores/ChatStore.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

//==========================================================
// 1. 常量与消息组件属性契约
//==========================================================

/** 存在运行中会话或待审核卡片时的快速轮询间隔（2 秒）。 */
const ACTIVE_APPROVAL_POLL_MS = 2_000;
/** 空闲状态下待审核命令的低频轮询间隔（12 秒）。 */
const IDLE_APPROVAL_POLL_MS = 12_000;
/** 工具执行模式「自动模式」悬停提示文案。 */
const AUTO_MODE_TIP = '当前为自动模式：AI 可直接运行工作区常规 CLI 命令（毁灭性高危系统命令仍强制拦截；点击切回审核确认）';
/** 工具执行模式「审核确认」悬停提示文案。 */
const APPROVE_MODE_TIP = '当前为审核确认模式：AI 运行 CLI/Bash 命令前会弹审核卡片并闪烁任务栏请求允许（点击切换为自动模式）';

/** 单条消息组件属性契约。 */
export interface MessageBubbleProps {
  /** 当前渲染的聊天流消息条目。 */
  readonly entry: types.ChatStreamEntry;
  /** 当前会话归属机器人展示名称。 */
  readonly botName: string;
  /** 是否正被右侧日志检查器选中高亮。 */
  readonly isLogSelected: boolean;
  /** 是否为跨页定位命中的目标消息。 */
  readonly isLocated?: boolean;
  /** 是否处于引用跳转后的瞬时闪烁高亮态。 */
  readonly isJumpHighlighted?: boolean;
  /** 是否存在可跳回的原消息目标。 */
  readonly hasOriginTarget?: boolean;
  /** 针对本条消息的关联回复计数。 */
  readonly replyCount?: number;
  /** 当前正在输入回复的并发成员列表（用于微敲键盘动效）。 */
  readonly activeTypers?: readonly chatStoreMod.ChatTypingMember[];
  /** 是否为会话流中最新一条用户消息。 */
  readonly isLatestUser?: boolean;
  /** 点击引用回复该消息时的回调。 */
  readonly onQuote: (quote: types.QuotedMessageRef) => void;
  /** 点击跳转到被引用原消息的回调。 */
  readonly onJumpToOrigin?: () => void;
  /** 点击跳转到对应回复消息的回调。 */
  readonly onJumpToReply?: () => void;
  /** 点击查看该轮会话详细执行日志的回调。 */
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;
  /** 点击中止正在运行的会话生成任务回调。 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;
}


//==========================================================
// 2. 工具执行模式开关与待审核 CLI 命令卡片栏
//==========================================================

/** 渲染顶栏/输入框的「审核确认 / 自动模式」切换胶囊按钮。 */
export function ExecutionModeToggle(props: {
  readonly mode: apiClient.ExecutionMode; readonly disabled?: boolean;
  readonly onChange: (input: { readonly mode: apiClient.ExecutionMode }) => void;
}): react.JSX.Element {
  const isAuto = props.mode === 'auto';
  const label = isAuto ? '自动模式' : '审核确认';
  const nextMode: apiClient.ExecutionMode = isAuto ? 'approve' : 'auto';
  return (
    <antd.Tooltip title={isAuto ? AUTO_MODE_TIP : APPROVE_MODE_TIP} placement="top">
      <button
        type="button" className="jb-exec-mode-btn" data-mode={props.mode} disabled={props.disabled === true}
        aria-label={`工具执行模式：${label}`} onClick={() => props.onChange({ mode: nextMode })}
      >
        {isAuto && <antdIcons.ThunderboltOutlined />}
        {!isAuto && <antdIcons.SafetyCertificateOutlined />}
        <span>{label}</span></button></antd.Tooltip>);
}

/** 渲染等待用户允许的 CLI/Bash 命令审核卡片停靠条（支持允许、本会话自动放行与拒绝）。 */
export function PendingApprovalCardsBar(props: {
  readonly botId: string; readonly runningCount: number; readonly onSwitchedToAuto?: () => void;
}): react.JSX.Element | null {
  // 1. 维护待审核列表、已提醒集合与防乱序请求序号
  const { message: antdMsg } = antd.App.useApp();
  const [items, setItems] = react.useState<readonly apiClient.ToolApprovalItem[]>([]);
  const [busyId, setBusyId] = react.useState<string>('');
  const seenIdsRef = react.useRef<Set<string>>(new Set());
  const loadSeqRef = react.useRef<number>(0);


  // 2. 按运行态动态切换 2s/12s 轮询拉取待审核卡片并在新增时闪烁任务栏提醒
  const loadApprovals = react.useCallback(async (): Promise<void> => {
    const cleanBotId = props.botId.trim();
    if (cleanBotId.length === 0) { loadSeqRef.current += 1; setItems([]); return; }
    const mySeq = ++loadSeqRef.current;
    try {
      const list = await apiClient.fetchPendingApprovals({ botId: cleanBotId, silent: true });
      if (mySeq !== loadSeqRef.current) return;
      setItems(list);
      const hasNew = list.some((card) => !seenIdsRef.current.has(card.id));
      seenIdsRef.current = new Set(list.map((card) => card.id));
      if (hasNew) domainUtils.triggerNewMessageAttention({ label: '⚡ 待审核命令', forceFlash: true });
    } catch { return; }
  }, [props.botId]);

  react.useEffect(() => {
    loadSeqRef.current += 1; setItems([]); setBusyId(''); seenIdsRef.current.clear();
  }, [props.botId]);

  const hasPending = items.length > 0;
  react.useEffect(() => {
    void loadApprovals();
    let intervalMs = IDLE_APPROVAL_POLL_MS;
    if (props.runningCount > 0 || hasPending) intervalMs = ACTIVE_APPROVAL_POLL_MS;
    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden && props.runningCount === 0) return;
      void loadApprovals();
    }, intervalMs);
    return () => window.clearInterval(timerId);
  }, [loadApprovals, props.runningCount, hasPending]);


  // 3. 提交允许/自动放行/拒绝裁决并渲染待审核卡片停靠栏

  const handleDecide = async (targetId: string, decision: apiClient.ToolApprovalDecision): Promise<void> => {
    if (busyId.length > 0) return;
    setBusyId(targetId);
    try {
      await apiClient.decideToolApproval({ id: targetId, decision });
      setItems((prev) => prev.filter((item) => item.id !== targetId));
      if (decision === 'approve') void antdMsg.success('已允许执行该命令');
      else if (decision === 'approve_all') {
        void antdMsg.success('已允许执行，本会话后续命令自动放行'); props.onSwitchedToAuto?.();
      } else void antdMsg.info('已拒绝执行该命令');
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '提交审核裁决失败' }));
      void loadApprovals();
    } finally { setBusyId((prev) => (prev === targetId ? '' : prev)); }
  };

  if (items.length === 0) return null;
  return (
    <section className="jb-approval-dock" aria-label="待审核 CLI 命令卡片">
      {items.map((card) => {
        const isBusy = busyId === card.id;
        return (
          <article key={card.id} className="jb-approval-card">
            <header className="jb-approval-card__head">
              <span className="jb-approval-card__badge"><antdIcons.CodeOutlined /><span>命令执行审核</span></span>
              <span className="jb-approval-card__cwd" title={`工作区目录：${card.cwd}`}>目录：{card.cwd}</span></header>
            {card.reason.length > 0 && <div className="jb-approval-card__reason">{card.reason}</div>}
            <pre className="jb-approval-card__cmd"><code>{card.command}</code></pre>
            <footer className="jb-approval-card__actions">
              <antd.Button
                type="primary" size="small" icon={<antdIcons.CheckOutlined />} loading={isBusy}
                onClick={() => void handleDecide(card.id, 'approve')}
              >允许执行</antd.Button>
              <antd.Button
                size="small" icon={<antdIcons.ThunderboltOutlined />} disabled={isBusy}
                onClick={() => void handleDecide(card.id, 'approve_all')}
              >本会话自动放行</antd.Button>
              <antd.Button
                size="small" danger icon={<antdIcons.CloseOutlined />} disabled={isBusy}
                onClick={() => void handleDecide(card.id, 'deny')}
              >拒绝</antd.Button></footer></article>);
      })}</section>);
}

//==========================================================
// 3. 单条虚拟流消息气泡组件（含 @ 提及与轨迹按钮）
//==========================================================

/** 提取用户消息开头的连续 `@成员` 标签。 */
function splitLeadingMentions(text: string): { readonly mentions: readonly string[]; readonly restText: string } {
  const mentions: string[] = [];
  let cursor = text;
  const leadingRe = /^@([^\s@，。！？、,.;:：；\n]{1,24})(?:\s+|$)/u;
  while (mentions.length < 6) {
    const m = leadingRe.exec(cursor);
    if (m === null) break;
    if (m[1]) mentions.push(m[1]);
    cursor = cursor.slice(m[0].length);
  }
  return { mentions, restText: cursor };
}

/** 极小敲键盘微动效（三枚交错轻按的迷你键帽）。 */
function MiniKeyTapIcon(): react.JSX.Element {
  const k = <i className="jb-keytap__k" />;
  return <span className="jb-keytap" aria-hidden="true">{k}{k}{k}</span>;
}

/** 关联 20 位并发会话的轨迹直跳按钮。 */
function TraceFootButton(props: {
  readonly sessionId: string; readonly active: boolean;
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;
}): react.JSX.Element | null {
  if (props.sessionId.length === 0) return null;
  return (
    <antd.Tooltip title={`直跳工作区查看会话 ${props.sessionId} 完整执行轨迹`}>
      <button
        type="button" className="jb-turn__foot-btn jb-turn__foot-btn--trace" data-active={props.active}
        onClick={(ev) => { ev.stopPropagation(); props.onInspectLog({ sessionId: props.sessionId }); }}
      ><antdIcons.ProfileOutlined /><span>会话 #{props.sessionId.slice(-8)} · 轨迹</span></button></antd.Tooltip>);
}

/** 渲染单条虚拟流消息（用户气泡 / 迷你运行胶囊 / 透明助手回复 / 工具回执）。 */
export function MessageBubble(props: MessageBubbleProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const { entry } = props;
  const hasSid = entry.sessionId.length > 0;
  const clockStr = commonUtils.formatClockTime({ timestampMs: entry.timestamp });
  const baseCard = {
    traceActive: props.isLogSelected, located: props.isLocated === true,
    jumpHighlighted: props.isJumpHighlighted === true,
  };
  const traceFootBtn = (
    <TraceFootButton sessionId={entry.sessionId} active={props.isLogSelected} onInspectLog={props.onInspectLog} />);


  // 1. 并发运行态迷你胶囊（Spin + 模型名 + 极轻轨迹与停止图标）
  if (entry.role === 'running-turn') {
    const runModel = (entry.sessionModel ?? '').trim();
    let tip = runModel.length > 0 ? `模型：${runModel}` : `${props.botName} 正在运行`;
    if ((entry.steps ?? 0) > 0) tip += ` · 第 ${String(entry.steps)} 步`;
    if (entry.thinkingEffort !== undefined && domainUtils.isConcreteThinkingEffort({ effort: entry.thinkingEffort })) {
      tip += ` · 思考强度：${domainUtils.formatThinkingEffortLabel({ effort: entry.thinkingEffort })}`;
    }
    let actions: react.ReactNode;
    if (hasSid) {
      actions = (
        <>
          <antd.Tooltip title={`查看实时轨迹（会话 #${entry.sessionId.slice(-8)}）`}>
            <button
              type="button" className="jb-running-turn__icon-btn" data-active={props.isLogSelected}
              aria-label="查看实时轨迹"
              onClick={(ev) => { ev.stopPropagation(); props.onInspectLog({ sessionId: entry.sessionId }); }}
            ><antdIcons.ProfileOutlined /></button></antd.Tooltip>
          <antd.Tooltip title="停止生成">
            <button
              type="button" className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
              aria-label="停止生成"
              onClick={(ev) => { ev.stopPropagation(); props.onStopSession({ sessionId: entry.sessionId }); }}
            ><span className="jb-running-turn__stop-sq" aria-hidden="true" /></button></antd.Tooltip></>);
    }
    return (
      <chatTurnCards.RunningStatusTurnCard
        {...baseCard} className="jb-turn jb-turn--assistant" ariaLabel="并发运行中回合"
        model={runModel} fallbackLabel={props.botName} modelTitle={tip}
        thinkingEffort={entry.thinkingEffort} actions={actions}
        quoteLine={(
          <quoteHelper.ReplyOriginQuoteLine
            text={entry.replyToText} jumpable={props.hasOriginTarget === true} onJumpOrigin={props.onJumpToOrigin} />
        )} />);
  }


  // 2. 孤立工具执行回执卡片
  if (entry.role === 'toolResult') {
    return (
      <chatTurnCards.ToolResultTurnCard
        {...baseCard} className="jb-turn jb-turn--assistant" metaExtra={traceFootBtn}
        statusLabel={entry.isError === true ? '工具异常' : '工具返回'}
        callLabel={entry.toolCallId ? `#${entry.toolCallId}` : ''}
        clockStr={clockStr} isError={entry.isError === true} text={entry.text} />);
  }

  const replyTotal = props.replyCount !== undefined && props.replyCount > 0 ? props.replyCount : 0;
  let jumpReplyBtn: react.ReactNode;
  if (replyTotal > 0 && props.onJumpToReply !== undefined) {
    const jumpFn = props.onJumpToReply;
    const jumpLabel = replyTotal > 1 ? `↳ ${String(replyTotal)} 条回复` : '↳ 跳到回复';
    let jumpTip = '点击滚跳定位到对应回复';
    if (replyTotal > 1) jumpTip = `存在 ${String(replyTotal)} 条对应回复，连续点击可循环跳转`;
    jumpReplyBtn = (
      <antd.Tooltip title={jumpTip}>
        <button
          type="button" className="jb-turn__foot-btn jb-turn__foot-btn--jump"
          onClick={(ev) => { ev.stopPropagation(); jumpFn(); }}
        ><span>{jumpLabel}</span></button></antd.Tooltip>);
  }


  // 3. 用户提问气泡（含 @ 提及标签与微敲键盘动效）
  if (entry.role === 'user') {
    const parsedUser = quoteHelper.splitUserQuoteHeader({ text: entry.text });
    const parsedMentions = splitLeadingMentions(parsedUser.bodyText);
    const matchedTypers = (props.activeTypers ?? []).filter((t) => (
      (t.sessionId.length > 0 && entry.sessionId.length > 0 && t.sessionId === entry.sessionId)
      || props.isLatestUser === true
    ));
    const isTyping = (name: string): boolean => {
      const needle = name.trim().toLowerCase();
      return needle.length > 0
        && matchedTypers.some((t) => t.name.trim().toLowerCase() === needle || t.id.trim().toLowerCase() === needle);
    };
    const copyFull = (): void => {
      void commonUtils.copyTextSafe({ text: entry.text }).then((ok) => { if (ok) void antdMsg.success('已复制消息全文'); });
    };
    const quoteUser = (): void => props.onQuote({ id: entry.id, senderLabel: '我', preview: parsedUser.bodyText });

    let mentionHeaderEl: react.ReactNode;
    if (parsedMentions.mentions.length > 0) {
      mentionHeaderEl = (
        <div className="jb-mention-row">
          {parsedMentions.mentions.map((name, idx) => {
            const typingNow = isTyping(name);
            return (
              <span
                key={`${name}-${String(idx)}`} className="jb-mention-tag" data-typing={typingNow}
                title={typingNow ? `${name} 正在敲字处理…` : `@${name}`}
              ><span>@{name}</span>{typingNow && <MiniKeyTapIcon />}</span>);
          })}</div>);
    }

    const unmentioned = matchedTypers.filter((t) => {
      const tn = t.name.trim().toLowerCase();
      const ti = t.id.trim().toLowerCase();
      return !parsedMentions.mentions.some((m) => m.trim().toLowerCase() === tn || m.trim().toLowerCase() === ti);});
    let typingIndicatorEl: react.ReactNode;
    if (unmentioned.length > 0) {
      typingIndicatorEl = (
        <div className="jb-typing-micro" role="status" aria-live="polite">
          <MiniKeyTapIcon /><span>{unmentioned.map((t) => t.name).join('、')} 正在处理…</span></div>);
    }

    return (
      <chatTurnCards.UserTurnCard
        {...baseCard} className="jb-turn jb-turn--user" clockStr={clockStr}
        mentionHeader={mentionHeaderEl} typingIndicator={typingIndicatorEl} markdownText={parsedMentions.restText}
        quoteLine={(
          <quoteHelper.ReplyOriginQuoteLine
            text={parsedUser.quoteText} jumpable={props.hasOriginTarget === true} onJumpOrigin={props.onJumpToOrigin}
          />)}
        wrapBubble={(el) => (
          <quoteHelper.MessageContextMenuWrapper
            canQuote={parsedUser.bodyText.trim().length > 0} canCopy={entry.text.trim().length > 0}
            onQuote={quoteUser} onCopy={copyFull}
          >{el}</quoteHelper.MessageContextMenuWrapper>)}
        footerExtra={(
          <>
            {traceFootBtn}{jumpReplyBtn}
            <antd.Tooltip title="复制消息">
              <button
                type="button" className="jb-turn__foot-btn jb-turn__foot-btn--icon" aria-label="复制消息"
                onClick={(ev) => { ev.stopPropagation(); copyFull(); }}
              ><antdIcons.CopyOutlined /></button></antd.Tooltip></>)} />);
  }


  // 4. 助手回复（透明通透流，仅展示 AI 正文输出）
  const sessionModel = (entry.sessionModel ?? '').trim();
  let statusTagLabel: string | undefined;
  let statusTagColor: string | undefined;
  if (entry.turnState === 'stopped') { statusTagLabel = '已终止'; statusTagColor = 'warning'; }
  else if (entry.turnState === 'failed') { statusTagLabel = '失败'; statusTagColor = 'error'; }
  const hasBody = entry.text.trim().length > 0;
  const copyAssistant = (): void => {
    void commonUtils.copyTextSafe({ text: entry.text }).then((ok) => { if (ok) void antdMsg.success('已复制助手回复'); });
  };
  const quoteAssistant = (): void => props.onQuote({ id: entry.id, senderLabel: props.botName, preview: entry.text });
  let copyBtn: react.ReactNode;
  if (hasBody) {
    copyBtn = (
      <antd.Tooltip title="复制完整回复">
        <button
          type="button" className="jb-turn__foot-btn jb-turn__foot-btn--icon" aria-label="复制助手回复"
          onClick={(ev) => { ev.stopPropagation(); copyAssistant(); }}
        ><antdIcons.CopyOutlined /></button></antd.Tooltip>);
  }
  let footerContent: react.ReactNode;
  if (hasSid || jumpReplyBtn !== undefined) footerContent = <>{traceFootBtn}{jumpReplyBtn}</>;

  return (
    <chatTurnCards.AssistantTurnCard
      {...baseCard} className="jb-turn jb-turn--assistant" botName={props.botName} clockStr={clockStr}
      model={sessionModel} modelTitle={`本次回复使用模型：${sessionModel}`} thinkingEffort={entry.thinkingEffort}
      statusTagLabel={statusTagLabel} statusTagColor={statusTagColor} markdownText={entry.text}
      quoteLine={(
        <quoteHelper.ReplyOriginQuoteLine
          text={entry.replyToText} jumpable={props.hasOriginTarget === true} onJumpOrigin={props.onJumpToOrigin} />)}
      wrapCard={(el) => (
        <quoteHelper.MessageContextMenuWrapper
          canQuote={hasBody} canCopy={hasBody} onQuote={quoteAssistant} onCopy={copyAssistant}
        >{el}</quoteHelper.MessageContextMenuWrapper>)}
      headActions={copyBtn} footerContent={footerContent} />);
}
