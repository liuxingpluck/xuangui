/**
 * 玄圭 AI 独立可插拔「模型树（Model Tree）」因果认知工作台后端插件（Cordis Service: `modelTree`，插件名 `model-tree`）：
 * 1. 零侵入隔离：独立 Drizzle 双表 `model_tree_nodes` 与 `model_tree_clips`，完全不修改现有知识库表与磁盘目录；
 * 2. 模型树核心语义：支持「树目录 -> 因果果子节点（果/+促进因/-阻碍因/公理/?缺口）」、证真状态、折叠态与中转台碎片提炼；
 * 3. 只读知识库桥接：提供 `importFromKnowledgeBase` 从现有知识库只读复制导入子树，方便在不影响原库前提下对比预览；
 * 4. AI 协同工具：向 `tools` 骨架登记 `model_tree_list`、`model_tree_upsert`、`model_tree_prune` 三个工具。
 * 上游调用方：`src/flow/A1_Main.ts`、`ch_web_api/ModelTreeRoutes.ts`；下游依赖：`store`、`tools`、`decision`。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import * as drizzle from 'drizzle-orm';
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { Bus } from '../../Bus.ts';
import type {
  ModelTreeAddClipInput, ModelTreeApi, ModelTreeCausalRole, ModelTreeDeleteResult, ModelTreeImportKbInput,
  ModelTreeMoveSubtreeInput, ModelTreeMoveSubtreeResult, ModelTreeNodeKind, ModelTreeNodeRecord,
  ModelTreePasteSubtreeInput, ModelTreePasteSubtreeResult, ModelTreePatchClipInput, ModelTreePromoteClipInput,
  ModelTreeSnapshotQuery, ModelTreeSnapshotResult, ModelTreeTransferClip, ModelTreeTruthState,
  ModelTreeUpsertInput, ModuleManifest, ToolSpec,
} from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 常量、白名单与模型树数据表 =======================================

/** 模型树 AI 工具允许调用的会话类型集合。 */
const MODEL_TREE_TOOL_SESSIONS = ['front', 'work'] as const;
/** 允许的因果角色白名单集合。 */
const ALLOWED_ROLES = new Set<ModelTreeCausalRole>(['root', 'cause_pos', 'cause_neg', 'axiom', 'gap']);
/** 允许的证真状态白名单集合。 */
const ALLOWED_TRUTH_STATES = new Set<ModelTreeTruthState>(['hypothesis', 'verified', 'axiom', 'refuted']);
/** 单次深拷贝粘贴允许的最大子树节点数安全上限。 */
const MAX_PASTE_SUBTREE_NODES = 200;

/** 模型树节点主表 Drizzle Schema。 */
export const modelTreeNodesTable = sqliteCore.sqliteTable('model_tree_nodes', {
  id: sqliteCore.text('id').primaryKey(),
  treeId: sqliteCore.text('tree_id').notNull().default(''),
  parentId: sqliteCore.text('parent_id').notNull().default(''),
  nodeKind: sqliteCore.text('node_kind').notNull().default('model'),
  title: sqliteCore.text('title').notNull(),
  causalRole: sqliteCore.text('causal_role').notNull().default('cause_pos'),
  truthState: sqliteCore.text('truth_state').notNull().default('hypothesis'),
  content: sqliteCore.text('content').notNull().default(''),
  collapsed: sqliteCore.integer('collapsed').notNull().default(0),
  sortOrder: sqliteCore.integer('sort_order').notNull().default(0),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
  createdAt: sqliteCore.integer('created_at').notNull(),
  updatedAt: sqliteCore.integer('updated_at').notNull(),
});

/** 模型树中转台碎片表 Drizzle Schema。 */
export const modelTreeClipsTable = sqliteCore.sqliteTable('model_tree_clips', {
  id: sqliteCore.text('id').primaryKey(),
  treeId: sqliteCore.text('tree_id').notNull().default(''),
  text: sqliteCore.text('text').notNull(),
  concept: sqliteCore.text('concept').notNull().default(''),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
  createdAt: sqliteCore.integer('created_at').notNull(),
});

/** 模型树查询索引 DDL。 */
const MODEL_TREE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_model_tree_nodes_tree ON model_tree_nodes (tree_id, parent_id, sort_order);',
  'CREATE INDEX IF NOT EXISTS idx_model_tree_clips_tree ON model_tree_clips (tree_id, created_at DESC);',
];

type NodeRow = typeof modelTreeNodesTable.$inferSelect;
type NodeInsert = typeof modelTreeNodesTable.$inferInsert;

/** 生成模型树节点或中转碎片唯一编号。 */
function nextModelTreeId(prefix: 'mt' | 'mc'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

/** 规整因果角色枚举（非法值回退默认值）。 */
function normalizeRole(raw: unknown, fallback: ModelTreeCausalRole): ModelTreeCausalRole {
  if (typeof raw === 'string' && ALLOWED_ROLES.has(raw as ModelTreeCausalRole)) return raw as ModelTreeCausalRole;
  return fallback;
}

/** 规整证真状态枚举（非法值回退默认值）。 */
function normalizeTruth(raw: unknown, fallback: ModelTreeTruthState): ModelTreeTruthState {
  if (typeof raw === 'string' && ALLOWED_TRUTH_STATES.has(raw as ModelTreeTruthState)) {
    return raw as ModelTreeTruthState;
  }
  return fallback;
}

/** 规整节点类别枚举。 */
function normalizeKind(raw: unknown, fallback: ModelTreeNodeKind): ModelTreeNodeKind {
  return raw === 'tree' || raw === 'model' ? raw : fallback;
}

/** 将 Drizzle 行记录转换为强类型模型树节点对象。 */
function toNodeRecord(row: NodeRow): ModelTreeNodeRecord {
  return {
    id: row.id, treeId: row.treeId, parentId: row.parentId,
    nodeKind: normalizeKind(row.nodeKind, 'model'), title: row.title,
    causalRole: normalizeRole(row.causalRole, 'cause_pos'),
    truthState: normalizeTruth(row.truthState, 'hypothesis'),
    content: row.content, collapsed: row.collapsed === 1,
    sortOrder: row.sortOrder, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

/** 中转碎片扩展元数据 JSON 结构。 */
interface ClipExtMeta {
  readonly source?: string;                        /** 来源标注 */
  readonly suggestedRole?: ModelTreeCausalRole;    /** 建议因果角色 */
  readonly status?: 'pending' | 'excluded';        /** 拼图状态 */
  readonly dedupeKey?: string;                     /** 幂等去重键 */
}

/** 安全解析中转碎片扩展 JSON，异常或非法枚举自动忽略。 */
function parseClipExt(rawExtJson: string): ClipExtMeta {
  if (typeof rawExtJson !== 'string' || rawExtJson.trim().length === 0) return {};
  try {
    const obj = recordUtils.toPlainObject(JSON.parse(rawExtJson));
    let source: string | undefined;
    if (typeof obj.source === 'string' && obj.source.trim().length > 0) source = obj.source.trim();
    const rawRole = typeof obj.suggestedRole === 'string' ? obj.suggestedRole.trim() : '';
    let suggestedRole: ModelTreeCausalRole | undefined;
    if (ALLOWED_ROLES.has(rawRole as ModelTreeCausalRole)) suggestedRole = rawRole as ModelTreeCausalRole;
    let status: 'pending' | 'excluded' | undefined;
    if (obj.status === 'pending' || obj.status === 'excluded') status = obj.status;
    let dedupeKey: string | undefined;
    if (typeof obj.dedupeKey === 'string' && obj.dedupeKey.trim().length > 0) dedupeKey = obj.dedupeKey.trim();
    return {
      ...(source !== undefined ? { source } : {}),
      ...(suggestedRole !== undefined ? { suggestedRole } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(dedupeKey !== undefined ? { dedupeKey } : {}),
    };
  } catch {
    return {};
  }
}

/** 序列化中转碎片扩展元数据为 JSON 字符串。 */
function serializeClipExt(meta: ClipExtMeta): string {
  return JSON.stringify({
    ...(meta.source !== undefined && meta.source.length > 0 ? { source: meta.source } : {}),
    ...(meta.suggestedRole !== undefined ? { suggestedRole: meta.suggestedRole } : {}),
    ...(meta.status !== undefined ? { status: meta.status } : {}),
    ...(meta.dedupeKey !== undefined && meta.dedupeKey.length > 0 ? { dedupeKey: meta.dedupeKey } : {}),
  });
}

/** 将 Drizzle 中转行记录转换为强类型碎片对象。 */
function toClipRecord(row: typeof modelTreeClipsTable.$inferSelect): ModelTreeTransferClip {
  const ext = parseClipExt(row.extJson);
  return {
    id: row.id, treeId: row.treeId, text: row.text, concept: row.concept,
    ...(ext.source !== undefined ? { source: ext.source } : {}),
    ...(ext.suggestedRole !== undefined ? { suggestedRole: ext.suggestedRole } : {}),
    ...(ext.status !== undefined ? { status: ext.status } : {}),
    ...(ext.dedupeKey !== undefined ? { dedupeKey: ext.dedupeKey } : {}),
    createdAt: row.createdAt,
  };
}

/** 内存深拷贝快照子树节点结构（粘贴落库前先完整定格，彻底杜绝自粘贴死循环）。 */
interface ClonedSubtreeNode {
  readonly title: string;                             /** 显示标题 */
  readonly causalRole: ModelTreeCausalRole;           /** 因果角色 */
  readonly truthState: ModelTreeTruthState;           /** 真实性状态 */
  readonly content: string;                           /** 正文 */
  readonly collapsed: boolean;                        /** 是否折叠 */
  readonly children: readonly ClonedSubtreeNode[];    /** 子节点 */
}

/** 拓扑展平后的待插入克隆节点项。 */
interface FlatCloneEntry {
  readonly id: string;                 /** 记录编号 */
  readonly parentId: string;           /** 父节点编号 */
  readonly sortOrder: number;          /** 同级排序 */
  readonly node: ClonedSubtreeNode;    /** 当前节点 */
}

/** 自底向上沿 parentId 链路判断 candidateId 是否为 ancestorId 本身或其子孙（带防环访问集）。 */
function isDescendantOrSelf(allRows: readonly NodeRow[], ancestorId: string, candidateId: string): boolean {
  if (ancestorId.length === 0 || candidateId.length === 0) return false;
  if (ancestorId === candidateId) return true;
  const byId = new Map(allRows.map((r) => [r.id, r]));
  const visited = new Set<string>();
  let cur = candidateId;
  while (cur.length > 0 && !visited.has(cur)) {
    if (cur === ancestorId) return true;
    visited.add(cur);
    const row = byId.get(cur);
    cur = row?.parentId ?? '';
  }
  return false;
}

/** 收集指定节点下的全部子孙节点 ID（不含自身，带防环访问集）。 */
function collectDescendantIds(allRows: readonly NodeRow[], rootId: string): string[] {
  const childrenMap = new Map<string, string[]>();
  for (const row of allRows) {
    if (row.parentId.length === 0) continue;
    const list = childrenMap.get(row.parentId) ?? [];
    list.push(row.id);
    childrenMap.set(row.parentId, list);
  }
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const descendants: string[] = [];
  for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
    for (const childId of childrenMap.get(cur) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      descendants.push(childId);
      queue.push(childId);
    }
  }
  return descendants;
}

/** 从数据库行快照指定源节点的完整子树（插入前内存定格，强制 <= 200 节点上限）。 */
function snapshotSubtreeFromRows(allRows: readonly NodeRow[], rootRow: NodeRow): ClonedSubtreeNode {
  const childrenByParent = new Map<string, NodeRow[]>();
  for (const row of allRows) {
    if (row.parentId.length === 0) continue;
    const list = childrenByParent.get(row.parentId) ?? [];
    list.push(row);
    childrenByParent.set(row.parentId, list);
  }
  const visited = new Set<string>();
  let count = 0;
  const build = (row: NodeRow): ClonedSubtreeNode => {
    count += 1;
    if (count > MAX_PASTE_SUBTREE_NODES) {
      throw new Error(`单次粘贴子树节点数超过上限（最多 ${String(MAX_PASTE_SUBTREE_NODES)} 个）`);
    }
    visited.add(row.id);
    const childRows = (childrenByParent.get(row.id) ?? []).filter((c) => !visited.has(c.id));
    return {
      title: row.title,
      causalRole: normalizeRole(row.causalRole, 'cause_pos'),
      truthState: normalizeTruth(row.truthState, 'hypothesis'),
      content: row.content,
      collapsed: row.collapsed === 1,
      children: childRows.map(build),
    };
  };
  return build(rootRow);
}

/** 从外部序列化子树载荷构造并校验内存深拷贝快照（强制 <= 200 节点上限）。 */
function snapshotSubtreeFromPayload(raw: unknown): ClonedSubtreeNode {
  let count = 0;
  const build = (item: unknown): ClonedSubtreeNode => {
    if (!recordUtils.isPlainObject(item)) throw new Error('粘贴子树载荷节点必须为对象');
    count += 1;
    if (count > MAX_PASTE_SUBTREE_NODES) {
      throw new Error(`单次粘贴子树节点数超过上限（最多 ${String(MAX_PASTE_SUBTREE_NODES)} 个）`);
    }
    const rawTitle = typeof item.title === 'string' ? item.title : '';
    const rawContent = typeof item.content === 'string' ? item.content : '';
    const norm = normalizeModelTreeTitle(rawTitle, rawContent);
    if (norm.title.length === 0) throw new Error('粘贴子树节点标题不能为空');
    const rawChildren = Array.isArray(item.children) ? item.children : [];
    return {
      title: norm.title,
      causalRole: normalizeRole(item.causalRole, 'cause_pos'),
      truthState: normalizeTruth(item.truthState, 'hypothesis'),
      content: norm.content,
      collapsed: item.collapsed === true,
      children: rawChildren.map(build),
    };
  };
  return build(raw);
}

/** 按拓扑前序为内存子树快照分配全新 `mt_` 节点 ID 并展平为待插入序列。 */
function flattenClonedSubtree(
  root: ClonedSubtreeNode, targetParentId: string, rootSortOrder: number,
): { readonly rootNewId: string; readonly entries: readonly FlatCloneEntry[] } {
  const entries: FlatCloneEntry[] = [];
  const walk = (node: ClonedSubtreeNode, parentId: string, sortOrder: number): string => {
    const newId = nextModelTreeId('mt');
    entries.push({ id: newId, parentId, sortOrder, node });
    node.children.forEach((child, idx) => { walk(child, newId, idx); });
    return newId;
  };
  const rootNewId = walk(root, targetParentId, rootSortOrder);
  return { rootNewId, entries };
}

/** 计算合法钳位后的同级插入位置（省略则追加到末尾）。 */
function clampTargetIndex(targetIndex: number | undefined, length: number): number {
  if (typeof targetIndex !== 'number' || !Number.isFinite(targetIndex)) return length;
  return Math.max(0, Math.min(length, Math.trunc(targetIndex)));
}


// ======================================= 首次建库时预置示例树 =======================================

/** 按画布/模型树 <= 8 核心字规则规整节点标题（超长时把原完整标题保留进正文顶部，避免丢信息）。 */
function normalizeModelTreeTitle(rawTitle: string, rawContent: string): {
  readonly title: string;      /** 显示标题 */
  readonly content: string;    /** 正文 */
} {
  const trimmed = rawTitle.trim().slice(0, 80);
  if (trimmed.length === 0) return { title: '', content: rawContent };
  const shortened = boardUtils.shortenFocusTitle(trimmed);
  const title = shortened.shortTitle || trimmed.slice(0, 8);
  let content = rawContent;
  if (shortened.overflowed && !content.includes(trimmed)) {
    content = content.trim().length > 0 ? `${trimmed}\n\n${content}` : trimmed;
  }
  return { title, content };
}

/** 构造预置节点插入行，消除重复默认字段。 */
function makeSeedNode(
  id: string, treeId: string, parentId: string, title: string,
  causalRole: ModelTreeCausalRole, truthState: ModelTreeTruthState,
  sortOrder: number, ts: number, content: string, nodeKind: ModelTreeNodeKind = 'model',
): NodeInsert {
  return {
    id, treeId, parentId, nodeKind, title, causalRole, truthState, content,
    collapsed: 0, sortOrder, extJson: '{}', createdAt: ts, updatedAt: ts,
  };
}

/** 首次启动空表时写入 2 棵示例模型树与 2 条中转台碎片，便于立即上手体验。 */
function seedInitialTreesIfEmpty(db: BunSQLiteDatabase): void {
  if (db.select({ id: modelTreeNodesTable.id }).from(modelTreeNodesTable).limit(1).all().length > 0) return;
  const now = Date.now();
  const [t1, rDeal, nVal, nTrust, t2, rXgai] = [
    'mt_seed_tree_deal', 'mt_seed_deal_root', 'mt_seed_deal_value',
    'mt_seed_deal_trust', 'mt_seed_tree_xgai', 'mt_seed_xgai_root',
  ];
  type SeedTuple = readonly [
    string, string, string, string, ModelTreeCausalRole, ModelTreeTruthState,
    number, number, string, ModelTreeNodeKind?,
  ];
  const defs: readonly SeedTuple[] = [
    [t1, '', '', '模型树训练·成交', 'root', 'verified', 0, 0,
      '从「成交」结果出发，沿因果链向右追问促进因、阻碍因与起点公理。选中画布节点按 Tab 生长子因、Enter 补同级因。', 'tree'],
    [rDeal, t1, t1, '成交', 'root', 'verified', 0, 1,
      '## 核心因果公式\n\n`成交 = 交换欲（价值） × 信任感 − 决策摩擦`\n\n'
      + '- **目标定性**：稳定可复现的客户付费转化\n- **最近因**：先凑齐「感知价值 > 价格」与「四维信任证明」，再切断决策摩擦'],
    [nVal, t1, rDeal, '价值', 'cause_pos', 'verified', 0, 2,
      '## 因果推导\n客户不是为功能买单，而是为**净价值增量（结果改善 − 付出成本）**买单。\n\n'
      + '### 存量案例台账\n- `[1 | 痛点具象化 | 模型树原则营 | 实测证真 | 抽象大词无法激发交换欲，必须落到真实卡点]`'],
    ['mt_seed_deal_val_pain', t1, nVal, '真实卡点匹配', 'cause_pos', 'verified', 0, 3,
      '直击目标人群当下最痛、且愿意立刻花钱解决的高频卡点，不做自嗨式功能堆砌。'],
    ['mt_seed_deal_val_axiom', t1, nVal, '趋利避害公理', 'axiom', 'axiom', 1, 4,
      '跨行业、跨周期不变的起点公理：人类一切交换决策底层均服从趋利避害与确定性偏好。'],
    [nTrust, t1, rDeal, '信任', 'cause_pos', 'verified', 1, 5,
      '## 新品牌信任铁律\n新品牌绝不可学大 V 极简简介，必须凑齐**四维证明**：真实作品、过程数据、客户见证、权威背书。'],
    ['mt_seed_deal_trust_proof', t1, nTrust, '四维权威案例', 'cause_pos', 'verified', 0, 6,
      '用可验证的交付截图、实测数据与对比前后变化，替代空洞承诺。'],
    ['mt_seed_deal_friction', t1, rDeal, '决策摩擦顾虑', 'cause_neg', 'hypothesis', 2, 7,
      '## 阻碍因切断（苦集灭道）\n- 试用门槛高 → 提供零门槛可预览版本\n- 交付不确定 → 明确验收标准与可回退保障'],
    ['mt_seed_deal_gap', t1, rDeal, '首单破冰钩子', 'gap', 'hypothesis', 3, 8,
      '拼图缺口 `?`：待结合最新爆款文案拆解与实盘 A/B 测试补齐高转化低门槛首单形态。'],
    [t2, '', '', '玄圭模型树总纲', 'root', 'verified', 1, 10,
      '将第一性原理（一思维 + 真思维）与人机双向协同进化融入玄圭 AI 工作台的核心认知树。', 'tree'],
    [rXgai, t2, t2, '认知资产复利', 'root', 'verified', 0, 11,
      '让知识越学越薄、越收敛：原始文章留在资料库/中转台，提炼后的因果模型沉淀到模型树并供人机共用。'],
    ['mt_seed_xgai_c1', t2, rXgai, '一思维+真思维', 'axiom', 'axiom', 0, 12,
      '一思维求根（追问最近因与起点公理），真思维求真（拒绝公鸡打鸣式伪规律，用实践证真/证伪）。'],
    ['mt_seed_xgai_c2', t2, rXgai, '存量沉淀合并', 'cause_pos', 'verified', 1, 13,
      '新文章先入中转台，只抽取真实因果补丁合并到既有节点，避免重复建篇导致知识库膨胀。'],
  ];
  for (const [id, tid, pid, title, role, truth, ord, dt, content, kind] of defs) {
    const row = makeSeedNode(id, tid, pid, title, role, truth, ord, now + dt, content, kind);
    db.insert(modelTreeNodesTable).values(row).run();
  }
  const seedClips: Array<typeof modelTreeClipsTable.$inferInsert> = [
    {
      id: 'mc_seed_1', treeId: t1, concept: '社会认同', extJson: '{}', createdAt: now + 20,
      text: '客户在信息不对称时，会用「别人已经验证过的结果」替代自己重新试错的成本。',
    },
    {
      id: 'mc_seed_2', treeId: t1, concept: '公鸡打鸣误区', extJson: '{}', createdAt: now + 21,
      text: '相关性不等于因果：复盘爆款时不能把伴生表象当成决定性原因，必须做控制变量归因。',
    },
  ];
  for (const clip of seedClips) db.insert(modelTreeClipsTable).values(clip).run();
}


// ======================================= 模型树插件与工具注册 =======================================

/** 独立可插拔「模型树」因果认知插件服务。 */
export class ModelTree extends cordis.Service implements ModelTreeApi {
  /** 依赖存储、工具与决策（只读知识库导入）服务。 */
  static inject = ['resources', 'store', 'tools', 'decision'];

  /** 插件自声明能力清单。 */
  static manifest: ModuleManifest = {
    name: 'model-tree', serviceKey: 'modelTree',
    summary: '独立可插拔模型树因果思维画布、中转台提炼与 AI 协同修剪插件',
    inject: ['resources', 'store', 'tools', 'decision'], emits: [], listens: [],
    exports: [
      { name: 'getSnapshot', kind: 'method', description: '获取模型树目录、模型节点、中转碎片与认知统计' },
      { name: 'upsertNode', kind: 'method', description: '新建或更新模型树或因果节点' },
      { name: 'deleteNode', kind: 'method', description: '级联删除模型节点或整棵树' },
      { name: 'moveSubtree', kind: 'method', description: '防环移动模型节点子树（支持同级重排与跨树迁移）' },
      { name: 'pasteSubtree', kind: 'method', description: '原子深拷贝或剪切粘贴模型树子树' },
      { name: 'addClip', kind: 'method', description: '向中转台记录经典句子或碎片概念' },
      { name: 'patchClip', kind: 'method', description: '修订中转台碎片内容、来源、建议角色或标记排除伪因' },
      { name: 'deleteClip', kind: 'method', description: '删除中转台单条碎片' },
      { name: 'promoteClipToNode', kind: 'method', description: '将中转台碎片一键提炼为指定父节点下的模型子因' },
      { name: 'importFromKnowledgeBase', kind: 'method', description: '只读从现有知识库复制导入生成模型树预览' },
    ],
  };

  private readonly bus: Bus;
  private readonly db: BunSQLiteDatabase;

  /** 构造模型树独立插件：注册 Drizzle 表、预置示例树并登记 3 个 AI 工具。 */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus }) {
    super(ctx, 'modelTree');
    this.bus = config.bus;
    this.bus.CallFn({
      from: 'model-tree', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'model-tree', table: modelTreeNodesTable, indexes: MODEL_TREE_INDEXES.slice(0, 1) }],
      reason: '初始化：按 Drizzle 单源注册独立 model_tree_nodes 表',
    });
    this.bus.CallFn({
      from: 'model-tree', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'model-tree', table: modelTreeClipsTable, indexes: MODEL_TREE_INDEXES.slice(1) }],
      reason: '初始化：按 Drizzle 单源注册独立 model_tree_clips 中转台表',
    });
    try {
      this.bus.CallFn({
        from: 'model-tree', plugin: 'store', fn: 'runSql',
        args: [{ sql: "ALTER TABLE model_tree_clips ADD COLUMN ext_json TEXT NOT NULL DEFAULT '{}'" }],
        reason: '幂等补齐已有旧库 model_tree_clips.ext_json 扩展列',
      });
    } catch { /* 新建表或扩展列已存在时忽略异常 */ }
    this.db = this.bus.ReadVal({
      from: 'model-tree', plugin: 'store', key: 'db', reason: '获取共享 Drizzle ORM 句柄以操作模型树数据表',
    });
    seedInitialTreesIfEmpty(this.db);
    this.registerTools();
  }

  /** 按 ID 查询单个模型树节点行。 */
  private findNode(id: string): NodeRow | undefined {
    return this.db.select().from(modelTreeNodesTable).where(drizzle.eq(modelTreeNodesTable.id, id)).get();
  }

  /** 统计已有顶层树数量。 */
  private countTrees(): number {
    return this.db.select({ id: modelTreeNodesTable.id }).from(modelTreeNodesTable)
      .where(drizzle.eq(modelTreeNodesTable.nodeKind, 'tree')).all().length;
  }

  /** 处理 model_tree_upsert 的中转拼图扩展模式（clip / promote_clip / exclude_clip）。 */
  private runUpsertClipMode(mode: string, args: Record<string, unknown>): string {
    const title = recordUtils.readStringField({ record: args, keys: ['title'] });
    const clipId = recordUtils.readStringField({ record: args, keys: ['clipId', 'clip_id', 'id'] });
    if (mode === 'exclude_clip') {
      const clip = this.patchClip({ id: clipId, status: 'excluded' });
      return JSON.stringify({ ok: true, mode, clip });
    }
    const rawRole = recordUtils.readStringField({ record: args, keys: ['causalRole', 'causal_role'] });
    let causalRole: ModelTreeCausalRole | undefined;
    if (ALLOWED_ROLES.has(rawRole as ModelTreeCausalRole)) causalRole = rawRole as ModelTreeCausalRole;
    if (mode === 'promote_clip') {
      const parentId = recordUtils.readStringField({
        record: args, keys: ['parentId', 'parent_id', 'treeId', 'tree_id'],
      });
      const node = this.promoteClipToNode({
        clipId, parentId, ...(title ? { title } : {}), ...(causalRole ? { causalRole } : {}),
      });
      return JSON.stringify({ ok: true, mode, node });
    }
    const explicitTreeId = recordUtils.readStringField({ record: args, keys: ['treeId', 'tree_id'] });
    const treeId = explicitTreeId || this.getSnapshot().trees[0]?.id || '';
    let content = '';
    if (typeof args.content === 'string' && args.content.trim().length > 0) content = args.content;
    const text = content || recordUtils.readStringField({ record: args, keys: ['text', 'title'] }) || title;
    const concept = recordUtils.readStringField({ record: args, keys: ['concept', 'title'] });
    const source = recordUtils.readStringField({ record: args, keys: ['source'] });
    const dedupeKey = recordUtils.readStringField({ record: args, keys: ['dedupeKey', 'dedupe_key'] });
    const clip = this.addClip({
      treeId, text, concept,
      ...(source.length > 0 ? { source } : {}),
      ...(causalRole !== undefined ? { suggestedRole: causalRole } : {}),
      ...(dedupeKey.length > 0 ? { dedupeKey } : {}),
    });
    return JSON.stringify({ ok: true, mode: 'clip', clip });
  }

  /** 向 `tools` 骨架登记 3 个模型树 AI 协同工具。 */
  private registerTools(): void {
    const { objSchema, pStr } = recordUtils;
    const addTool = (spec: Omit<ToolSpec, 'owner' | 'sessionKinds'>): void => {
      this.bus.CallFn({
        from: 'model-tree', plugin: 'tools', fn: 'register',
        args: [{ ...spec, owner: 'model-tree', sessionKinds: [...MODEL_TREE_TOOL_SESSIONS] }],
        reason: `登记模型树协同工具 ${spec.name}`,
      });
    };

    addTool({
      name: 'model_tree_list',
      description: '读取模型树目录、因果节点骨架与中转台碎片，用于 AI 协同思考与查重做存量',
      parameters: objSchema({ treeId: pStr('可选顶层树 ID（省略返回全部树与节点）') }),
      run: async (toolInput) => {
        const treeId = recordUtils.readStringField({ record: toolInput.args, keys: ['treeId'] });
        const snap = this.getSnapshot(treeId.length > 0 ? { treeId } : undefined);
        return JSON.stringify({
          ok: true, stats: snap.stats, clipsCount: snap.clips.length, clips: snap.clips,
          trees: snap.trees.map((t) => ({ id: t.id, title: t.title })),
          nodes: snap.nodes.map((n) => ({
            id: n.id, treeId: n.treeId, parentId: n.parentId, title: n.title,
            causalRole: n.causalRole, truthState: n.truthState, excerpt: n.content.slice(0, 160),
          })),
        });
      },
    });

    addTool({
      name: 'model_tree_upsert',
      description: '在模型树中新建或修剪更新因果节点，或操作中转台拼图碎片'
        + '（mode=clip 收集拼图 / promote_clip 拼图入树 / exclude_clip 排除伪因）',
      requiredParams: ['title'],
      parameters: objSchema({
        mode: pStr('可选操作模式：node(默认)/clip/promote_clip/exclude_clip', [
          'node', 'clip', 'promote_clip', 'exclude_clip',
        ]),
        id: pStr('可选已有节点 ID（传入则更新，省略则新建）'),
        treeId: pStr('所属顶层树 ID（新建模型节点或收集拼图时推荐传入）'),
        parentId: pStr('挂载的父节点 ID（留空则新建顶层树）'),
        title: pStr('节点简短标题（严格 <= 8 字）或拼图概念名'),
        causalRole: pStr('因果角色：root / cause_pos / cause_neg / axiom / gap'),
        truthState: pStr('证真状态：hypothesis / verified / axiom / refuted'),
        content: pStr('因果推导、编号存量案例或拼图碎片原文'),
        source: pStr('可选拼图来源标注（mode=clip 时使用）'),
        clipId: pStr('可选拼图碎片 ID（mode=promote_clip 或 exclude_clip 时使用）'),
        dedupeKey: pStr('可选幂等去重键（mode=clip 时防重复写入）'),
      }, ['title']),
      run: async (toolInput) => {
        const a = toolInput.args;
        const mode = recordUtils.readStringField({ record: a, keys: ['mode'] }) || 'node';
        if (mode === 'clip' || mode === 'promote_clip' || mode === 'exclude_clip') {
          return this.runUpsertClipMode(mode, a);
        }
        const parentId = recordUtils.readStringField({ record: a, keys: ['parentId'] });
        const treeId = recordUtils.readStringField({ record: a, keys: ['treeId'] });
        const id = recordUtils.readStringField({ record: a, keys: ['id'] });
        const isRootTree = !id && !parentId && !treeId;
        const nodeKind: ModelTreeNodeKind = isRootTree ? 'tree' : 'model';
        const node = this.upsertNode({
          ...(id.length > 0 ? { id } : {}),
          ...(treeId.length > 0 ? { treeId } : {}),
          ...(parentId.length > 0 ? { parentId } : {}),
          nodeKind, title: recordUtils.readStringField({ record: a, keys: ['title'] }),
          causalRole: normalizeRole(a.causalRole, 'cause_pos'),
          truthState: normalizeTruth(a.truthState, 'hypothesis'),
          ...(typeof a.content === 'string' ? { content: a.content } : {}),
        });
        return JSON.stringify({ ok: true, node });
      },
    });

    addTool({
      name: 'model_tree_prune',
      description: '修剪删除指定模型树节点（mt_ 前缀，含子孙）或中转拼图碎片（mc_ 前缀）',
      requiredParams: ['id'],
      parameters: objSchema({ id: pStr('待删除的模型树节点 ID（mt_*）或拼图碎片 ID（mc_*）') }, ['id']),
      run: async (toolInput) => {
        const id = recordUtils.readStringField({ record: toolInput.args, keys: ['id'] });
        if (id.startsWith('mc_')) return JSON.stringify({ ok: true, ...this.deleteClip({ id }) });
        return JSON.stringify({ ok: true, ...this.deleteNode({ id }) });
      },
    });
  }


  // ======================================= 查询模型树 =======================================

  /** 获取模型树目录、节点、中转碎片与统计摘要。 */
  getSnapshot(query?: ModelTreeSnapshotQuery): ModelTreeSnapshotResult {
    const allRows = this.db.select().from(modelTreeNodesTable)
      .orderBy(drizzle.asc(modelTreeNodesTable.sortOrder), drizzle.asc(modelTreeNodesTable.createdAt))
      .all().map(toNodeRecord);
    const trees = allRows.filter((n) => n.nodeKind === 'tree');
    const allModels = allRows.filter((n) => n.nodeKind !== 'tree');
    const targetTreeId = query?.treeId?.trim() ?? '';
    const nodes = targetTreeId ? allModels.filter((n) => n.treeId === targetTreeId) : allModels;

    const allClips = this.db.select().from(modelTreeClipsTable)
      .orderBy(drizzle.desc(modelTreeClipsTable.createdAt)).all().map(toClipRecord);
    const clips = targetTreeId ? allClips.filter((c) => c.treeId === targetTreeId) : allClips;

    let verifiedCount = 0;
    let gapCount = 0;
    for (const m of allModels) {
      if (m.truthState === 'verified' || m.truthState === 'axiom') verifiedCount += 1;
      if (m.causalRole === 'gap') gapCount += 1;
    }
    return {
      trees, nodes, clips,
      stats: {
        treeCount: trees.length, modelCount: allModels.length,
        verifiedCount, gapCount, clipCount: allClips.length,
      },
    };
  }


  // ======================================= 新增、修改与删除节点 =======================================

  /** 新建或局部更新顶层树/模型节点。 */
  upsertNode(input: ModelTreeUpsertInput): ModelTreeNodeRecord {
    const now = Date.now();
    const editId = input.id?.trim() ?? '';
    if (editId.length > 0) return this.updateExistingNode(editId, input, now);

    const normCreated = normalizeModelTreeTitle(input.title ?? '', input.content ?? '');
    const cleanTitle = normCreated.title;
    if (cleanTitle.length === 0) throw new Error('节点标题不能为空');
    const cleanParentId = input.parentId?.trim() ?? '';
    const explicitKind = normalizeKind(input.nodeKind, cleanParentId.length === 0 ? 'tree' : 'model');

    if (explicitKind === 'tree') {
      const treeId = nextModelTreeId('mt');
      const row = makeSeedNode(
        treeId, '', '', cleanTitle, 'root', normalizeTruth(input.truthState, 'hypothesis'),
        input.sortOrder ?? this.countTrees(), now, normCreated.content, 'tree',
      );
      const hint = '## 目标定性\n写下你想解决的真实卡点或追求的核心结果，按 `Tab` 向右追问第一层因果。';
      this.db.transaction((tx) => {
        tx.insert(modelTreeNodesTable).values(row).run();
        tx.insert(modelTreeNodesTable).values(
          makeSeedNode(nextModelTreeId('mt'), treeId, treeId, cleanTitle, 'root', 'hypothesis', 0, now + 1, hint),
        ).run();
      });
      return toNodeRecord(row as NodeRow);
    }

    let resolvedParentId = cleanParentId;
    let resolvedTreeId = input.treeId?.trim() ?? '';
    if (resolvedParentId.length > 0) {
      const parentRow = this.findNode(resolvedParentId);
      if (parentRow === undefined) throw new Error(`父节点不存在：${resolvedParentId}`);
      resolvedTreeId = parentRow.nodeKind === 'tree' ? parentRow.id : parentRow.treeId;
    } else if (resolvedTreeId.length > 0) {
      resolvedParentId = resolvedTreeId;
    } else {
      throw new Error('新建模型节点必须指定 parentId 或 treeId');
    }

    const siblings = this.db.select({ id: modelTreeNodesTable.id }).from(modelTreeNodesTable)
      .where(drizzle.eq(modelTreeNodesTable.parentId, resolvedParentId)).all();
    const defaultRole: ModelTreeCausalRole = resolvedParentId === resolvedTreeId ? 'root' : 'cause_pos';
    const row: NodeInsert = {
      ...makeSeedNode(
        nextModelTreeId('mt'), resolvedTreeId, resolvedParentId, cleanTitle,
        normalizeRole(input.causalRole, defaultRole), normalizeTruth(input.truthState, 'hypothesis'),
        input.sortOrder ?? siblings.length, now, normCreated.content,
      ),
      collapsed: input.collapsed === true ? 1 : 0,
    };
    this.db.insert(modelTreeNodesTable).values(row).run();
    return toNodeRecord(row as NodeRow);
  }

  /** 局部更新已有模型树节点并返回最新快照。 */
  private updateExistingNode(editId: string, input: ModelTreeUpsertInput, now: number): ModelTreeNodeRecord {
    const prev = this.findNode(editId);
    if (prev === undefined) throw new Error(`模型树节点不存在：${editId}`);
    let nextTitle = prev.title;
    let nextContent = input.content ?? prev.content;
    if (input.title !== undefined) {
      const normUpd = normalizeModelTreeTitle(input.title, nextContent);
      nextTitle = normUpd.title;
      nextContent = normUpd.content;
    }
    if (nextTitle.length === 0) throw new Error('节点标题不能为空');
    let nextParentId = prev.parentId;
    let nextTreeId = prev.treeId;
    let descendantIdsToRetree: string[] = [];
    const cleanParent = prev.nodeKind === 'model' ? input.parentId?.trim() : undefined;
    if (cleanParent) {
      const allRows = this.db.select().from(modelTreeNodesTable).all();
      const pRow = allRows.find((r) => r.id === cleanParent);
      if (pRow === undefined) throw new Error(`目标父节点不存在：${cleanParent}`);
      if (isDescendantOrSelf(allRows, editId, cleanParent)) {
        throw new Error('不能将节点挂载到其自身或子孙节点下');
      }
      nextParentId = pRow.id;
      nextTreeId = pRow.nodeKind === 'tree' ? pRow.id : pRow.treeId;
      if (nextTreeId !== prev.treeId) descendantIdsToRetree = collectDescendantIds(allRows, editId);
    }

    let nextRole = prev.causalRole;
    if (input.causalRole !== undefined) {
      nextRole = normalizeRole(input.causalRole, normalizeRole(prev.causalRole, 'cause_pos'));
    }
    let nextTruth = prev.truthState;
    if (input.truthState !== undefined) {
      nextTruth = normalizeTruth(input.truthState, normalizeTruth(prev.truthState, 'hypothesis'));
    }
    let nextCollapsed = prev.collapsed;
    if (input.collapsed !== undefined) nextCollapsed = Number(Boolean(input.collapsed));
    let nextSort = prev.sortOrder;
    if (typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)) nextSort = Math.round(input.sortOrder);

    this.db.transaction((tx) => {
      tx.update(modelTreeNodesTable).set({
        title: nextTitle, parentId: nextParentId, treeId: nextTreeId, causalRole: nextRole,
        truthState: nextTruth, content: nextContent,
        collapsed: nextCollapsed, sortOrder: nextSort, updatedAt: now,
      }).where(drizzle.eq(modelTreeNodesTable.id, editId)).run();
      for (const descId of descendantIdsToRetree) {
        tx.update(modelTreeNodesTable).set({ treeId: nextTreeId, updatedAt: now })
          .where(drizzle.eq(modelTreeNodesTable.id, descId)).run();
      }
    });
    const updated = this.findNode(editId);
    if (updated === undefined) throw new Error('更新模型树节点后回读失败');
    return toNodeRecord(updated);
  }

  /** 防环移动模型节点子树：支持同级精确重排、跨父节点迁移、跨树递归改写 treeId 与自动展开目标父节点。 */
  moveSubtree(input: ModelTreeMoveSubtreeInput): ModelTreeMoveSubtreeResult {
    const nodeId = input.nodeId.trim();
    const targetParentId = input.targetParentId.trim();
    if (nodeId.length === 0 || targetParentId.length === 0) {
      throw new Error('nodeId 与 targetParentId 不能为空');
    }
    const allRows = this.db.select().from(modelTreeNodesTable)
      .orderBy(drizzle.asc(modelTreeNodesTable.sortOrder), drizzle.asc(modelTreeNodesTable.createdAt)).all();
    const node = allRows.find((r) => r.id === nodeId);
    if (node === undefined) throw new Error(`模型树节点不存在：${nodeId}`);
    if (node.nodeKind === 'tree') throw new Error('不能移动顶层树目录节点');
    const targetParent = allRows.find((r) => r.id === targetParentId);
    if (targetParent === undefined) throw new Error(`目标父节点不存在：${targetParentId}`);
    if (isDescendantOrSelf(allRows, nodeId, targetParentId)) {
      throw new Error('不能将节点挂载到其自身或子孙节点下');
    }

    const nextTreeId = targetParent.nodeKind === 'tree' ? targetParent.id : targetParent.treeId;
    const descendantIds = collectDescendantIds(allRows, nodeId);
    const siblings = allRows.filter((r) => r.parentId === targetParent.id && r.id !== nodeId).map((r) => r.id);
    const insertIdx = clampTargetIndex(input.targetIndex, siblings.length);
    siblings.splice(insertIdx, 0, nodeId);
    const now = Date.now();

    this.db.transaction((tx) => {
      tx.update(modelTreeNodesTable).set({
        parentId: targetParent.id, treeId: nextTreeId, sortOrder: insertIdx, updatedAt: now,
      }).where(drizzle.eq(modelTreeNodesTable.id, nodeId)).run();
      if (nextTreeId !== node.treeId) {
        for (const descId of descendantIds) {
          tx.update(modelTreeNodesTable).set({ treeId: nextTreeId, updatedAt: now })
            .where(drizzle.eq(modelTreeNodesTable.id, descId)).run();
        }
      }
      if (targetParent.collapsed === 1) {
        tx.update(modelTreeNodesTable).set({ collapsed: 0, updatedAt: now })
          .where(drizzle.eq(modelTreeNodesTable.id, targetParent.id)).run();
      }
      siblings.forEach((sibId, idx) => {
        tx.update(modelTreeNodesTable).set({ sortOrder: idx })
          .where(drizzle.eq(modelTreeNodesTable.id, sibId)).run();
      });
    });

    const updated = this.findNode(nodeId);
    if (updated === undefined) throw new Error('移动模型树节点后回读失败');
    return { ok: true, node: toNodeRecord(updated), movedCount: 1 + descendantIds.length };
  }

  /** 原子粘贴模型树子树：cut 委托 moveSubtree 移动，copy 先内存定格再单事务拓扑深拷贝落库。 */
  pasteSubtree(input: ModelTreePasteSubtreeInput): ModelTreePasteSubtreeResult {
    const targetParentId = input.targetParentId.trim();
    if (targetParentId.length === 0) throw new Error('targetParentId 不能为空');
    if (input.mode !== 'copy' && input.mode !== 'cut') {
      throw new Error(`无效的粘贴模式：${String(input.mode)}`);
    }
    const sourceNodeId = input.sourceNodeId?.trim() ?? '';
    if (input.mode === 'cut') {
      if (sourceNodeId.length === 0) throw new Error('剪切粘贴必须提供 sourceNodeId');
      const moved = this.moveSubtree({ nodeId: sourceNodeId, targetParentId, targetIndex: input.targetIndex });
      return { node: moved.node, pastedCount: moved.movedCount };
    }

    const allRows = this.db.select().from(modelTreeNodesTable)
      .orderBy(drizzle.asc(modelTreeNodesTable.sortOrder), drizzle.asc(modelTreeNodesTable.createdAt)).all();
    const targetParent = allRows.find((r) => r.id === targetParentId);
    if (targetParent === undefined) throw new Error(`目标父节点不存在：${targetParentId}`);

    let snapshot: ClonedSubtreeNode;
    if (sourceNodeId.length > 0) {
      const sourceRow = allRows.find((r) => r.id === sourceNodeId);
      if (sourceRow === undefined) throw new Error(`源节点不存在：${sourceNodeId}`);
      snapshot = snapshotSubtreeFromRows(allRows, sourceRow);
    } else if (input.subtree !== undefined) {
      snapshot = snapshotSubtreeFromPayload(input.subtree);
    } else {
      throw new Error('复制粘贴必须提供 sourceNodeId 或 subtree');
    }

    const targetTreeId = targetParent.nodeKind === 'tree' ? targetParent.id : targetParent.treeId;
    const siblings = allRows.filter((r) => r.parentId === targetParent.id).map((r) => r.id);
    const insertIdx = clampTargetIndex(input.targetIndex, siblings.length);
    const { rootNewId, entries } = flattenClonedSubtree(snapshot, targetParent.id, insertIdx);
    siblings.splice(insertIdx, 0, rootNewId);
    const now = Date.now();

    this.db.transaction((tx) => {
      entries.forEach((entry, idx) => {
        tx.insert(modelTreeNodesTable).values({
          id: entry.id, treeId: targetTreeId, parentId: entry.parentId, nodeKind: 'model',
          title: entry.node.title, causalRole: entry.node.causalRole, truthState: entry.node.truthState,
          content: entry.node.content, collapsed: entry.node.collapsed ? 1 : 0,
          sortOrder: entry.sortOrder, extJson: '{}', createdAt: now + idx, updatedAt: now + idx,
        }).run();
      });
      if (targetParent.collapsed === 1) {
        tx.update(modelTreeNodesTable).set({ collapsed: 0, updatedAt: now })
          .where(drizzle.eq(modelTreeNodesTable.id, targetParent.id)).run();
      }
      siblings.forEach((sibId, idx) => {
        tx.update(modelTreeNodesTable).set({ sortOrder: idx })
          .where(drizzle.eq(modelTreeNodesTable.id, sibId)).run();
      });
    });

    const createdRoot = this.findNode(rootNewId);
    if (createdRoot === undefined) throw new Error('粘贴模型树子树后回读失败');
    return { node: toNodeRecord(createdRoot), pastedCount: entries.length };
  }

  /** 级联删除模型节点及其全部子孙节点（若删除顶层树则连带清理该树下全部节点与碎片）。 */
  deleteNode(input: { readonly id: string }): ModelTreeDeleteResult {
    const targetId = input.id.trim();
    if (targetId.length === 0) throw new Error('待删除节点 ID 不能为空');
    return this.db.transaction((tx) => {
      const allRows = tx.select().from(modelTreeNodesTable).all();
      const target = allRows.find((r) => r.id === targetId);
      if (target === undefined) return { deletedIds: [], deletedCount: 0 };

      const toDelete = new Set<string>([targetId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const row of allRows) {
          if (toDelete.has(row.id)) continue;
          if (toDelete.has(row.parentId) || (target.nodeKind === 'tree' && row.treeId === targetId)) {
            toDelete.add(row.id);
            grew = true;
          }
        }
      }
      const deletedIds = [...toDelete];
      for (const delId of deletedIds) {
        tx.delete(modelTreeNodesTable).where(drizzle.eq(modelTreeNodesTable.id, delId)).run();
      }
      if (target.nodeKind === 'tree') {
        tx.delete(modelTreeClipsTable).where(drizzle.eq(modelTreeClipsTable.treeId, targetId)).run();
      }
      return { deletedIds, deletedCount: deletedIds.length };
    });
  }


  // ======================================= 管理中转台碎片 =======================================

  /** 向中转台写入一条经典句子或碎片概念（提供 dedupeKey 时同树幂等更新且保留已排除状态）。 */
  addClip(input: ModelTreeAddClipInput): ModelTreeTransferClip {
    const cleanText = input.text.trim().slice(0, 4000);
    if (cleanText.length === 0) throw new Error('中转台碎片内容不能为空');
    const cleanTreeId = input.treeId.trim();
    if (cleanTreeId.length === 0) throw new Error('必须指定所属模型树 treeId');
    const cleanConcept = (input.concept ?? '').trim().slice(0, 40);
    const cleanSource = (input.source ?? '').trim().slice(0, 200);
    let cleanRole: ModelTreeCausalRole | undefined;
    if (input.suggestedRole !== undefined && ALLOWED_ROLES.has(input.suggestedRole)) {
      cleanRole = input.suggestedRole;
    }
    let explicitStatus: 'pending' | 'excluded' | undefined;
    if (input.status === 'pending' || input.status === 'excluded') explicitStatus = input.status;
    const cleanDedupeKey = (input.dedupeKey ?? '').trim().slice(0, 160);

    if (cleanDedupeKey.length > 0) {
      const existing = this.db.select().from(modelTreeClipsTable)
        .where(drizzle.eq(modelTreeClipsTable.treeId, cleanTreeId)).all();
      const hit = existing.find((row) => parseClipExt(row.extJson).dedupeKey === cleanDedupeKey);
      if (hit !== undefined) {
        const prevExt = parseClipExt(hit.extJson);
        const nextStatus = explicitStatus ?? prevExt.status ?? 'pending';
        const nextConcept = input.concept !== undefined ? cleanConcept : hit.concept;
        const nextExtJson = serializeClipExt({
          source: cleanSource.length > 0 ? cleanSource : prevExt.source,
          suggestedRole: cleanRole ?? prevExt.suggestedRole,
          status: nextStatus,
          dedupeKey: cleanDedupeKey,
        });
        this.db.update(modelTreeClipsTable)
          .set({ text: cleanText, concept: nextConcept, extJson: nextExtJson })
          .where(drizzle.eq(modelTreeClipsTable.id, hit.id)).run();
        const updated = this.db.select().from(modelTreeClipsTable)
          .where(drizzle.eq(modelTreeClipsTable.id, hit.id)).get();
        return toClipRecord(updated ?? { ...hit, text: cleanText, concept: nextConcept, extJson: nextExtJson });
      }
    }

    const extJson = serializeClipExt({
      source: cleanSource || undefined,
      suggestedRole: cleanRole,
      status: explicitStatus ?? 'pending',
      dedupeKey: cleanDedupeKey || undefined,
    });
    const row: typeof modelTreeClipsTable.$inferSelect = {
      id: nextModelTreeId('mc'), treeId: cleanTreeId, text: cleanText, concept: cleanConcept,
      extJson, createdAt: Date.now(),
    };
    this.db.insert(modelTreeClipsTable).values(row).run();
    return toClipRecord(row);
  }

  /** 局部修订中转台碎片的概念、正文、来源、建议角色或排除状态。 */
  patchClip(input: ModelTreePatchClipInput): ModelTreeTransferClip {
    const id = input.id.trim();
    if (id.length === 0) throw new Error('碎片 id 不能为空');
    const prev = this.db.select().from(modelTreeClipsTable)
      .where(drizzle.eq(modelTreeClipsTable.id, id)).get();
    if (prev === undefined) throw new Error(`中转碎片不存在：${id}`);
    const prevExt = parseClipExt(prev.extJson);

    let nextText = prev.text;
    if (input.text !== undefined) {
      const cleanText = input.text.trim().slice(0, 4000);
      if (cleanText.length === 0) throw new Error('中转台碎片内容不能为空');
      nextText = cleanText;
    }
    const nextConcept = input.concept !== undefined ? input.concept.trim().slice(0, 40) : prev.concept;
    let nextSource = prevExt.source;
    if (input.source !== undefined) {
      const cleanSrc = input.source.trim().slice(0, 200);
      nextSource = cleanSrc.length > 0 ? cleanSrc : undefined;
    }
    let nextRole = prevExt.suggestedRole;
    if (input.suggestedRole !== undefined && ALLOWED_ROLES.has(input.suggestedRole)) {
      nextRole = input.suggestedRole;
    }
    let nextStatus = prevExt.status;
    if (input.status === 'pending' || input.status === 'excluded') nextStatus = input.status;

    const nextExtJson = serializeClipExt({
      source: nextSource, suggestedRole: nextRole, status: nextStatus, dedupeKey: prevExt.dedupeKey,
    });
    this.db.update(modelTreeClipsTable)
      .set({ text: nextText, concept: nextConcept, extJson: nextExtJson })
      .where(drizzle.eq(modelTreeClipsTable.id, id)).run();
    const updated = this.db.select().from(modelTreeClipsTable)
      .where(drizzle.eq(modelTreeClipsTable.id, id)).get();
    return toClipRecord(updated ?? { ...prev, text: nextText, concept: nextConcept, extJson: nextExtJson });
  }

  /** 删除中转台单条碎片。 */
  deleteClip(input: { readonly id: string }): { readonly deleted: boolean } {
    const id = input.id.trim();
    if (id.length === 0) return { deleted: false };
    const prev = this.db.select({ id: modelTreeClipsTable.id }).from(modelTreeClipsTable)
      .where(drizzle.eq(modelTreeClipsTable.id, id)).get();
    if (prev === undefined) return { deleted: false };
    this.db.delete(modelTreeClipsTable).where(drizzle.eq(modelTreeClipsTable.id, id)).run();
    return { deleted: true };
  }

  /** 将中转台碎片一键提炼为指定父节点下的因果子模型并移除原中转条目。 */
  promoteClipToNode(input: ModelTreePromoteClipInput): ModelTreeNodeRecord {
    return this.db.transaction((tx) => {
      const clip = tx.select().from(modelTreeClipsTable)
        .where(drizzle.eq(modelTreeClipsTable.id, input.clipId.trim())).get();
      if (clip === undefined) throw new Error(`中转碎片不存在：${input.clipId}`);
      const ext = parseClipExt(clip.extJson);
      const fallbackTitle = clip.concept.trim() || clip.text.replace(/\s+/gu, ' ').slice(0, 18);
      const title = (input.title?.trim() || fallbackTitle).slice(0, 80);
      const defaultRole = ext.suggestedRole ?? 'cause_pos';
      let causalRole: ModelTreeCausalRole = defaultRole;
      if (input.causalRole !== undefined) causalRole = normalizeRole(input.causalRole, defaultRole);
      const metaParts: string[] = [];
      if (clip.concept) metaParts.push(`概念：${clip.concept}`);
      if (ext.source) metaParts.push(`来源：${ext.source}`);
      const metaTag = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
      const created = this.upsertNode({
        parentId: input.parentId.trim(), nodeKind: 'model', title,
        causalRole, truthState: 'hypothesis',
        content: `> 来源中转碎片${metaTag}\n\n${clip.text}`,
      });
      tx.delete(modelTreeClipsTable).where(drizzle.eq(modelTreeClipsTable.id, clip.id)).run();
      return created;
    });
  }


  // ======================================= 从知识库复制模型树 =======================================

  /** 只读从现有知识库复制子树生成一棵新模型树（完全不改动原知识库数据）。 */
  importFromKnowledgeBase(input?: ModelTreeImportKbInput): {
    readonly tree: ModelTreeNodeRecord;    /** 新建的模型树 */
    readonly importedCount: number;        /** 实际复制的知识库节点数 */
  } {
    const kbList = this.bus.CallFn({
      from: 'model-tree', plugin: 'decision', fn: 'listKnowledgeDocs',
      args: [{}], reason: '只读拉取现有知识库全量节点以复制导入模型树预览',
    });
    const maxNodes = Math.max(5, Math.min(80, Math.round(input?.maxNodes ?? 40)));
    const allKb = kbList.items.filter((n) => n.nodeType !== 'tool');
    const kbById = new Map(allKb.map((n) => [n.id, n]));
    const rootKbId = input?.parentKbId?.trim() ?? '';

    const rootDoc = rootKbId ? kbById.get(rootKbId) : undefined;
    let queue = rootDoc ? [rootDoc] : [];
    if (!rootDoc) queue = allKb.filter((n) => !n.parentId || !kbById.has(n.parentId)).slice(0, 8);
    const visited = new Set(queue.map((n) => n.id));
    const selected: typeof allKb = [];
    while (queue.length > 0 && selected.length < maxNodes) {
      const cur = queue.shift()!;
      selected.push(cur);
      for (const child of allKb) {
        if (child.parentId !== cur.id || visited.has(child.id)) continue;
        visited.add(child.id);
        queue.push(child);
      }
    }

    const defaultTitle = rootDoc?.title ? `导入·${rootDoc.title}` : '知识库导入树';
    const normTree = normalizeModelTreeTitle(
      input?.treeTitle?.trim() || defaultTitle,
      `从现有知识库只读复制导入（共 ${String(selected.length)} 个节点），原知识库数据完全未受影响。`,
    );
    const baseTitle = normTree.title || '知识库导入树';
    const now = Date.now();
    const treeId = nextModelTreeId('mt');
    const summaryContent = normTree.content;
    const treeRow = makeSeedNode(
      treeId, '', '', baseTitle, 'root', 'hypothesis', this.countTrees(), now, summaryContent, 'tree',
    );
    this.db.transaction((tx) => {
      tx.insert(modelTreeNodesTable).values(treeRow).run();

      const rootHubId = nextModelTreeId('mt');
      tx.insert(modelTreeNodesTable).values(
        makeSeedNode(rootHubId, treeId, treeId, baseTitle, 'root', 'hypothesis', 0, now + 1, summaryContent),
      ).run();

      const idMap = new Map(selected.map((kbNode) => [kbNode.id, nextModelTreeId('mt')]));
      let idx = 0;
      for (const kbNode of selected) {
        idx += 1;
        const role: ModelTreeCausalRole = kbNode.nodeType === 'constraint' ? 'axiom' : 'cause_pos';
        const truth: ModelTreeTruthState = kbNode.mandatory ? 'axiom' : 'hypothesis';
        const normNode = normalizeModelTreeTitle(kbNode.title, kbNode.summary);
        tx.insert(modelTreeNodesTable).values({
          id: idMap.get(kbNode.id)!, treeId, parentId: idMap.get(kbNode.parentId) ?? rootHubId, nodeKind: 'model',
          title: normNode.title || '导入节点', causalRole: role, truthState: truth,
          content: normNode.content, collapsed: idx > 8 ? 1 : 0, sortOrder: idx,
          extJson: JSON.stringify({ sourceKbId: kbNode.id }), createdAt: now + idx + 1, updatedAt: now + idx + 1,
        }).run();
      }
    });
    return { tree: toNodeRecord(treeRow as NodeRow), importedCount: selected.length };
  }
}
