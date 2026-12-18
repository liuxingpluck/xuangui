/**
 * 玄圭 AI 外部持续 AI 一站式 HTTP 工具网关（归属 `ch_web_api` 插件目录）：
 * 1. `GET /api/ext/overview`：返回工作区、活跃话题、分配对话审计记录、未完成清单、聚焦画布与待处理中继统计；
 * 2. `GET /api/ext/pull`：一站式拉取待处理 `relay_messages`（支持 `waitMs` 事件唤醒长轮询）及最新聚焦卡与待办清单快照；
 * 3. `POST /api/ext/push`：单次调用按需完成对话写入/中继回复、工作清单增改、聚焦画布卡片与轮次快照更新并实时推送前端刷新；
 * 4. 所有路由首行强制执行 `httpCore.assertSessionRequestAuthorized({ bus, req })`（支持 Bearer 与 `/api/` `?token=`）。
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Bus } from '../../Bus.ts';
import { 执行外部推送 } from '../../flow/D6_ExternalAI.ts';
import type { ChecklistItem, StoredSessionSummary, WorkspaceSummary } from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import { readUpstreamObject } from './UpstreamBody.ts';
import { registerAppReleaseRoutes } from './AppReleaseRoutes.ts';
import { registerEarSyncRoutes } from './EarSyncRoutes.ts';
import type { WaitForInbox } from './RelayRoutes.ts';
import { type GroupReplyHandler, resolveWorkerId, 统计待处理中继, 读取中继收件 } from './RelayDelivery.ts';


// ======================================= 1. 网关常量与共享快照查询辅助 =======================================

const DEFAULT_PULL_LIMIT = 50;
const MAX_PULL_LIMIT = 200;
const MAX_LONG_POLL_MS = 30_000;
const MAX_OVERVIEW_SESSIONS = 120;
const MAX_TODO_CHECKLISTS = 40;

function scoped(auth: httpCore.HttpAuthContext): boolean {
  return !auth.allowedBots.includes('*') || !auth.allowedWorkspaces.includes('*');
}

function visibleBoards(bus: Bus, auth: httpCore.HttpAuthContext) {
  const config = httpCore.readConfig(bus, '按授权机器人筛选外部画布');
  const boards = boardUtils.listAllChannelFocusBoards({ bus, from: 'ch_web_api' });
  return boards.channels.filter((board) => httpCore.canUseBot(auth, config, board.channelId));
}

async function checkPushScope(bus: Bus, body: Record<string, unknown>, auth: httpCore.HttpAuthContext) {
  if (auth.role === 'boss_admin') return;
  const field = (record: Record<string, unknown>, ...keys: string[]) => recordUtils.readStringField({ record, keys });
  resolveWorkerId(auth, field(body, 'workerId', 'worker_id'));
  if (!scoped(auth)) return;
  if (body.checklist || body.checklists) httpCore.requireRoles(auth, ['boss_admin']);
  const chat = recordUtils.isPlainObject(body.chat) ? body.chat : body;
  const snapshot = recordUtils.toPlainObject(body.turnSnapshot ?? body.turn_snapshot);
  const cfg = httpCore.readConfig(bus, '按授权范围核对外部推送的目标');
  const fallback = cfg.bots[0]?.id || 'default';
  if (body.focusCards || body.focus_cards || body.turnSnapshot || body.turn_snapshot) {
    const bot = field(body, 'focusBotId', 'focus_bot_id', 'channelId', 'channel_id', 'botId', 'bot_id') || fallback;
    httpCore.authorizedBotId(bus, auth, bot);
  }
  if (!body.replyId && !body.reply_id && field(chat, 'text', 'reply', 'message', 'content')) {
    httpCore.authorizedBotId(bus, auth, field(chat, 'botId', 'bot_id') || fallback);
  }
  for (const obj of [body, chat, snapshot]) {
    const ws = field(obj, 'workspaceId', 'workspace_id', 'workspace');
    if (ws && !httpCore.allows(auth.allowedWorkspaces, ws)) httpCore.requireRoles(auth, ['boss_admin']);
    await httpCore.assertSessionScope(bus, auth, field(obj, 'sessionId', 'session_id'));
  }
}

/** 读取未完成工作清单快照（checklist 插件离线或异常时安全返回空数组）。 */
function readTodoChecklists(bus: Bus, limit = MAX_TODO_CHECKLISTS): readonly ChecklistItem[] {
  if (!httpCore.isPluginOnline({ bus, pluginName: 'checklist', reason: '外部 AI 网关读取待办清单前检查 checklist 在线' })) {
    return [];
  }
  try {
    const res = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'listItems', args: [{ status: 'todo' }],
      reason: '外部 AI 网关读取未完成工作清单快照',
    });
    return res.items.slice(0, limit);
  } catch {
    return [];
  }
}

/** 按工作区与机器人条件拉取最近会话摘要列表，并拆分为活跃话题与分配对话审计记录。 */
async function readTopicsAndDispatcherLogs(bus: Bus, workspace: string, botId: string, limit: number) {
  let rawList: StoredSessionSummary[] = [];
  if (httpCore.isPluginOnline({ bus, pluginName: 'session-store', reason: '外部 AI 网关读取会话概览前检查 session-store 在线' })) {
    rawList = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'listRecentSessions',
      args: [{ botId: botId || undefined, limit: Math.min(MAX_OVERVIEW_SESSIONS,
        Math.max(limit * 2, 40)), includeArchived: false }],
      reason: '外部 AI 网关读取最近未归档会话与分配审计记录',
    });
  }
  let filtered;
  if (workspace.length > 0 && workspace !== 'all') {
    filtered = rawList.filter((s) => (s.workspaceId || s.workspace || 'default') === workspace);
  } else {
    filtered = rawList;
  }
  const activeTopics: StoredSessionSummary[] = [];
  const dispatcherLogs: StoredSessionSummary[] = [];
  for (const item of filtered) {
    const metaRole = typeof item.meta.sessionRole === 'string' ? item.meta.sessionRole : '';
    const role = item.sessionRole ?? metaRole;
    if (role === 'dispatcher') {
      if (dispatcherLogs.length < limit) dispatcherLogs.push(item);
    } else if (activeTopics.length < limit) {
      activeTopics.push(item);
    }
  }
  return { activeTopics, dispatcherLogs };
}

/** 统一执行外部 AI 网关异常捕获与状态码映射。 */
async function sendGatewayError(reply: FastifyReply, err: unknown, fallbackMessage: string): Promise<void> {
  const mapped = httpCore.mapPluginRouteError({
    err, fallbackMessage, extraBadRequestHints: ['至少需要提供', '无效', '不存在'],
  });
  await httpCore.fail(reply, mapped.statusCode, mapped.errorText);
}




// ======================================= 3. 注册外部持续 AI HTTP 工具网关路由 =======================================

/** 注册 `/api/ext/overview`、`/api/ext/pull`、`/api/ext/push` 外部持续 AI 网关路由。 */
export function registerExternalAiRoutes(deps: {
  readonly app: FastifyInstance;                                         /** Fastify 实例 */
  readonly bus: Bus;                                                     /** 强类型总线门面 */
  readonly waitForInboxWake: WaitForInbox;                               /** 等待中继新收件 */
  readonly getGroupReplyHandler: () => GroupReplyHandler | undefined;    /** 获取群聊回写 */
}): void {
  const { app, bus, waitForInboxWake, getGroupReplyHandler } = deps;

  app.get('/api/ext/overview', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const q = recordUtils.toPlainObject(req.query);
      const workspace = recordUtils.readTextWithFallback({
        record: q, keys: ['workspace', 'workspaceId', 'workspace_id'], fallback: 'default',
      });
      const botId = recordUtils.readStringField({ record: q, keys: ['botId', 'bot_id'] });
      const limit = httpCore.parseBoundedPosInt(q.limit, 20, 100);

      let workspaces: WorkspaceSummary[] = [];
      if (httpCore.isPluginOnline({ bus, pluginName: 'workspaces', reason: '外部 AI 概览检查 workspaces 是否在线' })) {
        workspaces = await bus.CallFn({
          from: 'ch_web_api', plugin: 'workspaces', fn: 'listWorkspaces', args: [],
          reason: '外部 AI 网关读取工作区摘要清单',
        });
      }
      const auth = httpCore.requestAuth(bus, req);
      const snapshot = await readTopicsAndDispatcherLogs(bus, workspace, botId, limit);
      const visible = (s: StoredSessionSummary) => httpCore.canUseSession(
        auth, s.meta.subjectId, s.currentBotId, s.workspaceId || s.workspace,
      );
      const activeTopics = snapshot.activeTopics.filter(visible);
      const dispatcherLogs = snapshot.dispatcherLogs.filter(visible);
      workspaces = workspaces.filter((ws) => httpCore.allows(auth.allowedWorkspaces, ws.id));
      if (auth.role === 'worker') workspaces = workspaces.map((ws) => ({ ...ws, apiConfig: undefined }));
      const checklists = scoped(auth) ? [] : readTodoChecklists(bus, MAX_TODO_CHECKLISTS);
      const focusBoards = visibleBoards(bus, auth);
      const toolsCount = bus.CallFn({
        from: 'ch_web_api', plugin: 'tools', fn: 'listAll', args: [],
        reason: '外部 AI 网关统计已注册工具总数',
      }).length;
      const pendingRelayCount = 统计待处理中继(bus, auth);

      await reply.code(200).send({
        ok: true, workspace, workspaces, activeTopics, dispatcherLogs,
        checklists, focusBoards, toolsCount, pendingRelayCount,
      });
    } catch (err) {
      await sendGatewayError(reply, err, '获取外部 AI 全局概览失败');
    }
  });

  app.get('/api/ext/pull', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const q = recordUtils.toPlainObject(req.query);
      const auth = httpCore.requestAuth(bus, req);
      const asked = recordUtils.readStringField({ record: q, keys: ['workerId', 'worker_id'] });
      const workerId = resolveWorkerId(auth, asked);
      const botId = recordUtils.readStringField({ record: q, keys: ['botId', 'bot_id'] });
      const state = recordUtils.readStringField({ record: q, keys: ['state'] }) || 'pending';
      const limit = httpCore.parseBoundedPosInt(q.limit, DEFAULT_PULL_LIMIT, MAX_PULL_LIMIT);
      const waitMs = httpCore.parseBoundedPosInt(q.waitMs ?? q.wait_ms, 0, MAX_LONG_POLL_MS);

      if (botId) httpCore.authorizedBotId(bus, auth, botId);
      const queryRelay = () => 读取中继收件({ bus, auth, workerId, state, limit, botId });
      let items = queryRelay();
      if (items.length === 0 && waitMs > 0) {
        await waitForInboxWake(workerId, waitMs, req);
        items = queryRelay();
      }
      const lastId = items.length > 0 ? Number(items[items.length - 1]?.id ?? 0) : 0;
      let focusBoard;
      if (botId.length > 0) {
        focusBoard = boardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId });
      } else {
        focusBoard = null;
      }
      const focusBoards = visibleBoards(bus, auth);
      const todoChecklists = scoped(auth) ? [] : readTodoChecklists(bus, 30);

      await reply.code(200).send({
        ok: true, count: items.length, lastId, items, focusBoard, focusBoards, todoChecklists,
      });
    } catch (err) {
      await sendGatewayError(reply, err, '外部 AI 拉取任务与快照失败');
    }
  });

  app.post('/api/ext/push', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const body = await httpCore.requireJsonBody(req, reply);
      if (!body) return;

      const auth = httpCore.requestAuth(bus, req);
      await checkPushScope(bus, body, auth);
      const result = await 执行外部推送({ bus, auth, body, getGroupReplyHandler });
      await reply.code(result.status).send(result.body);
    } catch (err) {
      await sendGatewayError(reply, err, '外部 AI 推送执行失败');
    }
  });

  // 4. 移动端公网语音转写与总结代理网关（/api/voice/*）
  app.get('/api/voice/ping', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const cfg = httpCore.readConfig(bus, '移动端探测语音网关连通性');
      const voiceRec = recordUtils.toPlainObject(cfg.raw.voice_asr);
      const serviceUrl = recordUtils.readStringField({ record: voiceRec, keys: ['service_url', 'serviceUrl'] });
      await reply.code(200).send({ ok: true, service: 'xgai-voice-gateway',
        asrConfigured: serviceUrl.length > 0, ts: Date.now() });
    } catch (err) {
      await sendGatewayError(reply, err, '语音网关探测失败');
    }
  });

  app.post('/api/voice/transcribe', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const body = await httpCore.requireJsonBody(req, reply);
      if (!body) return;
      const rawB64 = recordUtils.readStringField({
        record: body, keys: ['wavBase64', 'wav_base64', 'audioBase64', 'audio_base64'],
      });
      if (rawB64.length === 0) {
        await httpCore.fail(reply, 400, '缺少 wavBase64 音频数据');
        return;
      }
      const cleanB64 = rawB64.replace(/^data:[^;,]+;base64,/iu, '').trim();
      if (cleanB64.length > 20 * 1024 * 1024) {
        await httpCore.fail(reply, 413, '音频超过 15 MiB 上限');
        return;
      }
      if (cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(cleanB64)) {
        await httpCore.fail(reply, 400, '音频 Base64 编码无效');
        return;
      }
      const wavBuf = Buffer.from(cleanB64, 'base64');
      if (wavBuf.toString('latin1', 0, 4) !== 'RIFF' || wavBuf.toString('latin1', 8, 12) !== 'WAVE') {
        await httpCore.fail(reply, 400, '音频缺少 RIFF/WAVE 文件头');
        return;
      }
      const cfg = httpCore.readConfig(bus, '移动端语音转写读取本地 ASR 配置');
      const voiceRec = recordUtils.toPlainObject(cfg.raw.voice_asr);
      const serviceUrl = recordUtils.readStringField({ record: voiceRec, keys: ['service_url', 'serviceUrl'] })
        || 'http://127.0.0.1:30220/v1/audio/transcriptions';
      const defaultModel = recordUtils.readStringField({ record: voiceRec, keys: ['service_model', 'serviceModel'] })
        || 'qwen3-asr-1.7b';
      const reqModel = recordUtils.readStringField({ record: body, keys: ['model'] }) || defaultModel;
      const language = recordUtils.readStringField({ record: body, keys: ['language'] }) || 'zh';
      const prompt = recordUtils.readStringField({ record: body, keys: ['prompt'] });

      const signal = AbortSignal.timeout(45_000);
      const callUpstream = async (targetModel: string): Promise<Response> => {
        const form = new FormData();
        form.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'segment.wav');
        form.append('model', targetModel);
        form.append('language', language);
        if (prompt.length > 0) form.append('prompt', prompt);
        return fetch(serviceUrl, { method: 'POST', body: form, signal, redirect: 'error' });
      };

      let up = await callUpstream(reqModel);
      if (up.status >= 500 && reqModel !== 'sherpa-zipformer') {
        await up.body?.cancel().catch(() => undefined);
        up = await callUpstream('sherpa-zipformer');
      }
      if (!up.ok) {
        await up.body?.cancel().catch(() => undefined);
        await httpCore.fail(reply, 502, `上游语音服务返回 HTTP ${String(up.status)}`);
        return;
      }
      const parsed = await readUpstreamObject(up);
      if (typeof parsed.text !== 'string') {
        await httpCore.fail(reply, 502, '上游语音服务未返回有效转写文本');
        return;
      }
      await reply.code(200).send({
        ok: true,
        text: recordUtils.readStringField({ record: parsed, keys: ['text'] }),
        ...(Array.isArray(parsed.speaker_embedding) && { speaker_embedding: parsed.speaker_embedding }),
        ...(parsed.multi_speaker === true ? { multi_speaker: true } : {}),
      });
    } catch (err) {
      await sendGatewayError(reply, err, '移动端语音转写转发失败');
    }
  });

  app.post('/api/voice/chat', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const body = await httpCore.requireJsonBody(req, reply);
      if (!body) return;
      const cfg = httpCore.readConfig(bus, '移动端总结与建议读取上游模型网关配置');
      const providers = recordUtils.toPlainObject(cfg.raw.providers);
      const magpie = recordUtils.toPlainObject(providers.magpie);
      const baseUrl = (recordUtils.readStringField({ record: magpie, keys: ['base_url', 'baseUrl'] })
        || 'http://127.0.0.1:3425/v1').replace(/\/+$/u, '');
      const apiKey = recordUtils.readStringField({ record: magpie, keys: ['api_key', 'apiKey'] });
      const url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
      if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 256) {
        await httpCore.fail(reply, 400, 'messages 需包含 1 至 256 条消息');
        return;
      }
      const messages = body.messages.map((item: unknown) => {
        const { role, content } = recordUtils.toPlainObject(item);
        const validRole = typeof role === 'string' && ['system', 'user', 'assistant'].includes(role);
        if (!validRole || typeof content !== 'string') {
          throw httpCore.createRouteError({ statusCode: 400, message: '语音总结消息格式无效' });
        }
        return { role, content };
      });
      const payload: Record<string, unknown> = {
        messages, stream: false,
        model: recordUtils.readTextWithFallback({
          record: body, keys: ['model'], fallback: 'bailian-token-plan/deepseek-v4.1-flash',
        }),
      };
      for (const key of ['temperature', 'top_p', 'max_tokens']) {
        if (typeof body[key] === 'number' && Number.isFinite(body[key])) payload[key] = body[key];
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey.length > 0) headers.Authorization = `Bearer ${apiKey}`;
      const up = await fetch(url, {
        method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(90_000), redirect: 'error',
      });
      if (!up.ok) {
        await up.body?.cancel().catch(() => undefined);
        const status = [400, 409, 413, 429, 502, 503, 504].includes(up.status) ? up.status : 502;
        await httpCore.fail(reply, status, '上游语音总结请求失败');
        return;
      }
      const response = await readUpstreamObject(up);
      await reply.code(up.status).send(response);
    } catch (err) {
      await sendGatewayError(reply, err, '移动端 AI 总结与建议转发失败');
    }
  });

  registerAppReleaseRoutes({ app, bus });
  registerEarSyncRoutes({ app, bus });
}
