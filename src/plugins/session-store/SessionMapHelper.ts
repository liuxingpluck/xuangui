/** 会话地图图谱组装、工作区统计与归属查询模块（归属 `session-store` 插件目录）。 */
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import type * as busService from '../../Bus.ts';
import type {
  BuildSessionMapQuery, BuiltSessionMapResult, MapNodePosition, SessionInstance,
  SessionState, SessionWorkspaceInfo, StoredSessionSummary, ThinkingEffort, WorkspaceSessionStat,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import { extractDispatcherMetaFields } from '../../sessions/SessionDetails.ts';
import * as sessionSchema from './Schema.ts';


// ======================================= 一、地图节点/边类型与聚合阈值常量 =======================================

/** 会话地图单节点结构（对应单个 20 位并发会话）。 */
export type SessionMapNode = {
  readonly id: string;                            /** 20 位时间有序会话编号 */
  readonly botId: string;                         /** 归属机器人 ID */
  readonly botName: string;                       /** 归属机器人展示名称 */
  readonly originBotId: string;                   /** 来源机器人 ID */
  readonly currentBotId: string;                  /** 当前正在处理的机器人 ID */
  readonly handledBotIds: readonly string[];      /** 历史处理过的机器人 ID 列表 */
  readonly workspaceId: string;                   /** 所属工作区编号 */
  readonly kind: string;                          /** 会话类型 */
  readonly state: SessionState;                   /** 运行状态 */
  readonly steps: number;                         /** 累计推理步数 */
  readonly model: string;                         /** 模型标识 */
  readonly thinkingEffort: ThinkingEffort;        /** 思考强度档位 */
  readonly createdAt: number;                     /** 创建毫秒时间戳 */
  readonly updatedAt: number;                     /** 更新毫秒时间戳 */
  readonly elapsedMs: number;                     /** 运行耗时毫秒数 */
  readonly promptPreview: string;                 /** 首条用户提问短预览 */
  readonly replyPreview: string;                  /** 最终回复短预览 */
  readonly messageCount: number;                  /** 消息总条数 */
  readonly toolCallCount: number;                 /** 工具调用总次数 */
  readonly title?: string;                        /** 可选目的标题 */
  readonly titleSource?: 'auto' | 'manual';       /** 可选标题来源 */
  readonly note?: string;                         /** 可选地图节点备注 */
  readonly struck?: boolean;                      /** 是否已划掉作废 */
  readonly struckReason?: string;                 /** 可选划掉原因 */
  readonly aiPosition?: MapNodePosition;          /** 可选 AI 分配坐标 */
  readonly archived?: boolean;                    /** 是否已归档隐藏 */
  readonly archivedAt?: number;                   /** 可选归档时间戳 */
  readonly sessionRole?: string;                  /** 可选会话角色标识（如 dispatcher） */
  readonly dispatcherSessionId?: string;          /** 可选关联的 20 位分配对话会话编号 */
  readonly dispatcherTargetSessionId?: string;    /** 可选分配对话指向的目标主题会话编号 */
  readonly dispatcherAction?: string;             /** 可选分配动作类型 */
  readonly forkFromSessionId: string | null;      /** 分叉来源会话编号 */
  concurrentGroup: string;                        /** 并发波次分组标识 */
};

/** 会话地图边结构（fork 显式分叉线 / sequence 主干时序演进线）。 */
export type SessionMapEdge = {
  readonly id: string;                       /** 边唯一编号 */
  readonly source: string;                   /** 起点会话编号 */
  readonly target: string;                   /** 终点会话编号 */
  readonly kind: 'fork' | 'sequence';        /** 边语义类别 */
};

const SQL_IN_BATCH_SIZE = 90;
const DEFAULT_WORKSPACE_ID = 'default';
const DEFAULT_MAP_LIMIT = 120;
const MAX_MAP_LIMIT = 400;
const PROMPT_PREVIEW_MAX_CHARS = 160;
const REPLY_PREVIEW_MAX_CHARS = 200;
const CONCURRENT_WAVE_GAP_MS = 15_000;
const MAX_OVERLAP_WINDOW_MS = 10 * 60_000;

/** 单个会话的消息计数与首末预览聚合结构。 */
interface DbSessionStats {
  messageCount: number;     /** 会话累计消息总条数 */
  toolCallCount: number;    /** 会话累计工具调用次数 */
  firstPrompt: string;      /** 首条用户提问短预览 */
  lastReply: string;        /** 末条助手回复短预览 */
}


// ======================================= 二、时间戳解析、工作区统计与归属查询 =======================================

/** 从 20 位时间有序编号前 17 位还原本地毫秒时间戳（非法格式兜底返回给定时间）。 */
export function parseId20TimestampMs(sessionId: string, fallbackMs: number): number {
  if (!recordUtils.ID20_RE.test(sessionId)) return fallbackMs;
  const parsed = new Date(
    Number(sessionId.slice(0, 4)), Number(sessionId.slice(4, 6)) - 1, Number(sessionId.slice(6, 8)),
    Number(sessionId.slice(8, 10)), Number(sessionId.slice(10, 12)), Number(sessionId.slice(12, 14)),
    Number(sessionId.slice(14, 17)),
  ).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

/** 兼容解析持久化 sessions 原始行的生效工作区 ID（优先 workspace_id 列 -> meta_json -> workspace 列）。 */
export function resolveSessionRowWorkspaceId(row: Record<string, unknown>): string {
  const directId = recordUtils.readStringField({ record: row, keys: ['workspace_id', 'workspaceId'] });
  if (directId.length > 0) return directId;
  const metaWs = recordUtils.readStringField({
    record: sessionSchema.parseExtJsonObject(row.meta_json), keys: ['workspaceId', 'workspace'],
  });
  return metaWs || recordUtils.readStringField({ record: row, keys: ['workspace'] });
}

/** 判断内存会话实例是否已处于归档隐藏状态。 */
function isMemorySessionArchived(mem: SessionInstance): boolean {
  return mem.row.archived === true || mem.row.state === 'archived' || mem.读取扩展数据('archived') === true;
}

/** 按工作区聚合统计持久化会话总数、运行中数量与最近活跃时间（自动排除已归档隐藏并叠加内存实时态）。 */
export function queryWorkspaceStatsFromStore(
  bus: busService.Bus,
  db: BunSQLiteDatabase,
): Record<string, WorkspaceSessionStat> {
  const buckets = new Map<string, { sessionCount: number; runningCount: number; lastActiveAt: number }>();
  const dbStates = new Map<string, { readonly wsId: string; readonly state: string; readonly archived: boolean }>();
  const tbl = sessionSchema.sessionsTable;
  const dbRows = db.select({
    id: tbl.id, workspaceId: tbl.workspaceId, state: tbl.state,
    extJson: tbl.extJson, createdAt: tbl.createdAt, updatedAt: tbl.updatedAt,
  }).from(tbl).all();

  const ensureBucket = (wsId: string): { sessionCount: number; runningCount: number; lastActiveAt: number } => {
    let bucket = buckets.get(wsId);
    if (bucket === undefined) {
      bucket = { sessionCount: 0, runningCount: 0, lastActiveAt: 0 };
      buckets.set(wsId, bucket);
    }
    return bucket;
  };
  for (const row of dbRows) {
    const wsId = row.workspaceId.trim() || DEFAULT_WORKSPACE_ID;
    const extState = sessionSchema.parseSessionExtState({ rawExtJson: row.extJson, rawState: row.state });
    dbStates.set(row.id, { wsId, state: row.state, archived: extState.archived });
    if (extState.archived) continue;
    const bucket = ensureBucket(wsId);
    bucket.sessionCount += 1;
    if (row.state === 'running') bucket.runningCount += 1;
    const activeAt = Math.max(row.createdAt, row.updatedAt);
    if (Number.isFinite(activeAt) && activeAt > bucket.lastActiveAt) bucket.lastActiveAt = activeAt;
  }

  const memSessions = bus.CallFn({
    from: 'session-store', plugin: 'sessions', fn: 'listInstances', args: [], reason: '单次只读提取内存会话实例以叠加工作区实时运行统计',
  });
  const nowMs = Date.now();
  for (const liveMem of memSessions) {
    if (isMemorySessionArchived(liveMem)) continue;
    if (liveMem.row.state !== 'running' && liveMem.appendMessages.length === 0) continue;
    const dbState = dbStates.get(liveMem.row.id);
    const targetWs = liveMem.getWorkspaceId() || dbState?.wsId || '';
    if (targetWs.length === 0 || dbState?.archived === true) continue;
    const bucket = ensureBucket(targetWs);
    const isRunning = liveMem.row.state === 'running';
    let memActiveAt = parseId20TimestampMs(liveMem.row.id, nowMs);
    if (isRunning || liveMem.runStartedAt > 0) memActiveAt = Math.max(memActiveAt, liveMem.runStartedAt, nowMs);
    if (dbState === undefined) {
      bucket.sessionCount += 1;
      bucket.runningCount += isRunning ? 1 : 0;
      bucket.lastActiveAt = Math.max(bucket.lastActiveAt, memActiveAt);
      continue;
    }
    if (dbState.state === 'running' && !isRunning && bucket.runningCount > 0) bucket.runningCount -= 1;
    else if (dbState.state !== 'running' && isRunning) bucket.runningCount += 1;
    if (isRunning && nowMs > bucket.lastActiveAt) bucket.lastActiveAt = nowMs;
  }

  const result: Record<string, WorkspaceSessionStat> = {};
  for (const [workspaceId, stat] of buckets.entries()) result[workspaceId] = { workspaceId, ...stat };
  return result;
}

/** 查询单个会话的工作区归属、运行状态与归档标记（优先命中内存零 SQL）。 */
export async function getSessionWorkspaceInfoFromStore(input: {
  readonly bus: busService.Bus;               /** 总线门面实例 */
  readonly db: BunSQLiteDatabase;             /** 共享 Drizzle 实例 */
  readonly sessionId: string;                 /** 目标 20 位会话编号 */
  readonly waitFlush: () => Promise<void>;    /** 读前快照刷盘回调 */
}): Promise<SessionWorkspaceInfo | undefined> {
  const cleanId = input.sessionId.trim();
  if (cleanId.length === 0) return undefined;
  const memSession = input.bus.CallFn({
    from: 'session-store', plugin: 'sessions', fn: 'peek', args: [cleanId], reason: '优先只读查询内存会话的工作区归属与运行状态',
  });
  if (memSession !== undefined) {
    return {
      id: memSession.row.id, workspaceId: memSession.getWorkspaceId(),
      state: memSession.row.state, archived: isMemorySessionArchived(memSession),
    };
  }
  await input.waitFlush();
  const foundRow = input.db.select().from(sessionSchema.sessionsTable)
    .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId)).get();
  if (foundRow === undefined) return undefined;
  const summary = sessionSchema.buildSessionSummary(foundRow);
  return {
    id: summary.id, workspaceId: summary.workspaceId ?? '',
    state: summary.state, archived: summary.archived === true,
  };
}


// ======================================= 三、消息计数聚合、内存/持久化合并与会话地图图谱组装 =======================================

/** 执行批量聚合只读 SQL 查询。 */
function queryBatchRows(
  bus: busService.Bus,
  sql: string,
  params: readonly unknown[],
  reason: string,
): Record<string, unknown>[] {
  return bus.CallFn({
    from: 'session-store', plugin: 'store', fn: 'queryAll', args: [{ sql, params: [...params] }], reason,
  });
}

/** 分批查询指定会话集合的消息计数、工具调用计数与首末受控字节短预览。 */
function queryMapMessageStats(bus: busService.Bus, sessionIds: readonly string[]): Map<string, DbSessionStats> {
  const statsMap = new Map<string, DbSessionStats>();
  if (sessionIds.length === 0) return statsMap;
  for (let offset = 0; offset < sessionIds.length; offset += SQL_IN_BATCH_SIZE) {
    const batchIds = sessionIds.slice(offset, offset + SQL_IN_BATCH_SIZE);
    const ph = batchIds.map(() => '?').join(', ');
    const countSql = [
      'SELECT session_id, COUNT(*) AS msg_count,',
      "SUM(CASE WHEN role = 'toolResult' THEN 1 ELSE 0 END) AS tool_result_count,",
      "SUM(CASE WHEN tool_calls_json != '' AND json_valid(tool_calls_json) = 1",
      "  AND json_type(tool_calls_json) = 'array' THEN json_array_length(tool_calls_json) ELSE 0 END) AS tc_count",
      `FROM messages WHERE session_id IN (${ph}) GROUP BY session_id`,
    ].join(' ');
    for (const row of queryBatchRows(bus, countSql, batchIds, '汇总会话地图节点的消息与工具调用计数')) {
      const sid = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      if (sid.length === 0) continue;
      const tc = Number(row.tc_count);
      const tr = Number(row.tool_result_count);
      const msgCount = Number(row.msg_count);
      let effectiveTools = 0;
      if (Number.isFinite(tc) && tc > 0) effectiveTools = tc;
      else if (Number.isFinite(tr) && tr > 0) effectiveTools = tr;
      statsMap.set(sid, {
        messageCount: Number.isFinite(msgCount) && msgCount > 0 ? msgCount : 0,
        toolCallCount: effectiveTools, firstPrompt: '', lastReply: '',
      });
    }

    const fillPreview = (sql: string, field: 'firstPrompt' | 'lastReply', reason: string): void => {
      for (const row of queryBatchRows(bus, sql, batchIds, reason)) {
        const target = statsMap.get(recordUtils.readStringField({ record: row, keys: ['session_id'] }));
        if (target !== undefined && typeof row.txt === 'string' && row.txt.trim().length > 0) target[field] = row.txt;
      }
    };
    const promptSql = `SELECT m.session_id, SUBSTR(m.text, 1, 320) AS txt FROM messages m `
      + `INNER JOIN (SELECT session_id, MIN(seq) AS s FROM messages WHERE session_id IN (${ph}) `
      + "AND role = 'user' GROUP BY session_id) q ON m.session_id = q.session_id AND m.seq = q.s";
    fillPreview(promptSql, 'firstPrompt', '读取各会话首条用户提问受控短预览');
    const replySql = `SELECT m.session_id, SUBSTR(m.text, 1, 400) AS txt FROM messages m `
      + `INNER JOIN (SELECT session_id, MAX(seq) AS s FROM messages WHERE session_id IN (${ph}) `
      + "AND role = 'assistant' AND TRIM(text) != '' GROUP BY session_id) q "
      + 'ON m.session_id = q.session_id AND m.seq = q.s';
    fillPreview(replySql, 'lastReply', '读取各会话末条助手回复受控短预览');
  }
  return statsMap;
}

/** 读取非空字符串或 undefined。 */
function optTrimStr(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

/** 从内存会话实例读取可选标题、地图编辑、归档与思考强度扩展覆盖值。 */
function readMemoryMapExtras(mem: SessionInstance) {
  const title = optTrimStr(mem.读取扩展数据('title'));
  const rawSource = mem.读取扩展数据('titleSource');
  let titleSource: 'auto' | 'manual' | undefined;
  if (title !== undefined && (rawSource === 'auto' || rawSource === 'manual')) titleSource = rawSource;
  const rawStruck = mem.读取扩展数据('struck');
  const archived = isMemorySessionArchived(mem);
  const rawArchAt = mem.读取扩展数据('archivedAt');
  const rawEffort = mem.读取扩展数据('thinkingEffort');
  let archivedAt: number | undefined;
  if (archived && typeof rawArchAt === 'number' && Number.isFinite(rawArchAt) && rawArchAt > 0) archivedAt = rawArchAt;
  return {
    title, titleSource, note: optTrimStr(mem.读取扩展数据('note')),
    struck: typeof rawStruck === 'boolean' ? rawStruck : undefined,
    struckReason: optTrimStr(mem.读取扩展数据('struckReason')),
    aiPosition: sessionSchema.parseMapNodePosition(mem.读取扩展数据('aiPosition')),
    archived, archivedAt,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: rawEffort }),
    hasThinkingEffort: typeof rawEffort === 'string' && rawEffort.trim().length > 0,
  };
}

/** 将既有库内持久化摘要与内存活跃会话实时状态合并，输出最新节点摘要快照。 */
function mergeExistingSummaryWithMemory(input: {
  readonly existing: StoredSessionSummary;                  /** 数据库已有摘要 */
  readonly mem: SessionInstance;                            /** 内存会话实例 */
  readonly ext: ReturnType<typeof readMemoryMapExtras>;     /** 内存扩展元数据 */
  readonly memWsId: string;                                 /** 内存工作区编号 */
  readonly nowMs: number;                                   /** 当前毫秒时间戳 */
}): StoredSessionSummary {
  const { existing, mem, ext, memWsId, nowMs } = input;
  let nextTitle = ext.title ?? existing.title;
  let nextTitleSource = ext.title !== undefined ? ext.titleSource : existing.titleSource;
  if (mem.读取扩展数据('title') === '') { nextTitle = undefined; nextTitleSource = undefined; }
  const nextNote = mem.读取扩展数据('note') === '' ? undefined : (ext.note ?? existing.note);
  const nextStruck = ext.struck ?? (existing.struck === true);
  const nextStruckReason = nextStruck ? (ext.struckReason ?? existing.struckReason) : undefined;
  let nextEffort = recordUtils.normalizeThinkingEffort({ value: existing.thinkingEffort });
  if (ext.hasThinkingEffort) nextEffort = ext.thinkingEffort;

  const mergedExtras = {
    title: nextTitle, titleSource: nextTitleSource, note: nextNote, struck: nextStruck,
    struckReason: nextStruckReason, aiPosition: ext.aiPosition ?? existing.aiPosition,
    archived: existing.archived === true || ext.archived, archivedAt: ext.archivedAt ?? existing.archivedAt,
    thinkingEffort: nextEffort,
  };
  const isLive = mem.row.state === 'running' || mem.messages.length > 0 || mem.appendMessages.length > 0;
  if (!isLive) return { ...existing, ...mergedExtras };

  let nextUpdated = existing.updatedAt;
  if (mem.row.state === 'running') nextUpdated = Math.max(existing.updatedAt, nowMs);
  const nextHandled = mem.row.handledBotIds.length > 0 ? mem.row.handledBotIds : existing.handledBotIds;
  return {
    ...existing, ...mergedExtras,
    originBotId: mem.row.originBotId || existing.originBotId,
    currentBotId: mem.row.currentBotId || existing.currentBotId, handledBotIds: nextHandled,
    workspaceId: memWsId || existing.workspaceId, model: mem.row.model, state: mem.row.state,
    steps: mem.row.steps, reply: mem.row.reply, meta: mem.row.meta, updatedAt: nextUpdated,
  };
}

/** 合并库内持久化摘要与内存活跃会话实例。 */
function mergeStoredAndMemorySessions(input: {
  readonly storedList: readonly StoredSessionSummary[];    /** 库摘要列表 */
  readonly memSessions: readonly SessionInstance[];        /** 内存会话实例列表 */
  readonly archivedIds: Set<string>;                       /** 已归档集合 */
  readonly includeArchived: boolean;                       /** 是否包含归档会话 */
  readonly limit: number;                                  /** 最大返回条数 */
  readonly nowMs: number;                                  /** 当前毫秒时间戳 */
}) {
  const byId = new Map<string, StoredSessionSummary>(input.storedList.map((s) => [s.id, s]));
  const memById = new Map<string, SessionInstance>();
  for (const mem of input.memSessions) {
    const ext = readMemoryMapExtras(mem);
    if (ext.archived) input.archivedIds.add(mem.row.id);
    if (!input.includeArchived && ext.archived) { byId.delete(mem.row.id); continue; }
    memById.set(mem.row.id, mem);
    const memWsId = mem.getWorkspaceId();
    const existing = byId.get(mem.row.id);
    if (existing !== undefined) {
      byId.set(mem.row.id, mergeExistingSummaryWithMemory({ existing, mem, ext, memWsId, nowMs: input.nowMs }));
      continue;
    }
    const memChannel = recordUtils.readNonEmptyText({ value: mem.读取扩展数据('channel'), fallback: 'http' });
    if (memChannel === 'http_tool') continue;
    const memBotId = recordUtils.readNonEmptyText({ value: mem.读取扩展数据('botId'), fallback: 'default' });
    const memBotName = recordUtils.readNonEmptyText({ value: mem.读取扩展数据('botName'), fallback: memBotId });
    let createdAt = parseId20TimestampMs(mem.row.id, input.nowMs);
    if (mem.runStartedAt > 0 && mem.runStartedAt < createdAt) createdAt = mem.runStartedAt;
    const originBotId = mem.row.originBotId || memBotId;
    const currentBotId = mem.row.currentBotId || memBotId;
    const handledBotIds = mem.row.handledBotIds.length > 0 ? mem.row.handledBotIds : [currentBotId];
    byId.set(mem.row.id, {
      id: mem.row.id, botId: memBotId, botName: memBotName, originBotId, currentBotId, handledBotIds,
      workspace: memWsId || DEFAULT_WORKSPACE_ID, workspaceId: memWsId, kind: mem.row.kind, channel: memChannel,
      model: mem.row.model, state: mem.row.state, steps: mem.row.steps, reply: mem.row.reply,
      title: ext.title, titleSource: ext.titleSource, note: ext.note, struck: ext.struck === true,
      struckReason: ext.struckReason, aiPosition: ext.aiPosition, archived: ext.archived, archivedAt: ext.archivedAt,
      thinkingEffort: ext.thinkingEffort, meta: mem.row.meta, createdAt, updatedAt: input.nowMs,
    });
  }
  const summaries = [...byId.values()].sort((a, b) => b.id.localeCompare(a.id)).slice(0, input.limit);
  return { summaries, memById, archivedCount: input.archivedIds.size };
}

/** 从内存会话提取实时消息计数与首末预览。 */
function readMemoryStats(mem: SessionInstance): DbSessionStats {
  let firstPrompt = '';
  let lastReply = '';
  let toolCallsSum = 0;
  let toolResultsSum = 0;
  for (const msg of mem.messages) {
    if (msg.role === 'user' && firstPrompt.length === 0 && msg.text.trim().length > 0) firstPrompt = msg.text;
    if (msg.role === 'assistant' && msg.text.trim().length > 0) lastReply = msg.text;
    if (msg.toolCalls !== undefined) toolCallsSum += msg.toolCalls.length;
    if (msg.role === 'toolResult') toolResultsSum += 1;
  }
  if (firstPrompt.length === 0 && mem.appendMessages.length > 0) {
    const first = mem.appendMessages[0];
    if (first !== undefined && first.content.trim().length > 0) firstPrompt = first.content;
  }
  return {
    messageCount: mem.messages.length + mem.appendMessages.length,
    toolCallCount: toolCallsSum > 0 ? toolCallsSum : toolResultsSum,
    firstPrompt, lastReply,
  };
}

/** 组装完整会话地图节点、并发波次、fork 分叉边与 sequence 主干边。 */
function assembleMapGraph(
  summaries: readonly StoredSessionSummary[],
  memById: ReadonlyMap<string, SessionInstance>,
  dbStatsById: ReadonlyMap<string, DbSessionStats>,
  nowMs: number,
): { readonly nodes: SessionMapNode[]; readonly edges: SessionMapEdge[] } {
  const nodes: SessionMapNode[] = summaries.map((item) => {
    const dbStats = dbStatsById.get(item.id);
    const mem = memById.get(item.id);
    const memStats = mem !== undefined ? readMemoryStats(mem) : undefined;
    const rawPrompt = dbStats?.firstPrompt || memStats?.firstPrompt || '';
    const rawReply = memStats?.lastReply || dbStats?.lastReply || item.reply.trim();
    let elapsedMs = Math.max(0, item.updatedAt - item.createdAt);
    if (item.state === 'running' && mem !== undefined && mem.runStartedAt > 0) {
      elapsedMs = Math.max(0, nowMs - mem.runStartedAt);
    }
    const rawFork = recordUtils.readStringField({ record: item.meta, keys: ['forkFromSessionId'] });
    const forkFromSessionId = recordUtils.ID20_RE.test(rawFork) && rawFork !== item.id ? rawFork : null;
    const originBotId = item.originBotId?.trim() || item.botId.trim();
    const currentBotId = item.currentBotId?.trim() || item.botId.trim();
    const handledBotIds = recordUtils.规整去重标识列表({
      rawList: item.handledBotIds, ensureIds: [originBotId, currentBotId, item.botId],
    });
    const workspaceId = item.workspaceId?.trim()
      || recordUtils.readStringField({ record: item.meta, keys: ['workspaceId', 'workspace'] })
      || item.workspace.trim();
    const dispFields = extractDispatcherMetaFields(
      mem !== undefined ? { ...item.meta, ...mem.row.meta } : item.meta,
    );
    return {
      id: item.id, botId: item.botId, botName: item.botName, originBotId, currentBotId, handledBotIds,
      workspaceId, kind: item.kind.trim() || 'front', state: item.state, steps: item.steps, model: item.model,
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: item.thinkingEffort ?? item.meta.thinkingEffort }),
      createdAt: item.createdAt, updatedAt: item.updatedAt, elapsedMs,
      promptPreview: recordUtils.clipSingleLine({ text: rawPrompt, maxChars: PROMPT_PREVIEW_MAX_CHARS }),
      replyPreview: recordUtils.clipSingleLine({ text: rawReply, maxChars: REPLY_PREVIEW_MAX_CHARS }),
      messageCount: Math.max(dbStats?.messageCount ?? 0, memStats?.messageCount ?? 0),
      toolCallCount: Math.max(dbStats?.toolCallCount ?? 0, memStats?.toolCallCount ?? 0),
      title: item.title, titleSource: item.titleSource, note: item.note,
      struck: item.struck === true, struckReason: item.struckReason, aiPosition: item.aiPosition,
      archived: item.archived === true, archivedAt: item.archivedAt, ...dispFields,
      forkFromSessionId, concurrentGroup: 'wave-1',
    };
  });
  nodes.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });

  let waveIndex = 0;
  let prevCreatedAt = 0;
  let waveMaxEndAt = 0;
  for (const node of nodes) {
    let endAt = node.createdAt;
    if (node.state === 'running') endAt = Math.max(node.createdAt, nowMs);
    else if (node.updatedAt > node.createdAt) endAt = Math.min(node.updatedAt, node.createdAt + MAX_OVERLAP_WINDOW_MS);
    const joinsWave = waveIndex > 0
      && (node.createdAt - prevCreatedAt <= CONCURRENT_WAVE_GAP_MS || node.createdAt <= waveMaxEndAt);
    if (!joinsWave) { waveIndex += 1; waveMaxEndAt = endAt; }
    else { waveMaxEndAt = Math.max(waveMaxEndAt, endAt); }
    prevCreatedAt = node.createdAt;
    node.concurrentGroup = `wave-${String(waveIndex)}`;
  }

  const nodeIds = new Set(nodes.map((n) => n.id));
  const forkPairs = new Set<string>();
  const edges: SessionMapEdge[] = [];
  const trunkRootIds: string[] = [];
  for (const node of nodes) {
    if (node.forkFromSessionId !== null && nodeIds.has(node.forkFromSessionId)) {
      const pairKey = `${node.forkFromSessionId}->${node.id}`;
      forkPairs.add(pairKey);
      edges.push({ id: `fork:${pairKey}`, source: node.forkFromSessionId, target: node.id, kind: 'fork' });
    }
    if (node.forkFromSessionId === null) trunkRootIds.push(node.id);
  }
  for (let idx = 1; idx < trunkRootIds.length; idx += 1) {
    const prev = trunkRootIds[idx - 1];
    const cur = trunkRootIds[idx];
    const pairKey = `${prev}->${cur}`;
    if (!forkPairs.has(pairKey)) edges.push({ id: `seq:${pairKey}`, source: prev, target: cur, kind: 'sequence' });
  }
  return { nodes, edges };
}

/** 与构造会话摘要的归档规则保持一致，旧库非法扩展字段按空对象处理。 */
export function visibleSessionFilter(): drizzle.SQL {
  const t = sessionSchema.sessionsTable;
  const ext = drizzle.sql`CASE WHEN json_valid(${t.extJson}) THEN ${t.extJson} ELSE '{}' END`;
  return drizzle.sql`(${t.state} <> 'archived' AND coalesce(json_type(${ext}, '$.archived'), '') <> 'true')`;
}


/** 统一组装机器人或工作区会话地图（Drizzle 索引查询 + 单次内存提取 + 独占 messages 统计）。 */
export function buildSessionMapGraph(
  bus: busService.Bus,
  db: BunSQLiteDatabase,
  query: BuildSessionMapQuery = {},
): BuiltSessionMapResult {
  const botId = typeof query.botId === 'string' ? query.botId.trim() : '';
  const workspaceId = typeof query.workspaceId === 'string' ? query.workspaceId.trim() : '';
  const hasLimit = typeof query.limit === 'number' && Number.isInteger(query.limit) && query.limit > 0;
  const limit = hasLimit ? Math.min(query.limit, MAX_MAP_LIMIT) : DEFAULT_MAP_LIMIT;
  const includeArchived = query.includeArchived === true;

  const tbl = sessionSchema.sessionsTable;
  const filters: drizzle.SQL[] = [];
  if (botId.length > 0) filters.push(drizzle.eq(tbl.botId, botId));
  if (workspaceId.length > 0) filters.push(drizzle.eq(tbl.workspaceId, workspaceId));
  filters.push(drizzle.ne(tbl.channel, 'http_tool'));
  const visible = visibleSessionFilter();
  const condition = includeArchived ? undefined : visible;
  const dbRows = db.select().from(tbl).where(drizzle.and(...filters, condition))
    .orderBy(drizzle.desc(tbl.id)).limit(limit).all();
  const storedList = dbRows.map(sessionSchema.buildSessionSummary);
  const archivedIds = new Set<string>();
  const archived = db.select({ count: drizzle.count() }).from(tbl)
    .where(drizzle.and(...filters, drizzle.not(visible))).get()?.count ?? 0;
  const memSessions = bus.CallFn({
    from: 'session-store', plugin: 'sessions', fn: 'listInstances',
    args: [{ botId: botId || undefined, workspaceId: workspaceId || undefined }],
    reason: '单次只读提取匹配条件的内存活跃会话以合并会话地图',
  });
  const nowMs = Date.now();
  const merged = mergeStoredAndMemorySessions({ storedList, memSessions, archivedIds, includeArchived, limit, nowMs });
  const dbStatsById = queryMapMessageStats(bus, merged.summaries.map((item) => item.id));
  let archivedCount = archived + merged.archivedCount;
  if (archivedIds.size) {
    const overlapping = db.select({ count: drizzle.count() }).from(tbl)
      .where(drizzle.and(...filters, drizzle.not(visible), drizzle.inArray(tbl.id, [...archivedIds]))).get();
    archivedCount -= overlapping?.count ?? 0;
  }
  const graph = assembleMapGraph(merged.summaries, merged.memById, dbStatsById, nowMs);
  return { nodes: graph.nodes, edges: graph.edges, archivedCount, generatedAt: nowMs };
}
