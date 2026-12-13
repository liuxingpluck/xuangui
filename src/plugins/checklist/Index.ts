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
  ChecklistAddBlockInput,
  ChecklistBlock,
  ChecklistBlockResult,
  ChecklistCreateInput,
  ChecklistDeleteBlockInput,
  ChecklistDeleteBlockResult,
  ChecklistDeleteResult,
  ChecklistItem,
  ChecklistListQuery,
  ChecklistListResult,
  ChecklistMeta,
  ChecklistUpdateBlockInput,
  ChecklistUpdateInput,
  ModuleManifest,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

//==========================================================
// 一、模块常量与 Drizzle 双表 Schema 定义
//==========================================================

/** 工作清单 AI 工具允许调用的会话类型列表。 */
const CHECKLIST_TOOL_SESSION_KINDS = ['front', 'work'] as const;
/** 记录块允许的作者角色白名单。 */
const ALLOWED_AUTHOR_ROLES = new Set(['human', 'ai']);
/** SQLite `IN (...)` 批量拉取记录块时的单批 ID 数量上限（防超过绑定参数限制）。 */
const SQL_IN_BATCH_SIZE = 90;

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

/** 工作清单主任务表查询索引 DDL。 */
const ITEMS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_checklist_items_done_updated ON checklist_items (done, updated_at DESC);',
  'CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items (parent_id);',
] as const;
/** 工作清单记录块按所属任务与创建时间升序检索索引 DDL。 */
const BLOCKS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_checklist_blocks_item_created ON checklist_blocks (item_id, created_at ASC);',
] as const;

//==========================================================
// 二、标签归一化与表行映射辅助
//==========================================================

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
  try {
    return normalizeTags(JSON.parse(rawTagsJson));
  } catch {
    return [];
  }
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
function generateBlockId(): string {
  return `blk_${crypto.randomBytes(5).toString('hex')}`;
}

/** 规整记录块类型、作者角色与整数排序权重。 */
function resolveBlockType(rawType?: string): string {
  return typeof rawType === 'string' && rawType.trim().length > 0 ? rawType.trim() : 'markdown';
}

/** 规整记录块作者角色（仅认 ai / human，其余回退 human）。 */
function resolveAuthorRole(rawRole?: string): string {
  const lower = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
  return ALLOWED_AUTHOR_ROLES.has(lower) ? lower : 'human';
}

/** 规整排序权重数值（非法或未传回退 0，有限数字取整）。 */
function resolveSortOrder(rawOrder?: number): number {
  return typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? Math.trunc(rawOrder) : 0;
}

/** 从工具入参读取可选标签数组（非数组抛错）。 */
function readOptionalTags(rawTags: unknown): readonly string[] | undefined {
  if (rawTags === undefined || rawTags === null) return undefined;
  if (!Array.isArray(rawTags)) throw new Error('参数 tags 必须为字符串数组');
  return recordUtils.readStringList(rawTags);
}

//==========================================================
// 三、工作清单服务类（Cordis Service: checklist）
//==========================================================

/** Cordis 极简工作清单服务：统一管理工作清单任务、进展记录块、轻量变更修订号与 AI 清单工具。 */
export class Checklist extends cordis.Service {
  /** 声明前置依赖 `store` 与 `tools`。 */
  static inject = ['store', 'tools'];

  /** 插件自声明能力清单：暴露全部任务与记录块增删改查及轻量元数据查询方法白名单。 */
  static manifest: ModuleManifest = {
    name: 'checklist',
    serviceKey: 'checklist',
    summary: '提供极简工作清单任务、进展记录块持久化、单调递增修订号查询与 AI 清单工具',
    inject: ['store', 'tools'],
    emits: [],
    listens: [],
    exports: [
      { name: 'getMeta', kind: 'method', description: '查询轻量任务总数、单调递增修订号与最近更新时间' },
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

  /** 强类型总线门面引用。 */
  private readonly bus: busService.Bus;
  /** 共享 Drizzle SQLite 数据库连接实例。 */
  private readonly db: BunSQLiteDatabase;
  /** 进程内单调递增的变更修订号（供前端轻量轮询判断是否需要全量刷新）。 */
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

  /** 查询工作清单轻量元数据快照（任务总数、当前修订号与最近更新时间）。 */
  getMeta(): ChecklistMeta {
    const row = this.db.select({
      count: drizzle.sql`COUNT(*)`,
      maxUpdatedAt: drizzle.sql`COALESCE(MAX(${checklistItemsTable.updatedAt}), 0)`,
    }).from(checklistItemsTable).get();
    const rawCount = row !== undefined ? Number(row.count) : 0;
    const rawUpdated = row !== undefined ? Number(row.maxUpdatedAt) : 0;
    return {
      ok: true,
      count: Number.isFinite(rawCount) ? rawCount : 0,
      revision: this.revision,
      updatedAt: Number.isFinite(rawUpdated) ? rawUpdated : 0,
    };
  }

  /** 按状态、标签与关键词筛选并列出全部匹配工作清单任务（含关联记录块）。 */
  listItems(query?: ChecklistListQuery): ChecklistListResult {
    // 1. 解析过滤条件，并从 checklist_items 拉取按完成态/排序/更新时间排列的候选行
    let statusFilter = 'all';
    if (typeof query?.status === 'string' && query.status.trim().length > 0) {
      statusFilter = query.status.trim().toLowerCase();
    }
    const rawKeyword = typeof query?.q === 'string' ? query.q.trim().toLowerCase() : '';
    let requiredTags: string[] = [];
    if (typeof query?.tag === 'string' && query.tag.trim().length > 0) {
      requiredTags = [...new Set(query.tag.split(',').map((p) => normalizeSingleTag(p).toLowerCase()).filter(Boolean))];
    }

    const itemRows = this.db.select().from(checklistItemsTable).orderBy(
      drizzle.asc(checklistItemsTable.done),
      drizzle.asc(checklistItemsTable.sortOrder),
      drizzle.desc(checklistItemsTable.updatedAt),
      drizzle.desc(checklistItemsTable.id),
    ).all();

    const candidateRows = itemRows.filter((row) => {
      const isDone = row.done === 1;
      if ((statusFilter === 'todo' && isDone) || (statusFilter === 'done' && !isDone)) return false;
      if (requiredTags.length > 0) {
        const lowerSet = new Set(parseTagsJson(row.tagsJson).map((t) => t.toLowerCase()));
        if (!requiredTags.every((t) => lowerSet.has(t))) return false;
      }
      return true;
    });
    if (candidateRows.length === 0) return { ok: true, count: 0, items: [] };


    // 2. 分批批量加载候选任务的全部进展记录块，避免 N+1 查询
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


    // 3. 拼装任务与记录块，并按可选关键词匹配标题、正文、标签或任意记录块
    const matched: ChecklistItem[] = [];
    for (const row of candidateRows) {
      const item = rowToItem(row, blocksByItemId.get(row.id) ?? []);
      if (rawKeyword.length === 0) {
        matched.push(item);
        continue;
      }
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
    const row = this.db.select().from(checklistItemsTable).where(drizzle.eq(checklistItemsTable.id, cleanId)).get();
    if (row === undefined) return undefined;
    const blockRows = this.db.select().from(checklistBlocksTable)
      .where(drizzle.eq(checklistBlocksTable.itemId, row.id))
      .orderBy(drizzle.asc(checklistBlocksTable.createdAt), drizzle.asc(checklistBlocksTable.id)).all();
    return rowToItem(row, blockRows.map(rowToBlock));
  }

  /** 新建一条工作清单任务（支持附带初始记录块同事务落库，并递增修订号）。 */
  createItem(input: ChecklistCreateInput): ChecklistItem {
    const cleanTitle = input.title.trim();
    if (cleanTitle.length === 0) throw new Error('任务标题不能为空');
    const cleanParentId = typeof input.parentId === 'string' ? input.parentId.trim() : '';
    if (cleanParentId.length > 0) {
      const parent = this.db.select().from(checklistItemsTable)
        .where(drizzle.eq(checklistItemsTable.id, cleanParentId)).get();
      if (parent === undefined) throw new Error(`父任务不存在：${cleanParentId}`);
    }

    const nowMs = Date.now();
    const itemId = recordUtils.generateId20();
    this.db.transaction((tx) => {
      tx.insert(checklistItemsTable).values({
        id: itemId, parentId: cleanParentId, title: cleanTitle,
        content: typeof input.content === 'string' ? input.content : '',
        tagsJson: JSON.stringify(normalizeTags(input.tags)),
        done: input.done === true ? 1 : 0, sortOrder: resolveSortOrder(input.sortOrder),
        createdAt: nowMs, updatedAt: nowMs,
      }).run();
      for (const seed of input.blocks ?? []) {
        tx.insert(checklistBlocksTable).values({
          id: generateBlockId(), itemId, type: resolveBlockType(seed.type),
          title: typeof seed.title === 'string' ? seed.title.trim() : '',
          author: typeof seed.author === 'string' ? seed.author.trim() : '',
          authorRole: resolveAuthorRole(seed.authorRole),
          content: seed.content, createdAt: nowMs, updatedAt: nowMs,
        }).run();
      }
    });

    const created = this.getItem(itemId);
    if (created === undefined) throw new Error('新建任务落库后回读失败');
    this.bumpRevision();
    return created;
  }

  /** 局部更新指定工作清单任务字段并递增修订号。 */
  updateItem(input: ChecklistUpdateInput): ChecklistItem {
    // 1. 读取既有任务并校验新标题与新父任务合法性
    const cleanId = input.id.trim();
    const existing = this.db.select().from(checklistItemsTable)
      .where(drizzle.eq(checklistItemsTable.id, cleanId)).get();
    if (existing === undefined) throw new Error(`任务不存在：${cleanId}`);

    let nextTitle = existing.title;
    if (input.title !== undefined) {
      nextTitle = input.title.trim();
      if (nextTitle.length === 0) throw new Error('任务标题不能为空');
    }
    let nextParentId = existing.parentId;
    if (input.parentId !== undefined) {
      nextParentId = input.parentId.trim();
      if (nextParentId === existing.id) throw new Error('不能将任务设为自身的父任务');
    }
    if (input.parentId !== undefined && nextParentId.length > 0) {
      const parent = this.db.select().from(checklistItemsTable)
        .where(drizzle.eq(checklistItemsTable.id, nextParentId)).get();
      if (parent === undefined) throw new Error(`父任务不存在：${nextParentId}`);
    }
    let nextDone = existing.done;
    if (input.done !== undefined) nextDone = input.done ? 1 : 0;


    // 2. 落库更新字段、回读完整任务并递增修订号
    this.db.update(checklistItemsTable).set({
      title: nextTitle,
      content: input.content ?? existing.content,
      tagsJson: input.tags !== undefined ? JSON.stringify(normalizeTags(input.tags)) : existing.tagsJson,
      done: nextDone,
      parentId: nextParentId,
      sortOrder: input.sortOrder !== undefined ? resolveSortOrder(input.sortOrder) : existing.sortOrder,
      updatedAt: Date.now(),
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
    const target = this.db.select().from(checklistItemsTable)
      .where(drizzle.eq(checklistItemsTable.id, cleanItemId)).get();
    if (target === undefined) throw new Error(`任务不存在：${cleanItemId}`);
    if (input.content.trim().length === 0) throw new Error('记录块内容不能为空');

    const nowMs = Date.now();
    const blockRec = {
      id: generateBlockId(), itemId: target.id, type: resolveBlockType(input.type),
      title: typeof input.title === 'string' ? input.title.trim() : '',
      author: typeof input.author === 'string' ? input.author.trim() : '',
      authorRole: resolveAuthorRole(input.authorRole),
      content: input.content, createdAt: nowMs, updatedAt: nowMs,
    };
    this.db.transaction((tx) => {
      tx.insert(checklistBlocksTable).values(blockRec).run();
      tx.update(checklistItemsTable).set({ updatedAt: nowMs })
        .where(drizzle.eq(checklistItemsTable.id, target.id)).run();
    });

    const updatedItem = this.getItem(target.id);
    if (updatedItem === undefined) throw new Error('追加记录块后回读任务失败');
    this.bumpRevision();
    return {
      item: updatedItem,
      block: {
        id: blockRec.id, type: blockRec.type, title: blockRec.title, author: blockRec.author,
        authorRole: blockRec.authorRole, content: blockRec.content,
        createdAt: blockRec.createdAt, updatedAt: blockRec.updatedAt,
      },
    };
  }

  /** 局部编辑指定任务下的已有记录块、刷新主任务更新时间并递增修订号。 */
  updateBlock(input: ChecklistUpdateBlockInput): ChecklistBlockResult {
    const cleanItemId = input.itemId.trim();
    const cleanBlockId = input.blockId.trim();
    const whereBlock = drizzle.and(
      drizzle.eq(checklistBlocksTable.id, cleanBlockId),
      drizzle.eq(checklistBlocksTable.itemId, cleanItemId),
    );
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
    const whereBlock = drizzle.and(
      drizzle.eq(checklistBlocksTable.id, cleanBlockId),
      drizzle.eq(checklistBlocksTable.itemId, cleanItemId),
    );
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
  private bumpRevision(): void {
    this.revision = Math.max(this.revision + 1, Date.now());
  }

  /** 向 `tools` 骨架服务登记 4 个工作清单 AI 工具（list / create / update / add_block）。 */
  private registerTools(): void {
    // 1. 登记工作清单查询与新建工具（checklist_list / checklist_create）
    this.bus.CallFn({
      from: 'checklist', plugin: 'tools', fn: 'register',
      args: [{
        name: 'checklist_list', owner: 'checklist',
        description: '查询工作清单任务列表，支持按状态（all/todo/done）、标签（tag）与关键词（q）筛选。',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', description: '可选状态过滤：all / todo / done' },
            tag: { type: 'string', description: '可选标签过滤（支持 # 前缀与逗号分隔多标签）' },
            q: { type: 'string', description: '可选全文关键词检索（匹配标题、正文、标签与记录块）' },
          },
          required: [],
        },
        sessionKinds: [...CHECKLIST_TOOL_SESSION_KINDS],
        run: (toolInput) => JSON.stringify(this.listItems({
          status: recordUtils.readOptionalText({ record: toolInput.args, key: 'status' }),
          tag: recordUtils.readOptionalText({ record: toolInput.args, key: 'tag' }),
          q: recordUtils.readOptionalText({ record: toolInput.args, key: 'q' }),
        })),
      }],
      reason: '初始化：登记 checklist_list 工具供 AI 检索工作清单任务',
    });

    this.bus.CallFn({
      from: 'checklist', plugin: 'tools', fn: 'register',
      args: [{
        name: 'checklist_create', owner: 'checklist',
        description: '在工作清单中新建一条任务（支持设置标题、正文、标签数组、父任务 ID 与完成态）。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '必填：任务标题' },
            content: { type: 'string', description: '可选：任务 Markdown 正文说明' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选：标签数组' },
            parentId: { type: 'string', description: '可选：父任务编号（省略为顶层任务）' },
            done: { type: 'boolean', description: '可选：初始完成状态（默认 false）' },
            sortOrder: { type: 'integer', description: '可选：排序权重整数（默认 0）' },
          },
          required: ['title'],
        },
        requiredParams: ['title'],
        sessionKinds: [...CHECKLIST_TOOL_SESSION_KINDS],
        run: (toolInput) => {
          const title = recordUtils.readOptionalText({ record: toolInput.args, key: 'title', allowEmpty: true });
          if (title === undefined || title.trim().length === 0) throw new Error('任务标题不能为空');
          let sortOrder: number | undefined;
          if (typeof toolInput.args.sortOrder === 'number' && Number.isFinite(toolInput.args.sortOrder)) {
            sortOrder = toolInput.args.sortOrder;
          }
          const item = this.createItem({
            title,
            content: recordUtils.readOptionalText({ record: toolInput.args, key: 'content', allowEmpty: true }),
            tags: readOptionalTags(toolInput.args.tags),
            parentId: recordUtils.readOptionalText({ record: toolInput.args, key: 'parentId', allowEmpty: true }),
            done: typeof toolInput.args.done === 'boolean' ? toolInput.args.done : undefined,
            sortOrder,
          });
          return JSON.stringify({ ok: true, item });
        },
      }],
      reason: '初始化：登记 checklist_create 工具供 AI 新建工作清单任务',
    });


    // 2. 登记工作清单任务更新与进展记录块追加工具（checklist_update / checklist_add_block）
    this.bus.CallFn({
      from: 'checklist', plugin: 'tools', fn: 'register',
      args: [{
        name: 'checklist_update', owner: 'checklist',
        description: '按任务 ID 局部更新工作清单任务的标题、正文、标签、完成状态、父级或排序权重。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '必填：目标任务 20 位编号' },
            title: { type: 'string', description: '可选：新任务标题' },
            content: { type: 'string', description: '可选：新任务正文' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选：替换后的标签数组' },
            done: { type: 'boolean', description: '可选：是否已完成' },
            parentId: { type: 'string', description: '可选：新父任务编号（空串或 null 升为根任务）' },
            sortOrder: { type: 'integer', description: '可选：新排序权重整数' },
          },
          required: ['id'],
        },
        requiredParams: ['id'],
        sessionKinds: [...CHECKLIST_TOOL_SESSION_KINDS],
        run: (toolInput) => {
          const id = recordUtils.readOptionalText({ record: toolInput.args, key: 'id', allowEmpty: true });
          if (id === undefined || id.trim().length === 0) throw new Error('参数 id 必须为非空字符串');
          let sortOrder: number | undefined;
          if (typeof toolInput.args.sortOrder === 'number' && Number.isFinite(toolInput.args.sortOrder)) {
            sortOrder = toolInput.args.sortOrder;
          }
          let parentId = recordUtils.readOptionalText({ record: toolInput.args, key: 'parentId', allowEmpty: true });
          if (toolInput.args.parentId === null) parentId = '';
          const item = this.updateItem({
            id,
            title: recordUtils.readOptionalText({ record: toolInput.args, key: 'title', allowEmpty: true }),
            content: recordUtils.readOptionalText({ record: toolInput.args, key: 'content', allowEmpty: true }),
            tags: readOptionalTags(toolInput.args.tags),
            done: typeof toolInput.args.done === 'boolean' ? toolInput.args.done : undefined,
            parentId, sortOrder,
          });
          return JSON.stringify({ ok: true, item });
        },
      }],
      reason: '初始化：登记 checklist_update 工具供 AI 更新工作清单任务',
    });

    this.bus.CallFn({
      from: 'checklist', plugin: 'tools', fn: 'register',
      args: [{
        name: 'checklist_add_block', owner: 'checklist',
        description: '向指定工作清单任务追加一条署名进展或讨论记录块（自动署名当前机器人并默认 ai 角色）。',
        parameters: {
          type: 'object',
          properties: {
            itemId: { type: 'string', description: '必填：所属目标任务 20 位编号' },
            content: { type: 'string', description: '必填：记录块 Markdown 正文内容' },
            title: { type: 'string', description: '可选：记录块小标题' },
            type: { type: 'string', description: '可选：记录块展示类型（默认 markdown）' },
            author: { type: 'string', description: '可选：记录块署名作者（缺省取当前机器人名称）' },
            authorRole: { type: 'string', description: '可选：作者角色（ai 或 human，默认 ai）' },
          },
          required: ['itemId', 'content'],
        },
        requiredParams: ['itemId', 'content'],
        sessionKinds: [...CHECKLIST_TOOL_SESSION_KINDS],
        run: (toolInput) => {
          const itemId = recordUtils.readOptionalText({ record: toolInput.args, key: 'itemId', allowEmpty: true });
          const content = recordUtils.readOptionalText({ record: toolInput.args, key: 'content', allowEmpty: true });
          const badId = itemId === undefined || itemId.trim().length === 0;
          const badContent = content === undefined || content.trim().length === 0;
          if (badId || badContent) throw new Error('参数 itemId 与 content 必须为非空字符串');
          const authorRole = recordUtils.readOptionalText({ record: toolInput.args, key: 'authorRole' }) ?? 'ai';
          let author = recordUtils.readOptionalText({ record: toolInput.args, key: 'author' });
          if (author === undefined) {
            const rawBotName = toolInput.session.读取扩展数据('botName');
            const rawBotId = toolInput.session.读取扩展数据('botId');
            if (typeof rawBotName === 'string' && rawBotName.trim().length > 0) author = rawBotName.trim();
            else if (typeof rawBotId === 'string' && rawBotId.trim().length > 0) author = rawBotId.trim();
            else author = toolInput.session.row.currentBotId.trim() || 'ai';
          }
          const result = this.addBlock({
            itemId, content,
            title: recordUtils.readOptionalText({ record: toolInput.args, key: 'title' }),
            type: recordUtils.readOptionalText({ record: toolInput.args, key: 'type' }),
            author, authorRole,
          });
          return JSON.stringify({ ok: true, item: result.item, block: result.block });
        },
      }],
      reason: '初始化：登记 checklist_add_block 工具供 AI 追加工作清单任务记录块',
    });
  }
}
