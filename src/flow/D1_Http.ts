/** D1 · 路由解析参数并鉴权。本文件处理新消息、停止和恢复，追加与唤醒共用 B2。 */
import { createFlowSession, 恢复会话, 追加并运行 } from './B2_Session.ts';
import type { Bus } from '../Bus.ts';
import * as tracer from '../trace/Tracer.ts';
import type { SessionInstance, ThinkingEffort } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as workspaceAgentReply from '../plugins/ch_web_api/WorkspaceAgentReply.ts';


// ======================================= 新消息交给 B1，外部请求独立合并并保留审批 =======================================
/** 外部请求固定为审批模式，避免不同客户共用合并窗口。 */
export function postMessageAsync({
  bus, body, requestedBotId, requestedModel, messageText, cleanForkId, subjectId,
}: {
  subjectId?: string;               /** 受邀主体标识 */
  bus: Bus;                         /** 跨插件调用 */
  body: Record<string, unknown>;    /** 已校验的请求体 */
  requestedBotId?: string;          /** 指定机器人 */
  requestedModel?: string;          /** 指定模型 */
  messageText: string;              /** 消息正文 */
  cleanForkId?: string;             /** 已验证的父会话编号 */
}) {
  const extScope = workspaceAgentReply.extractExternalCallScope(body);
  let executionMode: 'auto' | 'approve' = 'approve';
  if (!subjectId && !extScope.hasExternalContext && body.executionMode === 'auto') executionMode = 'auto';
  // 新对话交给 B1 统一解析机器人、模型和默认思考档位。
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
  const sourceLocation = tracer.ResolveEntryLocation('POST /api/message/async');
  let scopeKey = extScope.scopeKey;
  if (subjectId) scopeKey = JSON.stringify(['invited', subjectId, extScope.scopeKey]);
  const shouldIsolateMerge = body.noMerge === true || extScope.hasExternalContext;
  let extMetadata: Record<string, unknown> | undefined;
  if (subjectId || extScope.hasExternalContext) {
    extMetadata = {
      subjectId,
      sessionAudience: 'external', isOwner: false,
      externalContext: extScope.compactContext ?? body.context,
    };
  }
  return bus.CallFn({
    from: 'ch_web_api', plugin: 'bots', fn: 'receiveMessage',
    args: [{
      channel: extScope.hasExternalContext ? 'agent-http' : 'web',
      botId: requestedBotId, text: messageText, model: requestedModel,
      sender: subjectId || extScope.sender,
      scopeKey,
      mergeKey: shouldIsolateMerge ? recordUtils.generateId20() : undefined,
      metadata: extMetadata,
      thinkingEffort, executionMode, forkFromSessionId: cleanForkId,
      newSession: body.newSession === true,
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
  const stopped = mem?.hasActiveOrPendingRun === true;
  if (stopped) mem.stop('用户手动停止');
  return { ok: true, sessionId, stopped, state: mem?.row.state ?? 'idle' };
}


// ======================================= 继续会话 =======================================
/** 解析目标后才允许修改本次执行权限。 */
export async function appendMessage(input: Parameters<typeof resolveSessionForAppend>[0] & {
  content: string;           /** 追加正文 */
  executionMode: unknown;    /** 请求的执行权限 */
}) {
  // 活跃会话的设置与消息同步入队，避免恢复期间收到停止后又预约旧追问。
  const cached = input.bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [input.sessionId], reason: '同步追加到内存中的活跃会话',
  });
  let result;
  if (cached) result = applyAppendSettings(input, cached);
  else result = await resolveSessionForAppend(input);
  if (!result.ok) return result;
  追加并运行({ session: result.session, content: input.content, source: 'http' });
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
  readonly executionMode?: unknown;                                   /** 可选执行权限 */
  readonly requestedModel?: string;                                   /** 可选动态模型覆盖 */
  readonly requestedBotId?: string;                                   /** 可选动态机器人覆盖 */
  readonly requestedThinkingEffort?: ThinkingEffort;                  /** 可选思考强度覆盖 */
}): Promise<
  | { readonly ok: true; readonly session: SessionInstance }
  | { readonly ok: false; readonly statusCode: number; readonly error: string }
> {
  const { bus, sessionId } = input;
  const result = await 恢复会话({ bus, from: 'ch_web_api', sessionId });
  if (!result.ok) return result;
  return applyAppendSettings(input, result.session);
}


function applyAppendSettings(
  input: Parameters<typeof resolveSessionForAppend>[0], session: SessionInstance,
): Awaited<ReturnType<typeof resolveSessionForAppend>> {
  const { bus } = input;
  const cleanModel = typeof input.requestedModel === 'string' ? input.requestedModel.trim() : '';
  const cleanBotId = typeof input.requestedBotId === 'string' ? input.requestedBotId.trim() : '';

  // 1. 拦截已归档会话，并按本次续聊请求动态切换归属机器人与目标模型
  if (session.row.state === 'archived' || session.row.archived === true || session.读取扩展数据('archived') === true) {
    return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
  }
  let bot;
  if (cleanBotId.length > 0) {
    const pickedBot = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [cleanBotId], reason: '追加会话消息切换机器人前核验目标机器人已配置存在',
    });
    if (pickedBot === undefined) return { ok: false, statusCode: 404, error: `指定的机器人不存在：${cleanBotId}` };
    bot = { botId: pickedBot.id, botName: pickedBot.name };
  }
  let model = cleanModel || session.row.model;
  if (model.trim().length === 0) {
    const fallback = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'resolveBotAndModel',
      args: [{ botId: bot?.botId ?? session.row.currentBotId, allowEmptyModel: true }],
      reason: '已有会话未绑定模型时按当前机器人与全局默认模型兜底解析',
    });
    model = fallback.model;
  }
  if (model.trim().length === 0) {
    return { ok: false, statusCode: 400, error: '会话未指定可用模型，请在请求体传入 model 或配置默认模型' };
  }


  // 2. 解析并写回本轮生效的思考强度档位（优先显式入参，缺省按目标模型次高档推演）
  const currentEffort = session.读取扩展数据('thinkingEffort');
  let nextEffort: ThinkingEffort | undefined;
  if (input.requestedThinkingEffort !== undefined && input.requestedThinkingEffort !== 'default') {
    nextEffort = input.requestedThinkingEffort;
  } else if (
    input.requestedThinkingEffort === 'default' || cleanModel.length > 0
    || currentEffort === undefined || currentEffort === 'default'
  ) {
    nextEffort = modelCapabilities.解析思考档位({ bus, from: 'ch_web_api', model });
  }
  let executionMode: 'auto' | 'approve' | undefined;
  if (input.executionMode === 'auto' || input.executionMode === 'approve') executionMode = input.executionMode;
  session.queueTurnSettings({
    ...(executionMode && { executionMode }),
    ...(bot && { bot }),
    ...((cleanModel || model !== session.row.model) && { model }),
    ...(nextEffort && { thinkingEffort: nextEffort }),
  });
  return { ok: true, session };
}


/** 解析并校验外部工具调用绑定会话（传入合法 20 位 ID 则复用，否则新建临时隔离会话）。 */
function resolveToolExecSession(bus: Bus, botId: string, sessionId: string): SessionInstance {
  if (recordUtils.ID20_RE.test(sessionId)) {
    const existing = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [sessionId], reason: '外部 HTTP 工具调用复用指定 20 位会话上下文',
    });
    if (existing !== undefined) return existing;
  }
  let workspaceId = 'default';
  const resolvedBotId = botId.length > 0 ? botId : 'default';
  if (botId.length > 0) {
    const picked = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '为外部 HTTP 工具调用匹配所属机器人与工作区范围',
    });
    if (picked !== undefined && picked.workspace.trim().length > 0) workspaceId = picked.workspace.trim();
  }
  return createFlowSession({
    bus, from: 'ch_web_api', kind: 'front', botId: resolvedBotId, workspace: workspaceId,
    channel: 'http_tool', reason: '为外部 HTTP 工具调用创建受控会话容器',
  });
}


// ======================================= 独立工具调用 =======================================
/** 独立调用只使用自身请求的取消信号，不占用或改写对话运行状态。 */
export async function executeHttpTool({ bus, botId, sessionId, toolName, args, signal }: {
  bus: Bus;                         /** 跨插件调用 */
  botId: string;                    /** 机器人编号 */
  sessionId: string;                /** 会话编号 */
  toolName: string;                 /** 工具名称 */
  args: Record<string, unknown>;    /** 工具参数 */
  signal: AbortSignal;              /** 取消信号 */
}) {
  const session = resolveToolExecSession(bus, botId, sessionId);
  if (session.row.state === 'archived' || session.row.archived) return;
  const call = { id: recordUtils.generateId20(), name: toolName, arguments: args };
  const outcome = await bus.CallFn({
    from: 'ch_web_api', plugin: 'tools', fn: 'execute',
    args: [{ call, session, signal, independent: true }], reason: '外部 HTTP 接口按机器人与会话边界执行已注册工具',
  });
  return {
    ok: !outcome.isError, name: toolName, isError: outcome.isError, text: outcome.text, sessionId: session.row.id,
  };
}
