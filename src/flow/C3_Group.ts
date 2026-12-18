/** C3 · 根据群成员配置选择本机模型、中继或 Webhook。 */
import type { Bus } from '../Bus.ts';
import * as groupRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as inbox from '../plugins/bots/ChannelInbox.ts';
import * as prompt from '../plugins/bots/HarnessPrompt.ts';
import * as relayRoutes from '../plugins/ch_web_api/RelayDelivery.ts';


// ======================================= 派发给群成员并控制互聊轮数 =======================================
/** 每次建群聊路由时绑定该应用的总线和中继通知器。 */
export function createGroupFlow({ bus, notifyRelayWaiters }: {
  bus: Bus;                                                              /** 跨插件调用 */
  notifyRelayWaiters: (input: { readonly workerId: string }) => void;    /** 唤醒等待本轮消息的中继 */
}) {
  const dispatchCount = new Map<string, number>();
  const MAX_DISPATCHES = 64;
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

    const recentMessages = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'listGroupMessages',
      args: [input.room.id], reason: '为群消息派发读取最近发言',
    });
    const relayPrompt = prompt.groupMemberPrompt({ ...input, recentMessages });

    const configSnap = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '群消息派发时读取最新机器人配置以统一支持本地模型/agy_cli/中继/Webhook',
    });
    let dispatched = 0;
    for (const member of targets) {
      const key = input.room.id + ':' + input.sessionId;
      const count = dispatchCount.get(key) ?? 0;
      if (count >= MAX_DISPATCHES) break;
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
        const created = inbox.写入外置中继收件({
          bus, workerId, botId: room.id, channel: 'group', sessionId, text: relayPrompt, metadata: groupMeta,
        });
        if (!created) continue;
        recordUtils.setBoundedMap(dispatchCount, key, count + 1, 2048);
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
      recordUtils.setBoundedMap(dispatchCount, key, count + 1, 2048);
      dispatched += 1;
      setMemberTyping(room.id, memberId, memberName, true, sessionId);
      void (async () => {
        let text = '';
        if (mode === 'bot' && linkedBot) {
          const result = await bus.CallFn({
            from: 'ch_web_api', plugin: 'bots', fn: 'receiveMessage',
            args: [{
              botId: linkedBot.id, channel: 'group', sender: input.senderName,
              mergeKey: [room.id, sessionId, memberId, hop, recordUtils.generateId20()].join(':'),
              scopeKey: 'group:' + room.id, text: relayPrompt, sessionKind: 'work',
            }],
            reason: '群聊调用本机机器人，隔离单聊历史',
          });
          if (result.index < result.count - 1) return;
          const row = await result.turn.runResult;
          if (row.state !== 'failed' && row.state !== 'stopped') text = row.reply.trim();
          if (text.startsWith('Unable to connect')) text = '';
        } else {
          const response = await groupRoomUtils.dispatchWebhookWithProxy({
            url, proxy: hook?.proxy || member.webhookProxy, token: hook?.token || member.webhookToken,
            payload: prompt.groupWebhookPayload({
              ...groupMeta, sessionId, sender: input.senderName, text: input.text, recentMessages,
            }),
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
