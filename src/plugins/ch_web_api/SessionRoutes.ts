/**
 * 积木 AI HTTP 渠道会话、对话、地图快照与提示词产物路由（归属 `ch_web_api` 插件目录）：
 * 1. 提供机器人连续聊天流、会话列表/地图/详情/消息/切片日志/人类可读审计文档/产物预览与手动停止；
 * 2. 提供异步新对话提交（1 秒连发合帧）与已有会话冷恢复多轮续聊（动态切换模型、机器人与思考档位）；
 * 3. 核心导出：`registerSessionRoutes`（全部路由统一受 `HttpCore` 本机/Bearer 鉴权边界保护）。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`HttpCore.ts`、`trace/Tracer.ts`、`utils/PathGuard.ts`。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { StructuredTraceStep } from '../../types/BusTypes.ts';
import type {
  BotChatMessage,
  MapNodePosition,
  MergeOutcome,
  SessionInstance,
  SessionTitleSource,
  SetSessionArchivedResult,
  SetSessionTitleResult,
  StoredSessionDetail,
  StoredSessionSummary,
  ThinkingEffort,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import * as workspaceAgentReply from './WorkspaceAgentReply.ts';

//==========================================================
//  1. 常量与会话合并/冷恢复/日志读取辅助
//==========================================================

/** 单会话日志接口最大读取尾部字节数（512KB，防止超大日志导致 OOM）。 */
const MAX_SESSION_LOG_BYTES = 512 * 1024;
/** 单会话结构化调用树轨迹最多返回的尾部步骤条数上限。 */
const MAX_TRACE_TREE_STEPS = 400;
/** 机器人连续聊天流默认返回消息条数。 */
const DEFAULT_BOT_MESSAGES_LIMIT = 200;
/** 会话地图接口默认返回节点条数。 */
const DEFAULT_MAP_LIMIT = 120;
/** 会话地图接口允许的最大返回节点条数。 */
const MAX_MAP_LIMIT = 300;
/** 允许读取的提示词/工具快照文件名安全正则。 */
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]+\.(md|txt|json)$/u;
/** 按自然日划分的日志目录名格式正则（`YYYY-MM-DD`）。 */
const DAY_DIR_NAME_RE = /^\d{4}-\d{2}-\d{2}$/u;

/** 从路由路径参数读取并校验安全会话编号（不合法时直接回复 400 并返回空串）。 */
async function readValidSessionId(params: unknown, reply: FastifyReply): Promise<string> {
  const sessionId = recordUtils.readStringField({ record: recordUtils.toPlainObject(params), keys: ['id'] });
  if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) {
    await reply.code(400).send({ ok: false, error: '无效的 sessionId' });
    return '';
  }
  return sessionId;
}

/** 仅读取日志文件尾部指定字节窗口并按行切分，防止超大日志文件占满内存。 */
async function readLogFileTailLines(filePath: string, maxBytes: number): Promise<string[]> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size <= 0) return [];
    const readBytes = Math.min(stat.size, maxBytes);
    const offset = stat.size - readBytes;
    const buffer = Buffer.allocUnsafe(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes) {
      const chunk = await handle.read(buffer, totalRead, readBytes - totalRead, offset + totalRead);
      if (chunk.bytesRead <= 0) break;
      totalRead += chunk.bytesRead;
    }
    let rawText = buffer.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) rawText = rawText.slice(firstNewline + 1);
    }
    const splitLines = rawText.split(/\r?\n/u);
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === '') splitLines.pop();
    return splitLines;
  } finally {
    await handle.close();
  }
}

/** 从请求体兼容读取机器人标识（优先 botId，回落 bot 字段）。 */
function readOptionalBotId(body: Record<string, unknown>): string | undefined {
  return recordUtils.readOptionalText({ record: body, key: 'botId', trim: false })
    ?? recordUtils.readOptionalText({ record: body, key: 'bot', trim: false });
}

/** 解析查询串中的 includeArchived 布尔标志（仅 '1' 或 'true' 返回 true）。 */
function parseIncludeArchivedValue(rawValue: unknown): boolean {
  if (typeof rawValue !== 'string') return false;
  const normalized = rawValue.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/** 从内存会话实例读取当前缓存的标题、来源与归档状态扩展字段。 */
function readMemorySessionExtras(memSession: SessionInstance): {
  readonly title?: string;                                            /** 归一化非空标题 */
  readonly titleSource?: 'auto' | 'manual';                           /** 标题来源 */
  readonly hasTitleOverride: boolean;                                 /** 内存是否存在标题覆盖 */
  readonly archived: boolean;                                         /** 归档状态 */
  readonly archivedAt?: number;                                       /** 归档时间戳 */
  readonly hasArchivedOverride: boolean;                              /** 内存是否存在归档覆盖 */
} {
  const rawTitle = memSession.读取扩展数据('title');
  const rawSource = memSession.读取扩展数据('titleSource');
  let title: string | undefined;
  let titleSource: 'auto' | 'manual' | undefined;
  if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
    title = rawTitle.trim();
    if (rawSource === 'auto' || rawSource === 'manual') titleSource = rawSource;
  }
  const rawArchived = memSession.读取扩展数据('archived');
  const rawArchivedAt = memSession.读取扩展数据('archivedAt');
  const archived = memSession.row.archived === true || memSession.row.state === 'archived' || rawArchived === true;
  let archivedAt: number | undefined;
  if (archived && typeof rawArchivedAt === 'number' && Number.isFinite(rawArchivedAt) && rawArchivedAt > 0) {
    archivedAt = rawArchivedAt;
  }
  return {
    title, titleSource, hasTitleOverride: rawTitle !== undefined,
    archived, archivedAt,
    hasArchivedOverride: memSession.row.archived !== undefined || typeof rawArchived === 'boolean',
  };
}

/** 构建内存会话兜底快照响应对象（用于刚创建尚未完成首次落库时的瞬间读取）。 */
function buildMemorySessionSnapshot(memSession: SessionInstance): Record<string, unknown> {
  const rawBotId = memSession.读取扩展数据('botId');
  const rawBotName = memSession.读取扩展数据('botName');
  const rawChannel = memSession.读取扩展数据('channel');
  const workspace = memSession.getWorkspaceId() || 'default';
  const extras = readMemorySessionExtras(memSession);
  const nowMs = Date.now();
  return {
    id: memSession.row.id,
    botId: typeof rawBotId === 'string' && rawBotId.length > 0 ? rawBotId : 'default',
    botName: typeof rawBotName === 'string' && rawBotName.length > 0 ? rawBotName : '助手',
    originBotId: memSession.row.originBotId,
    currentBotId: memSession.row.currentBotId,
    handledBotIds: memSession.row.handledBotIds,
    workspace, workspaceId: workspace,
    kind: memSession.row.kind,
    channel: typeof rawChannel === 'string' && rawChannel.length > 0 ? rawChannel : 'http',
    model: memSession.row.model,
    state: memSession.row.state,
    steps: memSession.row.steps,
    reply: memSession.row.reply,
    title: extras.title, titleSource: extras.titleSource,
    archived: extras.archived, archivedAt: extras.archivedAt,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: memSession.读取扩展数据('thinkingEffort') }),
    transcript: memSession.messages,
    meta: memSession.row.meta,
    createdAt: nowMs, updatedAt: nowMs,
  };
}

/** 合并数据库持久化会话详情与内存中活跃会话的最新状态、标题、归档与思考强度字段。 */
function buildMergedSessionDetail(detail: StoredSessionDetail, memSession?: SessionInstance): StoredSessionDetail {
  let { state, steps, reply, model, currentBotId, handledBotIds, title, titleSource, archived, archivedAt } = detail;
  let thinkingEffort = recordUtils.normalizeThinkingEffort({
    value: detail.thinkingEffort ?? detail.meta.thinkingEffort,
  });
  if (memSession === undefined) return { ...detail, thinkingEffort };

  if (memSession.row.state === 'running') {
    state = memSession.row.state;
    steps = memSession.row.steps;
    reply = memSession.row.reply;
    model = memSession.row.model;
    currentBotId = memSession.row.currentBotId;
    handledBotIds = [...memSession.row.handledBotIds];
  }
  const extras = readMemorySessionExtras(memSession);
  if (extras.hasTitleOverride) { title = extras.title; titleSource = extras.titleSource; }
  if (extras.hasArchivedOverride) { archived = extras.archived; archivedAt = extras.archivedAt; }
  const liveEffort = memSession.读取扩展数据('thinkingEffort');
  if (typeof liveEffort === 'string' && liveEffort.trim().length > 0) {
    thinkingEffort = recordUtils.normalizeThinkingEffort({ value: liveEffort });
  }
  return {
    ...detail, state, steps, reply, model, currentBotId, handledBotIds,
    title, titleSource, archived, archivedAt, thinkingEffort,
  };
}

/** 为持久化会话列表项叠加内存中仍在更新的思考强度。 */
function mergeLiveEffortIntoSessionSummaries(
  bus: Bus, summaries: readonly StoredSessionSummary[],
): StoredSessionSummary[] {
  return summaries.map((item) => {
    let thinkingEffort = recordUtils.normalizeThinkingEffort({
      value: item.thinkingEffort ?? item.meta.thinkingEffort,
    });
    const mem = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [item.id], reason: '只读合并内存中活跃会话思考强度至会话列表',
    });
    const liveEffort = mem?.读取扩展数据('thinkingEffort');
    if (typeof liveEffort === 'string' && liveEffort.trim().length > 0) {
      thinkingEffort = recordUtils.normalizeThinkingEffort({ value: liveEffort });
    }
    return { ...item, thinkingEffort };
  });
}

/** 把内存中活跃 `running` 会话的最新 `state/steps/model` 合并进机器人连续聊天流。 */
function mergeLiveSessionStateIntoBotMessages(bus: Bus, messages: readonly BotChatMessage[]): BotChatMessage[] {
  const memById = new Map<string, SessionInstance | undefined>();
  return messages.map((msg) => {
    let { sessionState, sessionSteps, sessionModel } = msg;
    let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: msg.thinkingEffort });
    if (msg.sessionId.length === 0) return { ...msg, thinkingEffort };
    if (!memById.has(msg.sessionId)) {
      memById.set(msg.sessionId, bus.CallFn({
        from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [msg.sessionId],
        reason: '只读合并内存中活跃并发会话状态至机器人连续聊天流',
      }));
    }
    const liveMem = memById.get(msg.sessionId);
    if (liveMem === undefined) return { ...msg, thinkingEffort };
    if (liveMem.row.state === 'running' || sessionState === undefined) {
      sessionState = liveMem.row.state;
      sessionSteps = liveMem.row.steps;
      sessionModel = liveMem.row.model;
    }
    const liveEffort = liveMem.读取扩展数据('thinkingEffort');
    if (typeof liveEffort === 'string' && liveEffort.trim().length > 0) {
      thinkingEffort = recordUtils.normalizeThinkingEffort({ value: liveEffort });
    }
    return { ...msg, sessionState, sessionSteps, sessionModel, thinkingEffort };
  });
}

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
    delete restoredMeta.externalTurnActive;
    delete restoredMeta.externalDelivered;
    delete restoredMeta.externalDeliveredText;
    delete restoredMeta.externalTurnSteps;
    delete restoredMeta.externalMaxTurnSteps;
    if (detail.botId.length > 0) restoredMeta.botId = detail.botId;
    if (detail.botName.length > 0) restoredMeta.botName = detail.botName;
    let effectiveWs = detail.workspace;
    if (typeof detail.workspaceId === 'string' && detail.workspaceId.trim().length > 0) {
      effectiveWs = detail.workspaceId.trim();
    }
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
    const config = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照解析续聊目标模型次高思考强度档位',
    });
    const resolvedDefault = httpCore.resolveCachedDefaultThinkingLevel({ config, fullModel: session.row.model });
    nextEffort = resolvedDefault !== '' ? resolvedDefault : 'default';
  }
  if (nextEffort !== undefined) session.写入扩展数据({ key: 'thinkingEffort', value: nextEffort });
  return { ok: true, session };
}

/** 规范化并校验客户端传入的 file 查询参数（剥离 prompts/ 前缀并核验会话前缀）。 */
function normalizeArtifactFileName(rawFile: string, sessionId: string): string | undefined {
  let clean = rawFile.trim();
  if (clean.length === 0 || clean.includes('\0') || clean.includes('..')) return undefined;
  if (clean.startsWith('./prompts/')) clean = clean.slice('./prompts/'.length);
  if (clean.startsWith('prompts/')) clean = clean.slice('prompts/'.length);
  if (clean.includes('/') || clean.includes('\\')) return undefined;
  if (!SAFE_ARTIFACT_NAME_RE.test(clean) || !clean.startsWith(`${sessionId}_`)) return undefined;
  return clean;
}

/** 在受路径边界保护的按天日志目录查找并读取单个提示词/工具产物文件。 */
async function readSessionPromptArtifact(bus: Bus, sessionId: string, basename: string): Promise<{
  readonly relPath: string;                                           /** 脱敏相对路径 */
  readonly content: string;                                           /** 产物正文 */
  readonly kind: 'system_prompt' | 'tool_output';                     /** 产物类别 */
} | undefined> {
  const logsDir = bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['logs'], reason: '定位会话提示词快照与工具输出产物根目录',
  });
  const sessionsRoot = path.resolve(logsDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return undefined;
  const allDays = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && DAY_DIR_NAME_RE.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
  if (/^\d{8}/u.test(sessionId)) {
    const inferredDay = `${sessionId.slice(0, 4)}-${sessionId.slice(4, 6)}-${sessionId.slice(6, 8)}`;
    const idx = allDays.indexOf(inferredDay);
    if (idx > 0) { allDays.splice(idx, 1); allDays.unshift(inferredDay); }
  }
  for (const dayName of allDays) {
    const promptsDir = path.resolve(sessionsRoot, dayName, 'prompts');
    if (!pathGuard.严格位于目录内({ rootPath: sessionsRoot, targetPath: promptsDir, allowRoot: false })) continue;
    const targetFile = path.resolve(promptsDir, basename);
    if (!pathGuard.严格位于目录内({ rootPath: promptsDir, targetPath: targetFile, allowRoot: false })) continue;
    const stat = pathGuard.安全读取链接状态({ targetPath: targetFile });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
    const content = await fsp.readFile(targetFile, 'utf8');
    const kind = basename.endsWith('.system.md') ? 'system_prompt' : 'tool_output';
    return { relPath: `logs/sessions/${dayName}/prompts/${basename}`, content, kind };
  }
  return undefined;
}

//==========================================================
//  2. 会话、连续聊天流与异步对话 HTTP 路由注册
//==========================================================

/** 注册机器人连续聊天流、会话查询/地图/日志/产物/停止、异步新对话及多轮续聊全部路由。 */
export function registerSessionRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;

  // 1. 机器人统一连续聊天流查询（GET /api/bots/:botId/messages）
  app.get('/api/bots/:botId/messages', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const botId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['botId'] });
    if (botId.length === 0) { await reply.code(400).send({ ok: false, error: 'botId 不能为空' }); return; }
    const queryObj = recordUtils.toPlainObject(req.query);
    const parsedLimit = Number(queryObj.limit);
    let limit = DEFAULT_BOT_MESSAGES_LIMIT;
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) limit = Math.min(parsedLimit, 500);
    const before = recordUtils.readOptionalText({ record: queryObj, key: 'before', trim: false });
    const stored = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'listBotMessages', args: [{ botId, limit, before }],
      reason: '按时间升序查询机器人统一连续聊天消息流',
    });
    const messages = mergeLiveSessionStateIntoBotMessages(bus, stored);
    await reply.code(200).send({ ok: true, botId, count: messages.length, messages });
  });

  app.delete('/api/bots/:botId/messages/:messageId', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const botId = recordUtils.readStringField({ record: params, keys: ['botId'] });
    const messageId = recordUtils.readStringField({ record: params, keys: ['messageId'] });
    if (botId.length === 0) { await reply.code(400).send({ ok: false, error: 'botId 不能为空' }); return; }
    if (!recordUtils.SAFE_SESSION_ID_RE.test(messageId)) {
      await reply.code(400).send({ ok: false, error: '无效的消息编号' });
      return;
    }
    const queryObj = recordUtils.toPlainObject(req.query);
    const rawPurgeSess = recordUtils.readStringField({ record: queryObj, keys: ['purgeSession'] }).toLowerCase();
    const purgeSession = rawPurgeSess === 'true' || rawPurgeSess === '1';

    try {
      const msgRes = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'deleteBotMessage', args: [{ botId, messageId }],
        reason: 'HTTP 接口物理删除机器人连续聊天流单条消息',
      });
      if (!msgRes.deleted) {
        await reply.code(404).send({ ok: false, error: 'message_not_found' });
        return;
      }
      if (purgeSession && msgRes.sessionId.length > 0) {
        const sessRes = await bus.CallFn({
          from: 'ch_web_api', plugin: 'sessionStore', fn: 'deleteSession',
          args: [{ sessionId: msgRes.sessionId, purgeVgr: true, purgeFiles: true }],
          reason: 'HTTP 接口按消息级联物理清除整场关联会话',
        });
        await reply.code(200).send({ ok: true, ...msgRes, sessionPurged: sessRes });
        return;
      }
      await reply.code(200).send({ ok: true, ...msgRes });
    } catch (err) {
      const mapped = httpCore.mapPluginRouteError({
        err, fallbackMessage: recordUtils.getErrorMessage(err), extraBadRequestHints: ['无效', '不能为空'],
      });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });


  // 2. 会话列表与会话地图快照（GET /api/sessions & GET /api/sessions/map）
  app.get('/api/sessions', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readOptionalText({ record: queryObj, key: 'botId', trim: false });
    const parsedLimit = Number(queryObj.limit);
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 100;
    const storedList = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'listRecentSessions',
      args: [{ botId, limit, includeArchived: parseIncludeArchivedValue(queryObj.includeArchived) }],
      reason: '从 SQLite 读取按 20 位时间 ID 倒序排列的最近会话列表',
    });
    const sessions = mergeLiveEffortIntoSessionSummaries(bus, storedList);
    return { ok: true, count: sessions.length, sessions };
  });

  app.get('/api/sessions/map', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readStringField({ record: queryObj, keys: ['botId'] });
    const parsedLimit = Number(queryObj.limit);
    let limit = DEFAULT_MAP_LIMIT;
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) limit = Math.min(parsedLimit, MAX_MAP_LIMIT);
    const graph = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'buildSessionMap',
      args: [{
        botId: botId.length > 0 ? botId : undefined,
        limit,
        includeArchived: parseIncludeArchivedValue(queryObj.includeArchived),
      }],
      reason: '委派 session-store 统一合并持久化与内存活跃会话并组装地图图谱',
    });
    return {
      ok: true, botId: botId.length > 0 ? botId : 'all',
      count: graph.nodes.length, archivedCount: graph.archivedCount,
      nodes: graph.nodes, edges: graph.edges, generatedAt: graph.generatedAt,
    };
  });


  // 3. 单会话详情、归档/标题更新、地图元数据更新与消息查询
  app.get('/api/sessions/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    const detail = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
      reason: '读取单个会话详情及历史消息轨迹',
    });
    const mem = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '只读合并内存中活跃会话最新运行状态',
    });
    if (detail === undefined && mem === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    let session: StoredSessionDetail | Record<string, unknown>;
    if (detail !== undefined) session = buildMergedSessionDetail(detail, mem);
    else session = buildMemorySessionSnapshot(mem!);
    await reply.code(200).send({ ok: true, session });
  });

  app.patch('/api/sessions/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const hasArchived = Object.hasOwn(body, 'archived') && body.archived !== undefined;
    const hasTitle = Object.hasOwn(body, 'title') && body.title !== undefined;
    if (!hasArchived && !hasTitle) {
      await reply.code(400).send({ ok: false, error: '至少需要提供 archived 或 title 参数' });
      return;
    }
    if (hasArchived && typeof body.archived !== 'boolean') {
      await reply.code(400).send({ ok: false, error: '参数 archived 必须为布尔值' });
      return;
    }
    if (hasTitle && typeof body.title !== 'string') {
      await reply.code(400).send({ ok: false, error: '参数 title 必须为字符串' });
      return;
    }

    let archiveResult: SetSessionArchivedResult | undefined;
    let titleResult: SetSessionTitleResult | undefined;
    try {
      if (hasArchived) {
        archiveResult = await bus.CallFn({
          from: 'ch_web_api', plugin: 'sessions', fn: 'setArchived',
          args: [{ sessionId, archived: body.archived as boolean }], reason: 'HTTP 接口更新会话归档隐藏或恢复状态',
        });
      }
      if (hasTitle) {
        titleResult = await bus.CallFn({
          from: 'ch_web_api', plugin: 'sessions', fn: 'setTitle',
          args: [{ sessionId, title: body.title as string, source: 'manual' }], reason: 'HTTP 接口手动设置或清空会话标题',
        });
      }
    } catch (err) {
      const mapped = httpCore.mapPluginRouteError({
        err, fallbackMessage: recordUtils.getErrorMessage(err), extraBadRequestHints: ['无效'],
      });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
      return;
    }

    const detail = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
      reason: '汇总 PATCH /api/sessions/:id 更新后的归档与标题快照',
    });
    let finalTitleSource: SessionTitleSource = '';
    if (detail?.titleSource === 'auto' || detail?.titleSource === 'manual') finalTitleSource = detail.titleSource;
    if (titleResult !== undefined) finalTitleSource = titleResult.titleSource;
    let finalArchivedAt = 0;
    if (archiveResult !== undefined) {
      finalArchivedAt = archiveResult.archivedAt;
    } else if (typeof detail?.archivedAt === 'number' && detail.archivedAt > 0) {
      finalArchivedAt = detail.archivedAt;
    }
    await reply.code(200).send({
      ok: true, sessionId,
      archived: archiveResult !== undefined ? archiveResult.archived : detail?.archived === true,
      archivedAt: finalArchivedAt,
      title: titleResult !== undefined ? titleResult.title : (detail?.title ?? ''),
      titleSource: finalTitleSource,
    });
  });

  app.delete('/api/sessions/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    const queryObj = recordUtils.toPlainObject(req.query);
    const rawPurgeVgr = recordUtils.readStringField({ record: queryObj, keys: ['purgeVgr'] }).toLowerCase();
    const rawPurgeFiles = recordUtils.readStringField({ record: queryObj, keys: ['purgeFiles'] }).toLowerCase();
    const purgeVgr = rawPurgeVgr !== 'false' && rawPurgeVgr !== '0';
    const purgeFiles = rawPurgeFiles !== 'false' && rawPurgeFiles !== '0';
    try {
      const res = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'deleteSession',
        args: [{ sessionId, purgeVgr, purgeFiles }],
        reason: 'HTTP 接口物理彻底删除会话及关联聊天流、磁盘归档与 VGR 记忆抽屉',
      });
      if (!res.deleted) {
        await reply.code(404).send({ ok: false, error: 'session_not_found' });
        return;
      }
      await reply.code(200).send({ ok: true, ...res });
    } catch (err) {
      const mapped = httpCore.mapPluginRouteError({
        err, fallbackMessage: recordUtils.getErrorMessage(err), extraBadRequestHints: ['无效'],
      });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.patch('/api/sessions/:id/map-meta', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const title = typeof body.title === 'string' ? body.title : undefined;
    const note = typeof body.note === 'string' ? body.note : undefined;
    const struck = typeof body.struck === 'boolean' ? body.struck : undefined;
    const struckReason = typeof body.struckReason === 'string' ? body.struckReason : undefined;
    let aiPosition: MapNodePosition | undefined;
    if (recordUtils.isPlainObject(body.aiPosition)) {
      const p = body.aiPosition;
      if (typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)) {
        aiPosition = { x: p.x, y: p.y };
      }
    }
    const hasAnyField = title !== undefined || note !== undefined
      || struck !== undefined || struckReason !== undefined || aiPosition !== undefined;
    if (!hasAnyField) {
      await reply.code(400).send({ ok: false, error: '至少需要提供一个可更新的地图节点字段' });
      return;
    }
    try {
      const updated = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'updateSessionMapMeta',
        args: [{ sessionId, title, note, struck, struckReason, aiPosition }], reason: 'HTTP 接口更新会话地图节点编辑与划掉删除线状态',
      });
      await reply.code(200).send({ ok: true, ...updated });
    } catch (err) {
      const msg = recordUtils.getErrorMessage(err);
      const code = msg.includes('不存在') || msg.includes('未找到') ? 404 : 500;
      await reply.code(code).send({ ok: false, error: msg });
    }
  });

  app.get('/api/sessions/:id/messages', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    const messages = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionMessages', args: [{ sessionId }],
      reason: '按时间顺序列出指定会话全部持久化消息',
    });
    await reply.code(200).send({ ok: true, sessionId, messages });
  });


  // 4. 单会话切片日志、人类可读文档、产物预览与停止
  app.get('/api/sessions/:id/log', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    const logPath = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'getLogPath', args: [sessionId], reason: '读取指定会话对应的切片日志文件路径',
    });
    let lines: string[] = [];
    let treeSteps: StructuredTraceStep[] = [];
    if (logPath.length > 0) {
      try { lines = await readLogFileTailLines(logPath, MAX_SESSION_LOG_BYTES); } catch { lines = []; }
      treeSteps = await tracer.ReadTailSteps({
        filePath: logPath.replace(/\.log$/u, '.trace.jsonl'),
        maxSteps: MAX_TRACE_TREE_STEPS,
      });
    }
    await reply.code(200).send({ ok: true, sessionId, logPath: `logs/sessions/${sessionId}.log`, lines, treeSteps });
  });

  app.get('/api/sessions/:id/readable-md', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    let detail: StoredSessionDetail | undefined;
    if (httpCore.isPluginOnline({ bus, pluginName: 'session-store' })) {
      detail = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
        reason: '读取会话持久化详情用于审计文档或历史动态渲染',
      });
    }
    const memSession = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '只读查看内存中活跃会话用于审计文档补全',
    });
    const result = await bus.CallFn({
      from: 'ch_web_api', plugin: 'bots', fn: 'getReadableSessionDoc', args: [{ sessionId, detail, memSession }],
      reason: '获取或动态渲染单场会话人类可读审计 Markdown 文档',
    });
    if (result === undefined) { await reply.code(404).send({ ok: false, error: 'session_not_found' }); return; }
    await reply.code(200).send(result);
  });

  app.get('/api/sessions/:id/prompt-artifact', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) {
      await reply.code(400).send({ ok: false, error: '非法的会话编号参数' });
      return;
    }
    const rawFile = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.query), keys: ['file'] });
    const basename = normalizeArtifactFileName(rawFile, sessionId);
    if (basename === undefined) {
      await reply.code(400).send({ ok: false, error: '非法的提示词或工具产物文件名参数' });
      return;
    }
    const found = await readSessionPromptArtifact(bus, sessionId, basename);
    if (found === undefined) { await reply.code(404).send({ ok: false, error: 'artifact_not_found' }); return; }
    await reply.code(200).send({
      ok: true, sessionId, fileName: basename, relPath: found.relPath, content: found.content, kind: found.kind,
    });
  });

  app.post('/api/sessions/:id/stop', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    const mem = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [sessionId], reason: '查找活跃会话执行主动停止',
    });
    if (mem === undefined) {
      await reply.code(200).send({ ok: true, sessionId, stopped: false, state: 'idle' });
      return;
    }
    const wasRunning = mem.row.state === 'running';
    if (wasRunning) mem.stop('用户手动停止');
    await reply.code(200).send({ ok: true, sessionId, stopped: wasRunning, state: mem.row.state });
  });


  // 5. 异步对话提交与 1 秒连发合帧入口（POST /api/message/async）
  app.post('/api/message/async', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const requestedBotId = readOptionalBotId(body);
    const requestedModel = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
    if (await workspaceAgentReply.replyPingIfRequested({
      bus, body, requestedBotId, requestedModel, reply,
    })) return;

    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message', 'prompt'] });
    if (messageText.length === 0) { await reply.code(400).send({ ok: false, error: 'text 不能为空' }); return; }

    const rawForkId = recordUtils.readOptionalText({ record: body, key: 'forkFromSessionId', trim: false });
    let cleanForkId: string | undefined;
    if (rawForkId !== undefined) {
      const trimmed = rawForkId.trim();
      if (!recordUtils.ID20_RE.test(trimmed)) {
        await reply.code(400).send({ ok: false, error: '无效的 forkFromSessionId，必须为 20 位数字' });
        return;
      }
      cleanForkId = trimmed;
    }

    const extScope = workspaceAgentReply.extractExternalCallScope(body);
    let executionMode: 'auto' | 'approve' = 'approve';
    if (!extScope.hasExternalContext && body.executionMode === 'auto') executionMode = 'auto';
    let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
    if (thinkingEffort === 'default') {
      const config = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照解析异步入站目标模型次高思考强度',
      });
      const resolvedTarget = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'resolveBotAndModel',
        args: [{ botId: requestedBotId, model: requestedModel, allowEmptyModel: true }],
        reason: '解析入站消息目标模型以计算默认次高档思考强度',
      });
      const defaultLevel = httpCore.resolveCachedDefaultThinkingLevel({ config, fullModel: resolvedTarget.model });
      if (defaultLevel !== '') thinkingEffort = defaultLevel;
    }

    const sourceLocation = tracer.ResolveEntryLocation('POST /api/message/async');
    const shouldIsolateMerge = body.noMerge === true || extScope.hasExternalContext;
    let outcome: MergeOutcome;
    let extMetadata: Record<string, unknown> | undefined;
    if (extScope.hasExternalContext) {
      extMetadata = {
        sessionAudience: 'external', isOwner: false,
        externalContext: extScope.compactContext ?? body.context,
      };
    }
    try {
      outcome = await bus.CallFn({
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
    } catch (err) {
      let errStatus = httpCore.readErrorStatusCode(err);
      if (errStatus < 400 || errStatus >= 600) errStatus = 400;
      await reply.code(errStatus).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return;
    }

    const session = outcome.turn.session;
    const botId = session.读取扩展数据('botId');
    const botName = session.读取扩展数据('botName');
    const sessionEffort = recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') });
    if (outcome.index < outcome.count - 1) {
      await reply.code(202).send({
        ok: true, accepted: true, merged: true, mergedInto: session.row.id,
        mergedCount: outcome.count, mergedIndex: outcome.index, sessionId: session.row.id,
        botId, botName, thinkingEffort: sessionEffort, state: 'merged', status: 'merged',
      });
      return;
    }
    const rawStoredFork = session.读取扩展数据('forkFromSessionId');
    let forkFromSessionId: string | undefined;
    if (typeof rawStoredFork === 'string' && rawStoredFork.length > 0) forkFromSessionId = rawStoredFork;
    await reply.code(202).send({
      ok: true, accepted: true, sessionId: session.row.id, botId, botName,
      model: session.row.model, thinkingEffort: sessionEffort, forkFromSessionId,
      status: session.row.state, messageId: recordUtils.generateId20(), merged: false, mergedCount: outcome.count,
    });
  });


  // 6. 对已有会话追加多轮消息并动态切模型异步运行（POST /api/sessions/:id/messages）
  app.post('/api/sessions/:id/messages', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await readValidSessionId(req.params, reply);
    if (sessionId.length === 0) return;
    if (boardRoomUtils.isExternalTurnRunning(sessionId)) {
      await reply.code(409).send({ ok: false, error: '当前外部客户会话正在自动回复推理中，请等待本轮完成后再介入' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) { await reply.code(400).send({ ok: false, error: 'text 不能为空' }); return; }

    let requestedThinkingEffort: ThinkingEffort | undefined;
    if (Object.hasOwn(body, 'thinkingEffort') && body.thinkingEffort !== undefined) {
      requestedThinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
    }
    const resolved = await resolveSessionForAppend({
      bus, sessionId,
      requestedModel: recordUtils.readOptionalText({ record: body, key: 'model', trim: false }),
      requestedBotId: readOptionalBotId(body),
      requestedThinkingEffort,
    });
    if (!resolved.ok) { await reply.code(resolved.statusCode).send({ ok: false, error: resolved.error }); return; }

    const session = resolved.session;
    if (body.executionMode === 'auto' || body.executionMode === 'approve') {
      session.写入扩展数据({ key: 'executionMode', value: body.executionMode });
    }
    session.appendMessage({ content: messageText });
    void session.run().catch((runErr: unknown) => {
      console.error(`[ch_web_api] 追加会话消息运行异常（${session.row.id}）：${recordUtils.getErrorMessage(runErr)}`);
    });
    await reply.code(202).send({
      ok: true, sessionId: session.row.id, state: 'running',
      model: session.row.model, botId: session.row.currentBotId,
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') }),
    });
  });


  // 7. 外部本地程序同步 Agent HTTP API（POST /api/agent/reply 及兼容别名 /api/message、/api/chat）
  type SyncReq = Parameters<typeof workspaceAgentReply.handleWorkspaceAgentReply>[0]['req'];
  const runSync = (req: SyncReq, reply: FastifyReply) => (
    workspaceAgentReply.handleWorkspaceAgentReply({
      bus, req, reply, resolveAppend: resolveSessionForAppend,
    })
  );
  app.post('/api/agent/reply', async (req, reply) => runSync(req, reply));
  app.post('/api/message', async (req, reply) => runSync(req, reply));
  app.post('/api/chat', async (req, reply) => runSync(req, reply));
}
