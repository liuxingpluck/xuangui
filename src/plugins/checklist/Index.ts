/**
 * 积木 AI 极简工作清单 / 工作台后端插件（Cordis Service: `checklist`，v0.8.106）：
 * 1. 核心职责：按 Drizzle 单源定义托管 `checklist_items` 与 `checklist_blocks` 表，维护单调递增修订号 `revision`，
 *    并向 `tools` 骨架登记 4 个工作清单极简 AI 工具（`checklist_list` / `create` / `update` / `add_block`）；
 * 2. 拥有数据表与常量：`checklistItemsTable`、`checklistBlocksTable`、`SQL_IN_BATCH_SIZE`；
 * 3. 核心导出：`checklistItemsTable`、`checklistBlocksTable`、`Checklist`（暴露 9 个核心 CRUD 与元数据方法）；
 * 4. 上下游协作：依赖 `store`（共享 Drizzle DB）与 `tools`，被 `ch_web_api` 工作台路由与前台/后台会话工具调用。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import type {
  ChecklistAddBlockInput, ChecklistBlock, ChecklistBlockResult, ChecklistCreateInput,
  ChecklistDeleteBlockInput, ChecklistDeleteBlockResult, ChecklistDeleteResult, ChecklistItem,
  ChecklistListQuery, ChecklistListResult, ChecklistMeta, ChecklistUpdateBlockInput,
  ChecklistUpdateInput, ModuleManifest, ToolSpec,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 一、模块常量与 Drizzle 双表 Schema 定义 =======================================

/** 工作清单 AI 工具允许调用的会话类型列表。 */
const CHECKLIST_TOOL_SESSION_KINDS = ['front', 'work'] as const;
/** 记录块允许的作者角色白名单。 */
const ALLOWED_AUTHOR_ROLES = new Set(['human', 'ai']);
/** SQLite `IN (...)` 批量拉取记录块时的单批 ID 数量上限（防超过绑定参数限制）。 */
const SQL_IN_BATCH_SIZE = 90;
/** 工作清单任务标题最大允许字形簇数量（严格 <= 20 字）。 */
const CHECKLIST_TITLE_MAX_GRAPHEMES = 20;
const CHECKLIST_GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const CHECKLIST_TRAILING_PUNCT_RE = /[\s,，.。;；:：、!！?？\-_|｜/\\(（[【]+$/u;

/** 工作清单主任务表 Drizzle Schema（主键为 20 位毫秒有序数字编号）。 */
export const checklistItemsTable = sqliteCore.sqliteTable('checklist_items', {
  id: sqliteCore.text('id').primaryKey(),
  parentId: sqliteCore.text('parent_id').notNull().default(''),
  title: sqliteCore.text('title').notNull(),
  content: sqliteCore.text('content').notNull().default(''),
  tagsJson: sqliteCore.text('tags_json').notNull().default('[]'),
  done: sqliteCore.integer('done').notNull().default(0),
  sortOrder: sqliteCore.integer('sort_order').notNull().default(0),
  createdAt: sqliteCore.integer('created_at').notNull(),
  updatedAt: sqliteCore.integer('updated_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
});

/** 工作清单任务记录块表 Drizzle Schema（主键为 blk_<10hex> 唯一编号）。 */
export const checklistBlocksTable = sqliteCore.sqliteTable('checklist_blocks', {
  id: sqliteCore.text('id').primaryKey(),
  itemId: sqliteCore.text('item_id').notNull(),
  type: sqliteCore.text('type').notNull().default('markdown'),
  title: sqliteCore.text('title').notNull().default(''),
  author: sqliteCore.text('author').notNull().default(''),
  authorRole: sqliteCore.text('author_role').notNull().default('human'),
  content: sqliteCore.text('content').notNull().default(''),
  createdAt: sqliteCore.integer('created_at').notNull(),
  updatedAt: sqliteCore.integer('updated_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
});

/** 工作清单主任务表与记录块表索引 DDL。 */
const ITEMS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_checklist_items_done_updated ON checklist_items (done, updated_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items (parent_id);',
] as const;
const BLOCKS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_checklist_blocks_item_created ON checklist_blocks (item_id, created_at ASC);',
] as const;


// ======================================= 二、标签归一化与表行映射辅助 =======================================

/** 按字形簇强制将清单标题钳位至严格 <= 20 字；超长时把原完整标题无损前置写入正文顶部。 */
function clampChecklistTitle(rawTitle: string, rawContent: string): {
  readonly title: string;      /** 显示标题 */
  readonly content: string;    /** 正文 */
} {
  const fullTitle = rawTitle.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  if (fullTitle.length === 0) return { title: '', content: rawContent };
  const graphemes = Array.from(CHECKLIST_GRAPHEME_SEGMENTER.segment(fullTitle), (s) => s.segment);
  if (graphemes.length <= CHECKLIST_TITLE_MAX_GRAPHEMES) return { title: fullTitle, content: rawContent };
  const rawClip = graphemes.slice(0, CHECKLIST_TITLE_MAX_GRAPHEMES).join('');
  const cleanClip = rawClip.replace(CHECKLIST_TRAILING_PUNCT_RE, '').trim();
  const title = cleanClip.length > 0 ? cleanClip : rawClip.trim();
  let content;
  if (rawContent.includes(fullTitle)) {
    content = rawContent;
  } else {
    content = `> 原完整标题：${fullTitle}\n\n${rawContent}`;
  }
  return { title, content };
}

/** 归一化单个标签字符串（去除首尾空白与全部前导 #）。 */
function normalizeSingleTag(rawTag: unknown): string {
  return typeof rawTag === 'string' ? rawTag.trim().replace(/^#+/u, '').trim() : '';
}

/** 归一化标签数组：去前导 #、去空并大小写不敏感去重保序。 */
function normalizeTags(rawTags: unknown): string[] {
  if (!Array.isArray(rawTags)) return [];
  const seenLower = new Set<string>();
  const out: string[] = [];
  for (const entry of rawTags) {
    const cleaned = normalizeSingleTag(entry);
    const lowerKey = cleaned.toLowerCase();
    if (cleaned.length === 0 || seenLower.has(lowerKey)) continue;
    seenLower.add(lowerKey);
    out.push(cleaned);
  }
  return out;
}

/** 安全反序列化 tags_json 列文本为标签数组。 */
function parseTagsJson(rawTagsJson: string): string[] {
  if (rawTagsJson.trim().length === 0) return [];
  try { return normalizeTags(JSON.parse(rawTagsJson)); } catch { return []; }
}

/** 将 checklist_blocks 表行转换为对外 ChecklistBlock 对象。 */
function rowToBlock(dbRow: typeof checklistBlocksTable.$inferSelect): ChecklistBlock {
  return {
    id: dbRow.id, type: dbRow.type, title: dbRow.title, author: dbRow.author,
    authorRole: dbRow.authorRole, content: dbRow.content, createdAt: dbRow.createdAt, updatedAt: dbRow.updatedAt,
  };
}

/** 将 checklist_items 表行与记录块数组组装为对外 ChecklistItem 对象。 */
function rowToItem(row: typeof checklistItemsTable.$inferSelect, blocks: readonly ChecklistBlock[]): ChecklistItem {
  return {
    id: row.id, parentId: row.parentId, title: row.title, content: row.content,
    tags: parseTagsJson(row.tagsJson), done: row.done === 1, sortOrder: row.sortOrder,
    blocks, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

/** 生成极简记录块唯一编号（blk_<10hex>）。 */
function generateBlockId(): string { return `blk_${crypto.randomBytes(5).toString('hex')}`; }

/** 规整记录块类型（空值回退 markdown）。 */
function resolveBlockType(rawType?: string): string { return rawType?.trim() || 'markdown'; }

/** 规整记录块作者角色（仅认 ai / human，其余回退 human）。 */
function resolveAuthorRole(rawRole?: string): string {
  const lower = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
  return ALLOWED_AUTHOR_ROLES.has(lower) ? lower : 'human';
}

/** 规整排序权重数值（非法或未传回退 0，有限数字取整）。 */
function resolveSortOrder(rawOrder?: number): number {
  return typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? Math.trunc(rawOrder) : 0;
}

/** 从工具入参读取可选有限数值排序权重。 */
function readOptionalNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** 构造待插入的 checklist_blocks 新行记录。 */
function buildBlockInsertRow(
  itemId: string,
  src: Pick<ChecklistAddBlockInput, 'type' | 'title' | 'author' | 'authorRole' | 'content'>,
  nowMs: number,
) {
  return {
    id: generateBlockId(), itemId, type: resolveBlockType(src.type),
    title: typeof src.title === 'string' ? src.title.trim() : '',
    author: typeof src.author === 'string' ? src.author.trim() : '',
    authorRole: resolveAuthorRole(src.authorRole),
    content: src.content, createdAt: nowMs, updatedAt: nowMs,
  };
}

/** 从工具入参读取可选标签数组（非数组抛错）。 */
function readOptionalTags(rawTags: unknown): readonly string[] | undefined {
  if (rawTags === undefined || rawTags === null) return undefined;
  if (!Array.isArray(rawTags)) throw new Error('参数 tags 必须为字符串数组');
  return recordUtils.readStringList(rawTags);
}


// ======================================= 三、工作清单服务类（Cordis Service: checklist） =======================================

/** Cordis 极简工作清单服务：统一管理工作清单任务、进展记录块、轻量变更修订号与 AI 清单工具。 */
export class Checklist extends cordis.Service {
  /** 声明前置依赖 `store` 与 `tools`。 */
  static inject = ['store', 'tools'];

  /** 插件自声明能力清单：暴露全部任务与记录块增删改查及轻量元数据查询方法白名单。 */
  static manifest: ModuleManifest = {
    name: 'checklist', serviceKey: 'checklist',
    summary: '提供极简工作清单任务、进展记录块持久化、单调递增修订号查询与 AI 清单工具',
    inject: ['store', 'tools'], emits: [], listens: [],
    exports: [
      { name: 'getMeta', kind: 'method', description: '查询轻量任务总数、单调递增修订号与最近更新时间' },
      { name: 'listSummaries', kind: 'method', description: '仅读取待办标题和标签供话题分类和查重' },
      { name: 'listItems', kind: 'method', description: '按状态、标签与关键词筛选并列出完整任务列表' },
      { name: 'getItem', kind: 'method', description: '按编号读取单条完整任务（含全部进展记录块）' },
      { name: 'createItem', kind: 'method', description: '新建工作清单任务（自动生成 20 位有序编号）' },
      { name: 'updateItem', kind: 'method', description: '局部更新任务标题、正文、标签、完成状态、父级或排序' },
      { name: 'deleteItem', kind: 'method', description: '同事务删除任务并将直接子任务升至被删项父级' },
      { name: 'addBlock', kind: 'method', description: '向指定任务追加署名进展或讨论记录块' },
      { name: 'updateBlock', kind: 'method', description: '局部编辑指定任务下的已有记录块' },
      { name: 'deleteBlock', kind: 'method', description: '删除指定任务下的单个记录块并刷新主任务时间' },
    ],
  };

  private readonly bus: busService.Bus;
  private readonly db: BunSQLiteDatabase;
  private revision: number;

  /** 构造工作清单服务：按 Drizzle 单源登记两张数据表、初始化修订号并注册 4 个 AI 工具。 */
  constructor(ctx: cordis.Context, config: { readonly bus: busService.Bus /** 总线实例 */ }) {
    super(ctx, 'checklist');
    this.bus = config.bus;
    this.revision = Date.now();
    this.bus.CallFn({
      from: 'checklist', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'checklist', table: checklistItemsTable, indexes: ITEMS_INDEXES }],
      reason: '初始化：按 Drizzle Schema 单源注册 checklist_items 任务表及其索引',
    });
    this.bus.CallFn({
      from: 'checklist', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'checklist', table: checklistBlocksTable, indexes: BLOCKS_INDEXES }],
      reason: '初始化：按 Drizzle Schema 单源注册 checklist_blocks 记录块表及其索引',
    });
    this.db = this.bus.ReadVal({
      from: 'checklist', plugin: 'store', key: 'db', reason: '初始化：获取共享 Drizzle ORM 实例操作工作清单数据表',
    });
    this.registerTools();
  }

  /** 按主键查询单条任务原始行。 */
  private findItemRow(id: string): typeof checklistItemsTable.$inferSelect | undefined {
    return this.db.select().from(checklistItemsTable).where(drizzle.eq(checklistItemsTable.id, id)).get();
  }

  /** 构造任务记录块主键与所属任务组合过滤条件。 */
  private blockWhere(itemId: string, blockId: string): drizzle.SQL | undefined {
    return drizzle.and(drizzle.eq(checklistBlocksTable.id, blockId), drizzle.eq(checklistBlocksTable.itemId, itemId));
  }

  /** 查询工作清单轻量元数据快照（任务总数、当前修订号与最近更新时间）。 */
  getMeta(): ChecklistMeta {
    const row = this.db.select({
      count: drizzle.sql`COUNT(*)`,
      maxUpdatedAt: drizzle.sql`COALESCE(MAX(${checklistItemsTable.updatedAt}), 0)`,
    }).from(checklistItemsTable).get();
    const rawCount = row !== undefined ? Number(row.count) : 0;
    const rawUpdated = row !== undefined ? Number(row.maxUpdatedAt) : 0;
    return {
      ok: true, count: Number.isFinite(rawCount) ? rawCount : 0,
      revision: this.revision, updatedAt: Number.isFinite(rawUpdated) ? rawUpdated : 0,
    };
  }

  /** 路由只读少量待办标题和标签，不加载正文和记录块。 */
  listSummaries(title?: string) {
    const t = checklistItemsTable;
    const exact = title ? drizzle.sql`lower(trim(${t.title})) = lower(${title})` : undefined;
    const rows = this.db.select({ id: t.id, title: t.title, tagsJson: t.tagsJson }).from(t)
      .where(drizzle.and(drizzle.eq(t.done, 0), exact))
      .orderBy(drizzle.desc(t.updatedAt), drizzle.desc(t.id)).limit(title ? 1 : 12).all();
    return rows.map((item) => ({ id: item.id, title: item.title, tags: parseTagsJson(item.tagsJson) }));
  }

  /** 按状态、标签与关键词筛选并列出全部匹配工作清单任务（含关联记录块）。 */
  listItems(query?: ChecklistListQuery): ChecklistListResult {
    const statusFilter = query?.status?.trim().toLowerCase() || 'all';
    const rawKeyword = query?.q?.trim().toLowerCase() ?? '';
    let requiredTags: string[] = [];
    if (typeof query?.tag === 'string' && query.tag.trim().length > 0) {
      requiredTags = [...new Set(query.tag.split(',').map((p) => normalizeSingleTag(p).toLowerCase()).filter(Boolean))];
    }

    const conditions: drizzle.SQL[] = [];
    const t = checklistItemsTable;
    if (statusFilter === 'todo') conditions.push(drizzle.eq(t.done, 0));
    if (statusFilter === 'done') conditions.push(drizzle.eq(t.done, 1));
    const itemRows = this.db.select().from(t).where(drizzle.and(...conditions)).orderBy(
      drizzle.asc(checklistItemsTable.done), drizzle.asc(checklistItemsTable.sortOrder),
      drizzle.desc(checklistItemsTable.updatedAt), drizzle.desc(checklistItemsTable.id),
    ).all();
    const candidateRows = itemRows.filter((row) => {
      if (requiredTags.length === 0) return true;
      const lowerSet = new Set(parseTagsJson(row.tagsJson).map((t) => t.toLowerCase()));
      return requiredTags.every((t) => lowerSet.has(t));
    });
    if (candidateRows.length === 0) return { ok: true, count: 0, items: [] };

    const blocksByItemId = new Map<string, ChecklistBlock[]>();
    const candidateIds = candidateRows.map((r) => r.id);
    for (let offset = 0; offset < candidateIds.length; offset += SQL_IN_BATCH_SIZE) {
      const batch = candidateIds.slice(offset, offset + SQL_IN_BATCH_SIZE);
      const blockRows = this.db.select().from(checklistBlocksTable)
        .where(drizzle.inArray(checklistBlocksTable.itemId, batch))
        .orderBy(drizzle.asc(checklistBlocksTable.createdAt), drizzle.asc(checklistBlocksTable.id)).all();
      for (const br of blockRows) {
        const bucket = blocksByItemId.get(br.itemId) ?? [];
        bucket.push(rowToBlock(br));
        blocksByItemId.set(br.itemId, bucket);
      }
    }

    const matched: ChecklistItem[] = [];
    for (const row of candidateRows) {
      const item = rowToItem(row, blocksByItemId.get(row.id) ?? []);
      if (rawKeyword.length === 0) { matched.push(item); continue; }
      const hitSelf = item.title.toLowerCase().includes(rawKeyword)
        || item.content.toLowerCase().includes(rawKeyword)
        || item.tags.some((t) => t.toLowerCase().includes(rawKeyword));
      const hitBlock = item.blocks.some(
        (b) => b.title.toLowerCase().includes(rawKeyword)
          || b.content.toLowerCase().includes(rawKeyword)
          || b.author.toLowerCase().includes(rawKeyword),
      );
      if (hitSelf || hitBlock) matched.push(item);
    }
    return { ok: true, count: matched.length, items: matched };
  }

  /** 按任务编号读取单条完整任务（含关联记录块，不存在返回 undefined）。 */
  getItem(id: string): ChecklistItem | undefined {
    const cleanId = id.trim();
    if (cleanId.length === 0) return undefined;
    const row = this.findItemRow(cleanId);
    if (row === undefined) return undefined;
    const blockRows = this.db.select().from(checklistBlocksTable)
      .where(drizzle.eq(checklistBlocksTable.itemId, row.id))
      .orderBy(drizzle.asc(checklistBlocksTable.createdAt), drizzle.asc(checklistBlocksTable.id)).all();
    return rowToItem(row, blockRows.map(rowToBlock));
  }

  /** 新建一条工作清单任务（支持附带初始记录块同事务落库，并递增修订号）。 */
  createItem(input: ChecklistCreateInput): ChecklistItem {
    const rawContent = typeof input.content === 'string' ? input.content : '';
    const clamped = clampChecklistTitle(input.title, rawContent);
    if (clamped.title.length === 0) throw new Error('任务标题不能为空');
    const cleanParentId = typeof input.parentId === 'string' ? input.parentId.trim() : '';
    if (cleanParentId.length > 0 && this.findItemRow(cleanParentId) === undefined) {
      throw new Error(`父任务不存在：${cleanParentId}`);
    }

    const nowMs = Date.now();
    const itemId = recordUtils.generateId20();
    this.db.transaction((tx) => {
      tx.insert(checklistItemsTable).values({
        id: itemId, parentId: cleanParentId, title: clamped.title,
        content: clamped.content,
        tagsJson: JSON.stringify(normalizeTags(input.tags)),
        done: input.done === true ? 1 : 0, sortOrder: resolveSortOrder(input.sortOrder),
        createdAt: nowMs, updatedAt: nowMs,
      }).run();
      for (const seed of input.blocks ?? []) {
        tx.insert(checklistBlocksTable).values(buildBlockInsertRow(itemId, seed, nowMs)).run();
      }
    });
    const created = this.getItem(itemId);
    if (created === undefined) throw new Error('新建任务落库后回读失败');
    this.bumpRevision();
    return created;
  }

  /** 局部更新指定工作清单任务字段并递增修订号。 */
  updateItem(input: ChecklistUpdateInput): ChecklistItem {
    const cleanId = input.id.trim();
    const existing = this.findItemRow(cleanId);
    if (existing === undefined) throw new Error(`任务不存在：${cleanId}`);

    let nextTitle = existing.title;
    let nextContent = input.content ?? existing.content;
    if (input.title !== undefined) {
      const clamped = clampChecklistTitle(input.title, nextContent);
      if (clamped.title.length === 0) throw new Error('任务标题不能为空');
      nextTitle = clamped.title;
      nextContent = clamped.content;
    }
    let nextParentId = existing.parentId;
    if (input.parentId !== undefined) {
      nextParentId = input.parentId.trim();
      if (nextParentId === existing.id) throw new Error('不能将任务设为自身的父任务');
      const visited = new Set([existing.id]);
      let cursor = nextParentId;
      while (cursor) {
        if (visited.has(cursor)) throw new Error('父任务链不能构成循环');
        visited.add(cursor);
        const parent = this.findItemRow(cursor);
        if (!parent) throw new Error(`父任务不存在：${cursor}`);
        cursor = parent.parentId;
      }
    }
    const nextDone = input.done !== undefined ? Number(Boolean(input.done)) : existing.done;
    let nextTags = existing.tagsJson;
    if (input.tags !== undefined) nextTags = JSON.stringify(normalizeTags(input.tags));
    let nextSort = existing.sortOrder;
    if (input.sortOrder !== undefined) nextSort = resolveSortOrder(input.sortOrder);

    this.db.update(checklistItemsTable).set({
      title: nextTitle, content: nextContent, tagsJson: nextTags,
      done: nextDone, parentId: nextParentId, sortOrder: nextSort, updatedAt: Date.now(),
    }).where(drizzle.eq(checklistItemsTable.id, existing.id)).run();
    const updated = this.getItem(existing.id);
    if (updated === undefined) throw new Error('更新任务后回读失败');
    this.bumpRevision();
    return updated;
  }

  /** 同事务删除指定任务（自动提升直接子任务父级并清理其全部记录块），随后递增修订号。 */
  deleteItem(id: string): ChecklistDeleteResult {
    const cleanId = id.trim();
    const nowMs = Date.now();
    this.db.transaction((tx) => {
      const target = tx.select().from(checklistItemsTable).where(drizzle.eq(checklistItemsTable.id, cleanId)).get();
      if (target === undefined) throw new Error(`任务不存在：${cleanId}`);
      tx.update(checklistItemsTable).set({ parentId: target.parentId, updatedAt: nowMs })
        .where(drizzle.eq(checklistItemsTable.parentId, target.id)).run();
      tx.delete(checklistBlocksTable).where(drizzle.eq(checklistBlocksTable.itemId, target.id)).run();
      tx.delete(checklistItemsTable).where(drizzle.eq(checklistItemsTable.id, target.id)).run();
    });
    this.bumpRevision();
    return { deleted: true, id: cleanId };
  }

  /** 向指定任务追加一条署名记录块、刷新主任务更新时间并递增修订号。 */
  addBlock(input: ChecklistAddBlockInput): ChecklistBlockResult {
    const cleanItemId = input.itemId.trim();
    const target = this.findItemRow(cleanItemId);
    if (target === undefined) throw new Error(`任务不存在：${cleanItemId}`);
    if (input.content.trim().length === 0) throw new Error('记录块内容不能为空');

    const nowMs = Date.now();
    const blockRec = buildBlockInsertRow(target.id, input, nowMs);
    this.db.transaction((tx) => {
      tx.insert(checklistBlocksTable).values(blockRec).run();
      tx.update(checklistItemsTable).set({ updatedAt: nowMs })
        .where(drizzle.eq(checklistItemsTable.id, target.id)).run();
    });
    const updatedItem = this.getItem(target.id);
    if (updatedItem === undefined) throw new Error('追加记录块后回读任务失败');
    this.bumpRevision();
    return { item: updatedItem, block: rowToBlock({ ...blockRec, extJson: '{}' }) };
  }

  /** 局部编辑指定任务下的已有记录块、刷新主任务更新时间并递增修订号。 */
  updateBlock(input: ChecklistUpdateBlockInput): ChecklistBlockResult {
    const cleanItemId = input.itemId.trim();
    const cleanBlockId = input.blockId.trim();
    const whereBlock = this.blockWhere(cleanItemId, cleanBlockId);
    const existing = this.db.select().from(checklistBlocksTable).where(whereBlock).get();
    if (existing === undefined) throw new Error(`记录块不存在：${cleanBlockId}`);

    let nextContent = existing.content;
    if (input.content !== undefined) {
      if (input.content.trim().length === 0) throw new Error('记录块内容不能为空');
      nextContent = input.content;
    }
    const nowMs = Date.now();
    this.db.transaction((tx) => {
      tx.update(checklistBlocksTable).set({
        type: input.type !== undefined ? resolveBlockType(input.type) : existing.type,
        title: input.title !== undefined ? input.title.trim() : existing.title,
        content: nextContent, updatedAt: nowMs,
      }).where(whereBlock).run();
      tx.update(checklistItemsTable).set({ updatedAt: nowMs })
        .where(drizzle.eq(checklistItemsTable.id, cleanItemId)).run();
    });
    const updatedItem = this.getItem(cleanItemId);
    const updatedBlock = this.db.select().from(checklistBlocksTable)
      .where(drizzle.eq(checklistBlocksTable.id, existing.id)).get();
    if (updatedItem === undefined || updatedBlock === undefined) throw new Error('编辑记录块后回读失败');
    this.bumpRevision();
    return { item: updatedItem, block: rowToBlock(updatedBlock) };
  }

  /** 删除指定任务下的单个记录块、刷新主任务更新时间并递增修订号。 */
  deleteBlock(input: ChecklistDeleteBlockInput): ChecklistDeleteBlockResult {
    const cleanItemId = input.itemId.trim();
    const cleanBlockId = input.blockId.trim();
    const whereBlock = this.blockWhere(cleanItemId, cleanBlockId);
    const nowMs = Date.now();
    this.db.transaction((tx) => {
      const existing = tx.select().from(checklistBlocksTable).where(whereBlock).get();
      if (existing === undefined) throw new Error(`记录块不存在：${cleanBlockId}`);
      tx.delete(checklistBlocksTable).where(whereBlock).run();
      tx.update(checklistItemsTable).set({ updatedAt: nowMs })
        .where(drizzle.eq(checklistItemsTable.id, cleanItemId)).run();
    });
    const updatedItem = this.getItem(cleanItemId);
    if (updatedItem === undefined) throw new Error('删除记录块后回读任务失败');
    this.bumpRevision();
    return { deleted: true, blockId: cleanBlockId, item: updatedItem };
  }

  /** 单调递增轻量修订号（同毫秒连续写操作保证严格递增）。 */
  private bumpRevision(): void { this.revision = Math.max(this.revision + 1, Date.now()); }

  /** 向 `tools` 骨架服务登记 4 个工作清单 AI 工具（list / create / update / add_block）。 */
  private registerTools(): void {
    const { objSchema, pStr, pBool, pArr, pNum, readOptionalText } = recordUtils;
    const pInt = (desc: string): Record<string, unknown> => pNum(desc, true);
    const optStr = (record: Record<string, unknown>, key: string, allowEmpty = false): string | undefined => (
      readOptionalText({ record, key, allowEmpty })
    );
    const addTool = (spec: Omit<ToolSpec, 'owner' | 'sessionKinds'>, reason: string): void => {
      this.bus.CallFn({
        from: 'checklist', plugin: 'tools', fn: 'register',
        args: [{ ...spec, owner: 'checklist', sessionKinds: [...CHECKLIST_TOOL_SESSION_KINDS] }], reason,
      });
    };

    addTool({
      name: 'checklist_list',
      description: '查询工作清单任务列表，支持按状态（all/todo/done）、标签（tag）与关键词（q）筛选。',
      parameters: objSchema({
        status: pStr('可选状态过滤：all / todo / done'),
        tag: pStr('可选标签过滤（支持 # 前缀与逗号分隔多标签）'),
        q: pStr('可选全文关键词检索（匹配标题、正文、标签与记录块）'),
      }),
      run: (toolInput) => JSON.stringify(this.listItems({
        status: optStr(toolInput.args, 'status'), tag: optStr(toolInput.args, 'tag'), q: optStr(toolInput.args, 'q'),
      })),
    }, '初始化：登记 checklist_list 工具供 AI 检索工作清单任务');

    addTool({
      name: 'checklist_create',
      description: '在工作清单中新建一条任务（支持设置标题、正文、标签数组、父任务 ID 与完成态）。',
      requiredParams: ['title'],
      parameters: objSchema({
        title: pStr('必填：任务标题（严格 <= 20 字，详细内容写进正文）'), content: pStr('可选：任务 Markdown 正文说明'),
        tags: pArr('可选：标签数组'), parentId: pStr('可选：父任务编号（省略为顶层任务）'),
        done: pBool('可选：初始完成状态（默认 false）'), sortOrder: pInt('可选：排序权重整数（默认 0）'),
      }, ['title']),
      run: (toolInput) => {
        const a = toolInput.args;
        const title = optStr(a, 'title', true);
        if (!title?.trim()) throw new Error('任务标题不能为空');
        let done: boolean | undefined;
        if (typeof a.done === 'boolean') done = a.done;
        const item = this.createItem({
          title, content: optStr(a, 'content', true), tags: readOptionalTags(a.tags),
          parentId: optStr(a, 'parentId', true), done, sortOrder: readOptionalNumber(a.sortOrder),
        });
        return JSON.stringify({ ok: true, item });
      },
    }, '初始化：登记 checklist_create 工具供 AI 新建工作清单任务');

    addTool({
      name: 'checklist_update',
      description: '按任务 ID 局部更新工作清单任务的标题、正文、标签、完成状态、父级或排序权重。',
      requiredParams: ['id'],
      parameters: objSchema({
        id: pStr('必填：目标任务 20 位编号'), title: pStr('可选：任务标题（严格 <= 20 字，详细内容写进正文）'),
        content: pStr('可选：新任务正文'), tags: pArr('可选：替换后的标签数组'),
        done: pBool('可选：是否已完成'),
        parentId: pStr('可选：新父任务编号（空串或 null 升为根任务）'),
        sortOrder: pInt('可选：新排序权重整数'),
      }, ['id']),
      run: (toolInput) => {
        const a = toolInput.args;
        const id = optStr(a, 'id', true);
        if (!id?.trim()) throw new Error('参数 id 必须为非空字符串');
        const parentId = a.parentId === null ? '' : optStr(a, 'parentId', true);
        let done: boolean | undefined;
        if (typeof a.done === 'boolean') done = a.done;
        const item = this.updateItem({
          id, title: optStr(a, 'title', true), content: optStr(a, 'content', true),
          tags: readOptionalTags(a.tags), done, parentId, sortOrder: readOptionalNumber(a.sortOrder),
        });
        return JSON.stringify({ ok: true, item });
      },
    }, '初始化：登记 checklist_update 工具供 AI 更新工作清单任务');

    addTool({
      name: 'checklist_add_block',
      description: '向指定工作清单任务追加一条署名进展或讨论记录块（自动署名当前机器人并默认 ai 角色）。',
      requiredParams: ['itemId', 'content'],
      parameters: objSchema({
        itemId: pStr('必填：所属目标任务 20 位编号'), content: pStr('必填：记录块 Markdown 正文内容'),
        title: pStr('可选：记录块小标题'), type: pStr('可选：记录块展示类型（默认 markdown）'),
        author: pStr('可选：记录块署名作者（缺省取当前机器人名称）'),
        authorRole: pStr('可选：作者角色（ai 或 human，默认 ai）'),
      }, ['itemId', 'content']),
      run: (toolInput) => {
        const a = toolInput.args;
        const [itemId, content] = [optStr(a, 'itemId', true), optStr(a, 'content', true)];
        if (!itemId?.trim() || !content?.trim()) throw new Error('参数 itemId 与 content 必须为非空字符串');
        const author = optStr(a, 'author')
          || recordUtils.readNonEmptyText({ value: toolInput.session.读取扩展数据('botName') })
          || recordUtils.readNonEmptyText({ value: toolInput.session.读取扩展数据('botId') })
          || toolInput.session.row.currentBotId.trim() || 'ai';
        const res = this.addBlock({
          itemId, content, title: optStr(a, 'title'), type: optStr(a, 'type'),
          author, authorRole: optStr(a, 'authorRole') ?? 'ai',
        });
        return JSON.stringify({ ok: true, item: res.item, block: res.block });
      },
    }, '初始化：登记 checklist_add_block 工具供 AI 追加工作清单任务记录块');
  }
}
