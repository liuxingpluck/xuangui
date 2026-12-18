/** 中继持久化、渠道参数和飞书发送。分发顺序见 D4。 */
import type { Bus } from '../../Bus.ts';
import type { RecordExternalMessageResult, StoreSqlRunResult } from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

/** 向 relay_messages 插入一条新中继收件记录的参数化 SQL。 */
export const SQL_INS_RELAY = 'INSERT INTO relay_messages (worker_id, bot_id, source_channel, session_id, text, '
  + 'feishu_meta_json, default_channels_json, state, reply_text, created_at, replied_at) '
  + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/** 飞书来路元数据最小结构。 */
interface FeishuMeta {
  readonly appId: string;        /** 飞书应用 ID */
  readonly chatId: string;       /** 飞书聊天 ID */
  readonly messageId: string;    /** 飞书原始消息 ID */
}

/** 群聊回复联动回调类型。 */
export type GroupReplyHandler = (input: {
  readonly groupMeta: Record<string, unknown>;    /** 群聊元数据 */
  readonly sessionId: string;                     /** 原始群会话编号 */
  readonly text: string;                          /** 回复正文 */
}) => Promise<{ readonly skipped: boolean; readonly deliveredCount: number }>;

/** 已绑定的节点不能通过省略 workerId 读取全局队列。 */
export function resolveWorkerId(auth: httpCore.HttpAuthContext, requested: string): string {
  if (auth.workerId && requested && requested !== auth.workerId) {
    throw httpCore.createRouteError({ statusCode: 403, message: '中继节点未授权' });
  }
  return auth.workerId || requested;
}

/** 读取并核验中继归属，再原子认领一次投递。 */
export function claimRelay(bus: Bus, auth: httpCore.HttpAuthContext, id: number) {
  const row = bus.CallFn({
    from: 'ch_web_api', plugin: 'store', fn: 'queryOne',
    args: [{
      sql: 'SELECT r.*, s.workspace_id FROM relay_messages r LEFT JOIN sessions s ON s.id=r.session_id WHERE r.id=?',
      params: [id],
    }],
    reason: '按原始记录校验中继节点和工作区归属',
  });
  if (!row) throw httpCore.createRouteError({ statusCode: 404, message: '未找到中继消息' });
  const workspace = recordUtils.readNonEmptyText({ value: row.workspace_id, fallback: 'default' });
  if ((auth.workerId && auth.workerId !== row.worker_id)
    || !httpCore.allows(auth.allowedWorkspaces, workspace)
    || !httpCore.allows(auth.allowedBots, String(row.bot_id))) {
    throw httpCore.createRouteError({ statusCode: 403, message: '无权回复此中继消息' });
  }
  const sql = "UPDATE relay_messages SET state = 'delivering' WHERE id = ? AND state IN ('pending', 'failed') "
    + 'AND state = ? AND ext_json = ?';
  const result = execRelaySql(bus, sql, [id, row.state, row.ext_json], '原子认领中继回复，防止并发重复发送');
  if (result.changes !== 1) throw httpCore.createRouteError({ statusCode: 409, message: '该消息已回复或正在投递' });
  const ext = readRelayObject(row.ext_json);
  const groupMeta = readRelayObject(row.feishu_meta_json);
  const results = new Map<string, Record<string, unknown>>();
  if (Array.isArray(ext.channelResults)) {
    for (const entry of ext.channelResults) {
      if (recordUtils.isPlainObject(entry) && typeof entry.channel === 'string') results.set(entry.channel, entry);
    }
  }
  return { record: parseRelayRow(row), groupMeta, ext, results };
}

function readRelayObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {};
  try { return recordUtils.toPlainObject(JSON.parse(value) as unknown); } catch { return {}; }
}

/** 每次投递都保留回执，失败时重试只处理尚未送达的渠道。 */
export function saveDelivery(input: {
  bus: Bus;                                      /** 总线实例 */
  id: number;                                    /** 中继消息编号 */
  claim: ReturnType<typeof claimRelay>;          /** 本次认领和历史回执 */
  state: 'delivering' | 'failed' | 'replied';    /** 投递进度 */
  sessionId: string;                             /** 回写会话 */
  text: string;                                  /** 回复正文 */
}): number {
  const { bus, id, claim, state, sessionId, text } = input;
  const repliedAt = state === 'replied' ? Date.now() : 0;
  const ext = JSON.stringify({ ...claim.ext, channelResults: [...claim.results.values()] });
  const sql = 'UPDATE relay_messages SET state = ?, ext_json = ?, reply_text = ?, replied_at = ?, session_id = ? '
    + "WHERE id = ? AND state = 'delivering'";
  const res = execRelaySql(bus, sql, [state, ext, text, repliedAt, sessionId, id], '保存各渠道投递回执');
  if (res.changes !== 1) throw httpCore.createRouteError({ statusCode: 409, message: '中继投递状态已变化' });
  return repliedAt;
}

/** 经强类型 Bus 调用 store.runSql 执行参数化写 SQL。 */
export function execRelaySql(
  bus: Bus, sql: string, params: readonly unknown[], reason: string,
): StoreSqlRunResult {
  return bus.CallFn({ from: 'ch_web_api', plugin: 'store', fn: 'runSql', args: [{ sql, params }], reason });
}

/** 经 sessionStore.recordExternalMessage 正式写入外置中继或群聊消息。 */
export function appendWebSessionMessage(input: {
  readonly bus: Bus;                      /** 总线门面 */
  readonly sessionId: string;             /** 会话编号 */
  readonly botId: string;                 /** 机器人或群聊 ID */
  readonly sourceChannel: string;         /** 来源渠道 */
  readonly role: 'user' | 'assistant';    /** 消息角色 */
  readonly text: string;                  /** 消息正文 */
}): Promise<RecordExternalMessageResult> {
  const arg = {
    sessionId: input.sessionId, botId: input.botId,
    channel: input.sourceChannel, role: input.role, text: input.text,
  };
  return input.bus.CallFn({
    from: 'ch_web_api', plugin: 'sessionStore', fn: 'recordExternalMessage', args: [arg],
    reason: '经 session-store 正式落盘外置中继消息并同步聊天流与归档',
  });
}

/** 规整回复目标渠道列表：转小写、去空并去重保序。 */
export function normalizeChannels(raw: unknown): string[] {
  return [...new Set(recordUtils.readStringList(raw).map((s) => s.toLowerCase()))];
}

/** 规整飞书来路元数据（兼容对象与 JSON 字符串），提取 appId / chatId / messageId。 */
export function normalizeFeishuMeta(raw: unknown): FeishuMeta | null {
  let parsedObj: unknown = raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try { parsedObj = JSON.parse(raw) as unknown; } catch { return null; }
  }
  if (!recordUtils.isPlainObject(parsedObj)) return null;
  const appId = recordUtils.readStringField({ record: parsedObj, keys: ['appId', 'app_id'] });
  const chatId = recordUtils.readStringField({ record: parsedObj, keys: ['chatId', 'chat_id'] });
  const messageId = recordUtils.readStringField({ record: parsedObj, keys: ['messageId', 'message_id'] });
  if (appId.length === 0 && chatId.length === 0 && messageId.length === 0) return null;
  return { appId, chatId, messageId };
}

/** 将 SQLite relay_messages 原始数据库行转换为对外 JSON 响应对象。 */
export function parseRelayRow(row: Record<string, unknown>): Record<string, unknown> {
  let defaultChannels = ['web'];
  const rawDefaultJson = recordUtils.readStringField({ record: row, keys: ['default_channels_json'] });
  if (rawDefaultJson.length > 0) {
    try {
      const parsed = normalizeChannels(JSON.parse(rawDefaultJson) as unknown);
      if (parsed.length > 0) defaultChannels = parsed;
    } catch { defaultChannels = ['web']; }
  }
  const rawRepliedAt = Number(row.replied_at);
  return {
    id: Number(row.id),
    workerId: recordUtils.readStringField({ record: row, keys: ['worker_id'] }),
    botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
    sourceChannel: recordUtils.readStringField({ record: row, keys: ['source_channel'] }),
    sessionId: recordUtils.readStringField({ record: row, keys: ['session_id'] }),
    text: String(row.text), feishuMeta: normalizeFeishuMeta(row.feishu_meta_json), defaultChannels,
    state: recordUtils.readStringField({ record: row, keys: ['state'] }), replyText: String(row.reply_text),
    createdAt: Number(row.created_at),
    repliedAt: Number.isFinite(rawRepliedAt) && rawRepliedAt > 0 ? rawRepliedAt : null,
  };
}


// ======================================= 2. 飞书同步回复与中继路由注册 =======================================

/** 向飞书渠道发送文本及可选多附件回复（优先使用请求 `feishuTarget`，缺省回退入站 `feishuMeta`）。 */
export async function sendFeishuReply(input: {
  readonly bus: Bus;                                      /** 总线门面 */
  readonly text: string;                                  /** 回复正文 */
  readonly botId?: string;                                /** 可选机器人 ID */
  readonly files?: readonly Record<string, unknown>[];    /** 可选附件列表 */
  readonly allowTrustedLocalPath: boolean;                /** 仅允许管理员指定本地文件 */
  readonly storedMeta: unknown;                           /** 入站留存飞书元数据 */
  readonly feishuTarget: Record<string, unknown>;         /** 请求覆盖目标参数 */
}): Promise<Record<string, unknown>> {
  const storedMeta = normalizeFeishuMeta(input.storedMeta);
  const appId = recordUtils.readStringField({ record: input.feishuTarget, keys: ['appId', 'app_id'] })
    || (storedMeta?.appId ?? '');
  const chatId = recordUtils.readStringField({ record: input.feishuTarget, keys: ['chatId', 'chat_id'] })
    || (storedMeta?.chatId ?? '');
  const replyToMessageId = recordUtils.readStringField({
    record: input.feishuTarget, keys: ['replyToMessageId', 'messageId', 'message_id'],
  }) || (storedMeta?.messageId ?? '');
  if (chatId.length === 0) return { channel: 'feishu', ok: false, error: '缺少飞书目标 chatId' };
  if (!httpCore.isPluginOnline({ bus: input.bus, pluginName: 'ch_feishu', reason: '发送飞书回复前检查 ch_feishu 插件是否在线' })) {
    return { channel: 'feishu', ok: false, error: '飞书渠道未挂载或未启用' };
  }
  try {
    const sentFiles: Record<string, unknown>[] = [];
    for (const rawFile of input.files ?? []) {
      const sendFileArg = boardRoomUtils.buildFeishuSendFileArgs(recordUtils.toPlainObject(rawFile), {
        chatId, appId: appId || undefined, botId: input.botId || undefined,
        allowTrustedLocalPath: input.allowTrustedLocalPath, defaultRecordToWeb: false,
      });
      const fRes = await input.bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendFile', args: [sendFileArg], reason: '外置中继回复向飞书同步发送附带文件或图片',
      });
      sentFiles.push({
        ok: true, fileName: fRes.fileName, msgType: fRes.msgType, messageId: fRes.messageId, sizeBytes: fRes.sizeBytes,
      });
    }
    let chunks = 0;
    let messageIds: readonly string[] = [];
    if (input.text.trim().length > 0) {
      const arg = {
        chatId, text: input.text, appId: appId || undefined, replyToMessageId: replyToMessageId || undefined,
      };
      const res = await input.bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendText', args: [arg], reason: '外置中继回复向飞书发送文本',
      });
      chunks = res.chunks.length;
      messageIds = res.messageIds;
    }
    const out: Record<string, unknown> = { channel: 'feishu', ok: true, chunks, messageIds };
    if (sentFiles.length > 0) out.files = sentFiles;
    return out;
  } catch {
    return { channel: 'feishu', ok: false, error: '飞书同步失败' };
  }
}


// ======================================= 两个中继入口共用同一份收件查询 =======================================
interface RelayFilter {
  auth: httpCore.HttpAuthContext;    /** 认证主体 */
  bus: Bus;                          /** 总线实例 */
  workerId: string;                  /** 中继节点编号 */
  botId?: string;                    /** 机器人编号 */
  state: string;                     /** 当前状态 */
}

function relayFilter(input: RelayFilter) {
  const { workerId, botId, state } = input;
  const conditions: string[] = [];
  const sqlParams: unknown[] = [];
  if (state !== 'all') { conditions.push('state = ?'); sqlParams.push(state); }
  if (workerId.length > 0) { conditions.push('worker_id = ?'); sqlParams.push(workerId); }
  if (botId) { conditions.push('bot_id = ?'); sqlParams.push(botId); }
  const { allowedWorkspaces, allowedBots } = input.auth;
  if (!allowedWorkspaces.includes('*')) {
    conditions.push("COALESCE((SELECT NULLIF(s.workspace_id, '') FROM sessions s "
      + "WHERE s.id = relay_messages.session_id), 'default') IN (SELECT value FROM json_each(?))");
    sqlParams.push(JSON.stringify(allowedWorkspaces));
  }
  if (!allowedBots.includes('*')) {
    conditions.push('bot_id IN (SELECT value FROM json_each(?))');
    sqlParams.push(JSON.stringify(allowedBots));
  }
  const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  return { whereSql, sqlParams };
}

/** 统计已授权节点的全部待处理中继。建议英文 countPendingRelays。 */
export function 统计待处理中继(bus: Bus, auth: httpCore.HttpAuthContext): number {
  if (!httpCore.isPluginOnline({ bus, pluginName: 'store', reason: '统计待处理中继前检查存储插件' })) return 0;
  const { whereSql, sqlParams } = relayFilter({ bus, auth, workerId: auth.workerId, state: 'pending' });
  const row = bus.CallFn({
    from: 'ch_web_api', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT COUNT(*) AS cnt FROM relay_messages' + whereSql, params: sqlParams }],
    reason: '按收件权限统计全部待处理中继消息',
  });
  return Number(row?.cnt ?? 0);
}

/** 按指定节点、机器人和投递状态取出待处理消息。建议英文 readRelayInbox。 */
export function 读取中继收件(input: RelayFilter & { limit: number }) {
  const { bus, limit } = input;
  const { whereSql, sqlParams } = relayFilter(input);
  sqlParams.push(limit);
  return bus.CallFn({
    from: 'ch_web_api', plugin: 'store', fn: 'queryAll',
    args: [{ sql: `SELECT * FROM relay_messages${whereSql} ORDER BY id ASC LIMIT ?`, params: sqlParams }],
    reason: '按渠道过滤条件读取中继收件箱',
  }).map(parseRelayRow);
}
