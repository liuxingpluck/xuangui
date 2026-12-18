/**
 * 积木 AI 外置中继双 Web API 与多渠道分发模块（归属 `ch_web_api` 插件目录）：
 * 1. `GET / POST /api/relay/inbox`：收件拉取（支持 `waitMs` 零轮询长轮询事件唤醒）与外部投递入库；
 * 2. `POST /api/relay/reply`：动态多渠道回复（同步投递 `web` / `feishu` 或联动多 AI 群聊回写）；
 * 3. `POST / GET /api/relay/agents*`：在线外置 AI 程序动态报到与清单查询。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import { deliverReply } from '../../flow/D4_Relay.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import {
  type GroupReplyHandler, SQL_INS_RELAY, appendWebSessionMessage, execRelaySql,
  normalizeChannels, normalizeFeishuMeta, resolveWorkerId, 读取中继收件,
} from './RelayDelivery.ts';

/** 拉取中继收件箱分页与长轮询超时常量。 */
const DEFAULT_INBOX_LIMIT = 50;
const MAX_INBOX_LIMIT = 200;
const MAX_LONG_POLL_MS = 30_000;

/** 两个网关共用同一个中继长轮询入口。 */
export type WaitForInbox = (workerId: string, waitMs: number, req: FastifyRequest) => Promise<void>;

/** 注册外置中继双路由与动态在线报到路由。 */
export function registerRelayRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): {
  readonly notifyWaiters: (input: { readonly workerId: string }) => void;    /** 唤醒中继长轮询 */
  readonly waitForInboxWake: WaitForInbox;                                   /** 等待中继新收件 */
  readonly setGroupReplyHandler: (handler: GroupReplyHandler) => void;       /** 注入群聊回写 */
  readonly getGroupReplyHandler: () => GroupReplyHandler | undefined;        /** 获取群聊回写 */
} {
  const { app, bus } = deps;
  let groupReplyHandler: GroupReplyHandler | undefined;
  const relayWaiters = new Set<{ readonly workerId: string; readonly wake: () => void }>();
  const registeredAgents = new Map<string, {
    readonly workerId: string;      /** 外置程序标识 */
    readonly name: string;          /** 展示名称 */
    readonly lastSeenAt: number;    /** 最近报到时间戳 */
  }>();

  const routes = httpCore.createRoleAuthRouter(app, bus, ['boss_admin', 'worker']);
  const pruneAgents = () => {
    const cutoff = Date.now() - 5 * 60_000;
    for (const [id, agent] of registeredAgents) {
      if (agent.lastSeenAt < cutoff) registeredAgents.delete(id);
    }
  };
  const notifyWaiters = (input: { readonly workerId: string }): void => {
    for (const w of [...relayWaiters]) {
      if (w.workerId.length === 0 || w.workerId === input.workerId) w.wake();
    }
  };
  const waitForInboxWake = (workerId: string, waitMs: number, req: FastifyRequest): Promise<void> => (
    new Promise((resolve) => {
      if (req.raw.aborted || req.raw.socket.destroyed) { resolve(); return; }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        relayWaiters.delete(waiter);
        req.raw.socket.removeListener('close', finish);
        resolve();
      };
      const waiter = { workerId, wake: finish };
      relayWaiters.add(waiter);
      const timerId = setTimeout(finish, waitMs);
      req.raw.socket.once('close', finish);
    })
  );

  bus.On({
    module: 'ch_web_api', event: 'relay/inbox-created', handlerName: 'wakeRelayWaiters',
    reason: '收到中继新消息入库事件后立即唤醒对应长轮询等待器',
    handler: (payload) => { notifyWaiters({ workerId: payload.workerId }); },
  });
  app.addHook('preClose', async () => {
    for (const waiter of [...relayWaiters]) waiter.wake();
    registeredAgents.clear();
  });

  routes.get('/api/relay/inbox', async (req) => {
    const query = recordUtils.toPlainObject(req.query);
    const auth = httpCore.requestAuth(bus, req);
    const asked = recordUtils.readStringField({ record: query, keys: ['workerId', 'worker_id'] });
    const workerId = resolveWorkerId(auth, asked);
    const state = recordUtils.readTextWithFallback({ record: query, keys: ['state'], fallback: 'pending' });
    const limit = httpCore.parseBoundedPosInt(query.limit, DEFAULT_INBOX_LIMIT, MAX_INBOX_LIMIT);
    const waitMs = httpCore.parseBoundedPosInt(query.waitMs ?? query.wait_ms, 0, MAX_LONG_POLL_MS);
    const queryInbox = () => 读取中继收件({ bus, auth, workerId, state, limit });
    let items = queryInbox();
    if (items.length === 0 && waitMs > 0) { await waitForInboxWake(workerId, waitMs, req); items = queryInbox(); }
    const lastId = items.length > 0 ? Number(items[items.length - 1]?.id ?? 0) : 0;
    return { ok: true, count: items.length, lastId, items };
  });

  routes.post('/api/relay/inbox', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const text = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (text.length === 0) { await httpCore.fail(reply, 400, 'text 不能为空'); return undefined; }
    const auth = httpCore.requestAuth(bus, req);
    const asked = recordUtils.readStringField({ record: body, keys: ['workerId', 'worker_id'] });
    const workerId = resolveWorkerId(auth, asked);
    const botId = recordUtils.readTextWithFallback({ record: body, keys: ['botId', 'bot_id'], fallback: 'default' });
    const sessionId = recordUtils.readStringField({ record: body, keys: ['sessionId', 'session_id'] });
    httpCore.authorizedBotId(bus, auth, botId);
    await httpCore.assertSessionScope(bus, auth, sessionId);
    const sourceChannel = recordUtils.readTextWithFallback({
      record: body, keys: ['sourceChannel', 'source_channel'], fallback: 'api',
    });
    const feishuMeta = normalizeFeishuMeta(body.feishuMeta);
    let defaultChannels = normalizeChannels(body.defaultChannels);
    if (defaultChannels.length === 0) {
      defaultChannels = sourceChannel === 'feishu' ? ['feishu', 'web'] : ['web'];
    }
    const webRes = await appendWebSessionMessage({
      bus, sessionId,
      botId, sourceChannel, role: 'user', text,
    });
    const nowMs = Date.now();
    const metaJson = feishuMeta !== null ? JSON.stringify(feishuMeta) : '';
    const params = [
      workerId, botId, sourceChannel, webRes.sessionId, text,
      metaJson, JSON.stringify(defaultChannels), 'pending', '', nowMs, 0,
    ];
    const insertResult = execRelaySql(bus, SQL_INS_RELAY, params, '向中继收件箱投递待外置程序处理的消息');
    const item = {
      id: insertResult.lastInsertRowid, workerId, botId, sourceChannel, sessionId: webRes.sessionId,
      text, feishuMeta, defaultChannels, state: 'pending', replyText: '', createdAt: nowMs, repliedAt: null,
    };
    notifyWaiters({ workerId });
    groupRoomUtils.markChatTypingStarted({
      botId, memberId: workerId, memberName: workerId, sessionId: webRes.sessionId,
    });
    return { ok: true, item };
  });

  routes.post('/api/relay/reply', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id <= 0) { await httpCore.fail(reply, 400, 'id 必须为正整数'); return undefined; }
    let rawFiles: Record<string, unknown>[] = [];
    if (Array.isArray(body.files)) {
      rawFiles = body.files.filter((item): item is Record<string, unknown> => recordUtils.isPlainObject(item));
    }
    const text = recordUtils.readStringField({ record: body, keys: ['text', 'reply'] });
    if (text.length === 0 && rawFiles.length === 0) {
      await httpCore.fail(reply, 400, 'text 与 files 不能同时为空'); return undefined;
    }
    const auth = httpCore.requestAuth(bus, req);
    const result = await deliverReply({ bus, auth, body, id, text, rawFiles, groupReplyHandler });
    if (!result.ok) reply.code(502);
    return result;
  });

  routes.post('/api/relay/agents/register', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const auth = httpCore.requestAuth(bus, req);
    const asked = recordUtils.readStringField({ record: body, keys: ['workerId', 'worker_id'] });
    const workerId = resolveWorkerId(auth, asked);
    if (workerId.length === 0) { await httpCore.fail(reply, 400, 'workerId 不能为空'); return undefined; }
    if (workerId.length > 128) { await httpCore.fail(reply, 400, 'workerId 过长'); return; }
    pruneAgents();
    const agent = {
      workerId,
      name: recordUtils.readTextWithFallback({ record: body, keys: ['name'], fallback: workerId }).slice(0, 128),
      lastSeenAt: Date.now(),
    };
    recordUtils.setBoundedMap(registeredAgents, workerId, agent, 512);
    return { ok: true, agent, endpoints: { inbox: '/api/relay/inbox', reply: '/api/relay/reply' } };
  });

  routes.get('/api/relay/agents', async (req) => {
    pruneAgents();
    const { workerId } = httpCore.requestAuth(bus, req);
    const agents = [...registeredAgents.values()].filter((agent) => !workerId || agent.workerId === workerId)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return { ok: true, count: agents.length, agents };
  });

  return {
    notifyWaiters,
    waitForInboxWake,
    setGroupReplyHandler(handler: GroupReplyHandler) { groupReplyHandler = handler; },
    getGroupReplyHandler: () => groupReplyHandler,
  };
}
