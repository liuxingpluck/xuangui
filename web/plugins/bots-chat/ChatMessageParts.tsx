/**
 * 积木 AI 对话消息渲染、运行态/工具卡与 CLI 命令审核卡片组件模块（ChatMessageParts）：
 * 1. MessageBubble：渲染用户气泡（含 @ 提及微敲键盘动效）、并发运行胶囊、透明助手回复与工具回执；
 * 2. ExecutionModeToggle & PendingApprovalCardsBar：工具执行模式切换与待审核 CLI 命令卡片停靠栏。
 */
import {
  CheckOutlined, CloseOutlined, CodeOutlined, CopyOutlined, ProfileOutlined,
  SafetyCertificateOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { App, Button, Tooltip } from 'antd';
import {
  useCallback, useEffect, useRef, useState,
  type JSX, type MouseEvent as ReactMouseEvent, type ReactNode,
} from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import type { ChatTypingMember } from '../../flow.ts';
import {
  AssistantTurnCard, RunningStatusTurnCard, ToolResultTurnCard, UserTurnCard,
} from '../../shared/ChatTurnCards.tsx';
import type { ChatStreamEntry, QuotedMessageRef } from '../../types/Types.ts';
import { copyTextSafe, extractErrorMessage, formatClockTime } from '../../utils/CommonUtils.ts';
import {
  formatThinkingEffortLabel, isConcreteThinkingEffort, triggerNewMessageAttention,
} from '../../utils/DomainUtils.ts';
import {
  MessageContextMenuWrapper, ReplyOriginQuoteLine, splitUserQuoteHeader,
} from './ReplyQuoteHelper.tsx';


// ======================================= 1. 常量与消息组件属性契约 =======================================

const ACTIVE_APPROVAL_POLL_MS = 2_000;
const IDLE_APPROVAL_POLL_MS = 12_000;
const AUTO_MODE_TIP = '当前为自动模式：AI 可直接运行工作区常规 CLI 命令（毁灭性高危系统命令仍强制拦截；点击切回审核确认）';
const APPROVE_MODE_TIP = '当前为审核确认模式：AI 运行 CLI/Bash 命令前会弹审核卡片并闪烁任务栏请求允许（点击切换为自动模式）';

export interface MessageBubbleProps {
  readonly entry: ChatStreamEntry;
  readonly botName: string;
  readonly isLogSelected: boolean;
  readonly isLocated?: boolean;
  readonly isJumpHighlighted?: boolean;
  readonly isTurnFocused?: boolean;
  readonly hasOriginTarget?: boolean;
  readonly replyCount?: number;
  readonly activeTypers?: readonly ChatTypingMember[];
  readonly onQuote: (quote: QuotedMessageRef) => void;
  readonly onFocusTurn?: (entry: ChatStreamEntry) => void;
  readonly onJumpToOrigin?: () => void;
  readonly onJumpToReply?: () => void;
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;
  readonly onJumpDispatcher?: (input: { readonly sessionId: string }) => void;
  readonly onStopSession: (input: { readonly sessionId: string }) => void;
}

const BUBBLE_IGNORE_CLICK_SELECTOR =
  'button, a, input, textarea, pre, code, .jb-choice-card, .jb-canvas-card, .jb-md-img-wrap';

function handleTurnBubbleClick(
  ev: ReactMouseEvent<HTMLDivElement>, entry: ChatStreamEntry, onFocusTurn?: (e: ChatStreamEntry) => void,
): void {
  if (!onFocusTurn) return;
  const sel = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
  if (sel && sel.trim().length > 0) return;
  if (ev.target instanceof Element && ev.target.closest(BUBBLE_IGNORE_CLICK_SELECTOR) !== null) return;
  onFocusTurn(entry);
}


// ======================================= 2. 工具执行模式开关与待审核 CLI 命令卡片栏 =======================================

/** 渲染顶栏/输入框的「审核确认 / 自动模式」切换胶囊按钮。 */
export function ExecutionModeToggle(props: {
  readonly mode: apiClient.ExecutionMode; readonly disabled?: boolean;
  readonly onChange: (input: { readonly mode: apiClient.ExecutionMode }) => void;
}): JSX.Element {
  const isAuto = props.mode === 'auto';
  const label = isAuto ? '自动模式' : '审核确认';
  const nextMode: apiClient.ExecutionMode = isAuto ? 'approve' : 'auto';
  return (
    <Tooltip title={isAuto ? AUTO_MODE_TIP : APPROVE_MODE_TIP} placement="top">
      <button type="button" className="jb-exec-mode-btn" data-mode={props.mode} disabled={props.disabled === true}
        aria-label={`工具执行模式：${label}`} onClick={() => props.onChange({ mode: nextMode })}>
        {isAuto ? <ThunderboltOutlined /> : <SafetyCertificateOutlined />}
        <span>{label}</span>
      </button>
    </Tooltip>
  );
}

/** 渲染等待用户允许的 CLI/Bash 命令审核卡片停靠条（支持允许、本会话自动放行与拒绝）。 */
export function PendingApprovalCardsBar(props: {
  readonly botId: string; readonly runningCount: number;
}): JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const [items, setItems] = useState<readonly apiClient.ToolApprovalItem[]>([]);
  const [busyId, setBusyId] = useState('');
  const seenIdsRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef(0);
  const botRef = useRef(props.botId);
  const runningRef = useRef(props.runningCount);
  runningRef.current = props.runningCount;

  const loadApprovals = useCallback(async (): Promise<void> => {
    const cleanBotId = props.botId.trim();
    if (cleanBotId.length === 0) { loadSeqRef.current += 1; setItems([]); return; }
    const mySeq = ++loadSeqRef.current;
    try {
      const list = await apiClient.fetchPendingApprovals({ botId: cleanBotId, silent: true });
      if (mySeq !== loadSeqRef.current) return;
      setItems(list);
      const hasNew = list.some((card) => !seenIdsRef.current.has(card.id));
      seenIdsRef.current = new Set(list.map((card) => card.id));
      if (hasNew) triggerNewMessageAttention({ label: '⚡ 待审核命令', forceFlash: true });
    } catch { return; }
  }, [props.botId]);

  useEffect(() => {
    botRef.current = props.botId;
    setItems([]);
    setBusyId('');
    seenIdsRef.current.clear();
    let timer: number | undefined;
    let cancelled = false;
    const poll = async (): Promise<void> => {
      if (!document.hidden || runningRef.current > 0) await loadApprovals();
      if (cancelled || botRef.current !== props.botId) return;
      const active = runningRef.current > 0 || seenIdsRef.current.size > 0;
      const delay = active ? ACTIVE_APPROVAL_POLL_MS : IDLE_APPROVAL_POLL_MS;
      timer = window.setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      cancelled = true;
      botRef.current = '';
      loadSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [loadApprovals, props.botId]);

  const handleDecide = async (targetId: string, decision: apiClient.ToolApprovalDecision): Promise<void> => {
    if (busyId.length > 0) return;
    setBusyId(targetId);
    try {
      await apiClient.decideToolApproval({ id: targetId, decision });
      if (botRef.current !== props.botId) return;
      loadSeqRef.current += 1;
      seenIdsRef.current.delete(targetId);
      setItems((prev) => prev.filter((item) => item.id !== targetId));
      if (decision === 'approve') void antdMsg.success('已允许执行该命令');
      else if (decision === 'approve_all') {
        void antdMsg.success('已允许执行，本会话后续命令自动放行');
      } else void antdMsg.info('已拒绝执行该命令');
    } catch (err: unknown) {
      if (botRef.current !== props.botId) return;
      void antdMsg.error(extractErrorMessage({ err, fallback: '提交审核裁决失败' }));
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
              <span className="jb-approval-card__badge"><CodeOutlined /><span>命令执行审核</span></span>
              <span className="jb-approval-card__cwd" title={`工作区目录：${card.cwd}`}>目录：{card.cwd}</span></header>
            {card.reason.length > 0 && <div className="jb-approval-card__reason">{card.reason}</div>}
            <pre className="jb-approval-card__cmd"><code>{card.command}</code></pre>
            <footer className="jb-approval-card__actions">
              <Button type="primary" size="small" icon={<CheckOutlined />} loading={isBusy}
                onClick={() => void handleDecide(card.id, 'approve')}>允许执行</Button>
              <Button size="small" icon={<ThunderboltOutlined />} disabled={isBusy}
                onClick={() => void handleDecide(card.id, 'approve_all')}>本会话自动放行</Button>
              <Button size="small" danger icon={<CloseOutlined />} disabled={isBusy}
                onClick={() => void handleDecide(card.id, 'deny')}>拒绝</Button></footer></article>
        );
      })}</section>
  );
}


// ======================================= 3. 单条虚拟流消息气泡组件（含 @ 提及与轨迹按钮） =======================================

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

function MiniKeyTapIcon(): JSX.Element {
  const k = <i className="jb-keytap__k" />;
  return <span className="jb-keytap" aria-hidden="true">{k}{k}{k}</span>;
}

function TraceFootButton(props: {
  readonly sessionId: string; readonly active: boolean;
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;
}): JSX.Element | null {
  if (props.sessionId.length === 0) return null;
  return (
    <Tooltip title={`直跳工作区查看会话 ${props.sessionId} 完整执行轨迹`}>
      <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--trace" data-active={props.active}
        onClick={(ev) => { ev.stopPropagation(); props.onInspectLog({ sessionId: props.sessionId }); }}>
        <ProfileOutlined /><span>会话 #{props.sessionId.slice(-8)} · 轨迹</span>
      </button>
    </Tooltip>
  );
}

function DispatcherFootButton(props: {
  readonly dispatcherSessionId?: string;
  readonly onJumpDispatcher?: (input: { readonly sessionId: string }) => void;
}): JSX.Element | null {
  const sid = (props.dispatcherSessionId ?? '').trim();
  if (sid.length === 0 || props.onJumpDispatcher === undefined) return null;
  const jumpFn = props.onJumpDispatcher;
  return (
    <Tooltip title={`直跳查看本轮分配总控对话（#${sid.slice(-8)}）`}>
      <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--dispatcher"
        aria-label={`查看分配对话 ${sid}`}
        onClick={(ev) => { ev.stopPropagation(); jumpFn({ sessionId: sid }); }}>
        <span aria-hidden="true">🔀</span><span>分配对话</span>
      </button>
    </Tooltip>
  );
}

/** 渲染单条虚拟流消息（用户气泡 / 迷你运行胶囊 / 透明助手回复 / 工具回执）。 */
export function MessageBubble(props: MessageBubbleProps): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { entry } = props;
  const hasSid = entry.sessionId.length > 0;
  const clockStr = formatClockTime({ timestampMs: entry.timestamp });
  const baseCard = {
    traceActive: props.isLogSelected, located: props.isLocated === true,
    jumpHighlighted: props.isJumpHighlighted === true,
  };
  const traceFootBtn = (
    <TraceFootButton sessionId={entry.sessionId} active={props.isLogSelected} onInspectLog={props.onInspectLog} />
  );
  const dispatcherSid = (entry.dispatcherSessionId ?? '').trim();
  const dispatcherFootBtn = (
    <DispatcherFootButton dispatcherSessionId={dispatcherSid} onJumpDispatcher={props.onJumpDispatcher} />
  );
  const copyText = (okMsg: string): void => {
    void copyTextSafe({ text: entry.text }).then((ok) => { if (ok) void antdMsg.success(okMsg); });
  };

  if (entry.role === 'running-turn') {
    const runModel = (entry.sessionModel ?? '').trim();
    let tip = runModel.length > 0 ? `模型：${runModel}` : `${props.botName} 正在运行`;
    if ((entry.steps ?? 0) > 0) tip += ` · 第 ${String(entry.steps)} 步`;
    if (entry.thinkingEffort !== undefined && isConcreteThinkingEffort({ effort: entry.thinkingEffort })) {
      tip += ` · 思考强度：${formatThinkingEffortLabel({ effort: entry.thinkingEffort })}`;
    }
    let actions: ReactNode;
    if (hasSid) {
      actions = (
        <>
          {dispatcherSid.length > 0 && props.onJumpDispatcher !== undefined && (
            <Tooltip title={`查看分配对话（#${dispatcherSid.slice(-8)}）`}>
              <button type="button" className="jb-running-turn__icon-btn" aria-label="查看分配对话"
                onClick={(ev) => { ev.stopPropagation(); props.onJumpDispatcher?.({ sessionId: dispatcherSid }); }}>
                <span aria-hidden="true">🔀</span></button></Tooltip>)}
          <Tooltip title={`查看实时轨迹（会话 #${entry.sessionId.slice(-8)}）`}>
            <button type="button" className="jb-running-turn__icon-btn" data-active={props.isLogSelected}
              aria-label="查看实时轨迹"
              onClick={(ev) => { ev.stopPropagation(); props.onInspectLog({ sessionId: entry.sessionId }); }}>
              <ProfileOutlined /></button></Tooltip>
          <Tooltip title="停止生成">
            <button type="button" className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
              aria-label="停止生成"
              onClick={(ev) => { ev.stopPropagation(); props.onStopSession({ sessionId: entry.sessionId }); }}>
              <span className="jb-running-turn__stop-sq" aria-hidden="true" /></button></Tooltip></>
      );
    }
    return (
      <RunningStatusTurnCard {...baseCard} className="jb-turn jb-turn--assistant" ariaLabel="并发运行中回合"
        model={runModel} fallbackLabel={props.botName} modelTitle={tip} thinkingEffort={entry.thinkingEffort}
        actions={actions} quoteLine={(
          <ReplyOriginQuoteLine text={entry.replyToText} jumpable={props.hasOriginTarget === true}
            onJumpOrigin={props.onJumpToOrigin} />
        )} />
    );
  }

  if (entry.role === 'toolResult') {
    return (
      <ToolResultTurnCard {...baseCard} className="jb-turn jb-turn--assistant" metaExtra={traceFootBtn}
        statusLabel={entry.isError === true ? '工具异常' : '工具返回'}
        callLabel={entry.toolCallId ? `#${entry.toolCallId}` : ''}
        clockStr={clockStr} isError={entry.isError === true} text={entry.text} />
    );
  }

  const replyTotal = props.replyCount !== undefined && props.replyCount > 0 ? props.replyCount : 0;
  let jumpReplyBtn: ReactNode;
  if (replyTotal > 0 && props.onJumpToReply !== undefined) {
    const jumpFn = props.onJumpToReply;
    const jumpLabel = replyTotal > 1 ? `↳ ${String(replyTotal)} 条回复` : '↳ 跳到回复';
    let jumpTip = '点击滚跳定位到对应回复';
    if (replyTotal > 1) jumpTip = `存在 ${String(replyTotal)} 条对应回复，连续点击可循环跳转`;
    jumpReplyBtn = (
      <Tooltip title={jumpTip}>
        <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--jump"
          onClick={(ev) => { ev.stopPropagation(); jumpFn(); }}><span>{jumpLabel}</span></button>
      </Tooltip>
    );
  }

  let turnFocusBadge: ReactNode;
  if (props.isTurnFocused === true) {
    turnFocusBadge = <div className="jb-turn-focus-badge" role="status">🕰️ 画布正展示此轮</div>;
  }
  let onTurnClick: ((ev: ReactMouseEvent<HTMLDivElement>) => void) | undefined;
  if (props.onFocusTurn) {
    const focusCb = props.onFocusTurn;
    onTurnClick = (ev: ReactMouseEvent<HTMLDivElement>) => handleTurnBubbleClick(ev, entry, focusCb);
  }

  if (entry.role === 'user') {
    const parsedUser = splitUserQuoteHeader({ text: entry.text });
    const parsedMentions = splitLeadingMentions(parsedUser.bodyText);
    const matchedTypers = props.activeTypers ?? [];
    const isTyping = (name: string): boolean => {
      const needle = name.trim().toLowerCase();
      return needle.length > 0
        && matchedTypers.some((t) => t.name.trim().toLowerCase() === needle || t.id.trim().toLowerCase() === needle);
    };
    const copyFull = (): void => copyText('已复制消息全文');
    const quoteUser = (): void => props.onQuote({ id: entry.id, senderLabel: '我', preview: parsedUser.bodyText });

    let mentionHeaderEl: ReactNode;
    if (parsedMentions.mentions.length > 0) {
      mentionHeaderEl = (
        <div className="jb-mention-row">
          {parsedMentions.mentions.map((name, idx) => {
            const typingNow = isTyping(name);
            return (
              <span key={`${name}-${String(idx)}`} className="jb-mention-tag" data-typing={typingNow}
                title={typingNow ? `${name} 正在敲字处理…` : `@${name}`}>
                <span>@{name}</span><MiniKeyTapIcon /></span>
            );
          })}</div>
      );
    }
    const unmentioned = matchedTypers.filter((t) => {
      const tn = t.name.trim().toLowerCase(); const ti = t.id.trim().toLowerCase();
      return !parsedMentions.mentions.some((m) => m.trim().toLowerCase() === tn || m.trim().toLowerCase() === ti);
    });
    const typingIndicatorEl = (
      <div className="jb-typing-micro" role="status" aria-live="polite" data-visible={unmentioned.length > 0}>
        {unmentioned.length > 0 && (
          <><MiniKeyTapIcon /><span>{unmentioned.map((t) => t.name).join('、')} 正在处理…</span></>)}
      </div>
    );
    return (
      <UserTurnCard {...baseCard} turnFocused={props.isTurnFocused === true} onTurnClick={onTurnClick}
        turnFocusBadge={turnFocusBadge} className="jb-turn jb-turn--user" clockStr={clockStr}
        mentionHeader={mentionHeaderEl} typingIndicator={typingIndicatorEl} markdownText={parsedMentions.restText}
        quoteLine={<ReplyOriginQuoteLine text={parsedUser.quoteText} jumpable={props.hasOriginTarget === true}
          onJumpOrigin={props.onJumpToOrigin} />}
        wrapBubble={(el) => (
          <MessageContextMenuWrapper canQuote={parsedUser.bodyText.trim().length > 0}
            canCopy={entry.text.trim().length > 0} onQuote={quoteUser} onCopy={copyFull}>
            {el}</MessageContextMenuWrapper>)}
        footerExtra={(
          <>
            {traceFootBtn}{dispatcherFootBtn}{jumpReplyBtn}
            <Tooltip title="复制消息">
              <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--icon" aria-label="复制消息"
                onClick={(ev) => { ev.stopPropagation(); copyFull(); }}><CopyOutlined /></button></Tooltip></>)} />
    );
  }
  const sessionModel = (entry.sessionModel ?? '').trim();
  let statusTagLabel: string | undefined; let statusTagColor: string | undefined;
  if (entry.turnState === 'stopped') { statusTagLabel = '已终止'; statusTagColor = 'warning'; }
  else if (entry.turnState === 'failed') { statusTagLabel = '失败'; statusTagColor = 'error'; }
  const hasBody = entry.text.trim().length > 0;
  const copyAssistant = (): void => copyText('已复制助手回复');
  const quoteAssistant = (): void => props.onQuote({ id: entry.id, senderLabel: props.botName, preview: entry.text });
  let copyBtn: ReactNode;
  if (hasBody) {
    copyBtn = (
      <Tooltip title="复制完整回复">
        <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--icon" aria-label="复制助手回复"
          onClick={(ev) => { ev.stopPropagation(); copyAssistant(); }}><CopyOutlined /></button></Tooltip>
    );
  }
  let footerContent: ReactNode;
  if (hasSid || dispatcherSid.length > 0 || jumpReplyBtn !== undefined) {
    footerContent = <>{traceFootBtn}{dispatcherFootBtn}{jumpReplyBtn}</>;
  }
  return (
    <AssistantTurnCard {...baseCard} turnFocused={props.isTurnFocused === true} onTurnClick={onTurnClick}
      turnFocusBadge={turnFocusBadge} className="jb-turn jb-turn--assistant" botName={props.botName}
      clockStr={clockStr} model={sessionModel} modelTitle={`本次回复使用模型：${sessionModel}`}
      thinkingEffort={entry.thinkingEffort} statusTagLabel={statusTagLabel} statusTagColor={statusTagColor}
      markdownText={entry.text}
      quoteLine={<ReplyOriginQuoteLine text={entry.replyToText} jumpable={props.hasOriginTarget === true}
        onJumpOrigin={props.onJumpToOrigin} />}
      wrapCard={(el) => (
        <MessageContextMenuWrapper canQuote={hasBody} canCopy={hasBody}
          onQuote={quoteAssistant} onCopy={copyAssistant}>{el}</MessageContextMenuWrapper>)}
      headActions={copyBtn} footerContent={footerContent} />
  );
}
