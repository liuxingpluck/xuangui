/** D1 · 路由解析参数并鉴权。本文件处理新消息、停止和恢复，追加与唤醒共用 B2。 */
import { 追加并运行 } from './B2_Session.ts';
import type { Bus } from '../Bus.ts';
import * as tracer from '../trace/Tracer.ts';
import type { SessionInstance, SessionState, ThinkingEffort } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as workspaceAgentReply from '../plugins/ch_web_api/WorkspaceAgentReply.ts';


// ======================================= 新消息交给 B1，外部请求独立合并并保留审批 =======================================
/** 外部请求固定为审批模式，避免不同客户共用合并窗口。 */
export function postMessageAsync({ bus, body, requestedBotId, requestedModel, messageText, cleanForkId }: {
  bus: Bus;                         /** 跨插件调用 */
  body: Record<string, unknown>;    /** 已校验的请求体 */
  requestedBotId?: string;          /** 指定机器人 */
  requestedModel?: string;          /** 指定模型 */
  messageText: string;              /** 消息正文 */
  cleanForkId?: string;             /** 已验证的父会话编号 */
}) {
  const extScope = workspaceAgentReply.extractExternalCallScope(body);
  let executionMode: 'auto' | 'approve' = 'approve';
  if (!extScope.hasExternalContext && body.executionMode === 'auto') executionMode = 'auto';
  // 新对话交给 B1 统一解析机器人、模型和默认思考档位。
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
  const sourceLocation = tracer.ResolveEntryLocation('POST /api/message/async');
  const shouldIsolateMerge = body.noMerge === true || extScope.hasExternalContext;
  let extMetadata: Record<string, unknown> | undefined;
  if (extScope.hasExternalContext) {
    extMetadata = {
      sessionAudience: 'external', isOwner: false,
      externalContext: extScope.compactContext ?? body.context,
    };
  }
  return bus.CallFn({
    from: 'ch_web_api', plugin: 'bots', fn: 'receiveMessage',
    args: [{
      channel: extScope.hasExternalContext ? 'agent-http' : 'web',
      botId: requestedBotId, text: messageText, model: requestedModel,
      sender: extScope.sender, scopeKey: extScope.scopeKey,
      mergeKey: shouldIsolateMerge ? recordUtils.generateId20() : undefined,
      metadata: extMetadata,
      thinkingEffort, executionMode, forkFromSessionId: cleanForkId,
      entryTrace: {
        channel: 'web', endpoint: 'POST /api/message/async', handler: 'SessionRoutes.postMessageAsync',
        sourceLocation, callChain: ['SessionRoutes.postMessageAsync', 'bots.receiveMessage'],
      },
    }],
    reason: '委托 bots.receiveMessage 统一收件、1 秒合并并开跑 20 位并发会话',
  });
}


// ======================================= 停止运行中的会话 =======================================
/** 仅停止正在运行的目标，返回实际状态。 */
export function stopSession({ bus, sessionId }: { bus: Bus; sessionId: string }) {
  const mem = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [sessionId], reason: '查找活跃会话执行主动停止',
  });
  const stopped = mem?.row.state === 'running';
  if (stopped) mem.stop('用户手动停止');
  return { ok: true, sessionId, stopped, state: mem?.row.state ?? 'idle' };
}


// ======================================= 继续会话 =======================================
/** 解析目标后才允许修改本次执行权限。 */
export async function appendMessage(input: Parameters<typeof resolveSessionForAppend>[0] & {
  content: string;           /** 追加正文 */
  executionMode: unknown;    /** 请求的执行权限 */
}) {
  const result = await resolveSessionForAppend(input);
  if (!result.ok) return result;
  const { session } = result;
  const { content, executionMode } = input;
  if (executionMode === 'auto' || executionMode === 'approve') {
    session.写入扩展数据({ key: 'executionMode', value: executionMode });
  }
  追加并运行({ session, content, source: 'http' });
  return result;
}


// ======================================= 续聊时恢复会话并按请求切换机器人和模型 =======================================
/**
 * 获取或从 `session-store` 冷恢复目标会话实例，按入参动态切换机器人/模型/思考档位并校验归档态。
 * 调用方：`POST /api/sessions/:id/messages` 与工作区外部客户会话续聊入口。
 */
export async function resolveSessionForAppend(input: {
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly sessionId: string;                                         /** 目标会话 ID */
  readonly requestedModel?: string;                                   /** 可选动态模型覆盖 */
  readonly requestedBotId?: string;                                   /** 可选动态机器人覆盖 */
  readonly requestedThinkingEffort?: ThinkingEffort;                  /** 可选思考强度覆盖 */
}): Promise<
  | { readonly ok: true; readonly session: SessionInstance }
  | { readonly ok: false; readonly statusCode: number; readonly error: string }
> {
  // 1. 优先命中内存缓存，未命中时从 SQLite 历史轨迹执行会话冷恢复
  const { bus, sessionId } = input;
  const cleanModel = typeof input.requestedModel === 'string' ? input.requestedModel.trim() : '';
  const cleanBotId = typeof input.requestedBotId === 'string' ? input.requestedBotId.trim() : '';

  let session = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [sessionId], reason: '追加多轮对话前优先查找内存中已缓存的会话实例',
  });
  if (session === undefined) {
    const detail = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
      reason: '内存未命中目标会话，从 session-store 读取完整历史轨迹执行冷恢复',
    });
    if (detail === undefined) return { ok: false, statusCode: 404, error: 'session_not_found' };
    if (detail.state === 'archived' || detail.archived === true) {
      return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
    }
    const restoredMeta: Record<string, unknown> = { ...detail.meta };
    for (const key of ['externalTurnActive', 'externalDelivered', 'externalDeliveredText', 'externalTurnSteps',
      'externalMaxTurnSteps']) delete restoredMeta[key];
    if (detail.botId.length > 0) restoredMeta.botId = detail.botId;
    if (detail.botName.length > 0) restoredMeta.botName = detail.botName;
    const effectiveWs = recordUtils.readNonEmptyText({ value: detail.workspaceId, fallback: detail.workspace });
    if (effectiveWs.length > 0) { restoredMeta.workspace = effectiveWs; restoredMeta.workspaceId = effectiveWs; }
    if (detail.channel.length > 0) restoredMeta.channel = detail.channel;
    const restoredEffort = recordUtils.normalizeThinkingEffort({
      value: detail.thinkingEffort ?? detail.meta.thinkingEffort,
    });
    restoredMeta.thinkingEffort = restoredEffort;
    session = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'create',
      args: [{
        id: detail.id, kind: detail.kind, model: cleanModel.length > 0 ? cleanModel : detail.model,
        thinkingEffort: restoredEffort, originBotId: detail.originBotId,
        currentBotId: detail.currentBotId, handledBotIds: detail.handledBotIds, meta: restoredMeta,
        seed: {
          state: detail.state, steps: detail.steps, reply: detail.reply,
          title: detail.title, titleSource: detail.titleSource,
          archived: detail.archived, archivedAt: detail.archivedAt, thinkingEffort: restoredEffort,
          originBotId: detail.originBotId, currentBotId: detail.currentBotId,
          handledBotIds: detail.handledBotIds, messages: detail.transcript,
        },
      }],
      reason: '依据 session-store 历史消息轨迹在内存中冷恢复已有会话实例',
    });
  }


  // 2. 拦截已归档会话，并按本次续聊请求动态切换归属机器人与目标模型
  if (session.row.state === 'archived' || session.row.archived === true || session.读取扩展数据('archived') === true) {
    return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
  }
  if (cleanBotId.length > 0) {
    const pickedBot = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [cleanBotId], reason: '追加会话消息切换机器人前核验目标机器人已配置存在',
    });
    if (pickedBot === undefined) return { ok: false, statusCode: 404, error: `指定的机器人不存在：${cleanBotId}` };
    session.switchCurrentBot({ botId: pickedBot.id, botName: pickedBot.name });
  }
  if (cleanModel.length > 0) session.row.model = cleanModel;
  if (session.row.model.trim().length === 0) {
    const fallback = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'resolveBotAndModel',
      args: [{ botId: session.row.currentBotId, allowEmptyModel: true }], reason: '已有会话未绑定模型时按当前机器人与全局默认模型兜底解析',
    });
    if (fallback.model.length > 0) session.row.model = fallback.model;
  }
  if (session.row.model.trim().length === 0) {
    return { ok: false, statusCode: 400, error: '会话未指定可用模型，请在请求体传入 model 或配置默认模型' };
  }


  // 3. 解析并写回本轮生效的思考强度档位（优先显式入参，缺省按目标模型次高档推演）
  const currentEffort = session.读取扩展数据('thinkingEffort');
  let nextEffort: ThinkingEffort | undefined;
  if (input.requestedThinkingEffort !== undefined && input.requestedThinkingEffort !== 'default') {
    nextEffort = input.requestedThinkingEffort;
  } else if (
    input.requestedThinkingEffort === 'default' || cleanModel.length > 0
    || currentEffort === undefined || currentEffort === 'default'
  ) {
    nextEffort = modelCapabilities.解析思考档位({ bus, from: 'ch_web_api', model: session.row.model });
  }
  if (nextEffort !== undefined) session.写入扩展数据({ key: 'thinkingEffort', value: nextEffort });
  return { ok: true, session };
}


/** 解析并校验外部工具调用绑定会话（传入合法 20 位 ID 则复用，否则新建临时隔离会话）。 */
function resolveToolExecSession(bus: Bus, botId: string, sessionId: string): {
  readonly session: SessionInstance;                                  /** 目标会话实例 */
  readonly created: boolean;                                          /** 是否本次临时创建 */
  readonly prevState: SessionState;                                   /** 调用前状态 */
} {
  if (recordUtils.ID20_RE.test(sessionId)) {
    const existing = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [sessionId], reason: '外部 HTTP 工具调用复用指定 20 位会话上下文',
    });
    if (existing !== undefined) return { session: existing, created: false, prevState: existing.row.state };
  }
  let workspaceId = 'default';
  const resolvedBotId = botId.length > 0 ? botId : 'default';
  if (botId.length > 0) {
    const picked = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '为外部 HTTP 工具调用匹配所属机器人与工作区范围',
    });
    if (picked !== undefined && picked.workspace.trim().length > 0) workspaceId = picked.workspace.trim();
  }
  const createdSession = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', originBotId: resolvedBotId, currentBotId: resolvedBotId,
      meta: { botId: resolvedBotId, workspace: workspaceId, workspaceId, channel: 'http_tool' },
    }],
    reason: '为外部 HTTP 工具调用创建受控会话容器',
  });
  return { session: createdSession, created: true, prevState: createdSession.row.state };
}


// ======================================= 外部工具调用，临时标记运行并恢复原会话 =======================================
/** 工具执行期间保留原对话，结束时恢复原有消息和状态。 */
export async function executeHttpTool({ bus, botId, sessionId, toolName, args, signal }: {
  bus: Bus;                         /** 跨插件调用 */
  botId: string;                    /** 机器人编号 */
  sessionId: string;                /** 会话编号 */
  toolName: string;                 /** 工具名称 */
  args: Record<string, unknown>;    /** 工具参数 */
  signal: AbortSignal;              /** 取消信号 */
}) {
  const ctx = resolveToolExecSession(bus, botId, sessionId);
  if (ctx.prevState === 'archived' || ctx.session.row.archived) return;
  if (ctx.prevState !== 'running') ctx.session.row.state = 'running';
  let outcome;
  try {
    const toolCall = {
      id: recordUtils.generateId20(), name: toolName, arguments: args,
    };
    outcome = await bus.CallFn({
      from: 'ch_web_api', plugin: 'tools', fn: 'execute',
      args: [{ call: toolCall, session: ctx.session, signal }], reason: '外部 HTTP 接口按机器人与会话边界安全执行已注册工具',
    });
  } finally {
    if (ctx.prevState !== 'running') {
      ctx.session.row.state = ctx.prevState === 'idle' ? 'done' : ctx.prevState;
    }
  }
  return {
    ok: !outcome.isError, name: toolName, isError: outcome.isError, text: outcome.text, sessionId: ctx.session.row.id,
  };
}
