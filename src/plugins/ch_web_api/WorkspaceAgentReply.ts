/**
 * 玄圭 AI 工作区级外部客户持久会话 API、`submit_reply` 强制交卷与决策质检守卫（归属 `ch_web_api`）：
 * 1. 零 Bot 耦合直连解析：工作区外部 API 直接读取工作区 `apiConfig` 或全局 `default_model`（绝不借壳 `bots[0]`），
 *    拒绝 `external-relay` 与无工具能力模型，并令 `ping: true` 与真实请求共享同一前置校验；
 * 2. 强客户身份与双层锁：必须提供稳定客户 ID/handle/threadId（缺失直接 400 拒绝，绝不退化至店铺账号或纯昵称），
 *    以无碰撞 `customerKey` 走 SQL 复合索引冷恢复，显式 `sessionId` 先只读鉴权后修改，并按客户与会话双层排队；
 * 3. 纯内存瞬态沙箱与双关口质检：外部回合状态仅存内存（零脏键落盘），配合关口三工具白名单与 `submit_reply`
 *    单飞质检（防提示词注入、区分内容驳回与上游故障、转人工严禁返回正文），落盘屏障确认后再返 HTTP 响应；
 * 4. 核心导出：`extractExternalCallScope`、`replyPingIfRequested`、`mountExternalReplyGuard`、`handleWorkspaceAgentReply`。
 * 上游调用方：`ch_web_api/Index.ts`、`WorkspaceRoutes.ts`、`SessionRoutes.ts`。
 */
import * as crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type {
  AnsweredRequest, OutboundReplyReviewResult, OutboundReplyReviewTurn,
  SessionInstance, ThinkingEffort, ToolGate, WorkspaceRecord,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

//==========================================================
//  1. 常量、平台简称映射与单轮外部交卷状态契约
//==========================================================

/** 外部客户单轮对话步数、打回上限、超时与报文体积硬约束常量。 */
const DEFAULT_EXTERNAL_MAX_STEPS = 8;
const MAX_EXTERNAL_STEPS_CAP = 16;
const MAX_SUBMIT_REMIND_COUNT = 2;
const MAX_QA_REJECT_COUNT = 2;
const MAX_TITLE_CODEPOINTS = 48;
const MAX_PROMPT_CHARS = 32_768;
const MAX_CONTEXT_JSON_BYTES = 65_536;
const MAX_LOCK_QUEUE_DEPTH = 4;
const DEFAULT_EXTERNAL_TURN_TIMEOUT_MS = 90_000;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1_000;
const MAX_IDEMPOTENCY_ENTRIES = 500;
/** 外部客户强制交卷工具名称与关口二系统打回提醒固定前缀。 */
const SUBMIT_REPLY_TOOL_NAME = 'submit_reply';
const GATE_REMINDER_PREFIX = '【系统强制关口】';

/** 常见外部社媒平台标准短标识映射表。 */
const PLATFORM_SHORT_MAP = new Map<string, string>([
  ['instagram', 'ins'], ['ig', 'ins'], ['xiaohongshu', 'xhs'], ['rednote', 'xhs'],
  ['pinduoduo', 'pdd'], ['xianyu', 'xianyu'], ['wechat', 'wx'], ['weixin', 'wx'],
  ['douyin', 'dy'], ['tiktok', 'dy'], ['whatsapp', 'wa'], ['messenger', 'msg'], ['line', 'line'],
]);

/** 外部客户身份提取与安全标题解析结果。 */
export interface ExternalCustomerScope {
  readonly sender?: string;                             /** 可选外部发送方标识 */
  readonly customerKey: string;                         /** 无碰撞清洗后的客户唯一会话查找键（不含可变昵称） */
  readonly scopeKey?: string;                           /** 用于异步并发隔离的作用域键 */
  readonly desiredTitle: string;                        /** 建议写入工作区的清晰展示标题（显式 title 优先） */
  readonly explicitTitle: boolean;                      /** 本次请求是否显式指定了要覆盖的新标题 */
  readonly hasExternalContext: boolean;                 /** 请求体是否携带外部结构化 context */
  readonly compactContext?: Record<string, unknown>;    /** 裁剪后的脱敏紧凑外部摘要（<=4KB） */
}

/** 工作区外部直连模型解析结果（与 Bot 配置彻底解耦）。 */
interface WorkspaceDirectTarget {
  readonly workspace: WorkspaceRecord;     /** 目标工作区记录 */
  readonly botId: string;                  /** 隔离虚拟标识 ws_<id> 或显式直连 Bot ID */
  readonly botName: string;                /** 展示名称 */
  readonly model: string;                  /** 生效直连 HTTP 模型标识 */
  readonly decisionModel?: string;         /** 工作区级可选质检模型标识 */
  readonly systemPrompt: string;           /** 工作区级可选专属提示词 */
  readonly maxSteps: number;               /** 生效单轮步数上限 */
}

/** 单个外部会话单轮推理期间的完整内存态控制对象。 */
interface ExternalTurnDetail {
  readonly transient: boardRoomUtils.ExternalTurnTransient;    /** 共享纯内存瞬态句柄 */
  readonly decisionModel?: string;                             /** 服务端允许的质检决策模型 */
  readonly rawCustomerQuestion: string;                        /** 本轮客户原始纯净提问 */
  readonly startMessageCount: number;                          /** 本轮开始前的历史消息数（区分旧历史与本轮草稿） */
  remindCount: number;                                         /** 未调 submit_reply 被关口二打回提醒次数 */
  qaRejectCount: number;                                       /** 被决策模型质检内容驳回次数 */
  qaInfraError: boolean;                                       /** 质检决策模型是否发生基础设施故障 */
  salvaged: boolean;                                           /** 是否经兜底路径通过质检抢救 */
  suggestedDraft: string;                                      /** 转人工时供内部运营参考的草稿（绝不放入 reply） */
  note: string;                                                /** 转人工原因或内部运营备注 */
  qaReviewed: boolean;                                         /** 本次定稿是否经过了决策质检 */
  qaReason: string;                                            /** 最近一次质检结论或驳回原因 */
  customerLanguage: string;                                    /** 质检识别出的客户语种 */
  replyLanguage: string;                                       /** 质检识别出的回复语种 */
}

/** 幂等响应缓存条目结构。 */
interface IdempotencyEntry {
  readonly statusCode: number;                  /** 缓存的 HTTP 状态码 */
  readonly payload: Record<string, unknown>;    /** 缓存的 JSON 响应体 */
  readonly expiresAt: number;                   /** 过期毫秒时间戳 */
}

/** `resolveSessionForAppend` 复用回调签名（由 SessionRoutes 传入避免重复实现）。 */
export type ResolveAppendSessionFn = (input: {
  readonly bus: Bus;                                      /** 总线门面 */
  readonly sessionId: string;                             /** 目标会话 ID */
  readonly requestedModel?: string;                       /** 可选动态模型覆盖 */
  readonly requestedBotId?: string;                       /** 可选动态机器人覆盖 */
  readonly requestedThinkingEffort?: ThinkingEffort;      /** 可选思考强度覆盖 */
}) => Promise<
  | { readonly ok: true; readonly session: SessionInstance }
  | { readonly ok: false; readonly statusCode: number; readonly error: string }
>;

/** 活跃外部回合详情表、双层互斥锁尾链、排队计数器与幂等结果缓存。 */
const activeExternalDetails = new Map<string, ExternalTurnDetail>();
const lockTailMap = new Map<string, Promise<void>>();
const lockPendingCount = new Map<string, number>();
const idempotencyCache = new Map<string, IdempotencyEntry>();

//==========================================================
//  2. 客户唯一标识清洗、有界双层锁、幂等与模型解析
//==========================================================

/** 按 Unicode 码点安全截断字符串，避免切断 Emoji UTF-16 代理对。 */
function sliceByCodePoints(raw: string, maxCodePoints: number): string {
  return Array.from(raw).slice(0, maxCodePoints).join('');
}

/** 安全读取字符串或有限数字字段（兼容平台以 JSON number 传客户 ID）。 */
function readIdScalar(record: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (record === undefined) return '';
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

/** 清洗字符串为可安全作为文件名与会话标题的精简片段（保留中/英/日/法等字母与数字）。 */
export function sanitizeSafeCustomerSegment(raw: string, maxLen = 36): string {
  const clean = raw.trim().replace(/^@+/u, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/_+/gu, '_').replace(/^_+|_+$/gu, '');
  return sliceByCodePoints(clean, maxLen);
}

/** 规整平台名称为简洁前缀（如 instagram -> ins、xiaohongshu -> xhs）。 */
function normalizePlatformPrefix(rawPlatform: string): string {
  const lower = rawPlatform.trim().toLowerCase();
  return PLATFORM_SHORT_MAP.get(lower) ?? (sanitizeSafeCustomerSegment(lower, 16) || 'ext');
}

/** 计算稳定 6 位十六进制短哈希（用于消除替换特殊字符或截断引起的键碰撞）。 */
function shortStableHash(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6);
}

/** 从外部请求体提取强隔离、无碰撞客户键（严禁退化到我方店铺账号或纯昵称）与可读展示标题。 */
export function extractExternalCallScope(body: Record<string, unknown>): ExternalCustomerScope {
  // 1. 安全解构 context、customer 与 account 嵌套对象及发送方标识
  const ctx = recordUtils.isPlainObject(body.context) ? body.context : undefined;
  let customer: Record<string, unknown> | undefined;
  let account: Record<string, unknown> | undefined;
  if (ctx !== undefined) {
    if (recordUtils.isPlainObject(ctx.customer)) customer = ctx.customer;
    if (recordUtils.isPlainObject(ctx.account)) account = ctx.account;
  }
  const rawPlat = ctx !== undefined ? readIdScalar(ctx, ['platform']) : '';
  const plat = rawPlat.length > 0 ? normalizePlatformPrefix(rawPlat) : '';
  const acctId = readIdScalar(account, ['id', 'handle']);
  const custId = readIdScalar(customer, ['id', 'userId']);
  const custHandle = readIdScalar(customer, ['handle']);
  const custName = readIdScalar(customer, ['name']);
  const threadId = readIdScalar(body, ['threadId']) || readIdScalar(ctx, ['threadId']);
  const explicitCust = readIdScalar(body, ['customerId', 'scopeKey']);
  const sender = readIdScalar(body, ['sender']) || custHandle || custName || custId || undefined;


  // 2. 仅基于不可变/显式客户标识构造查找键 customerKey（绝不含可变昵称，绝不退化到 acctId）
  let customerKey = '';
  let displayId = '';
  const effectivePlat = plat || 'ext';
  const rawPrimary = explicitCust || custId || custHandle || threadId;
  if (rawPrimary.length > 0) {
    const primarySeg = sanitizeSafeCustomerSegment(rawPrimary, 32);
    const acctSeg = sanitizeSafeCustomerSegment(acctId, 16);
    const keyParts: string[] = [];
    if (explicitCust.length > 0 && plat.length === 0) {
      if (primarySeg.length > 0) keyParts.push(primarySeg);
    } else {
      keyParts.push(effectivePlat);
      if (acctSeg.length > 0 && !primarySeg.toLowerCase().startsWith(acctSeg.toLowerCase())) keyParts.push(acctSeg);
      if (primarySeg.length > 0) keyParts.push(primarySeg);
    }
    const rawCanonical = `${effectivePlat}|${acctId}|${rawPrimary}`;
    const rawTrimmed = rawPrimary.replace(/^@+/u, '');
    const needsHash = primarySeg !== rawTrimmed || keyParts.join('_').length > 56;
    let joined = keyParts.join('_');
    if (joined.length === 0) joined = `${effectivePlat}_u`;
    if (needsHash) joined = `${sliceByCodePoints(joined, 52)}_h${shortStableHash(rawCanonical)}`;
    customerKey = sliceByCodePoints(joined, 64);
    displayId = primarySeg || shortStableHash(rawCanonical);
  }


  // 3. 拼装工作区可读标题（显式 title 优先，否则用 平台_客户ID_安全昵称）与紧凑脱敏摘要
  const rawTitle = recordUtils.readOptionalText({ record: body, key: 'title', trim: true }) ?? '';
  const cleanTitle = sliceByCodePoints(rawTitle.replace(/\s+/gu, ' ').trim(), MAX_TITLE_CODEPOINTS);
  const explicitTitle = cleanTitle.length > 0;
  const nickSeg = sanitizeSafeCustomerSegment(custName, 20);
  const titleParts: string[] = [];
  if (displayId.length > 0) {
    if (plat.length > 0 && !displayId.toLowerCase().startsWith(`${plat}_`)) titleParts.push(plat);
    titleParts.push(displayId);
    if (nickSeg.length > 0 && nickSeg.toLowerCase() !== displayId.toLowerCase()) titleParts.push(nickSeg);
  }
  const defaultTitle = sliceByCodePoints(titleParts.join('_') || customerKey, MAX_TITLE_CODEPOINTS);
  let compactContext: Record<string, unknown> | undefined;
  if (ctx !== undefined) {
    compactContext = {
      ...(rawPlat.length > 0 ? { platform: rawPlat.slice(0, 32) } : {}),
      ...(acctId.length > 0 ? { accountId: acctId.slice(0, 64) } : {}),
      ...(rawPrimary.length > 0 ? { customerId: rawPrimary.slice(0, 64) } : {}),
      ...(custHandle.length > 0 ? { customerHandle: custHandle.slice(0, 64) } : {}),
      ...(custName.length > 0 ? { customerName: custName.slice(0, 64) } : {}),
    };
  }
  return {
    sender, customerKey, scopeKey: customerKey || undefined,
    desiredTitle: explicitTitle ? cleanTitle : defaultTitle,
    explicitTitle, hasExternalContext: ctx !== undefined, compactContext,
  };
}

/** 获取有界互斥锁（支持队列深度上限与排队中断连即时取消）。 */
async function withBoundedLock<T>(
  lockKey: string, isAborted: () => boolean, task: () => Promise<T>,
): Promise<
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false; readonly reason: 'queue_full' | 'aborted' }
> {
  if (lockKey.length === 0) return { acquired: true, value: await task() };
  const pending = lockPendingCount.get(lockKey) ?? 0;
  if (pending >= MAX_LOCK_QUEUE_DEPTH) return { acquired: false, reason: 'queue_full' };
  lockPendingCount.set(lockKey, pending + 1);

  const prior = lockTailMap.get(lockKey) ?? Promise.resolve();
  let releaseLock: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { releaseLock = resolve; });
  const nextTail = prior.then(() => gate);
  lockTailMap.set(lockKey, nextTail);

  try {
    await prior;
    if (isAborted()) return { acquired: false, reason: 'aborted' };
    return { acquired: true, value: await task() };
  } finally {
    releaseLock();
    if (lockTailMap.get(lockKey) === nextTail) lockTailMap.delete(lockKey);
    const left = (lockPendingCount.get(lockKey) ?? 1) - 1;
    if (left <= 0) lockPendingCount.delete(lockKey);
    else lockPendingCount.set(lockKey, left);
  }
}

/** 校验可选协同授权调用方 `userId` 白名单（非空数组但无有效条目时 fail-closed 拒绝）。 */
function assertAuthorizedCallerUser(
  bus: Bus, req: FastifyRequest, body: Record<string, unknown>,
): { readonly ok: boolean; readonly userId: string; readonly error?: string } {
  const headerVal = req.headers['x-jimu-user-id'];
  const userId = (recordUtils.readOptionalText({ record: body, key: 'userId', trim: true }) ?? '')
    || (typeof headerVal === 'string' ? headerVal.trim() : '');
  const config = bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '核验外部会话 API 是否配置授权 userId 白名单',
  });
  const serverCfg = recordUtils.isPlainObject(config.raw.server) ? config.raw.server : undefined;
  const rawList = serverCfg !== undefined ? serverCfg.authorized_user_ids : undefined;
  if (!Array.isArray(rawList) || rawList.length === 0) return { ok: true, userId };
  const allowSet = new Set(
    rawList.filter((it): it is string => typeof it === 'string' && it.trim().length > 0).map((it) => it.trim()),
  );
  if (allowSet.size === 0) return { ok: false, userId, error: '服务端 authorized_user_ids 白名单配置无效，已拒绝访问' };
  if (allowSet.has(userId)) return { ok: true, userId };
  return { ok: false, userId, error: '未授权的外部调用方 userId' };
}

/** 按工作区 API 配置与全局 default_model 解析直连工具模型（彻底解耦 Bot，绝不借壳 bots[0]）。 */
function resolveWorkspaceDirectTarget(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly workspaceId: string;            /** 目标工作区 ID */
  readonly requestedBotId?: string;        /** 可选显式指定直连 Bot ID */
  readonly requestedModel?: string;        /** 可选显式覆盖模型 */
}):
  | { readonly ok: true; readonly target: WorkspaceDirectTarget }
  | { readonly ok: false; readonly statusCode: number; readonly error: string } {
  // 1. O(1) 点查工作区记录与可选 API 配置，并校验显式 botId（未传时与 Bot 零耦合）
  const { bus, workspaceId, requestedBotId, requestedModel } = input;
  if (!httpCore.isPluginOnline({ bus, pluginName: 'workspaces', reason: '校验目标工作区存在性' })) {
    return { ok: false, statusCode: 503, error: '工作区插件未就绪' };
  }
  const ws = bus.CallFn({
    from: 'ch_web_api', plugin: 'workspaces', fn: 'getWorkspace', args: [workspaceId],
    reason: 'O(1) 主键点查工作区记录与 API 配置',
  });
  if (ws === undefined) {
    return { ok: false, statusCode: 404, error: `工作区不存在，请先在玄圭 AI 中创建：${workspaceId}` };
  }

  let botId = `ws_${ws.id}`;
  let botName = ws.name || ws.id;
  let explicitBotModel = '';
  const cleanBotId = requestedBotId?.trim() ?? '';
  if (cleanBotId.length > 0) {
    const picked = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [cleanBotId], reason: '核验显式指定直连机器人存在',
    });
    if (picked === undefined) return { ok: false, statusCode: 404, error: `指定的机器人不存在：${cleanBotId}` };
    if ((picked.relayWorker ?? '').trim().length > 0) {
      return { ok: false, statusCode: 409, error: '目标机器人绑定了外置异步中继，请使用工作区直连默认模型或异步接口' };
    }
    botId = picked.id;
    botName = picked.name;
    explicitBotModel = picked.model.trim();
  }


  // 2. 解析生效直连模型：显式 model > 显式 Bot 模型 > 工作区 apiConfig.model > 全局 default_model > 首个直连 HTTP 模型
  const config = bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取全局 default_model 解析工作区外部直连模型',
  });
  const cfgDefaultModel = recordUtils.readStringField({ record: config.raw, keys: ['default_model', 'defaultModel'] });
  const wsModel = ws.apiConfig?.model?.trim() ?? '';
  let chosenModel = (requestedModel?.trim() ?? '') || explicitBotModel || wsModel || cfgDefaultModel;
  if (chosenModel.length === 0) {
    for (const provider of Object.values(config.providers)) {
      const isNonHttpApi = provider.api === 'external-relay'
        || provider.api === 'agy-cli'
        || provider.api === 'agy-acp';
      if (isNonHttpApi || provider.models.length === 0) continue;
      if (provider.baseUrl.trim().length > 0) { chosenModel = `${provider.id}/${provider.models[0] ?? ''}`; break; }
    }
  }
  if (chosenModel.length === 0) {
    return { ok: false, statusCode: 400, error: '未配置可用的全局直连 default_model，请在设置中配置直连模型' };
  }

  const resolvedModel = bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'resolveModel', args: [chosenModel],
    reason: '校验工作区外部会话模型协议是否支持工具直连调用',
  });
  if (resolvedModel === undefined) {
    return { ok: false, statusCode: 400, error: `模型未在 providers 中配置：${chosenModel}` };
  }
  if (resolvedModel.provider.api === 'external-relay') {
    return { ok: false, statusCode: 409, error: '目标模型属于外置异步中继，工作区同步接口请使用直连 default_model' };
  }
  if (resolvedModel.provider.api === 'agy-cli' || resolvedModel.provider.api === 'agy-acp') {
    return {
      ok: false, statusCode: 400,
      error: `${resolvedModel.provider.api} 不支持工具调用交卷，工作区外部接口请配置直连 HTTP 模型`,
    };
  }
  return {
    ok: true,
    target: {
      workspace: ws, botId, botName, model: chosenModel,
      decisionModel: ws.apiConfig?.decisionModel,
      systemPrompt: ws.apiConfig?.systemPrompt ?? '',
      maxSteps: ws.apiConfig?.maxSteps ?? DEFAULT_EXTERNAL_MAX_STEPS,
    },
  };
}

/** 读取并清理过期幂等缓存条目。 */
function readIdempotencyHit(key: string): IdempotencyEntry | undefined {
  if (key.length === 0) return undefined;
  const hit = idempotencyCache.get(key);
  if (hit === undefined) return undefined;
  if (hit.expiresAt < Date.now()) { idempotencyCache.delete(key); return undefined; }
  return hit;
}

/** 写入有界幂等缓存（超限时淘汰最老条目）。 */
function writeIdempotencyHit(key: string, statusCode: number, payload: Record<string, unknown>): void {
  if (key.length === 0) return;
  if (idempotencyCache.has(key)) idempotencyCache.delete(key);
  idempotencyCache.set(key, { statusCode, payload, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS });
  if (idempotencyCache.size > MAX_IDEMPOTENCY_ENTRIES) {
    const oldest = idempotencyCache.keys().next().value;
    if (typeof oldest === 'string') idempotencyCache.delete(oldest);
  }
}

/** 处理 `ping: true` 零 Token 连通性探活（与真实请求复用同一工作区与直连模型校验，杜绝假绿灯）。 */
export async function replyPingIfRequested(input: {
  readonly bus: Bus;                         /** 强类型总线门面 */
  readonly body: Record<string, unknown>;    /** 已规整请求体 */
  readonly workspaceId?: string;             /** 可选目标固定工作区 ID */
  readonly requestedBotId?: string;          /** 可选目标机器人 ID */
  readonly requestedModel?: string;          /** 可选覆盖模型 */
  readonly reply: FastifyReply;              /** Fastify 响应对象 */
}): Promise<boolean> {
  if (input.body.ping !== true) return false;
  const wsId = input.workspaceId?.trim() || 'default';
  const resolved = resolveWorkspaceDirectTarget({
    bus: input.bus, workspaceId: wsId, requestedBotId: input.requestedBotId, requestedModel: input.requestedModel,
  });
  if (!resolved.ok) {
    await input.reply.code(resolved.statusCode).send({ ok: false, error: resolved.error });
    return true;
  }
  const { target } = resolved;
  await input.reply.code(200).send({
    ok: true, ping: true, workspaceId: target.workspace.id, workspaceName: target.workspace.name,
    botId: target.botId, botName: target.botName, model: target.model,
    reply: '玄圭 AI 工作区会话接口在线就绪', text: '玄圭 AI 工作区会话接口在线就绪',
  });
  return true;
}

//==========================================================
//  3. `submit_reply` 强制交卷工具与关口二/关口三守卫
//==========================================================

/** 提取干净的客户与已交付助手对话上下文（剔除内部关口提醒与本轮未批准中间草稿）。 */
function extractCleanTranscriptForQa(
  session: SessionInstance, startMessageCount: number, rawLatestQuestion: string,
): OutboundReplyReviewTurn[] {
  const turns: OutboundReplyReviewTurn[] = [];
  for (let i = 0; i < session.messages.length; i += 1) {
    const msg = session.messages[i];
    if (msg === undefined) continue;
    const text = msg.text.trim();
    if (text.length === 0) continue;
    if (msg.role === 'user' && !text.startsWith(GATE_REMINDER_PREFIX)) {
      turns.push({ role: 'user', text });
    } else if (msg.role === 'assistant' && i < startMessageCount && (msg.toolCalls?.length ?? 0) === 0) {
      turns.push({ role: 'assistant', text });
    }
  }
  if (rawLatestQuestion.trim().length > 0 && turns.length > 0) {
    for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
      if (turns[idx]?.role === 'user') { turns[idx] = { role: 'user', text: rawLatestQuestion.trim() }; break; }
    }
  }
  return turns;
}

/** 统一调用服务端强制决策模型质检（缺插件时返回 infra_error，绝不静默跳过）。 */
async function runServerEnforcedQa(input: {
  readonly bus: Bus;                         /** 总线门面 */
  readonly session: SessionInstance;         /** 当前会话 */
  readonly detail: ExternalTurnDetail;       /** 本轮追踪详情 */
  readonly candidateReply: string;           /** 候选回复正文 */
  readonly signal?: AbortSignal;             /** 中止信号 */
}): Promise<OutboundReplyReviewResult> {
  const { bus, session, detail, candidateReply, signal } = input;
  if (!httpCore.isPluginOnline({ bus, pluginName: 'decision', reason: '对客答复强制质检' })) {
    return {
      pass: false, status: 'infra_error', customerLanguage: 'unknown', replyLanguage: 'unknown',
      reason: '质检决策插件未在线，拒绝未审核放行', reviewerModel: '',
    };
  }
  return bus.CallFn({
    from: 'ch_web_api', plugin: 'decision', fn: 'reviewOutboundReply',
    args: [{
      botId: session.row.currentBotId, model: detail.decisionModel, fallbackModel: session.row.model,
      latestCustomerMessage: detail.rawCustomerQuestion,
      transcript: extractCleanTranscriptForQa(session, detail.startMessageCount, detail.rawCustomerQuestion),
      candidateReply, signal,
    }],
    reason: '调用决策模型结合干净聊天上下文审查对客答复语种与零思考泄漏',
  });
}

/** 挂载外部会话 `submit_reply` 强制交卷工具、关口三沙箱门禁与关口二打回守卫，返回卸载函数。 */
export function mountExternalReplyGuard(bus: Bus): () => void {
  // 1. 注册 `submit_reply` 专用交卷工具（单飞互斥、服务端强制质检、驳回上限自动转人工）
  const { objSchema, pStr, pBool } = recordUtils;
  bus.CallFn({
    from: 'ch_web_api', plugin: 'tools', fn: 'register',
    args: [{
      name: SUBMIT_REPLY_TOOL_NAME, owner: 'ch_web_api', sessionKinds: ['front'],
      description: '外部客户会话专用最终交卷工具：必须经此提交直接发给客户的纯净回复'
        + '（语种与客户最新提问严格一致，严禁含思考过程或内部说明），或设 needHuman=true 转人工。',
      parameters: objSchema({
        reply: pStr('最终发送给外部客户的纯净回复正文（needHuman 为 true 时可留空）'),
        needHuman: pBool('无法确认答案、缺少资料或遇敏感投诉时设为 true 转交人工处理'),
        note: pStr('可选：留给内部运营查看的备注或转人工原因（绝不会发给客户）'),
      }),
      run: async (input) => {
        const detail = activeExternalDetails.get(input.session.row.id);
        if (detail === undefined) throw new Error('当前会话不支持此工具');
        const tr = detail.transient;
        if (tr.finalized) return '本轮已完成交卷，忽略重复调用';
        if (tr.submitting) return '已有交卷正在质检审核中，忽略并发重复调用';

        tr.submitting = true;
        try {
          const cleanReply = typeof input.args.reply === 'string' ? input.args.reply.trim() : '';
          const cleanNote = typeof input.args.note === 'string' ? input.args.note.trim() : '';
          if (input.args.needHuman === true) {
            tr.finalized = true; tr.delivered = false; tr.needHuman = true; tr.deliveredReply = '';
            detail.suggestedDraft = cleanReply;
            detail.note = cleanNote || 'AI 判定需人工介入确认';
            return '已登记转人工处理，本轮外部会话安全收口';
          }
          if (cleanReply.length === 0) throw new Error('reply 不能为空；若无法回复客户，请设 needHuman=true 并填 note');

          const review = await runServerEnforcedQa({
            bus, session: input.session, detail, candidateReply: cleanReply, signal: input.signal,
          });
          detail.qaReviewed = true; detail.qaReason = review.reason;
          detail.customerLanguage = review.customerLanguage; detail.replyLanguage = review.replyLanguage;
          if (review.status === 'infra_error') {
            detail.qaInfraError = true; tr.finalized = true; tr.delivered = false; tr.needHuman = true;
            tr.deliveredReply = ''; detail.note = review.reason;
            return '质检模型暂不可用，本轮已停发并交由人工处理';
          }
          if (!review.pass) {
            detail.qaRejectCount += 1;
            if (detail.qaRejectCount > MAX_QA_REJECT_COUNT) {
              tr.finalized = true; tr.delivered = false; tr.needHuman = true; tr.deliveredReply = '';
              detail.suggestedDraft = cleanReply;
              detail.note = `连续 ${String(detail.qaRejectCount)} 次质检未通过（${review.reason}），自动转交人工`;
              return '连续质检未通过，已自动转交人工处理';
            }
            throw new Error(`【决策模型质检驳回（第 ${String(detail.qaRejectCount)} 次）】${review.reason}。`
              + '请严格使用客户最新提问语种重写纯净回复（绝不含思考过程或工具痕迹），再重新调用 submit_reply！');
          }
          tr.finalized = true; tr.delivered = true; tr.needHuman = false; tr.deliveredReply = cleanReply;
          detail.note = cleanNote;
          return '决策模型质检通过，对客纯净定稿已锁定提交';
        } finally {
          tr.submitting = false;
        }
      },
    }],
    reason: '初始化：登记外部客户会话专用 submit_reply 强制交卷与决策质检工具',
  });


  // 2. 监听关口三（before-tool）：执行器强制外部沙箱工具白名单、末步单工具收敛与交卷后单飞拦截
  const offBeforeTool = bus.On({
    module: 'ch_web_api', event: 'session/before-tool', handlerName: '检查客户工具权限',
    reason: '外部客户沙箱会话工具白名单与单次交卷幂等门禁',
    handler: (gate: ToolGate) => {
      const detail = activeExternalDetails.get(gate.session.row.id);
      const isExt = detail !== undefined || boardRoomUtils.isExternalCustomerSession(gate.session);
      if (!isExt) return;
      const toolName = gate.call.name;
      const allowed = detail?.transient.allowedTools ?? boardRoomUtils.EXTERNAL_SAFE_TOOLS;
      if (!allowed.has(toolName) || (detail === undefined && toolName === SUBMIT_REPLY_TOOL_NAME)) {
        gate.deny = `权限拒绝：外部客户沙箱会话禁止调用内部工具 ${toolName}`;
        return;
      }
      if (detail === undefined) return;
      const tr = detail.transient;
      if (tr.finalized) { gate.deny = '本轮已完成交卷，跳过同批次后续工具调用'; return; }
      if (tr.submitting) { gate.deny = '已有 submit_reply 正在质检中，跳过同批次并发调用'; return; }
      if (tr.turnSteps >= tr.maxTurnSteps && toolName !== SUBMIT_REPLY_TOOL_NAME) {
        gate.deny = '已达末步收敛阶段，仅允许调用 submit_reply 提交定稿或转人工';
      }
    },
  });


  // 3. 监听关口二（after-model）：未调 submit_reply 就想停跑时打回提醒续跑
  const offAfterModel = bus.On({
    module: 'ch_web_api', event: 'session/after-model', handlerName: '检查客户答复是否提交',
    reason: '拦截外部会话未调用 submit_reply 的普通文本停跑并强制提醒补交定稿',
    handler: (answeredReq: AnsweredRequest) => {
      const detail = activeExternalDetails.get(answeredReq.session.row.id);
      if (detail === undefined || detail.transient.finalized || answeredReq.answer.toolCalls.length > 0) return;
      const reachedCap = detail.remindCount >= MAX_SUBMIT_REMIND_COUNT
        || detail.transient.turnSteps >= detail.transient.maxTurnSteps;
      if (reachedCap) return;
      detail.remindCount += 1;
      answeredReq.retry = `${GATE_REMINDER_PREFIX}你直接输出了文本但尚未调用 ${SUBMIT_REPLY_TOOL_NAME} 工具交卷。`
        + '请立即调用 submit_reply({ reply: "..." }) 提交与客户语种一致且不含思考过程的纯净答复（或传 needHuman: true 转人工）。';
    },
  });

  return () => { offBeforeTool(); offAfterModel(); };
}

//==========================================================
//  4. 工作区持久化客户会话解析与同步对外回复总入口
//==========================================================

/** 在执行任何写操作前只读校验显式 sessionId 的工作区、会话类型、外部受众与客户归属。 */
async function verifyExplicitSessionOwnership(input: {
  readonly bus: Bus;                 /** 总线门面 */
  readonly sessionId: string;        /** 显式传入的 20 位会话 ID */
  readonly workspaceId: string;      /** 目标固定工作区 ID */
  readonly customerKey: string;      /** 本次请求的客户唯一键（可为空） */
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly statusCode: number; readonly error: string }> {
  const { bus, sessionId, workspaceId, customerKey } = input;
  const mem = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '只读核验显式会话归属',
  });
  let actualWs: string;
  let kind: string;
  let archived: boolean;
  let audience: string;
  let channel: string;
  let existingCustomerKey: string;
  if (mem !== undefined) {
    actualWs = mem.getWorkspaceId();
    kind = mem.row.kind;
    archived = mem.row.state === 'archived' || mem.row.archived === true || mem.读取扩展数据('archived') === true;
    audience = recordUtils.readNonEmptyText({ value: mem.读取扩展数据('sessionAudience') });
    channel = recordUtils.readNonEmptyText({ value: mem.读取扩展数据('channel') });
    existingCustomerKey = recordUtils.readNonEmptyText({ value: mem.读取扩展数据('customerKey') });
  } else {
    const detail = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
      reason: '只读核验磁盘中显式会话的工作区与客户归属',
    });
    if (detail === undefined) return { ok: false, statusCode: 404, error: 'session_not_found' };
    actualWs = detail.workspaceId || detail.workspace;
    kind = detail.kind;
    archived = detail.state === 'archived' || detail.archived === true;
    audience = recordUtils.readStringField({ record: detail.meta, keys: ['sessionAudience'] });
    channel = detail.channel || recordUtils.readStringField({ record: detail.meta, keys: ['channel'] });
    existingCustomerKey = recordUtils.readStringField({ record: detail.meta, keys: ['customerKey'] });
  }
  if (archived) return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
  if (actualWs !== workspaceId) {
    return { ok: false, statusCode: 409, error: `会话 ${sessionId} 不属于工作区 ${workspaceId}` };
  }
  if (kind !== 'front' || (audience !== 'external' && channel !== 'workspace-api')) {
    return { ok: false, statusCode: 409, error: `会话 ${sessionId} 不是外部客户前台会话，禁止复用` };
  }
  if (customerKey.length > 0 && existingCustomerKey.length > 0 && existingCustomerKey !== customerKey) {
    return { ok: false, statusCode: 409, error: '显式 sessionId 与当前客户标识不匹配，已拦截跨客户串号' };
  }
  return { ok: true };
}

/** 解析外部请求所需的持久化会话：先只读鉴权显式 sessionId > 索引找回客户会话 > 新建隔离沙箱会话。 */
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
  readonly resolveAppend: ResolveAppendSessionFn;     /** 冷恢复会话解析器 */
}): Promise<
  | { readonly ok: true; readonly session: SessionInstance; readonly reusedSession: boolean }
  | { readonly ok: false; readonly statusCode: number; readonly error: string }
> {
  // 1. 优先复用显式传入的 sessionId（先只读校验全部归属，零前置篡改）
  const { bus, target, body, scope, requestedBotId, requestedModel, requestedEffort, resolveAppend } = input;
  const workspaceId = target.workspace.id;
  const resetSession = body.resetSession === true;
  const rawSid = recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }) ?? '';
  const effortArg = Object.hasOwn(body, 'thinkingEffort') ? requestedEffort : undefined;
  if (!resetSession && rawSid.length > 0) {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(rawSid)) return { ok: false, statusCode: 400, error: '无效的 sessionId' };
    const owned = await verifyExplicitSessionOwnership({
      bus, sessionId: rawSid, workspaceId, customerKey: scope.customerKey,
    });
    if (!owned.ok) return owned;
    const found = await resolveAppend({
      bus, sessionId: rawSid, requestedModel, requestedBotId, requestedThinkingEffort: effortArg,
    });
    if (!found.ok) return found;
    found.session.写入扩展数据({ key: 'sessionAudience', value: 'external' });
    found.session.写入扩展数据({ key: 'isOwner', value: false });
    found.session.写入扩展数据({ key: 'executionMode', value: 'approve' });
    return { ok: true, session: found.session, reusedSession: true };
  }


  // 2. 按 SQL 复合索引找回同客户未归档会话；若 resetSession=true 则先归档旧会话防列表杂乱
  if (scope.customerKey.length > 0) {
    const existingSid = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'findActiveCustomerSession',
      args: [{ workspaceId, customerKey: scope.customerKey }], reason: '按工作区与客户唯一键走索引找回最近未归档会话',
    });
    if (existingSid !== undefined && resetSession && body.archivePrevious !== false) {
      await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessions', fn: 'setArchived',
        args: [{ sessionId: existingSid, archived: true }], reason: '重置客户会话时自动归档旧会话',
      }).catch(() => undefined);
    } else if (existingSid !== undefined && !resetSession) {
      const restored = await resolveAppend({
        bus, sessionId: existingSid, requestedModel, requestedBotId, requestedThinkingEffort: effortArg,
      });
      if (restored.ok) {
        restored.session.写入扩展数据({ key: 'sessionAudience', value: 'external' });
        restored.session.写入扩展数据({ key: 'isOwner', value: false });
        restored.session.写入扩展数据({ key: 'executionMode', value: 'approve' });
        return { ok: true, session: restored.session, reusedSession: true };
      }
      console.warn(`[ch_web_api] 冷恢复客户会话 ${existingSid} 失败（${restored.error}），将新建会话`);
    }
  }


  // 3. 新建完全隔离的外部客户沙箱会话（工作区直连模型，零 Bot 耦合，固定 approve 权限）
  let effectiveEffort = requestedEffort;
  if (effectiveEffort === 'default') {
    const config = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '解析默认思考档位' });
    const resolvedDefault = httpCore.resolveCachedDefaultThinkingLevel({ config, fullModel: target.model });
    if (resolvedDefault !== '') effectiveEffort = resolvedDefault;
  }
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

/** 构造本轮发送给调用方的最终确定性响应（严守：未批准外发或转人工时 reply/text 恒为空串）。 */
function buildFinalTurnResponse(input: {
  readonly session: SessionInstance;        /** 当前会话 */
  readonly workspaceId: string;             /** 所属工作区 */
  readonly scope: ExternalCustomerScope;    /** 客户标识 */
  readonly effectiveTitle: string;          /** 生效标题 */
  readonly reusedSession: boolean;          /** 是否复用老会话 */
  readonly detail: ExternalTurnDetail;      /** 本轮交卷与质检结果 */
  readonly timedOut: boolean;               /** 是否触发总超时 */
}): { readonly statusCode: number; readonly payload: Record<string, unknown> } {
  const { session, workspaceId, scope, effectiveTitle, reusedSession, detail, timedOut } = input;
  const tr = detail.transient;
  const botNameVal = session.读取扩展数据('botName');
  let botName = session.row.currentBotId;
  if (typeof botNameVal === 'string' && botNameVal.length > 0) botName = botNameVal;
  const basePayload = {
    workspaceId, sessionId: session.row.id, customerKey: scope.customerKey, title: effectiveTitle,
    reusedSession, botId: session.row.currentBotId, botName, model: session.row.model,
    state: session.row.state, steps: tr.turnSteps, qaReviewed: detail.qaReviewed,
    qaRejectCount: detail.qaRejectCount, customerLanguage: detail.customerLanguage,
    replyLanguage: detail.replyLanguage, salvaged: detail.salvaged,
  };
  if (timedOut) {
    return {
      statusCode: 504,
      payload: {
        ok: false, status: 'timeout', delivered: false, needHuman: true,
        reply: '', text: '', error: '外部客户会话推理超时，已安全拦截', ...basePayload,
      },
    };
  }
  if (detail.qaInfraError) {
    return {
      statusCode: 503,
      payload: {
        ok: false, status: 'review_unavailable', delivered: false, needHuman: true,
        reply: '', text: '', note: detail.note,
        error: recordUtils.scrubSecretText({ text: detail.qaReason || '质检决策模型暂不可用' }), ...basePayload,
      },
    };
  }
  if (tr.needHuman) {
    return {
      statusCode: 200,
      payload: {
        ok: true, status: 'needs_human', delivered: false, needHuman: true,
        reply: '', text: '', suggestedDraft: detail.suggestedDraft, note: detail.note,
        qaReason: detail.qaReason, ...basePayload,
      },
    };
  }
  if (tr.delivered) {
    return {
      statusCode: 200,
      payload: {
        ok: true, status: 'approved', delivered: true, needHuman: false,
        reply: tr.deliveredReply, text: tr.deliveredReply,
        ...(detail.note.length > 0 ? { note: detail.note } : {}), ...basePayload,
      },
    };
  }
  let undeliveredMsg = '模型未通过 submit_reply 交卷，已安全拦截且未向客户发送草稿';
  if (detail.qaReason.length > 0) undeliveredMsg = `模型未通过质检交卷，已安全拦截（${detail.qaReason}）`;
  return {
    statusCode: 422,
    payload: {
      ok: false, status: 'undelivered', delivered: false, needHuman: true,
      reply: '', text: '', qaReason: detail.qaReason,
      error: recordUtils.scrubSecretText({ text: undeliveredMsg }),
      ...basePayload,
    },
  };
}

/** 在已获取双层锁的会话内执行单轮推理、纯内存交卷、兜底质检抢救与落盘屏障确认。 */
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

/** 统一处理工作区级与全局同步外部 Agent 会话请求（强身份、沙箱隔离、强制交卷与决策质检）。 */
export async function handleWorkspaceAgentReply(input: {
  readonly bus: Bus;                                  /** 强类型总线门面 */
  readonly req: FastifyRequest;                       /** Fastify 请求对象 */
  readonly reply: FastifyReply;                       /** Fastify 响应对象 */
  readonly explicitWorkspaceId?: string;              /** 路径参数固化的工作区 ID */
  readonly resolveAppend: ResolveAppendSessionFn;     /** 会话冷恢复解析器 */
}): Promise<void> {
  // 1. 鉴权（含 fail-closed userId 白名单）、解析工作区直连模型与体积边界，并优先响应 ping
  const { bus, req, reply, resolveAppend } = input;
  httpCore.assertSessionRequestAuthorized({ bus, req });
  if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
    await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
  }
  const body = recordUtils.toPlainObject(req.body);
  const callerAuth = assertAuthorizedCallerUser(bus, req, body);
  if (!callerAuth.ok) { await reply.code(403).send({ ok: false, error: callerAuth.error }); return; }

  let workspaceId = '';
  if (typeof input.explicitWorkspaceId === 'string') workspaceId = input.explicitWorkspaceId.trim();
  if (workspaceId.length === 0) {
    workspaceId = recordUtils.readOptionalText({ record: body, key: 'workspaceId', trim: true }) ?? 'default';
  }
  const requestedBotId = recordUtils.readOptionalText({ record: body, key: 'botId', trim: true })
    ?? recordUtils.readOptionalText({ record: body, key: 'bot', trim: true });
  const requestedModel = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
  if (await replyPingIfRequested({ bus, body, workspaceId, requestedBotId, requestedModel, reply })) return;

  const targetRes = resolveWorkspaceDirectTarget({ bus, workspaceId, requestedBotId, requestedModel });
  if (!targetRes.ok) { await reply.code(targetRes.statusCode).send({ ok: false, error: targetRes.error }); return; }
  const { target } = targetRes;

  const rawPrompt = recordUtils.readStringField({ record: body, keys: ['text', 'prompt', 'message'] });
  if (rawPrompt.length === 0) { await reply.code(400).send({ ok: false, error: 'text 不能为空' }); return; }
  if (rawPrompt.length > MAX_PROMPT_CHARS) {
    await reply.code(400).send({ ok: false, error: `text 长度超出 ${String(MAX_PROMPT_CHARS)} 字符上限` }); return;
  }
  if (body.context !== undefined && JSON.stringify(body.context).length > MAX_CONTEXT_JSON_BYTES) {
    await reply.code(400).send({ ok: false, error: 'context 体积超出 64KB 安全上限' }); return;
  }
  const stripGatePrefix = (s: string): string => s.replace(/^【系统强制关口】\s*/gu, '').trim();
  const rawQuestion = stripGatePrefix(recordUtils.readStringField({ record: body, keys: ['message'] }) || rawPrompt);
  let transientContext = '';
  if (rawPrompt !== rawQuestion) transientContext = stripGatePrefix(rawPrompt);


  // 2. 强校验客户唯一标识（缺失直接 400 拒绝）、核验幂等键并挂载前置断连监听
  const scope = extractExternalCallScope(body);
  const rawSid = recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }) ?? '';
  if (rawSid.length === 0 && scope.customerKey.length === 0) {
    await reply.code(400).send({
      ok: false,
      error: '缺少客户唯一标识：请传入 customerId、threadId 或 context.customer.id / handle（禁止无客户 ID 混用会话）',
    });
    return;
  }
  const headerIdem = req.headers['idempotency-key'];
  let rawMsgId = readIdScalar(body, ['messageId']);
  if (rawMsgId.length === 0 && typeof headerIdem === 'string') rawMsgId = headerIdem.trim();
  let idemKey = '';
  if (rawMsgId.length > 0) idemKey = `${workspaceId}::${scope.customerKey || rawSid}::${rawMsgId}`;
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


  // 3. 在客户锁与会话锁双层保护下执行单轮推理、纯内存瞬态交卷、兜底质检抢救与落盘屏障确认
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
        requestedBotId, requestedModel, requestedEffort, maxTurnSteps, resolveAppend,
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
