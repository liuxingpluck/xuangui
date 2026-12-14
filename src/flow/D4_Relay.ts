/** D4 · 处理外置中继回复，记录投递结果。 */
import type { Bus } from '../Bus.ts';
import * as groupRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import {
  type GroupReplyHandler, execRelaySql, appendWebSessionMessage, normalizeChannels, parseRelayRow, sendFeishuReply,
} from '../plugins/ch_web_api/RelayDelivery.ts';


// ======================================= 群聊回执交给 C3，其余按指定渠道逐一送达 =======================================
/** 按消息原始渠道投递，群聊回复进入下一轮派发。 */
export async function deliverReply({ bus, row, body, id, text, rawFiles, groupReplyHandler }: {
  bus: Bus;                                 /** 跨插件调用 */
  row: Record<string, unknown>;             /** 原始中继记录 */
  body: Record<string, unknown>;            /** 已校验的请求体 */
  id: number;                               /** 消息编号 */
  text: string;                             /** 消息正文 */
  rawFiles: Record<string, unknown>[];      /** 回复附件 */
  groupReplyHandler?: GroupReplyHandler;    /** 群聊回复入口 */
}) {
  const record = parseRelayRow(row);
  groupRoomUtils.markChatTypingCleared({
    botId: String(record.botId), memberId: String(record.workerId), memberName: String(record.workerId),
  });


  // 2. 若源自多 AI 群聊，转交群聊回调落盘署名并推进下一轮互聊
  if (
    String(record.sourceChannel) === 'group' && groupReplyHandler !== undefined
    && typeof row.feishu_meta_json === 'string' && row.feishu_meta_json.trim().length > 0
  ) {
    let groupMeta: Record<string, unknown>;
    try {
      groupMeta = recordUtils.toPlainObject(JSON.parse(row.feishu_meta_json) as unknown);
    } catch {
      groupMeta = {};
    }
    if (recordUtils.readStringField({ record: groupMeta, keys: ['groupId'] }).length > 0) {
      const groupRes = await groupReplyHandler({ groupMeta, text });
      const repliedAt = Date.now();
      execRelaySql(
        bus, 'UPDATE relay_messages SET state = ?, reply_text = ?, replied_at = ? WHERE id = ?',
        ['replied', text, repliedAt, id], '多 AI 群聊中继成员回复后标记为 replied',
      );
      return {
        ok: true, group: true, ...groupRes,
        message: { ...record, state: 'replied', replyText: text, repliedAt },
      };
    }
  }


  // 3. 解析目标投递渠道列表并按渠道分发回复（feishu / web）
  let targetChannels = normalizeChannels(body.channels);
  if (targetChannels.length === 0) targetChannels = normalizeChannels(record.defaultChannels);
  if (targetChannels.length === 0) targetChannels = ['web'];
  const feishuTarget = recordUtils.toPlainObject(body.feishuTarget);
  let sessionId = recordUtils.readTextWithFallback({
    record: body, keys: ['sessionId', 'session_id'], fallback: String(record.sessionId),
  });

  const channelResults: Record<string, unknown>[] = [];
  for (const channelName of targetChannels) {
    if (channelName === 'feishu') {
      const feishuRes = await sendFeishuReply({
        bus, text, botId: String(record.botId), files: rawFiles, storedMeta: record.feishuMeta, feishuTarget,
      });
      channelResults.push(feishuRes);
      continue;
    }
    if (channelName !== 'web') {
      channelResults.push({ channel: channelName, ok: false, error: '暂不支持该回复渠道' });
      continue;
    }
    const fileSummary = rawFiles
      .map((f) => recordUtils.readStringField({
        record: f, keys: ['fileName', 'file_name', 'filePath', 'path'],
      }) || '附件')
      .join('、');
    let webText = text;
    if (rawFiles.length > 0 && text.length > 0) webText = `${text}\n[附带发送飞书文件: ${fileSummary}]`;
    else if (rawFiles.length > 0) webText = `[已向飞书发送文件: ${fileSummary}]`;
    const webRes = await appendWebSessionMessage({
      bus, sessionId, botId: String(record.botId), sourceChannel: String(record.sourceChannel),
      role: 'assistant', text: webText,
    });
    sessionId = webRes.sessionId;
    channelResults.push({ channel: 'web', ok: true, ...webRes });
  }


  // 4. 将中继记录标记为 replied 并返回各渠道回执摘要
  const repliedAt = Date.now();
  execRelaySql(
    bus, 'UPDATE relay_messages SET state = ?, reply_text = ?, replied_at = ?, session_id = ? WHERE id = ?',
    ['replied', text, repliedAt, sessionId, id], '多渠道回复完成后更新中继消息为 replied 状态',
  );
  return {
    ok: true, message: { ...record, sessionId, state: 'replied', replyText: text, repliedAt },
    channels: targetChannels, channelResults,
  };
}
