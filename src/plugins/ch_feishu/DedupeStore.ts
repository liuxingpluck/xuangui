/**
 * 飞书入站消息 SQLite 去重存储辅助类（归属 `ch_feishu` 插件）：
 * 1. 基于 Drizzle `sqliteTable` 单源定义 `feishu_dedupe` 表（复合主键 `(app_id, message_id)`）与创建时间索引；
 * 2. 提供 `tryClaim` 原子抢占、`releaseClaim` 前置异常释放、`cleanupExpired` 过期清理与后台定时巡检；
 * 3. 核心导出：`feishuDedupeTable`、`FEISHU_DEDUPE_CREATE_SQL`、`FEISHU_DEDUPE_INDEXES`、`FeishuDedupeStore`。
 * 上游调用方：`ch_feishu/Index.ts`、`scripts/checks/FeishuAndAuditProbes.ts`；
 * 下游依赖：`src/plugins/store/Index.ts`（建表 SQL 构造与 `store` 经总线执行 SQLite）。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import { buildCreateTableSql } from '../store/Index.ts';

//==========================================================
//  1. 常量与 Drizzle 去重表 Schema 定义
//==========================================================

/** 去重记录默认保留时长（7 天，超出后由后台巡检批量清理）。 */
export const DEFAULT_DEDUPE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** 后台自动清理过期去重记录的默认周期（6 小时）。 */
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 飞书入站消息去重表 Drizzle Schema（以 `(app_id, message_id)` 为复合主键保障幂等去重）。 */
export const feishuDedupeTable = sqliteCore.sqliteTable('feishu_dedupe', {
  appId: sqliteCore.text('app_id').notNull(),
  messageId: sqliteCore.text('message_id').notNull(),
  chatId: sqliteCore.text('chat_id').notNull(),
  createdAt: sqliteCore.integer('created_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
}, (t) => [sqliteCore.primaryKey({ columns: [t.appId, t.messageId] })]);

/** 由 Drizzle Schema 派生的建表 DDL（供迁移与自检引用）。 */
export const FEISHU_DEDUPE_CREATE_SQL = buildCreateTableSql(feishuDedupeTable);
/** 去重表按创建时间清理所需的二级索引清单。 */
export const FEISHU_DEDUPE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
] as const;

//==========================================================
//  2. 飞书入站消息原子去重存储器
//==========================================================

/** 飞书入站消息原子去重存储器：防止飞书断线重推或重复事件导致机器人重复回复。 */
export class FeishuDedupeStore {
  /** 总线门面，经 store 插件执行 SQLite 建表与读写。 */
  private readonly bus: busService.Bus;
  /** 后台过期清理定时器句柄（已 `unref`，不阻塞进程退出）。 */
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * 构造飞书入站消息原子去重存储器并按 Drizzle Schema 单源注册 `feishu_dedupe` 表。
   * 调用方：`ChFeishu` 构造函数。
   */
  constructor(deps: { readonly bus: busService.Bus /** 总线门面实例 */ }) {
    this.bus = deps.bus;
    this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'ch_feishu', table: feishuDedupeTable, indexes: FEISHU_DEDUPE_INDEXES }],
      reason: '初始化：按 Drizzle Schema 单源注册飞书入站消息原子去重表 feishu_dedupe',
    });
  }

  /**
   * 按 `(appId, messageId)` 原子抢占去重键（利用 `INSERT OR IGNORE` 保证并发安全）。
   * 首次抢占成功返回 `true`，重复消息返回 `false`。
   */
  tryClaim(input: {
    readonly messageId: string;    /** 飞书消息编号 */
    readonly appId: string;        /** 飞书应用编号 */
    readonly chatId: string;       /** 所属聊天编号 */
    readonly nowMs?: number;       /** 可选抢占时间戳 */
  }): boolean {
    const cleanMsgId = input.messageId.trim();
    const cleanAppId = input.appId.trim();
    if (cleanMsgId.length === 0 || cleanAppId.length === 0) return false;

    const hasNow = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs);
    const createdAt = hasNow ? Math.floor(input.nowMs) : Date.now();
    const sql = 'INSERT OR IGNORE INTO feishu_dedupe (app_id, message_id, chat_id, created_at) VALUES (?, ?, ?, ?);';
    const result = this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{ sql, params: [cleanAppId, cleanMsgId, input.chatId, createdAt] }], reason: '按应用与消息复合主键原子抢占飞书入站去重键',
    });
    return result.changes === 1;
  }

  /** 按 `(appId, messageId)` 释放去重键（仅在前置媒体下载或投递前瞬时失败时回滚，允许飞书重试）。 */
  releaseClaim(input: {
    readonly appId: string;        /** 飞书应用编号 */
    readonly messageId: string;    /** 飞书消息编号 */
  }): boolean {
    const cleanAppId = input.appId.trim();
    const cleanMsgId = input.messageId.trim();
    if (cleanAppId.length === 0 || cleanMsgId.length === 0) return false;

    const result = this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{
        sql: 'DELETE FROM feishu_dedupe WHERE app_id = ? AND message_id = ?;',
        params: [cleanAppId, cleanMsgId],
      }],
      reason: '入站前置处理瞬时失败，释放飞书消息去重键',
    });
    return result.changes > 0;
  }

  /** 清理超过保留期（默认 7 天）的历史去重记录并返回删除行数。 */
  cleanupExpired(input: {
    readonly nowMs?: number;       /** 可选基准毫秒时间 */
    readonly maxAgeMs?: number;    /** 可选保留时长毫秒数 */
  } = {}): number {
    const hasNow = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs);
    const nowMs = hasNow ? Math.floor(input.nowMs) : Date.now();
    const hasAge = typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0;
    const maxAgeMs = hasAge ? Math.floor(input.maxAgeMs) : DEFAULT_DEDUPE_MAX_AGE_MS;
    return this.bus.CallFn({
      from: 'ch_feishu', plugin: 'store', fn: 'runSql',
      args: [{ sql: 'DELETE FROM feishu_dedupe WHERE created_at < ?;', params: [nowMs - maxAgeMs] }],
      reason: '清理过期的飞书入站消息去重历史记录',
    }).changes;
  }

  /** 启动后台定期清理定时器（先停旧定时器防止重复注册，并调用 `unref()` 不阻断优雅退出）。 */
  startAutoCleanup(input: { readonly intervalMs?: number /** 可选扫描周期毫秒数 */ } = {}): void {
    this.stop();
    const hasInterval = typeof input.intervalMs === 'number'
      && Number.isFinite(input.intervalMs) && input.intervalMs > 0;
    const intervalMs = hasInterval ? Math.floor(input.intervalMs) : DEFAULT_CLEANUP_INTERVAL_MS;
    const timer = setInterval(() => {
      try {
        this.cleanupExpired();
      } catch (err: unknown) {
        console.warn(`[ch_feishu] 清理去重失败：${String(err)}`);
      }
    }, intervalMs);
    timer.unref();
    this.cleanupTimer = timer;
  }

  /** 停止后台定期清理定时器（插件卸载停机时调用）。 */
  stop(): void {
    if (this.cleanupTimer !== undefined) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }
}
