/** B1 · 新消息从 bots.receiveMessage 进入。合并窗口只派发一次，外置中继不进入本地推理。 */
import type * as busService from '../Bus.ts';
import type {
  MergedTurn, MergeOutcome, ReceiveMessageInput, SessionInstance, SessionRow, StoredSessionSummary,
} from '../types/Types.ts';
import { createFlowSession } from './B2_Session.ts';
import * as tracer from '../trace/Tracer.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as harnessPrompt from '../plugins/bots/HarnessPrompt.ts';
import * as inbox from '../plugins/bots/ChannelInbox.ts';


const DEFAULT_MAX_FRONT_CONTEXT_TOKENS = 256_000;
const COLD_BOOT_SCAN_LIMIT = 30;
const TRANSIENT_RESTORE_META_KEYS = [
  'externalTurnActive', 'externalDelivered', 'externalDeliveredText', 'externalTurnSteps', 'externalMaxTurnSteps',
] as const;

const RESERVED_META_KEYS = new Set([
  'scopeKey', 'botId', 'botName', 'workspace', 'workspaceId', 'channel', 'sender',
  'forkFromSessionId', 'originBotId', 'currentBotId', 'handledBotIds', 'maxSteps',
  'entryTrace', 'appId', 'thinkingEffort', 'executionMode',
]);


// ======================================= 0. 前台 256K 持续复用与 Token 估算辅助 =======================================

/** 估算单段文本的大致 Token 数量（中日韩字符按 0.8、其余字符按 0.3 估算）。 */
function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isCjk = (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
    if (isCjk) cjkCount += 1;
  }
  const nonCjkCount = text.length - cjkCount;
  return cjkCount * 0.8 + nonCjkCount * 0.3;
}

/**
 * 估算单场会话叠加新入站消息后的累计上下文 Token 数（覆盖历史消息、工具调用载荷、排队消息与本轮正文）。
 * 调用方：由 `接收渠道消息` 在复用前台会话前判定是否已逼近 256K 滚动上限。
 */
export function estimateSessionContextTokens(session: SessionInstance, incomingText: string): number {
  let total = estimateTextTokens(incomingText);
  for (const msg of session.messages) {
    total += estimateTextTokens(msg.text);
    if (msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      total += JSON.stringify(msg.toolCalls).length * 0.3;
    }
  }
  for (const queued of session.appendMessages) {
    total += estimateTextTokens(queued.content);
  }
  return Math.ceil(total);
}

/** 读取配置中声明的前台会话最大上下文 Token 阈值（非法或未配置时回退 256_000）。 */
function readMaxFrontContextTokens(rawConfig: Readonly<Record<string, unknown>>): number {
  const sessionsCfg = rawConfig.sessions;
  if (!recordUtils.isPlainObject(sessionsCfg)) return DEFAULT_MAX_FRONT_CONTEXT_TOKENS;
  const custom = sessionsCfg.max_front_context_tokens;
  if (typeof custom === 'number' && Number.isInteger(custom) && custom > 0) return custom;
  return DEFAULT_MAX_FRONT_CONTEXT_TOKENS;
}

/** 判断配置是否允许前台默认持续会话复用（缺省开启，仅显式配置 `reuse_front_session: false` 时关闭）。 */
function isReuseFrontSessionEnabled(rawConfig: Readonly<Record<string, unknown>>): boolean {
  const sessionsCfg = rawConfig.sessions;
  if (!recordUtils.isPlainObject(sessionsCfg)) return true;
  return sessionsCfg.reuse_front_session !== false;
}

/** 前台会话作用域匹配特征（用于内存索引与冷启动回查）。 */
interface FrontScopeTarget {
  readonly channel: string;                      /** 来源渠道标识 */
  readonly botId: string;                        /** 机器人 ID */
  readonly workspace: string;                    /** 归一化工作区 ID */
  readonly scopeKey: string;                     /** 隔离域键 */
  readonly sender: string;                       /** 发信人标识 */
  readonly model: string;                        /** 生效模型标识 */
  readonly executionMode: 'auto' | 'approve';    /** 工具执行权限模式 */
  readonly isOwner: boolean;                     /** 是否为主人会话 */
  readonly sessionAudience: string;              /** 会话受众标记 */
}

/** 构造用于前台持续复用的唯一作用域键。 */
function buildFrontScopeKey(target: FrontScopeTarget): string {
  return JSON.stringify([
    target.channel, target.botId, target.workspace, target.scopeKey, target.sender,
    target.model, target.executionMode, target.isOwner, target.sessionAudience,
  ]);
}

/** 核对候选会话状态行或持久化摘要是否与当前前台复用作用域严格一致。 */
function matchesFrontScopeCandidate(params: {
  readonly kind: string;                      /** 会话类型 */
  readonly state: string;                     /** 会话状态 */
  readonly archived?: boolean;                /** 是否已归档 */
  readonly model: string;                     /** 会话模型标识 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly workspace: string;                 /** 归属工作区 ID */
  readonly channel: string;                   /** 来源渠道标识 */
  readonly meta: Record<string, unknown>;     /** 会话扩展元数据 */
  readonly target: FrontScopeTarget;          /** 期望匹配的作用域特征 */
}): boolean {
  const { kind, state, archived, model, botId, workspace, channel, meta, target } = params;
  if (kind !== 'front' || archived === true || meta.archived === true) return false;
  if (state !== 'done' && state !== 'stopped') return false;
  if (model !== target.model || botId !== target.botId || workspace !== target.workspace) return false;
  if (channel !== target.channel) return false;
  const forkVal = recordUtils.readNonEmptyText({ value: meta.forkFromSessionId });
  if (forkVal.length > 0) return false;
  const metaScope = recordUtils.readNonEmptyText({ value: meta.scopeKey });
  if (metaScope !== target.scopeKey) return false;
  const metaSender = recordUtils.readNonEmptyText({ value: meta.sender, fallback: 'user' });
  if (metaSender !== target.sender) return false;
  const metaExecMode: 'auto' | 'approve' = meta.executionMode === 'auto' ? 'auto' : 'approve';
  if (metaExecMode !== target.executionMode) return false;
  if (Boolean(meta.isOwner) !== target.isOwner) return false;
  if (recordUtils.readNonEmptyText({ value: meta.sessionAudience }) !== target.sessionAudience) return false;
  return true;
}

/** 扫描内存中已缓存会话，寻找同作用域下最新一条可复用的非归档前台会话编号。 */
function findInMemoryFrontCandidateId(bus: busService.Bus, target: FrontScopeTarget): string | undefined {
  let rows: SessionRow[];
  try {
    rows = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'list', args: [], reason: '冷启动查找内存中可复用的最新前台持续会话',
    });
  } catch {
    return undefined;
  }
  const sorted = [...rows].sort((left, right) => right.id.localeCompare(left.id));
  for (const row of sorted) {
    const meta = row.meta as Record<string, unknown>;
    const rowBotId = recordUtils.readNonEmptyText({ value: meta.botId, fallback: row.currentBotId || row.originBotId });
    const rowWs = recordUtils.readNonEmptyText({
      value: meta.workspaceId, fallback: recordUtils.readNonEmptyText({ value: meta.workspace, fallback: 'default' }),
    });
    const rowChannel = recordUtils.readNonEmptyText({ value: meta.channel, fallback: 'web' });
    const matched = matchesFrontScopeCandidate({
      kind: row.kind, state: row.state, archived: row.archived, model: row.model,
      botId: rowBotId, workspace: rowWs, channel: rowChannel, meta, target,
    });
    if (matched) return row.id;
  }
  return undefined;
}

/** 若内存缓存未命中且持久化在线，尝试从 SQLite 冷恢复最新一条同作用域非归档前台会话。 */
async function restoreColdBootFrontSession(
  bus: busService.Bus,
  target: FrontScopeTarget,
): Promise<SessionInstance | undefined> {
  let storeOnline: boolean;
  try {
    storeOnline = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
      reason: '冷启动恢复前台持续会话前确认 session-store 是否在线',
    });
  } catch {
    return undefined;
  }
  if (!storeOnline) return undefined;

  let summaries: StoredSessionSummary[];
  try {
    summaries = await bus.CallFn({
      from: 'bots', plugin: 'sessionStore', fn: 'listRecentSessions',
      args: [{ botId: target.botId, limit: COLD_BOOT_SCAN_LIMIT, includeArchived: false }],
      reason: '冷启动回查最近未归档会话以复用持续前台会话',
    });
  } catch {
    return undefined;
  }

  let matchedSummary: StoredSessionSummary | undefined;
  for (const item of summaries) {
    const meta = item.meta as Record<string, unknown>;
    const itemWs = recordUtils.readNonEmptyText({
      value: item.workspaceId, fallback: recordUtils.readNonEmptyText({ value: item.workspace, fallback: 'default' }),
    });
    const matched = matchesFrontScopeCandidate({
      kind: item.kind, state: item.state, archived: item.archived, model: item.model,
      botId: item.botId, workspace: itemWs, channel: item.channel, meta, target,
    });
    if (matched) {
      matchedSummary = item;
      break;
    }
  }
  if (matchedSummary === undefined) return undefined;

  const existing = bus.CallFn({
    from: 'bots', plugin: 'sessions', fn: 'get', args: [matchedSummary.id],
    reason: '冷恢复前再次检查目标前台会话是否已在内存缓存中',
  });
  if (existing !== undefined) return existing;

  const detail = await bus.CallFn({
    from: 'bots', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId: matchedSummary.id }],
    reason: '冷启动恢复最新前台持续会话完整消息轨迹',
  });
  if (detail === undefined || detail.archived === true || detail.state === 'archived') return undefined;

  const restoredMeta: Record<string, unknown> = { ...detail.meta };
  for (const key of TRANSIENT_RESTORE_META_KEYS) delete restoredMeta[key];
  if (detail.botId.length > 0) restoredMeta.botId = detail.botId;
  if (detail.botName.length > 0) restoredMeta.botName = detail.botName;
  const effectiveWs = recordUtils.readNonEmptyText({ value: detail.workspaceId, fallback: detail.workspace });
  if (effectiveWs.length > 0) {
    restoredMeta.workspace = effectiveWs;
    restoredMeta.workspaceId = effectiveWs;
  }
  if (detail.channel.length > 0) restoredMeta.channel = detail.channel;
  const restoredEffort = recordUtils.normalizeThinkingEffort({
    value: detail.thinkingEffort ?? detail.meta.thinkingEffort,
  });
  restoredMeta.thinkingEffort = restoredEffort;

  return bus.CallFn({
    from: 'bots', plugin: 'sessions', fn: 'create',
    args: [{
      id: detail.id, kind: detail.kind, model: detail.model, thinkingEffort: restoredEffort,
      originBotId: detail.originBotId, currentBotId: detail.currentBotId,
      handledBotIds: detail.handledBotIds, meta: restoredMeta,
      seed: {
        state: detail.state, steps: detail.steps, reply: detail.reply,
        title: detail.title, titleSource: detail.titleSource,
        archived: detail.archived, archivedAt: detail.archivedAt, thinkingEffort: restoredEffort,
        originBotId: detail.originBotId, currentBotId: detail.currentBotId,
        handledBotIds: detail.handledBotIds, messages: detail.transcript,
      },
    }],
    reason: '冷启动将持久化前台持续会话恢复进内存缓存以便续写',
  });
}

/** 统一按作用域解析当前可复用的前台会话实例（优先内存映射，未命中时走冷启动回查）。 */
async function resolveReusableFrontCandidate(params: {
  readonly bus: busService.Bus;                         /** 总线实例 */
  readonly activeFrontByScope?: Map<string, string>;    /** 同作用域活跃前台会话映射表 */
  readonly frontScopeKey: string;                       /** 前台持续复用作用域键 */
  readonly target: FrontScopeTarget;                    /** 作用域匹配特征 */
}): Promise<SessionInstance | undefined> {
  const { bus, activeFrontByScope, frontScopeKey, target } = params;
  const mappedId = activeFrontByScope?.get(frontScopeKey);
  if (mappedId !== undefined && mappedId.length > 0) {
    const cached = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'get', args: [mappedId],
      reason: '按作用域映射查找当前活跃前台持续会话实例',
    });
    if (cached !== undefined) return cached;
  }

  const memId = findInMemoryFrontCandidateId(bus, target);
  if (memId !== undefined) {
    const memSession = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'get', args: [memId],
      reason: '冷启动命中内存前台持续会话实例',
    });
    if (memSession !== undefined) {
      activeFrontByScope?.set(frontScopeKey, memSession.row.id);
      return memSession;
    }
  }

  const restored = await restoreColdBootFrontSession(bus, target);
  if (restored !== undefined) activeFrontByScope?.set(frontScopeKey, restored.row.id);
  return restored;
}


/** 尝试复用同作用域下未超 256K 上限的空闲前台会话；若超限则标记滚动来源并返回 undefined。 */
async function tryReuseFrontSession(params: {
  readonly bus: busService.Bus;                              /** 总线实例 */
  readonly activeFrontByScope?: Map<string, string>;         /** 同作用域活跃前台会话映射表 */
  readonly frontScopeKey: string;                            /** 前台持续复用作用域键 */
  readonly target: FrontScopeTarget;                         /** 作用域匹配特征 */
  readonly rawConfig: Readonly<Record<string, unknown>>;     /** 原始配置快照 */
  readonly incomingText: string;                             /** 本轮入站消息正文 */
  readonly thinkingEffort: string;                           /** 本轮生效思考强度 */
  readonly executionMode: 'auto' | 'approve';                /** 本轮生效工具权限模式 */
  readonly extraMeta: Record<string, unknown>;               /** 新建会话扩展元数据（超限时写入滚动来源） */
}): Promise<MergedTurn | undefined> {
  const {
    bus, activeFrontByScope, frontScopeKey, target, rawConfig,
    incomingText, thinkingEffort, executionMode, extraMeta,
  } = params;
  const candidate = await resolveReusableFrontCandidate({
    bus, activeFrontByScope, frontScopeKey, target,
  });
  if (candidate === undefined) return undefined;
  const isNotArchived = candidate.row.archived !== true && candidate.row.state !== 'archived';
  const isIdleForReuse = candidate.row.state !== 'running' && candidate.row.state !== 'failed'
    && !candidate.loopRunning;
  if (!isNotArchived || !isIdleForReuse) return undefined;

  const maxFrontTokens = readMaxFrontContextTokens(rawConfig);
  const estimatedTokens = estimateSessionContextTokens(candidate, incomingText);
  if (estimatedTokens >= maxFrontTokens) {
    extraMeta.rolledOverFromSessionId = candidate.row.id;
    return undefined;
  }

  const baseTranscriptLen = candidate.messages.length;
  if (candidate.读取扩展数据('thinkingEffort') !== thinkingEffort) {
    candidate.写入扩展数据({ key: 'thinkingEffort', value: thinkingEffort });
  }
  if (candidate.读取扩展数据('executionMode') !== executionMode) {
    candidate.写入扩展数据({ key: 'executionMode', value: executionMode });
  }
  activeFrontByScope?.set(frontScopeKey, candidate.row.id);
  candidate.appendMessage({ content: incomingText });
  return { session: candidate, runResult: candidate.run(), baseTranscriptLen };
}


/**
 * 统一渠道收件核心流程：校验正文、解析机器人/模型与次高思考档位、1 秒窗口合并并复用 256K 持续前台会话或新开 20 位并发会话。
 * 调用方：由 `Bots.receiveMessage` 独占调用，供网页、飞书等渠道共享。建议英文：receiveMessage
 */
export async function 接收渠道消息(params: {
  readonly bus: busService.Bus;                          /** 总线实例 */
  readonly batches: Map<string, MergeBatchSlot>;         /** 本应用等待合并的消息 */
  readonly activeFrontByScope?: Map<string, string>;     /** 同作用域当前复用的前台会话编号映射 */
  readonly input: ReceiveMessageInput;                   /** 标准入站收件参数 */
}): Promise<MergeOutcome> {
  // ======================================= 1. 校验消息、机器人和工作区 =======================================
  const { input, bus, batches, activeFrontByScope } = params;
  if (typeof input !== 'object' || input === null || typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new Error('消息正文不能为空');
  }


  const channel = recordUtils.readNonEmptyText({ value: input.channel, fallback: 'web' });
  const sender = recordUtils.readNonEmptyText({ value: input.sender, fallback: 'user' });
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
  await inbox.校验同工作区分叉({ bus, forkFromSessionId: forkId, targetWorkspace: bot.workspace });


  // ======================================= 2. 确定思考档位和权限 =======================================
  const thinkingEffort = modelCapabilities.解析思考档位({
    bus, from: 'bots', model: bot.model, requested: input.thinkingEffort,
  });
  const executionMode: 'auto' | 'approve' = input.executionMode === 'auto' ? 'auto' : 'approve';
  const rawMetadata = recordUtils.isPlainObject(input.metadata) ? input.metadata : {};
  const forceNewSession = input.newSession === true;


  // ======================================= 3. 合并同一秒的消息 =======================================
  // 分开编码各字段，避免带冒号的自定义键撞到其他隔离域。审批消息不能搭上自动执行的会话。
  const mergeKey = JSON.stringify([
    channel, bot.botId, bot.workspace, bot.relayWorker, scopeKey,
    recordUtils.readNonEmptyText({ value: input.mergeKey }),
    sender, bot.model, sessionKind, thinkingEffort, forkId, executionMode,
    forceNewSession, rawMetadata.isOwner, rawMetadata.sessionAudience,
  ]);
  const pending = batches.get(mergeKey);
  if (pending) {
    const index = pending.texts.push(input.text) - 1;
    const turn = await pending.promise;
    return { turn, index, count: pending.texts.length };
  }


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

    const isReusableFrontScope = sessionKind === 'front' && forkId.length === 0 && resolvedRoute.workerId.length === 0;
    const frontTarget: FrontScopeTarget = {
      channel, botId: bot.botId, workspace: bot.workspace, scopeKey, sender,
      model: sessionModel, executionMode,
      isOwner: Boolean(rawMetadata.isOwner),
      sessionAudience: recordUtils.readNonEmptyText({ value: rawMetadata.sessionAudience }),
    };
    const frontScopeKey = buildFrontScopeKey(frontTarget);
    const shouldTryReuse = isReusableFrontScope && !forceNewSession && isReuseFrontSessionEnabled(routeConfig.raw);

    if (shouldTryReuse) {
      const reused = await tryReuseFrontSession({
        bus, activeFrontByScope, frontScopeKey, target: frontTarget, rawConfig: routeConfig.raw,
        incomingText: resolvedRoute.text, thinkingEffort, executionMode, extraMeta,
      });
      if (reused !== undefined) return reused;
    }

    const initialTitle = harnessPrompt.deriveProvisionalTitle(resolvedRoute.text);
    const hasExistingTitle = typeof extraMeta.title === 'string' && extraMeta.title.trim().length > 0;
    if (!hasExistingTitle) {
      extraMeta.title = initialTitle;
      extraMeta.titleSource = 'auto';
    }

    const session = createFlowSession({
      bus, from: 'bots', kind: sessionKind, model: sessionModel, thinkingEffort,
      botId: bot.botId, botName: bot.botName, workspace: bot.workspace, channel, sender,
      forkFromSessionId: forkId || undefined, extraMeta, entryTrace,
      reason: '统一渠道收件：窗口收口后新建 20 位并发会话并开跑',
    });
    if (isReusableFrontScope) {
      activeFrontByScope?.set(frontScopeKey, session.row.id);
    }

    let seedTitle = initialTitle;
    if (typeof extraMeta.title === 'string' && extraMeta.title.trim().length > 0) {
      seedTitle = extraMeta.title.trim();
    }
    const seedTitleSource: 'auto' | 'manual' = extraMeta.titleSource === 'manual' ? 'manual' : 'auto';
    try {
      await bus.CallFn({
        from: 'bots', plugin: 'sessions', fn: 'setTitle',
        args: [{ sessionId: session.row.id, title: seedTitle, source: seedTitleSource }],
        reason: '新会话创建即写入首句临时标题避免工作区无标题',
      });
    } catch { /* 离线或精简探针环境跳过标题落盘 */ }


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
    session.appendMessage({ content: resolvedRoute.text });
    return { session, runResult: session.run(), baseTranscriptLen: 0 };
  };


  // ======================================= 启动合并计时器 =======================================
  const texts = [input.text];
  const { promise, resolve, reject } = Promise.withResolvers<MergedTurn>();
  const timer = setTimeout(() => {
    batches.delete(mergeKey);
    resolve(dispatch(texts.join('\n')));
  }, 1000);
  batches.set(mergeKey, { texts, promise, timer, reject });
  const turn = await promise;
  return { turn, index: 0, count: texts.length };
}


/** 每个分组只持有一份正文、一个定时器和一个共享结果。 */
export interface MergeBatchSlot {
  readonly texts: string[];                         /** 按到达顺序存储 */
  readonly promise: Promise<MergedTurn>;            /** 共享投递结果 */
  readonly timer: ReturnType<typeof setTimeout>;    /** 合并窗口 */
  readonly reject: (error: Error) => void;          /** 停机时通知等待者 */
}
