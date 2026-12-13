/**
 * 积木 AI 多工作区插件（Cordis Service: `workspaces`，v0.8.106）：
 * 1. 核心职责：按 Drizzle 单源定义托管 `workspaces` 表、同步 `config.yaml` 工作区声明、安全目录文件列举、
 *    工作区内根会话/任意节点多级分叉与工作区会话树形地图组装（严禁对外泄露宿主机绝对路径）；
 * 2. 安全边界：所有目录操作强制校验单段白名单 ID、`realpathSync.native` 符号链接防逃逸与敏感文件过滤；
 * 3. 核心导出：`workspacesTable`、`Workspaces`（暴露 5 个白名单方法与 2 个 AI 工具）；
 * 4. 上下游协作：依赖 `resources`、`sessions`、`store`、`sessionStore`、`tools`，服务于工作区 Web 面板与 AI 会话。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  ConfigSnapshot,
  CreateWorkspaceInput,
  ModuleManifest,
  UpdateWorkspaceApiConfigInput,
  WorkspaceApiConfig,
  WorkspaceFileEntry,
  WorkspaceFilesQuery,
  WorkspaceFilesResult,
  WorkspaceRecord,
  WorkspaceSessionInput,
  WorkspaceSessionMapQuery,
  WorkspaceSessionMapResult,
  WorkspaceSessionStartResult,
  WorkspaceSummary,
} from '../../types/Types.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as modelCapabilities from '../ch_web_api/HttpCore.ts';

//==========================================================
// 一、工作区常量与 workspaces Drizzle Schema
//==========================================================

/** 系统默认工作区短标识。 */
const DEFAULT_WORKSPACE_ID = 'default';
/** 系统默认工作区中文显示名。 */
const DEFAULT_WORKSPACE_NAME = '默认工作区';
/** 工作区 AI 工具允许调用的会话类型列表。 */
const WORKSPACE_TOOL_SESSION_KINDS = ['front', 'work'] as const;
/** 仅传中文/英文名称建区时自动生成 slug ID 的最大字符长度。 */
const MAX_AUTO_SLUG_CHARS = 32;
/** 工作区相对子目录列举允许的最大嵌套层深。 */
const MAX_SUBPATH_DEPTH = 10;
/** 单次工作区目录列举最多返回的条目总数（超出标记 `truncated: true`）。 */
const MAX_FILE_ENTRIES = 200;
/** 工作区会话地图默认节点返回上限。 */
const DEFAULT_WORKSPACE_MAP_LIMIT = 200;
/** 工作区会话地图单次查询允许的最大节点数上限。 */
const MAX_WORKSPACE_MAP_LIMIT = 400;
/** 工作区会话允许创建的合法会话类型白名单。 */
const VALID_SESSION_KINDS = new Set(['front', 'work']);

/** 工作区登记表 Drizzle Schema（全仓唯一建表真相源）。 */
export const workspacesTable = sqliteCore.sqliteTable('workspaces', {
  id: sqliteCore.text('id').primaryKey(),
  name: sqliteCore.text('name').notNull(),
  rootRelPath: sqliteCore.text('root_rel_path').notNull(),
  description: sqliteCore.text('description').notNull().default(''),
  defaultBotId: sqliteCore.text('default_bot_id').notNull().default(''),
  createdAt: sqliteCore.integer('created_at').notNull(),
  updatedAt: sqliteCore.integer('updated_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
});

/** 工作区按更新时间倒序查询索引 DDL。 */
const WORKSPACES_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_workspaces_updated ON workspaces (updated_at DESC, id ASC);',
] as const;

//==========================================================
// 二、标识校验、配置工作区解析与脱敏错误映射
//==========================================================

/** 构造携带明确 HTTP 状态码与安全中文消息的工作区业务错误对象（绝不含宿主机路径）。 */
function createWorkspaceError(statusCode: number, message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

/** 严格校验工作区标识安全性（拦截空串、路径分隔符、..、盘符、保留设备名与超长字符）。 */
function assertSafeWorkspaceId(rawId: unknown): string {
  if (typeof rawId !== 'string') throw createWorkspaceError(400, '非法工作区 ID：必须为字符串');
  const clean = rawId.trim();
  if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(clean) || pathGuard.RESERVED_DEVICE_RE.test(clean)) {
    throw createWorkspaceError(400, `非法工作区 ID（仅允许 1-48 位字母/数字/_/-）：${clean}`);
  }
  return clean;
}

/** 判断异常是否为 SQLite 唯一键或主键冲突错误。 */
function isSqliteUniqueConstraintError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const code: unknown = Reflect.get(err, 'code');
    if (code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE') return true;
  }
  const msg = recordUtils.getErrorMessage(err);
  return msg.includes('UNIQUE constraint failed') || msg.includes('PRIMARY KEY constraint failed');
}

/** 解析 workspaces.ext_json 中可选的 apiConfig 配置对象。 */
function parseWorkspaceApiConfig(rawExtJson: string): WorkspaceApiConfig | undefined {
  if (rawExtJson.trim().length === 0) return undefined;
  try {
    const ext = recordUtils.toPlainObject(JSON.parse(rawExtJson) as unknown);
    if (!recordUtils.isPlainObject(ext.apiConfig)) return undefined;
    const raw = ext.apiConfig;
    const model = recordUtils.readStringField({ record: raw, keys: ['model'] });
    const decisionModel = recordUtils.readStringField({ record: raw, keys: ['decisionModel', 'decision_model'] });
    const systemPrompt = recordUtils.readStringField({ record: raw, keys: ['systemPrompt', 'system_prompt'] });
    const rawSteps = Number(raw.maxSteps);
    const maxSteps = Number.isInteger(rawSteps) && rawSteps >= 2 ? Math.min(rawSteps, 16) : undefined;
    if (model.length === 0 && decisionModel.length === 0 && systemPrompt.length === 0 && maxSteps === undefined) {
      return undefined;
    }
    return {
      ...(model.length > 0 ? { model } : {}),
      ...(decisionModel.length > 0 ? { decisionModel } : {}),
      ...(systemPrompt.length > 0 ? { systemPrompt } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 将 Drizzle 查询行转换为对外安全工作区记录。 */
function rowToWorkspaceRecord(dbRow: typeof workspacesTable.$inferSelect): WorkspaceRecord {
  const apiConfig = parseWorkspaceApiConfig(dbRow.extJson);
  return {
    id: dbRow.id, name: dbRow.name, rootRelPath: dbRow.rootRelPath,
    description: dbRow.description, defaultBotId: dbRow.defaultBotId,
    ...(apiConfig !== undefined ? { apiConfig } : {}),
    createdAt: dbRow.createdAt, updatedAt: dbRow.updatedAt,
  };
}

/** 解析建区工具的目标工作区短标识：优先显式 id，仅传 name 时自动生成安全目录 id。 */
function resolveToolWorkspaceId(id: string, name: string): string {
  if (id.length > 0) return id;
  if (name.length === 0) throw new Error('参数 id 与 name 不能同时为空');
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, MAX_AUTO_SLUG_CHARS);
  return slug.length > 0 ? slug : `ws-${String(Date.now())}`;
}

/** 解析 config.yaml 中的 workspaces 声明列表并强制保证 default 存在。 */
function parseConfiguredWorkspaces(config: ConfigSnapshot): Array<{
  readonly id: string;               /** 工作区短标识 */
  readonly name: string;             /** 显示名称 */
  readonly description: string;      /** 用途说明 */
  readonly defaultBotId: string;     /** 默认关联机器人 ID */
  readonly explicitMeta: boolean;    /** 是否在配置中显式声明元信息 */
}> {
  // 1. 初始化去重映射表与单条工作区配置解析辅助闭包
  const itemsById = new Map<string, {
    readonly id: string;               /** 工作区短标识 */
    readonly name: string;             /** 显示名称 */
    readonly description: string;      /** 用途说明 */
    readonly defaultBotId: string;     /** 默认关联机器人 ID */
    readonly explicitMeta: boolean;    /** 是否在配置中显式声明元信息 */
  }>();
  const seenLower = new Set<string>();

  const tryAdd = (id: unknown, entry: unknown): void => {
    if (typeof id !== 'string') return;
    const cleanId = id.trim();
    if (recordUtils.RESERVED_PROTO_KEYS.has(cleanId)) return;
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanId) || pathGuard.RESERVED_DEVICE_RE.test(cleanId)) return;
    const lowerId = cleanId.toLowerCase();
    if (seenLower.has(lowerId)) return;
    seenLower.add(lowerId);

    let displayName = cleanId === DEFAULT_WORKSPACE_ID ? DEFAULT_WORKSPACE_NAME : cleanId;
    let description = '';
    let defaultBotId = '';
    let explicitMeta = false;
    if (recordUtils.isPlainObject(entry)) {
      const cfgName = recordUtils.readStringField({ record: entry, keys: ['name', 'title'] });
      if (cfgName.length > 0) {
        displayName = cfgName;
        explicitMeta = true;
      }
      description = recordUtils.readStringField({ record: entry, keys: ['description', 'desc'] });
      defaultBotId = recordUtils.readStringField({ record: entry, keys: ['defaultBotId', 'default_bot_id'] });
      if (description.length > 0 || defaultBotId.length > 0) explicitMeta = true;
    }
    itemsById.set(cleanId, { id: cleanId, name: displayName, description, defaultBotId, explicitMeta });
  };


  // 2. 兼容对象映射与数组两种 YAML 写法遍历解析，并兜底确保 default 工作区存在
  const rawWs = config.raw.workspaces;
  if (recordUtils.isPlainObject(rawWs)) {
    for (const [key, val] of Object.entries(rawWs)) tryAdd(key, val);
  }
  const rawWsArray = Array.isArray(rawWs) ? rawWs : [];
  for (const entry of rawWsArray) {
    if (typeof entry === 'string') tryAdd(entry, undefined);
    else if (recordUtils.isPlainObject(entry)) tryAdd(entry.id, entry);
  }
  if (!seenLower.has(DEFAULT_WORKSPACE_ID)) {
    itemsById.set(DEFAULT_WORKSPACE_ID, {
      id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME,
      description: '系统默认工作区', defaultBotId: '', explicitMeta: false,
    });
  }
  return [...itemsById.values()];
}

/** 转换文件系统错误为脱敏工作区错误（绝不泄露宿主机路径）。 */
function mapFsError(fsErr: unknown, relBase: string): Error & { statusCode: number } {
  let rawCode: unknown;
  if (typeof fsErr === 'object' && fsErr !== null) rawCode = Reflect.get(fsErr, 'code');
  const code = typeof rawCode === 'string' ? rawCode : '';
  if (code === 'ENAMETOOLONG') return createWorkspaceError(400, '目录路径过长，超出系统限制');
  if (code === 'ENOENT' || code === 'ENOTDIR') return createWorkspaceError(404, `目录不存在：${relBase}`);
  return createWorkspaceError(500, `读取工作区目录失败：${relBase}`);
}

//==========================================================
// 三、多工作区服务类（Cordis Service: workspaces）
//==========================================================

/** Cordis 多工作区服务：管理受控工作区、安全文件清单、多级树形分叉会话与 AI 工作区工具。 */
export class Workspaces extends cordis.Service {
  /** 声明前置依赖 `resources`、`sessions`、`store`、`sessionStore` 与 `tools`。 */
  static inject = ['resources', 'sessions', 'store', 'sessionStore', 'tools'];

  /** 插件自声明能力清单：暴露全部多工作区查询、安全创建、文件列举与会话分叉方法白名单。 */
  static manifest: ModuleManifest = {
    name: 'workspaces',
    serviceKey: 'workspaces',
    summary: '管理受控多工作区登记、AI 工作区工具、安全文件清单、工作区内多级树形分叉会话与地图快照',
    inject: ['resources', 'sessions', 'store', 'sessionStore', 'tools'],
    emits: [],
    listens: [],
    exports: [
      { name: 'listWorkspaces', kind: 'method', description: '列出工作区及关联会话统计（零宿主机路径）' },
      { name: 'hasWorkspace', kind: 'method', description: 'O(1) 主键点查工作区是否存在' },
      { name: 'getWorkspace', kind: 'method', description: 'O(1) 读取单条工作区记录及 API 配置' },
      { name: 'updateWorkspaceApiConfig', kind: 'method', description: '更新工作区外部会话 API 直连模型与提示词配置' },
      { name: 'createWorkspace', kind: 'method', description: '校验安全标识并新建受控工作区目录与记录' },
      { name: 'listWorkspaceFiles', kind: 'method', description: '安全列出工作区内相对文件与目录清单' },
      { name: 'startOrForkSession', kind: 'method', description: '在工作区内新开根会话或从任意节点分叉子会话' },
      { name: 'buildWorkspaceSessionMap', kind: 'method', description: '组装工作区内全部会话的树形分层地图' },
    ],
  };

  /** 强类型总线门面引用。 */
  private readonly bus: busService.Bus;
  /** 共享 Drizzle SQLite 数据库连接实例。 */
  private readonly db: BunSQLiteDatabase;

  /** 构造 Workspaces 服务：按 Drizzle 单源建表、同步配置工作区并登记 AI 工具。 */
  constructor(ctx: cordis.Context, config: { readonly bus: busService.Bus /** 总线实例 */ }) {
    super(ctx, 'workspaces');
    this.bus = config.bus;
    this.bus.CallFn({
      from: 'workspaces', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'workspaces', table: workspacesTable, indexes: WORKSPACES_INDEXES_SQL }],
      reason: '初始化：按 Drizzle Schema 单源注册 workspaces 工作区登记表',
    });

    const dupCase = this.bus.CallFn({
      from: 'workspaces', plugin: 'store', fn: 'queryOne',
      args: [{ sql: 'SELECT LOWER(id) AS low_id FROM workspaces GROUP BY LOWER(id) HAVING COUNT(*) > 1 LIMIT 1;' }],
      reason: '检查 workspaces 是否存在大小写重名再建唯一索引',
    });
    if (dupCase === undefined) {
      this.bus.CallFn({
        from: 'workspaces', plugin: 'store', fn: 'runSql',
        args: [{ sql: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_id_nocase ON workspaces (LOWER(id));' }],
        reason: '确保工作区 ID 大小写不敏感唯一性以防 Windows 同目录别名冲突',
      });
    }

    this.db = this.bus.ReadVal({
      from: 'workspaces', plugin: 'store', key: 'db', reason: '初始化：获取共享 Drizzle ORM 实例操作 workspaces 表',
    });
    this.syncConfiguredWorkspaces();
    this.registerTools();
  }

  /** 列出全部工作区及其关联会话总数、运行中数量与最近活跃时间戳（零宿主机绝对路径）。 */
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const wsRows = this.db.select().from(workspacesTable)
      .orderBy(drizzle.asc(workspacesTable.createdAt), drizzle.asc(workspacesTable.id)).all();
    const statsByWs = await this.bus.CallFn({
      from: 'workspaces', plugin: 'sessionStore', fn: 'queryWorkspaceStats', args: [],
      reason: '经 session-store 一次性聚合统计全部工作区的持久化与内存活跃会话状态',
    });
    return wsRows.map((wsRow) => {
      const rec = rowToWorkspaceRecord(wsRow);
      const stat = statsByWs[rec.id];
      return {
        ...rec,
        sessionCount: stat?.sessionCount ?? 0,
        runningCount: stat?.runningCount ?? 0,
        lastActiveAt: stat?.lastActiveAt ?? 0,
      };
    });
  }

  /** O(1) 主键点查目标工作区是否存在（免除全库会话统计扫描）。 */
  hasWorkspace(workspaceId: string): boolean {
    if (typeof workspaceId !== 'string') return false;
    const clean = workspaceId.trim();
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(clean) || pathGuard.RESERVED_DEVICE_RE.test(clean)) return false;
    return this.getWorkspaceRecord(clean) !== undefined;
  }

  /** O(1) 读取单条工作区配置记录（含可选 apiConfig）。 */
  getWorkspace(workspaceId: string): WorkspaceRecord | undefined {
    if (typeof workspaceId !== 'string') return undefined;
    const clean = workspaceId.trim();
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(clean) || pathGuard.RESERVED_DEVICE_RE.test(clean)) return undefined;
    const row = this.findByCaseInsensitiveId(clean);
    return row !== undefined ? rowToWorkspaceRecord(row) : undefined;
  }

  /** 更新指定工作区的外部会话 API 配置（写入 ext_json，与 Bot 完全解耦）。 */
  updateWorkspaceApiConfig(input: UpdateWorkspaceApiConfigInput): WorkspaceRecord {
    const safeId = assertSafeWorkspaceId(input.workspaceId);
    const existing = this.findByCaseInsensitiveId(safeId);
    if (existing === undefined) throw createWorkspaceError(404, `工作区不存在：${safeId}`);
    const ext = (() => {
      try { return recordUtils.toPlainObject(JSON.parse(existing.extJson) as unknown); } catch { return {}; }
    })();
    const nextCfg: Record<string, unknown> = {};
    const cfg = input.apiConfig;
    if (typeof cfg.model === 'string' && cfg.model.trim().length > 0) nextCfg.model = cfg.model.trim();
    if (typeof cfg.decisionModel === 'string' && cfg.decisionModel.trim().length > 0) {
      nextCfg.decisionModel = cfg.decisionModel.trim();
    }
    if (typeof cfg.systemPrompt === 'string' && cfg.systemPrompt.trim().length > 0) {
      nextCfg.systemPrompt = cfg.systemPrompt.trim().slice(0, 8000);
    }
    if (typeof cfg.maxSteps === 'number' && Number.isInteger(cfg.maxSteps) && cfg.maxSteps >= 2) {
      nextCfg.maxSteps = Math.min(cfg.maxSteps, 16);
    }
    if (Object.keys(nextCfg).length > 0) ext.apiConfig = nextCfg;
    else delete ext.apiConfig;
    const nowMs = Date.now();
    const nextExtJson = JSON.stringify(ext);
    this.db.update(workspacesTable).set({ extJson: nextExtJson, updatedAt: nowMs })
      .where(drizzle.eq(workspacesTable.id, existing.id)).run();
    return rowToWorkspaceRecord({ ...existing, extJson: nextExtJson, updatedAt: nowMs });
  }

  /** 安全校验 ID 并在受控目录创建工作区及持久化入库。 */
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceSummary> {
    if (typeof input !== 'object' || input === null) {
      throw createWorkspaceError(400, '创建工作区请求体必须为对象');
    }
    const safeId = assertSafeWorkspaceId(input.id);
    if (this.findByCaseInsensitiveId(safeId) !== undefined) {
      throw createWorkspaceError(409, `工作区已存在：${safeId}`);
    }
    let displayName = safeId;
    if (typeof input.name === 'string' && input.name.trim().length > 0) displayName = input.name.trim();
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    const defaultBotId = typeof input.defaultBotId === 'string' ? input.defaultBotId.trim() : '';

    this.resolveWorkspaceDiskDir(safeId, true);
    const nowMs = Date.now();
    try {
      this.db.insert(workspacesTable).values({
        id: safeId, name: displayName, rootRelPath: safeId, description, defaultBotId,
        createdAt: nowMs, updatedAt: nowMs,
      }).run();
    } catch (err: unknown) {
      if (isSqliteUniqueConstraintError(err)) throw createWorkspaceError(409, `工作区已存在：${safeId}`);
      throw err;
    }
    return Promise.resolve({
      id: safeId, name: displayName, rootRelPath: safeId, description, defaultBotId,
      sessionCount: 0, runningCount: 0, lastActiveAt: 0, createdAt: nowMs, updatedAt: nowMs,
    });
  }

  /** 安全列出工作区内相对文件与目录（过滤敏感目录、符号链接与深度/条数上限保护）。 */
  async listWorkspaceFiles(input: WorkspaceFilesQuery): Promise<WorkspaceFilesResult> {
    // 1. 校验工作区存在性及相对子路径合法性（拦截超深目录与敏感目录名）
    const safeId = assertSafeWorkspaceId(input.workspaceId);
    const record = this.getWorkspaceRecord(safeId);
    if (record === undefined) throw createWorkspaceError(404, `工作区不存在：${safeId}`);

    const rawSub = typeof input.subPath === 'string' && input.subPath.length > 0 ? input.subPath : '.';
    const segments = pathGuard.校验相对路径段({ rawPath: rawSub, allowRoot: true });
    if (segments.length > MAX_SUBPATH_DEPTH) {
      throw createWorkspaceError(400, `目录层级过深，最大允许 ${String(MAX_SUBPATH_DEPTH)} 层`);
    }
    const joinedRel = segments.join('/');
    for (const seg of segments) {
      if (seg !== seg.trim()) throw createWorkspaceError(400, `非法路径：路径段禁止包含首尾空格（${seg}）`);
      if (pathGuard.是否敏感文件名({ fileName: seg }) || pathGuard.SKIP_DIR_NAMES.has(seg.toLowerCase())) {
        throw createWorkspaceError(400, `禁止访问受保护或敏感目录：${joinedRel}`);
      }
    }
    const relBase = segments.length > 0 ? joinedRel : '.';
    const realRoot = this.resolveWorkspaceDiskDir(record.rootRelPath, false);
    if (realRoot === undefined) return { workspaceId: safeId, path: relBase, entries: [], truncated: false };


    // 2. 解析目标目录真实路径并执行目录越界与符号链接逃逸拦截
    const targetCandidate = path.resolve(realRoot, ...segments);
    const allowRoot = segments.length === 0;
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: targetCandidate, allowRoot })) {
      throw createWorkspaceError(400, `路径越界拦截：${relBase}`);
    }
    let realTarget: string;
    try {
      realTarget = fs.realpathSync.native(targetCandidate);
    } catch (fsErr: unknown) {
      throw mapFsError(fsErr, relBase);
    }
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realTarget, allowRoot })) {
      throw createWorkspaceError(400, `符号链接逃逸拦截：${relBase}`);
    }


    // 3. 枚举目录条目、过滤敏感/临时项并按目录优先排序截断返回
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(realTarget, { withFileTypes: true });
    } catch (fsErr: unknown) {
      throw mapFsError(fsErr, relBase);
    }

    const dirs: WorkspaceFileEntry[] = [];
    const files: WorkspaceFileEntry[] = [];
    for (const entry of dirents) {
      const lower = entry.name.toLowerCase();
      if (entry.isSymbolicLink() || lower.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
      if (pathGuard.是否敏感文件名({ fileName: entry.name }) || pathGuard.SKIP_DIR_NAMES.has(lower)) continue;
      const entryRel = allowRoot ? entry.name : `${relBase}/${entry.name}`;
      const itemStat = pathGuard.安全读取链接状态({ targetPath: path.join(realTarget, entry.name) });
      if (itemStat === undefined) continue;
      const updatedAt = Math.round(itemStat.mtimeMs);
      if (itemStat.isDirectory()) dirs.push({ name: entry.name, relPath: entryRel, kind: 'dir', size: 0, updatedAt });
      else if (itemStat.isFile()) {
        files.push({ name: entry.name, relPath: entryRel, kind: 'file', size: itemStat.size, updatedAt });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    const combined = [...dirs, ...files];
    return {
      workspaceId: safeId, path: relBase,
      entries: combined.slice(0, MAX_FILE_ENTRIES), truncated: combined.length > MAX_FILE_ENTRIES,
    };
  }

  /** 在指定工作区内新开根会话或从任意同工作区节点分叉新并发会话并异步运行。 */
  async startOrForkSession(input: WorkspaceSessionInput): Promise<WorkspaceSessionStartResult> {
    // 1. 校验工作区、消息正文、会话类型与可选分叉父会话同工作区约束
    if (typeof input !== 'object' || input === null) {
      throw createWorkspaceError(400, '发起工作区会话入参必须为对象');
    }
    const safeWsId = assertSafeWorkspaceId(input.workspaceId);
    const workspace = this.getWorkspaceRecord(safeWsId);
    if (workspace === undefined) throw createWorkspaceError(404, `工作区不存在：${safeWsId}`);
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      throw createWorkspaceError(400, '消息正文不能为空');
    }
    const cleanText = input.text.trim();
    let sessionKind = 'front';
    if (typeof input.kind === 'string' && input.kind.trim().length > 0) {
      const trimmedKind = input.kind.trim();
      if (!VALID_SESSION_KINDS.has(trimmedKind)) {
        throw createWorkspaceError(400, `无效的会话类型：${trimmedKind}（仅支持 front 或 work）`);
      }
      sessionKind = trimmedKind;
    }

    let cleanForkId = '';
    if (typeof input.forkFromSessionId === 'string') cleanForkId = input.forkFromSessionId.trim();
    if (cleanForkId.length > 0) await this.assertForkParentInWorkspace(safeWsId, cleanForkId);


    // 2. 按优先级解析目标机器人、生效模型与默认次高思考强度
    const bot = this.bus.CallFn({
      from: 'workspaces', plugin: 'resources', fn: 'resolveBotAndModel',
      args: [{ botId: input.botId, fallbackBotId: workspace.defaultBotId, model: input.model, strictBot: true }],
      reason: '统一按优先级解析工作区会话的目标机器人与生效模型',
    });
    let cleanSender = 'user';
    if (typeof input.sender === 'string' && input.sender.trim().length > 0) cleanSender = input.sender.trim();
    let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: input.thinkingEffort });
    if (thinkingEffort === 'default') {
      const cfg = this.bus.ReadVal({
        from: 'workspaces', plugin: 'resources', key: 'config', reason: '读取配置快照按目标模型解析工作区会话默认次高思考强度',
      });
      const resolvedDefault = modelCapabilities.resolveCachedDefaultThinkingLevel({
        config: cfg, fullModel: bot.model,
      });
      if (resolvedDefault !== '') thinkingEffort = resolvedDefault;
    }


    // 3. 创建 20 位并发会话、写入首条用户消息并触发异步运行
    const meta: Record<string, unknown> = {
      botId: bot.botId, botName: bot.botName, workspace: safeWsId, workspaceId: safeWsId,
      channel: 'workspace', sender: cleanSender, originBotId: bot.botId, currentBotId: bot.botId,
      handledBotIds: [bot.botId], thinkingEffort,
    };
    if (cleanForkId.length > 0) meta.forkFromSessionId = cleanForkId;

    const entryTrace = tracer.NormalizeEntryTrace({
      raw: input.entryTrace, fallbackChannel: 'workspace',
    });
    const createdAt = Date.now();
    const session = this.bus.CallFn({
      from: 'workspaces', plugin: 'sessions', fn: 'create',
      args: [{
        kind: sessionKind, model: bot.model, thinkingEffort,
        originBotId: bot.botId, currentBotId: bot.botId, handledBotIds: [bot.botId], meta, entryTrace,
      }],
      reason: '在工作区创建 20 位并发会话并记录归属与分叉血缘',
    });
    session.appendMessage({ content: cleanText, createdAt });
    void session.run().catch((err: unknown) => {
      const errText = recordUtils.getErrorMessage(err);
      console.error(`[workspaces] 异步运行会话 ${session.row.id} 失败：${errText}`);
      if (session.row.state === 'running') {
        try {
          session.stop(`执行异常中止：${errText}`);
        } catch {
          // 忽略异常收敛时的二次停机错误。
        }
      }
    });

    return {
      workspaceId: safeWsId, sessionId: session.row.id, kind: session.row.kind,
      botId: bot.botId, botName: bot.botName, model: session.row.model, thinkingEffort,
      forkFromSessionId: cleanForkId.length > 0 ? cleanForkId : undefined,
      state: session.row.state, createdAt,
    };
  }

  /** 组装指定工作区内全部会话的树形分层地图节点与血缘连线。 */
  async buildWorkspaceSessionMap(input: WorkspaceSessionMapQuery): Promise<WorkspaceSessionMapResult> {
    const safeWsId = assertSafeWorkspaceId(input.workspaceId);
    if (this.getWorkspaceRecord(safeWsId) === undefined) throw createWorkspaceError(404, `工作区不存在：${safeWsId}`);

    let limit = DEFAULT_WORKSPACE_MAP_LIMIT;
    if (typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0) {
      limit = Math.min(input.limit, MAX_WORKSPACE_MAP_LIMIT);
    }
    const graph = await this.bus.CallFn({
      from: 'workspaces', plugin: 'sessionStore', fn: 'buildSessionMap',
      args: [{ workspaceId: safeWsId, limit, includeArchived: input.includeArchived === true }],
      reason: '委派 session-store 组装指定工作区的树形会话地图快照',
    });
    return {
      ok: true, workspaceId: safeWsId, count: graph.nodes.length,
      archivedCount: graph.archivedCount, nodes: graph.nodes, edges: graph.edges, generatedAt: graph.generatedAt,
    };
  }

  /** 按大小写不敏感条件查询工作区行（防止 Windows 同目录大小写别名重名）。 */
  private findByCaseInsensitiveId(workspaceId: string): typeof workspacesTable.$inferSelect | undefined {
    return this.db.select().from(workspacesTable)
      .where(drizzle.sql`LOWER(${workspacesTable.id}) = LOWER(${workspaceId})`).get();
  }

  /** 按合法短标识精确读取单条工作区记录。 */
  private getWorkspaceRecord(workspaceId: string): WorkspaceRecord | undefined {
    const cleanId = workspaceId.trim();
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanId)) return undefined;
    const row = this.db.select().from(workspacesTable).where(drizzle.eq(workspacesTable.id, cleanId)).get();
    return row !== undefined ? rowToWorkspaceRecord(row) : undefined;
  }

  /** 解析并校验工作区对应的受控磁盘目录 `<dataDir>/channels/ws_<id>`（严格防符号链接逃逸）。 */
  private resolveWorkspaceDiskDir(safeId: string, createIfMissing: boolean): string | undefined {
    // 1. 解析 channels 根目录真实路径并校验候选子目录未越界
    const cleanId = assertSafeWorkspaceId(safeId);
    const channelsRoot = this.bus.CallFn({
      from: 'workspaces', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
      reason: '获取并确保 channels 统一根目录存在（工作区统一归入 channels/ws_<id>）',
    });
    let realRoot: string;
    try {
      realRoot = fs.realpathSync.native(channelsRoot);
    } catch {
      throw createWorkspaceError(500, '工作区根目录访问失败，请检查目录权限');
    }
    const candidateDir = path.resolve(realRoot, `ws_${cleanId}`);
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: candidateDir, allowRoot: false })) {
      throw createWorkspaceError(400, `工作区目录越界：${cleanId}`);
    }


    // 2. 拦截符号链接或同名文件，按需创建缺失目录后再次做 realpath 逃逸校验
    const stat = pathGuard.安全读取链接状态({ targetPath: candidateDir });
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) throw createWorkspaceError(400, `非法工作区目录：禁止符号链接 ${cleanId}`);
      if (!stat.isDirectory()) throw createWorkspaceError(400, `工作区路径不是目录：${cleanId}`);
    } else {
      if (!createIfMissing) return undefined;
      try {
        fs.mkdirSync(candidateDir, { recursive: true });
      } catch {
        throw createWorkspaceError(500, `创建工作区目录失败：${cleanId}`);
      }
    }
    let realWsDir: string;
    try {
      realWsDir = fs.realpathSync.native(candidateDir);
    } catch {
      throw createWorkspaceError(500, `工作区目录访问失败：${cleanId}`);
    }
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realWsDir, allowRoot: false })) {
      throw createWorkspaceError(400, `工作区目录逃逸拦截：${cleanId}`);
    }
    return realWsDir;
  }

  /** 启动时同步 `config.yaml` 中声明的工作区列表到数据库与受控磁盘目录（确保 `default` 必存在）。 */
  private syncConfiguredWorkspaces(): void {
    const cfg = this.bus.ReadVal({
      from: 'workspaces', plugin: 'resources', key: 'config', reason: '读取 config.yaml 同步配置声明的工作区列表',
    });
    const nowMs = Date.now();
    for (const item of parseConfiguredWorkspaces(cfg)) {
      this.resolveWorkspaceDiskDir(item.id, true);
      const existing = this.findByCaseInsensitiveId(item.id);
      if (existing !== undefined && item.explicitMeta) {
        this.db.update(workspacesTable).set({
          name: item.name, description: item.description, defaultBotId: item.defaultBotId, updatedAt: nowMs,
        }).where(drizzle.eq(workspacesTable.id, existing.id)).run();
      }
      if (existing !== undefined) continue;
      try {
        this.db.insert(workspacesTable).values({
          id: item.id, name: item.name, rootRelPath: item.id,
          description: item.description, defaultBotId: item.defaultBotId, createdAt: nowMs, updatedAt: nowMs,
        }).run();
      } catch (err: unknown) {
        if (!isSqliteUniqueConstraintError(err)) throw err;
      }
    }
  }

  /** 校验分叉来源父会话存在、未归档且严格归属于当前目标工作区（违规抛 400/404/409）。 */
  private async assertForkParentInWorkspace(workspaceId: string, forkFromSessionId: string): Promise<void> {
    if (!recordUtils.ID20_RE.test(forkFromSessionId)) {
      throw createWorkspaceError(400, '无效的 forkFromSessionId，必须为 20 位数字');
    }
    const parentInfo = await this.bus.CallFn({
      from: 'workspaces', plugin: 'sessionStore', fn: 'getSessionWorkspaceInfo', args: [forkFromSessionId],
      reason: '经 session-store 查询分叉来源父会话状态及所属工作区',
    });
    if (parentInfo === undefined) throw createWorkspaceError(404, `未找到分叉来源会话：${forkFromSessionId}`);
    if (parentInfo.workspaceId !== workspaceId) {
      const actualWs = parentInfo.workspaceId || '未知';
      throw createWorkspaceError(409, `禁止跨工作区分叉会话：父会话属于 ${actualWs}，目标工作区为 ${workspaceId}`);
    }
    if (parentInfo.state === 'archived' || parentInfo.archived === true) {
      throw createWorkspaceError(409, `禁止分叉已归档会话：${forkFromSessionId}`);
    }
  }

  /** 向 `tools` 骨架服务登记 `create_workspace` 与 `list_workspaces` 两个工作区 AI 工具。 */
  private registerTools(): void {
    // 1. 登记 create_workspace 工具，允许 AI 在受控数据目录创建新工作区
    this.bus.CallFn({
      from: 'workspaces', plugin: 'tools', fn: 'register',
      args: [{
        name: 'create_workspace', owner: 'workspaces',
        description: '在受控数据目录内新建工作区，仅返回相对路径与基础信息（支持传 id 或仅传 name 自动生成目录 id）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选：工作区安全短标识（1-48 位字母/数字/_/-），缺省时按 name 生成' },
            name: { type: 'string', description: '可选：工作区显示名称（仅传 name 时自动生成安全目录 id）' },
            description: { type: 'string', description: '可选：工作区用途说明' },
          },
          required: [],
        },
        sessionKinds: [...WORKSPACE_TOOL_SESSION_KINDS],
        run: async (toolInput) => {
          const rawId = recordUtils.readStringField({ record: toolInput.args, keys: ['id'] });
          const rawName = recordUtils.readStringField({ record: toolInput.args, keys: ['name'] });
          const rawDesc = recordUtils.readStringField({ record: toolInput.args, keys: ['description'] });
          const created = await this.createWorkspace({
            id: resolveToolWorkspaceId(rawId, rawName), name: rawName, description: rawDesc,
          });
          return JSON.stringify({
            ok: true,
            workspace: {
              id: created.id, name: created.name, rootRelPath: created.rootRelPath, description: created.description,
            },
          });
        },
      }],
      reason: '初始化：登记 create_workspace 工具供 AI 在受控目录自建工作区',
    });


    // 2. 登记 list_workspaces 工具，返回脱敏精简工作区列表
    this.bus.CallFn({
      from: 'workspaces', plugin: 'tools', fn: 'register',
      args: [{
        name: 'list_workspaces', owner: 'workspaces',
        description: '列出当前已登记的工作区精简清单（含 id、name、rootRelPath、description，零宿主机绝对路径）。',
        parameters: { type: 'object', properties: {}, required: [] },
        sessionKinds: [...WORKSPACE_TOOL_SESSION_KINDS],
        run: async () => {
          const rows = await this.listWorkspaces();
          return JSON.stringify({
            ok: true,
            workspaces: rows.map((item) => ({
              id: item.id, name: item.name, rootRelPath: item.rootRelPath, description: item.description,
            })),
          });
        },
      }],
      reason: '初始化：登记 list_workspaces 工具供 AI 查询已有工作区清单',
    });
  }
}
