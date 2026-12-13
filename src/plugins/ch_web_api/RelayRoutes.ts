/**
 * 积木 AI 外置中继双 Web API 与多渠道分发模块（归属 `ch_web_api` 插件目录）：
 * 1. `GET / POST /api/relay/inbox`：收件拉取（支持 `waitMs` 零轮询长轮询事件唤醒）与外部投递入库；
 * 2. `POST /api/relay/reply`：动态多渠道回复（同步投递 `web` / `feishu` 或联动多 AI 群聊回写）；
 * 3. `POST / GET /api/relay/agents*`：在线外置 AI 程序动态报到与清单查询；
 * 4. 核心导出：`SQL_INS_RELAY`、`execRelaySql`、`appendWebSessionMessage`、`registerRelayRoutes`。
 * 上游调用方：`ch_web_api/Index.ts`、`ch_web_api/GroupAndAttachmentRoutes.ts`；
 * 下游依赖：`HttpCore.ts`、`utils/BoardAndRoomUtils.ts`、`utils/RecordUtils.ts`。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type {
  FeishuSendFileInput,
  RecordExternalMessageResult,
  StoreSqlRunResult,
} from '../../types/Types.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

//==========================================================
//  1. 常量、SQL 模板与公共中继落库辅助
//==========================================================

/** 拉取中继收件箱的默认单次条数。 */
const DEFAULT_INBOX_LIMIT = 50;
/** 拉取中继收件箱允许的最大单次条数。 */
const MAX_INBOX_LIMIT = 200;
/** 长轮询挂起等待新消息的最大毫秒数（30 秒）。 */
const MAX_LONG_POLL_MS = 30_000;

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
function normalizeChannels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  return [...new Set(cleaned)];
}

/** 规整飞书来路元数据（兼容对象与 JSON 字符串），提取 appId / chatId / messageId。 */
function normalizeFeishuMeta(raw: unknown): FeishuMeta | null {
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
function parseRelayRow(row: Record<string, unknown>): Record<string, unknown> {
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

//==========================================================
//  2. 飞书同步回复与中继路由注册
//==========================================================

/**
 * 向飞书渠道发送文本及可选多附件回复（优先使用请求 `feishuTarget`，缺省回退入站 `feishuMeta`）。
 * 调用方：`POST /api/relay/reply`（当目标渠道包含 `feishu` 时）。
 */
async function sendFeishuReply(input: {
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

/** 注册外置中继双路由与动态在线报到路由。 */
export function registerRelayRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): {
  readonly notifyWaiters: (input: { readonly workerId: string }) => void;    /** 唤醒对应长轮询等待器 */
  readonly setGroupReplyHandler: (handler: GroupReplyHandler) => void;       /** 注入群聊回写联动回调 */
} {
  const { app, bus } = deps;
  let groupReplyHandler: GroupReplyHandler | undefined;
  const relayWaiters = new Set<{ readonly workerId: string; readonly wake: () => void }>();
  const registeredAgents = new Map<string, {
    readonly workerId: string;      /** 外置程序标识 */
    readonly name: string;          /** 展示名称 */
    readonly lastSeenAt: number;    /** 最近报到时间戳 */
  }>();

  const notifyWaiters = (input: { readonly workerId: string }): void => {
    for (const waiter of [...relayWaiters]) {
      if (waiter.workerId.length === 0 || waiter.workerId === input.workerId) waiter.wake();
    }
  };

  const waitForInboxWake = (workerId: string, waitMs: number, req: FastifyRequest): Promise<void> => (
    new Promise((resolve) => {
      if (req.raw.destroyed || req.raw.closed) { resolve(); return; }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        relayWaiters.delete(waiter);
        req.raw.removeListener('close', finish);
        resolve();
      };
      const waiter = { workerId, wake: finish };
      relayWaiters.add(waiter);
      const timerId = setTimeout(finish, waitMs);
      req.raw.once('close', finish);
    })
  );

  bus.On({
    module: 'ch_web_api', event: 'relay/inbox-created', handlerName: 'wakeRelayWaiters',
    reason: '收到中继新消息入库事件后立即唤醒对应长轮询等待器',
    handler: (payload) => { notifyWaiters({ workerId: payload.workerId }); },
  });
  app.addHook('onClose', async () => { for (const waiter of [...relayWaiters]) waiter.wake(); });

  // 1. 拉取收件（支持长轮询 waitMs）
  app.get('/api/relay/inbox', async (req) => {
    const query = recordUtils.toPlainObject(req.query);
    const workerId = recordUtils.readTextWithFallback({ record: query, keys: ['workerId', 'worker_id'] });
    const state = recordUtils.readTextWithFallback({ record: query, keys: ['state'], fallback: 'pending' });
    const parsedLimit = Number(query.limit);
    let limit = DEFAULT_INBOX_LIMIT;
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) limit = Math.min(parsedLimit, MAX_INBOX_LIMIT);
    const parsedWait = Number(query.waitMs ?? query.wait_ms);
    let waitMs = 0;
    if (Number.isInteger(parsedWait) && parsedWait > 0) waitMs = Math.min(parsedWait, MAX_LONG_POLL_MS);

    const conditions: string[] = [];
    const sqlParams: unknown[] = [];
    if (state !== 'all') { conditions.push('state = ?'); sqlParams.push(state); }
    if (workerId.length > 0) { conditions.push('worker_id = ?'); sqlParams.push(workerId); }
    const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    sqlParams.push(limit);

    const queryInboxItems = () => bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'queryAll',
      args: [{ sql: `SELECT * FROM relay_messages${whereSql} ORDER BY id ASC LIMIT ?`, params: sqlParams }],
      reason: '外置程序拉取中继收件箱消息清单',
    }).map(parseRelayRow);

    let items = queryInboxItems();
    if (items.length === 0 && waitMs > 0) { await waitForInboxWake(workerId, waitMs, req); items = queryInboxItems(); }
    const lastId = items.length > 0 ? Number(items[items.length - 1]?.id ?? 0) : 0;
    return { ok: true, count: items.length, lastId, items };
  });

  // 2. 投递收件
  app.post('/api/relay/inbox', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const text = recordUtils.readTextWithFallback({ record: body, keys: ['text', 'message'] });
    if (text.length === 0) { await reply.code(400).send({ ok: false, error: 'text 不能为空' }); return undefined; }

    const workerId = recordUtils.readTextWithFallback({ record: body, keys: ['workerId', 'worker_id'] });
    const botId = recordUtils.readTextWithFallback({ record: body, keys: ['botId', 'bot_id'], fallback: 'default' });
    const sourceChannel = recordUtils.readTextWithFallback({
      record: body, keys: ['sourceChannel', 'source_channel'], fallback: 'api',
    });
    const feishuMeta = normalizeFeishuMeta(body.feishuMeta);
    let defaultChannels = normalizeChannels(body.defaultChannels);
    if (defaultChannels.length === 0) {
      if (sourceChannel === 'feishu') defaultChannels = ['feishu', 'web'];
      else defaultChannels = ['web'];
    }

    const webWriteRes = await appendWebSessionMessage({
      bus, sessionId: recordUtils.readTextWithFallback({ record: body, keys: ['sessionId', 'session_id'] }),
      botId, sourceChannel, role: 'user', text,
    });
    const nowMs = Date.now();
    const insertResult = execRelaySql(
      bus, SQL_INS_RELAY,
      [
        workerId, botId, sourceChannel, webWriteRes.sessionId, text,
        feishuMeta !== null ? JSON.stringify(feishuMeta) : '', JSON.stringify(defaultChannels),
        'pending', '', nowMs, 0,
      ],
      '向中继收件箱投递待外置程序处理的消息',
    );
    const item = {
      id: insertResult.lastInsertRowid, workerId, botId, sourceChannel,
      sessionId: webWriteRes.sessionId, text, feishuMeta, defaultChannels,
      state: 'pending', replyText: '', createdAt: nowMs, repliedAt: null,
    };
    notifyWaiters({ workerId });
    groupRoomUtils.markChatTypingStarted({
      botId, memberId: workerId, memberName: workerId, sessionId: webWriteRes.sessionId,
    });
    return { ok: true, item };
  });

  // 3. 动态多渠道回复（POST /api/relay/reply）
  app.post('/api/relay/reply', async (req, reply) => {
    // 1. 校验消息 ID、回复正文/附件载荷并读取原始中继收件记录
    const body = recordUtils.toPlainObject(req.body);
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      await reply.code(400).send({ ok: false, error: 'id 必须为正整数' });
      return undefined;
    }
    let rawFiles: Record<string, unknown>[] = [];
    if (Array.isArray(body.files)) {
      rawFiles = body.files.filter((item): item is Record<string, unknown> => recordUtils.isPlainObject(item));
    }
    const text = recordUtils.readTextWithFallback({ record: body, keys: ['text', 'reply'] });
    if (text.length === 0 && rawFiles.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 与 files 不能同时为空' }); return undefined;
    }

    const row = bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'queryOne',
      args: [{ sql: 'SELECT * FROM relay_messages WHERE id = ?', params: [id] }], reason: '回复前读取目标中继消息原始记录',
    });
    if (row === undefined) { await reply.code(404).send({ ok: false, error: '未找到对应中继消息' }); return undefined; }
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
  });

  // 4. 在线外部 AI 会话动态报到与清单
  app.post('/api/relay/agents/register', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const workerId = recordUtils.readTextWithFallback({ record: body, keys: ['workerId', 'worker_id'] });
    if (workerId.length === 0) { await reply.code(400).send({ ok: false, error: 'workerId 不能为空' }); return undefined; }
    const agent = {
      workerId,
      name: recordUtils.readTextWithFallback({ record: body, keys: ['name'], fallback: workerId }),
      lastSeenAt: Date.now(),
    };
    registeredAgents.set(workerId, agent);
    return { ok: true, agent, endpoints: { inbox: '/api/relay/inbox', reply: '/api/relay/reply' } };
  });

  app.get('/api/relay/agents', async () => {
    const agents = [...registeredAgents.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return { ok: true, count: agents.length, agents };
  });

  return {
    notifyWaiters,
    setGroupReplyHandler(handler: GroupReplyHandler) { groupReplyHandler = handler; },
  };
}
