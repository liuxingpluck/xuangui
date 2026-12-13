/**
 * 积木 AI 极简后台定时扫描插件（Cordis Service: `scheduler`，v0.8.106）：
 * 1. 核心职责：按 Drizzle 单源定义托管 `scheduled_jobs` 表、提供 30 秒轻量扫描循环、内置防重入保护，
 *    并在到点或手动触发时拉起带全链路溯源 `meta` 的后台 `work` 会话；
 * 2. 拥有数据表与常量：`scheduledJobsTable`、`DEFAULT_SCAN_INTERVAL_MS`（30s）、`MIN_INTERVAL_MINUTES`（1 分钟）；
 * 3. 核心导出：`scheduledJobsTable`、`Scheduler`（暴露 7 个管理方法与 3 个定时任务 AI 工具）；
 * 4. 上下游协作：依赖 `store`、`resources`、`sessions`、`tools`，被 `ch_web_api` 路由与 AI 会话调用。
 */
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import type {
  ModuleManifest,
  ScheduledJob,
  SchedulerCreateInput,
  SchedulerDeleteResult,
  SchedulerListQuery,
  SchedulerListResult,
  SchedulerScanResult,
  SchedulerTriggerResult,
  SchedulerUpdateInput,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

//==========================================================
// 一、定时扫描常量与 scheduled_jobs Drizzle Schema
//==========================================================

/** 后台定时扫描默认轮询周期（毫秒，30 秒）。 */
const DEFAULT_SCAN_INTERVAL_MS = 30_000;
/** 未指定归属工作区且未指定机器人时的默认工作区编号。 */
const DEFAULT_WORKSPACE_ID = 'default';
/** 定时任务允许设置的最小执行间隔（单位：分钟）。 */
const MIN_INTERVAL_MINUTES = 1;
/** 每分钟对应的毫秒换算常量。 */
const MS_PER_MINUTE = 60_000;
/** 定时任务 AI 工具允许调用的会话类型列表。 */
const SCHEDULER_TOOL_SESSION_KINDS = ['front', 'work'] as const;
/** 同一定时任务在工作区侧栏最多保留可见的已结束历史执行会话条数（更早的自动归档隐藏）。 */
const MAX_VISIBLE_RUNS_PER_JOB = 2;

/** 后台定时扫描任务表 Drizzle Schema（主键为 20 位毫秒有序数字编号）。 */
export const scheduledJobsTable = sqliteCore.sqliteTable('scheduled_jobs', {
  id: sqliteCore.text('id').primaryKey(),
  name: sqliteCore.text('name').notNull(),
  intervalMinutes: sqliteCore.integer('interval_minutes').notNull(),
  prompt: sqliteCore.text('prompt').notNull(),
  workspaceId: sqliteCore.text('workspace_id').notNull().default('default'),
  botId: sqliteCore.text('bot_id').notNull().default(''),
  model: sqliteCore.text('model').notNull().default(''),
  createdFromSessionId: sqliteCore.text('created_from_session_id').notNull().default(''),
  enabled: sqliteCore.integer('enabled').notNull().default(1),
  lastRunAt: sqliteCore.integer('last_run_at'),
  lastSessionId: sqliteCore.text('last_session_id').notNull().default(''),
  createdAt: sqliteCore.integer('created_at').notNull(),
  updatedAt: sqliteCore.integer('updated_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
});

/** 定时任务按启停开关与最近触发时间扫描的加速索引 DDL。 */
const SCHEDULED_JOBS_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_enabled_last_run ON scheduled_jobs (enabled, last_run_at);',
] as const;

//==========================================================
// 二、行转换与参数校验辅助
//==========================================================

/** 将 Drizzle 查询出的 scheduled_jobs 行转换为对外 ScheduledJob 契约对象。 */
function rowToJob(dbRow: typeof scheduledJobsTable.$inferSelect): ScheduledJob {
  return {
    id: dbRow.id,
    name: dbRow.name,
    intervalMinutes: dbRow.intervalMinutes,
    prompt: dbRow.prompt,
    workspaceId: dbRow.workspaceId,
    botId: dbRow.botId,
    model: dbRow.model,
    createdFromSessionId: dbRow.createdFromSessionId,
    enabled: dbRow.enabled === 1,
    lastRunAt: dbRow.lastRunAt,
    lastSessionId: dbRow.lastSessionId,
    createdAt: dbRow.createdAt,
    updatedAt: dbRow.updatedAt,
  };
}

/** 校验并规整定时任务执行间隔分钟数（必须为不小于 1 的整数）。 */
function assertValidIntervalMinutes(rawMinutes: number): number {
  if (typeof rawMinutes !== 'number' || !Number.isInteger(rawMinutes) || rawMinutes < MIN_INTERVAL_MINUTES) {
    throw new Error(`执行间隔 intervalMinutes 必须为不小于 ${String(MIN_INTERVAL_MINUTES)} 的整数`);
  }
  return rawMinutes;
}

/** 校验显式传入的非空工作区编号为合法安全单段名（复用 PathGuard 防穿越）。 */
function assertValidWorkspaceId(rawWorkspaceId: string): string {
  const trimmed = rawWorkspaceId.trim();
  if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(trimmed) || pathGuard.RESERVED_DEVICE_RE.test(trimmed)) {
    throw new Error(`非法工作区编号 workspaceId（仅允许 1-48 位字母/数字/_/-）：${trimmed}`);
  }
  const segments = pathGuard.校验相对路径段({ rawPath: trimmed, allowRoot: false });
  if (segments.length !== 1 || segments[0] !== trimmed || pathGuard.是否敏感文件名({ fileName: trimmed })) {
    throw new Error(`非法工作区编号 workspaceId：${trimmed}`);
  }
  return trimmed;
}

/** 解析待落库的归属工作区编号：显式非空值做单段校验；省略且指定了 botId 时留空待触发期按 Bot 回退。 */
function resolveStoredWorkspaceId(rawWorkspaceId: string | undefined, botId: string): string {
  if (typeof rawWorkspaceId === 'string' && rawWorkspaceId.trim().length > 0) {
    return assertValidWorkspaceId(rawWorkspaceId);
  }
  return botId.length > 0 ? '' : DEFAULT_WORKSPACE_ID;
}

//==========================================================
// 三、后台定时扫描服务类（Cordis Service: scheduler）
//==========================================================

/** Cordis 极简后台定时扫描服务：统一管理 `scheduled_jobs` 规则、30 秒轻量扫描与 AI 定时工具。 */
export class Scheduler extends cordis.Service {
  /** 声明前置依赖 `store`、`resources`、`sessions` 与 `tools`。 */
  static inject = ['store', 'resources', 'sessions', 'tools'];

  /** 插件自声明能力清单：暴露定时任务增删改查、手动立即触发与到期扫描方法白名单。 */
  static manifest: ModuleManifest = {
    name: 'scheduler',
    serviceKey: 'scheduler',
    summary: '提供极简后台定时扫描任务持久化、30 秒到期触发后台 work 会话与定时任务 AI 工具',
    inject: ['store', 'resources', 'sessions', 'tools'],
    emits: [],
    listens: [],
    exports: [
      { name: 'listJobs', kind: 'method', description: '列出全部或按启停/工作区筛选后的定时任务规则' },
      { name: 'getJob', kind: 'method', description: '按 20 位编号查询单条定时任务规则' },
      { name: 'createJob', kind: 'method', description: '新建后台定时扫描任务规则（自动生成 20 位有序编号）' },
      { name: 'updateJob', kind: 'method', description: '局部更新定时任务名称、间隔、指令、归属或启停开关' },
      { name: 'deleteJob', kind: 'method', description: '物理删除指定的定时任务规则' },
      { name: 'triggerJobNow', kind: 'method', description: '立即触发指定定时任务拉起带全链路溯源的后台 work 会话' },
      { name: 'scanDueJobs', kind: 'method', description: '执行一次到期扫描并触发全部到点定时任务' },
    ],
  };

  /** 强类型总线门面引用。 */
  private readonly bus: busService.Bus;
  /** 共享 Drizzle SQLite 数据库连接实例。 */
  private readonly db: BunSQLiteDatabase;
  /** 周期扫描定时器句柄（卸载时自动清理）。 */
  private scanTimer: ReturnType<typeof setInterval> | undefined;

  /** 构造后台定时扫描服务：单源登记数据表、注册 3 个 AI 工具并按需启动 30 秒扫描定时器。 */
  constructor(
    ctx: cordis.Context,
    config: {
      readonly bus: busService.Bus;        /** 总线门面实例 */
      readonly autoStart?: boolean;        /** 是否自动启动扫描定时器 */
      readonly scanIntervalMs?: number;    /** 可选自定义扫描间隔毫秒数 */
    },
  ) {
    super(ctx, 'scheduler');
    this.bus = config.bus;
    this.bus.CallFn({
      from: 'scheduler', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'scheduler', table: scheduledJobsTable, indexes: SCHEDULED_JOBS_INDEXES_SQL }],
      reason: '初始化：按 Drizzle Schema 单源注册 scheduled_jobs 定时任务表及其索引',
    });
    this.db = this.bus.ReadVal({
      from: 'scheduler', plugin: 'store', key: 'db', reason: '初始化：获取共享 Drizzle ORM 实例操作 scheduled_jobs 数据表',
    });
    this.registerTools();

    if (config.autoStart !== false) {
      const hasInterval = typeof config.scanIntervalMs === 'number'
        && Number.isFinite(config.scanIntervalMs) && config.scanIntervalMs > 0;
      const intervalMs = hasInterval ? Math.floor(config.scanIntervalMs) : DEFAULT_SCAN_INTERVAL_MS;
      this.scanTimer = setInterval(() => {
        try {
          this.scanDueJobs();
        } catch (err: unknown) {
          console.error(`[scheduler] 定时扫描循环执行失败：${recordUtils.getErrorMessage(err)}`);
        }
      }, intervalMs);
      this.scanTimer.unref?.();
    }

    this.ctx.effect(() => () => {
      if (this.scanTimer !== undefined) {
        clearInterval(this.scanTimer);
        this.scanTimer = undefined;
      }
    });
  }

  /** 列出全部或按启停/工作区筛选后的定时扫描任务规则（按创建时间倒序）。 */
  listJobs(query?: SchedulerListQuery): SchedulerListResult {
    const rows = this.db.select().from(scheduledJobsTable)
      .orderBy(drizzle.desc(scheduledJobsTable.createdAt), drizzle.desc(scheduledJobsTable.id)).all();
    const enabledFilter = typeof query?.enabled === 'boolean' ? query.enabled : undefined;
    const workspaceFilter = recordUtils.readNonEmptyText({ value: query?.workspaceId });
    const jobs = rows.map(rowToJob).filter((job) => {
      if (enabledFilter !== undefined && job.enabled !== enabledFilter) return false;
      if (workspaceFilter.length > 0 && job.workspaceId !== workspaceFilter) return false;
      return true;
    });
    return { ok: true, count: jobs.length, jobs };
  }

  /** 按 20 位编号查询单条定时扫描任务规则（不存在返回 undefined）。 */
  getJob(id: string): ScheduledJob | undefined {
    const cleanId = id.trim();
    if (cleanId.length === 0) return undefined;
    const row = this.db.select().from(scheduledJobsTable).where(drizzle.eq(scheduledJobsTable.id, cleanId)).get();
    return row !== undefined ? rowToJob(row) : undefined;
  }

  /** 新建一条后台定时扫描任务规则（自动生成 20 位毫秒有序编号）。 */
  createJob(input: SchedulerCreateInput): ScheduledJob {
    const cleanName = input.name.trim();
    if (cleanName.length === 0) throw new Error('定时任务名称不能为空');
    const intervalMinutes = assertValidIntervalMinutes(input.intervalMinutes);
    const cleanPrompt = input.prompt.trim();
    if (cleanPrompt.length === 0) throw new Error('定时任务指令 prompt 不能为空');

    const botId = recordUtils.readNonEmptyText({ value: input.botId });
    const workspaceId = resolveStoredWorkspaceId(input.workspaceId, botId);
    const nowMs = Date.now();
    const jobId = recordUtils.generateId20();
    this.db.insert(scheduledJobsTable).values({
      id: jobId, name: cleanName, intervalMinutes, prompt: cleanPrompt, workspaceId, botId,
      model: recordUtils.readNonEmptyText({ value: input.model }),
      createdFromSessionId: recordUtils.readNonEmptyText({ value: input.createdFromSessionId }),
      enabled: input.enabled === false ? 0 : 1,
      lastRunAt: null, lastSessionId: '', createdAt: nowMs, updatedAt: nowMs,
    }).run();

    const created = this.getJob(jobId);
    if (created === undefined) throw new Error('新建定时任务落库后回读失败');
    return created;
  }

  /** 局部更新指定定时任务的名称、间隔、指令、工作区、机器人、模型或启停状态。 */
  updateJob(input: SchedulerUpdateInput): ScheduledJob {
    const cleanId = input.id.trim();
    const existing = this.db.select().from(scheduledJobsTable).where(drizzle.eq(scheduledJobsTable.id, cleanId)).get();
    if (existing === undefined) throw new Error(`定时任务不存在：${cleanId}`);

    let nextName = existing.name;
    if (input.name !== undefined) {
      nextName = input.name.trim();
      if (nextName.length === 0) throw new Error('定时任务名称不能为空');
    }
    let nextInterval = existing.intervalMinutes;
    if (input.intervalMinutes !== undefined) nextInterval = assertValidIntervalMinutes(input.intervalMinutes);
    let nextPrompt = existing.prompt;
    if (input.prompt !== undefined) {
      nextPrompt = input.prompt.trim();
      if (nextPrompt.length === 0) throw new Error('定时任务指令 prompt 不能为空');
    }
    const nextBotId = input.botId !== undefined ? input.botId.trim() : existing.botId;
    let nextWorkspaceId = existing.workspaceId;
    if (input.workspaceId !== undefined) nextWorkspaceId = resolveStoredWorkspaceId(input.workspaceId, nextBotId);
    const nextModel = input.model !== undefined ? input.model.trim() : existing.model;
    let nextEnabled = existing.enabled;
    if (input.enabled !== undefined) nextEnabled = input.enabled ? 1 : 0;

    this.db.update(scheduledJobsTable).set({
      name: nextName, intervalMinutes: nextInterval, prompt: nextPrompt,
      workspaceId: nextWorkspaceId, botId: nextBotId, model: nextModel, enabled: nextEnabled, updatedAt: Date.now(),
    }).where(drizzle.eq(scheduledJobsTable.id, existing.id)).run();

    const updated = this.getJob(existing.id);
    if (updated === undefined) throw new Error('更新定时任务后回读失败');
    return updated;
  }

  /** 物理删除指定的定时扫描任务规则。 */
  deleteJob(id: string): SchedulerDeleteResult {
    const cleanId = id.trim();
    const existing = this.db.select().from(scheduledJobsTable).where(drizzle.eq(scheduledJobsTable.id, cleanId)).get();
    if (existing === undefined) throw new Error(`定时任务不存在：${cleanId}`);
    this.db.delete(scheduledJobsTable).where(drizzle.eq(scheduledJobsTable.id, existing.id)).run();
    return { deleted: true, id: existing.id };
  }

  /** 手动或定时立即触发指定任务，拉起带完整溯源 meta 的后台 `work` 会话并回写最近运行状态。 */
  triggerJobNow(jobId: string, nowMs?: number): SchedulerTriggerResult {
    // 1. 查询定时任务并统一解析生效机器人、模型与工作区归属
    const job = this.getJob(jobId);
    if (job === undefined) throw new Error(`定时任务不存在：${jobId.trim()}`);

    const resolved = this.bus.CallFn({
      from: 'scheduler', plugin: 'resources', fn: 'resolveBotAndModel',
      args: [{ botId: job.botId, model: job.model, strictBot: job.botId.length > 0 }],
      reason: `触发定时任务 ${job.id} 前统一解析目标机器人与生效模型`,
    });
    const workspaceId = job.workspaceId.trim() || resolved.workspace.trim() || DEFAULT_WORKSPACE_ID;
    const hasNow = typeof nowMs === 'number' && Number.isFinite(nowMs);
    const triggerAt = hasNow ? Math.trunc(nowMs) : Date.now();


    // 2. 创建带定时溯源 meta 的静默后台 work 会话并先落库记录 lastRunAt / lastSessionId
    const session = this.bus.CallFn({
      from: 'scheduler', plugin: 'sessions', fn: 'create',
      args: [{
        kind: 'work',
        model: resolved.model,
        originBotId: resolved.botId,
        currentBotId: resolved.botId,
        handledBotIds: [resolved.botId],
        meta: {
          botId: resolved.botId, botName: resolved.botName, workspace: workspaceId, workspaceId,
          channel: 'scheduler', silent: true, originBotId: resolved.botId, currentBotId: resolved.botId,
          handledBotIds: [resolved.botId], scheduledJobId: job.id, scheduledJobName: job.name,
          createdFromSessionId: job.createdFromSessionId,
        },
      }],
      reason: `定时任务 ${job.id} 触发创建后台 work 执行会话并记录全链路溯源`,
    });

    this.db.update(scheduledJobsTable)
      .set({ lastRunAt: triggerAt, lastSessionId: session.row.id, updatedAt: triggerAt })
      .where(drizzle.eq(scheduledJobsTable.id, job.id)).run();


    // 3. 归档同一定时任务超出保留上限的旧历史执行会话，投递指令并异步开跑
    this.archiveOlderJobSessions(job.id);
    session.send(job.prompt);
    void session.run().catch((err: unknown) => {
      const errText = recordUtils.getErrorMessage(err);
      console.error(`[scheduler] 定时任务 ${job.id} 后台会话 ${session.row.id} 执行失败：${errText}`);
      if (session.row.state === 'running') {
        try {
          session.stop(`定时执行异常中止：${errText}`);
        } catch {
          // 忽略异常收敛时的二次停机报错。
        }
      }
    }).finally(() => {
      this.archiveOlderJobSessions(job.id);
    });

    const updatedJob = this.getJob(job.id);
    if (updatedJob === undefined) throw new Error('更新定时任务执行记录后回读失败');
    return {
      ok: true, jobId: job.id, sessionId: session.row.id, workspaceId,
      botId: resolved.botId, model: resolved.model, triggeredAt: triggerAt, job: updatedJob,
    };
  }

  /** 自动归档同一定时任务下超出最近 `MAX_VISIBLE_RUNS_PER_JOB` 条的已结束历史会话，防止工作区侧栏刷屏。 */
  private archiveOlderJobSessions(jobId: string): void {
    try {
      const rows = this.bus.CallFn({
        from: 'scheduler', plugin: 'store', fn: 'queryAll',
        args: [{
          sql: "SELECT id, ext_json FROM sessions WHERE channel = 'scheduler' "
            + "AND state IN ('done', 'failed', 'stopped') "
            + "AND json_extract(meta_json, '$.scheduledJobId') = ? ORDER BY id DESC",
          params: [jobId],
        }],
        reason: `清理定时任务 ${jobId} 历史执行记录以防工作区侧栏刷屏`,
      });
      for (let idx = MAX_VISIBLE_RUNS_PER_JOB; idx < rows.length; idx += 1) {
        const row = rows[idx];
        const sid = typeof row?.id === 'string' ? row.id.trim() : '';
        if (sid.length === 0) continue;
        const rawExt = typeof row?.ext_json === 'string' ? row.ext_json : '';
        if (rawExt.includes('"archived":true')) continue;
        void this.bus.CallFn({
          from: 'scheduler', plugin: 'sessions', fn: 'setArchived',
          args: [{ sessionId: sid, archived: true }],
          reason: `定时任务 ${jobId} 超过最近 ${String(MAX_VISIBLE_RUNS_PER_JOB)} 条，自动归档旧会话 ${sid}`,
        }).catch(() => undefined);
      }
    } catch {
      // 忽略查询或停机期清理异常，避免影响主调度流程。
    }
  }

  /** 执行一次全量到期扫描，触发所有 `enabled=1` 且已到期且未在运行的定时任务（内置防重入保护）。 */
  scanDueJobs(nowMs?: number): SchedulerScanResult {
    // 1. 拉取全部已启用的定时任务规则
    const baseMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now();
    const enabledRows = this.db.select().from(scheduledJobsTable)
      .where(drizzle.eq(scheduledJobsTable.enabled, 1))
      .orderBy(drizzle.asc(scheduledJobsTable.createdAt), drizzle.asc(scheduledJobsTable.id)).all();


    // 2. 逐条核对间隔到期与上次会话防重入状态，安全触发到点任务
    const triggered: SchedulerTriggerResult[] = [];
    for (const row of enabledRows) {
      if (row.lastRunAt !== null && baseMs - row.lastRunAt < row.intervalMinutes * MS_PER_MINUTE) continue;
      let prevState = '';
      if (row.lastSessionId.length > 0) {
        const runningSess = this.bus.CallFn({
          from: 'scheduler', plugin: 'sessions', fn: 'peek', args: [row.lastSessionId],
          reason: `定时任务 ${row.id} 防重入检测上次会话运行状态`,
        });
        prevState = runningSess?.row.state ?? '';
      }
      if (prevState === 'running') continue;
      try {
        triggered.push(this.triggerJobNow(row.id, baseMs));
      } catch (err: unknown) {
        console.error(`[scheduler] 扫描触发定时任务 ${row.id}（${row.name}）失败：${recordUtils.getErrorMessage(err)}`);
      }
    }
    return { scanned: enabledRows.length, triggered };
  }

  /** 向 tools 骨架服务登记 scheduler_list / scheduler_create / scheduler_toggle 三个定时任务 AI 工具。 */
  private registerTools(): void {
    // 1. 登记定时扫描任务查询工具（scheduler_list）
    this.bus.CallFn({
      from: 'scheduler', plugin: 'tools', fn: 'register',
      args: [{
        name: 'scheduler_list', owner: 'scheduler',
        description: '列出当前全部后台定时扫描任务规则与最近一次执行状态，支持按启停状态或工作区筛选。',
        parameters: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: '可选：true 仅看已启用规则 / false 仅看已暂停规则' },
            workspaceId: { type: 'string', description: '可选：按归属工作区编号筛选定时任务' },
          },
          required: [],
        },
        sessionKinds: [...SCHEDULER_TOOL_SESSION_KINDS],
        run: (toolInput) => JSON.stringify(this.listJobs({
          enabled: typeof toolInput.args.enabled === 'boolean' ? toolInput.args.enabled : undefined,
          workspaceId: recordUtils.readOptionalText({ record: toolInput.args, key: 'workspaceId' }),
        })),
      }],
      reason: '初始化：登记 scheduler_list 工具供 AI 查看后台定时扫描任务',
    });


    // 2. 登记定时扫描任务创建工具（scheduler_create）
    this.bus.CallFn({
      from: 'scheduler', plugin: 'tools', fn: 'register',
      args: [{
        name: 'scheduler_create', owner: 'scheduler',
        description: '创建一条后台定时扫描任务（自动记入当前会话 ID 为来源溯源，缺省继承当前会话工作区）。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '必填：定时任务名称' },
            intervalMinutes: { type: 'integer', description: '必填：执行间隔分钟数（整数，最小 1）' },
            prompt: { type: 'string', description: '必填：每次到点发给后台 work 会话执行的指令与约束' },
            workspaceId: { type: 'string', description: '可选：归属工作区编号（省略则继承当前会话工作区）' },
            botId: { type: 'string', description: '可选：归属机器人 ID（省略则走默认机器人）' },
            model: { type: 'string', description: '可选：覆盖模型标识（省略则走机器人或全局默认模型）' },
            enabled: { type: 'boolean', description: '可选：初始启用状态（默认 true）' },
          },
          required: ['name', 'intervalMinutes', 'prompt'],
        },
        requiredParams: ['name', 'intervalMinutes', 'prompt'],
        sessionKinds: [...SCHEDULER_TOOL_SESSION_KINDS],
        run: (toolInput) => {
          const name = recordUtils.readOptionalText({ record: toolInput.args, key: 'name', allowEmpty: true });
          const prompt = recordUtils.readOptionalText({ record: toolInput.args, key: 'prompt', allowEmpty: true });
          if (name === undefined || prompt === undefined) throw new Error('参数 name 与 prompt 必须为字符串');
          const rawInterval = toolInput.args.intervalMinutes;
          if (typeof rawInterval !== 'number' || !Number.isInteger(rawInterval)) {
            throw new Error('参数 intervalMinutes 必须为整数');
          }
          const explicitWs = recordUtils.readOptionalText({ record: toolInput.args, key: 'workspaceId' });
          const workspaceId = explicitWs ?? (toolInput.session.getWorkspaceId() || DEFAULT_WORKSPACE_ID);
          const job = this.createJob({
            name, intervalMinutes: rawInterval, prompt, workspaceId,
            botId: recordUtils.readOptionalText({ record: toolInput.args, key: 'botId' }),
            model: recordUtils.readOptionalText({ record: toolInput.args, key: 'model' }),
            createdFromSessionId: toolInput.session.row.id,
            enabled: typeof toolInput.args.enabled === 'boolean' ? toolInput.args.enabled : undefined,
          });
          return JSON.stringify({ ok: true, job });
        },
      }],
      reason: '初始化：登记 scheduler_create 工具供 AI 新建后台定时扫描任务',
    });


    // 3. 登记定时扫描任务启停与删除工具（scheduler_toggle）
    this.bus.CallFn({
      from: 'scheduler', plugin: 'tools', fn: 'register',
      args: [{
        name: 'scheduler_toggle', owner: 'scheduler',
        description: '启停切换或删除指定后台定时扫描任务（delete=true 执行删除，否则按 enabled 启停或自动翻转）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '必填：目标定时任务 20 位编号' },
            enabled: { type: 'boolean', description: '可选：true 启用 / false 暂停（省略时翻转当前状态）' },
            delete: { type: 'boolean', description: '可选：设为 true 时删除该定时任务' },
          },
          required: ['id'],
        },
        requiredParams: ['id'],
        sessionKinds: [...SCHEDULER_TOOL_SESSION_KINDS],
        run: (toolInput) => {
          const id = recordUtils.readOptionalText({ record: toolInput.args, key: 'id', allowEmpty: true });
          if (id === undefined || id.trim().length === 0) throw new Error('参数 id 必须为非空字符串');
          if (toolInput.args.delete === true) {
            const deleted = this.deleteJob(id);
            return JSON.stringify({ ok: true, deleted: deleted.deleted, id: deleted.id });
          }
          let nextEnabled: boolean | undefined;
          if (typeof toolInput.args.enabled === 'boolean') nextEnabled = toolInput.args.enabled;
          if (nextEnabled === undefined) {
            const existing = this.getJob(id);
            if (existing === undefined) throw new Error(`定时任务不存在：${id.trim()}`);
            nextEnabled = !existing.enabled;
          }
          return JSON.stringify({ ok: true, job: this.updateJob({ id, enabled: nextEnabled }) });
        },
      }],
      reason: '初始化：登记 scheduler_toggle 工具供 AI 启停或删除后台定时扫描任务',
    });
  }
}
