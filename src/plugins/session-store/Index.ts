/**
 * 积木 AI 默认会话持久化插件（Cordis Service: `sessionStore`，插件名 `session-store`，v0.8.106）：
 * 1. 核心职责：独占托管 `sessions` / `messages` / `bot_messages` 三张表的 Drizzle 读写、聊天流分页、
 *    外置中继三表同步落盘、按天可读 Markdown 归档及会话地图/工作区统计查询；
 * 2. 性能与一致性：单源注册 Drizzle 表 + `store.transaction` 原子事务消除多次 fsync + 内存 `extJsonCache`
 *    消除高频写前 SELECT + 按会话串行写队列与读前快照屏障（`flushSnapshot`）；
 * 3. 核心导出：`SessionStore` 服务类（暴露 12 个正式领域查询与持久化更新方法）；
 * 4. 上下游协作：依赖 `store`、`sessions`、`resources`，内部委托 `Schema.ts`、`SessionMapHelper.ts` 与 `ChatArchive.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import type * as busService from '../../Bus.ts';
import type {
  BotChatMessage,
  BotMessagesQuery,
  BuildSessionMapQuery,
  BuiltSessionMapResult,
  DeleteBotMessageInput,
  DeleteBotMessageResult,
  DeleteSessionInput,
  DeleteSessionResult,
  FindCustomerSessionQuery,
  ModuleManifest,
  RecordExternalMessageInput,
  RecordExternalMessageResult,
  SessionDetailQuery,
  SessionInstance,
  SessionListQuery,
  SessionMessage,
  SessionMessagesQuery,
  SessionState,
  SessionTitleSource,
  SessionWorkspaceInfo,
  SetSessionArchivedResult,
  SetSessionTitleResult,
  StoredSessionDetail,
  StoredSessionSummary,
  UpdateSessionArchiveStateInput,
  UpdateSessionMapMetaInput,
  UpdateSessionMapMetaResult,
  UpdateSessionTitleInput,
  WorkspaceSessionStat,
} from '../../types/Types.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import * as botChatArchive from './ChatArchive.ts';
import * as sessionSchema from './Schema.ts';
import * as sessionMapHelper from './SessionMapHelper.ts';

//==========================================================
// 一、迁移批大小常量与会话持久化服务类（SessionStore）
//==========================================================

/** 启动兼容迁移与历史消息回填的每批处理行数上限。 */
const BACKFILL_BATCH_SIZE = 500;
/** 会话简短目的标题落库最大保留字符数。 */
const MAX_TITLE_CHARS = 30;
/** 旧库在线兼容迁移需自动补齐的 `sessions` 扩展列清单。 */
const SESSION_LEGACY_COLUMNS = [
  { column: 'origin_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'current_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'handled_bot_ids', suffix: "TEXT NOT NULL DEFAULT '[]'" },
  { column: 'workspace_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'customer_key', suffix: "TEXT NOT NULL DEFAULT ''" },
] as const;
/** 内存映射表最大缓存条目上限（超出淘汰最老项防长期运行内存增长）。 */
const MAX_STORE_CACHE_ENTRIES = 2000;
/** 禁止落盘至 sessions.meta_json 的外部单轮瞬态键集合。 */
const TRANSIENT_EXTERNAL_META_KEYS = new Set([
  'externalTurnActive', 'externalDelivered', 'externalDeliveredText', 'externalTurnSteps', 'externalMaxTurnSteps',
]);

/** 有界写入内存 Map，超过上限时按插入顺序淘汰最老条目。 */
function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_STORE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (typeof oldest === 'string') cache.delete(oldest);
  }
}

/** 剥离禁止落盘的外部瞬态键后再序列化 sessions.meta_json。 */
function serializeCleanSessionMeta(rawMeta: Record<string, unknown>): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    if (!TRANSIENT_EXTERNAL_META_KEYS.has(k)) clean[k] = v;
  }
  return JSON.stringify(clean);
}

/** Cordis 会话持久化服务：独占 `sessions` / `messages` / `bot_messages` 三表读写并对外暴露正式领域查询接口。 */
export class SessionStore extends cordis.Service {
  /** 声明前置依赖 `store`、`sessions` 与 `resources`。 */
  static inject = ['store', 'sessions', 'resources'];

  /** 插件自声明能力清单：监听消息与状态迁移事件，暴露 12 个持久化与地图查询方法。 */
  static manifest: ModuleManifest = {
    name: 'session-store',
    serviceKey: 'sessionStore',
    summary: '独占托管 sessions/messages/bot_messages 三表读写、外置消息落盘、地图组装与按天归档',
    inject: ['store', 'sessions', 'resources'],
    emits: [],
    listens: [
      { event: 'session/new-message', handler: '保存新增消息', description: '增量写入新消息、机器人聊天流与按天归档' },
      { event: 'session/change', handler: '保存会话状态', description: '同步会话状态迁移至数据库' },
    ],
    exports: [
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

  /** 强类型总线门面引用。 */
  private readonly bus: busService.Bus;
  /** 共享 Drizzle SQLite 数据库连接实例。 */
  private readonly db: BunSQLiteDatabase;
  /** 全渠道按天可读聊天归档器。 */
  private readonly chatArchive: botChatArchive.BotChatArchive;
  /** 按会话 ID 维护的串行持久化尾节点队列（保证单会话写序严格有序）。 */
  private readonly writeTailBySession = new Map<string, Promise<void>>();
  /** 当前所有在途异步持久化任务集合（供读前快照屏障等待）。 */
  private readonly inFlightWrites = new Set<Promise<void>>();
  /** 按会话 ID 缓存的下一个消息自增 `seq` 序号。 */
  private readonly nextSeqBySession = new Map<string, number>();
  /** 按会话 ID 缓存的 `sessions.ext_json` 文本（免除每条消息写前 SELECT）。 */
  private readonly extJsonCache = new Map<string, string>();
  /** 最近一次持久化写入错误（供 `flushSnapshot` 在关键提交前校验落盘结果）。 */
  private lastWriteError: Error | undefined;
  /** 运行期惰性探测的 `sessions.ext_json` 列存在标记。 */
  private hasExtJsonCol: boolean | undefined;
  /** 插件卸载停机状态标记。 */
  private disposed = false;

  /** 初始化会话持久化插件：单源注册三张 Drizzle 表、兼容老库补列、历史回填并挂载事件监听。 */
  constructor(ctx: cordis.Context, config: { readonly bus: busService.Bus /** 总线实例 */ }) {
    // 1. 注册 Drizzle 三张核心表并完成旧库列补齐
    super(ctx, 'sessionStore');
    this.bus = config.bus;
    const { sessionsTable, messagesTable, botMessagesTable, SESSION_INDEXES_SQL } = sessionSchema;
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'session-store', table: sessionsTable, indexes: [SESSION_INDEXES_SQL[0]] }],
      reason: '初始化：按 Drizzle Schema 单源注册 sessions 主数据表',
    });
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'session-store', table: messagesTable, indexes: [SESSION_INDEXES_SQL[1]] }],
      reason: '初始化：按 Drizzle Schema 单源注册 messages 消息流水表',
    });
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'session-store', table: botMessagesTable, indexes: [SESSION_INDEXES_SQL[2]] }],
      reason: '初始化：按 Drizzle Schema 单源注册 bot_messages 机器人统一聊天消息表',
    });

    this.ensureLegacySessionSchema();


    // 2. 初始化按天归档器与共享 Drizzle 实例，收敛残留 running 状态并回填旧消息
    const channelsRootDir = this.bus.CallFn({
      from: 'session-store', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
      reason: '初始化：确保全渠道平铺聊天归档根目录 channels 存在',
    });
    this.chatArchive = new botChatArchive.BotChatArchive({ rootDir: channelsRootDir });
    this.db = this.bus.ReadVal({
      from: 'session-store', plugin: 'store', key: 'db', reason: '初始化：获取共享 Drizzle ORM 实例进行强类型会话落盘与查询',
    });

    // 收敛上次进程异常退出残留的 running 状态，防止前端刷新后永久挂起。
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'runSql',
      args: [{
        sql: "UPDATE sessions SET state = 'stopped', "
          + "reply = CASE WHEN reply = '' THEN '上次服务重启前未完成' ELSE reply END WHERE state = 'running'",
      }],
      reason: '初始化：收敛历史遗留 running 会话为 stopped 防止前端永久挂起',
    });
    this.backfillUnmigratedMessages();


    // 3. 挂载会话消息与状态变更总线监听，并注册停机刷盘清理钩子
    this.bus.On({
      module: 'session-store', event: 'session/new-message', handlerName: '保存新增消息',
      reason: '会话追加消息时自动通过 Drizzle 事务持久化到 SQLite',
      handler: (payload) => {
        const sessionId = payload.session.row.id;
        void this.enqueueSessionWrite(sessionId, () => {
          const nextSeq = this.allocateNextSeq(sessionId);
          this.writeSessionAndMessage(payload.session, payload.message, nextSeq);
        });
        return sessionSchema.formatMessageWriteSummary(payload.message);
      },
    });
    this.bus.On({
      module: 'session-store', event: 'session/change', handlerName: '保存会话状态',
      reason: '会话状态切换时自动同步最新状态、步数与回复到 SQLite，收敛时无感落盘原文抽屉至 VGR',
      handler: (payload) => {
        void this.enqueueSessionWrite(payload.session.row.id, () => {
          this.saveSessionRow(payload.session);
        });
        if (!this.disposed && (payload.session.row.state === 'done' || payload.session.row.state === 'stopped')) {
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

  /** 读前快照屏障：等待当前读取前既有的写批次与聊天归档落盘完成（写入失败时抛出异常）。 */
  async flushSnapshot(): Promise<void> {
    await this.flushInFlightSnapshot();
    await this.chatArchive.flush();
    if (this.lastWriteError !== undefined) {
      const err = this.lastWriteError;
      this.lastWriteError = undefined;
      throw err;
    }
  }

  /** 列出最近会话：按 20 位时间有序编号倒序列出最近会话摘要（默认最多 100 条）。 */
  async listRecentSessions(query: SessionListQuery = {}): Promise<StoredSessionSummary[]> {
    await this.flushInFlightSnapshot();
    const hasLimit = query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0;
    const maxRows = hasLimit ? Math.min(query.limit, 500) : 100;
    const includeArchived = query.includeArchived === true;
    const cleanBotId = typeof query.botId === 'string' ? query.botId.trim() : '';

    const baseQ = this.db.select().from(sessionSchema.sessionsTable);
    let filtered = baseQ;
    if (cleanBotId.length > 0) {
      filtered = baseQ.where(drizzle.eq(sessionSchema.sessionsTable.botId, cleanBotId)) as typeof baseQ;
    }
    const ordered = filtered.orderBy(drizzle.desc(sessionSchema.sessionsTable.id));
    const rows = includeArchived ? ordered.limit(maxRows).all() : ordered.all();

    const result: StoredSessionSummary[] = [];
    for (const row of rows) {
      const summary = sessionSchema.buildSessionSummary(row);
      if (!includeArchived && summary.archived === true) continue;
      result.push(summary);
      if (result.length >= maxRows) break;
    }
    return result;
  }

  /** 按工作区与客户唯一键走复合索引查找最近一条未归档的持久化会话编号（消除 200 条失忆上限）。 */
  async findActiveCustomerSession(query: FindCustomerSessionQuery): Promise<string | undefined> {
    await this.flushInFlightSnapshot();
    const wsId = typeof query?.workspaceId === 'string' ? query.workspaceId.trim() : '';
    const custKey = typeof query?.customerKey === 'string' ? query.customerKey.trim() : '';
    if (wsId.length === 0 || custKey.length === 0) return undefined;
    const tbl = sessionSchema.sessionsTable;
    const rows = this.db.select().from(tbl)
      .where(drizzle.and(
        drizzle.eq(tbl.workspaceId, wsId),
        drizzle.eq(tbl.customerKey, custKey),
        drizzle.ne(tbl.state, 'archived'),
      ))
      .orderBy(drizzle.desc(tbl.id))
      .limit(10).all();
    for (const row of rows) {
      const summary = sessionSchema.buildSessionSummary(row);
      if (summary.archived !== true) return row.id;
    }
    return undefined;
  }

  /** 读取会话消息：按时间与序号正序读取指定会话的持久化消息列表。 */
  async getSessionMessages(query: SessionMessagesQuery, skipFlush = false): Promise<SessionMessage[]> {
    if (!skipFlush) await this.flushInFlightSnapshot();
    const cleanId = typeof query?.sessionId === 'string' ? query.sessionId.trim() : '';
    if (cleanId.length === 0) return [];
    const hasLimit = query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0;
    const maxRows = hasLimit ? query.limit : 500;

    const descRows = this.db.select().from(sessionSchema.messagesTable)
      .where(drizzle.eq(sessionSchema.messagesTable.sessionId, cleanId))
      .orderBy(drizzle.desc(sessionSchema.messagesTable.seq), drizzle.desc(sessionSchema.messagesTable.id))
      .limit(maxRows).all();
    descRows.reverse();
    return descRows.map((row) => sessionSchema.buildSessionMessage(row));
  }

  /** 读取会话详情：按会话 ID 查询持久化详情与全部历史消息轨迹。 */
  async getSessionDetail(query: SessionDetailQuery): Promise<StoredSessionDetail | undefined> {
    await this.flushInFlightSnapshot();
    const cleanId = typeof query?.sessionId === 'string' ? query.sessionId.trim() : '';
    if (cleanId.length === 0) return undefined;

    const foundRow = this.db.select().from(sessionSchema.sessionsTable)
      .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId)).get();
    if (foundRow === undefined) return undefined;
    const summary = sessionSchema.buildSessionSummary(foundRow);
    const transcript = await this.getSessionMessages({ sessionId: cleanId }, true);
    return { ...summary, transcript };
  }

  /** 查询机器人聊天流：按复合索引分页读取 bot_messages 并支持 before 游标，按时间升序返回。 */
  async listBotMessages(query: BotMessagesQuery): Promise<BotChatMessage[]> {
    await this.flushInFlightSnapshot();
    const botId = typeof query?.botId === 'string' ? query.botId.trim() : '';
    if (botId.length === 0) return [];
    const hasLimit = query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0;
    const limit = hasLimit ? Math.min(query.limit, 500) : 200;

    const cursor = this.resolveBeforeCursor(botId, query.before);
    if (cursor !== undefined && !cursor.found) return [];

    const params: unknown[] = [botId];
    let cursorClause = '';
    if (cursor !== undefined) {
      cursorClause = 'AND (bm.created_at < ? OR (bm.created_at = ? AND bm.id < ?))';
      params.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    params.push(limit);

    if (this.hasExtJsonCol === undefined) {
      const cols = this.bus.CallFn({
        from: 'session-store', plugin: 'store', fn: 'queryAll', args: [{ sql: 'PRAGMA table_info("sessions");' }],
        reason: '检测 sessions 表是否包含 ext_json 列以安全联查思考强度字段',
      });
      this.hasExtJsonCol = cols.some((r) => r.name === 'ext_json');
    }
    const extCol = this.hasExtJsonCol ? ', s.ext_json AS session_ext_json' : '';
    const sql = `SELECT bm.id, bm.bot_id, bm.session_id, bm.sender, bm.role, bm.channel, bm.content,
bm.created_at, bm.ext_json, s.state AS session_state, s.steps AS session_steps,
s.model AS session_model, s.meta_json AS session_meta_json${extCol}
FROM bot_messages bm LEFT JOIN sessions s ON bm.session_id = s.id
WHERE bm.bot_id = ? ${cursorClause} ORDER BY bm.created_at DESC, bm.id DESC LIMIT ?`;

    const botRows = this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'queryAll', args: [{ sql, params }],
      reason: '按 (bot_id, created_at DESC, id DESC) 复合索引分页读取机器人连续聊天流',
    });
    botRows.reverse();
    return botRows.map((row) => sessionSchema.buildBotChatMessage(row)).filter((item) => item.id.length > 0);
  }

  /** 外置中继正式写消息入口：在单事务中同步落盘三表并按天归档，成功后同步内存态。 */
  async recordExternalMessage(input: RecordExternalMessageInput): Promise<RecordExternalMessageResult> {
    // 1. 校验外置消息入参，并解析规范化会话 ID、机器人、工作区与渠道字段
    if (!recordUtils.isPlainObject(input)) throw new Error('外置消息入参必须为对象');
    if (input.role !== 'user' && input.role !== 'assistant') throw new Error('外置消息 role 必须为 user 或 assistant');
    if (typeof input.text !== 'string') throw new Error('外置消息 text 必须为字符串');

    const nowMs = Date.now();
    let sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const hasBadSid = /[\\/]/u.test(sessionId) || sessionId.includes('..') || sessionId.includes('\0');
    if (sessionId.length > 0 && hasBadSid) throw new Error(`非法 sessionId：${sessionId}`);
    if (sessionId.length === 0) sessionId = recordUtils.generateId20(new Date(nowMs));

    const rawBotId = typeof input.botId === 'string' ? input.botId.trim() : '';
    const picked = this.bus.CallFn({
      from: 'session-store', plugin: 'resources', fn: 'pickBot', args: [rawBotId], reason: '外置消息落盘时解析关联机器人基础配置',
    });
    const botId = picked?.id ?? (rawBotId || 'default');
    const botName = picked?.name ?? botId;
    const rawWs = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
    const workspaceId = rawWs || picked?.workspace || 'default';
    const model = (typeof input.model === 'string' && input.model.trim()) || picked?.model || 'relay/external';
    const rawChan = typeof input.channel === 'string' ? input.channel.trim() : '';
    const channel = rawChan.length > 0 && rawChan !== 'api' ? rawChan : 'web';
    const targetState: SessionState = input.state ?? (input.role === 'assistant' ? 'done' : 'running');


    // 2. 入队单会话串行写队列，在单事务中原子落盘三表记录并传播异常
    let writtenMessageId = '';
    let taskError: unknown;
    await this.enqueueSessionWrite(sessionId, () => {
      try {
        const nextSeq = this.allocateNextSeq(sessionId);
        writtenMessageId = this.writeExternalMessage({
          sessionId, botId, botName, workspaceId, channel, model,
          role: input.role, text: input.text, targetState, seq: nextSeq, nowMs,
        });
      } catch (err: unknown) {
        taskError = err;
      }
    });
    if (taskError !== undefined) {
      throw taskError instanceof Error ? taskError : new Error(recordUtils.getErrorMessage(taskError));
    }


    // 3. 若会话已驻留内存，同步追加外置消息与目标状态并返回写入回执
    const memSession = this.bus.CallFn({
      from: 'session-store', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '外置消息落盘后检查内存缓存并合法同步最新消息与状态',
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
      bus: this.bus, db: this.db, sessionId, waitFlush: () => this.flushInFlightSnapshot(),
    });
  }

  /** 持久化更新指定会话的归档隐藏状态与时间戳。 */
  updateSessionArchiveState(input: UpdateSessionArchiveStateInput): Promise<SetSessionArchivedResult> {
    return this.runSerializedSessionUpdate(input.sessionId, 'session-store 已卸载，无法更新归档状态', (memSession) => {
      const tbl = sessionSchema.sessionsTable;
      const existing = this.loadOrEnsureSessionRow(input.sessionId, memSession);
      const ext = sessionSchema.parseExtJsonObject(existing.extJson);
      ext.archived = input.archived;
      ext.archivedAt = input.archivedAt;
      let nextState = existing.state;
      if ((input.archived && existing.state === 'running') || (!input.archived && existing.state === 'archived')) {
        nextState = 'stopped';
      }
      const nextExtJson = JSON.stringify(ext);
      this.db.update(tbl).set({ state: nextState, extJson: nextExtJson, updatedAt: Date.now() })
        .where(drizzle.eq(tbl.id, input.sessionId)).run();
      this.extJsonCache.set(input.sessionId, nextExtJson);
      return { sessionId: input.sessionId, archived: input.archived, archivedAt: input.archivedAt };
    });
  }

  /** 持久化更新指定会话的简短目的标题与来源（auto 绝不覆盖已有 manual 标题）。 */
  updateSessionTitle(input: UpdateSessionTitleInput): Promise<SetSessionTitleResult> {
    return this.runSerializedSessionUpdate(input.sessionId, 'session-store 已卸载，无法更新会话标题', (memSession) => {
      const tbl = sessionSchema.sessionsTable;
      const existing = this.loadOrEnsureSessionRow(input.sessionId, memSession);
      const ext = sessionSchema.parseExtJsonObject(existing.extJson);
      const existingTitle = typeof ext.title === 'string' ? ext.title.trim() : '';
      let existingSource: SessionTitleSource = '';
      if (existingTitle.length > 0 && (ext.titleSource === 'auto' || ext.titleSource === 'manual')) {
        existingSource = ext.titleSource;
      }
      let existingUpdatedAt = 0;
      if (typeof ext.titleUpdatedAt === 'number' && Number.isFinite(ext.titleUpdatedAt) && ext.titleUpdatedAt > 0) {
        existingUpdatedAt = ext.titleUpdatedAt;
      }

      if (input.source === 'auto' && existingSource === 'manual' && existingTitle.length > 0) {
        return {
          sessionId: input.sessionId, title: existingTitle,
          titleSource: 'manual', titleUpdatedAt: existingUpdatedAt,
        };
      }
      const cleanTitle = input.title.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim()
        .slice(0, MAX_TITLE_CHARS).trim();
      if (input.source === 'auto' && cleanTitle.length === 0) {
        return {
          sessionId: input.sessionId, title: existingTitle,
          titleSource: existingSource, titleUpdatedAt: existingUpdatedAt,
        };
      }

      const cleared = input.source === 'manual' && cleanTitle.length === 0;
      const nextTitle = cleared ? '' : cleanTitle;
      const nextSource: SessionTitleSource = cleared ? '' : input.source;
      const nextUpdatedAt = cleared ? 0 : input.updatedAt;
      ext.title = nextTitle;
      ext.titleSource = nextSource;
      ext.titleUpdatedAt = nextUpdatedAt;
      const nextExtJson = JSON.stringify(ext);
      this.db.update(tbl).set({ extJson: nextExtJson, updatedAt: Date.now() })
        .where(drizzle.eq(tbl.id, input.sessionId)).run();
      this.extJsonCache.set(input.sessionId, nextExtJson);
      return { sessionId: input.sessionId, title: nextTitle, titleSource: nextSource, titleUpdatedAt: nextUpdatedAt };
    });
  }

  /** 持久化更新会话地图节点的标题、备注、划掉状态与 AI 坐标。 */
  updateSessionMapMeta(input: UpdateSessionMapMetaInput): Promise<UpdateSessionMapMetaResult> {
    return this.runSerializedSessionUpdate(input.sessionId, 'session-store 已卸载，无法更新会话地图节点信息', (memSession) => {
      // 1. 读取现有会话行并解析扩展 JSON 对象
      const tbl = sessionSchema.sessionsTable;
      const existing = this.loadOrEnsureSessionRow(input.sessionId, memSession);
      const ext = sessionSchema.parseExtJsonObject(existing.extJson);


      // 2. 按入参增量更新标题、备注、划掉标记与 AI 坐标并同步内存态
      if (typeof input.title === 'string') {
        const cleanTitle = input.title.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim().slice(0, 30);
        ext.title = cleanTitle;
        ext.titleSource = cleanTitle.length > 0 ? 'manual' : '';
        ext.titleUpdatedAt = cleanTitle.length > 0 ? Date.now() : 0;
        memSession?.写入扩展数据({ key: 'title', value: cleanTitle });
        memSession?.写入扩展数据({ key: 'titleSource', value: ext.titleSource });
      }
      if (typeof input.note === 'string') {
        const cleanNote = input.note.trim().slice(0, 400);
        ext.note = cleanNote;
        memSession?.写入扩展数据({ key: 'note', value: cleanNote });
      }
      if (typeof input.struck === 'boolean') {
        ext.struck = input.struck;
        memSession?.写入扩展数据({ key: 'struck', value: input.struck });
        if (!input.struck) {
          delete ext.struckReason;
          memSession?.写入扩展数据({ key: 'struckReason', value: undefined });
        }
      }
      if (typeof input.struckReason === 'string' && ext.struck === true) {
        const cleanReason = input.struckReason.trim().slice(0, 120);
        ext.struckReason = cleanReason;
        memSession?.写入扩展数据({ key: 'struckReason', value: cleanReason });
      }
      const parsedPos = sessionSchema.parseMapNodePosition(input.aiPosition);
      if (parsedPos !== undefined) {
        ext.aiPosition = parsedPos;
        memSession?.写入扩展数据({ key: 'aiPosition', value: parsedPos });
      }


      // 3. 写回数据库、刷新扩展缓存并返回规整后的地图节点元数据
      const nextExtJson = JSON.stringify(ext);
      this.db.update(tbl).set({ extJson: nextExtJson, updatedAt: Date.now() })
        .where(drizzle.eq(tbl.id, input.sessionId)).run();
      this.extJsonCache.set(input.sessionId, nextExtJson);

      const merged = sessionSchema.parseSessionExtState({ rawExtJson: nextExtJson, rawState: existing.state });
      return {
        sessionId: input.sessionId, title: merged.title, titleSource: merged.titleSource,
        note: merged.note, struck: merged.struck, struckReason: merged.struckReason, aiPosition: merged.aiPosition,
      };
    });
  }

  /** 物理彻底删除整场会话：驱逐内存态、单事务删三表、清除磁盘归档/切片日志/快照并级联清理 VGR 原文抽屉。 */
  async deleteSession(input: DeleteSessionInput): Promise<DeleteSessionResult> {
    if (!recordUtils.isPlainObject(input) || typeof input.sessionId !== 'string') {
      throw new Error('无效的会话编号');
    }
    const cleanId = input.sessionId.trim();
    if (!recordUtils.SAFE_SESSION_ID_RE.test(cleanId)) throw new Error(`无效的会话编号：${cleanId}`);
    if (this.disposed) throw new Error('session-store 已卸载，无法物理删除会话');

    // 1. 停止并驱逐内存会话，排空在途写盘与按天归档队列避免删除后被异步回写
    const memEvicted = this.bus.CallFn({
      from: 'session-store', plugin: 'sessions', fn: 'evict', args: [cleanId],
      reason: '物理删除会话前停止并驱逐内存会话缓存与切片追踪登记',
    });
    await this.flushSnapshot();

    // 2. 单事务物理删除 sessions / messages / bot_messages 三表记录并清理内存索引缓存
    let deletedSessions = 0;
    let deletedMessages = 0;
    let deletedBotMessages = 0;
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'transaction',
      args: [() => {
        const sRows = this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'queryAll',
          args: [{ sql: 'SELECT COUNT(*) AS cnt FROM sessions WHERE id = ?', params: [cleanId] }],
          reason: '统计待删除的 sessions 主表行数',
        });
        const mRows = this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'queryAll',
          args: [{ sql: 'SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?', params: [cleanId] }],
          reason: '统计待删除的 messages 流水行数',
        });
        const bmRows = this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'queryAll',
          args: [{ sql: 'SELECT COUNT(*) AS cnt FROM bot_messages WHERE session_id = ?', params: [cleanId] }],
          reason: '统计待删除的 bot_messages 聊天流行数',
        });
        deletedSessions = Number(sRows[0]?.cnt ?? 0);
        deletedMessages = Number(mRows[0]?.cnt ?? 0);
        deletedBotMessages = Number(bmRows[0]?.cnt ?? 0);

        this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'runSql',
          args: [{ sql: 'DELETE FROM bot_messages WHERE session_id = ?', params: [cleanId] }],
          reason: '物理删除会话关联的机器人聊天流记录',
        });
        this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'runSql',
          args: [{ sql: 'DELETE FROM messages WHERE session_id = ?', params: [cleanId] }],
          reason: '物理删除会话关联的消息流水记录',
        });
        this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'runSql',
          args: [{ sql: 'DELETE FROM sessions WHERE id = ?', params: [cleanId] }],
          reason: '物理删除会话主表记录',
        });
      }],
      reason: '单事务物理删除整场会话三表记录',
    });
    this.extJsonCache.delete(cleanId);
    this.nextSeqBySession.delete(cleanId);
    this.writeTailBySession.delete(cleanId);

    // 3. 按需清理磁盘归档 Markdown、单会话切片日志/轨迹与载荷快照，并级联移除 VGR 记忆抽屉
    const removedFiles = input.purgeFiles !== false ? this.purgeSessionDiskArtifacts(cleanId) : 0;
    const removedVgrSources = input.purgeVgr !== false
      ? await vgrMemorySync.purgeSessionFromVgr({ bus: this.bus, sessionId: cleanId })
      : 0;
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

    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'transaction',
      args: [() => {
        const found = this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'queryAll',
          args: [{
            sql: 'SELECT id, session_id, role, content, created_at FROM bot_messages WHERE id = ? AND bot_id = ? LIMIT 1',
            params: [messageId, botId],
          }],
          reason: '定位待删除的机器人聊天流消息行',
        });
        const row = found[0];
        if (row === undefined) return;
        sessionId = recordUtils.readStringField({ record: row, keys: ['session_id'] });
        const role = recordUtils.readStringField({ record: row, keys: ['role'] });
        const content = typeof row.content === 'string' ? row.content : '';
        const createdAt = typeof row.created_at === 'number' ? row.created_at : 0;

        this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'runSql',
          args: [{ sql: 'DELETE FROM bot_messages WHERE id = ? AND bot_id = ?', params: [messageId, botId] }],
          reason: '物理删除 bot_messages 单条聊天消息',
        });
        deleted = true;

        if (sessionId.length > 0 && role.length > 0) {
          const msgMatch = this.bus.CallFn({
            from: 'session-store', plugin: 'store', fn: 'queryAll',
            args: [{
              sql: 'SELECT id FROM messages WHERE session_id = ? AND role = ? AND timestamp = ? AND text = ? ORDER BY id DESC LIMIT 1',
              params: [sessionId, role, createdAt, content],
            }],
            reason: '匹配同会话 messages 表中对应的单条流水记录',
          });
          const msgRowId = msgMatch[0]?.id;
          if (msgRowId !== undefined && msgRowId !== null) {
            this.bus.CallFn({
              from: 'session-store', plugin: 'store', fn: 'runSql',
              args: [{ sql: 'DELETE FROM messages WHERE id = ?', params: [msgRowId] }],
              reason: '同步物理删除 messages 表中对应的单条消息行',
            });
            deletedMessages = 1;
          }
        }
      }],
      reason: '单事务物理删除机器人聊天流单条消息',
    });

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
      } catch {
        // 忽略并发清理导致的单文件删除失败。
      }
    };

    // 1. 清理 channels/ 下的独立会话归档文件，并从共享 chat.md 中剥离归属本会话的段落
    try {
      const channelsRoot = this.bus.CallFn({
        from: 'session-store', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
        reason: '定位 channels 归档根目录清理目标会话文件',
      });
      if (fs.existsSync(channelsRoot)) {
        const suffix = `_${sessionId}.md`;
        const marker = `· 会话 ${sessionId}`;
        for (const chanEntry of fs.readdirSync(channelsRoot, { withFileTypes: true })) {
          if (!chanEntry.isDirectory()) continue;
          const chanDir = path.join(channelsRoot, chanEntry.name);
          for (const dayEntry of fs.readdirSync(chanDir, { withFileTypes: true })) {
            if (!dayEntry.isDirectory()) continue;
            const dayDir = path.join(chanDir, dayEntry.name);
            for (const fileEntry of fs.readdirSync(dayDir, { withFileTypes: true })) {
              if (!fileEntry.isFile()) continue;
              const full = path.join(dayDir, fileEntry.name);
              if (fileEntry.name.endsWith(suffix)) {
                safeUnlink(full, channelsRoot);
              } else if (fileEntry.name === 'chat.md') {
                try {
                  const text = fs.readFileSync(full, 'utf8');
                  if (!text.includes(marker)) continue;
                  const sections = text.split(/(?=^### )/gmu);
                  const kept = sections.filter((sec) => !sec.startsWith('### ') || !sec.split('\n', 1)[0]?.includes(marker));
                  const nextText = kept.join('').replace(/\n{3,}/gu, '\n\n').trim();
                  if (nextText.length === 0 || /^# [^\n]+$/u.test(nextText)) {
                    safeUnlink(full, channelsRoot);
                  } else {
                    fs.writeFileSync(full, `${nextText}\n`, 'utf8');
                    removed += 1;
                  }
                } catch {
                  // 忽略不可读归档文件。
                }
              }
            }
          }
        }
      }
    } catch {
      // 忽略 channels 目录遍历异常。
    }

    // 2. 清理 logs/sessions/ 下的单会话切片日志、轨迹 JSONL、可读审计 Markdown、提示词快照与 logs/payloads/ 快照
    const logDir = this.bus.trace.logDirPath;
    if (logDir.length > 0 && fs.existsSync(logDir)) {
      const sessionsDir = path.join(logDir, 'sessions');
      if (fs.existsSync(sessionsDir)) {
        safeUnlink(path.join(sessionsDir, `${sessionId}.log`), logDir);
        safeUnlink(path.join(sessionsDir, `${sessionId}.trace.jsonl`), logDir);
        const mdSuffix = `_${sessionId}.md`;
        const promptPrefix = `${sessionId}_`;
        for (const dayEntry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
          if (!dayEntry.isDirectory()) continue;
          const dayDir = path.join(sessionsDir, dayEntry.name);
          for (const entry of fs.readdirSync(dayDir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.endsWith(mdSuffix)) {
              safeUnlink(path.join(dayDir, entry.name), logDir);
            }
          }
          const promptsDir = path.join(dayDir, 'prompts');
          if (fs.existsSync(promptsDir)) {
            for (const pEntry of fs.readdirSync(promptsDir, { withFileTypes: true })) {
              if (pEntry.isFile() && pEntry.name.startsWith(promptPrefix)) {
                safeUnlink(path.join(promptsDir, pEntry.name), logDir);
              }
            }
          }
        }
      }

      const payloadsDir = path.join(logDir, 'payloads');
      if (fs.existsSync(payloadsDir)) {
        const payPrefix = `${sessionId}_`;
        for (const dayEntry of fs.readdirSync(payloadsDir, { withFileTypes: true })) {
          if (!dayEntry.isDirectory()) continue;
          const dayDir = path.join(payloadsDir, dayEntry.name);
          for (const entry of fs.readdirSync(dayDir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.startsWith(payPrefix)) {
              safeUnlink(path.join(dayDir, entry.name), logDir);
            }
          }
        }
      }
    }
    return removed;
  }

  //==========================================================
  //  内部事务落盘、扩展缓存、老库迁移与串行写队列
  //==========================================================

  /** 同步 sessions 主表行（命中内存 extJsonCache 跳过多余写前 SELECT）。 */
  private saveSessionRow(session: SessionInstance): void {
    // 1. 提取会话核心列字段与扩展元信息
    const nowMs = Date.now();
    const row = session.row;
    const botId = sessionSchema.读取扩展文本({ meta: row.meta, key: 'botId', fallback: 'default' });
    const botName = sessionSchema.读取扩展文本({ meta: row.meta, key: 'botName', fallback: botId });
    const workspaceId = session.getWorkspaceId() || 'default';
    const workspace = sessionSchema.读取扩展文本({ meta: row.meta, key: 'workspace', fallback: workspaceId });
    const customerKey = sessionSchema.读取扩展文本({ meta: row.meta, key: 'customerKey', fallback: '' });
    const channel = sessionSchema.读取扩展文本({ meta: row.meta, key: 'channel', fallback: 'app' });
    const handledBotIds = JSON.stringify(row.handledBotIds);
    const metaJson = serializeCleanSessionMeta(row.meta);
    const hasMetaEffort = Object.hasOwn(row.meta, 'thinkingEffort');
    const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: row.meta.thinkingEffort });


    // 2. 合并或初始化 ext_json 扩展状态（优先命中内存缓存）
    let existingExt = this.extJsonCache.get(row.id);
    if (existingExt === undefined) {
      const found = this.db.select({ extJson: sessionSchema.sessionsTable.extJson })
        .from(sessionSchema.sessionsTable).where(drizzle.eq(sessionSchema.sessionsTable.id, row.id)).get();
      existingExt = found?.extJson;
    }

    let finalExtJson: string;
    if (existingExt !== undefined) {
      const merged = sessionSchema.parseExtJsonObject(existingExt);
      if (hasMetaEffort || typeof merged.thinkingEffort !== 'string') merged.thinkingEffort = thinkingEffort;
      finalExtJson = JSON.stringify(merged);
    } else {
      const initExt: Record<string, unknown> = { thinkingEffort };
      if (row.archived === true || row.meta.archived === true) initExt.archived = true;
      if (typeof row.meta.archivedAt === 'number' && Number.isFinite(row.meta.archivedAt) && row.meta.archivedAt > 0) {
        initExt.archivedAt = row.meta.archivedAt;
      }
      if (typeof row.meta.title === 'string' && row.meta.title.trim().length > 0) {
        initExt.title = row.meta.title.trim();
      }
      if (row.meta.titleSource === 'auto' || row.meta.titleSource === 'manual') {
        initExt.titleSource = row.meta.titleSource;
      }
      finalExtJson = JSON.stringify(initExt);
    }


    // 3. 执行 UPSERT 落盘并刷新内存 extJsonCache
    this.db.insert(sessionSchema.sessionsTable).values({
      id: row.id, botId, botName, originBotId: row.originBotId, currentBotId: row.currentBotId, handledBotIds,
      workspace, workspaceId, customerKey, kind: row.kind, channel, model: row.model, state: row.state,
      steps: row.steps, reply: row.reply, metaJson, extJson: finalExtJson, createdAt: nowMs, updatedAt: nowMs,
    }).onConflictDoUpdate({
      target: sessionSchema.sessionsTable.id,
      set: {
        botId, botName, originBotId: row.originBotId, currentBotId: row.currentBotId, handledBotIds,
        workspace, workspaceId, customerKey, model: row.model, state: row.state, steps: row.steps, reply: row.reply,
        metaJson, extJson: finalExtJson, updatedAt: nowMs,
      },
    }).run();
    setBoundedCache(this.extJsonCache, row.id, finalExtJson);
  }

  /** 在单个 SQLite 原子事务内同步写入 sessions + messages + bot_messages，再触发按天归档。 */
  private writeSessionAndMessage(session: SessionInstance, message: SessionMessage, seq: number): void {
    const meta = session.row.meta;
    const botId = sessionSchema.读取扩展文本({ meta, key: 'botId', fallback: 'default' });
    const rawChannel = sessionSchema.读取扩展文本({ meta, key: 'channel', fallback: 'web' });
    const channel = sessionSchema.normalizeBotChannel(rawChannel);
    const isSilent = meta.silent === true || rawChannel === 'scheduler';
    const workspaceId = session.getWorkspaceId();
    const metaSender = sessionSchema.读取扩展文本({ meta, key: 'sender', fallback: '' });
    let sender = String(message.role);
    if (message.role === 'user') sender = metaSender || 'user';

    const messageId = recordUtils.generateId20(new Date(message.timestamp));
    let toolCallsJson = '';
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      toolCallsJson = JSON.stringify(message.toolCalls);
    }

    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'transaction',
      args: [() => {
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
      }],
      reason: '单事务原子落盘 sessions / messages / bot_messages 消除多次 fsync',
    });

    if (!isSilent) groupRoomUtils.notifyChatMessageCreated({ botId });
    this.chatArchive.archiveMessage({
      botId, sessionId: session.row.id, channel: isSilent ? 'scheduler' : rawChannel,
      workspaceId, silent: isSilent, message,
    });
  }

  /** 在单个 SQLite 原子事务内落盘外置中继消息三表记录并追加按天归档。 */
  private writeExternalMessage(input: {
    readonly sessionId: string;             /** 会话编号 */
    readonly botId: string;                 /** 机器人 ID */
    readonly botName: string;               /** 机器人名称 */
    readonly workspaceId: string;           /** 工作区编号 */
    readonly channel: string;               /** 渠道标识 */
    readonly model: string;                 /** 模型标识 */
    readonly role: 'user' | 'assistant';    /** 消息角色 */
    readonly text: string;                  /** 正文文本 */
    readonly targetState: SessionState;     /** 会话目标状态 */
    readonly seq: number;                   /** 递增消息序号 */
    readonly nowMs: number;                 /** 毫秒时间戳 */
  }): string {
    // 1. 构造会话元数据、消息编号与归一化渠道名称
    const tbl = sessionSchema.sessionsTable;
    const metaJson = JSON.stringify({
      botId: input.botId, botName: input.botName, workspace: input.workspaceId,
      workspaceId: input.workspaceId, channel: input.channel, relay: true,
    });
    const messageId = recordUtils.generateId20(new Date(input.nowMs));
    const normalizedChannel = sessionSchema.normalizeBotChannel(input.channel);


    // 2. 单事务原子写入或更新 sessions、messages 与 bot_messages 三表
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'transaction',
      args: [() => {
        let initialReply = '';
        if (input.role === 'assistant') initialReply = input.text;
        this.db.insert(tbl).values({
          id: input.sessionId, botId: input.botId, botName: input.botName, originBotId: input.botId,
          currentBotId: input.botId, handledBotIds: JSON.stringify([input.botId]),
          workspace: input.workspaceId, workspaceId: input.workspaceId, kind: 'front', channel: input.channel,
          model: input.model, state: input.targetState, steps: 0,
          reply: initialReply, metaJson, createdAt: input.nowMs, updatedAt: input.nowMs,
        }).onConflictDoNothing({ target: tbl.id }).run();

        const patch: { state: SessionState; updatedAt: number; reply?: string } = {
          state: input.targetState,
          updatedAt: input.nowMs,
        };
        if (input.role === 'assistant') patch.reply = input.text;
        this.db.update(tbl).set(patch).where(drizzle.eq(tbl.id, input.sessionId)).run();

        this.db.insert(sessionSchema.messagesTable).values({
          id: messageId, sessionId: input.sessionId, seq: input.seq, role: input.role, text: input.text,
          toolCallsJson: '', toolCallId: '', isError: 0, timestamp: input.nowMs,
        }).run();
        this.db.insert(sessionSchema.botMessagesTable).values({
          id: messageId, botId: input.botId, sessionId: input.sessionId, sender: input.role, role: input.role,
          channel: normalizedChannel, content: input.text, createdAt: input.nowMs, extJson: '{}',
        }).run();
      }],
      reason: '单事务原子落盘外置中继消息三表记录',
    });


    // 3. 广播聊天消息到达通知并追加按天文本归档
    groupRoomUtils.notifyChatMessageCreated({ botId: input.botId });
    this.chatArchive.archiveMessage({
      botId: input.botId, sessionId: input.sessionId, channel: normalizedChannel,
      message: { role: input.role, text: input.text, timestamp: input.nowMs },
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
    await this.flushInFlightSnapshot();
    let outcome: T | undefined;
    let taskError: unknown;
    await this.enqueueSessionWrite(sessionId, () => {
      try {
        const memSession = this.bus.CallFn({
          from: 'session-store', plugin: 'sessions', fn: 'peek', args: [sessionId],
          reason: '按需同步尚未首次落盘的内存会话主行后再更新扩展状态',
        });
        outcome = execute(memSession);
      } catch (err: unknown) {
        taskError = err;
      }
    });
    if (taskError !== undefined) {
      throw taskError instanceof Error ? taskError : new Error(recordUtils.getErrorMessage(taskError));
    }
    if (outcome === undefined) throw new Error(`会话不存在：${sessionId}`);
    return outcome;
  }

  /** 解析聊天流向前翻页 `before` 游标（兼容 `timestamp:id`、消息 ID 与纯时间戳三种格式）。 */
  private resolveBeforeCursor(botId: string, before?: string): {
    readonly found: boolean;       /** 是否解析到合法游标 */
    readonly createdAt: number;    /** 边界毫秒时间戳 */
    readonly id: string;           /** 边界消息编号 */
  } | undefined {
    if (typeof before !== 'string' || before.trim().length === 0) return undefined;
    const clean = before.trim();
    const composite = /^(\d{10,16}):(.+)$/u.exec(clean);
    if (composite !== null) {
      const ts = Number(composite[1]);
      if (Number.isFinite(ts) && composite[2] !== undefined && composite[2].length > 0) {
        return { found: true, createdAt: ts, id: composite[2] };
      }
    }
    const anchor = this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'queryOne',
      args: [{
        sql: 'SELECT created_at, id FROM bot_messages WHERE id = ? AND bot_id = ? LIMIT 1',
        params: [clean, botId],
      }],
      reason: '按消息 ID 解析机器人聊天流向前翻页游标边界',
    });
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
    // 1. 探测现存列集合，补齐老库缺失的多 Bot / workspace_id 列及索引
    const colRows = this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'queryAll', args: [{ sql: 'PRAGMA table_info("sessions");' }],
      reason: '启动自检 sessions 表结构，单一入口兼容老库补齐多 Bot 与工作区列',
    });
    const existingCols = new Set<string>();
    for (const row of colRows) {
      if (typeof row.name === 'string' && row.name.length > 0) existingCols.add(row.name);
    }
    for (const spec of SESSION_LEGACY_COLUMNS) {
      if (!existingCols.has(spec.column)) {
        this.bus.CallFn({
          from: 'session-store', plugin: 'store', fn: 'runSql',
          args: [{ sql: `ALTER TABLE "sessions" ADD COLUMN ${spec.column} ${spec.suffix};` }],
          reason: `在线兼容迁移：为旧库 sessions 表补齐 ${spec.column} 列`,
        });
      }
    }
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'runSql',
      args: [{ sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);' }],
      reason: '确保 sessions 表具备 (workspace_id, id DESC) 查询索引',
    });
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'runSql',
      args: [{
        sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_ws_customer ON sessions (workspace_id, customer_key, id DESC);',
      }],
      reason: '确保 sessions 表具备 (workspace_id, customer_key, id DESC) 客户索引',
    });


    // 2. 分批回填历史缺失的 customer_key 与 workspace_id
    this.backfillLegacyCustomerKeys();
    const probe = this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'queryOne',
      args: [{ sql: "SELECT 1 AS hit FROM sessions WHERE workspace_id = '' LIMIT 1;" }],
      reason: '快速检查 sessions 表是否存在尚未回填 workspace_id 的历史老行',
    });
    if (probe === undefined) return;

    let cursorRowid = 0;
    for (;;) {
      const legacyRows = this.bus.CallFn({
        from: 'session-store', plugin: 'store', fn: 'queryAll',
        args: [{
          sql: "SELECT rowid AS rid, id, workspace, workspace_id, meta_json FROM sessions "
            + "WHERE workspace_id = '' AND rowid > ? ORDER BY rowid ASC LIMIT ?",
          params: [cursorRowid, BACKFILL_BATCH_SIZE],
        }],
        reason: '一次性分批回填老库 sessions.workspace_id 工作区关联字段',
      });
      if (legacyRows.length === 0) break;
      this.bus.CallFn({
        from: 'session-store', plugin: 'store', fn: 'transaction',
        args: [() => {
          for (const row of legacyRows) {
            const rid = Number(row.rid);
            if (Number.isFinite(rid) && rid > cursorRowid) cursorRowid = rid;
            const sid = recordUtils.readStringField({ record: row, keys: ['id'] });
            if (sid.length === 0) continue;
            const resolvedWs = sessionMapHelper.resolveSessionRowWorkspaceId(row) || 'default';
            this.bus.CallFn({
              from: 'session-store', plugin: 'store', fn: 'runSql',
              args: [{ sql: 'UPDATE sessions SET workspace_id = ? WHERE id = ?', params: [resolvedWs, sid] }],
              reason: '回填历史会话的 workspace_id 列',
            });
          }
        }],
        reason: '批量事务回填历史空 workspace_id',
      });
      if (legacyRows.length < BACKFILL_BATCH_SIZE) break;
    }
  }

  /** 启动一次性回填：将仅存在于旧 `messages` 表的历史非静默消息同步至 `bot_messages`。 */
  private backfillUnmigratedMessages(): void {
    // 1. 快速探测是否存在尚未迁移到 bot_messages 的历史非静默消息
    const missing = this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'queryOne',
      args: [{
        sql: "SELECT 1 AS hit FROM messages m INNER JOIN sessions s ON m.session_id = s.id "
          + "WHERE s.channel != 'scheduler' AND NOT EXISTS (SELECT 1 FROM bot_messages bm WHERE bm.id = m.id) LIMIT 1",
      }],
      reason: '启动快速检测是否存在需从旧 messages 表回填至 bot_messages 的历史消息',
    });
    if (missing === undefined) return;


    // 2. 按 rowid 游标分批读取并在事务内幂等回填至 bot_messages
    let cursorRowid = 0;
    const fetchSql = `SELECT m.rowid AS rid, m.id, s.bot_id, m.session_id, m.role, s.channel, m.text,
m.timestamp, m.tool_calls_json, m.tool_call_id, m.is_error, s.meta_json
FROM messages m INNER JOIN sessions s ON m.session_id = s.id
WHERE m.rowid > ? AND s.channel != 'scheduler'
AND NOT EXISTS (SELECT 1 FROM bot_messages bm WHERE bm.id = m.id) ORDER BY m.rowid ASC LIMIT ?`;

    for (;;) {
      const rows = this.bus.CallFn({
        from: 'session-store', plugin: 'store', fn: 'queryAll',
        args: [{ sql: fetchSql, params: [cursorRowid, BACKFILL_BATCH_SIZE] }],
        reason: '启动时一次性回填仅存在于旧 messages 表的历史消息至 bot_messages',
      });
      if (rows.length === 0) break;

      this.bus.CallFn({
        from: 'session-store', plugin: 'store', fn: 'transaction',
        args: [() => {
          for (const row of rows) {
            const rid = Number(row.rid);
            if (Number.isFinite(rid) && rid > cursorRowid) cursorRowid = rid;
            const id = recordUtils.readStringField({ record: row, keys: ['id'] });
            if (id.length === 0 || sessionSchema.parseExtJsonObject(row.meta_json).silent === true) continue;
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
          }
        }],
        reason: '批量事务回填历史消息至 bot_messages',
      });
      if (rows.length < BACKFILL_BATCH_SIZE) break;
    }
  }

  /** 为指定会话分配单调递增消息序号 `seq`（首次从库中 `MAX(seq)` 恢复后常驻内存）。 */
  private allocateNextSeq(sessionId: string): number {
    const cachedNext = this.nextSeqBySession.get(sessionId);
    if (cachedNext !== undefined) {
      this.nextSeqBySession.set(sessionId, cachedNext + 1);
      return cachedNext;
    }
    const maxRow = this.db.select({ maxSeq: drizzle.max(sessionSchema.messagesTable.seq) })
      .from(sessionSchema.messagesTable).where(drizzle.eq(sessionSchema.messagesTable.sessionId, sessionId)).get();
    let baseSeq = 0;
    if (maxRow?.maxSeq !== null && maxRow?.maxSeq !== undefined) {
      const parsedMax = Number(maxRow.maxSeq);
      if (Number.isFinite(parsedMax)) baseSeq = parsedMax;
    }
    const nextSeq = baseSeq + 1;
    setBoundedCache(this.nextSeqBySession, sessionId, nextSeq + 1);
    return nextSeq;
  }

  /** 启动一次性回填历史老库中仅存于 meta_json 的 customerKey 至独立索引列 customer_key。 */
  private backfillLegacyCustomerKeys(): void {
    const rows = this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'queryAll',
      args: [{
        sql: "SELECT id, meta_json FROM sessions WHERE customer_key = '' AND meta_json LIKE '%customerKey%' LIMIT 2000",
      }],
      reason: '一次性回填历史外部客户会话的 customer_key 索引列',
    });
    if (rows.length === 0) return;
    this.bus.CallFn({
      from: 'session-store', plugin: 'store', fn: 'transaction',
      args: [() => {
        for (const row of rows) {
          const sid = recordUtils.readStringField({ record: row, keys: ['id'] });
          const meta = sessionSchema.parseExtJsonObject(row.meta_json);
          const ck = sessionSchema.读取扩展文本({ meta, key: 'customerKey', fallback: '' });
          if (sid.length === 0 || ck.length === 0) continue;
          this.bus.CallFn({
            from: 'session-store', plugin: 'store', fn: 'runSql',
            args: [{ sql: 'UPDATE sessions SET customer_key = ? WHERE id = ?', params: [ck, sid] }],
            reason: '回填历史会话 customer_key 索引列',
          });
        }
      }],
      reason: '事务批量回填历史 customer_key',
    });
  }

  /** 将单个会话持久化任务串行压入该会话的写盘队尾，并登记至在途集合供读前屏障等待。 */
  private enqueueSessionWrite(sessionId: string, taskFn: () => void): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const prev = this.writeTailBySession.get(sessionId) ?? Promise.resolve();
    const nextTask = prev.then(() => taskFn()).catch((err: unknown) => {
      this.lastWriteError = err instanceof Error ? err : new Error(recordUtils.getErrorMessage(err));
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
