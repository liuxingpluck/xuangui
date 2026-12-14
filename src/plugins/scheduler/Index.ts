/**
 * 积木 AI 极简后台定时扫描插件（Cordis Service: `scheduler`，v0.8.106）：
 * 1. 核心职责：按 Drizzle 单源定义托管 `scheduled_jobs` 表、提供 30 秒轻量扫描循环、内置防重入保护，
 *    并在到点或手动触发时拉起带全链路溯源 `meta` 的后台 `work` 会话；
 * 2. 拥有数据表与常量：`scheduledJobsTable`、`DEFAULT_SCAN_INTERVAL_MS`（30s）、`MIN_INTERVAL_MINUTES`（1 分钟）；
 * 3. 核心导出：`scheduledJobsTable`、`Scheduler`（暴露 7 个管理方法与 3 个定时任务 AI 工具）；
 * 4. 上下游协作：依赖 `store`、`resources`、`sessions`、`tools`，被 `ch_web_api` 路由与 AI 会话调用。
 */
import { triggerJobNow, scanDueJobs } from '../../flow/E1_Scheduler.ts';
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import type {
  ModuleManifest, ScheduledJob, SchedulerCreateInput, SchedulerDeleteResult,
  SchedulerListQuery, SchedulerListResult, SchedulerUpdateInput, ToolSpec,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ====================================== 一、定时扫描常量与 scheduled_jobs Drizzle Schema ======================================

/** 后台定时扫描默认轮询周期（30s）、默认工作区、最小执行间隔（1 分钟）及侧栏保留历史条数上限。 */
const DEFAULT_SCAN_INTERVAL_MS = 30_000;
const DEFAULT_WORKSPACE_ID = 'default';
const MIN_INTERVAL_MINUTES = 1;
const SCHEDULER_TOOL_SESSION_KINDS = ['front', 'work'] as const;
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


// ======================================= 二、行转换与参数校验辅助 =======================================

/** 将 Drizzle 查询出的 scheduled_jobs 行转换为对外 ScheduledJob 契约对象。 */
function rowToJob(dbRow: typeof scheduledJobsTable.$inferSelect): ScheduledJob {
  return {
    id: dbRow.id, name: dbRow.name, intervalMinutes: dbRow.intervalMinutes, prompt: dbRow.prompt,
    workspaceId: dbRow.workspaceId, botId: dbRow.botId, model: dbRow.model,
    createdFromSessionId: dbRow.createdFromSessionId, enabled: dbRow.enabled === 1,
    lastRunAt: dbRow.lastRunAt, lastSessionId: dbRow.lastSessionId,
    createdAt: dbRow.createdAt, updatedAt: dbRow.updatedAt,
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


// ====================================== 三、后台定时扫描服务类（Cordis Service: scheduler） ======================================

/** Cordis 极简后台定时扫描服务：统一管理 `scheduled_jobs` 规则、30 秒轻量扫描与 AI 定时工具。 */
export class Scheduler extends cordis.Service {
  /** 声明前置依赖 `store`、`resources`、`sessions` 与 `tools`。 */
  static inject = ['store', 'resources', 'sessions', 'tools'];

  /** 插件自声明能力清单：暴露定时任务增删改查、手动立即触发与到期扫描方法白名单。 */
  static manifest: ModuleManifest = {
    name: 'scheduler', serviceKey: 'scheduler',
    summary: '提供极简后台定时扫描任务持久化、30 秒到期触发后台 work 会话与定时任务 AI 工具',
    inject: ['store', 'resources', 'sessions', 'tools'], emits: [], listens: [],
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

  readonly bus: busService.Bus;
  private readonly db: BunSQLiteDatabase;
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
      const customMs = config.scanIntervalMs;
      let intervalMs = DEFAULT_SCAN_INTERVAL_MS;
      if (typeof customMs === 'number' && Number.isFinite(customMs) && customMs > 0) intervalMs = Math.floor(customMs);
      this.scanTimer = setInterval(() => {
        try { this.scanDueJobs(); } catch (err: unknown) {
          console.error(`[scheduler] 定时扫描循环执行失败：${recordUtils.getErrorMessage(err)}`);
        }
      }, intervalMs);
      this.scanTimer.unref?.();
    }
    this.ctx.effect(() => () => {
      if (this.scanTimer !== undefined) { clearInterval(this.scanTimer); this.scanTimer = undefined; }
    });
  }

  /** 按主键查询单条定时任务原始行。 */
  private findJobRow(id: string): typeof scheduledJobsTable.$inferSelect | undefined {
    return this.db.select().from(scheduledJobsTable).where(drizzle.eq(scheduledJobsTable.id, id)).get();
  }

  /** 列出全部或按启停/工作区筛选后的定时扫描任务规则（按创建时间倒序）。 */
  listJobs(query?: SchedulerListQuery): SchedulerListResult {
    const rows = this.db.select().from(scheduledJobsTable)
      .orderBy(drizzle.desc(scheduledJobsTable.createdAt), drizzle.desc(scheduledJobsTable.id)).all();
    const enabledFilter = typeof query?.enabled === 'boolean' ? query.enabled : undefined;
    const workspaceFilter = recordUtils.readNonEmptyText({ value: query?.workspaceId });
    const jobs = rows.map(rowToJob).filter((job) => {
      if (enabledFilter !== undefined && job.enabled !== enabledFilter) return false;
      return !(workspaceFilter.length > 0 && job.workspaceId !== workspaceFilter);
    });
    return { ok: true, count: jobs.length, jobs };
  }

  /** 按 20 位编号查询单条定时扫描任务规则（不存在返回 undefined）。 */
  getJob(id: string): ScheduledJob | undefined {
    const cleanId = id.trim();
    if (cleanId.length === 0) return undefined;
    const row = this.findJobRow(cleanId);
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
    const existing = this.findJobRow(cleanId);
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
    const nextEnabled = input.enabled !== undefined ? Number(Boolean(input.enabled)) : existing.enabled;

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
    const existing = this.findJobRow(cleanId);
    if (existing === undefined) throw new Error(`定时任务不存在：${cleanId}`);
    this.db.delete(scheduledJobsTable).where(drizzle.eq(scheduledJobsTable.id, existing.id)).run();
    return { deleted: true, id: existing.id };
  }

  /** 手动立即触发指定定时任务，委托 E1_Scheduler 执行。 */
  triggerJobNow(jobId: string, nowMs?: number) { return triggerJobNow({ scheduler: this, jobId, nowMs }); }

  /** 执行一次到期扫描并触发全部到点定时任务，委托 E1_Scheduler 执行。 */
  scanDueJobs(nowMs?: number) { return scanDueJobs({ scheduler: this, nowMs }); }

  /** 持久化本次触发时间和会话号，供下一次扫描防重入。 */
  recordRun({ jobId, sessionId, triggerAt }: { jobId: string; sessionId: string; triggerAt: number }): void {
    this.db.update(scheduledJobsTable)
      .set({ lastRunAt: triggerAt, lastSessionId: sessionId, updatedAt: triggerAt })
      .where(drizzle.eq(scheduledJobsTable.id, jobId)).run();
  }

  /** 自动归档同一定时任务下超出最近 `MAX_VISIBLE_RUNS_PER_JOB` 条的已结束历史会话，防止工作区侧栏刷屏。 */
  archiveOlderJobSessions(jobId: string): void {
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
        const rawExt = typeof row?.ext_json === 'string' ? row.ext_json : '';
        if (sid.length === 0 || rawExt.includes('"archived":true')) continue;
        void this.bus.CallFn({
          from: 'scheduler', plugin: 'sessions', fn: 'setArchived',
          args: [{ sessionId: sid, archived: true }],
          reason: `定时任务 ${jobId} 超过最近 ${String(MAX_VISIBLE_RUNS_PER_JOB)} 条，自动归档旧会话 ${sid}`,
        }).catch(() => undefined);
      }
    } catch { /* 忽略查询或停机期清理异常 */ }
  }

  /** 按创建时间和编号返回已启用任务。 */
  listEnabledJobs() {
    return this.db.select().from(scheduledJobsTable)
      .where(drizzle.eq(scheduledJobsTable.enabled, 1))
      .orderBy(drizzle.asc(scheduledJobsTable.createdAt), drizzle.asc(scheduledJobsTable.id)).all();
  }

  /** 向 tools 骨架服务登记 scheduler_list / scheduler_create / scheduler_toggle 三个定时任务 AI 工具。 */
  private registerTools(): void {
    const { objSchema, pStr, pBool, pNum, readOptionalText } = recordUtils;
    const optStr = (record: Record<string, unknown>, key: string, allowEmpty = false): string | undefined => (
      readOptionalText({ record, key, allowEmpty })
    );
    const addTool = (spec: Omit<ToolSpec, 'owner' | 'sessionKinds'>, reason: string): void => {
      this.bus.CallFn({
        from: 'scheduler', plugin: 'tools', fn: 'register',
        args: [{ ...spec, owner: 'scheduler', sessionKinds: [...SCHEDULER_TOOL_SESSION_KINDS] }], reason,
      });
    };

    addTool({
      name: 'scheduler_list',
      description: '列出当前全部后台定时扫描任务规则与最近一次执行状态，支持按启停状态或工作区筛选。',
      parameters: objSchema({
        enabled: pBool('可选：true 仅看已启用规则 / false 仅看已暂停规则'),
        workspaceId: pStr('可选：按归属工作区编号筛选定时任务'),
      }),
      run: (toolInput) => JSON.stringify(this.listJobs({
        enabled: typeof toolInput.args.enabled === 'boolean' ? toolInput.args.enabled : undefined,
        workspaceId: optStr(toolInput.args, 'workspaceId'),
      })),
    }, '初始化：登记 scheduler_list 工具供 AI 查看后台定时扫描任务');

    addTool({
      name: 'scheduler_create',
      description: '创建一条后台定时扫描任务（自动记入当前会话 ID 为来源溯源，缺省继承当前会话工作区）。',
      requiredParams: ['name', 'intervalMinutes', 'prompt'],
      parameters: objSchema({
        name: pStr('必填：定时任务名称'), intervalMinutes: pNum('必填：执行间隔分钟数（整数，最小 1）', true),
        prompt: pStr('必填：每次到点发给后台 work 会话执行的指令与约束'),
        workspaceId: pStr('可选：归属工作区编号（省略则继承当前会话工作区）'),
        botId: pStr('可选：归属机器人 ID（省略则走默认机器人）'),
        model: pStr('可选：覆盖模型标识（省略则走机器人或全局默认模型）'),
        enabled: pBool('可选：初始启用状态（默认 true）'),
      }, ['name', 'intervalMinutes', 'prompt']),
      run: (toolInput) => {
        const a = toolInput.args;
        const [name, prompt] = [optStr(a, 'name', true), optStr(a, 'prompt', true)];
        if (name === undefined || prompt === undefined) throw new Error('参数 name 与 prompt 必须为字符串');
        if (typeof a.intervalMinutes !== 'number' || !Number.isInteger(a.intervalMinutes)) {
          throw new Error('参数 intervalMinutes 必须为整数');
        }
        const workspaceId = optStr(a, 'workspaceId') ?? (toolInput.session.getWorkspaceId() || DEFAULT_WORKSPACE_ID);
        let enabled: boolean | undefined;
        if (typeof a.enabled === 'boolean') enabled = a.enabled;
        const job = this.createJob({
          name, intervalMinutes: a.intervalMinutes, prompt, workspaceId,
          botId: optStr(a, 'botId'), model: optStr(a, 'model'),
          createdFromSessionId: toolInput.session.row.id, enabled,
        });
        return JSON.stringify({ ok: true, job });
      },
    }, '初始化：登记 scheduler_create 工具供 AI 新建后台定时扫描任务');

    addTool({
      name: 'scheduler_toggle',
      description: '启停切换或删除指定后台定时扫描任务（delete=true 执行删除，否则按 enabled 启停或自动翻转）。',
      requiredParams: ['id'],
      parameters: objSchema({
        id: pStr('必填：目标定时任务 20 位编号'),
        enabled: pBool('可选：true 启用 / false 暂停（省略时翻转当前状态）'),
        delete: pBool('可选：设为 true 时删除该定时任务'),
      }, ['id']),
      run: (toolInput) => {
        const a = toolInput.args;
        const id = optStr(a, 'id', true);
        if (!id?.trim()) throw new Error('参数 id 必须为非空字符串');
        if (a.delete === true) {
          const deleted = this.deleteJob(id);
          return JSON.stringify({ ok: true, deleted: deleted.deleted, id: deleted.id });
        }
        let nextEnabled: boolean | undefined;
        if (typeof a.enabled === 'boolean') nextEnabled = a.enabled;
        if (nextEnabled === undefined) {
          const existing = this.getJob(id);
          if (existing === undefined) throw new Error(`定时任务不存在：${id.trim()}`);
          nextEnabled = !existing.enabled;
        }
        return JSON.stringify({ ok: true, job: this.updateJob({ id, enabled: nextEnabled }) });
      },
    }, '初始化：登记 scheduler_toggle 工具供 AI 启停或删除后台定时扫描任务');
  }
}
