/** E2 · 外部客户回复。请求解析和审核插件留在 HTTP 渠道。 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../Bus.ts';
import type { SessionInstance, ThinkingEffort } from '../types/Types.ts';
import * as boardRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as httpCore from '../plugins/ch_web_api/HttpCore.ts';
import { createFlowSession } from './B2_Session.ts';
import { resolveSessionForAppend } from './D1_Http.ts';
import {
  prepareAgentRequest, withBoundedLock, readIdempotencyHit, writeIdempotencyHit, verifyExplicitSessionOwnership,
  activeExternalDetails, runServerEnforcedQa, buildFinalTurnResponse, MAX_EXTERNAL_STEPS_CAP,
  DEFAULT_EXTERNAL_TURN_TIMEOUT_MS, type WorkspaceDirectTarget, type ExternalCustomerScope, type ExternalTurnDetail,
} from '../plugins/ch_web_api/WorkspaceAgentReply.ts';


// ======================================= 校验已完成，按幂等键去重并监听客户端断开 =======================================

/** 统一处理工作区级与全局同步外部 Agent 会话请求（强身份、沙箱隔离、强制交卷与决策质检）。 */
export async function handleWorkspaceAgentReply(input: {
  readonly bus: Bus;                        /** 强类型总线门面 */
  readonly req: FastifyRequest;             /** Fastify 请求对象 */
  readonly reply: FastifyReply;             /** Fastify 响应对象 */
  readonly explicitWorkspaceId?: string;    /** 路径参数固化的工作区 ID */
}): Promise<void> {
  const { bus, reply, req } = input;
  let closed = req.raw.aborted || reply.raw.destroyed || (req.raw.destroyed && !req.raw.complete);
  const isClosed = () => closed || reply.raw.destroyed;
  let activeSession: SessionInstance | undefined;
  const onClose = (): void => {
    if (reply.raw.writableFinished) return;
    closed = true;
    activeSession?.stop('HTTP 客户端连接已断开');
  };
  reply.raw.once('close', onClose);
  req.raw.once('aborted', onClose);
  try {
    if (isClosed()) return;
    const prepared = await prepareAgentRequest(input);
    if (!prepared || isClosed()) return;
    const { idemKey, fingerprint } = prepared;
    const lockKey = idemKey ? 'idem::' + idemKey : '';
    const result = await withBoundedLock(lockKey, isClosed, async () => {
      const cached = readIdempotencyHit(bus, idemKey);
      if (cached && cached.fingerprint !== fingerprint) {
        return { statusCode: 409, payload: { ok: false, error: '同一消息编号对应不同请求内容' } };
      }
      if (cached) return { statusCode: cached.statusCode, payload: { ...cached.payload, idempotentReplay: true } };
      const output = await runCustomerRequest({
        bus, prepared, isClosed, setActive: (session) => { activeSession = session; },
      });
      if (output.statusCode === 200 || output.statusCode === 422) {
        writeIdempotencyHit(bus, idemKey, fingerprint, output.statusCode, output.payload);
      }
      return output;
    });
    if (isClosed() || reply.sent) return;
    const output = result.acquired ? result.value : busy;
    await reply.code(output.statusCode).send(output.payload);
  } finally {
    req.raw.off('aborted', onClose);
    reply.raw.off('close', onClose);
  }
}

const disconnected = { statusCode: 499, payload: { ok: false, delivered: false, error: '客户端已断开' } };
const busy = { statusCode: 429, payload: { ok: false, delivered: false, error: '并发请求过多，请稍后重试' } };

async function runCustomerRequest(input: {
  bus: Bus;                                                                  /** 总线门面 */
  prepared: NonNullable<Awaited<ReturnType<typeof prepareAgentRequest>>>;    /** 已验证请求 */
  isClosed: () => boolean;                                                   /** 连接状态 */
  setActive: (session: SessionInstance) => void;                             /** 绑定断连取消 */
}) {
  const { bus, isClosed, prepared } = input;
  const {
    body, target, workspaceId, callerAuth, scope, requestedBotId, requestedModel, rawQuestion, transientContext,
  } = prepared;
  const requestedEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
  const rawMaxSteps = Number(body.maxSteps);
  let maxTurnSteps = target.maxSteps;
  if (Number.isInteger(rawMaxSteps) && rawMaxSteps >= 2) maxTurnSteps = Math.min(rawMaxSteps, MAX_EXTERNAL_STEPS_CAP);
  const customerKey = JSON.stringify([callerAuth.userId, workspaceId, scope.customerKey || body.sessionId]);
  const outer = await withBoundedLock('cust::' + customerKey, isClosed, async () => {
    const resolved = await resolveWorkspaceCustomerSession({
      bus, target, body, scope, callerUserId: callerAuth.userId, allowedBots: prepared.allowedBots,
      requestedBotId, requestedModel, requestedEffort, maxTurnSteps,
    });
    if (isClosed()) return disconnected;
    if (!resolved.ok) return { statusCode: resolved.statusCode, payload: { ok: false, error: resolved.error } };
    const { session, reusedSession } = resolved;
    const inner = await withBoundedLock('sess::' + session.row.id, isClosed, async () => {
      if (session.hasActiveOrPendingRun) return busy;
      input.setActive(session);
      return executeLockedExternalTurn({
        bus, session, target, scope, reusedSession, maxTurnSteps, rawQuestion, transientContext,
        isClientClosed: isClosed,
      });
    });
    return inner.acquired ? inner.value : busy;
  });
  return outer.acquired ? outer.value : busy;
}


// ======================================= 复用、恢复或创建客户会话 =======================================

/** 复用、恢复或新建外部客户隔离沙箱会话。 */
async function resolveWorkspaceCustomerSession(input: {
  readonly bus: Bus;                           /** 强类型总线门面 */
  readonly target: WorkspaceDirectTarget;      /** 已校验的工作区直连模型目标 */
  readonly body: Record<string, unknown>;      /** 已规整请求体 */
  readonly scope: ExternalCustomerScope;       /** 客户唯一键与标题信息 */
  readonly allowedBots: string[];              /** 可复用会话的机器人范围 */
  readonly callerUserId: string;               /** 可选授权调用方标识 */
  readonly requestedBotId?: string;            /** 可选显式直连 Bot ID */
  readonly requestedModel?: string;            /** 可选显式覆盖模型 */
  readonly requestedEffort: ThinkingEffort;    /** 请求思考档位 */
  readonly maxTurnSteps: number;               /** 单轮最大推理步数 */
}): Promise<
  | { readonly ok: true; readonly session: SessionInstance; readonly reusedSession: boolean }
  | { readonly ok: false; readonly statusCode: number; readonly error: string }
> {
  const { bus, target, body, scope, requestedBotId, requestedModel, requestedEffort } = input;
  const workspaceId = target.workspace.id;
  const resetSession = body.resetSession === true;
  const rawSid = recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }) ?? '';
  const effortArg = Object.hasOwn(body, 'thinkingEffort') ? requestedEffort : undefined;
  const explicit = !resetSession && rawSid.length > 0;
  let sessionId: string | undefined;

  if (explicit) {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(rawSid)) return { ok: false, statusCode: 400, error: '无效的 sessionId' };
    const owned = await verifyExplicitSessionOwnership({
      bus, sessionId: rawSid, workspaceId, customerKey: scope.customerKey, subjectId: input.callerUserId,
      allowedBots: input.allowedBots,
    });
    if (!owned.ok) return owned;
    sessionId = rawSid;
  } else if (scope.customerKey) {
    sessionId = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'findActiveCustomerSession',
      args: [{ workspaceId, customerKey: scope.customerKey }], reason: '按工作区与客户唯一键找回最近未归档会话',
    });
  }

  if (sessionId && !explicit) {
    const owned = await verifyExplicitSessionOwnership({
      bus, sessionId, workspaceId, customerKey: scope.customerKey, subjectId: input.callerUserId,
      allowedBots: input.allowedBots,
    });
    if (!owned.ok) sessionId = undefined;
  }
  if (sessionId && resetSession && body.archivePrevious !== false) {
    await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'setArchived',
      args: [{ sessionId, archived: true }], reason: '重置客户会话时自动归档旧会话',
    }).catch(() => undefined);
  } else if (sessionId && !resetSession) {
    const found = await resolveSessionForAppend({
      bus, sessionId, requestedModel, requestedBotId, requestedThinkingEffort: effortArg, executionMode: 'approve',
    });
    if (found.ok) {
      found.session.写入扩展数据({ key: 'sessionAudience', value: 'external' });
      found.session.写入扩展数据({ key: 'isOwner', value: false });
      return { ok: true, session: found.session, reusedSession: true };
    }
    if (explicit) return found;
    console.warn(`[ch_web_api] 冷恢复客户会话 ${sessionId} 失败（${found.error}），将新建会话`);
  }

  const effectiveEffort = modelCapabilities.解析思考档位({
    bus, from: 'ch_web_api', model: target.model, requested: requestedEffort,
  });
  const extraMeta: Record<string, unknown> = {
    sessionAudience: 'external', isOwner: false, executionMode: 'approve',
    customerKey: scope.customerKey, scopeKey: scope.customerKey, subjectId: input.callerUserId,
  };
  if (input.callerUserId.length > 0) extraMeta.callerUserId = input.callerUserId;
  if (scope.compactContext !== undefined) extraMeta.externalContext = scope.compactContext;
  const session = createFlowSession({
    bus, from: 'ch_web_api', kind: 'front', model: target.model, thinkingEffort: effectiveEffort,
    botId: target.botId, botName: target.botName, workspace: workspaceId, channel: 'workspace-api',
    sender: scope.customerKey || scope.sender || 'external', extraMeta,
    reason: '在固定工作区内为外部客户新建沙箱持久化 20 位独立会话',
  });
  return { ok: true, session, reusedSession: false };
}


// ======================================= 限时执行、补充质检和持久化确认 =======================================

/** 在会话锁内执行单轮外部推理、兜底质检抢救并等待持久化落盘屏障。 */
async function executeLockedExternalTurn(input: {
  readonly bus: Bus;                         /** 总线门面 */
  readonly session: SessionInstance;         /** 已锁定会话实例 */
  readonly target: WorkspaceDirectTarget;    /** 已校验工作区直连目标 */
  readonly scope: ExternalCustomerScope;     /** 客户标识与标题 */
  readonly reusedSession: boolean;           /** 是否复用老会话 */
  readonly maxTurnSteps: number;             /** 单轮最大步数 */
  readonly rawQuestion: string;              /** 客户原始纯净提问 */
  readonly transientContext: string;         /** 本轮临时补充上下文 */
  readonly isClientClosed: () => boolean;    /** 客户端是否已断连 */
}): Promise<{ readonly statusCode: number; readonly payload: Record<string, unknown> }> {
  const { bus, session, target, scope, reusedSession, maxTurnSteps, rawQuestion, transientContext } = input;
  const workspaceId = target.workspace.id;
  const rawTitleVal = session.读取扩展数据('title');
  let effectiveTitle = typeof rawTitleVal === 'string' ? rawTitleVal : '';
  if ((!reusedSession && scope.desiredTitle.length > 0) || scope.explicitTitle) {
    const titleRes = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'setTitle',
      args: [{ sessionId: session.row.id, title: scope.desiredTitle, source: 'manual' }],
      reason: '为工作区外部客户会话写入或通过 API 更新手动锁定标题',
    });
    effectiveTitle = titleRes.title;
  }

  const turnId = recordUtils.generateId20();
  const transient: boardRoomUtils.ExternalTurnTransient = {
    turnId, maxTurnSteps, workspaceSystemPrompt: target.systemPrompt,
    transientSystemContext: transientContext, allowedTools: boardRoomUtils.EXTERNAL_SAFE_TOOLS,
    turnSteps: 0, finalized: false, delivered: false, needHuman: false, deliveredReply: '', submitting: false,
  };
  const detail: ExternalTurnDetail = {
    transient, decisionModel: target.decisionModel, rawCustomerQuestion: rawQuestion,
    startMessageCount: session.messages.length, remindCount: 0, qaRejectCount: 0,
    qaInfraError: false, salvaged: false, suggestedDraft: '', note: '',
    qaReviewed: false, qaReason: '', customerLanguage: '', replyLanguage: '',
  };

  if (input.isClientClosed()) return disconnected;
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    if (session.row.state === 'running') session.stop('外部客户会话推理超时');
  }, DEFAULT_EXTERNAL_TURN_TIMEOUT_MS);

  boardRoomUtils.registerExternalTurn(session.row.id, transient);
  activeExternalDetails.set(session.row.id, detail);
  try {
    session.appendMessage({ content: rawQuestion });
    await session.run();
    const canSalvage = !transient.finalized && !detail.qaInfraError && !timedOut && !input.isClientClosed();
    let lastMsg: (typeof session.messages)[number] | undefined;
    if (canSalvage) {
      lastMsg = [...session.messages].slice(detail.startMessageCount).reverse()
        .find((m) => m.role === 'assistant' && (m.toolCalls?.length ?? 0) === 0 && m.text.trim().length > 0);
    }
    if (lastMsg !== undefined) {
      const review = await runServerEnforcedQa({ bus, session, detail, candidateReply: lastMsg.text.trim() });
      if (input.isClientClosed()) return disconnected;
      if (timedOut) return { statusCode: 504, payload: { ok: false, error: '外部客户会话超时' } };
      detail.qaReviewed = true; detail.qaReason = review.reason;
      detail.customerLanguage = review.customerLanguage; detail.replyLanguage = review.replyLanguage;
      if (review.status === 'infra_error') detail.qaInfraError = true;
      else if (review.pass) {
        transient.finalized = true; transient.delivered = true;
        transient.deliveredReply = lastMsg.text.trim(); detail.salvaged = true;
      }
    }
  } finally {
    clearTimeout(timeoutHandle);
    boardRoomUtils.clearExternalTurn(session.row.id, turnId);
    if (activeExternalDetails.get(session.row.id) === detail) activeExternalDetails.delete(session.row.id);
  }

  if (httpCore.isPluginOnline({ bus, pluginName: 'session-store', reason: '返回 200 前等待持久化事务落盘' })) {
    try {
      await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'flushSnapshot', args: [session.row.id],
        reason: '确保本轮客户消息与回复落盘成功后再返回 HTTP 响应',
      });
    } catch {
      return {
        statusCode: 500,
        payload: {
          ok: false, status: 'persistence_error', delivered: false, needHuman: true,
          reply: '', text: '', error: '会话持久化落盘失败',
        },
      };
    }
  }
  return buildFinalTurnResponse({ session, workspaceId, scope, effectiveTitle, reusedSession, detail, timedOut });
}
