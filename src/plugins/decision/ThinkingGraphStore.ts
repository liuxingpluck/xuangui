/** 思考图（Thinking Graph）Drizzle 单源表定义、SQLite 持久化、双向双链/演进历史与内置工具模块。 */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Bus } from '../../Bus.ts';
import type {
  RegisterThinkingCheckInput, ThinkingCheckRecord, ThinkingGraphResult,
  ThinkingNodeRecord, ThinkingNodeRevision, ThinkingNodeType, UpsertThinkingNodeInput,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 一、常量、Drizzle 双表 Schema 与扩展解析类型 =======================================

export const TITLE_MAX_CHARS = 60;
const MAX_NODE_REVISIONS = 30;
const DEFAULT_REVISION_ACTOR = 'system';
const DEFAULT_CHECK_USAGE_KIND = 'knowledge';

export const thinkingNodesTable = sqliteTable('thinking_nodes', {
  id: text('id').primaryKey(),
  botId: text('bot_id').notNull(),
  parentId: text('parent_id').notNull().default(''),
  nodeType: text('node_type').notNull().default('topic'),
  title: text('title').notNull(),
  summary: text('summary').notNull().default(''),
  mandatory: integer('mandatory').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  sessionIds: text('session_ids').notNull().default('[]'),
  extJson: text('ext_json').notNull().default('{}'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const thinkingChecksTable = sqliteTable('thinking_checks', {
  id: text('id').primaryKey(),
  botId: text('bot_id').notNull(),
  nodeId: text('node_id').notNull(),
  sessionId: text('session_id').notNull().default(''),
  actor: text('actor').notNull().default(''),
  status: text('status').notNull().default('followed'),
  note: text('note').notNull().default(''),
  extJson: text('ext_json').notNull().default('{}'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

const THINKING_NODES_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_thinking_nodes_bot ON thinking_nodes (bot_id, parent_id, sort_order, created_at);',
];
const THINKING_CHECKS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_thinking_checks_node ON thinking_checks (bot_id, node_id, created_at DESC);',
];
const NODE_TYPE_MAP = new Map<string, ThinkingNodeType>([
  ['topic', 'topic'], ['constraint', 'constraint'], ['execution', 'execution'],
  ['knowledge', 'knowledge'], ['tool', 'tool'],
]);
const DEFAULT_CATEGORY_BY_NODE_TYPE = new Map<string, string>([
  ['topic', '主题'], ['constraint', '规范'], ['execution', '执行'], ['knowledge', '知识'], ['tool', '工具'],
]);
const ALLOWED_CHECK_STATUSES = new Set(['followed', 'waived', 'pending', 'used', 'traversed']);
const USAGE_KIND_MAP = new Map<string, 'knowledge' | 'tool' | 'constraint'>([
  ['knowledge', 'knowledge'], ['tool', 'tool'], ['constraint', 'constraint'],
]);

/** 节点扩展 JSON 解析结果。 */
interface ParsedNodeExt {
  readonly baseExt: Record<string, unknown>;     /** 保留未知键的扩展基座对象 */
  readonly tags: string[];                       /** 去重保序的知识标签列表 */
  readonly links: string[];                      /** 去重且排除自身的双链节点列表 */
  readonly toolName: string;                     /** 关联工具名称 */
  readonly category: string;                     /** 生效知识分类中文标签 */
  readonly sourceUrl: string;                    /** 知识来源 URL */
  readonly revisions: ThinkingNodeRevision[];    /** 演进副本历史（最近 30 条） */
}

/** 节点双链变更计划。 */
interface LinkChangePlan {
  readonly nextLinks: string[];            /** 合并后的双链节点列表 */
  readonly linkTargetId: string;           /** 待双向建链目标节点 ID */
  readonly hasValidLinkTarget: boolean;    /** 建链目标节点是否存在 */
  readonly unlinkTargetId: string;         /** 待双向解链目标节点 ID */
}


// ======================================= 二、字段规整、SQL 辅助、演进版本与双向双链维护 =======================================

/** 执行写 SQL 辅助。 */
function runSql(bus: Bus, sql: string, params: readonly unknown[], reason: string): void {
  bus.CallFn({ from: 'decision', plugin: 'store', fn: 'runSql', args: [{ sql, params: [...params] }], reason });
}

/** 执行单行只读查询辅助。 */
function queryOne(
  bus: Bus, sql: string, params: readonly unknown[], reason: string,
): Record<string, unknown> | undefined {
  return bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne', args: [{ sql, params: [...params] }], reason,
  });
}

/** 执行多行只读查询辅助。 */
function queryAll(bus: Bus, sql: string, params: readonly unknown[], reason: string): Record<string, unknown>[] {
  return bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll', args: [{ sql, params: [...params] }], reason,
  });
}

/** 执行 SQLite 原子事务辅助。 */
function runTx(bus: Bus, fn: () => void, reason: string): void {
  bus.CallFn({ from: 'decision', plugin: 'store', fn: 'transaction', args: [fn], reason });
}

/** 从记录读取单个字符串字段。 */
function str(record: Record<string, unknown>, key: string): string {
  return recordUtils.readStringField({ record, keys: [key] });
}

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
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

/** 规整节点类别字符串（未知值回退 topic）。 */
function normalizeNodeType(raw: unknown): ThinkingNodeType {
  return typeof raw === 'string' ? (NODE_TYPE_MAP.get(raw.trim().toLowerCase()) ?? 'topic') : 'topic';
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
  } catch { return {}; }
}

/** 规整思考节点演进副本历史数组（校验字段类型并截断至最近 30 条）。 */
function normalizeRevisions(raw: unknown): ThinkingNodeRevision[] {
  if (!Array.isArray(raw)) return [];
  const out: ThinkingNodeRevision[] = [];
  for (const item of raw) {
    if (!recordUtils.isPlainObject(item)) continue;
    const rawVer = readNonNegativeInt(item.version);
    out.push({
      version: rawVer >= 1 ? rawVer : out.length + 1,
      sessionId: str(item, 'sessionId'), title: str(item, 'title'), summary: str(item, 'summary'),
      tags: normalizeDistinctTextList(item.tags),
      actor: str(item, 'actor') || DEFAULT_REVISION_ACTOR, atMs: readNonNegativeInt(item.atMs),
    });
  }
  return out.slice(-MAX_NODE_REVISIONS);
}

/** 解析 thinking_nodes.ext_json 扩展字段。 */
function parseNodeExt(rawExtJson: unknown, selfId: string, nodeType = 'knowledge'): ParsedNodeExt {
  const baseExt = parseExtObject(rawExtJson);
  const cleanType = nodeType.trim() || 'knowledge';
  return {
    baseExt, tags: normalizeDistinctTextList(baseExt.tags), links: normalizeDistinctTextList(baseExt.links, selfId),
    toolName: str(baseExt, 'toolName'), category: resolveNodeCategory(cleanType, baseExt.category),
    sourceUrl: str(baseExt, 'sourceUrl'), revisions: normalizeRevisions(baseExt.revisions),
  };
}

/** 将节点扩展属性无损序列化为 thinking_nodes.ext_json 字符串。 */
function serializeNodeExt(ext: ParsedNodeExt): string {
  return JSON.stringify({
    ...ext.baseExt, tags: ext.tags, links: ext.links, toolName: ext.toolName,
    category: ext.category, sourceUrl: ext.sourceUrl, revisions: ext.revisions.slice(-MAX_NODE_REVISIONS),
  });
}

/** 根据节点新建或更新内容计算演进副本历史（新建记第 1 版，实质变更追加新版并封顶 30 版）。 */
function computeNodeRevisions(
  existing: ThinkingNodeRecord | undefined, title: string, summary: string,
  tags: readonly string[], rawSid: string, rawActor: string, nowMs: number,
): ThinkingNodeRevision[] {
  const sessionId = rawSid.trim();
  const actor = rawActor.trim() || DEFAULT_REVISION_ACTOR;
  const makeEntry = (version: number): ThinkingNodeRevision => ({
    version, sessionId, title, summary, tags: [...tags], actor, atMs: nowMs,
  });
  if (existing === undefined) return [makeEntry(1)];
  const prev = existing.revisions;
  const lastRev = prev.length > 0 ? prev[prev.length - 1] : undefined;
  const baseTitle = lastRev ? lastRev.title : existing.title;
  const baseSummary = lastRev ? lastRev.summary : existing.summary;
  const baseTags = lastRev ? lastRev.tags : existing.tags;
  const tagsEqual = tags.length === baseTags.length && tags.every((t, i) => t === baseTags[i]);
  if (title === baseTitle && summary === baseSummary && tagsEqual) return prev.slice(-MAX_NODE_REVISIONS);
  return [...prev, makeEntry(lastRev ? lastRev.version + 1 : 1)].slice(-MAX_NODE_REVISIONS);
}

/** 回写指定思考节点的 ext_json 与 updated_at 字段。 */
function updateNodeExtJson(bus: Bus, nodeId: string, extJson: string, nowMs: number, reason: string): void {
  runSql(bus, 'UPDATE thinking_nodes SET ext_json = ?, updated_at = ? WHERE id = ?', [extJson, nowMs, nodeId], reason);
}

/** 同步更新对端思考节点的 ext_json.links（支持双向建链与双向解链）。 */
function syncPeerNodeLink(
  bus: Bus, targetNodeId: string, peerNodeId: string, mode: 'link' | 'unlink', nowMs: number,
): boolean {
  const row = queryOne(
    bus, 'SELECT id, node_type, ext_json FROM thinking_nodes WHERE id = ?', [targetNodeId], '双向双链同步前读取目标节点扩展字段',
  );
  if (row === undefined) return false;
  const parsed = parseNodeExt(row.ext_json, targetNodeId, str(row, 'node_type'));
  let nextLinks = [...parsed.links];
  if (mode === 'link') {
    if (nextLinks.includes(peerNodeId)) return true;
    nextLinks.push(peerNodeId);
  } else {
    nextLinks = nextLinks.filter((id) => id !== peerNodeId);
    if (nextLinks.length === parsed.links.length) return true;
  }
  updateNodeExtJson(bus, targetNodeId, serializeNodeExt({ ...parsed, links: nextLinks }), nowMs, '双向双链同步更新对端节点链接');
  return true;
}

/** 合并当前节点的双向双链列表并核验 linkNodeId 目标是否存在。 */
function resolveNodeLinkChanges(
  bus: Bus, nodeId: string, baseLinks: readonly string[],
  rawLinks?: readonly string[], linkNodeId?: string, unlinkNodeId?: string,
): LinkChangePlan {
  let nextLinks = rawLinks !== undefined ? normalizeDistinctTextList(rawLinks, nodeId) : [...baseLinks];
  const cleanPeer = (raw?: string): string => {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    return clean.length > 0 && clean !== nodeId ? clean : '';
  };
  const linkTargetId = cleanPeer(linkNodeId);
  const unlinkTargetId = cleanPeer(unlinkNodeId);
  let hasValidLinkTarget = false;
  if (linkTargetId.length > 0 && linkTargetId !== unlinkTargetId) {
    hasValidLinkTarget = queryOne(
      bus, 'SELECT id FROM thinking_nodes WHERE id = ?', [linkTargetId], '核验双向双链目标节点是否存在',
    ) !== undefined;
  }
  if (hasValidLinkTarget && !nextLinks.includes(linkTargetId)) nextLinks.push(linkTargetId);
  if (unlinkTargetId.length > 0) nextLinks = nextLinks.filter((item) => item !== unlinkTargetId);
  return { nextLinks, linkTargetId, hasValidLinkTarget, unlinkTargetId };
}

/** 级联删除节点后清理同机器人存活节点 ext_json.links 中的悬空引用。 */
function pruneDeletedNodeLinks(bus: Bus, botId: string, deletedIds: readonly string[], nowMs: number): void {
  if (deletedIds.length === 0) return;
  const deletedSet = new Set(deletedIds);
  const rows = queryAll(
    bus, 'SELECT id, node_type, ext_json FROM thinking_nodes WHERE bot_id = ?', [botId], '删除节点后扫描存活节点清理悬空双链',
  );
  for (const row of rows) {
    const rowId = str(row, 'id');
    if (rowId.length === 0) continue;
    const parsed = parseNodeExt(row.ext_json, rowId, str(row, 'node_type'));
    const filtered = parsed.links.filter((linkId) => !deletedSet.has(linkId));
    if (filtered.length === parsed.links.length) continue;
    updateNodeExtJson(bus, rowId, serializeNodeExt({ ...parsed, links: filtered }), nowMs, '移除已删节点的悬空双向链接');
  }
}


// ======================================= 三、表注册、思考图 CRUD 与约束检查登记 API =======================================

/** 将数据库 `thinking_nodes` 行转换为对外结构化对象。 */
export function rowToThinkingNode(row: Record<string, unknown>): ThinkingNodeRecord {
  const id = str(row, 'id');
  const nodeType = normalizeNodeType(row.node_type);
  const ext = parseNodeExt(row.ext_json, id, nodeType);
  return {
    id, botId: str(row, 'bot_id'), parentId: str(row, 'parent_id'), nodeType, category: ext.category,
    title: str(row, 'title'), summary: str(row, 'summary'), mandatory: Number(row.mandatory) === 1,
    sortOrder: readSafeInt(row.sort_order), sessionIds: normalizeDistinctTextList(row.session_ids),
    tags: ext.tags, links: ext.links, toolName: ext.toolName, sourceUrl: ext.sourceUrl,
    revisions: ext.revisions, createdAt: readSafeInt(row.created_at), updatedAt: readSafeInt(row.updated_at),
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
  const nodeRows = queryAll(
    bus,
    'SELECT id, bot_id, parent_id, node_type, title, summary, mandatory, sort_order, session_ids, ext_json, '
      + 'created_at, updated_at FROM thinking_nodes WHERE bot_id = ? ORDER BY sort_order ASC, created_at ASC',
    [cleanBotId], '查询机器人思考图主题、知识卡片、工具节点、双链与演进历史',
  );
  const checkRows = queryAll(
    bus,
    'SELECT id, bot_id, node_id, session_id, actor, status, note, ext_json, created_at, updated_at '
      + 'FROM thinking_checks WHERE bot_id = ? ORDER BY created_at DESC',
    [cleanBotId], '查询机器人思考图约束与知识工具引用检查登记记录',
  );
  const checks: ThinkingCheckRecord[] = checkRows.map((row) => {
    const extObj = parseExtObject(row.ext_json);
    return {
      id: str(row, 'id'), botId: str(row, 'bot_id'), nodeId: str(row, 'node_id'), sessionId: str(row, 'session_id'),
      actor: str(row, 'actor'), status: str(row, 'status'), note: str(row, 'note'),
      orderIndex: readNonNegativeInt(extObj.orderIndex), usageKind: normalizeCheckUsageKind(extObj.usageKind),
      createdAt: readSafeInt(row.created_at), updatedAt: readSafeInt(row.updated_at),
    };
  });
  return { botId: cleanBotId, nodes: nodeRows.map(rowToThinkingNode), checks };
}

/** 若入参为字符串则裁剪返回，否则沿用默认值。 */
function optTrim(val: string | undefined, fallback: string): string {
  return typeof val === 'string' ? val.trim() : fallback;
}

/** 创建或更新单个思考图节点，支持标签、双向双链同步与 30 版演进副本记录。 */
export function upsertThinkingNode(bus: Bus, data: UpsertThinkingNodeInput): ThinkingNodeRecord {
  const cleanBotId = data.botId.trim();
  const cleanTitle = optTrim(data.title, '').slice(0, TITLE_MAX_CHARS);
  if (cleanBotId.length === 0) throw new Error('botId 不能为空');
  const nowMs = Date.now();
  let nodeId = optTrim(data.id, '');
  let existingRow: Record<string, unknown> | undefined;
  if (nodeId.length > 0) {
    existingRow = queryOne(bus, 'SELECT * FROM thinking_nodes WHERE id = ?', [nodeId], '更新前检查既有思考节点快照');
  } else {
    nodeId = `tg_${recordUtils.generateId20(new Date(nowMs))}`;
  }
  if (existingRow === undefined && cleanTitle.length === 0) throw new Error('新建思考节点时 title 不能为空');

  const existing = existingRow !== undefined ? rowToThinkingNode(existingRow) : undefined;
  const baseExt = existingRow !== undefined ? parseExtObject(existingRow.ext_json) : {};
  let parentId = optTrim(data.parentId, existing?.parentId ?? '');
  if (parentId === nodeId) parentId = '';
  let nodeType: ThinkingNodeType = existing?.nodeType ?? 'topic';
  if (data.nodeType !== undefined) nodeType = normalizeNodeType(data.nodeType);
  const category = resolveNodeCategory(nodeType, optTrim(data.category, existing?.category ?? ''));
  const title = cleanTitle || (existing?.title ?? '');
  const summary = optTrim(data.summary, existing?.summary ?? '');
  let mandatory = existing !== undefined ? existing.mandatory : nodeType === 'constraint';
  if (data.mandatory !== undefined) mandatory = data.mandatory === true;
  let sortOrder = existing?.sortOrder ?? 0;
  if (typeof data.sortOrder === 'number' && Number.isFinite(data.sortOrder)) sortOrder = Math.round(data.sortOrder);

  let sessionIds = [...(existing?.sessionIds ?? [])];
  if (data.sessionIds !== undefined) sessionIds = normalizeDistinctTextList(data.sessionIds);
  const linkSid = optTrim(data.linkSessionId, '');
  if (linkSid.length > 0 && !sessionIds.includes(linkSid)) sessionIds.push(linkSid);
  const unlinkSid = optTrim(data.unlinkSessionId, '');
  if (unlinkSid.length > 0) sessionIds = sessionIds.filter((sid) => sid !== unlinkSid);
  let tags = [...(existing?.tags ?? [])];
  if (data.tags !== undefined) tags = normalizeDistinctTextList(data.tags);
  const toolName = optTrim(data.toolName, existing?.toolName ?? '');
  const sourceUrl = optTrim(data.sourceUrl, existing?.sourceUrl ?? '');
  const createdAt = existing && existing.createdAt > 0 ? existing.createdAt : nowMs;
  const linkPlan = resolveNodeLinkChanges(
    bus, nodeId, existing?.links ?? [], data.links, data.linkNodeId, data.unlinkNodeId,
  );
  const actor = optTrim(data.actor, '') || DEFAULT_REVISION_ACTOR;
  const effectiveUpdatedAt = existing !== undefined ? Math.max(nowMs, existing.updatedAt + 1) : nowMs;
  const nextRevisions = computeNodeRevisions(
    existing, title, summary, tags, optTrim(data.sessionId, ''), actor, effectiveUpdatedAt,
  );
  const extJson = serializeNodeExt({
    baseExt, tags, links: linkPlan.nextLinks, toolName, category, sourceUrl, revisions: nextRevisions,
  });

  runTx(bus, () => {
    runSql(
      bus,
      'INSERT INTO thinking_nodes (id, bot_id, parent_id, node_type, title, summary, mandatory, sort_order, '
        + 'session_ids, ext_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, node_type = excluded.node_type, '
        + 'title = excluded.title, summary = excluded.summary, mandatory = excluded.mandatory, '
        + 'sort_order = excluded.sort_order, session_ids = excluded.session_ids, ext_json = excluded.ext_json, '
        + 'updated_at = excluded.updated_at',
      [
        nodeId, cleanBotId, parentId, nodeType, title, summary, mandatory ? 1 : 0,
        sortOrder, JSON.stringify(sessionIds), extJson, createdAt, effectiveUpdatedAt,
      ],
      '持久化保存思考图节点、扩展标签、双链与演进历史',
    );
    if (linkPlan.hasValidLinkTarget) syncPeerNodeLink(bus, linkPlan.linkTargetId, nodeId, 'link', nowMs);
    if (linkPlan.unlinkTargetId.length > 0) syncPeerNodeLink(bus, linkPlan.unlinkTargetId, nodeId, 'unlink', nowMs);
  }, '在事务内原子保存思考节点与双向双链');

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
  const targetRow = queryOne(bus, 'SELECT bot_id FROM thinking_nodes WHERE id = ?', [cleanId], '查找思考节点归属机器人');
  if (targetRow === undefined) return { deletedIds: [], botId: '' };

  const botId = str(targetRow, 'bot_id');
  const allRows = queryAll(bus, 'SELECT id, parent_id FROM thinking_nodes WHERE bot_id = ?', [botId], '收集节点父子关系');
  const childrenMap = new Map<string, string[]>();
  for (const row of allRows) {
    const id = str(row, 'id');
    const pid = str(row, 'parent_id');
    if (id.length === 0 || pid.length === 0) continue;
    const kids = childrenMap.get(pid) ?? [];
    kids.push(id);
    childrenMap.set(pid, kids);
  }
  const toDelete: string[] = [];
  const visited = new Set<string>([cleanId]);
  const queue: string[] = [cleanId];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    if (cur === undefined) continue;
    toDelete.push(cur);
    for (const kid of (childrenMap.get(cur) ?? []).filter((id) => !visited.has(id))) {
      visited.add(kid);
      queue.push(kid);
    }
  }
  const ph = toDelete.map(() => '?').join(', ');
  runTx(bus, () => {
    runSql(bus, `DELETE FROM thinking_checks WHERE node_id IN (${ph})`, toDelete, '级联清理思考节点约束检查记录');
    runSql(bus, `DELETE FROM thinking_nodes WHERE id IN (${ph})`, toDelete, '级联删除目标思考节点及全部子分支');
    pruneDeletedNodeLinks(bus, botId, toDelete, Date.now());
  }, '在事务内原子级联删除思考子树、检查记录与悬空双链');
  return { deletedIds: toDelete, botId };
}

/** 登记一次强制约束检查或知识/工具引用记录（强制填写依据或使用说明）。 */
export function registerThinkingCheck(bus: Bus, data: RegisterThinkingCheckInput): ThinkingCheckRecord {
  const cleanNodeId = data.nodeId.trim();
  const cleanNote = data.note.trim();
  if (cleanNodeId.length === 0) throw new Error('nodeId 不能为空');
  if (cleanNote.length === 0) throw new Error('必须说明已遵守依据、引用说明或未遵循原因（note 不能为空）');

  const nodeRow = queryOne(bus, 'SELECT bot_id FROM thinking_nodes WHERE id = ?', [cleanNodeId], '核验目标思考节点存在');
  if (nodeRow === undefined) throw new Error(`未找到思考节点：${cleanNodeId}`);
  const botId = optTrim(data.botId, '') || str(nodeRow, 'bot_id');
  const rawStatus = optTrim(data.status, '').toLowerCase();
  const status = ALLOWED_CHECK_STATUSES.has(rawStatus) ? rawStatus : 'followed';
  const actor = optTrim(data.actor, '') || 'ai/session';
  const sessionId = optTrim(data.sessionId, '');
  const orderIndex = readNonNegativeInt(data.orderIndex);
  const usageKind = normalizeCheckUsageKind(data.usageKind);
  const nowMs = Date.now();
  const checkId = `chk_${recordUtils.generateId20(new Date(nowMs))}`;
  const checkExt = JSON.stringify({ orderIndex, usageKind });
  runSql(
    bus,
    'INSERT INTO thinking_checks (id, bot_id, node_id, session_id, actor, status, note, ext_json, '
      + 'created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [checkId, botId, cleanNodeId, sessionId, actor, status, cleanNote, checkExt, nowMs, nowMs],
    '写入约束遵守、知识使用或工具引用登记台账',
  );
  return {
    id: checkId, botId, nodeId: cleanNodeId, sessionId, actor, status,
    note: cleanNote, orderIndex, usageKind, createdAt: nowMs, updatedAt: nowMs,
  };
}


// ======================================= 四、向 Tools 骨架批量注册 3 个思考图内置工具 =======================================

/** 从参数对象读取可选字符串数组字段。 */
function readOptStrArr(record: Record<string, unknown>, key: string): readonly string[] | undefined {
  const raw = record[key];
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : undefined;
}

/** 从参数对象读取可选有限数字字段。 */
function readOptNum(record: Record<string, unknown>, key: string): number | undefined {
  const raw = record[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** 登记思考图全部 3 个内置工具至 tools 骨架插件。 */
export function registerThinkingGraphTools(bus: Bus, onNodeSaved: (node: ThinkingNodeRecord) => void): void {
  const { objSchema, pStr, pNum, pBool, pArr } = recordUtils;
  const opt = (args: Record<string, unknown>, key: string): string | undefined => {
    return recordUtils.readOptionalText({ record: args, key, trim: true });
  };
  const regTool = (spec: Record<string, unknown>, reason: string): void => {
    bus.CallFn({ from: 'decision', plugin: 'tools', fn: 'register', args: [spec as never], reason });
  };

  type ToolCtx = {
    readonly args: Record<string, unknown>;                         /** 工具参数 */
    readonly session: { readonly row: { readonly id: string } };    /** 会话上下文 */
  };
  regTool({
    name: 'thinking_graph_get', owner: 'decision', sessionKinds: ['front', 'work'], requiredParams: ['botId'],
    description: '查询指定机器人的思考图（主题、约束、执行分支、知识卡片、工具节点、双链与演进历史）',
    parameters: objSchema({ botId: pStr('目标机器人唯一 ID（如 xiaohe）') }, ['botId']),
    run: (toolInput: ToolCtx) => JSON.stringify(getThinkingGraph(bus, str(toolInput.args, 'botId'))),
  }, '登记 thinking_graph_get 工具供内外 AI 读取中心主题与强行约束');

  regTool({
    name: 'thinking_graph_upsert_node', owner: 'decision',
    sessionKinds: ['front', 'work'], requiredParams: ['botId', 'title'],
    description: '创建或更新思考图节点（支持知识卡、工具节点、标签、双向双链与演进副本）',
    parameters: objSchema({
      id: pStr('可选既有节点 ID（传入即更新，缺省即新建）'), botId: pStr('目标机器人 ID'),
      parentId: pStr('可选父节点 ID（中心主题留空）'), nodeType: pStr('topic | constraint | execution | knowledge | tool'),
      category: pStr('可选自定义知识分类标签（缺省按 nodeType 自动映射）'), title: pStr('节点标题（落盘保留前 60 字符）'),
      summary: pStr('主题描述、强制规范正文、知识内容或执行汇总'), mandatory: pBool('是否为强行检查约束节点'),
      sortOrder: pNum('同级顺序号'), sessionIds: pArr('可选全量替换关联会话列表'),
      linkSessionId: pStr('可选追加关联的 20 位会话 ID'), unlinkSessionId: pStr('可选解除关联的 20 位会话 ID'),
      tags: pArr('可选知识标签列表（自动去空去重）'), links: pArr('可选全量替换双链节点 ID 列表'),
      linkNodeId: pStr('可选双向建链目标节点 ID（同步更新双方 links）'),
      unlinkNodeId: pStr('可选双向解链目标节点 ID（同步移除双方 links）'),
      toolName: pStr('可选关联工具名称（tool 类节点常用）'), sourceUrl: pStr('可选知识来源 URL 或引用链接'),
      actor: pStr('可选触发演进的操作方标识（缺省 system）'), sessionId: pStr('可选触发演进的 20 位会话 ID'),
    }, ['botId', 'title']),
    run: (toolInput: ToolCtx) => {
      const a = toolInput.args;
      const argSid = opt(a, 'sessionId');
      let nodeType: ThinkingNodeType | undefined;
      if (typeof a.nodeType === 'string') nodeType = NODE_TYPE_MAP.get(a.nodeType.trim().toLowerCase());
      let mandatoryVal: boolean | undefined;
      if (typeof a.mandatory === 'boolean') mandatoryVal = a.mandatory;
      const saved = upsertThinkingNode(bus, {
        id: opt(a, 'id'), botId: str(a, 'botId'), parentId: opt(a, 'parentId'), nodeType,
        category: opt(a, 'category'), title: str(a, 'title'), summary: opt(a, 'summary'),
        mandatory: mandatoryVal, sortOrder: readOptNum(a, 'sortOrder'),
        sessionIds: readOptStrArr(a, 'sessionIds'), linkSessionId: opt(a, 'linkSessionId'),
        unlinkSessionId: opt(a, 'unlinkSessionId'), tags: readOptStrArr(a, 'tags'), links: readOptStrArr(a, 'links'),
        linkNodeId: opt(a, 'linkNodeId'), unlinkNodeId: opt(a, 'unlinkNodeId'), toolName: opt(a, 'toolName'),
        sourceUrl: opt(a, 'sourceUrl'), actor: opt(a, 'actor'),
        sessionId: argSid && argSid.length > 0 ? argSid : toolInput.session.row.id,
      });
      onNodeSaved(saved);
      return JSON.stringify(saved);
    },
  }, '登记 thinking_graph_upsert_node 工具供内外 AI 维护主题与知识双链');

  regTool({
    name: 'thinking_graph_register_check', owner: 'decision',
    sessionKinds: ['front', 'work'], requiredParams: ['nodeId', 'note'],
    description: '对强行约束、知识卡片或工具节点登记执行检查与调用引用情况（防注意力稀释）',
    parameters: objSchema({
      botId: pStr('可选归属机器人 ID'), nodeId: pStr('目标约束或知识工具节点 ID'),
      sessionId: pStr('关联的 20 位会话编号'), actor: pStr('执行方标识（如 external/XiaoHe）'),
      status: pStr('used | traversed | followed | waived | pending'), note: pStr('必填：已遵守情况、引用说明或未遵循理由'),
      orderIndex: pNum('可选单次会话调用轨迹顺序号（非负整数，默认 0）'),
      usageKind: pStr('可选引用检查类别：knowledge | tool | constraint'),
    }, ['nodeId', 'note']),
    run: (toolInput: ToolCtx) => {
      const a = toolInput.args;
      const argSid = opt(a, 'sessionId');
      let usageKind: 'knowledge' | 'tool' | 'constraint' | undefined;
      if (typeof a.usageKind === 'string') usageKind = USAGE_KIND_MAP.get(a.usageKind.trim().toLowerCase());
      return JSON.stringify(registerThinkingCheck(bus, {
        botId: opt(a, 'botId'), nodeId: str(a, 'nodeId'),
        sessionId: argSid && argSid.length > 0 ? argSid : toolInput.session.row.id,
        actor: opt(a, 'actor'), status: opt(a, 'status'), note: str(a, 'note'),
        orderIndex: readOptNum(a, 'orderIndex'), usageKind,
      }));
    },
  }, '登记 thinking_graph_register_check 工具强制 AI 登记规范与知识引用情况');
}
