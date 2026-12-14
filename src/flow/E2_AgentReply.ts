/** E2 · 外部客户回复。请求解析和审核插件留在 HTTP 渠道。 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../Bus.ts';
import type { SessionInstance, ThinkingEffort } from '../types/Types.ts';
import * as boardRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as httpCore from '../plugins/ch_web_api/HttpCore.ts';
import { resolveSessionForAppend } from './D1_Http.ts';
import {
  prepareAgentRequest, withBoundedLock, readIdempotencyHit, writeIdempotencyHit, verifyExplicitSessionOwnership,
  activeExternalDetails, runServerEnforcedQa, buildFinalTurnResponse, MAX_EXTERNAL_STEPS_CAP,
  DEFAULT_EXTERNAL_TURN_TIMEOUT_MS, type WorkspaceDirectTarget, type ExternalCustomerScope, type ExternalTurnDetail,
} from '../plugins/ch_web_api/WorkspaceAgentReply.ts';


// ======================================= 校验已完成，按幂等键去重并监听客户端断开 =======================================
/** 统一处理工作区级与全局同步外部 Agent 会话请求（强身份、沙箱隔离、强制交卷与决策质检）。 */
export async function handleWorkspaceAgentReply(input: {
  readonly bus: Bus;                                  /** 强类型总线门面 */
  readonly req: FastifyRequest;                       /** Fastify 请求对象 */
  readonly reply: FastifyReply;                       /** Fastify 响应对象 */
  readonly explicitWorkspaceId?: string;              /** 路径参数固化的工作区 ID */
}): Promise<void> {
  const prepared = await prepareAgentRequest(input);
  if (!prepared) return;
  const { bus, reply } = input;
  const { body, target, workspaceId, callerAuth, scope, requestedBotId, requestedModel,
    rawQuestion, transientContext, idemKey } = prepared;
  const cachedHit = readIdempotencyHit(idemKey);
  if (cachedHit !== undefined) {
    await reply.code(cachedHit.statusCode).send({ ...cachedHit.payload, idempotentReplay: true });
    return;
  }

  let clientClosed = false;
  let activeSessionRef: SessionInstance | undefined;
  const onReplyClose = (): void => {
    if (!reply.raw.writableFinished && !reply.sent) {
      clientClosed = true;
      if (activeSessionRef !== undefined && activeSessionRef.row.state === 'running') {
        activeSessionRef.stop('HTTP 客户端连接已断开');
      }
    }
  };
  reply.raw.once('close', onReplyClose);


  // ======================================= 先锁客户，再锁会话，避免并发重复回复 =======================================
  const requestedEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
  const rawMaxSteps = Number(body.maxSteps);
  let maxTurnSteps = target.maxSteps;
  if (Number.isInteger(rawMaxSteps) && rawMaxSteps >= 2) maxTurnSteps = Math.min(rawMaxSteps, MAX_EXTERNAL_STEPS_CAP);
  let customerLockKey = '';
  if (scope.customerKey.length > 0) customerLockKey = `cust::${workspaceId}::${scope.customerKey}`;

  try {
    const lockOut = await withBoundedLock(customerLockKey, () => clientClosed, async () => {
      const resolved = await resolveWorkspaceCustomerSession({
        bus, target, body, scope, callerUserId: callerAuth.userId,
        requestedBotId, requestedModel, requestedEffort, maxTurnSteps,
      });
      if (!resolved.ok) return { statusCode: resolved.statusCode, payload: { ok: false, error: resolved.error } };

      const { session, reusedSession } = resolved;
      const innerOut = await withBoundedLock(`sess::${session.row.id}`, () => clientClosed, async () => {
        activeSessionRef = session;
        return executeLockedExternalTurn({
          bus, session, target, scope, reusedSession, maxTurnSteps, rawQuestion, transientContext,
          isClientClosed: () => clientClosed,
        });
      });

      if (!innerOut.acquired) {
        return {
          statusCode: innerOut.reason === 'queue_full' ? 429 : 499,
          payload: { ok: false, delivered: false, reply: '', text: '', error: '同一会话并发排队过多或客户端已断开' },
        };
      }
      return innerOut.value;
    });

    if (!lockOut.acquired) {
      if (!clientClosed && !reply.sent) {
        await reply.code(429).send({
          ok: false, delivered: false, reply: '', text: '', error: '同一客户并发请求过多，请稍后重试',
        });
      }
      return;
    }
    const { statusCode, payload } = lockOut.value;
    if (statusCode === 200 || statusCode === 422) writeIdempotencyHit(idemKey, statusCode, payload);
    if (!clientClosed && !reply.sent) await reply.code(statusCode).send(payload);
  } finally {
    reply.raw.off('close', onReplyClose);
  }
}


// ======================================= 复用、恢复或创建客户会话 =======================================
async function resolveWorkspaceCustomerSession(input: {
  readonly bus: Bus;                                  /** 强类型总线门面 */
  readonly target: WorkspaceDirectTarget;             /** 已校验的工作区直连模型目标 */
  readonly body: Record<string, unknown>;             /** 已规整请求体 */
  readonly scope: ExternalCustomerScope;              /** 客户唯一键与标题信息 */
  readonly callerUserId: string;                      /** 可选授权调用方标识 */
  readonly requestedBotId?: string;                   /** 可选显式直连 Bot ID */
  readonly requestedModel?: string;                   /** 可选显式覆盖模型 */
  readonly requestedEffort: ThinkingEffort;           /** 请求思考档位 */
  readonly maxTurnSteps: number;                      /** 单轮最大推理步数 */
}): Promise<
  | { readonly ok: true; readonly session: SessionInstance; readonly reusedSession: boolean }
  | { readonly ok: false; readonly statusCode: number; readonly error: string }
> {
  // 1. 优先复用显式传入的 sessionId（先只读校验全部归属，零前置篡改）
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
      bus, sessionId: rawSid, workspaceId, customerKey: scope.customerKey,
    });
    if (!owned.ok) return owned;
    sessionId = rawSid;
  } else if (scope.customerKey) {
    sessionId = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'findActiveCustomerSession',
      args: [{ workspaceId, customerKey: scope.customerKey }], reason: '按工作区与客户唯一键找回最近未归档会话',
    });
  }


  // ======================================= 重置可归档旧会话，恢复时强制外部身份与审批 =======================================
  if (sessionId && resetSession && body.archivePrevious !== false) {
    await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'setArchived',
      args: [{ sessionId, archived: true }], reason: '重置客户会话时自动归档旧会话',
    }).catch(() => undefined);
  } else if (sessionId && !resetSession) {
    const found = await resolveSessionForAppend({
      bus, sessionId, requestedModel, requestedBotId, requestedThinkingEffort: effortArg,
    });
    if (found.ok) {
      found.session.写入扩展数据({ key: 'sessionAudience', value: 'external' });
      found.session.写入扩展数据({ key: 'isOwner', value: false });
      found.session.写入扩展数据({ key: 'executionMode', value: 'approve' });
      return { ok: true, session: found.session, reusedSession: true };
    }
    if (explicit) return found;
    console.warn(`[ch_web_api] 冷恢复客户会话 ${sessionId} 失败（${found.error}），将新建会话`);
  }


  // 3. 新建完全隔离的外部客户沙箱会话（工作区直连模型，零 Bot 耦合，固定 approve 权限）
  const effectiveEffort = modelCapabilities.解析思考档位({
    bus, from: 'ch_web_api', model: target.model, requested: requestedEffort,
  });
  const meta: Record<string, unknown> = {
    botId: target.botId, botName: target.botName, workspace: workspaceId, workspaceId,
    channel: 'workspace-api', sessionAudience: 'external', isOwner: false,
    sender: scope.customerKey || scope.sender || 'external',
    originBotId: target.botId, currentBotId: target.botId, handledBotIds: [target.botId],
    thinkingEffort: effectiveEffort, executionMode: 'approve',
    customerKey: scope.customerKey, scopeKey: scope.customerKey,
  };
  if (input.callerUserId.length > 0) meta.callerUserId = input.callerUserId;
  if (scope.compactContext !== undefined) meta.externalContext = scope.compactContext;
  const session = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: target.model, thinkingEffort: effectiveEffort,
      originBotId: target.botId, currentBotId: target.botId, handledBotIds: [target.botId], meta,
    }],
    reason: '在固定工作区内为外部客户新建沙箱持久化 20 位独立会话',
  });
  return { ok: true, session, reusedSession: false };
}


// ======================================= 限时执行、补充质检和持久化确认 =======================================
async function executeLockedExternalTurn(input: {
  readonly bus: Bus;                          /** 总线门面 */
  readonly session: SessionInstance;          /** 已锁定会话实例 */
  readonly target: WorkspaceDirectTarget;     /** 已校验工作区直连目标 */
  readonly scope: ExternalCustomerScope;      /** 客户标识与标题 */
  readonly reusedSession: boolean;            /** 是否复用老会话 */
  readonly maxTurnSteps: number;              /** 单轮最大步数 */
  readonly rawQuestion: string;               /** 客户原始纯净提问 */
  readonly transientContext: string;          /** 本轮临时补充上下文 */
  readonly isClientClosed: () => boolean;     /** 客户端是否已断连 */
}): Promise<{ readonly statusCode: number; readonly payload: Record<string, unknown> }> {
  // 1. 按需写入或通过 API 更新 manual 锁定标题，并登记纯内存瞬态回合状态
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


  // 2. 启动带总超时护栏的单轮推理，未调工具但有纯净文本时执行兜底决策质检抢救，并在 finally 还原状态
  const prevMaxSteps = session.读取扩展数据('maxSteps');
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    if (session.row.state === 'running') session.stop('外部客户会话推理超时');
  }, DEFAULT_EXTERNAL_TURN_TIMEOUT_MS);

  boardRoomUtils.registerExternalTurn(session.row.id, transient);
  activeExternalDetails.set(session.row.id, detail);
  session.写入扩展数据({ key: 'maxSteps', value: maxTurnSteps + 4 });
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
      const salvageReview = await runServerEnforcedQa({
        bus, session, detail, candidateReply: lastMsg.text.trim(),
      });
      detail.qaReviewed = true; detail.qaReason = salvageReview.reason;
      detail.customerLanguage = salvageReview.customerLanguage; detail.replyLanguage = salvageReview.replyLanguage;
      if (salvageReview.status === 'infra_error') detail.qaInfraError = true;
      else if (salvageReview.pass) {
        transient.finalized = true; transient.delivered = true;
        transient.deliveredReply = lastMsg.text.trim(); detail.salvaged = true;
      }
    }
  } finally {
    clearTimeout(timeoutHandle);
    if (prevMaxSteps === undefined) delete session.row.meta.maxSteps;
    else session.写入扩展数据({ key: 'maxSteps', value: prevMaxSteps });
    boardRoomUtils.clearExternalTurn(session.row.id, turnId);
    if (activeExternalDetails.get(session.row.id) === detail) activeExternalDetails.delete(session.row.id);
  }


  // 3. 等待持久化事务落盘屏障确认后再构造确定性响应（写盘失败绝不返回 200）
  if (httpCore.isPluginOnline({ bus, pluginName: 'session-store', reason: '返回 200 前等待持久化事务落盘' })) {
    try {
      await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'flushSnapshot', args: [],
        reason: '确保本轮客户消息与回复落盘成功后再返回 HTTP 响应',
      });
    } catch (flushErr) {
      return {
        statusCode: 500,
        payload: {
          ok: false, status: 'persistence_error', delivered: false, needHuman: true,
          reply: '', text: '', error: `会话持久化落盘失败：${recordUtils.getErrorMessage(flushErr)}`,
        },
      };
    }
  }
  return buildFinalTurnResponse({
    session, workspaceId, scope, effectiveTitle, reusedSession, detail, timedOut,
  });
}
