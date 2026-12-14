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
  ModelTreeAddClipInput,
  ModelTreeApi,
  ModelTreeCausalRole,
  ModelTreeDeleteResult,
  ModelTreeImportKbInput,
  ModelTreeNodeKind,
  ModelTreeNodeRecord,
  ModelTreePromoteClipInput,
  ModelTreeSnapshotQuery,
  ModelTreeSnapshotResult,
  ModelTreeTransferClip,
  ModelTreeTruthState,
  ModelTreeUpsertInput,
  ModuleManifest,
  ToolSpec,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 常量、白名单与模型树数据表 =======================================


/** 模型树 AI 工具允许调用的会话类型集合。 */
const MODEL_TREE_TOOL_SESSIONS = ['front', 'work'] as const;


/** 允许的因果角色白名单集合。 */
const ALLOWED_ROLES = new Set<ModelTreeCausalRole>(['root', 'cause_pos', 'cause_neg', 'axiom', 'gap']);


/** 允许的证真状态白名单集合。 */
const ALLOWED_TRUTH_STATES = new Set<ModelTreeTruthState>(['hypothesis', 'verified', 'axiom', 'refuted']);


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
  createdAt: sqliteCore.integer('created_at').notNull(),
});


/** 模型树查询索引 DDL。 */
const MODEL_TREE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_model_tree_nodes_tree ON model_tree_nodes (tree_id, parent_id, sort_order);',
  'CREATE INDEX IF NOT EXISTS idx_model_tree_clips_tree ON model_tree_clips (tree_id, created_at DESC);',
];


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
function toNodeRecord(row: typeof modelTreeNodesTable.$inferSelect): ModelTreeNodeRecord {
  return {
    id: row.id,
    treeId: row.treeId,
    parentId: row.parentId,
    nodeKind: normalizeKind(row.nodeKind, 'model'),
    title: row.title,
    causalRole: normalizeRole(row.causalRole, 'cause_pos'),
    truthState: normalizeTruth(row.truthState, 'hypothesis'),
    content: row.content,
    collapsed: row.collapsed === 1,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}


/** 将 Drizzle 中转行记录转换为强类型碎片对象。 */
function toClipRecord(row: typeof modelTreeClipsTable.$inferSelect): ModelTreeTransferClip {
  return {
    id: row.id, treeId: row.treeId, text: row.text, concept: row.concept, createdAt: row.createdAt,
  };
}


// ======================================= 首次建库时预置示例树 =======================================


/** 首次启动空表时写入 2 棵示例模型树与 2 条中转台碎片，便于立即上手体验。 */
function seedInitialTreesIfEmpty(db: BunSQLiteDatabase): void {
  const existing = db.select({ id: modelTreeNodesTable.id }).from(modelTreeNodesTable).limit(1).all();
  if (existing.length > 0) return;

  const now = Date.now();
  const t1 = 'mt_seed_tree_deal';
  const rDeal = 'mt_seed_deal_root';
  const nVal = 'mt_seed_deal_value';
  const nTrust = 'mt_seed_deal_trust';
  const nFric = 'mt_seed_deal_friction';
  const nGap = 'mt_seed_deal_gap';
  const t2 = 'mt_seed_tree_xgai';
  const rXgai = 'mt_seed_xgai_root';

  const seedNodes: Array<typeof modelTreeNodesTable.$inferInsert> = [
    {
      id: t1, treeId: '', parentId: '', nodeKind: 'tree', title: '模型树训练 · 成交因果树',
      causalRole: 'root', truthState: 'verified', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '从「成交」结果出发，沿因果链向右追问促进因、阻碍因与起点公理。选中画布节点按 Tab 生长子因、Enter 补同级因。',
      createdAt: now, updatedAt: now,
    },
    {
      id: rDeal, treeId: t1, parentId: t1, nodeKind: 'model', title: '成交',
      causalRole: 'root', truthState: 'verified', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '## 核心因果公式\n\n`成交 = 交换欲（价值） × 信任感 − 决策摩擦`\n\n'
        + '- **目标定性**：稳定可复现的客户付费转化\n- **最近因**：先凑齐「感知价值 > 价格」与「四维信任证明」，再切断决策摩擦',
      createdAt: now + 1, updatedAt: now + 1,
    },
    {
      id: nVal, treeId: t1, parentId: rDeal, nodeKind: 'model', title: '价值',
      causalRole: 'cause_pos', truthState: 'verified', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '## 因果推导\n客户不是为功能买单，而是为**净价值增量（结果改善 − 付出成本）**买单。\n\n'
        + '### 存量案例台账\n- `[1 | 痛点具象化 | 模型树原则营 | 实测证真 | 抽象大词无法激发交换欲，必须落到真实卡点]`',
      createdAt: now + 2, updatedAt: now + 2,
    },
    {
      id: 'mt_seed_deal_val_pain', treeId: t1, parentId: nVal, nodeKind: 'model', title: '真实卡点匹配',
      causalRole: 'cause_pos', truthState: 'verified', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '直击目标人群当下最痛、且愿意立刻花钱解决的高频卡点，不做自嗨式功能堆砌。',
      createdAt: now + 3, updatedAt: now + 3,
    },
    {
      id: 'mt_seed_deal_val_axiom', treeId: t1, parentId: nVal, nodeKind: 'model', title: '趋利避害（人性公理）',
      causalRole: 'axiom', truthState: 'axiom', sortOrder: 1, collapsed: 0, extJson: '{}',
      content: '跨行业、跨周期不变的起点公理：人类一切交换决策底层均服从趋利避害与确定性偏好。',
      createdAt: now + 4, updatedAt: now + 4,
    },
    {
      id: nTrust, treeId: t1, parentId: rDeal, nodeKind: 'model', title: '信任',
      causalRole: 'cause_pos', truthState: 'verified', sortOrder: 1, collapsed: 0, extJson: '{}',
      content: '## 新品牌信任铁律\n新品牌绝不可学大 V 极简简介，必须凑齐**四维证明**：真实作品、过程数据、客户见证、权威背书。',
      createdAt: now + 5, updatedAt: now + 5,
    },
    {
      id: 'mt_seed_deal_trust_proof', treeId: t1, parentId: nTrust, nodeKind: 'model', title: '四维权威与案例证明',
      causalRole: 'cause_pos', truthState: 'verified', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '用可验证的交付截图、实测数据与对比前后变化，替代空洞承诺。',
      createdAt: now + 6, updatedAt: now + 6,
    },
    {
      id: nFric, treeId: t1, parentId: rDeal, nodeKind: 'model', title: '决策摩擦与风险顾虑',
      causalRole: 'cause_neg', truthState: 'hypothesis', sortOrder: 2, collapsed: 0, extJson: '{}',
      content: '## 阻碍因切断（苦集灭道）\n- 试用门槛高 → 提供零门槛可预览版本\n- 交付不确定 → 明确验收标准与可回退保障',
      createdAt: now + 7, updatedAt: now + 7,
    },
    {
      id: nGap, treeId: t1, parentId: rDeal, nodeKind: 'model', title: '首单破冰钩子设计',
      causalRole: 'gap', truthState: 'hypothesis', sortOrder: 3, collapsed: 0, extJson: '{}',
      content: '拼图缺口 `?`：待结合最新爆款文案拆解与实盘 A/B 测试补齐高转化低门槛首单形态。',
      createdAt: now + 8, updatedAt: now + 8,
    },
    {
      id: t2, treeId: '', parentId: '', nodeKind: 'tree', title: '玄圭AI × 模型树融合总纲',
      causalRole: 'root', truthState: 'verified', sortOrder: 1, collapsed: 0, extJson: '{}',
      content: '将第一性原理（一思维 + 真思维）与人机双向协同进化融入玄圭 AI 工作台的核心认知树。',
      createdAt: now + 10, updatedAt: now + 10,
    },
    {
      id: rXgai, treeId: t2, parentId: t2, nodeKind: 'model', title: '认知资产复利系统',
      causalRole: 'root', truthState: 'verified', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '让知识越学越薄、越收敛：原始文章留在资料库/中转台，提炼后的因果模型沉淀到模型树并供人机共用。',
      createdAt: now + 11, updatedAt: now + 11,
    },
    {
      id: 'mt_seed_xgai_c1', treeId: t2, parentId: rXgai, nodeKind: 'model', title: '一思维 + 真思维',
      causalRole: 'axiom', truthState: 'axiom', sortOrder: 0, collapsed: 0, extJson: '{}',
      content: '一思维求根（追问最近因与起点公理），真思维求真（拒绝公鸡打鸣式伪规律，用实践证真/证伪）。',
      createdAt: now + 12, updatedAt: now + 12,
    },
    {
      id: 'mt_seed_xgai_c2', treeId: t2, parentId: rXgai, nodeKind: 'model', title: '做存量而非碎片堆砌',
      causalRole: 'cause_pos', truthState: 'verified', sortOrder: 1, collapsed: 0, extJson: '{}',
      content: '新文章先入中转台，只抽取真实因果补丁合并到既有节点，避免重复建篇导致知识库膨胀。',
      createdAt: now + 13, updatedAt: now + 13,
    },
  ];
  for (const row of seedNodes) db.insert(modelTreeNodesTable).values(row).run();

  const seedClips: Array<typeof modelTreeClipsTable.$inferInsert> = [
    {
      id: 'mc_seed_1', treeId: t1, concept: '社会认同',
      text: '客户在信息不对称时，会用「别人已经验证过的结果」替代自己重新试错的成本。',
      createdAt: now + 20,
    },
    {
      id: 'mc_seed_2', treeId: t1, concept: '公鸡打鸣误区',
      text: '相关性不等于因果：复盘爆款时不能把伴生表象当成决定性原因，必须做控制变量归因。',
      createdAt: now + 21,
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
    name: 'model-tree',
    serviceKey: 'modelTree',
    summary: '独立可插拔模型树因果思维画布、中转台提炼与 AI 协同修剪插件',
    inject: ['resources', 'store', 'tools', 'decision'],
    emits: [],
    listens: [],
    exports: [
      { name: 'getSnapshot', kind: 'method', description: '获取模型树目录、模型节点、中转碎片与认知统计' },
      { name: 'upsertNode', kind: 'method', description: '新建或更新模型树或因果节点' },
      { name: 'deleteNode', kind: 'method', description: '级联删除模型节点或整棵树' },
      { name: 'addClip', kind: 'method', description: '向中转台记录经典句子或碎片概念' },
      { name: 'deleteClip', kind: 'method', description: '删除中转台单条碎片' },
      { name: 'promoteClipToNode', kind: 'method', description: '将中转台碎片一键提炼为指定父节点下的模型子因' },
      { name: 'importFromKnowledgeBase', kind: 'method', description: '只读从现有知识库复制导入生成模型树预览' },
    ],
  };


  /** 强类型总线门面实例。 */
  private readonly bus: Bus;
  /** 共享 Drizzle SQLite 数据库句柄。 */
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
    this.db = this.bus.ReadVal({
      from: 'model-tree', plugin: 'store', key: 'db', reason: '获取共享 Drizzle ORM 句柄以操作模型树数据表',
    });
    seedInitialTreesIfEmpty(this.db);
    this.registerTools();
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
          ok: true,
          stats: snap.stats,
          trees: snap.trees.map((t) => ({ id: t.id, title: t.title })),
          nodes: snap.nodes.map((n) => ({
            id: n.id, treeId: n.treeId, parentId: n.parentId, title: n.title,
            causalRole: n.causalRole, truthState: n.truthState, excerpt: n.content.slice(0, 160),
          })),
          clipsCount: snap.clips.length,
        });
      },
    });

    addTool({
      name: 'model_tree_upsert',
      description: '在模型树中新建或修剪更新因果节点（支持指定果/促进因/阻碍因/公理/缺口与证真状态）',
      requiredParams: ['title'],
      parameters: objSchema({
        id: pStr('可选已有节点 ID（传入则更新，省略则新建）'),
        treeId: pStr('所属顶层树 ID（新建模型节点时推荐传入）'),
        parentId: pStr('挂载的父节点 ID（留空则新建顶层树）'),
        title: pStr('节点简短标题（建议 2~16 字）'),
        causalRole: pStr('因果角色：root / cause_pos / cause_neg / axiom / gap'),
        truthState: pStr('证真状态：hypothesis / verified / axiom / refuted'),
        content: pStr('因果推导或编号存量案例 Markdown 正文'),
      }, ['title']),
      run: async (toolInput) => {
        const a = toolInput.args;
        const parentId = recordUtils.readStringField({ record: a, keys: ['parentId'] });
        const treeId = recordUtils.readStringField({ record: a, keys: ['treeId'] });
        const id = recordUtils.readStringField({ record: a, keys: ['id'] });
        const isRoot = !id && !parentId && !treeId;
        const nodeKind = isRoot ? 'tree' : 'model';
        const node = this.upsertNode({
          ...(id.length > 0 ? { id } : {}),
          ...(treeId.length > 0 ? { treeId } : {}),
          ...(parentId.length > 0 ? { parentId } : {}),
          nodeKind,
          title: recordUtils.readStringField({ record: a, keys: ['title'] }),
          causalRole: normalizeRole(a.causalRole, 'cause_pos'),
          truthState: normalizeTruth(a.truthState, 'hypothesis'),
          ...(typeof a.content === 'string' ? { content: a.content } : {}),
        });
        return JSON.stringify({ ok: true, node });
      },
    });

    addTool({
      name: 'model_tree_prune',
      description: '修剪删除指定模型树节点及其子孙节点（用于清理冗余伪规律节点）',
      requiredParams: ['id'],
      parameters: objSchema({ id: pStr('待删除的模型树节点 ID') }, ['id']),
      run: async (toolInput) => {
        const id = recordUtils.readStringField({ record: toolInput.args, keys: ['id'] });
        const res = this.deleteNode({ id });
        return JSON.stringify({ ok: true, ...res });
      },
    });
  }


  // ======================================= 查询模型树 =======================================
  /** 获取模型树目录、节点、中转碎片与统计摘要。 */
  getSnapshot(query?: ModelTreeSnapshotQuery): ModelTreeSnapshotResult {
    const allRows = this.db
      .select()
      .from(modelTreeNodesTable)
      .orderBy(drizzle.asc(modelTreeNodesTable.sortOrder), drizzle.asc(modelTreeNodesTable.createdAt))
      .all()
      .map(toNodeRecord);
    const trees = allRows.filter((n) => n.nodeKind === 'tree');
    const allModels = allRows.filter((n) => n.nodeKind !== 'tree');
    const targetTreeId = query?.treeId?.trim() ?? '';
    let nodes = allModels;
    if (targetTreeId) nodes = allModels.filter((n) => n.treeId === targetTreeId);

    const allClips = this.db
      .select()
      .from(modelTreeClipsTable)
      .orderBy(drizzle.desc(modelTreeClipsTable.createdAt))
      .all()
      .map(toClipRecord);
    const clips = targetTreeId.length > 0 ? allClips.filter((c) => c.treeId === targetTreeId) : allClips;

    let verifiedCount = 0;
    let gapCount = 0;
    for (const m of allModels) {
      if (m.truthState === 'verified' || m.truthState === 'axiom') verifiedCount += 1;
      if (m.causalRole === 'gap') gapCount += 1;
    }
    return {
      trees, nodes, clips,
      stats: {
        treeCount: trees.length,
        modelCount: allModels.length,
        verifiedCount,
        gapCount,
        clipCount: allClips.length,
      },
    };
  }


  // ======================================= 新增、修改与删除节点 =======================================
  /** 新建或局部更新顶层树/模型节点。 */
  upsertNode(input: ModelTreeUpsertInput): ModelTreeNodeRecord {
    const now = Date.now();
    const editId = input.id?.trim() ?? '';


    // ======================================= 更新已有节点 =======================================
    if (editId.length > 0) {
      const prev = this.db
        .select()
        .from(modelTreeNodesTable)
        .where(drizzle.eq(modelTreeNodesTable.id, editId))
        .get();
      if (prev === undefined) throw new Error(`模型树节点不存在：${editId}`);
      const nextTitle = input.title !== undefined ? input.title.trim().slice(0, 80) : prev.title;
      if (nextTitle.length === 0) throw new Error('节点标题不能为空');
      let nextParentId = prev.parentId;
      let nextTreeId = prev.treeId;
      const cleanParent = prev.nodeKind === 'model' ? input.parentId?.trim() : undefined;
      if (cleanParent === editId) throw new Error('节点不能挂载到自身');
      if (cleanParent) {
        const pRow = this.db
          .select()
          .from(modelTreeNodesTable)
          .where(drizzle.eq(modelTreeNodesTable.id, cleanParent))
          .get();
        if (pRow === undefined) throw new Error(`目标父节点不存在：${cleanParent}`);
        nextParentId = pRow.id;
        nextTreeId = pRow.nodeKind === 'tree' ? pRow.id : pRow.treeId;
      }


      let nextRole = prev.causalRole;
      let nextTruth = prev.truthState;
      if (input.causalRole !== undefined) {
        nextRole = normalizeRole(input.causalRole, normalizeRole(prev.causalRole, 'cause_pos'));
      }
      if (input.truthState !== undefined) {
        nextTruth = normalizeTruth(input.truthState, normalizeTruth(prev.truthState, 'hypothesis'));
      }
      const nextContent = input.content !== undefined ? input.content : prev.content;
      let nextCollapsed = prev.collapsed;
      if (input.collapsed !== undefined) nextCollapsed = Number(Boolean(input.collapsed));
      let nextSort = prev.sortOrder;
      if (typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)) {
        nextSort = Math.round(input.sortOrder);
      }

      this.db
        .update(modelTreeNodesTable)
        .set({
          title: nextTitle, parentId: nextParentId, treeId: nextTreeId,
          causalRole: nextRole, truthState: nextTruth, content: nextContent,
          collapsed: nextCollapsed, sortOrder: nextSort, updatedAt: now,
        })
        .where(drizzle.eq(modelTreeNodesTable.id, editId))
        .run();
      const updated = this.db
        .select()
        .from(modelTreeNodesTable)
        .where(drizzle.eq(modelTreeNodesTable.id, editId))
        .get();
      if (updated === undefined) throw new Error('更新模型树节点后回读失败');
      return toNodeRecord(updated);
    }


    // ======================================= 新增顶层树或模型节点 =======================================
    const cleanTitle = (input.title ?? '').trim().slice(0, 80);
    if (cleanTitle.length === 0) throw new Error('节点标题不能为空');
    const cleanParentId = input.parentId?.trim() ?? '';
    const explicitKind = normalizeKind(input.nodeKind, cleanParentId.length === 0 ? 'tree' : 'model');

    if (explicitKind === 'tree') {
      const treeId = nextModelTreeId('mt');
      const existingTrees = this.db
        .select({ id: modelTreeNodesTable.id })
        .from(modelTreeNodesTable)
        .where(drizzle.eq(modelTreeNodesTable.nodeKind, 'tree'))
        .all();
      const row: typeof modelTreeNodesTable.$inferInsert = {
        id: treeId, treeId: '', parentId: '', nodeKind: 'tree', title: cleanTitle,
        causalRole: 'root', truthState: normalizeTruth(input.truthState, 'hypothesis'),
        content: input.content ?? '', collapsed: 0,
        sortOrder: input.sortOrder ?? existingTrees.length, extJson: '{}', createdAt: now, updatedAt: now,
      };
      this.db.insert(modelTreeNodesTable).values(row).run();
      // 新建树时自动长出一个同名中心「果/目标」节点，进入即可画树
      const rootModelId = nextModelTreeId('mt');
      this.db.insert(modelTreeNodesTable).values({
        id: rootModelId, treeId, parentId: treeId, nodeKind: 'model', title: cleanTitle,
        causalRole: 'root', truthState: 'hypothesis',
        content: '## 目标定性\n写下你想解决的真实卡点或追求的核心结果，按 `Tab` 向右追问第一层因果。',
        collapsed: 0, sortOrder: 0, extJson: '{}', createdAt: now + 1, updatedAt: now + 1,
      }).run();
      return toNodeRecord(row as typeof modelTreeNodesTable.$inferSelect);
    }

    let resolvedParentId = cleanParentId;
    let resolvedTreeId = input.treeId?.trim() ?? '';
    if (resolvedParentId.length > 0) {
      const parentRow = this.db
        .select()
        .from(modelTreeNodesTable)
        .where(drizzle.eq(modelTreeNodesTable.id, resolvedParentId))
        .get();
      if (parentRow === undefined) throw new Error(`父节点不存在：${resolvedParentId}`);
      resolvedTreeId = parentRow.nodeKind === 'tree' ? parentRow.id : parentRow.treeId;
    } else if (resolvedTreeId.length > 0) {
      resolvedParentId = resolvedTreeId;
    } else {
      throw new Error('新建模型节点必须指定 parentId 或 treeId');
    }

    const siblings = this.db
      .select({ id: modelTreeNodesTable.id })
      .from(modelTreeNodesTable)
      .where(drizzle.eq(modelTreeNodesTable.parentId, resolvedParentId))
      .all();
    const defaultRole: ModelTreeCausalRole = resolvedParentId === resolvedTreeId ? 'root' : 'cause_pos';
    const newId = nextModelTreeId('mt');
    const row: typeof modelTreeNodesTable.$inferInsert = {
      id: newId, treeId: resolvedTreeId, parentId: resolvedParentId, nodeKind: 'model',
      title: cleanTitle, causalRole: normalizeRole(input.causalRole, defaultRole),
      truthState: normalizeTruth(input.truthState, 'hypothesis'),
      content: input.content ?? '', collapsed: input.collapsed === true ? 1 : 0,
      sortOrder: input.sortOrder ?? siblings.length, extJson: '{}', createdAt: now, updatedAt: now,
    };
    this.db.insert(modelTreeNodesTable).values(row).run();
    return toNodeRecord(row as typeof modelTreeNodesTable.$inferSelect);
  }


  /** 级联删除模型节点及其全部子孙节点（若删除顶层树则连带清理该树下全部节点与碎片）。 */
  deleteNode(input: { readonly id: string }): ModelTreeDeleteResult {
    const targetId = input.id.trim();
    if (targetId.length === 0) throw new Error('待删除节点 ID 不能为空');
    const allRows = this.db.select().from(modelTreeNodesTable).all();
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
      this.db.delete(modelTreeNodesTable).where(drizzle.eq(modelTreeNodesTable.id, delId)).run();
    }
    if (target.nodeKind === 'tree') {
      this.db.delete(modelTreeClipsTable).where(drizzle.eq(modelTreeClipsTable.treeId, targetId)).run();
    }
    return { deletedIds, deletedCount: deletedIds.length };
  }


  // ======================================= 管理中转台碎片 =======================================
  /** 向中转台写入一条经典句子或碎片概念。 */
  addClip(input: ModelTreeAddClipInput): ModelTreeTransferClip {
    const cleanText = input.text.trim();
    if (cleanText.length === 0) throw new Error('中转台碎片内容不能为空');
    const cleanTreeId = input.treeId.trim();
    if (cleanTreeId.length === 0) throw new Error('必须指定所属模型树 treeId');
    const row: typeof modelTreeClipsTable.$inferSelect = {
      id: nextModelTreeId('mc'), treeId: cleanTreeId,
      text: cleanText.slice(0, 4000), concept: (input.concept ?? '').trim().slice(0, 40),
      createdAt: Date.now(),
    };
    this.db.insert(modelTreeClipsTable).values(row).run();
    return toClipRecord(row);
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
    const clip = this.db
      .select()
      .from(modelTreeClipsTable)
      .where(drizzle.eq(modelTreeClipsTable.id, input.clipId.trim()))
      .get();
    if (clip === undefined) throw new Error(`中转碎片不存在：${input.clipId}`);
    const fallbackTitle = clip.concept.trim() || clip.text.replace(/\s+/gu, ' ').slice(0, 18);
    const title = (input.title?.trim() || fallbackTitle).slice(0, 80);
    const created = this.upsertNode({
      parentId: input.parentId.trim(),
      nodeKind: 'model',
      title,
      causalRole: normalizeRole(input.causalRole, 'cause_pos'),
      truthState: 'hypothesis',
      content: `> 来源中转碎片${clip.concept ? `（概念：${clip.concept}）` : ''}\n\n${clip.text}`,
    });
    this.db.delete(modelTreeClipsTable).where(drizzle.eq(modelTreeClipsTable.id, clip.id)).run();
    return created;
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

    // 指定根节点时只导入它的子树。否则从前八个根节点开始，按原有顺序逐层复制。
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


    const defaultTitle = rootDoc?.title ? `知识库导入 · ${rootDoc.title}` : '知识库结构导入预览';
    const baseTitle = input?.treeTitle?.trim() || defaultTitle;
    const now = Date.now();
    const treeId = nextModelTreeId('mt');
    const existingTrees = this.db
      .select({ id: modelTreeNodesTable.id })
      .from(modelTreeNodesTable)
      .where(drizzle.eq(modelTreeNodesTable.nodeKind, 'tree'))
      .all();
    const treeRow: typeof modelTreeNodesTable.$inferInsert = {
      id: treeId, treeId: '', parentId: '', nodeKind: 'tree', title: baseTitle.slice(0, 80),
      causalRole: 'root', truthState: 'hypothesis',
      content: `从现有知识库只读复制导入（共 ${String(selected.length)} 个节点），原知识库数据完全未受影响。`,
      collapsed: 0, sortOrder: existingTrees.length, extJson: '{}', createdAt: now, updatedAt: now,
    };
    this.db.insert(modelTreeNodesTable).values(treeRow).run();

    const rootHubId = nextModelTreeId('mt');
    this.db.insert(modelTreeNodesTable).values({
      id: rootHubId, treeId, parentId: treeId, nodeKind: 'model', title: baseTitle.slice(0, 80),
      causalRole: 'root', truthState: 'hypothesis', content: treeRow.content,
      collapsed: 0, sortOrder: 0, extJson: '{}', createdAt: now + 1, updatedAt: now + 1,
    }).run();

    const idMap = new Map<string, string>();
    for (const kbNode of selected) idMap.set(kbNode.id, nextModelTreeId('mt'));
    let idx = 0;
    for (const kbNode of selected) {
      idx += 1;
      const mappedId = idMap.get(kbNode.id)!;
      const mappedParent = idMap.get(kbNode.parentId) ?? rootHubId;
      const role: ModelTreeCausalRole = kbNode.nodeType === 'constraint' ? 'axiom' : 'cause_pos';
      const truth: ModelTreeTruthState = kbNode.mandatory ? 'axiom' : 'hypothesis';
      this.db.insert(modelTreeNodesTable).values({
        id: mappedId, treeId, parentId: mappedParent, nodeKind: 'model',
        title: kbNode.title.slice(0, 80), causalRole: role, truthState: truth,
        content: kbNode.summary, collapsed: idx > 8 ? 1 : 0, sortOrder: idx,
        extJson: JSON.stringify({ sourceKbId: kbNode.id }), createdAt: now + idx + 1, updatedAt: now + idx + 1,
      }).run();
    }
    return { tree: toNodeRecord(treeRow as typeof modelTreeNodesTable.$inferSelect), importedCount: selected.length };
  }
}
