/** 默认会话持久化插件（Cordis Service `sessionStore`）：独占托管 sessions/messages/bot_messages 三表读写与按天归档。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import type * as busService from '../../Bus.ts';
import type {
  BotChatMessage, BotMessagesQuery, BuildSessionMapQuery, BuiltSessionMapResult,
  DeleteBotMessageInput, DeleteBotMessageResult, DeleteSessionInput, DeleteSessionResult,
  FindCustomerSessionQuery, ModuleManifest, RecordExternalMessageInput, RecordExternalMessageResult,
  SessionDetailQuery, SessionInstance, SessionListQuery, SessionMessage, SessionMessagesQuery,
  SessionState, SessionWorkspaceInfo, SetSessionArchivedResult, SetSessionTitleResult,
  StoredSessionDetail, StoredSessionSummary, UpdateSessionArchiveStateInput, UpdateSessionMapMetaInput,
  UpdateSessionMapMetaResult, UpdateSessionTitleInput, WorkspaceSessionStat,
} from '../../types/Types.ts';
import { FRONT_DEFAULTS, TRANSIENT_EXTERNAL_META_KEYS, decideSessionTitle } from '../../sessions/SessionDetails.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import * as botChatArchive from './ChatArchive.ts';
import * as sessionSchema from './Schema.ts';
import * as sessionMapHelper from './SessionMapHelper.ts';


// ======================================= 一、迁移批大小常量与会话持久化服务类（SessionStore） =======================================

const BACKFILL_BATCH_SIZE = 500;
const SESSION_LEGACY_COLUMNS = [
  { column: 'origin_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'current_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'handled_bot_ids', suffix: "TEXT NOT NULL DEFAULT '[]'" },
  { column: 'workspace_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'ext_json', suffix: "TEXT NOT NULL DEFAULT '{}'" },
  { column: 'customer_key', suffix: "TEXT NOT NULL DEFAULT ''" },
] as const;
const MAX_STORE_CACHE_ENTRIES = 2000;
/** 实时写入与历史迁移共用同一聊天流可见性规则。 */
function isSilentAuditSession(rawChannel: unknown, meta: Record<string, unknown>): boolean {
  return meta.silent === true || rawChannel === 'scheduler' || meta.sessionRole === 'dispatcher';
}

/** 解析正整数分页上限（非法或未传时回退默认值，可选钳位上限）。 */
function parsePosLimit(raw: number | undefined, fallback: number, max?: number): number {
  if (raw === undefined || !Number.isInteger(raw) || raw <= 0) return fallback;
  return max === undefined ? raw : Math.min(raw, max);
}

/** 将任意未知错误规整为 Error 实例。 */
function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(recordUtils.getErrorMessage(err));
}

/** 将未知值裁剪为字符串（非字符串返回空串）。 */
function cleanStr(val: unknown): string { return typeof val === 'string' ? val.trim() : ''; }

/** 剥离禁止落盘的外部瞬态键后再序列化 sessions.meta_json。 */
function serializeCleanSessionMeta(rawMeta: Record<string, unknown>): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    if (!TRANSIENT_EXTERNAL_META_KEYS.has(k)) clean[k] = v;
  }
  return JSON.stringify(clean);
}

/** 列出指定目录下的直接子目录路径（不递归、不跟随符号链接）。 */
function listChildDirs(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));
}

/** 列出指定目录下的直接普通文件名。 */
function listChildFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
}

/** Cordis 会话持久化服务：独占 `sessions` / `messages` / `bot_messages` 三表读写并对外暴露正式领域查询接口。 */
export class SessionStore extends cordis.Service {
  static inject = ['store', 'sessions', 'resources'];

  static manifest: ModuleManifest = {
    name: 'session-store', serviceKey: 'sessionStore',
    summary: '独占托管 sessions/messages/bot_messages 三表读写、外置消息落盘、地图组装与按天归档',
    inject: ['store', 'sessions', 'resources'], emits: [],
    listens: [
      { event: 'session/new-message', handler: '保存新增消息', description: '增量写入新消息、机器人聊天流与按天归档' },
      { event: 'session/change', handler: '保存会话状态', description: '同步会话状态迁移至数据库' },
    ],
    exports: [
      { name: 'listGroupMessages', kind: 'method', description: '获取群聊近期发言摘要' },
      { name: 'archiveOlderJobSessions', kind: 'method', description: '归档超过展示上限的定时任务历史会话' },
      { name: 'listRecentSessions', kind: 'method', description: '列出最近会话：按 20 位时间 ID 倒序查询最近会话' },
      { name: 'getSessionDetail', kind: 'method', description: '读取会话详情：读取指定会话元数据及历史消息' },
      { name: 'getSessionMessages', kind: 'method', description: '读取会话消息：读取指定会话按时间排列的消息' },
      { name: 'listBotMessages', kind: 'method', description: '查询机器人聊天流：按时间升序返回统一聊天记录' },
      { name: 'flushSnapshot', kind: 'method', description: '读前快照屏障：等待当前写批次落盘完成' },
      { name: 'recordExternalMessage', kind: 'method', description: '外置中继正式写消息（三表同步落盘与归档）' },
      { name: 'buildSessionMap', kind: 'method', description: '统一合并库与内存态组装机器人或工作区会话地图' },
      { name: 'queryWorkspaceStats', kind: 'method', description: '聚合统计全部工作区会话总数、运行态与最近活跃时间' },
      { name: 'getSessionWorkspaceInfo', kind: 'method', description: '查询单场会话所属工作区与运行状态' },
      { name: 'updateSessionArchiveState', kind: 'method', description: '持久化更新会话归档隐藏状态与时间戳' },
      { name: 'updateSessionTitle', kind: 'method', description: '持久化更新会话简短目的标题与来源标记' },
      { name: 'updateSessionMapMeta', kind: 'method', description: '持久化更新会话地图节点备注、划掉删除线状态与 AI 坐标' },
      { name: 'findActiveCustomerSession', kind: 'method', description: '按工作区与客户唯一键查找最近一条未归档的持久化会话 ID' },
      { name: 'deleteSession', kind: 'method', description: '物理彻底删除整场会话（三表、内存态、磁盘归档/日志及 VGR 抽屉）' },
      { name: 'deleteBotMessage', kind: 'method', description: '物理删除机器人连续聊天流中的单条消息记录' },
    ],
  };

  private readonly bus: busService.Bus;
  private readonly db: BunSQLiteDatabase;
  private readonly chatArchive: botChatArchive.BotChatArchive;
  private readonly writeTailBySession = new Map<string, Promise<void>>();
  private readonly inFlightWrites = new Set<Promise<void>>();
  private readonly nextSeqBySession = new Map<string, number>();
  private readonly extJsonCache = new Map<string, string>();
  private readonly lastWriteErrorBySession = new Map<string, Error>();
  private readonly deleting = new Set<string>();
  private readonly deletedSessions = new Map<string, number>();
  private disposed = false;

  /** 初始化会话持久化插件：单源注册三张 Drizzle 表、兼容老库补列、历史回填并挂载事件监听。 */
  constructor(ctx: cordis.Context, config: {
    readonly bus: busService.Bus;                    /** 总线实例 */
    readonly recoverStaleRunningOnBoot?: boolean;    /** 主服务启动时收敛历史运行态 */
  }) {
    super(ctx, 'sessionStore');
    this.bus = config.bus;
    const { sessionsTable, messagesTable, botMessagesTable, SESSION_INDEXES_SQL } = sessionSchema;
    const tables = [
      { table: sessionsTable, index: SESSION_INDEXES_SQL[0], reason: '初始化：单源注册 sessions 主数据表' },
      { table: messagesTable, index: SESSION_INDEXES_SQL[1], reason: '初始化：单源注册 messages 消息流水表' },
      { table: botMessagesTable, index: SESSION_INDEXES_SQL[2], reason: '初始化：单源注册 bot_messages 聊天消息表' },
    ];
    for (const item of tables) {
      this.bus.CallFn({
        from: 'session-store', plugin: 'store', fn: 'registerDrizzleTable',
        args: [{ plugin: 'session-store', table: item.table, indexes: [item.index] }], reason: item.reason,
      });
    }
    this.ensureLegacySessionSchema();

    const channelsRootDir = this.bus.CallFn({
      from: 'session-store', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
      reason: '初始化：确保全渠道平铺聊天归档根目录 channels 存在',
    });
    this.chatArchive = new botChatArchive.BotChatArchive({
      rootDir: channelsRootDir,
      onError: (sessionId, err) => this.lastWriteErrorBySession.set(sessionId, toError(err)),
    });
    this.db = this.bus.ReadVal({
      from: 'session-store', plugin: 'store', key: 'db', reason: '初始化：获取共享 Drizzle ORM 实例进行强类型会话落盘与查询',
    });
    if (config.recoverStaleRunningOnBoot !== false) {
      this.runSql(
        "UPDATE sessions SET state = 'stopped', "
          + "reply = CASE WHEN reply = '' THEN '上次服务重启前未完成' ELSE reply END WHERE state = 'running'",
        undefined,
        '初始化：收敛历史遗留 running 会话为 stopped 防止前端永久挂起',
      );
    }
    this.backfillUnmigratedMessages();

    this.bus.On({
      module: 'session-store', event: 'session/new-message', handlerName: '保存新增消息',
      reason: '会话追加消息时自动通过 Drizzle 事务持久化到 SQLite',
      handler: (payload) => {
        const sid = payload.session.row.id;
        void this.enqueueSessionWrite(sid, () => {
          this.writeSessionAndMessage(payload.session, payload.message, this.allocateNextSeq(sid));
        });
        return sessionSchema.formatMessageWriteSummary(payload.message);
      },
    });
    this.bus.On({
      module: 'session-store', event: 'session/change', handlerName: '保存会话状态',
      reason: '会话状态切换时自动同步最新状态、步数与回复到 SQLite，收敛时无感落盘原文抽屉至 VGR',
      handler: (payload) => {
        void this.enqueueSessionWrite(payload.session.row.id, () => { this.saveSessionRow(payload.session); });
        const isDispatcher = payload.session.读取扩展数据('sessionRole') === 'dispatcher';
        if (!this.disposed && !isDispatcher
          && (payload.session.row.state === 'done' || payload.session.row.state === 'stopped')) {
          vgrMemorySync.scheduleSessionDrawerFlush({ bus: this.bus, session: payload.session });
        }
        return sessionSchema.formatSessionWriteSummary(payload.session);
      },
    });
    this.ctx.effect(() => async () => {
      this.disposed = true;
      await this.flushAllWrites();
      await this.chatArchive.close();
    });
  }

  /** 执行单条非查询 SQL 语句。 */
  private runSql(sql: string, params: readonly unknown[] | undefined, reason: string): void {
    const arg = params !== undefined ? { sql, params: [...params] } : { sql };
    this.bus.CallFn({ from: 'session-store', plugin: 'store', fn: 'runSql', args: [arg], reason });
  }

  /** 执行多行只读 SQL 查询。 */
  private queryAll(sql: string, params: readonly unknown[] | undefined, reason: string): Record<string, unknown>[] {
    const arg = params !== undefined ? { sql, params: [...params] } : { sql };
    return this.bus.CallFn({ from: 'session-store', plugin: 'store', fn: 'queryAll', args: [arg], reason });
  }

  /** 执行单行只读 SQL 查询。 */
  private queryOne(sql: string, params: readonly unknown[] | undefined, reason: string) {
    const arg = params !== undefined ? { sql, params: [...params] } : { sql };
    return this.bus.CallFn({ from: 'session-store', plugin: 'store', fn: 'queryOne', args: [arg], reason });
  }

  /** 在共享 SQLite 原子事务内执行回调。 */
  private runTx(fn: () => void, reason: string): void {
    this.bus.CallFn({ from: 'session-store', plugin: 'store', fn: 'transaction', args: [fn], reason });
  }

  /** 读前快照屏障：等待当前读取前既有的写批次与聊天归档落盘完成（写入失败时抛出异常）。 */
  async flushSnapshot(sessionId?: string): Promise<void> {
    if (sessionId) await this.writeTailBySession.get(sessionId);
    else await this.flushInFlightSnapshot();
    await this.chatArchive.flush(sessionId);
    if (!sessionId) {
      const first = this.lastWriteErrorBySession.values().next().value;
      if (first) throw first;
      return;
    }
    const err = this.lastWriteErrorBySession.get(sessionId);
    if (err) {
      this.lastWriteErrorBySession.delete(sessionId);
      throw err;
    }
  }

  /** 只取本次群内派发所需的少量消息，每条限制长度。 */
  listGroupMessages(groupId: string) {
    const rows = this.queryAll(
      'SELECT role, sender, content FROM bot_messages WHERE bot_id = ? ORDER BY created_at DESC, id DESC LIMIT 8',
      [groupId], '读取多机器人群聊最近发言',
    );
    return rows.reverse().map((row) => ({
      role: cleanStr(row.role) || 'assistant',
      sender: cleanStr(row.sender) || 'user',
      text: cleanStr(row.content).slice(0, 600),
    }));
  }

  /** 仅归档已完成且仍可见的旧任务，保留状态更新的单会话写入顺序。 */
  archiveOlderJobSessions(jobId: string, keep: number): void {
    const t = sessionSchema.sessionsTable;
    const meta = drizzle.sql`CASE WHEN json_valid(${t.metaJson}) THEN ${t.metaJson} ELSE '{}' END`;
    const older = this.db.select({ id: t.id }).from(t).where(drizzle.and(
      drizzle.eq(t.channel, 'scheduler'), drizzle.inArray(t.state, ['done', 'failed', 'stopped']),
      sessionMapHelper.visibleSessionFilter(),
      drizzle.sql`${meta} ->> '$.scheduledJobId' = ${jobId}`,
    )).orderBy(drizzle.desc(t.id)).limit(500).offset(keep).all();
    for (const row of older) {
      void this.bus.CallFn({
        from: 'session-store', plugin: 'sessions', fn: 'setArchived',
        args: [{ sessionId: row.id, archived: true }], reason: '自动归档定时任务的旧执行记录',
      }).catch(() => undefined);
    }
  }

  /** 列出最近会话：按 20 位时间有序编号倒序列出最近会话摘要（默认最多 100 条）。 */
  async listRecentSessions(query: SessionListQuery = {}): Promise<StoredSessionSummary[]> {
    await this.flushInFlightSnapshot();
    const maxRows = parsePosLimit(query.limit, 100, 500);
    const includeArchived = query.includeArchived === true;
    const cleanBotId = cleanStr(query.botId);

    const scope = query.frontScope;
    if (scope) {
      // 先限制作用域再取最近话题，分配审计、其他人和后台任务不能挤掉持续前台会话。
      const defaults = FRONT_DEFAULTS;
      const t = sessionSchema.sessionsTable;
      const meta = drizzle.sql`CASE WHEN json_valid(${t.metaJson}) THEN ${t.metaJson} ELSE '{}' END`;
      const ext = drizzle.sql`CASE WHEN json_valid(${t.extJson}) THEN ${t.extJson} ELSE '{}' END`;
      return this.db.select().from(t).where(drizzle.and(
        drizzle.eq(t.botId, scope.botId), drizzle.eq(t.kind, 'front'),
        drizzle.eq(t.model, scope.model),
        drizzle.sql`coalesce(nullif(${t.channel}, ''), ${defaults.channel}) = ${scope.channel}`,
        drizzle.inArray(t.state, ['done', 'stopped']),
        drizzle.sql`coalesce(nullif(${t.workspaceId}, ''), nullif(${t.workspace}, ''), ${defaults.workspace})
          = ${scope.workspace}`,
        drizzle.sql`coalesce(${meta} ->> '$.sessionRole', '') <> 'dispatcher'`,
        drizzle.sql`coalesce(${meta} ->> '$.relay', 0) = 0 AND coalesce(${meta} ->> '$.relayWorker', '') = ''`,
        drizzle.sql`coalesce(${meta} ->> '$.archived', 0) = 0 AND coalesce(${ext} ->> '$.archived', 0) = 0`,
        drizzle.sql`coalesce(${meta} ->> '$.forkFromSessionId', '') = ''`,
        drizzle.sql`coalesce(${meta} ->> '$.scopeKey', '') = ${scope.scopeKey}`,
        drizzle.sql`coalesce(nullif(${meta} ->> '$.sender', ''), ${defaults.sender}) = ${scope.sender}`,
        drizzle.sql`CASE WHEN ${meta} ->> '$.executionMode' = 'auto' THEN 'auto'
          ELSE ${defaults.executionMode} END = ${scope.executionMode}`,
        drizzle.sql`coalesce(${meta} ->> '$.isOwner', 0) = ${Number(scope.isOwner)}`,
        drizzle.sql`coalesce(${meta} ->> '$.sessionAudience', '') = ${scope.sessionAudience}`,
      )).orderBy(drizzle.desc(t.updatedAt), drizzle.desc(t.id)).limit(maxRows).all()
        .map(sessionSchema.buildSessionSummary);
    }


    const t = sessionSchema.sessionsTable;
    const rows = this.db.select().from(t).where(drizzle.and(
      cleanBotId ? drizzle.eq(t.botId, cleanBotId) : undefined,
      includeArchived ? undefined : sessionMapHelper.visibleSessionFilter(),
    )).orderBy(drizzle.desc(t.id)).limit(maxRows).all();
    return rows.map(sessionSchema.buildSessionSummary);
  }

  /** 按工作区与客户唯一键走复合索引查找最近一条未归档的持久化会话编号（消除 200 条失忆上限）。 */
  async findActiveCustomerSession(query: FindCustomerSessionQuery): Promise<string | undefined> {
    await this.flushInFlightSnapshot();
    const wsId = cleanStr(query?.workspaceId);
    const custKey = cleanStr(query?.customerKey);
    if (wsId.length === 0 || custKey.length === 0) return undefined;
    const tbl = sessionSchema.sessionsTable;
    const rows = this.db.select().from(tbl)
      .where(drizzle.and(
        drizzle.eq(tbl.workspaceId, wsId), drizzle.eq(tbl.customerKey, custKey),
        sessionMapHelper.visibleSessionFilter(),
      ))
      .orderBy(drizzle.desc(tbl.id)).limit(1).all();
    return rows[0]?.id;
  }

  /** 读取会话消息：按时间与序号正序读取指定会话的持久化消息列表。 */
  async getSessionMessages(query: SessionMessagesQuery, skipFlush = false): Promise<SessionMessage[]> {
    if (!skipFlush) await this.writeTailBySession.get(cleanStr(query?.sessionId));
    const cleanId = cleanStr(query?.sessionId);
    if (cleanId.length === 0) return [];
    if (query.limit === 0) {
      const t = sessionSchema.messagesTable;
      return this.db.select().from(t).where(drizzle.eq(t.sessionId, cleanId))
        .orderBy(drizzle.asc(t.seq), drizzle.asc(t.id)).all().map(sessionSchema.buildSessionMessage);
    }
    const descRows = this.db.select().from(sessionSchema.messagesTable)
      .where(drizzle.eq(sessionSchema.messagesTable.sessionId, cleanId))
      .orderBy(drizzle.desc(sessionSchema.messagesTable.seq), drizzle.desc(sessionSchema.messagesTable.id))
      .limit(parsePosLimit(query.limit, 500)).all();
    descRows.reverse();
    return descRows.map((row) => sessionSchema.buildSessionMessage(row));
  }

  /** 读取会话详情：按会话 ID 查询持久化详情与全部历史消息轨迹。 */
  async getSessionDetail(query: SessionDetailQuery): Promise<StoredSessionDetail | undefined> {
    const cleanId = cleanStr(query?.sessionId);
    await this.writeTailBySession.get(cleanId);
    if (!cleanId || this.isDeleted(cleanId)) return undefined;
    const foundRow = this.db.select().from(sessionSchema.sessionsTable)
      .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId)).get();
    if (foundRow === undefined) return undefined;
    const transcript = await this.getSessionMessages({ sessionId: cleanId, limit: query.limit }, true);
    if (this.isDeleted(cleanId)) return undefined;
    return { ...sessionSchema.buildSessionSummary(foundRow), transcript };
  }

  /** 查询机器人聊天流：按复合索引分页读取 bot_messages 并支持 before 游标，按时间升序返回。 */
  async listBotMessages(query: BotMessagesQuery): Promise<BotChatMessage[]> {
    await this.flushInFlightSnapshot();
    const botId = cleanStr(query?.botId);
    if (botId.length === 0) return [];
    const limit = parsePosLimit(query.limit, 200, 500);
    const cursor = this.resolveBeforeCursor(botId, query.before);
    if (cursor !== undefined && !cursor.found) return [];

    const params: unknown[] = [botId];
    let cursorClause = '';
    if (cursor !== undefined) {
      cursorClause = 'AND (bm.created_at < ? OR (bm.created_at = ? AND bm.id < ?))';
      params.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    params.push(limit);

    const sql = `SELECT bm.id, bm.bot_id, bm.session_id, bm.sender, bm.role, bm.channel, bm.content,
bm.created_at, bm.ext_json, s.state AS session_state, s.steps AS session_steps,
s.model AS session_model, s.meta_json AS session_meta_json, s.ext_json AS session_ext_json
FROM bot_messages bm LEFT JOIN sessions s ON bm.session_id = s.id
WHERE bm.bot_id = ? ${cursorClause} ORDER BY bm.created_at DESC, bm.id DESC LIMIT ?`;

    const botRows = this.queryAll(sql, params, '按复合索引分页读取机器人连续聊天流');
    botRows.reverse();
    return botRows.map((row) => sessionSchema.buildBotChatMessage(row)).filter((item) => item.id.length > 0);
  }

  /** 外置中继正式写消息入口：在单事务中同步落盘三表并按天归档，成功后同步内存态。 */
  async recordExternalMessage(input: RecordExternalMessageInput): Promise<RecordExternalMessageResult> {
    if (!recordUtils.isPlainObject(input)) throw new Error('外置消息入参必须为对象');
    if (input.role !== 'user' && input.role !== 'assistant') throw new Error('外置消息 role 必须为 user 或 assistant');
    if (typeof input.text !== 'string') throw new Error('外置消息 text 必须为字符串');

    const nowMs = Date.now();
    let sessionId = cleanStr(input.sessionId);
    if (sessionId.length > 0 && (/[\\/]/u.test(sessionId) || sessionId.includes('..') || sessionId.includes('\0'))) {
      throw new Error(`非法 sessionId：${sessionId}`);
    }
    if (sessionId.length === 0) sessionId = recordUtils.generateId20(new Date(nowMs));

    const rawBotId = cleanStr(input.botId);
    const picked = this.bus.CallFn({
      from: 'session-store', plugin: 'resources', fn: 'pickBot', args: [rawBotId], reason: '外置消息落盘时解析关联机器人基础配置',
    });
    const botId = picked?.id ?? (rawBotId || 'default');
    const botName = picked?.name ?? botId;
    const workspaceId = cleanStr(input.workspaceId) || picked?.workspace || 'default';
    const model = cleanStr(input.model) || picked?.model || 'relay/external';
    const rawChan = cleanStr(input.channel);
    const channel = rawChan.length > 0 && rawChan !== 'api' ? rawChan : 'web';
    const defaultState: SessionState = input.role === 'assistant' ? 'done' : 'running';
    const targetState: SessionState = input.state ?? defaultState;

    if (this.isDeleted(sessionId)) throw new Error('会话已删除');
    let writtenMessageId = '';
    let taskError: unknown;
    await this.enqueueSessionWrite(sessionId, () => {
      try {
        writtenMessageId = this.writeExternalMessage(
          sessionId, botId, botName, workspaceId, channel, model,
          input.role, input.text, targetState, this.allocateNextSeq(sessionId), nowMs,
        );
      } catch (err: unknown) { taskError = err; }
    });
    if (taskError !== undefined) throw toError(taskError);

    const memSession = this.bus.CallFn({
      from: 'session-store', plugin: 'sessions', fn: 'peek', args: [sessionId],
      reason: '外置消息落盘后检查内存缓存并合法同步最新消息与状态',
    });
    if (memSession !== undefined) {
      memSession.applyExternalMessage({ role: input.role, text: input.text, timestamp: nowMs, state: targetState });
      if (!this.disposed && targetState === 'done') {
        vgrMemorySync.scheduleSessionDrawerFlush({ bus: this.bus, session: memSession });
      }
    }
    return { sessionId, messageId: writtenMessageId };
  }

  /** 统一组装机器人或工作区会话地图。 */
  async buildSessionMap(query: BuildSessionMapQuery = {}): Promise<BuiltSessionMapResult> {
    await this.flushInFlightSnapshot();
    return sessionMapHelper.buildSessionMapGraph(this.bus, this.db, query);
  }

  /** 聚合统计全部工作区的会话总数、运行中数量与最近活跃时间戳。 */
  async queryWorkspaceStats(): Promise<Record<string, WorkspaceSessionStat>> {
    await this.flushInFlightSnapshot();
    return sessionMapHelper.queryWorkspaceStatsFromStore(this.bus, this.db);
  }

  /** 查询单场会话所属工作区与运行状态。 */
  getSessionWorkspaceInfo(sessionId: string): Promise<SessionWorkspaceInfo | undefined> {
    return sessionMapHelper.getSessionWorkspaceInfoFromStore({
      bus: this.bus, db: this.db, sessionId,
      waitFlush: async () => { await this.writeTailBySession.get(sessionId); },
    });
  }

  /** 写回 sessions.ext_json 与可选 state 更新并刷新内存缓存。 */
  private commitExtUpdate(sessionId: string, ext: Record<string, unknown>, state?: string): string {
    const tbl = sessionSchema.sessionsTable;
    const nextExtJson = JSON.stringify(ext);
    const patch: { state?: string; extJson: string; updatedAt: number } = {
      extJson: nextExtJson, updatedAt: Date.now(),
    };
    if (state !== undefined) patch.state = state;
    this.db.update(tbl).set(patch).where(drizzle.eq(tbl.id, sessionId)).run();
    recordUtils.setBoundedMap(this.extJsonCache, sessionId, nextExtJson, MAX_STORE_CACHE_ENTRIES);
    return nextExtJson;
  }

  /** 持久化更新指定会话的归档隐藏状态与时间戳。 */
  updateSessionArchiveState(input: UpdateSessionArchiveStateInput): Promise<SetSessionArchivedResult> {
    return this.runSerializedSessionUpdate(input.sessionId, 'session-store 已卸载，无法更新归档状态', (memSession) => {
      const existing = this.loadOrEnsureSessionRow(input.sessionId, memSession);
      const ext = sessionSchema.parseExtJsonObject(existing.extJson);
      ext.archived = input.archived;
      ext.archivedAt = input.archivedAt;
      let nextState = existing.state;
      if ((input.archived && existing.state === 'running') || (!input.archived && existing.state === 'archived')) {
        nextState = 'stopped';
      }
      this.commitExtUpdate(input.sessionId, ext, nextState);
      return { sessionId: input.sessionId, archived: input.archived, archivedAt: input.archivedAt };
    });
  }

  /** 持久化更新指定会话的简短目的标题与来源（auto 绝不覆盖已有 manual 标题）。 */
  updateSessionTitle(input: UpdateSessionTitleInput): Promise<SetSessionTitleResult> {
    return this.runSerializedSessionUpdate(input.sessionId, 'session-store 已卸载，无法更新会话标题', (memSession) => {
      const existing = this.loadOrEnsureSessionRow(input.sessionId, memSession);
      const ext = sessionSchema.parseExtJsonObject(existing.extJson);
      const decision = decideSessionTitle(input, ext);
      if (decision.changed) {
        const { title, titleSource, titleUpdatedAt } = decision.result;
        this.commitExtUpdate(input.sessionId, { ...ext, title, titleSource, titleUpdatedAt });
      }
      return decision.result;
    });
  }

  /** 持久化更新会话地图节点的标题、备注、划掉状态与 AI 坐标。 */
  updateSessionMapMeta(input: UpdateSessionMapMetaInput): Promise<UpdateSessionMapMetaResult> {
    return this.runSerializedSessionUpdate(input.sessionId, 'session-store 已卸载，无法更新会话地图节点信息', (memSession) => {
      const existing = this.loadOrEnsureSessionRow(input.sessionId, memSession);
      const ext = sessionSchema.parseExtJsonObject(existing.extJson);
      const syncExt = (key: string, value: unknown): void => {
        ext[key] = value;
        memSession?.写入扩展数据({ key, value });
      };
      if (typeof input.title === 'string') {
        const cleanTitle = groupRoomUtils.normalizeSessionTitle(input.title);
        syncExt('title', cleanTitle);
        syncExt('titleSource', cleanTitle.length > 0 ? 'manual' : '');
        ext.titleUpdatedAt = cleanTitle.length > 0 ? Date.now() : 0;
      }
      if (typeof input.note === 'string') syncExt('note', input.note.trim().slice(0, 400));
      if (typeof input.struck === 'boolean') {
        syncExt('struck', input.struck);
        if (!input.struck) {
          delete ext.struckReason;
          memSession?.写入扩展数据({ key: 'struckReason', value: undefined });
        }
      }
      if (typeof input.struckReason === 'string' && ext.struck === true) {
        syncExt('struckReason', input.struckReason.trim().slice(0, 120));
      }
      const parsedPos = sessionSchema.parseMapNodePosition(input.aiPosition);
      if (parsedPos !== undefined) syncExt('aiPosition', parsedPos);

      const nextExtJson = this.commitExtUpdate(input.sessionId, ext);
      const merged = sessionSchema.parseSessionExtState({ rawExtJson: nextExtJson, rawState: existing.state });
      return {
        sessionId: input.sessionId, title: merged.title, titleSource: merged.titleSource,
        note: merged.note, struck: merged.struck, struckReason: merged.struckReason, aiPosition: merged.aiPosition,
      };
    });
  }

  /** 物理彻底删除整场会话：驱逐内存态、单事务删三表、清除磁盘归档/切片日志/快照并级联清理 VGR 原文抽屉。 */
  async deleteSession(input: DeleteSessionInput): Promise<DeleteSessionResult> {
    if (!recordUtils.isPlainObject(input) || typeof input.sessionId !== 'string') throw new Error('无效的会话编号');
    const cleanId = input.sessionId.trim();
    if (!recordUtils.SAFE_SESSION_ID_RE.test(cleanId)) throw new Error(`无效的会话编号：${cleanId}`);
    if (this.disposed) throw new Error('session-store 已卸载，无法物理删除会话');

    if (this.deleting.has(cleanId)) {
      throw Object.assign(new Error('正在删除该会话'), { statusCode: 409 });
    }
    this.deleting.add(cleanId);
    try {
      return await this.deleteSessionRecords(cleanId, input);
    } finally {
      this.deleting.delete(cleanId);
    }
  }


  private async deleteSessionRecords(cleanId: string, input: DeleteSessionInput): Promise<DeleteSessionResult> {
    const memEvicted = await this.bus.CallFn({
      from: 'session-store', plugin: 'sessions', fn: 'evict', args: [cleanId],
      reason: '物理删除会话前停止并驱逐内存会话缓存与切片追踪登记',
    });
    await this.writeTailBySession.get(cleanId);
    await this.chatArchive.flush(cleanId);
    this.lastWriteErrorBySession.delete(cleanId);

    let deletedSessions = 0;
    let deletedMessages = 0;
    let deletedBotMessages = 0;
    this.runTx(() => {
      const countOf = (sql: string, reason: string): number => Number(this.queryOne(sql, [cleanId], reason)?.cnt ?? 0);
      deletedSessions = countOf('SELECT COUNT(*) AS cnt FROM sessions WHERE id = ?', '统计 sessions');
      deletedMessages = countOf('SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?', '统计 messages');
      deletedBotMessages = countOf('SELECT COUNT(*) AS cnt FROM bot_messages WHERE session_id = ?', '统计 bot_messages');
      this.runSql('DELETE FROM bot_messages WHERE session_id = ?', [cleanId], '物理删除会话关联的机器人聊天流记录');
      this.runSql('DELETE FROM messages WHERE session_id = ?', [cleanId], '物理删除会话关联的消息流水记录');
      this.runSql('DELETE FROM sessions WHERE id = ?', [cleanId], '物理删除会话主表记录');
    }, '单事务物理删除整场会话三表记录');

    recordUtils.setBoundedMap(this.deletedSessions, cleanId, Date.now() + 60_000, MAX_STORE_CACHE_ENTRIES);
    this.extJsonCache.delete(cleanId);
    this.nextSeqBySession.delete(cleanId);
    this.writeTailBySession.delete(cleanId);

    const removedFiles = input.purgeFiles !== false ? this.purgeSessionDiskArtifacts(cleanId) : 0;
    let removedVgrSources = 0;
    if (input.purgeVgr !== false) {
      removedVgrSources = await vgrMemorySync.purgeSessionFromVgr({ bus: this.bus, sessionId: cleanId });
    }
    const deleted = memEvicted || deletedSessions > 0 || deletedMessages > 0
      || deletedBotMessages > 0 || removedFiles > 0 || removedVgrSources > 0;
    return {
      sessionId: cleanId, deleted, deletedSessions, deletedMessages, deletedBotMessages,
      removedFiles, removedVgrSources,
    };
  }

  /** 物理删除机器人连续聊天流中的单条消息，并尽力同步删除 `messages` 表中对应的单条流水记录。 */
  async deleteBotMessage(input: DeleteBotMessageInput): Promise<DeleteBotMessageResult> {
    if (!recordUtils.isPlainObject(input)) throw new Error('无效的删除消息入参');
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';
    if (botId.length === 0) throw new Error('botId 不能为空');
    if (!recordUtils.SAFE_SESSION_ID_RE.test(messageId)) throw new Error(`无效的消息编号：${messageId}`);
    if (this.disposed) throw new Error('session-store 已卸载，无法删除聊天消息');

    await this.flushInFlightSnapshot();
    let sessionId = '';
    let deleted = false;
    let deletedMessages = 0;
    this.runTx(() => {
      const row = this.queryOne(
        'SELECT id, session_id, role, content, created_at FROM bot_messages WHERE id = ? AND bot_id = ? LIMIT 1',
        [messageId, botId], '定位待删除的机器人聊天流消息行',
      );
      if (row === undefined) return;
      sessionId = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      const role = recordUtils.readStringField({ record: row, keys: ['role'] });
      const content = typeof row.content === 'string' ? row.content : '';
      const createdAt = typeof row.created_at === 'number' ? row.created_at : 0;
      this.runSql('DELETE FROM bot_messages WHERE id = ? AND bot_id = ?', [messageId, botId], '删除 bot_messages 消息');
      deleted = true;
      if (sessionId.length === 0 || role.length === 0) return;
      const msgSql = 'SELECT id FROM messages WHERE session_id = ? AND role = ? AND timestamp = ? AND text = ? '
        + 'ORDER BY id DESC LIMIT 1';
      const msgRowId = this.queryOne(msgSql, [sessionId, role, createdAt, content], '匹配 messages 表对应流水记录')?.id;
      if (msgRowId !== undefined && msgRowId !== null) {
        this.runSql('DELETE FROM messages WHERE id = ?', [msgRowId], '同步物理删除 messages 表中对应的单条消息行');
        deletedMessages = 1;
      }
    }, '单事务物理删除机器人聊天流单条消息');
    return { botId, messageId, sessionId, deleted, deletedMessages };
  }

  /** 清理指定会话在 `<dataDir>/channels/` 与 `<logDir>/` 下的归档 Markdown、切片日志与载荷快照文件。 */
  private purgeSessionDiskArtifacts(sessionId: string): number {
    let removed = 0;
    const safeUnlink = (targetPath: string, allowedRoot: string): void => {
      const absRoot = path.resolve(allowedRoot);
      const absTarget = path.resolve(targetPath);
      if (!absTarget.startsWith(`${absRoot}${path.sep}`)) return;
      try {
        if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
          fs.rmSync(absTarget, { force: true });
          removed += 1;
        }
      } catch { /* 忽略并发清理失败 */ }
    };
    const suffix = `_${sessionId}.md`;
    const prefix = `${sessionId}_`;
    const marker = `· 会话 ${sessionId}`;

    // 1. 清理渠道归档，保留同日其他会话
    try {
      const channelsRoot = this.bus.CallFn({
        from: 'session-store', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
        reason: '定位 channels 归档根目录清理目标会话文件',
      });
      const cleanSharedArchive = (file: string): void => {
        try {
          const text = fs.readFileSync(file, 'utf8');
          if (!text.includes(marker)) return;
          const kept = text.split(/(?=^### )/gmu)
            .filter((sec) => !sec.startsWith('### ') || !sec.split('\n', 1)[0]?.includes(marker));
          const nextText = kept.join('').replace(/\n{3,}/gu, '\n\n').trim();
          if (nextText.length === 0 || /^# [^\n]+$/u.test(nextText)) { safeUnlink(file, channelsRoot); return; }
          fs.writeFileSync(file, `${nextText}\n`, 'utf8');
          removed += 1;
        } catch { /* 单份归档不可读时继续 */ }
      };
      const cleanChannelDir = (chanDir: string): void => {
        for (const dayDir of listChildDirs(chanDir)) {
          for (const name of listChildFiles(dayDir)) {
            const file = path.join(dayDir, name);
            if (name.endsWith(suffix)) safeUnlink(file, channelsRoot);
            else if (name === 'chat.md') cleanSharedArchive(file);
          }
        }
      };
      for (const chanDir of listChildDirs(channelsRoot)) cleanChannelDir(chanDir);
    } catch { /* 忽略 channels 目录遍历异常 */ }

    // 2. 清理会话日志、轨迹与快照
    const logDir = this.bus.trace.logDirPath;
    if (logDir.length === 0 || !fs.existsSync(logDir)) return removed;
    const sessionsDir = path.join(logDir, 'sessions');
    safeUnlink(path.join(sessionsDir, `${sessionId}.log`), logDir);
    safeUnlink(path.join(sessionsDir, `${sessionId}.trace.jsonl`), logDir);
    const unlinkPrefixIn = (dir: string): void => {
      for (const name of listChildFiles(dir)) { if (name.startsWith(prefix)) safeUnlink(path.join(dir, name), logDir); }
    };
    for (const dayDir of listChildDirs(sessionsDir)) {
      for (const name of listChildFiles(dayDir)) {
        if (name.endsWith(suffix)) safeUnlink(path.join(dayDir, name), logDir);
      }
      unlinkPrefixIn(path.join(dayDir, 'prompts'));
    }
    for (const dayDir of listChildDirs(path.join(logDir, 'payloads'))) unlinkPrefixIn(dayDir);
    return removed;
  }


  // ======================================= 内部事务落盘、扩展缓存、老库迁移与串行写队列 =======================================

  /** 同步 sessions 主表行（命中内存 extJsonCache 跳过多余写前 SELECT）。 */
  private saveSessionRow(session: SessionInstance): void {
    const nowMs = Date.now();
    const row = session.row;
    const meta = row.meta;
    const botId = sessionSchema.读取扩展文本({ meta, key: 'botId', fallback: 'default' });
    const botName = sessionSchema.读取扩展文本({ meta, key: 'botName', fallback: botId });
    const workspaceId = session.getWorkspaceId() || 'default';
    const workspace = sessionSchema.读取扩展文本({ meta, key: 'workspace', fallback: workspaceId });
    const customerKey = sessionSchema.读取扩展文本({ meta, key: 'customerKey', fallback: '' });
    const channel = sessionSchema.读取扩展文本({ meta, key: 'channel', fallback: 'app' });
    const handledBotIds = JSON.stringify(row.handledBotIds);
    const metaJson = serializeCleanSessionMeta(meta);
    const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: meta.thinkingEffort });

    let existingExt = this.extJsonCache.get(row.id);
    if (existingExt === undefined) {
      const tbl = sessionSchema.sessionsTable;
      existingExt = this.db.select({ extJson: tbl.extJson }).from(tbl).where(drizzle.eq(tbl.id, row.id)).get()?.extJson;
    }
    let finalExtJson: string;
    if (existingExt !== undefined) {
      const merged = sessionSchema.parseExtJsonObject(existingExt);
      if (Object.hasOwn(meta, 'thinkingEffort') || typeof merged.thinkingEffort !== 'string') {
        merged.thinkingEffort = thinkingEffort;
      }
      finalExtJson = JSON.stringify(merged);
    } else {
      const initExt: Record<string, unknown> = { thinkingEffort };
      if (row.archived === true || meta.archived === true) initExt.archived = true;
      if (typeof meta.archivedAt === 'number' && Number.isFinite(meta.archivedAt) && meta.archivedAt > 0) {
        initExt.archivedAt = meta.archivedAt;
      }
      if (typeof meta.title === 'string') {
        if (meta.titleSource === 'auto') initExt.title = groupRoomUtils.clampTopicTitleNoPunct(meta.title);
        else initExt.title = groupRoomUtils.normalizeSessionTitle(meta.title);
      }
      if (meta.titleSource === 'auto' || meta.titleSource === 'manual') initExt.titleSource = meta.titleSource;
      finalExtJson = JSON.stringify(initExt);
    }

    const commonSet = {
      botId, botName, originBotId: row.originBotId, currentBotId: row.currentBotId, handledBotIds,
      workspace, workspaceId, customerKey, model: row.model, state: row.state, steps: row.steps, reply: row.reply,
      metaJson, extJson: finalExtJson, updatedAt: nowMs,
    };
    this.db.insert(sessionSchema.sessionsTable)
      .values({ id: row.id, kind: row.kind, channel, createdAt: nowMs, ...commonSet })
      .onConflictDoUpdate({ target: sessionSchema.sessionsTable.id, set: commonSet })
      .run();
    recordUtils.setBoundedMap(this.extJsonCache, row.id, finalExtJson, MAX_STORE_CACHE_ENTRIES);
  }

  /** 在单个 SQLite 原子事务内同步写入 sessions + messages + bot_messages，再触发按天归档。 */
  private writeSessionAndMessage(session: SessionInstance, message: SessionMessage, seq: number): void {
    const meta = session.row.meta;
    const botId = sessionSchema.读取扩展文本({ meta, key: 'botId', fallback: 'default' });
    const rawChannel = sessionSchema.读取扩展文本({ meta, key: 'channel', fallback: 'web' });
    const channel = sessionSchema.normalizeBotChannel(rawChannel);
    const isSilent = isSilentAuditSession(rawChannel, meta);
    const metaSender = sessionSchema.读取扩展文本({ meta, key: 'sender', fallback: '' });
    const sender = message.role === 'user' ? (metaSender || 'user') : String(message.role);
    const messageId = recordUtils.generateId20(new Date(message.timestamp));
    let toolCallsJson = '';
    if (message.toolCalls && message.toolCalls.length > 0) toolCallsJson = JSON.stringify(message.toolCalls);

    this.runTx(() => {
      this.saveSessionRow(session);
      this.db.insert(sessionSchema.messagesTable).values({
        id: messageId, sessionId: session.row.id, seq, role: message.role, text: message.text,
        toolCallsJson, toolCallId: message.toolCallId ?? '', isError: message.isError === true ? 1 : 0,
        timestamp: message.timestamp,
      }).run();
      if (!isSilent) {
        this.db.insert(sessionSchema.botMessagesTable).values({
          id: messageId, botId, sessionId: session.row.id, sender, role: message.role, channel,
          content: message.text, createdAt: message.timestamp, extJson: sessionSchema.buildMessageExtJson(message),
        }).run();
      }
    }, '单事务原子落盘 sessions / messages / bot_messages 消除多次 fsync');

    if (!isSilent) groupRoomUtils.notifyChatMessageCreated({ botId });
    this.chatArchive.archiveMessage({
      botId, sessionId: session.row.id, channel: isSilent ? 'scheduler' : rawChannel,
      workspaceId: session.getWorkspaceId(), silent: isSilent, message,
    });
  }

  /** 在单个 SQLite 原子事务内落盘外置中继消息三表记录并追加按天归档。 */
  private writeExternalMessage(
    sessionId: string, botId: string, botName: string, workspaceId: string, channel: string,
    model: string, role: 'user' | 'assistant', text: string, targetState: SessionState, seq: number, nowMs: number,
  ): string {
    const tbl = sessionSchema.sessionsTable;
    const metaJson = JSON.stringify({ botId, botName, workspace: workspaceId, workspaceId, channel, relay: true });
    const messageId = recordUtils.generateId20(new Date(nowMs));
    const normalizedChannel = sessionSchema.normalizeBotChannel(channel);

    this.runTx(() => {
      const initialReply = role === 'assistant' ? text : '';
      this.db.insert(tbl).values({
        id: sessionId, botId, botName, originBotId: botId, currentBotId: botId,
        handledBotIds: JSON.stringify([botId]), workspace: workspaceId, workspaceId, kind: 'front',
        channel, model, state: targetState, steps: 0, reply: initialReply,
        metaJson, createdAt: nowMs, updatedAt: nowMs,
      }).onConflictDoNothing({ target: tbl.id }).run();
      const patch: { state: SessionState; updatedAt: number; reply?: string } = {
        state: targetState, updatedAt: nowMs,
      };
      if (role === 'assistant') patch.reply = text;
      this.db.update(tbl).set(patch).where(drizzle.eq(tbl.id, sessionId)).run();
      this.db.insert(sessionSchema.messagesTable).values({
        id: messageId, sessionId, seq, role, text, toolCallsJson: '', toolCallId: '', isError: 0, timestamp: nowMs,
      }).run();
      this.db.insert(sessionSchema.botMessagesTable).values({
        id: messageId, botId, sessionId, sender: role, role, channel: normalizedChannel,
        content: text, createdAt: nowMs, extJson: '{}',
      }).run();
    }, '单事务原子落盘外置中继消息三表记录');

    groupRoomUtils.notifyChatMessageCreated({ botId });
    this.chatArchive.archiveMessage({
      botId, sessionId, channel: normalizedChannel, message: { role, text, timestamp: nowMs },
    });
    return messageId;
  }

  /** 读取既有 `sessions` 表行；若内存会话尚未首次落库则自动先行补写。 */
  private loadOrEnsureSessionRow(
    sessionId: string,
    memSession?: SessionInstance,
  ): typeof sessionSchema.sessionsTable.$inferSelect {
    const tbl = sessionSchema.sessionsTable;
    let row = this.db.select().from(tbl).where(drizzle.eq(tbl.id, sessionId)).get();
    if (row === undefined && memSession !== undefined) {
      this.saveSessionRow(memSession);
      row = this.db.select().from(tbl).where(drizzle.eq(tbl.id, sessionId)).get();
    }
    if (row === undefined) throw new Error(`会话不存在：${sessionId}`);
    return row;
  }

  /** 在单会话串行写队列中执行扩展状态更新，并透传同步异常。 */
  private async runSerializedSessionUpdate<T>(
    sessionId: string,
    disposedError: string,
    execute: (memSession: SessionInstance | undefined) => T,
  ): Promise<T> {
    if (this.disposed) throw new Error(disposedError);
    let outcome: T | undefined;
    let taskError: unknown;
    await this.enqueueSessionWrite(sessionId, () => {
      try {
        const memSession = this.bus.CallFn({
          from: 'session-store', plugin: 'sessions', fn: 'peek', args: [sessionId],
          reason: '按需同步尚未首次落盘的内存会话主行后再更新扩展状态',
        });
        outcome = execute(memSession);
      } catch (err: unknown) { taskError = err; }
    });
    if (taskError !== undefined) throw toError(taskError);
    if (outcome === undefined) throw new Error(`会话不存在：${sessionId}`);
    return outcome;
  }

  /** 按 rowid 游标分批事务执行历史老库回填任务。 */
  private runRowidBackfill(
    fetchSql: string, queryReason: string, txReason: string, onRow: (row: Record<string, unknown>) => void,
  ): void {
    let cursorRowid = 0;
    for (;;) {
      const rows = this.queryAll(fetchSql, [cursorRowid, BACKFILL_BATCH_SIZE], queryReason);
      if (rows.length === 0) break;
      this.runTx(() => {
        for (const row of rows) {
          const rid = Number(row.rid);
          if (Number.isFinite(rid) && rid > cursorRowid) cursorRowid = rid;
          onRow(row);
        }
      }, txReason);
      if (rows.length < BACKFILL_BATCH_SIZE) break;
    }
  }

  /** 解析聊天流向前翻页 `before` 游标（兼容 `timestamp:id`、消息 ID 与纯时间戳三种格式）。 */
  private resolveBeforeCursor(botId: string, before?: string) {
    if (typeof before !== 'string' || before.trim().length === 0) return undefined;
    const clean = before.trim();
    const composite = /^(\d{10,16}):(.+)$/u.exec(clean);
    if (composite !== null) {
      const ts = Number(composite[1]);
      if (Number.isFinite(ts) && composite[2] && composite[2].length > 0) {
        return { found: true, createdAt: ts, id: composite[2] };
      }
    }
    const anchor = this.queryOne(
      'SELECT created_at, id FROM bot_messages WHERE id = ? AND bot_id = ? LIMIT 1',
      [clean, botId], '按消息 ID 解析机器人聊天流向前翻页游标边界',
    );
    if (anchor !== undefined) {
      const ts = Number(anchor.created_at);
      const id = recordUtils.readStringField({ record: anchor, keys: ['id'] });
      if (Number.isFinite(ts) && id.length > 0) return { found: true, createdAt: ts, id };
    }
    if (/^\d{10,15}$/u.test(clean)) return { found: true, createdAt: Number(clean), id: '\uffff' };
    return { found: false, createdAt: 0, id: '' };
  }

  /** 启动在线兼容迁移：为老库 `sessions` 自动补齐多 Bot 与 `workspace_id` 列并分批回填。 */
  private ensureLegacySessionSchema(): void {
    const colRows = this.queryAll('PRAGMA table_info("sessions");', undefined, '启动自检 sessions 表结构');
    const existingCols = new Set<string>();
    for (const r of colRows) { if (typeof r.name === 'string' && r.name.length > 0) existingCols.add(r.name); }
    for (const spec of SESSION_LEGACY_COLUMNS) {
      if (!existingCols.has(spec.column)) {
        const sql = `ALTER TABLE "sessions" ADD COLUMN ${spec.column} ${spec.suffix};`;
        this.runSql(sql, undefined, `在线补齐 ${spec.column} 列`);
      }
    }
    const messageCols = this.queryAll('PRAGMA table_info("messages");', undefined, '启动自检历史消息表结构');
    if (!messageCols.some((row) => row.name === 'ext_json')) {
      this.runSql("ALTER TABLE messages ADD COLUMN ext_json TEXT NOT NULL DEFAULT '{}';",
        undefined, '在线补齐历史消息扩展列');
    }
    this.runSql(
      'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);',
      undefined, '确保 workspace_id 索引',
    );
    this.runSql(
      'CREATE INDEX IF NOT EXISTS idx_sessions_ws_customer ON sessions (workspace_id, customer_key, id DESC);',
      undefined, '确保客户索引',
    );

    this.backfillLegacyCustomerKeys();
    const probe = this.queryOne(
      "SELECT 1 AS hit FROM sessions WHERE workspace_id = '' LIMIT 1;", undefined, '检查未回填 workspace_id 历史行',
    );
    if (probe === undefined) return;
    const legacySql = "SELECT rowid AS rid, id, workspace, workspace_id, meta_json FROM sessions "
      + "WHERE workspace_id = '' AND rowid > ? ORDER BY rowid ASC LIMIT ?";
    this.runRowidBackfill(legacySql, '一次性分批回填老库 sessions.workspace_id 工作区关联字段', '批量事务回填历史空 workspace_id', (row) => {
      const sid = recordUtils.readStringField({ record: row, keys: ['id'] });
      if (sid.length === 0) return;
      const resolvedWs = sessionMapHelper.resolveSessionRowWorkspaceId(row) || 'default';
      this.runSql('UPDATE sessions SET workspace_id = ? WHERE id = ?', [resolvedWs, sid], '回填历史会话 workspace_id');
    });
  }

  /** 启动一次性回填：将仅存在于旧 `messages` 表的历史非静默消息同步至 `bot_messages`。 */
  private backfillUnmigratedMessages(): void {
    const missing = this.queryOne(
      "SELECT 1 AS hit FROM messages m INNER JOIN sessions s ON m.session_id = s.id "
        + "WHERE s.channel != 'scheduler' AND NOT EXISTS (SELECT 1 FROM bot_messages bm WHERE bm.id = m.id) LIMIT 1",
      undefined, '启动检测是否需从旧 messages 表回填至 bot_messages',
    );
    if (missing === undefined) return;
    const fetchSql = `SELECT m.rowid AS rid, m.id, s.bot_id, m.session_id, m.role, s.channel, m.text,
m.timestamp, m.tool_calls_json, m.tool_call_id, m.is_error, s.meta_json
FROM messages m INNER JOIN sessions s ON m.session_id = s.id
WHERE m.rowid > ? AND s.channel != 'scheduler'
AND NOT EXISTS (SELECT 1 FROM bot_messages bm WHERE bm.id = m.id) ORDER BY m.rowid ASC LIMIT ?`;
    this.runRowidBackfill(fetchSql, '分批回填历史消息至 bot_messages', '批量事务回填历史消息至 bot_messages', (row) => {
      const id = recordUtils.readStringField({ record: row, keys: ['id'] });
      if (id.length === 0 || isSilentAuditSession(row.channel, sessionSchema.parseExtJsonObject(row.meta_json))) return;
      const parsed = sessionSchema.buildBotChatMessage({
        ...row, sender: row.role, content: row.text, created_at: row.timestamp,
      });
      let msgRole: 'user' | 'assistant' | 'toolResult' = 'user';
      if (parsed.role === 'assistant' || parsed.role === 'toolResult') msgRole = parsed.role;
      const extJson = sessionSchema.buildMessageExtJson({
        role: msgRole, text: parsed.content, toolCalls: parsed.toolCalls,
        toolCallId: parsed.toolCallId, isError: parsed.isError, timestamp: parsed.createdAt,
      });
      this.db.insert(sessionSchema.botMessagesTable).values({
        id, botId: parsed.botId, sessionId: parsed.sessionId, sender: parsed.sender, role: parsed.role,
        channel: parsed.channel, content: parsed.content, createdAt: parsed.createdAt, extJson,
      }).onConflictDoNothing({ target: sessionSchema.botMessagesTable.id }).run();
    });
  }

  /** 为指定会话分配单调递增消息序号 `seq`（首次从库中 `MAX(seq)` 恢复后常驻内存）。 */
  private allocateNextSeq(sessionId: string): number {
    const cachedNext = this.nextSeqBySession.get(sessionId);
    if (cachedNext !== undefined) {
      recordUtils.setBoundedMap(this.nextSeqBySession, sessionId, cachedNext + 1, MAX_STORE_CACHE_ENTRIES);
      return cachedNext;
    }
    const maxRow = this.db.select({ maxSeq: drizzle.max(sessionSchema.messagesTable.seq) })
      .from(sessionSchema.messagesTable).where(drizzle.eq(sessionSchema.messagesTable.sessionId, sessionId)).get();
    let baseSeq = 0;
    if (maxRow?.maxSeq !== null && maxRow?.maxSeq !== undefined && Number.isFinite(Number(maxRow.maxSeq))) {
      baseSeq = Number(maxRow.maxSeq);
    }
    const nextSeq = baseSeq + 1;
    recordUtils.setBoundedMap(this.nextSeqBySession, sessionId, nextSeq + 1, MAX_STORE_CACHE_ENTRIES);
    return nextSeq;
  }

  /** 启动一次性回填历史老库中仅存于 meta_json 的 customerKey 至独立索引列 customer_key。 */
  private backfillLegacyCustomerKeys(): void {
    const rows = this.queryAll(
      "SELECT id, meta_json FROM sessions WHERE customer_key = '' AND meta_json LIKE '%customerKey%' LIMIT 2000",
      undefined, '一次性回填历史外部客户会话的 customer_key 索引列',
    );
    if (rows.length === 0) return;
    this.runTx(() => {
      for (const row of rows) {
        const sid = recordUtils.readStringField({ record: row, keys: ['id'] });
        const ck = sessionSchema.读取扩展文本({
          meta: sessionSchema.parseExtJsonObject(row.meta_json), key: 'customerKey', fallback: '',
        });
        if (sid.length > 0 && ck.length > 0) {
          this.runSql('UPDATE sessions SET customer_key = ? WHERE id = ?', [ck, sid], '回填历史会话 customer_key');
        }
      }
    }, '事务批量回填历史 customer_key');
  }

  private isDeleted(sessionId: string): boolean {
    if (this.deleting.has(sessionId)) return true;
    const expires = this.deletedSessions.get(sessionId);
    if (expires === undefined) return false;
    if (expires > Date.now()) return true;
    this.deletedSessions.delete(sessionId);
    return false;
  }

  /** 将单个会话持久化任务串行压入该会话的写盘队尾，并登记至在途集合供读前屏障等待。 */
  private enqueueSessionWrite(sessionId: string, taskFn: () => void): Promise<void> {
    if (this.disposed || this.isDeleted(sessionId)) return Promise.resolve();
    const prev = this.writeTailBySession.get(sessionId) ?? Promise.resolve();
    const nextTask = prev.then(() => taskFn()).catch((err: unknown) => {
      this.lastWriteErrorBySession.set(sessionId, toError(err));
      console.error(`[session-store] 持久化写入失败（${sessionId}）：${recordUtils.getErrorMessage(err)}`);
    });
    this.writeTailBySession.set(sessionId, nextTask);
    this.inFlightWrites.add(nextTask);
    void nextTask.finally(() => {
      this.inFlightWrites.delete(nextTask);
      if (this.writeTailBySession.get(sessionId) === nextTask) this.writeTailBySession.delete(sessionId);
    });
    return nextTask;
  }

  /** 等待当前已入队的全部在途写入落盘（读前快照一致性屏障）。 */
  private async flushInFlightSnapshot(): Promise<void> {
    if (this.inFlightWrites.size > 0) await Promise.allSettled([...this.inFlightWrites]);
  }

  /** 停机卸载前循环排空全部持久化任务与按天聊天归档。 */
  private async flushAllWrites(): Promise<void> {
    while (this.inFlightWrites.size > 0) await Promise.allSettled([...this.inFlightWrites]);
    await this.chatArchive.flush();
  }
}
