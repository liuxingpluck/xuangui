/** 飞书入站消息 SQLite 去重存储辅助类（归属 `ch_feishu` 插件，复合主键 `(app_id, message_id)`）。 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';


// ======================================= 1. 常量与 Drizzle 去重表 Schema 定义 =======================================

export const DEFAULT_DEDUPE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const feishuDedupeTable = sqliteCore.sqliteTable('feishu_dedupe', {
  appId: sqliteCore.text('app_id').notNull(),
  messageId: sqliteCore.text('message_id').notNull(),
  chatId: sqliteCore.text('chat_id').notNull(),
  createdAt: sqliteCore.integer('created_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
}, (t) => [sqliteCore.primaryKey({ columns: [t.appId, t.messageId] })]);

export const FEISHU_DEDUPE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
] as const;


// ======================================= 2. 飞书入站消息原子去重存储器 =======================================

/** 飞书入站消息原子去重存储器：防止飞书断线重推或重复事件导致机器人重复回复。 */
export class FeishuDedupeStore {
  private readonly bus: busService.Bus;
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;

  /** 构造飞书入站消息原子去重存储器并按 Drizzle Schema 单源注册 `feishu_dedupe` 表。 */
  constructor(deps: { readonly bus: busService.Bus /** 总线门面实例 */ }) {
    this.bus = deps.bus;
    this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'ch_feishu', table: feishuDedupeTable, indexes: FEISHU_DEDUPE_INDEXES }],
      reason: '初始化：按 Drizzle Schema 单源注册飞书入站消息原子去重表 feishu_dedupe',
    });
  }

  /** 执行去重表写 SQL 并返回受影响行数。 */
  private runChanges(sql: string, params: readonly unknown[], reason: string): number {
    return this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql', args: [{ sql, params: [...params] }], reason,
    }).changes;
  }

  /** 按 `(appId, messageId)` 原子抢占去重键（首次成功返回 `true`，重复返回 `false`）。 */
  tryClaim(input: {
    readonly messageId: string;    /** 飞书消息编号 */
    readonly appId: string;        /** 飞书应用编号 */
    readonly chatId: string;       /** 所属聊天编号 */
    readonly nowMs?: number;       /** 可选抢占时间戳 */
  }): boolean {
    const cleanMsgId = input.messageId.trim();
    const cleanAppId = input.appId.trim();
    if (cleanMsgId.length === 0 || cleanAppId.length === 0) return false;
    let createdAt = Date.now();
    if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) createdAt = Math.floor(input.nowMs);
    const sql = 'INSERT OR IGNORE INTO feishu_dedupe (app_id, message_id, chat_id, created_at) VALUES (?, ?, ?, ?);';
    return this.runChanges(sql, [cleanAppId, cleanMsgId, input.chatId, createdAt], '原子抢占飞书入站去重键') === 1;
  }

  /** 按 `(appId, messageId)` 释放去重键（仅在前置媒体下载或投递前瞬时失败时回滚，允许飞书重试）。 */
  releaseClaim(input: {
    readonly appId: string;        /** 飞书应用编号 */
    readonly messageId: string;    /** 飞书消息编号 */
  }): boolean {
    const cleanAppId = input.appId.trim();
    const cleanMsgId = input.messageId.trim();
    if (cleanAppId.length === 0 || cleanMsgId.length === 0) return false;
    return this.runChanges(
      'DELETE FROM feishu_dedupe WHERE app_id = ? AND message_id = ?;', [cleanAppId, cleanMsgId], '释放飞书消息去重键',
    ) > 0;
  }

  /** 清理超过保留期（默认 7 天）的历史去重记录并返回删除行数。 */
  cleanupExpired(input: {
    readonly nowMs?: number;       /** 可选基准毫秒时间 */
    readonly maxAgeMs?: number;    /** 可选保留时长毫秒数 */
  } = {}): number {
    let nowMs = Date.now();
    if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) nowMs = Math.floor(input.nowMs);
    let maxAgeMs = DEFAULT_DEDUPE_MAX_AGE_MS;
    if (typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0) {
      maxAgeMs = Math.floor(input.maxAgeMs);
    }
    return this.runChanges('DELETE FROM feishu_dedupe WHERE created_at < ?;', [nowMs - maxAgeMs], '清理过期去重记录');
  }

  /** 启动后台定期清理定时器（先停旧定时器防止重复注册，并调用 `unref()` 不阻断优雅退出）。 */
  startAutoCleanup(input: { readonly intervalMs?: number /** 可选扫描周期毫秒数 */ } = {}): void {
    this.stop();
    let intervalMs = DEFAULT_CLEANUP_INTERVAL_MS;
    if (typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs) && input.intervalMs > 0) {
      intervalMs = Math.floor(input.intervalMs);
    }
    const timer = setInterval(() => {
      try { this.cleanupExpired(); } catch (err: unknown) { console.warn(`[ch_feishu] 清理去重失败：${String(err)}`); }
    }, intervalMs);
    timer.unref();
    this.cleanupTimer = timer;
  }

  /** 停止后台定期清理定时器（插件卸载停机时调用）。 */
  stop(): void {
    if (this.cleanupTimer !== undefined) { clearInterval(this.cleanupTimer); this.cleanupTimer = undefined; }
  }
}
