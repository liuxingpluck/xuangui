/** D2 · 连接和协议由飞书插件实现，收件、分派和回复在这里。 */
import type { Bus } from '../Bus.ts';
import * as tracer from '../trace/Tracer.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as rt from '../plugins/ch_feishu/ClientRuntime.ts';
import type * as dedupeStore from '../plugins/ch_feishu/DedupeStore.ts';


// ======================================= 飞书入站与回复 =======================================
// 同一次运行可能收到多个跨秒批次，只允许最后一个批次回复。新一轮会有新的 Promise。
interface PendingReaction {
  entry: rt.FeishuAppRuntimeEntry;    /** 飞书应用 */
  chatId: string;                     /** 聊天编号 */
  reactionId: string;                 /** 表情编号 */
  expiresAt: number;                  /** 最晚等待时间 */
}

const replyOwners = new WeakMap<Promise<unknown>, string>();


/** 预投递失败可释放去重键，已投递的消息不重复执行。 */
export async function handleInboundEvent({ bus, entry, event, config, runtime, dedupe, pending }: {
  bus: Bus;                                                                                         /** 跨插件调用 */
  entry: rt.FeishuAppRuntimeEntry;                                                                  /** 飞书应用实例 */
  event: unknown;                                                                                   /** 原始事件 */
  config: rt.FeishuConfig;                                                                          /** 当前配置 */
  runtime: rt.FeishuClientRuntime;                                                                  /** 飞书客户端 */
  dedupe: dedupeStore.FeishuDedupeStore;                                                            /** 消息去重记录 */
  pending: Map<string, PendingReaction>;                                                            /** 等待外部回复的表情 */
}): Promise<void> {
  const secrets = config.apps.map((item) => item.appSecret);
  let claimed = false;
  let delivered = false;
  let reactionId = '';
  let msgId = '';

  try {
    // ======================================= 识别机器人并核验白名单 =======================================
    const liveAppCfg = bus.ReadVal({
      from: 'ch_feishu', plugin: 'resources', key: 'config', reason: '读取最新机器人配置以按 feishu_open_ids 精准分流入站飞书消息',
    });
    const botInfo = bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'pickBot', args: [entry.app.botId],
      reason: '读取目标机器人展示名称用于群聊 @ 过滤',
    });
    const botName = botInfo?.name ?? '';

    const parsed = rt.parseInboundEvent({
      event, appConfig: entry.app, ownerOpenIds: config.ownerOpenIds,
      botOpenId: entry.botOpenId, botName, bots: liveAppCfg.bots,
    });
    msgId = parsed.messageId;
    if (!parsed.accepted) {
      const noListConfigured = config.ownerOpenIds.length === 0
        && entry.app.allowedOpenIds.length === 0 && entry.app.allowAllUsers !== true;
      if (parsed.reason === 'not_allowed' && noListConfigured) {
        console.warn(
          `[ch_feishu] 拒绝入站消息：owner_open_ids 与 allowed_open_ids 均为空且未开启 allow_all_users `
          + `app=${entry.appIdPrefix} chat=${parsed.chatId}`,
        );
      } else if (parsed.reason === 'not_allowed') {
        console.warn(`[ch_feishu] 拒绝非白名单用户 app=${entry.appIdPrefix} chat=${parsed.chatId}`);
      }
      return;
    }


    // ======================================= 去重、标记输入中、读取附件 =======================================
    claimed = dedupe.tryClaim({ messageId: parsed.messageId, appId: entry.app.appId, chatId: parsed.chatId });
    if (!claimed) return;
    entry.processedCount += 1;
    reactionId = await runtime.addTypingReaction({ entry, messageId: parsed.messageId });

    const targetBotId = parsed.boundBotId ?? entry.app.botId;
    const resolved = await rt.resolveInboundContent({
      client: entry.client, bus, botId: targetBotId, parsed,
      botOpenId: entry.botOpenId, botName, secrets,
    });
    if (resolved.text.length === 0) return;


    // ======================================= 交给 B1 合并消息 =======================================
    const senderTag = parsed.senderOpenId.length > 0 ? parsed.senderOpenId : parsed.chatId;
    const metadata = {
      appId: entry.app.appId, appIdPrefix: entry.appIdPrefix, chatId: parsed.chatId, chatType: parsed.chatType,
      messageId: parsed.messageId, parentId: parsed.parentId, senderOpenId: parsed.senderOpenId,
      isOwner: parsed.isOwner, attachments: resolved.attachments,
    };
    const sourceLocation = tracer.ResolveEntryLocation('FEISHU im.message.receive_v1');
    const outcome = await bus.CallFn({
      from: 'ch_feishu', plugin: 'bots', fn: 'receiveMessage',
      args: [{
        channel: 'feishu', botId: targetBotId, sender: senderTag, text: resolved.text,
        scopeKey: parsed.scopeKey, mergeKey: parsed.mergeKey, metadata,
        entryTrace: {
          channel: 'feishu', endpoint: 'FEISHU im.message.receive_v1', handler: 'ChFeishu.handleInboundEvent',
          sourceLocation, callChain: ['ch_feishu.handleInboundEvent', 'bots.receiveMessage'],
        },
      }],
      reason: '飞书入站消息经 bots.receiveMessage 1 秒合并后开跑会话',
    });
    delivered = true;


    // ======================================= 只回复合并窗口中的最后一条 =======================================
    if (outcome.index < outcome.count - 1) return;
    const { runResult, control } = outcome.turn;
    replyOwners.set(runResult, parsed.messageId);
    const finalRow = await runResult;
    if (replyOwners.get(runResult) !== parsed.messageId) return;
    if (entry.client === undefined) return;
    let replyText = '';
    if (control) replyText = '已停止当前任务';
    else if (finalRow.state === 'done' && finalRow.reply.trim().length > 0) replyText = finalRow.reply.trim();
    else if (finalRow.state === 'failed' && parsed.chatType === 'p2p') {
      replyText = '处理消息时遇到服务内部异常，请稍后重试。';
    }
    if (replyText.length === 0) {
      if (finalRow.state === 'running' && finalRow.meta.relayWorker && reactionId && msgId) {
        pending.set(msgId, { entry, chatId: parsed.chatId, reactionId, expiresAt: Date.now() + 30 * 60_000 });
        reactionId = '';
      }
      return;
    }
    await rt.sendReply({
      client: entry.client, chatId: parsed.chatId, text: replyText, replyToMessageId: parsed.messageId,
    });
  } catch (err) {
    // ======================================= 投递前失败才允许重推 =======================================
    const safeMsg = rt.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
    console.error(`[ch_feishu] 处理入站消息失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeMsg}`);
    if (claimed && !delivered && msgId.length > 0) {
      try { dedupe.releaseClaim({ appId: entry.app.appId, messageId: msgId }); }
      catch (releaseErr) {
        const safeRel = rt.sanitizeSecretText({ text: recordUtils.getErrorMessage(releaseErr), secrets });
        console.warn(`[ch_feishu] 释放去重键失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeRel}`);
      }
    }
  } finally {
    if (reactionId.length > 0 && msgId.length > 0) {
      try { await runtime.deleteTypingReaction({ entry, messageId: msgId, reactionId }); }
      catch { /* 忽略撤回表情偶发异常 */ }
    }
  }
}
