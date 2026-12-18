/** D4 · 处理外置中继回复，记录投递结果。 */
import type { Bus } from '../Bus.ts';
import * as groupRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import type { HttpAuthContext } from '../plugins/ch_web_api/HttpCore.ts';
import {
  type GroupReplyHandler, appendWebSessionMessage, claimRelay, normalizeChannels, saveDelivery, sendFeishuReply,
} from '../plugins/ch_web_api/RelayDelivery.ts';


interface Delivery {
  bus: Bus;                                 /** 跨插件调用 */
  auth: HttpAuthContext;                    /** 已核验的调用主体 */
  body: Record<string, unknown>;            /** 请求体 */
  id: number;                               /** 原消息编号 */
  text: string;                             /** 回复正文 */
  rawFiles: Record<string, unknown>[];      /** 回复附件 */
  groupReplyHandler?: GroupReplyHandler;    /** 群聊回复入口 */
}


// ======================================= 群聊回执交给 C3，其余按指定渠道逐一送达 =======================================

/** 两个回写入口从同一处抢占投递权，重试保留成功渠道。 */
export async function deliverReply(input: Delivery) {
  const { bus, auth, body, id, text, groupReplyHandler } = input;
  const claim = claimRelay(bus, auth, id);
  const { record, groupMeta, results } = claim;
  const botId = String(record.botId);
  const workerId = String(record.workerId);
  const isAdmin = auth.role === 'boss_admin';
  let sessionId = String(record.sessionId);
  if (isAdmin && record.sourceChannel !== 'group') {
    sessionId = recordUtils.readTextWithFallback({
      record: body, keys: ['sessionId', 'session_id'], fallback: sessionId,
    });
  }
  const progress = { bus, id, claim, sessionId, text };
  try {
    groupRoomUtils.markChatTypingCleared({ botId, memberId: workerId, memberName: workerId });
    if (record.sourceChannel === 'group' && groupMeta.groupId) {
      if (!groupReplyHandler) throw new Error('群聊回复入口未就绪');
      const groupRes = await groupReplyHandler({ groupMeta, sessionId, text });
      results.set('group', { channel: 'group', ok: true, ...groupRes });
      const repliedAt = saveDelivery({ ...progress, state: 'replied' });
      return {
        ok: true, group: true, ...groupRes, message: { ...record, state: 'replied', replyText: text, repliedAt },
      };
    }
    let channels = normalizeChannels(body.channels);
    if (!channels.length) channels = normalizeChannels(record.defaultChannels);
    if (!channels.length) channels = ['web'];
    channels = [...new Set([...results.keys(), ...channels])];
    for (const channel of channels) {
      if (results.get(channel)?.ok) continue;
      const result = await deliverChannel(input, record, channel, progress.sessionId);
      results.set(channel, result);
      if (typeof result.sessionId === 'string') progress.sessionId = result.sessionId;
      saveDelivery({ ...progress, state: 'delivering' });
    }
    const channelResults = [...results.values()];
    if (channelResults.some((result) => result.ok !== true)) {
      saveDelivery({ ...progress, state: 'failed' });
      return { ok: false, error: '中继未全部送达', channels, channelResults };
    }
    const repliedAt = saveDelivery({ ...progress, state: 'replied' });
    return {
      ok: true, channels, channelResults,
      message: { ...record, sessionId: progress.sessionId, state: 'replied', replyText: text, repliedAt },
    };
  } catch {
    if (record.sourceChannel === 'group' && !results.has('group')) {
      results.set('group', { channel: 'group', ok: false });
    }
    saveDelivery({ ...progress, state: 'failed' });
    return { ok: false, error: '中继投递失败', channelResults: [...results.values()] };
  }
}

async function deliverChannel(
  input: Delivery, record: Record<string, unknown>, channel: string, sessionId: string,
): Promise<Record<string, unknown>> {
  const { auth, bus, text, rawFiles, body } = input;
  const botId = String(record.botId);
  try {
    if (channel === 'feishu') {
      const isAdmin = auth.role === 'boss_admin';
      const feishuTarget = isAdmin ? recordUtils.toPlainObject(body.feishuTarget) : {};
      return await sendFeishuReply({
        bus, text, botId, files: rawFiles, storedMeta: record.feishuMeta, feishuTarget, allowTrustedLocalPath: isAdmin,
      });
    }
    if (channel !== 'web') return { channel, ok: false, error: '暂不支持该回复渠道' };
    const summary = rawFiles.map((file) => recordUtils.readStringField({
      record: file, keys: ['fileName', 'file_name', 'filePath', 'path'],
    }) || '附件').join('、');
    const webText = summary ? (text + '\n[附件: ' + summary + ']').trim() : text;
    const result = await appendWebSessionMessage({
      bus, sessionId, botId, sourceChannel: String(record.sourceChannel), role: 'assistant', text: webText,
    });
    return { channel, ok: true, ...result };
  } catch {
    return { channel, ok: false, error: '渠道投递失败' };
  }
}
