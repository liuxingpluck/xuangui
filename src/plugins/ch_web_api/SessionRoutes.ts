/**
 * 积木 AI HTTP 渠道会话、对话、地图快照与提示词产物路由（归属 `ch_web_api` 插件目录）：
 * 1. 提供机器人连续聊天流、会话列表/地图/详情/消息/切片日志/人类可读审计文档/产物预览与手动停止；
 * 2. 提供异步新对话提交（1 秒连发合帧）与已有会话冷恢复多轮续聊（动态切换模型、机器人与思考档位）；
 * 3. 核心导出：`registerSessionRoutes`。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import { appendMessage, postMessageAsync, stopSession } from '../../flow/D1_Http.ts';
import { handleWorkspaceAgentReply } from '../../flow/E2_AgentReply.ts';
import { extractDispatcherMetaFields } from '../../sessions/SessionDetails.ts';
import * as traceCodec from '../../trace/TraceCodec.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { StructuredTraceStep } from '../../types/BusTypes.ts';
import type {
  BotChatMessage, MapNodePosition, MergeOutcome, SessionInstance, SessionTitleSource,
  SetSessionArchivedResult, SetSessionTitleResult, StoredSessionDetail, StoredSessionSummary, ThinkingEffort,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import * as workspaceAgentReply from './WorkspaceAgentReply.ts';


// ======================================= 1. 常量与会话合并/冷恢复/日志读取辅助 =======================================

const MAX_SESSION_LOG_BYTES = 512 * 1024;
const MAX_TRACE_TREE_STEPS = 400;
const DEFAULT_BOT_MESSAGES_LIMIT = 200;
const DEFAULT_MAP_LIMIT = 120;
const MAX_MAP_LIMIT = 300;
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]+\.(md|txt|json)$/u;
const DAY_DIR_NAME_RE = /^\d{4}-\d{2}-\d{2}$/u;

/** 从请求体兼容读取机器人标识（优先 botId，回落 bot 字段）。 */
function readOptionalBotId(body: Record<string, unknown>): string | undefined {
  return recordUtils.readOptionalText({ record: body, key: 'botId', trim: false })
    ?? recordUtils.readOptionalText({ record: body, key: 'bot', trim: false });
}

/** 若内存会话包含非空思考强度覆盖，返回规范化档位，否则保留原档位。 */
function mergeLiveThinkingEffort(base: ThinkingEffort, memSession?: SessionInstance): ThinkingEffort {
  const live = memSession?.读取扩展数据('thinkingEffort');
  if (typeof live === 'string' && live.trim().length > 0) return recordUtils.normalizeThinkingEffort({ value: live });
  return base;
}

/** 从内存会话实例读取当前缓存的标题、来源与归档状态扩展字段。 */
function readMemorySessionExtras(memSession: SessionInstance) {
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
    title, titleSource, hasTitleOverride: rawTitle !== undefined, archived, archivedAt,
    hasArchivedOverride: memSession.row.archived !== undefined || typeof rawArchived === 'boolean',
  };
}

/** 构建内存会话兜底快照响应对象（用于刚创建尚未完成首次落库时的瞬间读取）。 */
function buildMemorySessionSnapshot(memSession: SessionInstance): Record<string, unknown> {
  const workspace = memSession.getWorkspaceId() || 'default';
  const extras = readMemorySessionExtras(memSession);
  const nowMs = Date.now();
  const dispFields = extractDispatcherMetaFields(memSession.row.meta);
  return {
    id: memSession.row.id,
    botId: recordUtils.readNonEmptyText({ value: memSession.读取扩展数据('botId'), fallback: 'default' }),
    botName: recordUtils.readNonEmptyText({ value: memSession.读取扩展数据('botName'), fallback: '助手' }),
    originBotId: memSession.row.originBotId, currentBotId: memSession.row.currentBotId,
    handledBotIds: memSession.row.handledBotIds, workspace, workspaceId: workspace, kind: memSession.row.kind,
    channel: recordUtils.readNonEmptyText({ value: memSession.读取扩展数据('channel'), fallback: 'http' }),
    model: memSession.row.model, state: memSession.row.state, steps: memSession.row.steps,
    reply: memSession.row.reply, title: extras.title, titleSource: extras.titleSource,
    archived: extras.archived, archivedAt: extras.archivedAt,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: memSession.读取扩展数据('thinkingEffort') }),
    ...dispFields,
    transcript: memSession.messages, meta: memSession.row.meta, createdAt: nowMs, updatedAt: nowMs,
  };
}

/** 合并数据库持久化会话详情与内存中活跃会话的最新状态、标题、归档与思考强度字段。 */
function buildMergedSessionDetail(detail: StoredSessionDetail, memSession?: SessionInstance): StoredSessionDetail {
  let { state, steps, reply, model, currentBotId, handledBotIds, title, titleSource, archived, archivedAt } = detail;
  const rawEffort = detail.thinkingEffort ?? detail.meta.thinkingEffort;
  let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
  if (memSession === undefined) return { ...detail, thinkingEffort };
  if (memSession.row.state === 'running') {
    state = memSession.row.state; steps = memSession.row.steps; reply = memSession.row.reply;
    model = memSession.row.model; currentBotId = memSession.row.currentBotId;
    handledBotIds = [...memSession.row.handledBotIds];
  }
  const extras = readMemorySessionExtras(memSession);
  if (extras.hasTitleOverride) { title = extras.title; titleSource = extras.titleSource; }
  if (extras.hasArchivedOverride) { archived = extras.archived; archivedAt = extras.archivedAt; }
  thinkingEffort = mergeLiveThinkingEffort(thinkingEffort, memSession);
  const dispFields = extractDispatcherMetaFields({ ...detail.meta, ...memSession.row.meta });
  return {
    ...detail, state, steps, reply, model, currentBotId, handledBotIds,
    title, titleSource, archived, archivedAt, thinkingEffort, ...dispFields,
  };
}

/** 为持久化会话列表项叠加内存中仍在更新的思考强度与分配会话关联字段。 */
function mergeLiveEffortIntoSessionSummaries(
  bus: Bus, summaries: readonly StoredSessionSummary[],
): StoredSessionSummary[] {
  return summaries.map((item) => {
    const base = recordUtils.normalizeThinkingEffort({ value: item.thinkingEffort ?? item.meta.thinkingEffort });
    const mem = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [item.id], reason: '只读合并内存中活跃会话思考强度至会话列表',
    });
    const dispFields = extractDispatcherMetaFields({ ...item.meta, ...mem?.row.meta });
    return { ...item, ...dispFields, thinkingEffort: mergeLiveThinkingEffort(base, mem) };
  });
}

/** 把内存中活跃 `running` 会话的最新 `state/steps/model` 及主题/分配信息合并进机器人连续聊天流。 */
function mergeLiveSessionStateIntoBotMessages(bus: Bus, messages: readonly BotChatMessage[]): BotChatMessage[] {
  const memById = new Map<string, SessionInstance | undefined>();
  return messages.map((msg) => {
    let { sessionState, sessionSteps, sessionModel } = msg;
    const baseEffort = recordUtils.normalizeThinkingEffort({ value: msg.thinkingEffort });
    if (msg.sessionId.length === 0) return { ...msg, thinkingEffort: baseEffort };
    if (!memById.has(msg.sessionId)) {
      memById.set(msg.sessionId, bus.CallFn({
        from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [msg.sessionId],
        reason: '只读合并内存中活跃并发会话状态至机器人连续聊天流',
      }));
    }
    const liveMem = memById.get(msg.sessionId);
    if (liveMem === undefined) return { ...msg, thinkingEffort: baseEffort };
    if (liveMem.row.state === 'running' || sessionState === undefined) {
      sessionState = liveMem.row.state; sessionSteps = liveMem.row.steps; sessionModel = liveMem.row.model;
    }
    const thinkingEffort = mergeLiveThinkingEffort(baseEffort, liveMem);
    const dispFields = extractDispatcherMetaFields(liveMem.row.meta);
    const liveTitleRaw = liveMem.读取扩展数据('title');
    let topicTitle;
    if ((typeof liveTitleRaw === 'string' && liveTitleRaw.trim().length > 0)) {
      topicTitle = liveTitleRaw.trim();
    } else {
      topicTitle = msg.topicTitle;
    }
    const dispatcherSessionId = dispFields.dispatcherSessionId ?? msg.dispatcherSessionId;
    const sessionRole = dispFields.sessionRole ?? msg.sessionRole;
    return {
      ...msg, sessionState, sessionSteps, sessionModel, thinkingEffort,
      ...(dispatcherSessionId !== undefined ? { dispatcherSessionId } : {}),
      ...(topicTitle !== undefined ? { topicTitle } : {}),
      ...(sessionRole !== undefined ? { sessionRole } : {}),
    };
  });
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
async function readSessionPromptArtifact(bus: Bus, sessionId: string, basename: string) {
  const sessionsRoot = path.resolve(httpCore.getRuntimeDir(bus, 'logs', '定位会话提示词快照与工具输出产物根目录'), 'sessions');
  if (!fs.existsSync(sessionsRoot)) return undefined;
  const allDays = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && DAY_DIR_NAME_RE.test(e.name))
    .map((e) => e.name).sort((a, b) => b.localeCompare(a));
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


// ======================================= 2. 会话、连续聊天流与异步对话 HTTP 路由注册 =======================================

/** 注册机器人连续聊天流、会话查询/地图/日志/产物/停止、异步新对话及多轮续聊全部路由。 */
export function registerSessionRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const auth = httpCore.createAuthRouter(app, bus);
  const replyMappedErr = async (reply: FastifyReply, err: unknown, extraHints: readonly string[]): Promise<void> => {
    const mapped = httpCore.mapPluginRouteError({
      err, fallbackMessage: '会话处理失败', extraBadRequestHints: extraHints,
    });
    await httpCore.fail(reply, mapped.statusCode, mapped.errorText);
  };
  const withSid = (
    fn: (sessionId: string, req: FastifyRequest, reply: FastifyReply) => Promise<void>,
  ) => async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const sid = httpCore.readParam(req, 'id');
    if (!recordUtils.SAFE_SESSION_ID_RE.test(sid)) { await httpCore.fail(reply, 400, '无效的 sessionId'); return; }
    await httpCore.assertSessionScope(bus, httpCore.requestAuth(bus, req), sid);
    await fn(sid, req, reply);
  };

  // 1. 机器人统一连续聊天流查询与删除
  auth.get('/api/bots/:botId/messages', async (req, reply) => {
    const botId = httpCore.readParam(req, 'botId');
    if (botId.length === 0) { await httpCore.fail(reply, 400, 'botId 不能为空'); return; }
    const q = recordUtils.toPlainObject(req.query);
    const limit = httpCore.parseBoundedPosInt(q.limit, DEFAULT_BOT_MESSAGES_LIMIT, 500);
    const before = recordUtils.readOptionalText({ record: q, key: 'before', trim: false });
    const stored = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'listBotMessages', args: [{ botId, limit, before }],
      reason: '按时间升序查询机器人统一连续聊天消息流',
    });
    const identity = httpCore.requestAuth(bus, req);
    let messages = mergeLiveSessionStateIntoBotMessages(bus, stored);
    if (identity.role === 'invited_user') {
      const summaries = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'listRecentSessions',
        args: [{ botId, limit: 500, includeArchived: true }], reason: '按主体和机器人过滤历史聊天消息',
      });
      const visible = summaries.filter((row) => httpCore.canUseSession(
        identity, row.meta.subjectId, row.currentBotId, row.workspaceId || row.workspace,
      ));
      const ids = new Set(visible.map((row) => row.id));
      messages = messages.filter((msg) => ids.has(msg.sessionId));
    }
    await reply.code(200).send({ ok: true, botId, count: messages.length, messages });
  });

  auth.delete('/api/bots/:botId/messages/:messageId', async (req, reply) => {
    const [botId, messageId] = [httpCore.readParam(req, 'botId'), httpCore.readParam(req, 'messageId')];
    if (botId.length === 0) { await httpCore.fail(reply, 400, 'botId 不能为空'); return; }
    if (!recordUtils.SAFE_SESSION_ID_RE.test(messageId)) { await httpCore.fail(reply, 400, '无效的消息编号'); return; }
    const purgeSession = httpCore.parseBoolFlag(recordUtils.toPlainObject(req.query).purgeSession);
    try {
      const msgRes = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'deleteBotMessage', args: [{ botId, messageId }],
        reason: 'HTTP 接口物理删除机器人连续聊天流单条消息',
      });
      if (!msgRes.deleted) { await httpCore.fail(reply, 404, 'message_not_found'); return; }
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
    } catch (err) { await replyMappedErr(reply, err, ['无效', '不能为空']); }
  });

  // 2. 会话列表与会话地图快照
  auth.get('/api/sessions', async (req) => {
    const q = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readOptionalText({ record: q, key: 'botId', trim: false });
    const limit = httpCore.parseBoundedPosInt(q.limit, 100, 500);
    const includeArchived = httpCore.parseBoolFlag(q.includeArchived);
    const storedList = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'listRecentSessions', args: [{ botId, limit, includeArchived }],
      reason: '从 SQLite 读取按 20 位时间 ID 倒序排列的最近会话列表',
    });
    const identity = httpCore.requestAuth(bus, req);
    const sessions = mergeLiveEffortIntoSessionSummaries(bus, storedList).filter((row) =>
      httpCore.canUseSession(identity, row.meta.subjectId, row.currentBotId, row.workspaceId || row.workspace));
    return { ok: true, count: sessions.length, sessions };
  });

  auth.get('/api/sessions/map', async (req) => {
    const q = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readStringField({ record: q, keys: ['botId'] });
    const limit = httpCore.parseBoundedPosInt(q.limit, DEFAULT_MAP_LIMIT, MAX_MAP_LIMIT);
    const includeArchived = httpCore.parseBoolFlag(q.includeArchived);
    const graph = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'buildSessionMap',
      args: [{ botId: botId || undefined, limit, includeArchived }],
      reason: '委派 session-store 统一合并持久化与内存活跃会话并组装地图图谱',
    });
    return {
      ok: true, botId: botId || 'all', count: graph.nodes.length, archivedCount: graph.archivedCount,
      nodes: graph.nodes, edges: graph.edges, generatedAt: graph.generatedAt,
    };
  });

  // 3. 单会话详情、归档/标题更新、地图元数据更新与消息查询
  auth.get('/api/sessions/:id', withSid(async (sessionId, _req, reply) => {
    const detail = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
      reason: '读取单个会话详情及历史消息轨迹',
    });
    const mem = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '只读合并内存中活跃会话最新运行状态',
    });
    if (detail === undefined && mem === undefined) { await httpCore.fail(reply, 404, 'session_not_found'); return; }
    let session: StoredSessionDetail | Record<string, unknown>;
    if (detail !== undefined) session = buildMergedSessionDetail(detail, mem);
    else session = buildMemorySessionSnapshot(mem!);
    await reply.code(200).send({ ok: true, session });
  }));

  auth.patch('/api/sessions/:id', withSid(async (sessionId, req, reply) => {
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const hasArchived = Object.hasOwn(body, 'archived') && body.archived !== undefined;
    const hasTitle = Object.hasOwn(body, 'title') && body.title !== undefined;
    if (!hasArchived && !hasTitle) { await httpCore.fail(reply, 400, '至少需要提供 archived 或 title 参数'); return; }
    if (hasArchived && typeof body.archived !== 'boolean') {
      await httpCore.fail(reply, 400, '参数 archived 必须为布尔值'); return;
    }
    if (hasTitle && typeof body.title !== 'string') { await httpCore.fail(reply, 400, '参数 title 必须为字符串'); return; }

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
    } catch (err) { await replyMappedErr(reply, err, ['无效']); return; }

    const detail = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId }],
      reason: '汇总 PATCH /api/sessions/:id 更新后的归档与标题快照',
    });
    let finalTitleSource: SessionTitleSource = '';
    if (detail?.titleSource === 'auto' || detail?.titleSource === 'manual') finalTitleSource = detail.titleSource;
    if (titleResult !== undefined) finalTitleSource = titleResult.titleSource;
    let finalArchivedAt = 0;
    if (archiveResult !== undefined) finalArchivedAt = archiveResult.archivedAt;
    else if (typeof detail?.archivedAt === 'number' && detail.archivedAt > 0) finalArchivedAt = detail.archivedAt;
    const archived = archiveResult ? archiveResult.archived : detail?.archived === true;
    const title = titleResult ? titleResult.title : (detail?.title ?? '');
    await reply.code(200).send({
      ok: true, sessionId, archived, archivedAt: finalArchivedAt, title, titleSource: finalTitleSource,
    });
  }));

  auth.delete('/api/sessions/:id', withSid(async (sessionId, req, reply) => {
    const q = recordUtils.toPlainObject(req.query);
    const isOff = (k: string): boolean => {
      const v = recordUtils.readStringField({ record: q, keys: [k] }).toLowerCase();
      return v === 'false' || v === '0';
    };
    try {
      const res = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'deleteSession',
        args: [{ sessionId, purgeVgr: !isOff('purgeVgr'), purgeFiles: !isOff('purgeFiles') }],
        reason: 'HTTP 接口物理彻底删除会话及关联聊天流、磁盘归档与 VGR 记忆抽屉',
      });
      if (!res.deleted) { await httpCore.fail(reply, 404, 'session_not_found'); return; }
      await reply.code(200).send({ ok: true, ...res });
    } catch (err) { await replyMappedErr(reply, err, ['无效']); }
  }));

  auth.patch('/api/sessions/:id/map-meta', withSid(async (sessionId, req, reply) => {
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return;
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
    if (title === undefined && note === undefined && struck === undefined
      && struckReason === undefined && aiPosition === undefined) {
      await httpCore.fail(reply, 400, '至少需要提供一个可更新的地图节点字段'); return;
    }
    try {
      const updated = await bus.CallFn({
        from: 'ch_web_api', plugin: 'sessionStore', fn: 'updateSessionMapMeta',
        args: [{ sessionId, title, note, struck, struckReason, aiPosition }],
        reason: 'HTTP 接口更新会话地图节点编辑与划掉删除线状态',
      });
      await reply.code(200).send({ ok: true, ...updated });
    } catch (err) {
      await replyMappedErr(reply, err, []);
    }
  }));

  auth.get('/api/sessions/:id/messages', withSid(async (sessionId, _req, reply) => {
    const messages = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionMessages', args: [{ sessionId }],
      reason: '按时间顺序列出指定会话全部持久化消息',
    });
    await reply.code(200).send({ ok: true, sessionId, messages });
  }));

  // 4. 单会话切片日志、人类可读文档、产物预览与停止
  auth.get('/api/sessions/:id/log', withSid(async (sessionId, req, reply) => {
    const logPath = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'getLogPath', args: [sessionId], reason: '读取指定会话对应的切片日志文件路径',
    });
    let lines: string[] = [];
    let treeSteps: StructuredTraceStep[] = [];
    const rawOnly = recordUtils.toPlainObject(req.query).view === 'raw';
    if (logPath) {
      try { lines = await traceCodec.readLogFileTailLines({ filePath: logPath, maxBytes: MAX_SESSION_LOG_BYTES }); }
      catch { lines = []; }
    }
    if (logPath && !rawOnly) {
      treeSteps = await tracer.ReadTailSteps({
        filePath: logPath.replace(/\.log$/u, '.trace.jsonl'), maxSteps: MAX_TRACE_TREE_STEPS,
      });
    }
    await reply.code(200).send({ ok: true, sessionId, logPath: `logs/sessions/${sessionId}.log`, lines, treeSteps });
  }));

  auth.get('/api/sessions/:id/readable-md', withSid(async (sessionId, _req, reply) => {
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
    if (result === undefined) { await httpCore.fail(reply, 404, 'session_not_found'); return; }
    await reply.code(200).send(result);
  }));

  auth.get('/api/sessions/:id/prompt-artifact', withSid(async (sessionId, req, reply) => {
    const rawFile = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.query), keys: ['file'] });
    const basename = normalizeArtifactFileName(rawFile, sessionId);
    if (basename === undefined) { await httpCore.fail(reply, 400, '非法的提示词或工具产物文件名参数'); return; }
    const found = await readSessionPromptArtifact(bus, sessionId, basename);
    if (found === undefined) { await httpCore.fail(reply, 404, 'artifact_not_found'); return; }
    await reply.code(200).send({ ok: true, sessionId, fileName: basename, ...found });
  }));

  auth.post('/api/sessions/:id/stop', withSid(async (sessionId, _req, reply) => {
    await reply.code(200).send(stopSession({ bus, sessionId }));
  }));

  // 5. 异步对话提交与 1 秒连发合帧入口（POST /api/message/async）
  auth.post('/api/message/async', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const identity = httpCore.requestAuth(bus, req);
    const subjectId = identity.role === 'invited_user' ? identity.subjectId : undefined;
    const requestedBotId = httpCore.authorizedBotId(bus, identity, readOptionalBotId(body));
    const requestedModel = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
    if (await workspaceAgentReply.replyPingIfRequested({ bus, body, requestedBotId, requestedModel, reply })) return;
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message', 'prompt'] });
    if (messageText.length === 0) { await httpCore.fail(reply, 400, 'text 不能为空'); return; }

    const rawForkId = recordUtils.readOptionalText({ record: body, key: 'forkFromSessionId', trim: false });
    let cleanForkId: string | undefined;
    if (rawForkId !== undefined) {
      const trimmed = rawForkId.trim();
      if (!recordUtils.ID20_RE.test(trimmed)) {
        await httpCore.fail(reply, 400, '无效的 forkFromSessionId，必须为 20 位数字'); return;
      }
      await httpCore.assertSessionScope(bus, identity, trimmed);
      cleanForkId = trimmed;
    }

    let outcome: MergeOutcome;
    try {
      outcome = await postMessageAsync({
        bus, body, requestedBotId, requestedModel, messageText, cleanForkId, subjectId,
      });
    } catch (err) {
      await replyMappedErr(reply, err, ['无效', '未配置', '找不到', '不支持']);
      return;
    }

    const session = outcome.turn.session;
    const botId = session.读取扩展数据('botId');
    const botName = session.读取扩展数据('botName');
    const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') });
    if (outcome.index < outcome.count - 1) {
      await reply.code(202).send({
        ok: true, accepted: true, merged: true, mergedInto: session.row.id,
        mergedCount: outcome.count, mergedIndex: outcome.index, sessionId: session.row.id,
        botId, botName, thinkingEffort, state: 'merged', status: 'merged',
      });
      return;
    }
    const rawStoredFork = session.读取扩展数据('forkFromSessionId');
    let forkFromSessionId: string | undefined;
    if (typeof rawStoredFork === 'string' && rawStoredFork.length > 0) forkFromSessionId = rawStoredFork;
    await reply.code(202).send({
      ok: true, accepted: true, sessionId: session.row.id, botId, botName,
      model: session.row.model, thinkingEffort, forkFromSessionId,
      control: outcome.turn.control,
      status: session.row.state, messageId: recordUtils.generateId20(), merged: false, mergedCount: outcome.count,
      baseTranscriptLen: outcome.turn.baseTranscriptLen ?? 0,
    });
  });

  // 6. 对已有会话追加多轮消息并动态切模型异步运行（POST /api/sessions/:id/messages）
  auth.post('/api/sessions/:id/messages', withSid(async (sessionId, req, reply) => {
    if (boardRoomUtils.isExternalTurnRunning(sessionId)) {
      await httpCore.fail(reply, 409, '当前外部客户会话正在自动回复推理中，请等待本轮完成后再介入'); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) { await httpCore.fail(reply, 400, 'text 不能为空'); return; }
    let requestedThinkingEffort: ThinkingEffort | undefined;
    if (Object.hasOwn(body, 'thinkingEffort') && body.thinkingEffort !== undefined) {
      requestedThinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
    }
    const identity = httpCore.requestAuth(bus, req);
    const requested = readOptionalBotId(body);
    if (requested) httpCore.authorizedBotId(bus, identity, requested);
    const executionMode = identity.role === 'invited_user' ? 'approve' : body.executionMode;
    const resolved = await appendMessage({
      bus, sessionId, content: messageText, executionMode,
      requestedModel: recordUtils.readOptionalText({ record: body, key: 'model', trim: false }),
      requestedBotId: requested, requestedThinkingEffort,
    });
    if (!resolved.ok) { await httpCore.fail(reply, resolved.statusCode, resolved.error); return; }
    const session = resolved.session;
    await reply.code(202).send({
      ok: true, sessionId: session.row.id, state: 'running', model: session.row.model, botId: session.row.currentBotId,
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') }),
    });
  }));

  // 7. 外部本地程序同步 Agent HTTP API（POST /api/agent/reply 及兼容别名 /api/message、/api/chat）
  type SyncReq = Parameters<typeof handleWorkspaceAgentReply>[0]['req'];
  const runSync = (req: SyncReq, reply: FastifyReply) => handleWorkspaceAgentReply({ bus, req, reply });
  app.post('/api/agent/reply', runSync);
  app.post('/api/message', runSync);
  app.post('/api/chat', runSync);
}
