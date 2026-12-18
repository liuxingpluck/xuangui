/** B1 · 新消息从 bots.receiveMessage 进入。合并窗口只派发一次，外置中继不进入本地推理。 */
import type * as busService from '../Bus.ts';
import type {
  MergedTurn, MergeOutcome, ReceiveMessageInput, ResolvedBotAndModel, SessionInstance, SessionRow,
} from '../types/Types.ts';
import { createFlowSession, finalizeSyntheticSession, 恢复会话 } from './B2_Session.ts';
import {
  decideTopicSessionRoute, enqueueTopicRouteScope, ensureAutoChecklistForTopic,
  matchesFrontScopeCandidate,
  type AutoChecklistOutcome, type FrontScopeTarget, type TopicRouteDecision,
} from './B1_TopicRouter.ts';
import {
  estimateSessionContextTokens, isReuseFrontSessionEnabled, readMaxFrontContextTokens,
} from '../utils/ConversationContext.ts';
import { buildFrontScopeKey, FRONT_DEFAULTS, normalizeFrontScope } from '../sessions/SessionDetails.ts';
import { dispatcherReport } from '../plugins/bots/TopicPrompt.ts';
import * as tracer from '../trace/Tracer.ts';
import * as boardUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as harnessPrompt from '../plugins/bots/HarnessPrompt.ts';
import * as inbox from '../plugins/bots/ChannelInbox.ts';


const RESERVED_META_KEYS = new Set([
  'scopeKey', 'botId', 'botName', 'workspace', 'workspaceId', 'channel', 'sender',
  'forkFromSessionId', 'originBotId', 'currentBotId', 'handledBotIds', 'maxSteps',
  'agyConversationId', 'agyProviderId', 'agyLocalSessionId', 'agyProviderBindings',
  'entryTrace', 'appId', 'thinkingEffort', 'executionMode',
]);


// ======================================= 0. 前台作用域与话题选择 =======================================

/** 查找内存中同作用域当前正在运行的前台会话实例（仅用于停止指令）。 */
function findRunningFrontCandidate(params: {
  readonly bus: busService.Bus;                         /** 总线实例 */
  readonly activeFrontByScope?: Map<string, string>;    /** 各作用域最近活跃会话 */
  readonly frontScopeKey: string;                       /** 前台会话作用域键 */
  readonly target: FrontScopeTarget;                    /** 当前会话匹配条件 */
}): SessionInstance | undefined {
  const { bus, activeFrontByScope, frontScopeKey, target } = params;
  const isEligibleRunning = (inst: SessionInstance | undefined): inst is SessionInstance => {
    return Boolean(inst?.hasActiveOrPendingRun
      && matchesFrontScopeCandidate({ row: inst.row, target }));
  };

  const mappedId = activeFrontByScope?.get(frontScopeKey);
  if (mappedId !== undefined && mappedId.length > 0) {
    const cached = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'get', args: [mappedId], reason: '检查当前作用域活跃会话是否运行中',
    });
    if (isEligibleRunning(cached)) return cached;
  }

  let rows: SessionRow[];
  try {
    rows = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'list', args: [], reason: '扫描内存中同作用域运行中前台会话',
    });
  } catch {
    return undefined;
  }
  const sorted = rows.sort((a, b) => b.id.localeCompare(a.id));
  for (const row of sorted) {
    const inst = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'get', args: [row.id], reason: '获取运行中候选前台会话实例',
    });
    if (isEligibleRunning(inst)) return inst;
  }
  return undefined;
}

/** 落盘一条真实可查的「分配对话」审计会话，并把 dispatcherSessionId 与清单联动结果回写进目标会话。 */
function recordDispatcherAuditSession(params: {
  readonly bus: busService.Bus;                       /** 总线实例 */
  readonly bot: ResolvedBotAndModel;                  /** 生效机器人 */
  readonly target: FrontScopeTarget;                  /** 当前会话匹配条件 */
  readonly channel: string;                           /** 入站渠道 */
  readonly incomingText: string;                      /** 本批入站正文 */
  readonly targetSession: SessionInstance;            /** 命中的会话实例 */
  readonly finalTopicTitle: string;                   /** 最终话题标题 */
  readonly decision: TopicRouteDecision;              /** 话题分配结果 */
  readonly checklistResult?: AutoChecklistOutcome;    /** 清单联动结果 */
}): void {
  const { bus, bot, target, channel, incomingText, targetSession, finalTopicTitle, decision, checklistResult } = params;
  const targetSid = targetSession.row.id;
  const { cleanTopic, dispatcherModel, dispatcherEffort, auditTitle, userText, assistantText } = dispatcherReport({
    targetSid, finalTopicTitle, decision, incomingText, checklistResult,
  });
  let dispatcherSessionId = '';
  try {
    const dispatcherSess = createFlowSession({
      bus, from: 'bots', kind: 'work', model: dispatcherModel, thinkingEffort: dispatcherEffort,
      botId: target.botId, botName: bot.botName, workspace: target.workspace, channel,
      extraMeta: {
        isOwner: target.isOwner, sessionAudience: target.sessionAudience, scopeKey: target.scopeKey,
        subjectId: targetSession.读取扩展数据('subjectId'),
        sessionRole: 'dispatcher',
        dispatcherAction: decision.mode,
        dispatcherTargetSessionId: targetSid,
        title: auditTitle,
        titleSource: 'auto',
      },
      reason: '落盘可审计的分配对话记录以追溯话题路由决策',
    });
    finalizeSyntheticSession({ session: dispatcherSess, userText, assistantText });
    dispatcherSessionId = dispatcherSess.row.id;
  } catch { /* 审计会话落盘失败不阻断主对话 */ }

  const enrichedDecision: TopicRouteDecision = {
    ...decision,
    targetSessionId: targetSid,
    targetTitle: cleanTopic,
    ...(dispatcherSessionId.length > 0 ? { dispatcherSessionId } : {}),
    ...(checklistResult && {
      checklistItemId: checklistResult.checklistItemId, checklistTitle: checklistResult.checklistTitle,
    }),
  };
  if (dispatcherSessionId.length > 0) {
    targetSession.写入扩展数据({ key: 'dispatcherSessionId', value: dispatcherSessionId });
  }
  targetSession.写入扩展数据({ key: 'lastTopicRoute', value: enrichedDecision });
}

/** 先选话题，再按完整历史判断是否滚动。建议英文 selectFrontSession。 */
async function 选择前台会话(input: {
  bus: busService.Bus;                             /** 总线实例 */
  target: FrontScopeTarget;                        /** 当前会话匹配条件 */
  rawConfig: Readonly<Record<string, unknown>>;    /** 原始配置快照 */
  incomingText: string;                            /** 本批入站正文 */
  forceNewSession: boolean;                        /** 用户明确要求新开 */
}): Promise<{ session?: SessionInstance; decision?: TopicRouteDecision; rolledOverFromSessionId?: string }> {
  const { bus, rawConfig, incomingText } = input;
  if (input.forceNewSession) {
    return { decision: {
      mode: 'new_topic', targetSessionId: '', targetTitle: '', reason: '用户主动开启新话题', candidatesCount: 0,
    } };
  }
  if (!isReuseFrontSessionEnabled(rawConfig)) return {};
  const decision = await decideTopicSessionRoute(input);
  if (decision.mode !== 'append_topic') return { decision };

  const result = await 恢复会话({ bus, from: 'bots', sessionId: decision.targetSessionId });
  const session = result.ok ? result.session : undefined;
  let reason: string;
  let rolledOverFromSessionId: string | undefined;
  if (!session || !matchesFrontScopeCandidate({ row: session.row, target: input.target })) {
    reason = '命中历史会话已不可用，开启新话题';
  } else if (estimateSessionContextTokens(session, incomingText) >= readMaxFrontContextTokens(rawConfig)) {
    rolledOverFromSessionId = session.row.id;
    reason = '命中话题上下文逼近上限，滚动开启新话题';
  } else {
    if (session.loopRunning && session.row.state === 'running') {
      return { session, decision: { ...decision, mode: 'queued_running' } };
    }
    return { session, decision };
  }
  return {
    decision: { mode: 'new_topic', reason, targetSessionId: '', targetTitle: '',
      candidatesCount: decision.candidatesCount },
    ...(rolledOverFromSessionId && { rolledOverFromSessionId }),
  };
}


/**
 * 统一渠道收件核心流程：校验正文、解析机器人/模型与次高思考档位、1 秒窗口合并并复用 256K 持续前台会话或新开 20 位并发会话。
 * 调用方：由 `Bots.receiveMessage` 独占调用，供网页、飞书等渠道共享。建议英文：receiveMessage
 */
export async function 接收渠道消息(params: {
  readonly bus: busService.Bus;                          /** 总线实例 */
  readonly stopGeneration: Map<string, BatchState>;      /** 各作用域收到的停止代次 */
  readonly batches: Map<string, MergeBatchSlot>;         /** 本应用等待合并的消息 */
  readonly activeFrontByScope?: Map<string, string>;     /** 同作用域当前复用的前台会话编号映射 */
  readonly input: ReceiveMessageInput;                   /** 标准入站收件参数 */
}): Promise<MergeOutcome> {
  // ======================================= 1. 校验消息、机器人和工作区 =======================================
  const { input, bus, batches, activeFrontByScope, stopGeneration } = params;
  if (typeof input !== 'object' || input === null || typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new Error('消息正文不能为空');
  }


  const channel = recordUtils.readNonEmptyText({ value: input.channel, fallback: FRONT_DEFAULTS.channel });
  const sender = recordUtils.readNonEmptyText({ value: input.sender, fallback: FRONT_DEFAULTS.sender });
  const scopeKey = recordUtils.readNonEmptyText({ value: input.scopeKey });
  const sessionKind = recordUtils.readNonEmptyText({ value: input.sessionKind, fallback: 'front' });
  const forkId = recordUtils.readNonEmptyText({ value: input.forkFromSessionId });
  if (forkId.length > 0 && !recordUtils.ID20_RE.test(forkId)) {
    throw new Error('无效的 forkFromSessionId，必须为 20 位数字');
  }


  const bot = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'resolveBotAndModel', args: [{ botId: input.botId, model: input.model }],
    reason: '统一收件：按优先级解析目标机器人、默认工作区、模型与外置工作节点',
  });
  if (forkId) {
    await inbox.校验同工作区分叉({ bus, from: 'bots', forkFromSessionId: forkId, targetWorkspace: bot.workspace });
  }


  // ======================================= 2. 确定思考档位和权限 =======================================
  const thinkingEffort = modelCapabilities.解析思考档位({
    bus, from: 'bots', model: bot.model, requested: input.thinkingEffort,
  });
  const rawMetadata = recordUtils.isPlainObject(input.metadata) ? input.metadata : {};
  const forceNewSession = input.newSession === true;
  const target = normalizeFrontScope({
    channel, botId: bot.botId, workspace: bot.workspace, scopeKey, sender, model: bot.model,
    executionMode: input.executionMode, isOwner: rawMetadata.isOwner, sessionAudience: rawMetadata.sessionAudience,
  });
  const { executionMode } = target;
  const frontScopeKey = buildFrontScopeKey(target);


  // ======================================= 明确停止指令直接处理 =======================================
  // 不拦截“取消订单”等普通任务，也不跨工作区、用户或权限停止。
  const stopCommand = /^(?:请|帮我)?(?:停止|取消|中止|终止)(?:(?:当前|刚才|刚刚|上个|这个|正在执行中?)?的?(?:慢)?(?:任务|会话|对话|执行))?[。！!]?$/u;
  if (!forceNewSession && !forkId && sessionKind === 'front' && !bot.relayWorker
    && stopCommand.test(input.text.trim())) {
    const tracked = stopGeneration.get(frontScopeKey);
    if (tracked) tracked.generation += 1;
    for (const [key, batch] of batches) {
      if (batch.frontScopeKey !== frontScopeKey) continue;
      clearTimeout(batch.timer);
      batches.delete(key);
      batch.reject(Object.assign(new Error('用户已取消待派发消息'), { statusCode: 409 }));
    }
    const session = findRunningFrontCandidate({
      bus, activeFrontByScope, frontScopeKey, target,
    });
    if (!session) {
      const message = tracked ? '待派发的消息已取消，当前没有运行中的任务' : '当前没有可停止的任务';
      throw Object.assign(new Error(message), { statusCode: 409 });
    }
    session.stop('用户已停止当前任务');
    return { turn: { session, runResult: Promise.resolve(session.row), control: true }, index: 0, count: 1 };
  }


  // ======================================= 3. 合并同一秒的消息 =======================================
  // 分开编码各字段，避免带冒号的自定义键撞到其他隔离域。审批消息不能搭上自动执行的会话。
  const mergeKey = JSON.stringify([
    channel, bot.botId, bot.workspace, bot.relayWorker, scopeKey,
    recordUtils.readNonEmptyText({ value: input.mergeKey }),
    sender, bot.model, sessionKind, thinkingEffort, forkId, executionMode,
    forceNewSession ? recordUtils.generateId20() : '', rawMetadata.isOwner, target.sessionAudience,
  ]);
  const pending = batches.get(mergeKey);
  if (pending) {
    const index = pending.texts.push(input.text) - 1;
    const turn = await pending.promise;
    return { turn, index, count: pending.texts.length };
  }


  // 仍在路由中的批次也计入引用，等最后一批结束才回收作用域。
  const batchScope = sessionKind === 'front' && !forkId ? frontScopeKey : '';
  const tracked = stopGeneration.get(batchScope) ?? { generation: 0, batches: 0 };
  const generation = tracked.generation;
  const assertCurrentBatch = () => {
    if (tracked.generation !== generation) {
      throw Object.assign(new Error('路由期间用户已停止任务'), { statusCode: 409 });
    }
  };


  // ======================================= 整理本批会话信息 =======================================
  const extraMeta: Record<string, unknown> = { executionMode };
  for (const [key, value] of Object.entries(rawMetadata)) {
    if (!recordUtils.RESERVED_PROTO_KEYS.has(key) && !RESERVED_META_KEYS.has(key)) extraMeta[key] = value;
  }
  if (scopeKey.length > 0) extraMeta.scopeKey = scopeKey;


  const entryTrace = tracer.NormalizeEntryTrace({
    raw: input.entryTrace ?? rawMetadata.entryTrace, fallbackChannel: channel,
  });


  // ======================================= 4. 交给外置中继或本地会话（含 256K 持续复用） =======================================
  // 一秒后按合并的完整正文路由。外置中继只入库，本地会话优先复用同作用域持续前台会话。
  const dispatch = async (mergedText: string): Promise<MergedTurn> => {
    const routeConfig = bus.ReadVal({
      from: 'bots', plugin: 'resources', key: 'config', reason: '读取配置快照解析飞书好友私聊、群聊与前缀多路外置中继路由',
    });
    const resolvedRoute = harnessPrompt.解析外置中继路由({
      config: routeConfig, botId: bot.botId, defaultWorker: bot.relayWorker,
      channel, sender, metadata: input.metadata, text: mergedText,
    });
    let sessionModel = bot.model;
    if (resolvedRoute.workerId.length > 0) {
      extraMeta.relayWorker = resolvedRoute.workerId;
      sessionModel = `external/${resolvedRoute.workerId}`;
    }

    const isDispatcherRole = rawMetadata.sessionRole === 'dispatcher';
    const isReusableFrontScope = !isDispatcherRole
      && sessionKind === 'front' && forkId.length === 0 && resolvedRoute.workerId.length === 0;
    const incomingText = resolvedRoute.text;
    const start = async (): Promise<MergedTurn> => {
      assertCurrentBatch();
      let selected;
      if (isReusableFrontScope) {
        selected = await 选择前台会话({ bus, target, rawConfig: routeConfig.raw, incomingText, forceNewSession });
      } else {
        selected = {};
      }
      assertCurrentBatch();
      const { decision, rolledOverFromSessionId } = selected;
      if (rolledOverFromSessionId) extraMeta.rolledOverFromSessionId = rolledOverFromSessionId;
      let session = selected.session;


      // ======================================= 恢复或创建会话 =======================================
      const cleanIncoming = boardUtils.stripLeadingSyntheticHeaders(incomingText);
      if (session) {
        session.queueTurnSettings({
          thinkingEffort,
          ...(input.executionMode === 'approve' && { executionMode: input.executionMode }),
        });
      } else {
        const suggested = recordUtils.readNonEmptyText({ value: extraMeta.title,
          fallback: decision?.suggestedNewTitle });
        const title = boardUtils.clampTopicTitleNoPunct(suggested, 10) ||
          harnessPrompt.deriveProvisionalTitle(cleanIncoming);
        const source = extraMeta.titleSource === 'manual' ? 'manual' : 'auto';
        session = createFlowSession({
          bus, from: 'bots', kind: sessionKind, model: sessionModel, thinkingEffort,
          botId: bot.botId, botName: bot.botName, workspace: bot.workspace, channel, sender,
          forkFromSessionId: forkId || undefined, extraMeta: { ...extraMeta, title, titleSource: source }, entryTrace,
          reason: '收件后创建带有临时标题的会话',
        });
        try {
          await bus.CallFn({
            from: 'bots', plugin: 'sessions', fn: 'setTitle',
            args: [{ sessionId: session.row.id, title, source }], reason: '持久化新会话标题',
          });
        } catch { /* 无存储时沿用内存标题 */ }
      }
      assertCurrentBatch();
      if (isReusableFrontScope && activeFrontByScope) {
        recordUtils.setBoundedMap(activeFrontByScope, frontScopeKey, session.row.id, 4096);
      }


      // ======================================= 同步清单与话题分配记录 =======================================
      if (decision) {
        const finalTopicTitle = recordUtils.readNonEmptyText({
          value: session.读取扩展数据('title'), fallback: decision.targetTitle || '历史话题',
        });
        const checklistResult = ensureAutoChecklistForTopic({
          bus, workspace: bot.workspace, botId: bot.botId, targetSessionId: session.row.id,
          incomingText: cleanIncoming, finalTopicTitle, decision, isOwner: target.isOwner, channel,
          sessionAudience: target.sessionAudience,
        });
        recordDispatcherAuditSession({
          bus, bot, target, channel, incomingText: cleanIncoming, targetSession: session, finalTopicTitle, decision,
          checklistResult,
        });
      }


      // ======================================= 中继入库或本地执行 =======================================
      if (resolvedRoute.workerId.length > 0) {
        session.send(resolvedRoute.text);
        session.标记运行中();
        const relayText = inbox.enrichRelayTextWithAttachments({
          bus, session, config: routeConfig, botId: bot.botId, workspace: bot.workspace, text: resolvedRoute.text,
        });
        const payload = inbox.写入外置中继收件({
          bus, workerId: resolvedRoute.workerId, botId: bot.botId, channel,
          sessionId: session.row.id, text: relayText,
          metadata: input.metadata,
        });
        if (payload) {
          bus.Emit({
            from: 'bots', event: 'relay/inbox-created', mode: 'emit', payload, reason: '外置中继新收件入库，唤醒长轮询监听',
          });
        }
        return { session, runResult: Promise.resolve(session.row), baseTranscriptLen: 0 };
      }

      // m: 本地消息从这里进入 flow/B2_Session.run。
      const baseTranscriptLen = session.messages.length;
      assertCurrentBatch();
      session.appendMessage({ content: incomingText });
      return { session, runResult: session.run(), baseTranscriptLen };
    };

    if (isReusableFrontScope && !forceNewSession) {
      return enqueueTopicRouteScope(frontScopeKey, start);
    }
    return start();
  };


  // ======================================= 启动合并计时器 =======================================
  const texts = [input.text];
  const { promise, resolve, reject } = Promise.withResolvers<MergedTurn>();
  const timer = setTimeout(() => {
    batches.delete(mergeKey);
    resolve(dispatch(texts.join('\n')));
  }, 1000);
  batches.set(mergeKey, { texts, promise, timer, reject, frontScopeKey: batchScope, generation });
  tracked.batches += 1;
  stopGeneration.set(batchScope, tracked);
  try {
    const turn = await promise;
    return { turn, index: 0, count: texts.length };
  } finally {
    tracked.batches -= 1;
    if (!tracked.batches) stopGeneration.delete(batchScope);
  }
}


/** 一个作用域仅在有活动批次时保留代次。 */
export interface BatchState {
  generation: number;    /** 停止时递增，旧批次统一取消 */
  batches: number;       /** 等待合并和路由的批次数 */
}


/** 每个分组只持有一份正文、一个定时器和一个共享结果。 */
export interface MergeBatchSlot {
  readonly generation: number;                      /** 入队时的停止代次 */
  readonly frontScopeKey: string;                   /** 等待停止命令的前台作用域 */
  readonly texts: string[];                         /** 按到达顺序存储 */
  readonly promise: Promise<MergedTurn>;            /** 共享投递结果 */
  readonly timer: ReturnType<typeof setTimeout>;    /** 合并窗口 */
  readonly reject: (error: Error) => void;          /** 停机时通知等待者 */
}
