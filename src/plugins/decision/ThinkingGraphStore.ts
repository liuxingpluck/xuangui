/**
 * 积木 AI 思考图（Thinking Graph）Drizzle 单源表定义、SQLite 持久化、双向双链/演进历史与内置工具模块（v0.8.106）：
 * 1. 表结构单源：以 Drizzle `thinkingNodesTable` / `thinkingChecksTable` 为唯一真相源，经 `store.registerDrizzleTable` 建表；
 * 2. 核心领域：维护主题 / 强行约束 / 执行分支 / 知识卡 / 工具节点、双向双链同步与最近 30 版演进副本历史；
 * 3. 内置工具：向 `tools` 骨架登记 `thinking_graph_get` / `thinking_graph_upsert_node` / `thinking_graph_register_check`；
 * 4. 上下游协作：由 `src/plugins/decision/Index.ts` 与 `KnowledgeVaultSync.ts` 调用，底层通过 `Bus` 读写 `store`。
 */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Bus } from '../../Bus.ts';
import type {
  RegisterThinkingCheckInput,
  ThinkingCheckRecord,
  ThinkingGraphResult,
  ThinkingNodeRecord,
  ThinkingNodeRevision,
  ThinkingNodeType,
  UpsertThinkingNodeInput,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

//==========================================================
// 一、常量、Drizzle 双表 Schema 与扩展解析类型
//==========================================================

/** 节点标题落盘最大字符长度上限。 */
export const TITLE_MAX_CHARS = 60;

/** 单个思考节点保留的演进副本历史版本上限。 */
const MAX_NODE_REVISIONS = 30;

/** 演进副本记录默认操作方标识。 */
const DEFAULT_REVISION_ACTOR = 'system';

/** 检查登记默认使用类别标识。 */
const DEFAULT_CHECK_USAGE_KIND = 'knowledge';

/** thinking_nodes 表 Drizzle 唯一 Schema 源。 */
export const thinkingNodesTable = sqliteTable('thinking_nodes', {
  id: text('id').primaryKey(),                                /** 思考节点唯一编号 */
  botId: text('bot_id').notNull(),                            /** 归属机器人 ID */
  parentId: text('parent_id').notNull().default(''),          /** 父思考节点 ID（中心主题为空串） */
  nodeType: text('node_type').notNull().default('topic'),     /** 类别（topic/constraint/execution/knowledge/tool） */
  title: text('title').notNull(),                             /** 节点标题（最多 60 字符） */
  summary: text('summary').notNull().default(''),             /** 节点摘要、规则正文或知识正文 */
  mandatory: integer('mandatory').notNull().default(0),       /** 是否为强行约束检查节点（0 否 / 1 是） */
  sortOrder: integer('sort_order').notNull().default(0),      /** 同层展示排序权重（越小越靠前） */
  sessionIds: text('session_ids').notNull().default('[]'),    /** 关联 20 位会话编号 JSON 数组 */
  extJson: text('ext_json').notNull().default('{}'),          /** 扩展 JSON（tags/links/revisions 等） */
  createdAt: integer('created_at').notNull(),                 /** 创建毫秒时间戳 */
  updatedAt: integer('updated_at').notNull(),                 /** 最近更新毫秒时间戳 */
});

/** thinking_checks 表 Drizzle 唯一 Schema 源。 */
export const thinkingChecksTable = sqliteTable('thinking_checks', {
  id: text('id').primaryKey(),                                        /** 检查登记唯一编号 */
  botId: text('bot_id').notNull(),                                    /** 归属机器人 ID */
  nodeId: text('node_id').notNull(),                                  /** 关联思考节点 ID */
  sessionId: text('session_id').notNull().default(''),                /** 关联 20 位会话编号（可为空串） */
  actor: text('actor').notNull().default(''),                         /** 登记执行方标识（如 external/XiaoHe） */
  status: text('status').notNull().default('followed'),               /** 状态（used/traversed/followed/waived/pending） */
  note: text('note').notNull().default(''),                           /** 已遵循依据、引用说明或未遵循原因 */
  extJson: text('ext_json').notNull().default('{}'),                  /** 扩展 JSON（orderIndex / usageKind） */
  createdAt: integer('created_at').notNull(),                         /** 创建毫秒时间戳 */
  updatedAt: integer('updated_at').notNull(),                         /** 最近更新毫秒时间戳 */
});

/** thinking_nodes 查询加速索引 DDL。 */
const THINKING_NODES_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_thinking_nodes_bot ON thinking_nodes (bot_id, parent_id, sort_order, created_at);',
];

/** thinking_checks 查询加速索引 DDL。 */
const THINKING_CHECKS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_thinking_checks_node ON thinking_checks (bot_id, node_id, created_at DESC);',
];

/** 允许的思考图节点语义类别映射表。 */
const NODE_TYPE_MAP = new Map<string, ThinkingNodeType>([
  ['topic', 'topic'], ['constraint', 'constraint'], ['execution', 'execution'],
  ['knowledge', 'knowledge'], ['tool', 'tool'],
]);

/** 按节点语义类别映射的默认知识分类中文标签。 */
const DEFAULT_CATEGORY_BY_NODE_TYPE = new Map<string, string>([
  ['topic', '主题'], ['constraint', '规范'], ['execution', '执行'], ['knowledge', '知识'], ['tool', '工具'],
]);

/** 允许的约束与知识引用登记状态白名单。 */
const ALLOWED_CHECK_STATUSES = new Set(['followed', 'waived', 'pending', 'used', 'traversed']);

/** 允许的检查登记使用类别映射表。 */
const USAGE_KIND_MAP = new Map<string, 'knowledge' | 'tool' | 'constraint'>([
  ['knowledge', 'knowledge'], ['tool', 'tool'], ['constraint', 'constraint'],
]);

/** 节点扩展 JSON 解析结果。 */
interface ParsedNodeExt {
  readonly baseExt: Record<string, unknown>;                          /** 保留未知键的扩展基座对象 */
  readonly tags: string[];                                            /** 去重保序的知识标签列表 */
  readonly links: string[];                                           /** 去重且排除自身的双链节点列表 */
  readonly toolName: string;                                          /** 关联工具名称 */
  readonly category: string;                                          /** 生效知识分类中文标签 */
  readonly sourceUrl: string;                                         /** 知识来源 URL */
  readonly revisions: ThinkingNodeRevision[];                         /** 演进副本历史（最近 30 条） */
}

/** 节点双链变更计划。 */
interface LinkChangePlan {
  readonly nextLinks: string[];                                       /** 合并后的双链节点列表 */
  readonly linkTargetId: string;                                      /** 待双向建链目标节点 ID */
  readonly hasValidLinkTarget: boolean;                               /** 建链目标节点是否存在 */
  readonly unlinkTargetId: string;                                    /** 待双向解链目标节点 ID */
}

//==========================================================
// 二、字段规整、演进版本计算与双向双链维护
//==========================================================

/** 解析节点生效知识分类标签（未显式提供时按 nodeType 映射默认分类）。 */
function resolveNodeCategory(nodeType: string, rawCategory?: unknown): string {
  if (typeof rawCategory === 'string' && rawCategory.trim().length > 0) return rawCategory.trim();
  return DEFAULT_CATEGORY_BY_NODE_TYPE.get(nodeType) ?? '知识';
}

/** 读取有限整数值（非有限数返回 0）。 */
function readSafeInt(raw: unknown): number {
  const num = Number(raw);
  return Number.isFinite(num) ? Math.trunc(num) : 0;
}

/** 读取非负整数值（负数、NaN 或非数字类型均回退为 0）。 */
function readNonNegativeInt(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
  if (typeof raw === 'string' && raw.trim().length === 0) return 0;
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) return Math.trunc(num);
  return 0;
}

/** 规整节点类别字符串（未知值回退 topic）。 */
function normalizeNodeType(raw: unknown): ThinkingNodeType {
  if (typeof raw !== 'string') return 'topic';
  return NODE_TYPE_MAP.get(raw.trim().toLowerCase()) ?? 'topic';
}

/** 规整思考节点检查登记的使用类别（未知或缺失时回退 knowledge）。 */
function normalizeCheckUsageKind(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_CHECK_USAGE_KIND;
  return USAGE_KIND_MAP.get(raw.trim().toLowerCase()) ?? DEFAULT_CHECK_USAGE_KIND;
}

/** 规整字符串列表（支持 JSON 字符串或数组入参，去空、去重、可选排除自身 ID 并保序）。 */
function normalizeDistinctTextList(raw: unknown, excludeId?: string): string[] {
  let list: unknown = raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try { list = JSON.parse(raw) as unknown; } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (clean.length === 0 || seen.has(clean) || (excludeId !== undefined && clean === excludeId)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** 安全解析数据库 ext_json 列为普通键值对象（损坏 JSON 或非对象返回空对象）。 */
function parseExtObject(raw: unknown): Record<string, unknown> {
  if (recordUtils.isPlainObject(raw)) return { ...raw };
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return recordUtils.isPlainObject(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

/** 规整思考节点演进副本历史数组（校验字段类型并截断至最近 30 条）。 */
function normalizeRevisions(raw: unknown): ThinkingNodeRevision[] {
  if (!Array.isArray(raw)) return [];
  const out: ThinkingNodeRevision[] = [];
  for (const item of raw) {
    if (!recordUtils.isPlainObject(item)) continue;
    const rawVer = readNonNegativeInt(item.version);
    const cleanActor = recordUtils.readStringField({ record: item, keys: ['actor'] });
    out.push({
      version: rawVer >= 1 ? rawVer : out.length + 1,
      sessionId: recordUtils.readStringField({ record: item, keys: ['sessionId'] }),
      title: recordUtils.readStringField({ record: item, keys: ['title'] }),
      summary: recordUtils.readStringField({ record: item, keys: ['summary'] }),
      tags: normalizeDistinctTextList(item.tags),
      actor: cleanActor.length > 0 ? cleanActor : DEFAULT_REVISION_ACTOR,
      atMs: readNonNegativeInt(item.atMs),
    });
  }
  return out.slice(-MAX_NODE_REVISIONS);
}

/** 解析 thinking_nodes.ext_json 扩展字段。 */
function parseNodeExt(rawExtJson: unknown, selfId: string, nodeType = 'knowledge'): ParsedNodeExt {
  const baseExt = parseExtObject(rawExtJson);
  const cleanType = nodeType.trim().length > 0 ? nodeType.trim() : 'knowledge';
  return {
    baseExt,
    tags: normalizeDistinctTextList(baseExt.tags),
    links: normalizeDistinctTextList(baseExt.links, selfId),
    toolName: recordUtils.readStringField({ record: baseExt, keys: ['toolName'] }),
    category: resolveNodeCategory(cleanType, baseExt.category),
    sourceUrl: recordUtils.readStringField({ record: baseExt, keys: ['sourceUrl'] }),
    revisions: normalizeRevisions(baseExt.revisions),
  };
}

/** 将节点扩展属性无损序列化为 thinking_nodes.ext_json 字符串。 */
function serializeNodeExt(input: {
  readonly baseExt: Record<string, unknown>;                          /** 原扩展基座对象 */
  readonly tags: readonly string[];                                   /** 知识标签列表 */
  readonly links: readonly string[];                                  /** 双链节点 ID 列表 */
  readonly toolName: string;                                          /** 关联工具名称 */
  readonly category: string;                                          /** 知识分类标签 */
  readonly sourceUrl: string;                                         /** 知识来源 URL */
  readonly revisions: readonly ThinkingNodeRevision[];                /** 演进副本历史 */
}): string {
  return JSON.stringify({
    ...input.baseExt,
    tags: input.tags,
    links: input.links,
    toolName: input.toolName,
    category: input.category,
    sourceUrl: input.sourceUrl,
    revisions: input.revisions.slice(-MAX_NODE_REVISIONS),
  });
}

/** 根据节点新建或更新内容计算演进副本历史（新建记第 1 版，实质变更追加新版并封顶 30 版）。 */
function computeNodeRevisions(input: {
  readonly existing?: ThinkingNodeRecord;                             /** 既有节点快照 */
  readonly title: string;                                             /** 最新标题 */
  readonly summary: string;                                           /** 最新摘要正文 */
  readonly tags: readonly string[];                                   /** 最新标签列表 */
  readonly sessionId: string;                                         /** 触发演进的会话 ID */
  readonly actor: string;                                             /** 触发演进的操作方标识 */
  readonly nowMs: number;                                             /** 当前毫秒时间戳 */
}): ThinkingNodeRevision[] {
  const sessionId = input.sessionId.trim();
  const actor = input.actor.trim().length > 0 ? input.actor.trim() : DEFAULT_REVISION_ACTOR;
  const makeEntry = (version: number): ThinkingNodeRevision => ({
    version, sessionId, title: input.title, summary: input.summary,
    tags: [...input.tags], actor, atMs: input.nowMs,
  });
  if (input.existing === undefined) return [makeEntry(1)];

  const prev = input.existing.revisions;
  const lastRev = prev.length > 0 ? prev[prev.length - 1] : undefined;
  const baseTitle = lastRev !== undefined ? lastRev.title : input.existing.title;
  const baseSummary = lastRev !== undefined ? lastRev.summary : input.existing.summary;
  const baseTags = lastRev !== undefined ? lastRev.tags : input.existing.tags;
  const nextVersion = lastRev !== undefined ? lastRev.version + 1 : 1;
  const tagsEqual = input.tags.length === baseTags.length && input.tags.every((t, i) => t === baseTags[i]);
  if (input.title === baseTitle && input.summary === baseSummary && tagsEqual) {
    return prev.slice(-MAX_NODE_REVISIONS);
  }
  return [...prev, makeEntry(nextVersion)].slice(-MAX_NODE_REVISIONS);
}

/** 回写指定思考节点的 ext_json 与 updated_at 字段。 */
function updateNodeExtJson(bus: Bus, nodeId: string, extJson: string, nowMs: number, reason: string): void {
  bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'runSql',
    args: [{
      sql: 'UPDATE thinking_nodes SET ext_json = ?, updated_at = ? WHERE id = ?',
      params: [extJson, nowMs, nodeId],
    }],
    reason,
  });
}

/** 同步更新对端思考节点的 ext_json.links（支持双向建链与双向解链）。 */
function syncPeerNodeLink(
  bus: Bus, targetNodeId: string, peerNodeId: string, mode: 'link' | 'unlink', nowMs: number,
): boolean {
  const row = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT id, node_type, ext_json FROM thinking_nodes WHERE id = ?', params: [targetNodeId] }],
    reason: '双向双链同步前读取目标思考节点扩展字段',
  });
  if (row === undefined) return false;
  const nodeType = recordUtils.readStringField({ record: row, keys: ['node_type'] });
  const parsed = parseNodeExt(row.ext_json, targetNodeId, nodeType);
  let nextLinks = [...parsed.links];
  if (mode === 'link') {
    if (nextLinks.includes(peerNodeId)) return true;
    nextLinks.push(peerNodeId);
  } else {
    nextLinks = nextLinks.filter((id) => id !== peerNodeId);
    if (nextLinks.length === parsed.links.length) return true;
  }
  const nextExtJson = serializeNodeExt({ ...parsed, links: nextLinks });
  updateNodeExtJson(bus, targetNodeId, nextExtJson, nowMs, '双向双链同步更新对端思考节点的关联链接列表');
  return true;
}

/** 合并当前节点的双向双链列表并核验 linkNodeId 目标是否存在。 */
function resolveNodeLinkChanges(input: {
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly nodeId: string;                                            /** 当前节点 ID */
  readonly baseLinks: readonly string[];                              /** 原双链列表 */
  readonly rawLinks?: readonly string[];                              /** 可选全量替换双链 */
  readonly linkNodeId?: string;                                       /** 可选双向建链目标 ID */
  readonly unlinkNodeId?: string;                                     /** 可选双向解链目标 ID */
}): LinkChangePlan {
  let nextLinks = [...input.baseLinks];
  if (input.rawLinks !== undefined) nextLinks = normalizeDistinctTextList(input.rawLinks, input.nodeId);

  let linkTargetId = '';
  if (typeof input.linkNodeId === 'string') {
    const clean = input.linkNodeId.trim();
    if (clean.length > 0 && clean !== input.nodeId) linkTargetId = clean;
  }
  let unlinkTargetId = '';
  if (typeof input.unlinkNodeId === 'string') {
    const clean = input.unlinkNodeId.trim();
    if (clean.length > 0 && clean !== input.nodeId) unlinkTargetId = clean;
  }

  let hasValidLinkTarget = false;
  if (linkTargetId.length > 0 && linkTargetId !== unlinkTargetId) {
    const targetRow = input.bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'queryOne',
      args: [{ sql: 'SELECT id FROM thinking_nodes WHERE id = ?', params: [linkTargetId] }], reason: '核验双向双链目标节点是否存在',
    });
    hasValidLinkTarget = targetRow !== undefined;
  }
  if (hasValidLinkTarget && !nextLinks.includes(linkTargetId)) nextLinks.push(linkTargetId);
  if (unlinkTargetId.length > 0) {
    nextLinks = nextLinks.filter((item) => item !== unlinkTargetId);
  }
  return { nextLinks, linkTargetId, hasValidLinkTarget, unlinkTargetId };
}

/** 级联删除节点后清理同机器人存活节点 ext_json.links 中的悬空引用。 */
function pruneDeletedNodeLinks(bus: Bus, botId: string, deletedIds: readonly string[], nowMs: number): void {
  if (deletedIds.length === 0) return;
  const deletedSet = new Set(deletedIds);
  const rows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{ sql: 'SELECT id, node_type, ext_json FROM thinking_nodes WHERE bot_id = ?', params: [botId] }],
    reason: '删除节点后扫描存活节点清理悬空双向链接',
  });
  for (const row of rows) {
    const rowId = recordUtils.readStringField({ record: row, keys: ['id'] });
    if (rowId.length === 0) continue;
    const nodeType = recordUtils.readStringField({ record: row, keys: ['node_type'] });
    const parsed = parseNodeExt(row.ext_json, rowId, nodeType);
    const filtered = parsed.links.filter((linkId) => !deletedSet.has(linkId));
    if (filtered.length === parsed.links.length) continue;
    updateNodeExtJson(
      bus, rowId, serializeNodeExt({ ...parsed, links: filtered }),
      nowMs, '移除已被级联删除节点在存活节点中的双向链接',
    );
  }
}

//==========================================================
// 三、表注册、思考图 CRUD 与约束检查登记 API
//==========================================================

/** 将数据库 `thinking_nodes` 行转换为对外结构化对象。 */
export function rowToThinkingNode(row: Record<string, unknown>): ThinkingNodeRecord {
  const id = recordUtils.readStringField({ record: row, keys: ['id'] });
  const nodeType = normalizeNodeType(row.node_type);
  const ext = parseNodeExt(row.ext_json, id, nodeType);
  return {
    id,
    botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
    parentId: recordUtils.readStringField({ record: row, keys: ['parent_id'] }),
    nodeType,
    category: ext.category,
    title: recordUtils.readStringField({ record: row, keys: ['title'] }),
    summary: recordUtils.readStringField({ record: row, keys: ['summary'] }),
    mandatory: Number(row.mandatory) === 1,
    sortOrder: readSafeInt(row.sort_order),
    sessionIds: normalizeDistinctTextList(row.session_ids),
    tags: ext.tags,
    links: ext.links,
    toolName: ext.toolName,
    sourceUrl: ext.sourceUrl,
    revisions: ext.revisions,
    createdAt: readSafeInt(row.created_at),
    updatedAt: readSafeInt(row.updated_at),
  };
}

/** 按 Drizzle 单源 Schema 幂等注册思考图两张核心数据表与查询索引。 */
export function initThinkingGraphTables(bus: Bus): void {
  bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'registerDrizzleTable',
    args: [{ plugin: 'decision', table: thinkingNodesTable, indexes: THINKING_NODES_INDEXES }],
    reason: '初始化：按 Drizzle Schema 单源登记思考图节点与主题约束持久化表',
  });
  bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'registerDrizzleTable',
    args: [{ plugin: 'decision', table: thinkingChecksTable, indexes: THINKING_CHECKS_INDEXES }],
    reason: '初始化：按 Drizzle Schema 单源登记思考图强制约束执行检查登记表',
  });
}

/** 查询指定机器人的全部思考图节点与强制约束执行登记历史。 */
export function getThinkingGraph(bus: Bus, botId: string): ThinkingGraphResult {
  const cleanBotId = botId.trim();
  if (cleanBotId.length === 0) return { botId: '', nodes: [], checks: [] };
  const nodeSql = [
    'SELECT id, bot_id, parent_id, node_type, title, summary, mandatory, sort_order,',
    'session_ids, ext_json, created_at, updated_at',
    'FROM thinking_nodes WHERE bot_id = ? ORDER BY sort_order ASC, created_at ASC',
  ].join(' ');
  const nodeRows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll', args: [{ sql: nodeSql, params: [cleanBotId] }],
    reason: '查询机器人思考图主题、知识卡片、工具节点、双链与演进历史',
  });
  const checkSql = [
    'SELECT id, bot_id, node_id, session_id, actor, status, note, ext_json,',
    'created_at, updated_at FROM thinking_checks WHERE bot_id = ? ORDER BY created_at DESC',
  ].join(' ');
  const checkRows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll', args: [{ sql: checkSql, params: [cleanBotId] }],
    reason: '查询机器人思考图约束与知识工具引用检查登记记录',
  });
  const checks: ThinkingCheckRecord[] = checkRows.map((row) => {
    const extObj = parseExtObject(row.ext_json);
    return {
      id: recordUtils.readStringField({ record: row, keys: ['id'] }),
      botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
      nodeId: recordUtils.readStringField({ record: row, keys: ['node_id'] }),
      sessionId: recordUtils.readStringField({ record: row, keys: ['session_id'] }),
      actor: recordUtils.readStringField({ record: row, keys: ['actor'] }),
      status: recordUtils.readStringField({ record: row, keys: ['status'] }),
      note: recordUtils.readStringField({ record: row, keys: ['note'] }),
      orderIndex: readNonNegativeInt(extObj.orderIndex),
      usageKind: normalizeCheckUsageKind(extObj.usageKind),
      createdAt: readSafeInt(row.created_at),
      updatedAt: readSafeInt(row.updated_at),
    };
  });
  return { botId: cleanBotId, nodes: nodeRows.map(rowToThinkingNode), checks };
}

/** 创建或更新单个思考图节点，支持标签、双向双链同步与 30 版演进副本记录。 */
export function upsertThinkingNode(bus: Bus, data: UpsertThinkingNodeInput): ThinkingNodeRecord {
  // 1. 校验 botId / title 必填项，并查询既有思考节点快照以确定新建或更新模式
  const cleanBotId = data.botId.trim();
  const cleanTitle = typeof data.title === 'string' ? data.title.trim().slice(0, TITLE_MAX_CHARS) : '';
  if (cleanBotId.length === 0) throw new Error('botId 不能为空');

  const nowMs = Date.now();
  let nodeId = typeof data.id === 'string' ? data.id.trim() : '';
  let existingRow: Record<string, unknown> | undefined;
  if (nodeId.length > 0) {
    existingRow = bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'queryOne',
      args: [{ sql: 'SELECT * FROM thinking_nodes WHERE id = ?', params: [nodeId] }], reason: '更新前检查既有思考节点快照',
    });
  } else {
    nodeId = `tg_${recordUtils.generateId20(new Date(nowMs))}`;
  }
  if (existingRow === undefined && cleanTitle.length === 0) throw new Error('新建思考节点时 title 不能为空');

  const existing = existingRow !== undefined ? rowToThinkingNode(existingRow) : undefined;
  const baseExt = existingRow !== undefined ? parseExtObject(existingRow.ext_json) : {};


  // 2. 合并既有字段、会话关联、标签、双向双链计划与 30 版演进副本
  let parentId = existing !== undefined ? existing.parentId : '';
  if (data.parentId !== undefined) parentId = data.parentId.trim();
  if (parentId === nodeId) parentId = '';
  let nodeType: ThinkingNodeType = existing !== undefined ? existing.nodeType : 'topic';
  if (data.nodeType !== undefined) nodeType = normalizeNodeType(data.nodeType);
  let rawCat = existing !== undefined ? existing.category : '';
  if (typeof data.category === 'string') rawCat = data.category.trim();
  const category = resolveNodeCategory(nodeType, rawCat);
  const title = cleanTitle.length > 0 ? cleanTitle : (existing?.title ?? '');
  let summary = existing !== undefined ? existing.summary : '';
  if (data.summary !== undefined) summary = data.summary.trim();
  let mandatory = existing !== undefined ? existing.mandatory : nodeType === 'constraint';
  if (data.mandatory !== undefined) mandatory = data.mandatory === true;
  let sortOrder = existing !== undefined ? existing.sortOrder : 0;
  if (typeof data.sortOrder === 'number' && Number.isFinite(data.sortOrder)) sortOrder = Math.round(data.sortOrder);
  let sessionIds: string[] = existing !== undefined ? [...existing.sessionIds] : [];
  if (data.sessionIds !== undefined) sessionIds = normalizeDistinctTextList(data.sessionIds);
  if (typeof data.linkSessionId === 'string' && data.linkSessionId.trim().length > 0) {
    const linkSid = data.linkSessionId.trim();
    if (!sessionIds.includes(linkSid)) sessionIds.push(linkSid);
  }
  if (typeof data.unlinkSessionId === 'string' && data.unlinkSessionId.trim().length > 0) {
    const unlinkSid = data.unlinkSessionId.trim();
    sessionIds = sessionIds.filter((sid) => sid !== unlinkSid);
  }
  let tags: string[] = existing !== undefined ? [...existing.tags] : [];
  if (data.tags !== undefined) tags = normalizeDistinctTextList(data.tags);
  let toolName = existing !== undefined ? existing.toolName : '';
  if (typeof data.toolName === 'string') toolName = data.toolName.trim();
  let sourceUrl = existing !== undefined ? existing.sourceUrl : '';
  if (typeof data.sourceUrl === 'string') sourceUrl = data.sourceUrl.trim();
  let createdAt = nowMs;
  if (existing !== undefined && existing.createdAt > 0) createdAt = existing.createdAt;

  const linkPlan = resolveNodeLinkChanges({
    bus, nodeId, baseLinks: existing !== undefined ? existing.links : [],
    rawLinks: data.links, linkNodeId: data.linkNodeId, unlinkNodeId: data.unlinkNodeId,
  });
  let actor = DEFAULT_REVISION_ACTOR;
  if (typeof data.actor === 'string' && data.actor.trim().length > 0) actor = data.actor.trim();
  const revSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  const effectiveUpdatedAt = existing !== undefined ? Math.max(nowMs, existing.updatedAt + 1) : nowMs;
  const nextRevisions = computeNodeRevisions({
    existing, title, summary, tags, sessionId: revSessionId, actor, nowMs: effectiveUpdatedAt,
  });
  const mandatoryFlag = mandatory ? 1 : 0;
  const sessionIdsJson = JSON.stringify(sessionIds);
  const extJson = serializeNodeExt({
    baseExt, tags, links: linkPlan.nextLinks, toolName, category, sourceUrl, revisions: nextRevisions,
  });


  // 3. 单事务内原子落盘节点 INSERT/UPDATE 并同步对端双链
  const updateNodeSql = [
    'UPDATE thinking_nodes SET parent_id = ?, node_type = ?, title = ?, summary = ?,',
    'mandatory = ?, sort_order = ?, session_ids = ?, ext_json = ?, updated_at = ? WHERE id = ?',
  ].join(' ');
  const insertNodeSql = [
    'INSERT INTO thinking_nodes (id, bot_id, parent_id, node_type, title, summary,',
    'mandatory, sort_order, session_ids, ext_json, created_at, updated_at)',
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ].join(' ');
  bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'transaction',
    args: [() => {
      if (existing !== undefined) {
        bus.CallFn({
          from: 'decision', plugin: 'store', fn: 'runSql',
          args: [{
            sql: updateNodeSql,
            params: [
              parentId, nodeType, title, summary, mandatoryFlag,
              sortOrder, sessionIdsJson, extJson, effectiveUpdatedAt, nodeId,
            ],
          }],
          reason: '持久化更新既有思考图节点、标签、双链与演进历史',
        });
      } else {
        bus.CallFn({
          from: 'decision', plugin: 'store', fn: 'runSql',
          args: [{
            sql: insertNodeSql,
            params: [
              nodeId, cleanBotId, parentId, nodeType, title, summary,
              mandatoryFlag, sortOrder, sessionIdsJson, extJson, createdAt, nowMs,
            ],
          }],
          reason: '持久化新建思考图节点、扩展标签、双链与初始演进版本',
        });
      }
      if (linkPlan.hasValidLinkTarget) {
        syncPeerNodeLink(bus, linkPlan.linkTargetId, nodeId, 'link', nowMs);
      }
      if (linkPlan.unlinkTargetId.length > 0) {
        syncPeerNodeLink(bus, linkPlan.unlinkTargetId, nodeId, 'unlink', nowMs);
      }
    }],
    reason: '在事务内原子保存思考节点与双向双链',
  });

  return {
    id: nodeId, botId: cleanBotId, parentId, nodeType, category, title, summary, mandatory,
    sortOrder, sessionIds, tags, links: linkPlan.nextLinks, toolName, sourceUrl,
    revisions: nextRevisions, createdAt, updatedAt: effectiveUpdatedAt,
  };
}

/** 级联删除指定思考节点及其全部子分支、关联检查记录及存活节点的悬空双链。 */
export function deleteThinkingNode(
  bus: Bus, nodeId: string,
): { readonly deletedIds: string[]; readonly botId: string } {
  const cleanId = nodeId.trim();
  if (cleanId.length === 0) return { deletedIds: [], botId: '' };
  const targetRow = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT bot_id FROM thinking_nodes WHERE id = ?', params: [cleanId] }],
    reason: '删除前查找思考节点归属机器人以便级联清理子树',
  });
  if (targetRow === undefined) return { deletedIds: [], botId: '' };

  const botId = recordUtils.readStringField({ record: targetRow, keys: ['bot_id'] });
  const allRows = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{ sql: 'SELECT id, parent_id FROM thinking_nodes WHERE bot_id = ?', params: [botId] }],
    reason: '收集同机器人思考节点父子关系以级联删除子分支',
  });

  // 2. 广度优先收集目标节点及全量后代分支（防环去重）
  const childrenMap = new Map<string, string[]>();
  for (const row of allRows) {
    const id = recordUtils.readStringField({ record: row, keys: ['id'] });
    const pid = recordUtils.readStringField({ record: row, keys: ['parent_id'] });
    if (id.length === 0 || pid.length === 0) continue;
    const kids = childrenMap.get(pid) ?? [];
    kids.push(id);
    childrenMap.set(pid, kids);
  }
  const toDelete: string[] = [];
  const visited = new Set<string>([cleanId]);
  const queue: string[] = [cleanId];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur === undefined) continue;
    toDelete.push(cur);
    for (const kid of (childrenMap.get(cur) ?? []).filter((id) => !visited.has(id))) {
      visited.add(kid);
      queue.push(kid);
    }
  }


  // 3. 单事务内原子级联删除检查记录、节点子树与存活节点悬空双链

  const placeholders = toDelete.map(() => '?').join(', ');
  bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'transaction',
    args: [() => {
      bus.CallFn({
        from: 'decision', plugin: 'store', fn: 'runSql',
        args: [{ sql: `DELETE FROM thinking_checks WHERE node_id IN (${placeholders})`, params: toDelete }],
        reason: '级联清理被删思考节点关联的强制约束检查记录',
      });
      bus.CallFn({
        from: 'decision', plugin: 'store', fn: 'runSql',
        args: [{ sql: `DELETE FROM thinking_nodes WHERE id IN (${placeholders})`, params: toDelete }],
        reason: '级联删除目标思考节点及全部子分支',
      });
      pruneDeletedNodeLinks(bus, botId, toDelete, Date.now());
    }],
    reason: '在事务内原子级联删除思考子树、检查记录与悬空双链',
  });
  return { deletedIds: toDelete, botId };
}

/** 登记一次强制约束检查或知识/工具引用记录（强制填写依据或使用说明）。 */
export function registerThinkingCheck(bus: Bus, data: RegisterThinkingCheckInput): ThinkingCheckRecord {
  // 1. 校验 nodeId / note 必填项并核验目标思考节点存在与归属机器人
  const cleanNodeId = data.nodeId.trim();
  const cleanNote = data.note.trim();
  if (cleanNodeId.length === 0) throw new Error('nodeId 不能为空');
  if (cleanNote.length === 0) throw new Error('必须说明已遵守依据、引用说明或未遵循原因（note 不能为空）');

  const nodeRow = bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT bot_id FROM thinking_nodes WHERE id = ?', params: [cleanNodeId] }],
    reason: '核验目标思考节点是否存在并补齐归属机器人',
  });
  if (nodeRow === undefined) throw new Error(`未找到思考节点：${cleanNodeId}`);

  let botId = recordUtils.readStringField({ record: nodeRow, keys: ['bot_id'] });
  if (typeof data.botId === 'string' && data.botId.trim().length > 0) botId = data.botId.trim();


  // 2. 规整检查状态、执行方、引用类别并落盘写入 thinking_checks 台账
  let status = 'followed';
  if (typeof data.status === 'string') {
    const cleanStatus = data.status.trim().toLowerCase();
    if (ALLOWED_CHECK_STATUSES.has(cleanStatus)) status = cleanStatus;
  }
  let actor = 'ai/session';
  if (typeof data.actor === 'string' && data.actor.trim().length > 0) actor = data.actor.trim();
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  const orderIndex = readNonNegativeInt(data.orderIndex);
  const usageKind = normalizeCheckUsageKind(data.usageKind);
  const extJson = JSON.stringify({ orderIndex, usageKind });
  const nowMs = Date.now();
  const checkId = `chk_${recordUtils.generateId20(new Date(nowMs))}`;

  const insertCheckSql = [
    'INSERT INTO thinking_checks',
    '(id, bot_id, node_id, session_id, actor, status, note, ext_json, created_at, updated_at)',
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ].join(' ');
  bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'runSql',
    args: [{
      sql: insertCheckSql,
      params: [checkId, botId, cleanNodeId, sessionId, actor, status, cleanNote, extJson, nowMs, nowMs],
    }],
    reason: '写入约束遵守、知识使用或工具引用登记台账',
  });
  return {
    id: checkId, botId, nodeId: cleanNodeId, sessionId, actor, status,
    note: cleanNote, orderIndex, usageKind, createdAt: nowMs, updatedAt: nowMs,
  };
}

//==========================================================
// 四、向 Tools 骨架批量注册 3 个思考图内置工具
//==========================================================

/** 从参数对象读取可选字符串数组或有限数字字段。 */
function readOptionalStringArray(record: Record<string, unknown>, key: string): readonly string[] | undefined {
  const raw = record[key];
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === 'string');
}

/** 从参数对象读取可选有限数字字段。 */
function readOptionalFiniteNumber(record: Record<string, unknown>, key: string): number | undefined {
  const raw = record[key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return undefined;
}

/** 登记思考图全部 3 个内置工具至 tools 骨架插件。 */
export function registerThinkingGraphTools(bus: Bus, onNodeSaved: (node: ThinkingNodeRecord) => void): void {
  // 1. 查询思考图只读工具（thinking_graph_get）
  bus.CallFn({
    from: 'decision', plugin: 'tools', fn: 'register',
    args: [{
      name: 'thinking_graph_get',
      description: '查询指定机器人的思考图（主题、约束、执行分支、知识卡片、工具节点、双链与演进历史）',
      owner: 'decision', sessionKinds: ['front', 'work'], requiredParams: ['botId'],
      parameters: {
        type: 'object',
        properties: { botId: { type: 'string', description: '目标机器人唯一 ID（如 xiaohe）' } },
        required: ['botId'],
      },
      run: (toolInput) => {
        const botId = recordUtils.readStringField({ record: toolInput.args, keys: ['botId'] });
        return JSON.stringify(getThinkingGraph(bus, botId));
      },
    }],
    reason: '登记 thinking_graph_get 工具供内外 AI 读取中心主题与强行约束',
  });


  // 2. 思考节点创建与演进工具（thinking_graph_upsert_node）
  bus.CallFn({
    from: 'decision', plugin: 'tools', fn: 'register',
    args: [{
      name: 'thinking_graph_upsert_node',
      description: '创建或更新思考图节点（支持知识卡、工具节点、标签、双向双链与演进副本）',
      owner: 'decision', sessionKinds: ['front', 'work'], requiredParams: ['botId', 'title'],
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '可选既有节点 ID（传入即更新，缺省即新建）' },
          botId: { type: 'string', description: '目标机器人 ID' },
          parentId: { type: 'string', description: '可选父节点 ID（中心主题留空）' },
          nodeType: { type: 'string', description: 'topic | constraint | execution | knowledge | tool' },
          category: { type: 'string', description: '可选自定义知识分类标签（缺省按 nodeType 自动映射）' },
          title: { type: 'string', description: '节点标题（落盘保留前 60 字符）' },
          summary: { type: 'string', description: '主题描述、强制规范正文、知识内容或执行汇总' },
          mandatory: { type: 'boolean', description: '是否为强行检查约束节点' },
          sortOrder: { type: 'number', description: '同级顺序号' },
          sessionIds: { type: 'array', items: { type: 'string' }, description: '可选全量替换关联会话列表' },
          linkSessionId: { type: 'string', description: '可选追加关联的 20 位会话 ID' },
          unlinkSessionId: { type: 'string', description: '可选解除关联的 20 位会话 ID' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选知识标签列表（自动去空去重）' },
          links: { type: 'array', items: { type: 'string' }, description: '可选全量替换双链节点 ID 列表' },
          linkNodeId: { type: 'string', description: '可选双向建链目标节点 ID（同步更新双方 links）' },
          unlinkNodeId: { type: 'string', description: '可选双向解链目标节点 ID（同步移除双方 links）' },
          toolName: { type: 'string', description: '可选关联工具名称（tool 类节点常用）' },
          sourceUrl: { type: 'string', description: '可选知识来源 URL 或引用链接' },
          actor: { type: 'string', description: '可选触发演进的操作方标识（缺省 system）' },
          sessionId: { type: 'string', description: '可选触发演进的 20 位会话 ID' },
        },
        required: ['botId', 'title'],
      },
      run: (toolInput) => {
        const args = toolInput.args;
        const argSid = recordUtils.readOptionalText({ record: args, key: 'sessionId', trim: true });
        let nodeType: ThinkingNodeType | undefined;
        if (typeof args.nodeType === 'string') nodeType = NODE_TYPE_MAP.get(args.nodeType.trim().toLowerCase());
        const saved = upsertThinkingNode(bus, {
          id: recordUtils.readOptionalText({ record: args, key: 'id', trim: true }),
          botId: recordUtils.readStringField({ record: args, keys: ['botId'] }),
          parentId: recordUtils.readOptionalText({ record: args, key: 'parentId', trim: true }),
          nodeType,
          category: recordUtils.readOptionalText({ record: args, key: 'category', trim: true }),
          title: recordUtils.readStringField({ record: args, keys: ['title'] }),
          summary: recordUtils.readOptionalText({ record: args, key: 'summary', trim: true }),
          mandatory: typeof args.mandatory === 'boolean' ? args.mandatory : undefined,
          sortOrder: readOptionalFiniteNumber(args, 'sortOrder'),
          sessionIds: readOptionalStringArray(args, 'sessionIds'),
          linkSessionId: recordUtils.readOptionalText({ record: args, key: 'linkSessionId', trim: true }),
          unlinkSessionId: recordUtils.readOptionalText({ record: args, key: 'unlinkSessionId', trim: true }),
          tags: readOptionalStringArray(args, 'tags'),
          links: readOptionalStringArray(args, 'links'),
          linkNodeId: recordUtils.readOptionalText({ record: args, key: 'linkNodeId', trim: true }),
          unlinkNodeId: recordUtils.readOptionalText({ record: args, key: 'unlinkNodeId', trim: true }),
          toolName: recordUtils.readOptionalText({ record: args, key: 'toolName', trim: true }),
          sourceUrl: recordUtils.readOptionalText({ record: args, key: 'sourceUrl', trim: true }),
          actor: recordUtils.readOptionalText({ record: args, key: 'actor', trim: true }),
          sessionId: argSid !== undefined && argSid.length > 0 ? argSid : toolInput.session.row.id,
        });
        onNodeSaved(saved);
        return JSON.stringify(saved);
      },
    }],
    reason: '登记 thinking_graph_upsert_node 工具供内外 AI 维护主题与知识双链',
  });


  // 3. 约束遵守与知识工具引用台账工具（thinking_graph_register_check）
  bus.CallFn({
    from: 'decision', plugin: 'tools', fn: 'register',
    args: [{
      name: 'thinking_graph_register_check',
      description: '对强行约束、知识卡片或工具节点登记执行检查与调用引用情况（防注意力稀释）',
      owner: 'decision', sessionKinds: ['front', 'work'], requiredParams: ['nodeId', 'note'],
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string', description: '可选归属机器人 ID' },
          nodeId: { type: 'string', description: '目标约束或知识工具节点 ID' },
          sessionId: { type: 'string', description: '关联的 20 位会话编号' },
          actor: { type: 'string', description: '执行方标识（如 external/XiaoHe）' },
          status: { type: 'string', description: 'used | traversed | followed | waived | pending' },
          note: { type: 'string', description: '必填：已遵守情况、引用说明或未遵循理由' },
          orderIndex: { type: 'number', description: '可选单次会话调用轨迹顺序号（非负整数，默认 0）' },
          usageKind: { type: 'string', description: '可选引用检查类别：knowledge | tool | constraint' },
        },
        required: ['nodeId', 'note'],
      },
      run: (toolInput) => {
        const args = toolInput.args;
        const argSid = recordUtils.readOptionalText({ record: args, key: 'sessionId', trim: true });
        let usageKind: 'knowledge' | 'tool' | 'constraint' | undefined;
        if (typeof args.usageKind === 'string') usageKind = USAGE_KIND_MAP.get(args.usageKind.trim().toLowerCase());
        const checked = registerThinkingCheck(bus, {
          botId: recordUtils.readOptionalText({ record: args, key: 'botId', trim: true }),
          nodeId: recordUtils.readStringField({ record: args, keys: ['nodeId'] }),
          sessionId: argSid !== undefined && argSid.length > 0 ? argSid : toolInput.session.row.id,
          actor: recordUtils.readOptionalText({ record: args, key: 'actor', trim: true }),
          status: recordUtils.readOptionalText({ record: args, key: 'status', trim: true }),
          note: recordUtils.readStringField({ record: args, keys: ['note'] }),
          orderIndex: readOptionalFiniteNumber(args, 'orderIndex'),
          usageKind,
        });
        return JSON.stringify(checked);
      },
    }],
    reason: '登记 thinking_graph_register_check 工具强制 AI 登记规范与知识引用情况',
  });
}
