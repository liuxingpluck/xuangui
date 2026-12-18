/** 只将服务端历史和完成的会话转换为页面条目。请求和状态变化由 flow/B1_Chat 管理。 */
import type * as types from '../types/Types.ts';
import * as domainUtils from './DomainUtils.ts';


/** 将后端连续聊天记录转换为 Virtuoso 消息流条目与运行中并发回合元数据。 */
export function buildEntriesFromBotMessages({ messages, botId, botName }: {
  messages: readonly types.BotChatMessage[];    /** 服务端历史 */
  botId: string;                                /** 机器人标识 */
  botName: string;                              /** 展示名称 */
}): {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
} {
  // 1. 顺序扫描历史消息，聚合每个并发会话的最新状态、提问预览与消息位置
  const out: types.ChatStreamEntry[] = [];
  const lastIdxBySid = new Map<string, number>();
  const lastPromptBySid = new Map<string, string>();
  const countBySid = new Map<string, number>();
  const lastRoleBySid = new Map<string, string>();
  const infoBySid = new Map<string, {
    readonly state?: types.SessionState; readonly steps?: number; readonly model?: string;
    readonly thinkingEffort?: types.ThinkingEffort; readonly updatedAt: number;
    readonly dispatcherSessionId?: string; readonly topicTitle?: string; readonly sessionRole?: string;
  }>();

  for (const msg of messages) {
    const sid = msg.sessionId;
    let effort = msg.thinkingEffort;
    let dispSid = msg.dispatcherSessionId?.trim() || undefined;
    let topicTitle = msg.topicTitle?.trim() || undefined;
    let sessionRole = msg.sessionRole?.trim() || undefined;
    if (sid) {
      countBySid.set(sid, (countBySid.get(sid) ?? 0) + 1);
      lastRoleBySid.set(sid, msg.role);
      const prev = infoBySid.get(sid);
      effort = effort ?? prev?.thinkingEffort;
      dispSid = dispSid ?? prev?.dispatcherSessionId;
      topicTitle = topicTitle ?? prev?.topicTitle;
      sessionRole = sessionRole ?? prev?.sessionRole;
      infoBySid.set(sid, {
        state: msg.sessionState, steps: msg.sessionSteps, model: msg.sessionModel,
        thinkingEffort: effort, updatedAt: msg.createdAt,
        dispatcherSessionId: dispSid, topicTitle, sessionRole,
      });
    }
    const isUser = msg.role === 'user';
    if (isUser && sid && msg.content.trim()) lastPromptBySid.set(sid, msg.content);
    let role: types.ChatStreamRole = 'assistant';
    if (isUser) role = 'user';
    else if (msg.role === 'toolResult') role = 'toolResult';
    const originPrompt = role === 'assistant' && sid ? lastPromptBySid.get(sid)?.trim() : undefined;
    out.push({
      id: msg.id, sessionId: sid, role, text: msg.content, timestamp: msg.createdAt,
      toolCalls: isUser ? undefined : msg.toolCalls, toolCallId: isUser ? undefined : msg.toolCallId,
      isError: isUser ? undefined : msg.isError, replyToText: originPrompt || undefined,
      turnState: msg.sessionState, steps: msg.sessionSteps, sessionModel: msg.sessionModel,
      thinkingEffort: effort, channel: msg.channel, sender: msg.sender,
      dispatcherSessionId: dispSid, topicTitle, sessionRole,
    });
    if (sid) lastIdxBySid.set(sid, out.length - 1);
  }


  // 2. 为运行中会话生成底部动态占位条，并为已停止/失败的无回复提问补齐状态尾卡
  const runningTurns: Record<string, types.RunningTurnMeta> = {};
  const runningEntries: types.ChatStreamEntry[] = [];
  const tailByIdx = new Map<number, types.ChatStreamEntry>();
  for (const [sid, info] of infoBySid.entries()) {
    const promptText = lastPromptBySid.get(sid) ?? '';
    if (info.state === 'running') {
      const entryId = `run-${sid}`;
      const steps = info.steps ?? 0;
      const model = info.model ?? '';
      runningEntries.push({
        id: entryId, sessionId: sid, role: 'running-turn', text: '', timestamp: info.updatedAt,
        replyToText: promptText, turnState: 'running', steps, sessionModel: model, thinkingEffort: info.thinkingEffort,
        dispatcherSessionId: info.dispatcherSessionId, topicTitle: info.topicTitle, sessionRole: info.sessionRole,
      });
      runningTurns[sid] = {
        sessionId: sid, botId, botName, model, thinkingEffort: info.thinkingEffort, state: 'running', steps,
        liveReplyPreview: '', promptText, entryId, baseTranscriptLen: countBySid.get(sid) ?? 0,
        startedAt: info.updatedAt,
      };
      continue;
    }
    const isTerminalUserTail = (info.state === 'stopped' || info.state === 'failed')
      && lastRoleBySid.get(sid) === 'user';
    if (!isTerminalUserTail) continue;
    const tailText = info.state === 'failed' ? '执行失败' : '已停止生成';
    const card: types.ChatStreamEntry = {
      id: `${sid}-tail-status`, sessionId: sid, role: 'assistant',
      text: tailText, timestamp: info.updatedAt, replyToText: promptText,
      turnState: info.state, steps: info.steps, sessionModel: info.model, thinkingEffort: info.thinkingEffort,
      isError: info.state === 'failed',
      dispatcherSessionId: info.dispatcherSessionId, topicTitle: info.topicTitle, sessionRole: info.sessionRole,
    };
    const anchor = lastIdxBySid.get(sid);
    if (anchor !== undefined) tailByIdx.set(anchor, card);
    else runningEntries.push(card);
  }


  // 3. 合并基础流、状态尾卡与运行占位条，并完成工具调用与返回结果配对
  const finalOut: types.ChatStreamEntry[] = [];
  out.forEach((row, i) => {
    finalOut.push(row);
    const tail = tailByIdx.get(i);
    if (tail) finalOut.push(tail);
  });
  finalOut.push(...runningEntries);
  return { entries: domainUtils.pairSessionTools({ entries: finalOut }), runningTurns };
}


// ======================================= 替换完成的会话 =======================================
/** 从终态会话详情截取本轮新增消息并替换运行占位条目。 */
export function finalizeRunningEntry({ entries, meta, detail }: {
  entries: readonly types.ChatStreamEntry[];    /** 当前时间线 */
  meta: types.RunningTurnMeta;                  /** 等待替换的回合 */
  detail: types.SessionDetail;                  /** 最终会话详情 */
}): readonly types.ChatStreamEntry[] {
  const { entryId: runEntryId, promptText, baseTranscriptLen: baseLen } = meta;
  const anchor = entries.find((i) => i.id === runEntryId);
  if (!anchor) return entries;
  const resolvedEffort = detail.thinkingEffort ?? anchor.thinkingEffort;
  const rawMetaDisp = detail.meta.dispatcherSessionId;
  let metaDisp: string | undefined;
  if (typeof rawMetaDisp === 'string' && rawMetaDisp.trim().length > 0) metaDisp = rawMetaDisp.trim();
  const resolvedDisp = metaDisp ?? anchor.dispatcherSessionId;
  const replacement: types.ChatStreamEntry[] = [];
  let skippedOwnUser = false;
  detail.transcript.slice(baseLen).forEach((msg, idx) => {
    if (msg.role === 'user' && !skippedOwnUser) { skippedOwnUser = true; return; }
    let replyOrigin: string | undefined;
    if (msg.role === 'assistant' && promptText.trim()) replyOrigin = promptText;
    replacement.push({
      id: `${runEntryId}-done-${String(idx)}-${String(msg.timestamp)}`, sessionId: detail.id, role: msg.role,
      text: msg.text, timestamp: msg.timestamp, toolCalls: msg.toolCalls, toolCallId: msg.toolCallId,
      isError: msg.isError, replyToText: replyOrigin, turnState: detail.state, steps: detail.steps,
      sessionModel: detail.model, thinkingEffort: msg.thinkingEffort ?? resolvedEffort,
      dispatcherSessionId: resolvedDisp, topicTitle: anchor.topicTitle, sessionRole: anchor.sessionRole,
    });
  });
  if (replacement.length === 0) {
    let fallbackText = detail.reply.trim();
    if (!fallbackText && detail.state === 'stopped') fallbackText = '已由用户手动终止生成';
    else if (!fallbackText && detail.state === 'failed') fallbackText = '本轮对话执行失败';
    else if (!fallbackText) fallbackText = '正在思考中…';
    replacement.push({
      id: `${runEntryId}-final`, sessionId: detail.id, role: 'assistant', text: fallbackText,
      timestamp: detail.updatedAt, replyToText: promptText, turnState: detail.state, steps: detail.steps,
      sessionModel: detail.model, thinkingEffort: resolvedEffort, isError: detail.state === 'failed',
      dispatcherSessionId: resolvedDisp, topicTitle: anchor.topicTitle, sessionRole: anchor.sessionRole,
    });
  }
  const nextEntries = entries.flatMap((item) => item === anchor ? replacement : [item]);
  return domainUtils.pairSessionTools({ entries: nextEntries });
}
