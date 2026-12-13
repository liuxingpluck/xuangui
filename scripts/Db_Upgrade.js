// @ts-check
/**
 * 积木 AI 独立数据库增量升级脚本（面向 Bun 原生 `bun:sqlite`，`bun scripts/Db_Upgrade.js`）：
 * 1. 运行时 `store` 插件仅做 `CREATE TABLE IF NOT EXISTS` 而绝不执行 `ALTER TABLE`；
 * 2. 历史库缺列补齐（`ext_json` / 多 Bot 三列 / `workspace_id`）、索引补建与 `workspace_id` 幂等回填统一收口至本脚本；
 * 3. 支持 `--dry-run` 只读预览变更计划，并内置目录穿越与受保护历史目录护栏；
 * 4. 核心导出：`parseDbUpgradeArgs`、`runDbUpgrade`、`runDbUpgradeCli`。
 * 上游调用方：`npm run db:upgrade`、`scripts/checks/WorkspaceFeatureProbes.ts`、`scripts/checks/FeishuAndAuditProbes.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as util from 'node:util';
import { Database } from 'bun:sqlite';

//==========================================================
//  1. 升级常量与增量列/索引规则表
//==========================================================

/** 默认运行时数据目录名称。 */
const DEFAULT_DATA_DIR = 'jimubotsData';
/** 默认 SQLite 主数据库文件名。 */
const DEFAULT_DB_FILE = 'jimu.db';
/** 安全 SQLite 标识符校验正则（防 SQL 注入）。 */
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** 禁止脚本触碰的历史归档目录段黑名单。 */
const FORBIDDEN_SEGMENTS = new Set(['legacydata']);
/** 已知内建核心业务表清单（即使 `_store_tables` 尚未记录也会纳入检查）。 */
const BUILTIN_UPGRADE_TABLES = ['_store_tables', 'sessions', 'messages', 'bot_messages', 'workspaces', 'web_preferences', 'feishu_dedupe'];

/** 所有受控业务表统一要求的通用扩展列规则。 */
const COMMON_COLUMN_RULES = [
  { column: 'ext_json', alterSqlSuffix: "TEXT NOT NULL DEFAULT '{}'", label: '预留 ext_json 冗余扩展列' },
];

/** @type {Readonly<Record<string, readonly { readonly column: string, readonly alterSqlSuffix: string, readonly label: string }[]>>} */
const TABLE_SPECIFIC_COLUMN_RULES = {
  sessions: [
    { column: 'origin_bot_id', alterSqlSuffix: "TEXT NOT NULL DEFAULT ''", label: '多 Bot 来源机器人 ID 列' },
    { column: 'current_bot_id', alterSqlSuffix: "TEXT NOT NULL DEFAULT ''", label: '多 Bot 当前处理机器人 ID 列' },
    { column: 'handled_bot_ids', alterSqlSuffix: "TEXT NOT NULL DEFAULT '[]'", label: '多 Bot 历史处理轨迹 JSON 列' },
    { column: 'workspace_id', alterSqlSuffix: "TEXT NOT NULL DEFAULT ''", label: '工作区关联标识列' },
  ],
};

/** @type {Readonly<Record<string, readonly { readonly indexName: string, readonly sql: string, readonly label: string }[]>>} */
const TABLE_INDEX_RULES = {
  sessions: [{ indexName: 'idx_sessions_workspace_id', sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);', label: '会话按工作区标识倒序索引' }],
  bot_messages: [{ indexName: 'idx_bot_messages_bot_created', sql: 'CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_created ON bot_messages(bot_id, created_at DESC, id DESC);', label: '机器人聊天流按时间倒序分页复合索引' }],
  feishu_dedupe: [{ indexName: 'idx_feishu_dedupe_created', sql: 'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);', label: '飞书消息去重表过期时间清理索引' }],
};

//==========================================================
//  2. 路径护栏、CLI 参数解析与增量升级事务执行
//==========================================================

/** 校验输入路径安全性，阻止 `..` 目录穿越及触碰受保护目录。 @param {string} rawPath */
function assertSafeTargetPath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) throw new Error('[db:upgrade] 目标路径不能为空');
  const allSegs = [trimmed, path.resolve(trimmed)].flatMap((c) => c.split(/[\\/]+/u));
  if (allSegs.includes('..')) throw new Error(`[db:upgrade] 禁止包含目录穿越段 \`..\`：${rawPath}`);
  for (const seg of allSegs) {
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) throw new Error(`[db:upgrade] 禁止触碰受保护历史目录 ${seg}：${path.resolve(trimmed)}`);
  }
}

/** 解析命令行参数为升级运行配置。 @param {readonly string[]} argv */
export function parseDbUpgradeArgs(argv) {
  const parsed = util.parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: { data: { type: 'string' }, db: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  const dataDir = parsed.values.data?.trim() || DEFAULT_DATA_DIR;
  const dryRun = parsed.values['dry-run'] === true;
  const help = parsed.values.help === true;
  let dbPath = path.join(path.resolve(dataDir), DEFAULT_DB_FILE);
  if (parsed.values.db !== undefined && parsed.values.db.trim().length > 0) {
    const customDb = parsed.values.db.trim();
    dbPath = customDb === ':memory:' ? ':memory:' : path.resolve(customDb);
  }
  if (!help) {
    assertSafeTargetPath(dataDir);
    if (dbPath !== ':memory:') assertSafeTargetPath(dbPath);
  }
  return { dataDir, dbPath, dryRun, help };
}

/** 预编译只读查询并在结束后立即 finalize。 @param {import('bun:sqlite').Database} db @param {string} sqlText @returns {Array<Record<string, unknown>>} */
function queryAll(db, sqlText) {
  const stmt = db.prepare(sqlText);
  try { return /** @type {Array<Record<string, unknown>>} */ (stmt.all()); }
  finally { stmt.finalize(); }
}

/** 解析历史会话行应回填的 workspace_id。 @param {Record<string, unknown>} row */
function resolveLegacyWorkspaceId(row) {
  if (typeof row.meta_json === 'string' && row.meta_json.trim().length > 0) {
    try {
      const decoded = /** @type {unknown} */ (JSON.parse(row.meta_json));
      if (typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) {
        const metaObj = /** @type {Record<string, unknown>} */ (decoded);
        if (typeof metaObj.workspaceId === 'string' && metaObj.workspaceId.trim().length > 0) return metaObj.workspaceId.trim();
        if (typeof metaObj.workspace === 'string' && metaObj.workspace.trim().length > 0) return metaObj.workspace.trim();
      }
    } catch { /* 忽略损坏 meta_json */ }
  }
  return typeof row.workspace === 'string' && row.workspace.trim().length > 0 ? row.workspace.trim() : 'default';
}

/** 幂等批量回填 sessions 表中 workspace_id 为空串的历史行（事务内调用）。 @param {import('bun:sqlite').Database} db */
function backfillSessionWorkspaceIds(db) {
  const sel = db.prepare("SELECT rowid AS rid, id, workspace, meta_json FROM sessions WHERE workspace_id = '' AND rowid > ? ORDER BY rowid ASC LIMIT 500;");
  const upd = db.prepare('UPDATE sessions SET workspace_id = ? WHERE id = ?;');
  try {
    let cursor = 0;
    for (;;) {
      const rows = /** @type {Array<Record<string, unknown>>} */ (sel.all(cursor));
      if (rows.length === 0) break;
      for (const row of rows) {
        const rid = Number(row.rid);
        if (Number.isFinite(rid) && rid > cursor) cursor = rid;
        if (typeof row.id === 'string' && row.id.length > 0) upd.run(resolveLegacyWorkspaceId(row), row.id);
      }
      if (rows.length < 500) break;
    }
  } finally { sel.finalize(); upd.finalize(); }
}

/**
 * 执行一次幂等增量结构检查与缺列补齐升级（支持 `--dry-run` 只读演练与 `BEGIN IMMEDIATE` 事务原子提交）。
 * @param {{ readonly dbPath: string, readonly dryRun?: boolean }} options
 * @returns {{ readonly status: 'missing-db' | 'up-to-date' | 'planned' | 'upgraded', readonly dbPath: string, readonly actions: readonly string[], readonly sqlList: readonly string[] }}
 */
export function runDbUpgrade(options) {
  // 1. 校验数据库存在性并按 dry-run 模式只读或读写打开连接
  const dryRun = options.dryRun === true;
  if (options.dbPath !== ':memory:' && !fs.existsSync(options.dbPath)) {
    return { status: 'missing-db', dbPath: options.dbPath, actions: [], sqlList: [] };
  }
  const activeDb = dryRun && options.dbPath !== ':memory:' ? new Database(options.dbPath, { readonly: true }) : new Database(options.dbPath);
  try {
    // 2. 收集库中全部受检业务表（内建表 + _store_tables 登记表）
    activeDb.exec('PRAGMA busy_timeout = 5000;');
    const existingSet = new Set(
      queryAll(activeDb, "SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((r) => r.name).filter((n) => typeof n === 'string' && SAFE_IDENT_RE.test(n)),
    );
    /** @type {Set<string>} */
    const targetTables = new Set();
    for (const name of BUILTIN_UPGRADE_TABLES) { if (existingSet.has(name)) targetTables.add(name); }
    const ledgerRows = existingSet.has('_store_tables') ? queryAll(activeDb, 'SELECT table_name FROM _store_tables') : [];
    for (const r of ledgerRows) {
      if (typeof r.table_name === 'string' && existingSet.has(r.table_name)) targetTables.add(r.table_name);
    }


    // 3. 逐表比对缺失列、缺失索引与 sessions.workspace_id 待回填条数
    /** @type {string[]} */ const actions = [];
    /** @type {string[]} */ const sqlList = [];
    let pendingWorkspaceBackfill = 0;

    for (const tableName of targetTables) {
      if (!SAFE_IDENT_RE.test(tableName)) throw new Error(`[db:upgrade] 非法表名：${tableName}`);
      const existingCols = new Set(queryAll(activeDb, `PRAGMA table_info("${tableName}");`).map((r) => String(r.name || '')));
      const missingColRules = [...COMMON_COLUMN_RULES, ...(TABLE_SPECIFIC_COLUMN_RULES[tableName] ?? [])]
        .filter((rule) => !existingCols.has(rule.column));
      for (const rule of missingColRules) {
        sqlList.push(`ALTER TABLE "${tableName}" ADD COLUMN ${rule.column} ${rule.alterSqlSuffix};`);
        actions.push(`${tableName}.${rule.column}（${rule.label}）`);
      }

      const indexRules = TABLE_INDEX_RULES[tableName] ?? [];
      const existingIdx = indexRules.length > 0
        ? new Set(queryAll(activeDb, `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${tableName}';`).map((r) => String(r.name)))
        : new Set();
      for (const idxRule of indexRules.filter((r) => !existingIdx.has(r.indexName))) {
        sqlList.push(idxRule.sql);
        actions.push(`${tableName}@${idxRule.indexName}（${idxRule.label}）`);
      }

      if (tableName === 'sessions') {
        const cntSql = existingCols.has('workspace_id') ? "SELECT COUNT(*) AS cnt FROM sessions WHERE workspace_id = '';" : 'SELECT COUNT(*) AS cnt FROM sessions;';
        const cnt = Number(queryAll(activeDb, cntSql)[0]?.cnt);
        pendingWorkspaceBackfill = Number.isFinite(cnt) && cnt > 0 ? cnt : 0;
        if (pendingWorkspaceBackfill > 0) actions.push(`sessions.workspace_id（回填 ${String(pendingWorkspaceBackfill)} 条历史会话工作区关联）`);
      }
    }
    if (sqlList.length === 0 && pendingWorkspaceBackfill === 0) return { status: 'up-to-date', dbPath: options.dbPath, actions, sqlList };
    if (dryRun) return { status: 'planned', dbPath: options.dbPath, actions, sqlList };


    // 4. 在单个 IMMEDIATE 事务中顺序执行补列、建索引与历史回填（异常自动回滚）
    activeDb.exec('BEGIN IMMEDIATE;');
    try {
      for (const alterSql of sqlList) activeDb.exec(alterSql);
      if (pendingWorkspaceBackfill > 0) backfillSessionWorkspaceIds(activeDb);
      activeDb.exec('COMMIT;');
    } catch (txError) {
      try { activeDb.exec('ROLLBACK;'); } catch { /* 忽略回滚二次错误 */ }
      throw txError;
    }
    return { status: 'upgraded', dbPath: options.dbPath, actions, sqlList };
  } finally {
    activeDb.close(true);
  }
}

/** 运行数据库升级 CLI 主入口并输出清晰可读的执行摘要。 @param {readonly string[]} argv */
export function runDbUpgradeCli(argv) {
  const opts = parseDbUpgradeArgs(argv);
  if (opts.help) { console.log('用法：bun scripts/Db_Upgrade.js [--data <数据目录>] [--db <数据库路径>] [--dry-run]'); return 0; }
  const report = runDbUpgrade({ dbPath: opts.dbPath, dryRun: opts.dryRun });
  if (report.status === 'missing-db') { console.log(`[db:upgrade] 未找到数据库文件（跳过升级）：${report.dbPath}`); return 0; }
  if (report.status === 'up-to-date') { console.log(`[db:upgrade] 表结构已是最新，无需升级：${report.dbPath}`); return 0; }
  const prefix = report.status === 'planned' ? '[dry-run] 检测到待补列' : '升级完成，共补齐';
  console.log(`[db:upgrade] ${prefix} ${String(report.actions.length)} 项：${report.dbPath}`);
  for (const item of report.actions) console.log(`[db:upgrade]   - ${item}`);
  return 0;
}

if (import.meta.main) {
  try { process.exit(runDbUpgradeCli(process.argv.slice(2))); }
  catch (err) { console.error(`[db:upgrade] 升级失败：${err instanceof Error ? err.message : String(err)}`); process.exit(1); }
}
