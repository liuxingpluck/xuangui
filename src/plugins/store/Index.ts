/**
 * 积木 AI SQLite + Drizzle ORM 存储底座插件（Cordis Service: `store`，基于 Bun 原生 `bun:sqlite`，v0.8.106）：
 * 1. 核心职责：统一管理唯一 SQLite 连接、Drizzle ORM 实例、预编译语句 LRU 缓存（512 条）、原子事务与表注册台账；
 * 2. 表结构单源：提供 `buildCreateTableSql` / `registerDrizzleTable` 直接由 Drizzle `sqliteTable` 推导幂等建表 DDL；
 * 3. 性能与卸载保护：启用 `WAL + synchronous=NORMAL + temp_store=MEMORY + 32MB cache`，
 *    并用 `WeakRef` 追踪全部 `Statement` 在关库前统一 `finalize` + `wal_checkpoint(TRUNCATE)` 防止 Windows 句柄锁残留；
 * 4. 上下游协作：由 `src/flow/A1_Main.ts` 在 `enableStore !== false` 时挂载，被全部持久化插件经 Bus 调用。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Database, type SQLQueryBindings, type Statement } from 'bun:sqlite';
import * as cordis from 'cordis';
import { drizzle, type BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import { getTableConfig, type AnySQLiteTable } from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import type {
  ModuleManifest, StoreRegisterDrizzleTableInput, StoreRegisterTableInput,
  StoreRegisterTableResult, StoreSqlInput, StoreSqlRunResult,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 一、存储底座常量、安全表名校验与 Drizzle DDL 派生 =======================================

/** 默认 SQLite 数据库文件名（存放于 `<dataDir>/jimu.db`）。 */
export const DEFAULT_DB_FILE_NAME = 'jimu.db';
/** 系统表注册迁移台账表名、表名白名单正则、DDL 识别正则与语句 LRU 缓存上限。 */
const STORE_LEDGER_TABLE = '_store_tables';
const SAFE_TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const DDL_SQL_RE = /^\s*(?:CREATE|ALTER|DROP|PRAGMA|VACUUM)\b/iu;
const MAX_STMT_CACHE = 512;
/** 启动时统一执行的高性能 WAL PRAGMA 列表。 */
const INIT_PRAGMAS = [
  'PRAGMA journal_mode = WAL;', 'PRAGMA synchronous = NORMAL;', 'PRAGMA temp_store = MEMORY;',
  'PRAGMA cache_size = -32000;', 'PRAGMA busy_timeout = 5000;', 'PRAGMA foreign_keys = ON;',
] as const;

/** 迁移账本建表语句（预留 ext_json 扩展列）。 */
const STORE_LEDGER_DDL = `CREATE TABLE IF NOT EXISTS ${STORE_LEDGER_TABLE} (
  table_name TEXT PRIMARY KEY,
  plugin TEXT NOT NULL,
  create_sql TEXT NOT NULL,
  ext_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);`;

/** 校验物理表名符合白名单正则（防 DDL 标识拼接注入）。 */
function assertSafeTableName(tableName: string): string {
  const cleanName = tableName.trim();
  if (!SAFE_TABLE_NAME_RE.test(cleanName)) throw new Error(`[Store] 非法的数据表名称：${tableName}`);
  return cleanName;
}

/** 将 SQLite 原始绑定参数规整为 bun:sqlite 兼容的标量数组。 */
function normalizeSqlParams(params?: readonly unknown[]): SQLQueryBindings[] {
  if (params === undefined) return [];
  return params.map((item) => {
    if (item === undefined || item === null) return null;
    if (typeof item === 'boolean') return item ? 1 : 0;
    const isScalar = typeof item === 'string' || typeof item === 'number'
      || typeof item === 'bigint' || item instanceof Uint8Array;
    if (isScalar) return item;
    throw new Error(`[Store] 不支持的 SQL 参数类型：${typeof item}`);
  });
}

/** 格式化 SQLite 列默认值字面量（支持 string / number / boolean）。 */
function formatSqlDefault(value: unknown): string {
  if (typeof value === 'string') return ` DEFAULT '${value.replace(/'/gu, "''")}'`;
  if (typeof value === 'number' && Number.isFinite(value)) return ` DEFAULT ${String(value)}`;
  if (typeof value === 'boolean') return value ? ' DEFAULT 1' : ' DEFAULT 0';
  return '';
}

/** 从 Drizzle sqliteTable 定义直接派生幂等 `CREATE TABLE IF NOT EXISTS` DDL（唯一表结构真相源）。 */
export function buildCreateTableSql(table: AnySQLiteTable): string {
  const cfg = getTableConfig(table);
  const tableName = assertSafeTableName(cfg.name);
  const hasCompositePk = cfg.primaryKeys.length > 0;
  const defs: string[] = [];

  for (const col of cfg.columns) {
    const parts = [`${assertSafeTableName(col.name)} ${col.getSQLType().toUpperCase()}`];
    const isSinglePk = !hasCompositePk && col.primary;
    if (isSinglePk) parts.push('PRIMARY KEY');
    if (isSinglePk && (col as { readonly autoIncrement?: boolean }).autoIncrement === true) parts.push('AUTOINCREMENT');
    if (col.notNull && !isSinglePk) parts.push('NOT NULL');
    if (col.isUnique) parts.push('UNIQUE');
    const defClause = col.hasDefault && col.default !== undefined ? formatSqlDefault(col.default) : '';
    if (defClause.length > 0) parts.push(defClause.trim());
    defs.push(`  ${parts.join(' ')}`);
  }
  for (const pk of cfg.primaryKeys) {
    defs.push(`  PRIMARY KEY (${pk.columns.map((c) => assertSafeTableName(c.name)).join(', ')})`);
  }
  return `CREATE TABLE IF NOT EXISTS ${tableName} (\n${defs.join(',\n')}\n);`;
}

/** 追踪 bun:sqlite 生成的 Statement 弱引用，确保关库前统一 finalize 释放 Windows 句柄锁。 */
function trackPreparedStatements(rawDb: Database): { readonly finalizeAll: () => void } {
  const statementRefs = new Set<WeakRef<{ finalize: () => void }>>();
  const registry = new FinalizationRegistry<WeakRef<{ finalize: () => void }>>((ref) => { statementRefs.delete(ref); });
  const originPrepare = rawDb.prepare.bind(rawDb);
  const trackedPrepare = (sqlText: string, params?: SQLQueryBindings | SQLQueryBindings[]) => {
    let stmt;
    if (params === undefined) stmt = originPrepare(sqlText);
    else stmt = originPrepare(sqlText, params as SQLQueryBindings);
    const ref = new WeakRef(stmt);
    statementRefs.add(ref);
    registry.register(stmt, ref);
    return stmt;
  };
  Object.defineProperty(rawDb, 'prepare', { value: trackedPrepare, configurable: true, writable: true });

  return {
    finalizeAll() {
      for (const ref of statementRefs) {
        try { ref.deref()?.finalize(); } catch { /* 忽略已释放语句重复 finalize 异常 */ }
      }
      statementRefs.clear();
      const bunRuntime = recordUtils.toPlainObject(Reflect.get(globalThis, 'Bun'));
      if (typeof bunRuntime.gc === 'function') Reflect.apply(bunRuntime.gc, bunRuntime, [true]);
    },
  };
}


// ======================================= 二、存储底座服务类（Cordis Service: store） =======================================

/** Cordis 存储底座服务：统一管理唯一 `bun:sqlite` 连接、Drizzle ORM 实例、预编译语句缓存与业务表台账。 */
export class Store extends cordis.Service {
  /** 声明前置依赖 `resources`。 */
  static inject = ['resources'];

  /** 插件自声明能力清单：暴露共享 Drizzle `db`、路径、表登记、事务及参数化 SQL 原语。 */
  static manifest: ModuleManifest = {
    name: 'store', serviceKey: 'store',
    summary: '统一管理 bun:sqlite 连接与 Drizzle ORM 实例，支持 Drizzle 单源建表、事务与预编译语句缓存',
    inject: ['resources'], emits: [], listens: [],
    exports: [
      { name: 'dbPath', kind: 'readonly', description: '当前 SQLite 数据库文件路径' },
      { name: 'db', kind: 'readonly', description: '共享 Drizzle ORM 实例（供各插件自行定义表与查询）' },
      { name: 'registerTable', kind: 'method', description: '注册数据表：登记并幂等执行业务表 DDL 与索引' },
      { name: 'registerDrizzleTable', kind: 'method', description: '按 Drizzle Schema 自动生成并注册幂等建表 DDL' },
      { name: 'transaction', kind: 'method', description: '在单个 SQLite 原子事务内执行回调，避免多次 fsync' },
      { name: 'runSql', kind: 'method', description: '执行语句：执行参数化 SQL 写语句并返回影响行数' },
      { name: 'queryAll', kind: 'method', description: '查询多行：执行参数化 SQL 查询并返回普通对象数组' },
      { name: 'queryOne', kind: 'method', description: '查询单行：执行参数化 SQL 查询并返回首行对象或 undefined' },
    ],
  };

  readonly dbPath: string;
  readonly db: BunSQLiteDatabase;
  private readonly bus: busService.Bus;
  private readonly rawDb: Database;
  private readonly stmtTracker: { readonly finalizeAll: () => void };
  private readonly stmtCache = new Map<string, Statement<unknown, SQLQueryBindings[]>>();
  private closed = false;

  /** 构造并初始化 bun:sqlite + Drizzle ORM 底座，开启高性能 PRAGMA 并在卸载时释放句柄。 */
  constructor(ctx: cordis.Context, config: { readonly bus: busService.Bus; readonly dbPath?: string }) {
    super(ctx, 'store');
    this.bus = config.bus;
    const dataRoot = this.bus.ReadVal({
      from: 'store', plugin: 'resources', key: 'root', reason: '初始化：读取数据根目录以确定默认 jimu.db 存储路径',
    });
    const custom = config.dbPath?.trim() ?? '';
    if (custom.length > 0) this.dbPath = custom === ':memory:' ? ':memory:' : path.resolve(custom);
    else this.dbPath = path.join(dataRoot, DEFAULT_DB_FILE_NAME);
    if (this.dbPath !== ':memory:') fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    this.rawDb = new Database(this.dbPath);
    this.stmtTracker = trackPreparedStatements(this.rawDb);
    for (const pragma of INIT_PRAGMAS) this.rawDb.exec(pragma);
    this.rawDb.exec(STORE_LEDGER_DDL);
    this.db = drizzle({ client: this.rawDb });

    this.ctx.effect(() => () => {
      if (this.closed) return;
      this.closed = true;
      this.clearStmtCache();
      this.stmtTracker.finalizeAll();
      if (this.dbPath !== ':memory:') {
        try { this.rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 忽略只读库或无 WAL 告警 */ }
      }
      try { this.rawDb.close(); } catch { /* 忽略重复关闭句柄异常 */ }
    });
  }

  /** 注册数据表：幂等执行建表 DDL 与索引并记入 `_store_tables` 台账。 */
  registerTable(input: StoreRegisterTableInput): StoreRegisterTableResult {
    const pluginName = input.plugin.trim();
    if (pluginName.length === 0) throw new Error('[Store] registerTable 缺少 plugin 名称');
    const tableName = assertSafeTableName(input.name);
    if (input.createSql.trim().length === 0) throw new Error(`[Store] 数据表 ${tableName} 的 createSql 不能为空`);

    this.rawDb.exec(input.createSql);
    for (const indexSql of input.indexes ?? []) {
      if (indexSql.trim().length > 0) this.rawDb.exec(indexSql);
    }
    this.clearStmtCache();
    const upsertSql = `INSERT INTO ${STORE_LEDGER_TABLE} (table_name, plugin, create_sql, updated_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(table_name) DO UPDATE SET
  plugin = excluded.plugin, create_sql = excluded.create_sql, updated_at = excluded.updated_at;`;
    this.runSql({ sql: upsertSql, params: [tableName, pluginName, input.createSql, Date.now()] });
    return { plugin: pluginName, name: tableName, registered: true };
  }

  /** 直接基于 Drizzle sqliteTable 单一真相派生建表 DDL 并登记台账（消灭手工双写 CREATE SQL）。 */
  registerDrizzleTable(input: StoreRegisterDrizzleTableInput): StoreRegisterTableResult {
    const cfg = getTableConfig(input.table);
    return this.registerTable({
      plugin: input.plugin, name: cfg.name, createSql: buildCreateTableSql(input.table), indexes: input.indexes,
    });
  }

  /** 在单个 SQLite 原子事务内执行同步回调（支持嵌套自动走 SAVEPOINT）。 */
  transaction<T>(fn: () => T): T { return this.rawDb.transaction(fn)(); }

  /** 执行原生参数化 SQL 写语句（非 DDL 语句复用预编译语句缓存）。 */
  runSql(input: StoreSqlInput): StoreSqlRunResult {
    const bindings = normalizeSqlParams(input.params);
    if (DDL_SQL_RE.test(input.sql)) {
      const stmt = this.rawDb.prepare(input.sql);
      try {
        const res = stmt.run(...bindings);
        this.clearStmtCache();
        return { changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
      } finally { stmt.finalize(); }
    }
    const res = this.getCachedStmt(input.sql).run(...bindings);
    return { changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
  }

  /** 执行原生参数化 SELECT 查询并返回多行对象数组（复用预编译语句缓存）。 */
  queryAll(input: StoreSqlInput): Record<string, unknown>[] {
    return this.getCachedStmt(input.sql).all(...normalizeSqlParams(input.params)) as Record<string, unknown>[];
  }

  /** 执行原生参数化 SELECT 查询并返回首行对象或 undefined（复用预编译语句缓存）。 */
  queryOne(input: StoreSqlInput): Record<string, unknown> | undefined {
    const row = this.getCachedStmt(input.sql).get(...normalizeSqlParams(input.params));
    return row === null || row === undefined ? undefined : (row as Record<string, unknown>);
  }

  /** 获取或编译并缓存 SQL 语句句柄（超上限时驱逐最早条目并 finalize）。 */
  private getCachedStmt(sql: string): Statement<unknown, SQLQueryBindings[]> {
    const hit = this.stmtCache.get(sql);
    if (hit !== undefined) return hit;
    if (this.stmtCache.size >= MAX_STMT_CACHE) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        try { this.stmtCache.get(oldestKey)?.finalize(); } catch { /* 忽略已释放语句异常 */ }
        this.stmtCache.delete(oldestKey);
      }
    }
    const stmt = this.rawDb.prepare(sql) as Statement<unknown, SQLQueryBindings[]>;
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  /** 释放并清空全部缓存的预编译语句句柄（DDL 变更或关库前调用）。 */
  private clearStmtCache(): void {
    for (const stmt of this.stmtCache.values()) {
      try { stmt.finalize(); } catch { /* 忽略已释放语句异常 */ }
    }
    this.stmtCache.clear();
  }
}
