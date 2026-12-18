/**
 * 玄圭 AI 工作区级外部客户持久会话 API、`submit_reply` 强制交卷与决策质检守卫（归属 `ch_web_api`）：
 * 1. 零 Bot 耦合直连解析：直接读取工作区 `apiConfig` 或全局 `default_model`，拒绝 `external-relay` 与无工具能力模型；
 * 2. 强客户身份与双层锁：必须提供稳定客户 ID/handle/threadId，无碰撞 `customerKey` 与双层排队；
 * 3. 纯内存瞬态沙箱与双关口质检：外部回合状态仅存内存，配合关口三白名单与 `submit_reply` 单飞质检。
 */
import * as crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type {
  AnsweredRequest, OutboundReplyReviewResult, OutboundReplyReviewTurn, SessionInstance, ToolGate, WorkspaceRecord,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 常量、平台简称映射与单轮外部交卷状态契约 =======================================

/** 外部客户单轮对话步数、打回上限、超时与报文体积硬约束常量。 */
const DEFAULT_EXTERNAL_MAX_STEPS = 8;
export const MAX_EXTERNAL_STEPS_CAP = 16;
const MAX_SUBMIT_REMIND_COUNT = 2;
const MAX_QA_REJECT_COUNT = 2;
const MAX_TITLE_CODEPOINTS = 48;
const MAX_PROMPT_CHARS = 32_768;
const MAX_CONTEXT_JSON_BYTES = 65_536;
const MAX_LOCK_QUEUE_DEPTH = 4;
export const DEFAULT_EXTERNAL_TURN_TIMEOUT_MS = 90_000;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1_000;
const MAX_IDEMPOTENCY_ENTRIES = 500;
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
export interface WorkspaceDirectTarget {
  readonly workspace: WorkspaceRecord;    /** 目标工作区记录 */
  readonly botId: string;                 /** 隔离虚拟标识 ws_<id> 或显式直连 Bot ID */
  readonly botName: string;               /** 展示名称 */
  readonly model: string;                 /** 生效直连 HTTP 模型标识 */
  readonly decisionModel?: string;        /** 工作区级可选质检模型标识 */
  readonly systemPrompt: string;          /** 工作区级可选专属提示词 */
  readonly maxSteps: number;              /** 生效单轮步数上限 */
}

/** 单个外部会话单轮推理期间的完整内存态控制对象。 */
export interface ExternalTurnDetail {
  readonly transient: boardRoomUtils.ExternalTurnTransient;    /** 共享纯内存瞬态句柄 */
  readonly decisionModel?: string;                             /** 服务端允许的质检决策模型 */
  readonly rawCustomerQuestion: string;                        /** 本轮客户原始纯净提问 */
  readonly startMessageCount: number;                          /** 本轮开始前的历史消息数 */
  remindCount: number;                                         /** 未调 submit_reply 被关口二打回提醒次数 */
  qaRejectCount: number;                                       /** 被决策模型质检内容驳回次数 */
  qaInfraError: boolean;                                       /** 质检决策模型是否发生基础设施故障 */
  salvaged: boolean;                                           /** 是否经兜底路径通过质检抢救 */
  suggestedDraft: string;                                      /** 转人工时供内部运营参考的草稿 */
  note: string;                                                /** 转人工原因或内部运营备注 */
  qaReviewed: boolean;                                         /** 本次定稿是否经过了决策质检 */
  qaReason: string;                                            /** 最近一次质检结论或驳回原因 */
  customerLanguage: string;                                    /** 质检识别出的客户语种 */
  replyLanguage: string;                                       /** 质检识别出的回复语种 */
}

/** 幂等响应缓存条目结构。 */
interface IdempotencyEntry {
  readonly fingerprint: string;                 /** 请求载荷指纹 */
  readonly statusCode: number;                  /** 缓存的 HTTP 状态码 */
  readonly payload: Record<string, unknown>;    /** 缓存的 JSON 响应体 */
  readonly expiresAt: number;                   /** 过期毫秒时间戳 */
}

/** 活跃外部回合详情表、双层互斥锁尾链、排队计数器与幂等结果缓存。 */
export const activeExternalDetails = new Map<string, ExternalTurnDetail>();
const lockTailMap = new Map<string, Promise<void>>();
const lockPendingCount = new Map<string, number>();
const idempotencyByBus = new WeakMap<Bus, Map<string, IdempotencyEntry>>();


// ======================================= 2. 客户唯一标识清洗、有界双层锁、幂等与模型解析 =======================================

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

/** 从外部请求体提取强隔离、无碰撞客户键与可读展示标题。 */
export function extractExternalCallScope(body: Record<string, unknown>): ExternalCustomerScope {
  const ctx = recordUtils.isPlainObject(body.context) ? body.context : undefined;
  let customer: Record<string, unknown> | undefined;
  let account: Record<string, unknown> | undefined;
  if (ctx !== undefined) {
    if (recordUtils.isPlainObject(ctx.customer)) customer = ctx.customer;
    if (recordUtils.isPlainObject(ctx.account)) account = ctx.account;
  }
  const rawPlat = readIdScalar(ctx, ['platform']);
  const plat = rawPlat.length > 0 ? normalizePlatformPrefix(rawPlat) : '';
  const acctId = readIdScalar(account, ['id', 'handle']);
  const custId = readIdScalar(customer, ['id', 'userId']);
  const custHandle = readIdScalar(customer, ['handle']);
  const custName = readIdScalar(customer, ['name']);
  const threadId = readIdScalar(body, ['threadId']) || readIdScalar(ctx, ['threadId']);
  const explicitCust = readIdScalar(body, ['customerId', 'scopeKey']);
  const sender = readIdScalar(body, ['sender']) || custHandle || custName || custId || undefined;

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
    const needsHash = primarySeg !== rawPrimary.replace(/^@+/u, '') || keyParts.join('_').length > 56;
    let joined = keyParts.join('_') || `${effectivePlat}_u`;
    if (needsHash) joined = `${sliceByCodePoints(joined, 52)}_h${shortStableHash(rawCanonical)}`;
    customerKey = sliceByCodePoints(joined, 64);
    displayId = primarySeg || shortStableHash(rawCanonical);
  }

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
    compactContext = {};
    const fields: readonly (readonly [string, string, number])[] = [
      ['platform', rawPlat, 32], ['accountId', acctId, 64], ['customerId', rawPrimary, 64],
      ['customerHandle', custHandle, 64], ['customerName', custName, 64],
    ];
    for (const [k, v, lim] of fields) { if (v.length > 0) compactContext[k] = v.slice(0, lim); }
  }
  return {
    sender, customerKey, scopeKey: customerKey || undefined,
    desiredTitle: explicitTitle ? cleanTitle : defaultTitle,
    explicitTitle, hasExternalContext: ctx !== undefined, compactContext,
  };
}

/** 获取有界互斥锁（支持队列深度上限与排队中断连即时取消）。 */
export async function withBoundedLock<T>(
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
function assertAuthorizedCallerUser(bus: Bus, req: FastifyRequest, body: Record<string, unknown>) {
  const { subjectId: userId } = httpCore.requestAuth(bus, req);
  const claimed = [req.headers['x-jimu-user-id'], body.userId];
  if (claimed.some((v) => v !== undefined && (typeof v !== 'string' || v.trim() !== userId))) {
    return { ok: false, userId, error: '请求用户与认证主体不匹配' };
  }
  const config = httpCore.readConfig(bus, '核验外部会话 API 是否配置授权 userId 白名单');
  const rawList = recordUtils.toPlainObject(config.raw.server).authorized_user_ids;
  if (!Array.isArray(rawList) || rawList.length === 0) return { ok: true, userId };
  const allowSet = new Set(recordUtils.readStringList(rawList));
  if (allowSet.size === 0) return { ok: false, userId, error: '服务端 authorized_user_ids 白名单配置无效，已拒绝访问' };
  return allowSet.has(userId) ? { ok: true, userId } : { ok: false, userId, error: '未授权的外部调用方 userId' };
}

/** 按工作区 API 配置与全局 default_model 解析直连工具模型（彻底解耦 Bot，绝不借壳 bots[0]）。 */
function resolveWorkspaceDirectTarget(
  bus: Bus, workspaceId: string, requestedBotId?: string, requestedModel?: string,
) {
  const err = (statusCode: number, error: string) => ({ ok: false as const, statusCode, error });
  if (!httpCore.isPluginOnline({ bus, pluginName: 'workspaces', reason: '校验目标工作区存在性' })) {
    return err(503, '工作区插件未就绪');
  }
  const ws = bus.CallFn({
    from: 'ch_web_api', plugin: 'workspaces', fn: 'getWorkspace', args: [workspaceId], reason: '点查工作区记录与 API 配置',
  });
  if (ws === undefined) return err(404, `工作区不存在，请先在玄圭 AI 中创建：${workspaceId}`);

  let botId = `ws_${ws.id}`;
  let botName = ws.name || ws.id;
  let explicitBotModel = '';
  const cleanBotId = requestedBotId?.trim() ?? '';
  if (cleanBotId.length > 0) {
    const picked = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [cleanBotId], reason: '核验指定直连机器人',
    });
    if (picked === undefined) return err(404, `指定的机器人不存在：${cleanBotId}`);
    if ((picked.relayWorker ?? '').trim().length > 0) {
      return err(409, '目标机器人绑定了外置异步中继，请使用工作区直连默认模型或异步接口');
    }
    botId = picked.id;
    botName = picked.name;
    explicitBotModel = picked.model.trim();
  }

  const config = httpCore.readConfig(bus, '读取全局 default_model 解析工作区外部直连模型');
  const cfgDefaultModel = recordUtils.readStringField({ record: config.raw, keys: ['default_model', 'defaultModel'] });
  const wsModel = ws.apiConfig?.model?.trim() ?? '';
  let chosenModel = (requestedModel?.trim() ?? '') || explicitBotModel || wsModel || cfgDefaultModel;
  if (chosenModel.length === 0) {
    for (const p of Object.values(config.providers)) {
      if (p.api === 'external-relay' || p.api === 'agy-cli' || p.api === 'agy-acp' || p.models.length === 0) continue;
      if (p.baseUrl.trim().length > 0) { chosenModel = `${p.id}/${p.models[0] ?? ''}`; break; }
    }
  }
  if (chosenModel.length === 0) return err(400, '未配置可用的全局直连 default_model，请在设置中配置直连模型');
  const resolvedModel = bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'resolveModel', args: [chosenModel],
    reason: '校验工作区外部会话模型协议是否支持工具直连调用',
  });
  if (resolvedModel === undefined) return err(400, `模型未在 providers 中配置：${chosenModel}`);
  if (resolvedModel.provider.api === 'external-relay') {
    return err(409, '目标模型属于外置异步中继，工作区同步接口请使用直连 default_model');
  }
  if (resolvedModel.provider.api === 'agy-cli' || resolvedModel.provider.api === 'agy-acp') {
    return err(400, `${resolvedModel.provider.api} 不支持工具调用交卷，工作区外部接口请配置直连 HTTP 模型`);
  }
  const target: WorkspaceDirectTarget = {
    workspace: ws, botId, botName, model: chosenModel, decisionModel: ws.apiConfig?.decisionModel,
    systemPrompt: ws.apiConfig?.systemPrompt ?? '', maxSteps: ws.apiConfig?.maxSteps ?? DEFAULT_EXTERNAL_MAX_STEPS,
  };
  return { ok: true as const, target };
}

/** 读取并清理过期幂等缓存条目。 */
export function readIdempotencyHit(bus: Bus, key: string): IdempotencyEntry | undefined {
  if (key.length === 0) return undefined;
  const idempotencyCache = idempotencyByBus.get(bus);
  if (!idempotencyCache) return undefined;
  const hit = idempotencyCache.get(key);
  if (hit === undefined) return undefined;
  if (hit.expiresAt < Date.now()) { idempotencyCache.delete(key); return undefined; }
  return hit;
}

/** 写入有界幂等缓存（超限时淘汰最老条目）。 */
export function writeIdempotencyHit(
  bus: Bus, key: string, fingerprint: string, statusCode: number, payload: Record<string, unknown>,
): void {
  if (key.length === 0) return;
  const idempotencyCache = idempotencyByBus.get(bus) ?? new Map<string, IdempotencyEntry>();
  idempotencyByBus.set(bus, idempotencyCache);
  recordUtils.setBoundedMap(
    idempotencyCache, key, { statusCode, fingerprint, payload, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS },
    MAX_IDEMPOTENCY_ENTRIES,
  );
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
  const resolved = resolveWorkspaceDirectTarget(
    input.bus, input.workspaceId?.trim() || 'default', input.requestedBotId, input.requestedModel,
  );
  if (!resolved.ok) { await httpCore.fail(input.reply, resolved.statusCode, resolved.error); return true; }
  const { target } = resolved;
  await input.reply.code(200).send({
    ok: true, ping: true, workspaceId: target.workspace.id, workspaceName: target.workspace.name,
    botId: target.botId, botName: target.botName, model: target.model,
    reply: '玄圭 AI 工作区会话接口在线就绪', text: '玄圭 AI 工作区会话接口在线就绪',
  });
  return true;
}


// ======================================= 3. `submit_reply` 强制交卷工具与关口二/关口三守卫 =======================================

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
    if (msg.role === 'user' && !text.startsWith(GATE_REMINDER_PREFIX)) turns.push({ role: 'user', text });
    else if (msg.role === 'assistant' && i < startMessageCount && (msg.toolCalls?.length ?? 0) === 0) {
      turns.push({ role: 'assistant', text });
    }
  }
  if (rawLatestQuestion.trim().length > 0) {
    for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
      if (turns[idx]?.role === 'user') { turns[idx] = { role: 'user', text: rawLatestQuestion.trim() }; break; }
    }
  }
  return turns;
}

/** 统一调用服务端强制决策模型质检（缺插件时返回 infra_error，绝不静默跳过）。 */
export async function runServerEnforcedQa(input: {
  readonly bus: Bus;                      /** 总线门面 */
  readonly session: SessionInstance;      /** 当前会话 */
  readonly detail: ExternalTurnDetail;    /** 本轮追踪详情 */
  readonly candidateReply: string;        /** 候选回复正文 */
  readonly signal?: AbortSignal;          /** 中止信号 */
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

/** 标记本轮外部会话为转人工收口状态（绝不对外发正文）。 */
function finalizeNeedHuman(detail: ExternalTurnDetail, draft: string, note: string, infraError = false): void {
  const tr = detail.transient;
  if (infraError) detail.qaInfraError = true;
  tr.finalized = true;
  tr.delivered = false;
  tr.needHuman = true;
  tr.deliveredReply = '';
  detail.suggestedDraft = draft;
  detail.note = note;
}

/** 挂载外部会话 `submit_reply` 强制交卷工具、关口三沙箱门禁与关口二打回守卫，返回卸载函数。 */
export function mountExternalReplyGuard(bus: Bus): () => void {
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
            finalizeNeedHuman(detail, cleanReply, cleanNote || 'AI 判定需人工介入确认');
            return '已登记转人工处理，本轮外部会话安全收口';
          }
          if (cleanReply.length === 0) throw new Error('reply 不能为空；若无法回复客户，请设 needHuman=true 并填 note');
          const review = await runServerEnforcedQa({
            bus, session: input.session, detail, candidateReply: cleanReply, signal: input.signal,
          });
          detail.qaReviewed = true;
          detail.qaReason = review.reason;
          detail.customerLanguage = review.customerLanguage;
          detail.replyLanguage = review.replyLanguage;
          if (review.status === 'infra_error') {
            finalizeNeedHuman(detail, '', review.reason, true);
            return '质检模型暂不可用，本轮已停发并交由人工处理';
          }
          if (!review.pass) {
            detail.qaRejectCount += 1;
            if (detail.qaRejectCount > MAX_QA_REJECT_COUNT) {
              const note = `连续 ${String(detail.qaRejectCount)} 次质检未通过（${review.reason}），自动转交人工`;
              finalizeNeedHuman(detail, cleanReply, note);
              return '连续质检未通过，已自动转交人工处理';
            }
            throw new Error(`【决策模型质检驳回（第 ${String(detail.qaRejectCount)} 次）】${review.reason}。`
              + '请严格使用客户最新提问语种重写纯净回复（绝不含思考过程或工具痕迹），再重新调用 submit_reply！');
          }
          tr.finalized = true;
          tr.delivered = true;
          tr.needHuman = false;
          tr.deliveredReply = cleanReply;
          detail.note = cleanNote;
          return '决策模型质检通过，对客纯净定稿已锁定提交';
        } finally { tr.submitting = false; }
      },
    }],
    reason: '初始化：登记外部客户会话专用 submit_reply 强制交卷与决策质检工具',
  });

  const offBeforeTool = bus.On({
    module: 'ch_web_api', event: 'session/before-tool', handlerName: '检查客户工具权限',
    reason: '外部客户沙箱会话工具白名单与单次交卷幂等门禁',
    handler: (gate: ToolGate) => {
      const detail = activeExternalDetails.get(gate.session.row.id);
      if (detail === undefined && !boardRoomUtils.isExternalCustomerSession(gate.session)) return;
      const toolName = gate.call.name;
      const allowed = detail?.transient.allowedTools ?? boardRoomUtils.EXTERNAL_SAFE_TOOLS;
      if (!allowed.has(toolName) || (detail === undefined && toolName === SUBMIT_REPLY_TOOL_NAME)) {
        gate.deny = `权限拒绝：外部客户沙箱会话禁止调用内部工具 ${toolName}`;
        return;
      }
      if (detail === undefined) return;
      const tr = detail.transient;
      if (tr.finalized) gate.deny = '本轮已完成交卷，跳过同批次后续工具调用';
      else if (tr.submitting) gate.deny = '已有 submit_reply 正在质检中，跳过同批次并发调用';
      else if (tr.turnSteps >= tr.maxTurnSteps && toolName !== SUBMIT_REPLY_TOOL_NAME) {
        gate.deny = '已达末步收敛阶段，仅允许调用 submit_reply 提交定稿或转人工';
      }
    },
  });

  const offAfterModel = bus.On({
    module: 'ch_web_api', event: 'session/after-model', handlerName: '检查客户答复是否提交',
    reason: '拦截外部会话未调用 submit_reply 的普通文本停跑并强制提醒补交定稿',
    handler: (answeredReq: AnsweredRequest) => {
      const detail = activeExternalDetails.get(answeredReq.session.row.id);
      if (detail === undefined || detail.transient.finalized || answeredReq.answer.toolCalls.length > 0) return;
      const capHit = detail.remindCount >= MAX_SUBMIT_REMIND_COUNT
        || detail.transient.turnSteps >= detail.transient.maxTurnSteps;
      if (capHit) return;
      detail.remindCount += 1;
      answeredReq.retry = `${GATE_REMINDER_PREFIX}你直接输出了文本但尚未调用 ${SUBMIT_REPLY_TOOL_NAME} 工具交卷。`
        + '请立即调用 submit_reply({ reply: "..." }) 提交与客户语种一致且不含思考过程的纯净答复（或传 needHuman: true 转人工）。';
    },
  });
  return () => { offBeforeTool(); offAfterModel(); };
}


// ======================================= 4. 工作区持久化客户会话解析与同步对外回复总入口 =======================================

/** 在执行任何写操作前只读校验显式 sessionId 的工作区、会话类型、外部受众与客户归属。 */
export async function verifyExplicitSessionOwnership(input: {
  readonly bus: Bus;                 /** 总线门面 */
  readonly sessionId: string;        /** 显式传入的 20 位会话 ID */
  readonly workspaceId: string;      /** 目标固定工作区 ID */
  readonly subjectId: string;        /** 服务端确认的调用主体 */
  readonly allowedBots: string[];    /** 调用方可用机器人 */
  readonly customerKey: string;      /** 本次请求的客户唯一键（可为空） */
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly statusCode: number; readonly error: string }> {
  const { bus, sessionId, workspaceId, customerKey } = input;
  const mem = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '只读核验显式会话归属',
  });
  const check = (
    actualWs: string, kind: string, archived: boolean, audience: string, channel: string, existingKey: string,
    owner: string, botId: string,
  ): { readonly ok: true } | { readonly ok: false; readonly statusCode: number; readonly error: string } => {
    if (!httpCore.allows(input.allowedBots, botId)) return { ok: false, statusCode: 403, error: '机器人未授权' };
    if (archived) return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
    if (actualWs !== workspaceId) return { ok: false, statusCode: 409, error: `会话 ${sessionId} 不属于工作区 ${workspaceId}` };
    if (kind !== 'front' || (audience !== 'external' && channel !== 'workspace-api')) {
      return { ok: false, statusCode: 409, error: `会话 ${sessionId} 不是外部客户前台会话，禁止复用` };
    }
    if (owner !== input.subjectId || !existingKey || (customerKey && existingKey !== customerKey)) {
      return { ok: false, statusCode: 409, error: '显式 sessionId 与当前客户标识不匹配，已拦截跨客户串号' };
    }
    return { ok: true };
  };
  if (mem !== undefined) {
    const extStr = (k: string): string => recordUtils.readNonEmptyText({ value: mem.读取扩展数据(k) });
    const archived = mem.row.state === 'archived' || mem.row.archived === true || mem.读取扩展数据('archived') === true;
    return check(
      mem.getWorkspaceId(), mem.row.kind, archived,
      extStr('sessionAudience'), extStr('channel'), extStr('customerKey'), extStr('subjectId'), mem.row.currentBotId,
    );
  }
  const detail = await bus.CallFn({
    from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
    reason: '只读核验磁盘中显式会话的工作区与客户归属',
  });
  if (detail === undefined) return { ok: false, statusCode: 404, error: 'session_not_found' };
  const metaStr = (k: string): string => recordUtils.readStringField({ record: detail.meta, keys: [k] });
  const archived = detail.state === 'archived' || detail.archived === true;
  return check(
    detail.workspaceId || detail.workspace, detail.kind, archived,
    metaStr('sessionAudience'), detail.channel || metaStr('channel'), metaStr('customerKey'), metaStr('subjectId'),
    detail.currentBotId,
  );
}

/** 构造本轮发送给调用方的最终确定性响应（严守：未批准外发或转人工时 reply/text 恒为空串）。 */
export function buildFinalTurnResponse(input: {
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
  const botName = recordUtils.readNonEmptyText({
    value: session.读取扩展数据('botName'), fallback: session.row.currentBotId,
  });
  const base = {
    workspaceId, sessionId: session.row.id, customerKey: scope.customerKey, title: effectiveTitle,
    reusedSession, botId: session.row.currentBotId, botName, model: session.row.model,
    state: session.row.state, steps: tr.turnSteps, qaReviewed: detail.qaReviewed,
    qaRejectCount: detail.qaRejectCount, customerLanguage: detail.customerLanguage,
    replyLanguage: detail.replyLanguage, salvaged: detail.salvaged,
  };
  const blocked = (statusCode: number, status: string, extra: Record<string, unknown>) => ({
    statusCode,
    payload: { ok: false, status, delivered: false, needHuman: true, reply: '', text: '', ...extra, ...base },
  });
  if (timedOut) return blocked(504, 'timeout', { error: '外部客户会话推理超时，已安全拦截' });
  if (detail.qaInfraError) {
    return blocked(503, 'review_unavailable', {
      note: detail.note, error: recordUtils.scrubSecretText({ text: detail.qaReason || '质检决策模型暂不可用' }),
    });
  }
  if (tr.needHuman) {
    return {
      statusCode: 200,
      payload: {
        ok: true, status: 'needs_human', delivered: false, needHuman: true, reply: '', text: '',
        suggestedDraft: detail.suggestedDraft, note: detail.note, qaReason: detail.qaReason, ...base,
      },
    };
  }
  if (tr.delivered) {
    return {
      statusCode: 200,
      payload: {
        ok: true, status: 'approved', delivered: true, needHuman: false,
        reply: tr.deliveredReply, text: tr.deliveredReply,
        ...(detail.note.length > 0 ? { note: detail.note } : {}), ...base,
      },
    };
  }
  let undeliveredMsg = '模型未通过 submit_reply 交卷，已安全拦截且未向客户发送草稿';
  if (detail.qaReason.length > 0) undeliveredMsg = `模型未通过质检交卷，已安全拦截（${detail.qaReason}）`;
  return blocked(422, 'undelivered', {
    qaReason: detail.qaReason, error: recordUtils.scrubSecretText({ text: undeliveredMsg }),
  });
}

/** 统一校验与解析工作区级外部 Agent 会话请求。 */
export async function prepareAgentRequest(input: {
  readonly bus: Bus;                        /** 强类型总线门面 */
  readonly req: FastifyRequest;             /** Fastify 请求对象 */
  readonly reply: FastifyReply;             /** Fastify 响应对象 */
  readonly explicitWorkspaceId?: string;    /** 路径参数固化的工作区 ID */
}) {
  const { bus, req, reply } = input;
  httpCore.assertSessionRequestAuthorized({ bus, req });
  if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
    await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return;
  }
  const body = recordUtils.toPlainObject(req.body);
  const callerAuth = assertAuthorizedCallerUser(bus, req, body);
  if (!callerAuth.ok) { await httpCore.fail(reply, 403, callerAuth.error ?? '未授权的外部调用方 userId'); return; }
  let workspaceId = '';
  if (typeof input.explicitWorkspaceId === 'string') workspaceId = input.explicitWorkspaceId.trim();
  if (workspaceId.length === 0) {
    workspaceId = recordUtils.readOptionalText({ record: body, key: 'workspaceId', trim: true }) ?? 'default';
  }
  const requestedBotId = recordUtils.readOptionalText({ record: body, key: 'botId', trim: true })
    ?? recordUtils.readOptionalText({ record: body, key: 'bot', trim: true });
  const requestedModel = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
  const auth = httpCore.requestAuth(bus, req);
  const botId = requestedBotId || 'ws_' + workspaceId;
  if (!httpCore.allows(auth.allowedWorkspaces, workspaceId) || !httpCore.allows(auth.allowedBots, botId)) {
    await httpCore.fail(reply, 403, '工作区或机器人未授权'); return;
  }
  if (requestedBotId && auth.role !== 'boss_admin') httpCore.authorizedBotId(bus, auth, requestedBotId);
  if (await replyPingIfRequested({ bus, body, workspaceId, requestedBotId, requestedModel, reply })) return;
  const targetRes = resolveWorkspaceDirectTarget(bus, workspaceId, requestedBotId, requestedModel);
  if (!targetRes.ok) { await httpCore.fail(reply, targetRes.statusCode, targetRes.error); return; }

  const rawPrompt = recordUtils.readStringField({ record: body, keys: ['text', 'prompt', 'message'] });
  if (rawPrompt.length === 0) { await httpCore.fail(reply, 400, 'text 不能为空'); return; }
  if (rawPrompt.length > MAX_PROMPT_CHARS) {
    await httpCore.fail(reply, 400, `text 长度超出 ${String(MAX_PROMPT_CHARS)} 字符上限`); return;
  }
  if (body.context !== undefined && Buffer.byteLength(JSON.stringify(body.context), 'utf8') > MAX_CONTEXT_JSON_BYTES) {
    await httpCore.fail(reply, 400, 'context 体积超出 64KB 安全上限'); return;
  }
  const stripGate = (s: string): string => s.replace(/^【系统强制关口】\s*/gu, '').trim();
  const rawQuestion = stripGate(recordUtils.readStringField({ record: body, keys: ['message'] }) || rawPrompt);
  const transientContext = rawPrompt !== rawQuestion ? stripGate(rawPrompt) : '';
  let scope = extractExternalCallScope(body);
  if (auth.role === 'invited_user' && scope.customerKey) {
    const principalKey = JSON.stringify([auth.role, auth.subjectId, botId, scope.customerKey]);
    const customerKey = crypto.createHash('sha256').update(principalKey).digest('hex');
    scope = { ...scope, customerKey, scopeKey: customerKey };
  }
  const rawSid = recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }) ?? '';
  if (rawSid.length === 0 && scope.customerKey.length === 0) {
    await httpCore.fail(reply, 400, '缺少客户唯一标识：请传入 customerId、threadId 或 context.customer.id / handle（禁止无客户 ID 混用会话）');
    return;
  }
  const headerIdem = req.headers['idempotency-key'];
  let rawMsgId = readIdScalar(body, ['messageId']);
  if (rawMsgId.length === 0 && typeof headerIdem === 'string') rawMsgId = headerIdem.trim();
  let idemKey = '';
  if (rawMsgId.length > 0) {
    const owner = [auth.role, auth.subjectId, workspaceId, scope.customerKey || rawSid, rawMsgId];
    idemKey = crypto.createHash('sha256').update(JSON.stringify(owner)).digest('hex');
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return {
    body, target: targetRes.target, workspaceId, callerAuth, scope, requestedBotId, requestedModel,
    allowedBots: auth.allowedBots,
    rawQuestion, transientContext, idemKey, fingerprint,
  };
}
