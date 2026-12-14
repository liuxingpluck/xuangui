/** C3 · 根据群成员配置选择本机模型、中继或 Webhook。 */
import type { Bus } from '../Bus.ts';
import * as groupRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as relayRoutes from '../plugins/ch_web_api/RelayDelivery.ts';


// ======================================= 群聊上下文 =======================================
/** 群消息广播时携带的最近历史发言条数上限。 */
const RECENT_CONTEXT_LIMIT = 8;
/** 读取指定群聊最近若干条历史发言作为上下文摘要。 */
function readRecentGroupMessages(
  bus: Bus, groupId: string,
): readonly { readonly role: string; readonly sender: string; readonly text: string }[] {
  try {
    const rows = bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'queryAll',
      args: [{
        sql: 'SELECT role, sender, content FROM bot_messages WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?',
        params: [groupId, RECENT_CONTEXT_LIMIT],
      }],
      reason: '读取多 AI 群聊最近几条发言作为广播上下文',
    });
    return [...rows].reverse().map((r) => ({
      role: typeof r.role === 'string' && r.role.length > 0 ? r.role : 'assistant',
      sender: typeof r.sender === 'string' && r.sender.length > 0 ? r.sender : 'user',
      text: (typeof r.content === 'string' ? r.content : '').slice(0, 600),
    }));
  } catch {
    return [];
  }
}


// ======================================= 派发给群成员并控制互聊轮数 =======================================
/** 每次建群聊路由时绑定该应用的总线和中继通知器。 */
export function createGroupFlow({ bus, notifyRelayWaiters }: {
  bus: Bus;                                                              /** 跨插件调用 */
  notifyRelayWaiters: (input: { readonly workerId: string }) => void;    /** 唤醒等待本轮消息的中继 */
}) {
  const setMemberTyping = (
    botId: string, memberId: string, memberName: string, active: boolean, sessionId?: string,
  ): void => {
    if (active) groupRoomUtils.markChatTypingStarted({ botId, memberId, memberName, sessionId });
    else groupRoomUtils.markChatTypingCleared({ botId, memberId, memberName });
  };


  type GroupRoom = NonNullable<ReturnType<typeof groupRoomUtils.normalizeGroupRoom>>;


  /** 将单条群消息向命中的各成员分派（本机模型 / 长轮询 / Webhook）。 */
  const fanOutGroupMessage = async (input: {
    readonly room: GroupRoom;             /** 目标群聊配置 */
    readonly senderName: string;          /** 当前发言人名 */
    readonly excludeMemberId?: string;    /** 需跳过的发言成员 ID */
    readonly text: string;                /** 发言正文 */
    readonly hop: number;                 /** 当前互聊轮次 */
    readonly sessionId: string;           /** 关联会话编号 */
  }): Promise<number> => {
    const targets = groupRoomUtils.resolveTargetMembers({
      room: input.room, text: input.text, excludeMemberId: input.excludeMemberId,
    });
    if (targets.length === 0) return 0;

    const recentMessages = readRecentGroupMessages(bus, input.room.id);
    const recentText = recentMessages.map((m) => `[${m.sender}]: ${m.text}`).join('\n');
    const headerLine = `【多AI群聊 · ${input.room.name} | 第 ${String(input.hop)}/${String(input.room.maxAiHops)} 轮`
      + ` | 发言人：${input.senderName}】`;
    const relayPrompt = [
      headerLine,
      input.text, '',
      recentText.length > 0 ? `--- 近期群聊记录 ---\n${recentText}` : '',
      '--- 群协作规则 ---',
      '1. 如你有新观点、执行结果或对其他 AI 的补充指导，请直接回复；',
      '2. 若无新补充请只回复 [PASS] 保持安静，避免群内刷屏；',
      '3. 如需把讨论收敛到聚焦画布，可调用 focus_set 点亮本群 1~5 张工作卡。',
    ].filter((line) => line.length > 0).join('\n');

    const configSnap = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '群消息派发时读取最新机器人配置以统一支持本地模型/agy_cli/中继/Webhook',
    });
    let dispatched = 0;
    for (const member of targets) {
      const linkedBot = configSnap.bots.find((b) => (
        (member.botId.length > 0 && b.id === member.botId) || b.id === member.id || b.name === member.name
      ));
      const hook = linkedBot?.webhooks?.find((h) => h.enabled && h.url.trim());
      const external = linkedBot?.model.startsWith('external/') ? linkedBot.model.slice(9).trim() : '';
      const worker = linkedBot?.relayWorker?.trim() || external;
      let mode = member.mode;
      if (hook) mode = 'webhook';
      else if (worker) mode = 'relay';
      const { room, sessionId, hop } = input;
      const memberId = member.id;
      const memberName = member.name;
      const groupMeta = {
        groupId: room.id, groupName: room.name, memberId, memberName, hop, maxAiHops: room.maxAiHops,
      };


      // ======================================= 中继投递后等待 D4 回执 =======================================
      if (mode === 'relay') {
        const workerId = worker || member.workerId || memberName;
        relayRoutes.execRelaySql(bus, relayRoutes.SQL_INS_RELAY, [
          workerId, room.id, 'group', sessionId, relayPrompt,
          JSON.stringify(groupMeta), JSON.stringify(['web']), 'pending', '', Date.now(), 0,
        ], '向群聊中继成员投递消息');
        notifyRelayWaiters({ workerId });
        setMemberTyping(room.id, memberId, memberName, true, sessionId);
        dispatched += 1;
        continue;
      }


      // ======================================= 本地模型与 Webhook 并发处理，统一接收回复 =======================================
      const url = hook?.url.trim() || member.webhookUrl;
      if (mode === 'bot' && !linkedBot) continue;
      if (mode === 'webhook' && !url) continue;
      if (mode !== 'bot' && mode !== 'webhook') continue;
      dispatched += 1;
      setMemberTyping(room.id, memberId, memberName, true, sessionId);
      void (async () => {
        let text = '';
        if (mode === 'bot' && linkedBot) {
          const result = await bus.CallFn({
            from: 'ch_web_api', plugin: 'bots', fn: 'receiveMessage',
            args: [{
              botId: linkedBot.id, channel: 'group', sender: input.senderName,
              scopeKey: 'group:' + room.id, text: relayPrompt, sessionKind: 'work',
            }],
            reason: '群聊调用本机机器人，隔离单聊历史',
          });
          const row = await result.turn.runResult;
          if (row.state !== 'failed' && row.state !== 'stopped') text = row.reply.trim();
          if (text.startsWith('Unable to connect')) text = '';
        } else {
          const response = await groupRoomUtils.dispatchWebhookWithProxy({
            url, proxy: hook?.proxy || member.webhookProxy, token: hook?.token || member.webhookToken,
            payload: {
              event: 'group.message', ...groupMeta, sender: input.senderName, text: input.text, recentMessages,
              replyEndpoint: '/api/groups/' + encodeURIComponent(room.id) + '/member-reply',
            },
          });
          if (!response.ok) throw new Error(response.error);
          if (!response.replyText) return; // 对端稍后通过 member-reply 回传，保留输入状态。
          text = response.replyText;
        }
        if (text) await acceptMemberReply({ room, memberId, memberName, text, hop, sessionId });
        else setMemberTyping(room.id, memberId, memberName, false);
      })().catch((err: unknown) => {
        setMemberTyping(room.id, memberId, memberName, false);
        console.warn(`[groups] ${mode} ${memberName} 回复失败：${recordUtils.getErrorMessage(err)}`);
      });
    }
    return dispatched;
  };


  /** 接纳群成员回复：落盘 bot_messages、同步聚焦卡并在未超 maxAiHops 时继续互聊。 */
  const acceptMemberReply = async (input: {
    readonly room: GroupRoom;          /** 所属群聊对象 */
    readonly memberId: string;         /** 成员编号 */
    readonly memberName: string;       /** 成员名称 */
    readonly text: string;             /** 回复正文 */
    readonly hop: number;              /** 当前跳数 */
    readonly sessionId?: string;       /** 可选会话编号 */
    readonly focusCards?: unknown;     /** 可选附带聚焦卡片 */
  }): Promise<{ readonly skipped: boolean; readonly deliveredCount: number; readonly sessionId: string }> => {
    setMemberTyping(input.room.id, input.memberId, input.memberName, false);
    if (groupRoomUtils.isPassReply(input.text)) {
      return { skipped: true, deliveredCount: 0, sessionId: input.sessionId ?? '' };
    }
    const webRes = await relayRoutes.appendWebSessionMessage({
      bus, sessionId: input.sessionId ?? '', botId: input.room.id, sourceChannel: 'group',
      role: 'assistant', text: `**【${input.memberName}】**\n\n${input.text.trim()}`,
    });
    if (Array.isArray(input.focusCards) && input.focusCards.length > 0) {
      const normalized = input.focusCards
        .map((c) => groupRoomUtils.normalizeSingleFocusCard(c, 'ai'))
        .filter((c) => c !== undefined);
      if (normalized.length > 0) {
        groupRoomUtils.applyNextTurnFocus({
          bus, from: 'ch_web_api', botId: input.room.id, nextCards: normalized, turnSessionId: webRes.sessionId,
        });
      }
    }
    let deliveredCount = 0;
    if (input.hop < input.room.maxAiHops) {
      deliveredCount = await fanOutGroupMessage({
        room: input.room, senderName: input.memberName, excludeMemberId: input.memberId,
        text: input.text.trim(), hop: input.hop + 1, sessionId: webRes.sessionId,
      });
    }
    return { skipped: false, deliveredCount, sessionId: webRes.sessionId };
  };
  return { fanOutGroupMessage, acceptMemberReply };
}
