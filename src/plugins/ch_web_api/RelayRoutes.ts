/**
 * 积木 AI 外置中继双 Web API 与多渠道分发模块（归属 `ch_web_api` 插件目录）：
 * 1. `GET / POST /api/relay/inbox`：收件拉取（支持 `waitMs` 零轮询长轮询事件唤醒）与外部投递入库；
 * 2. `POST /api/relay/reply`：动态多渠道回复（同步投递 `web` / `feishu` 或联动多 AI 群聊回写）；
 * 3. `POST / GET /api/relay/agents*`：在线外置 AI 程序动态报到与清单查询；
 * 4. 核心导出：`SQL_INS_RELAY`、`execRelaySql`、`appendWebSessionMessage`、`registerRelayRoutes`。
 * 上游调用方：`ch_web_api/Index.ts`、`ch_web_api/GroupAndAttachmentRoutes.ts`；
 * 下游依赖：`HttpCore.ts`、`utils/BoardAndRoomUtils.ts`、`utils/RecordUtils.ts`。
 */
import { deliverReply } from '../../flow/D4_Relay.ts';
import {
  type GroupReplyHandler, execRelaySql, appendWebSessionMessage, normalizeChannels, normalizeFeishuMeta,
  parseRelayRow, SQL_INS_RELAY,
} from './RelayDelivery.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 1. 常量、SQL 模板与公共中继落库辅助 =======================================

/** 拉取中继收件箱的默认单次条数。 */
const DEFAULT_INBOX_LIMIT = 50;
/** 拉取中继收件箱允许的最大单次条数。 */
const MAX_INBOX_LIMIT = 200;
/** 长轮询挂起等待新消息的最大毫秒数（30 秒）。 */
const MAX_LONG_POLL_MS = 30_000;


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
    return deliverReply({ bus, row, body, id, text, rawFiles, groupReplyHandler });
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
