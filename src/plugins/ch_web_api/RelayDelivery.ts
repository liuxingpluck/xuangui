/** 中继持久化、渠道参数和飞书发送。分发顺序见 D4。 */
import type { Bus } from '../../Bus.ts';
import type {
  FeishuSendFileInput,
  RecordExternalMessageResult,
  StoreSqlRunResult,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


/** 向 relay_messages 插入一条新中继收件记录的参数化 SQL。 */
export const SQL_INS_RELAY = [
  'INSERT INTO relay_messages (worker_id, bot_id, source_channel, session_id, text, feishu_meta_json,',
  'default_channels_json, state, reply_text, created_at, replied_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
].join(' ');

/** 飞书来路元数据最小结构。 */
interface FeishuMeta {
  readonly appId: string;                                             /** 飞书应用 ID */
  readonly chatId: string;                                            /** 飞书聊天 ID */
  readonly messageId: string;                                         /** 飞书原始消息 ID */
}

/** 群聊回复联动回调类型。 */
export type GroupReplyHandler = (input: {
  readonly groupMeta: Record<string, unknown>;                        /** 群聊元数据 */
  readonly text: string;                                              /** 回复正文 */
}) => Promise<{ readonly skipped: boolean; readonly deliveredCount: number }>;

/** 经强类型 Bus 调用 store.runSql 执行参数化写 SQL。 */
export function execRelaySql(
  bus: Bus, sql: string, params: readonly unknown[], reason: string,
): StoreSqlRunResult {
  return bus.CallFn({ from: 'ch_web_api', plugin: 'store', fn: 'runSql', args: [{ sql, params }], reason });
}

/** 经 sessionStore.recordExternalMessage 正式写入外置中继或群聊消息。 */
export function appendWebSessionMessage(input: {
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly sessionId: string;                                         /** 会话编号 */
  readonly botId: string;                                             /** 机器人或群聊 ID */
  readonly sourceChannel: string;                                     /** 来源渠道 */
  readonly role: 'user' | 'assistant';                                /** 消息角色 */
  readonly text: string;                                              /** 消息正文 */
}): Promise<RecordExternalMessageResult> {
  return input.bus.CallFn({
    from: 'ch_web_api', plugin: 'sessionStore', fn: 'recordExternalMessage',
    args: [{
      sessionId: input.sessionId, botId: input.botId,
      channel: input.sourceChannel, role: input.role, text: input.text,
    }],
    reason: '经 session-store 正式落盘外置中继消息并同步聊天流与归档',
  });
}

/** 规整回复目标渠道列表：转小写、去空并去重保序。 */
export function normalizeChannels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  return [...new Set(cleaned)];
}

/** 规整飞书来路元数据（兼容对象与 JSON 字符串），提取 appId / chatId / messageId。 */
export function normalizeFeishuMeta(raw: unknown): FeishuMeta | null {
  let parsedObj: unknown = raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try { parsedObj = JSON.parse(raw) as unknown; } catch { return null; }
  }
  if (!recordUtils.isPlainObject(parsedObj)) return null;
  const appId = recordUtils.readTextWithFallback({ record: parsedObj, keys: ['appId', 'app_id'] });
  const chatId = recordUtils.readTextWithFallback({ record: parsedObj, keys: ['chatId', 'chat_id'] });
  const messageId = recordUtils.readTextWithFallback({ record: parsedObj, keys: ['messageId', 'message_id'] });
  if (appId.length === 0 && chatId.length === 0 && messageId.length === 0) return null;
  return { appId, chatId, messageId };
}

/** 将 SQLite relay_messages 原始数据库行转换为对外 JSON 响应对象。 */
export function parseRelayRow(row: Record<string, unknown>): Record<string, unknown> {
  let defaultChannels = ['web'];
  const rawDefaultJson = recordUtils.readTextWithFallback({ record: row, keys: ['default_channels_json'] });
  if (rawDefaultJson.length > 0) {
    try {
      const parsed = normalizeChannels(JSON.parse(rawDefaultJson) as unknown);
      if (parsed.length > 0) defaultChannels = parsed;
    } catch { defaultChannels = ['web']; }
  }
  const rawRepliedAt = Number(row.replied_at);
  return {
    id: Number(row.id),
    workerId: recordUtils.readTextWithFallback({ record: row, keys: ['worker_id'] }),
    botId: recordUtils.readTextWithFallback({ record: row, keys: ['bot_id'] }),
    sourceChannel: recordUtils.readTextWithFallback({ record: row, keys: ['source_channel'] }),
    sessionId: recordUtils.readTextWithFallback({ record: row, keys: ['session_id'] }),
    text: String(row.text),
    feishuMeta: normalizeFeishuMeta(row.feishu_meta_json),
    defaultChannels,
    state: recordUtils.readTextWithFallback({ record: row, keys: ['state'] }),
    replyText: String(row.reply_text),
    createdAt: Number(row.created_at),
    repliedAt: Number.isFinite(rawRepliedAt) && rawRepliedAt > 0 ? rawRepliedAt : null,
  };
}


// ======================================= 2. 飞书同步回复与中继路由注册 =======================================

/**
 * 向飞书渠道发送文本及可选多附件回复（优先使用请求 `feishuTarget`，缺省回退入站 `feishuMeta`）。
 * 调用方：`POST /api/relay/reply`（当目标渠道包含 `feishu` 时）。
 */
export async function sendFeishuReply(input: {
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly text: string;                                              /** 回复正文 */
  readonly botId?: string;                                            /** 可选机器人 ID */
  readonly files?: readonly Record<string, unknown>[];                /** 可选附件列表 */
  readonly storedMeta: unknown;                                       /** 入站留存飞书元数据 */
  readonly feishuTarget: Record<string, unknown>;                     /** 请求覆盖目标参数 */
}): Promise<Record<string, unknown>> {
  // 1. 合并显式覆盖目标与入站留存元数据，校验 chatId 与飞书插件在线状态
  const storedMeta = normalizeFeishuMeta(input.storedMeta);
  let appId = recordUtils.readTextWithFallback({ record: input.feishuTarget, keys: ['appId', 'app_id'] });
  let chatId = recordUtils.readTextWithFallback({ record: input.feishuTarget, keys: ['chatId', 'chat_id'] });
  let replyToMessageId = recordUtils.readTextWithFallback({
    record: input.feishuTarget, keys: ['replyToMessageId', 'messageId', 'message_id'],
  });
  if (storedMeta !== null) {
    if (appId.length === 0) appId = storedMeta.appId;
    if (chatId.length === 0) chatId = storedMeta.chatId;
    if (replyToMessageId.length === 0) replyToMessageId = storedMeta.messageId;
  }
  if (chatId.length === 0) return { channel: 'feishu', ok: false, error: '缺少飞书目标 chatId' };
  if (!httpCore.isPluginOnline({
    bus: input.bus, pluginName: 'ch_feishu', reason: '发送飞书回复前检查 ch_feishu 插件是否在线',
  })) {
    return { channel: 'feishu', ok: false, error: '飞书渠道未挂载或未启用' };
  }


  // 2. 先逐项上传并发送附带文件/图片，再分片发送纯文本回复正文
  try {
    const sentFiles: Record<string, unknown>[] = [];
    for (const rawFile of input.files ?? []) {
      const fObj = recordUtils.toPlainObject(rawFile);
      const rawAsImg = fObj.asImage ?? fObj.as_image;
      const rawAsFile = fObj.asFile ?? fObj.as_file;
      const sendFileArg: FeishuSendFileInput = {
        chatId, appId: appId || undefined, botId: input.botId || undefined,
        fileName: recordUtils.readStringField({
          record: fObj, keys: ['fileName', 'file_name', 'filename'],
        }) || undefined,
        filePath: recordUtils.readStringField({ record: fObj, keys: ['filePath', 'file_path', 'path'] }) || undefined,
        base64: recordUtils.readStringField({
          record: fObj, keys: ['base64', 'dataBase64', 'data_base64', 'dataUrl'],
        }) || undefined,
        content: typeof fObj.content === 'string' && fObj.content.length > 0 ? fObj.content : undefined,
        attachmentId: recordUtils.readStringField({
          record: fObj, keys: ['attachmentId', 'attachment_id'],
        }) || undefined,
        url: recordUtils.readStringField({ record: fObj, keys: ['url', 'fileUrl'] }) || undefined,
        asImage: typeof rawAsImg === 'boolean' ? rawAsImg : undefined,
        asFile: typeof rawAsFile === 'boolean' ? rawAsFile : undefined,
        allowTrustedLocalPath: true, recordToWeb: false,
      };
      const fRes = await input.bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendFile', args: [sendFileArg], reason: '外置中继回复向飞书同步发送附带文件或图片',
      });
      sentFiles.push({
        ok: true, fileName: fRes.fileName, msgType: fRes.msgType,
        messageId: fRes.messageId, sizeBytes: fRes.sizeBytes,
      });
    }

    let chunksCount = 0;
    let messageIds: readonly string[] = [];
    if (input.text.trim().length > 0) {
      const sendResult = await input.bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendText',
        args: [{
          chatId, text: input.text, appId: appId || undefined, replyToMessageId: replyToMessageId || undefined,
        }],
        reason: '外置中继回复向飞书聊天发送文本消息',
      });
      chunksCount = sendResult.chunks.length;
      messageIds = sendResult.messageIds;
    }
    return {
      channel: 'feishu', ok: true, chunks: chunksCount, messageIds,
      ...(sentFiles.length > 0 ? { files: sentFiles } : {}),
    };
  } catch (sendError) {
    return { channel: 'feishu', ok: false, error: recordUtils.getErrorMessage(sendError) };
  }
}
