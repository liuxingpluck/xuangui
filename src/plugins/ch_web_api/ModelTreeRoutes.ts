/**
 * 玄圭AI 独立「模型树（Model Tree）」插件 HTTP 路由模块（归属 `ch_web_api` 插件目录）：
 * 1. 快照与节点 CRUD：`GET /api/model-tree/snapshot`、`POST /api/model-tree/nodes`、`DELETE /api/model-tree/nodes/:id`；
 * 2. 中转台碎片管理与一键提炼：`POST /api/model-tree/clips`、`DELETE /api/model-tree/clips/:id`；
 * 3. 只读知识库桥接：`POST /api/model-tree/import-kb`（零侵入现有知识库）。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type {
  ModelTreeCausalRole, ModelTreeNodeKind, ModelTreeSubtreePayload, ModelTreeTransferClip, ModelTreeTruthState,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

/** 简洁读取模型树请求体可选字符串参数。 */
function optStr(
  body: Record<string, unknown>, keys: readonly string[], label: string, maxLength: number,
  extra?: { readonly trimNonEmpty?: boolean; readonly nullAsEmpty?: boolean },
): string | undefined {
  return httpCore.readOptionalBodyString({ body, keys, label, maxLength, ...extra });
}

/** 解析并校验可选碎片状态（仅允许 pending / excluded）。 */
function readOptionalClipStatus(rec: Record<string, unknown>): 'pending' | 'excluded' | undefined {
  const raw = optStr(rec, ['status'], 'status', 24, { trimNonEmpty: true });
  if (raw === undefined) return undefined;
  if (raw === 'pending' || raw === 'excluded') return raw;
  throw httpCore.createRouteError({ statusCode: 400, message: '参数 status 必须为 pending 或 excluded' });
}

/** 校验并解析中转台碎片写入入参。 */
function readAddClipInput(rec: Record<string, unknown>, fallbackTreeId: string) {
  const tne = { trimNonEmpty: true };
  return {
    treeId: optStr(rec, ['treeId', 'tree_id'], 'treeId', 80, tne) ?? fallbackTreeId,
    text: optStr(rec, ['text'], 'text', 4000) ?? '',
    concept: optStr(rec, ['concept'], 'concept', 60),
    source: optStr(rec, ['source'], 'source', 200),
    suggestedRole: optStr(
      rec, ['suggestedRole', 'suggested_role'], 'suggestedRole', 24, tne,
    ) as ModelTreeCausalRole | undefined,
    status: readOptionalClipStatus(rec),
    dedupeKey: optStr(rec, ['dedupeKey', 'dedupe_key'], 'dedupeKey', 160, tne),
  };
}

/** 解析本机语舱 AI 只读线程探测地址（仅允许回环地址，默认 127.0.0.1:30095）。 */
function resolveYucangThreadsUrl(): string {
  const override = (process.env.XGAI_YUCANG_THREADS_URL ?? '').trim();
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}(?:\/[^\s]*)?$/u.test(override)) return override;
  return 'http://127.0.0.1:30095/api/v1/threads';
}

/** 在 Fastify 实例上注册全部独立模型树 HTTP 路由。 */
export function registerModelTreeRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const mtRoute = (
    fallbackMessage: string,
    fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
  ) => httpCore.wrapGuardedRoute(
    bus, 'model-tree', 'model_tree_unavailable',
    (err) => httpCore.mapPluginRouteError({
      err, fallbackMessage,
      extraBadRequestHints: ['必须指定', '必须提供', '不能挂载', '不能将节点', '不能移动', '超过上限', '无效', '不能为空'],
    }),
    fn,
  );

  // 1. 拉取模型树目录、节点、中转碎片与统计摘要
  app.get('/api/model-tree/snapshot', mtRoute('读取模型树快照失败', async (req, reply) => {
    const q = recordUtils.toPlainObject(req.query);
    const treeId = typeof q.treeId === 'string' ? q.treeId.trim() : '';
    const snap = bus.CallFn({
      from: 'ch_web_api', plugin: 'modelTree', fn: 'getSnapshot',
      args: [treeId.length > 0 ? { treeId } : undefined], reason: '读取模型树目录、因果节点与中转台碎片快照',
    });
    await reply.code(200).send({ ok: true, ...snap });
  }));

  // 2. 新建或局部更新顶层树/模型节点
  app.post('/api/model-tree/nodes', mtRoute('保存模型树节点失败', async (req, reply) => {
    if (!recordUtils.isPlainObject(req.body)) { await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return; }
    const b = req.body;
    const tne = { trimNonEmpty: true };
    const id = optStr(b, ['id'], 'id', 80, tne);
    const { sortOrder: rawSort } = b;
    let sortOrder: number | undefined;
    if (typeof rawSort === 'number' && Number.isFinite(rawSort)) sortOrder = rawSort;
    const arg = {
      id, treeId: optStr(b, ['treeId', 'tree_id'], 'treeId', 80, tne),
      parentId: optStr(b, ['parentId', 'parent_id'], 'parentId', 80, { nullAsEmpty: true }),
      nodeKind: optStr(b, ['nodeKind', 'node_kind'], 'nodeKind', 16, tne) as ModelTreeNodeKind | undefined,
      title: optStr(b, ['title'], 'title', 120),
      causalRole: optStr(b, ['causalRole', 'causal_role'], 'causalRole', 24, tne) as ModelTreeCausalRole | undefined,
      truthState: optStr(b, ['truthState', 'truth_state'], 'truthState', 24, tne) as ModelTreeTruthState | undefined,
      content: optStr(b, ['content'], 'content', 200_000),
      collapsed: typeof b.collapsed === 'boolean' ? b.collapsed : undefined, sortOrder,
    };
    const node = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'upsertNode', args: [arg], reason: '保存节点' });
    await reply.code(id ? 200 : 201).send({ ok: true, node });
  }));

  // 2.1 防环移动子树（支持同级重排与跨树迁移）
  app.post('/api/model-tree/nodes/move', mtRoute('移动模型树节点失败', async (req, reply) => {
    if (!recordUtils.isPlainObject(req.body)) { await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return; }
    const b = req.body;
    const tne = { trimNonEmpty: true };
    const nodeId = optStr(b, ['nodeId', 'node_id'], 'nodeId', 80, tne) ?? '';
    const targetParentId = optStr(b, ['targetParentId', 'target_parent_id'], 'targetParentId', 80, tne) ?? '';
    if (nodeId.length === 0 || targetParentId.length === 0) {
      await httpCore.fail(reply, 400, 'nodeId 与 targetParentId 不能为空'); return;
    }
    const rawIdx = b.targetIndex ?? b.target_index;
    let targetIndex: number | undefined;
    if (rawIdx !== undefined && rawIdx !== null) {
      if (typeof rawIdx !== 'number' || !Number.isFinite(rawIdx)) {
        await httpCore.fail(reply, 400, '参数 targetIndex 必须为有效数字'); return;
      }
      targetIndex = rawIdx;
    }
    const res = bus.CallFn({
      from: 'ch_web_api', plugin: 'modelTree', fn: 'moveSubtree',
      args: [{ nodeId, targetParentId, ...(targetIndex !== undefined ? { targetIndex } : {}) }],
      reason: '防环移动模型树子树并重排同级顺序',
    });
    await reply.code(200).send({ ok: true, node: res.node, movedCount: res.movedCount });
  }));

  // 2.2 原子深拷贝或剪切粘贴子树
  app.post('/api/model-tree/nodes/paste', mtRoute('粘贴模型树子树失败', async (req, reply) => {
    if (!recordUtils.isPlainObject(req.body)) { await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return; }
    const b = req.body;
    const tne = { trimNonEmpty: true };
    const targetParentId = optStr(b, ['targetParentId', 'target_parent_id'], 'targetParentId', 80, tne) ?? '';
    const rawMode = (optStr(b, ['mode'], 'mode', 16, tne) ?? '').toLowerCase();
    if (targetParentId.length === 0) { await httpCore.fail(reply, 400, 'targetParentId 不能为空'); return; }
    if (rawMode !== 'copy' && rawMode !== 'cut') {
      await httpCore.fail(reply, 400, '参数 mode 必须为 copy 或 cut'); return;
    }
    const sourceNodeId = optStr(b, ['sourceNodeId', 'source_node_id'], 'sourceNodeId', 80, tne);
    const rawIdx = b.targetIndex ?? b.target_index;
    let targetIndex: number | undefined;
    if (rawIdx !== undefined && rawIdx !== null) {
      if (typeof rawIdx !== 'number' || !Number.isFinite(rawIdx)) {
        await httpCore.fail(reply, 400, '参数 targetIndex 必须为有效数字'); return;
      }
      targetIndex = rawIdx;
    }
    let subtree: ModelTreeSubtreePayload | undefined;
    if (b.subtree !== undefined && b.subtree !== null) {
      if (!recordUtils.isPlainObject(b.subtree)) {
        await httpCore.fail(reply, 400, '参数 subtree 必须为对象'); return;
      }
      subtree = b.subtree as unknown as ModelTreeSubtreePayload;
    }
    const res = bus.CallFn({
      from: 'ch_web_api', plugin: 'modelTree', fn: 'pasteSubtree',
      args: [{
        targetParentId, mode: rawMode,
        ...(sourceNodeId !== undefined ? { sourceNodeId } : {}),
        ...(targetIndex !== undefined ? { targetIndex } : {}),
        ...(subtree !== undefined ? { subtree } : {}),
      }],
      reason: '原子深拷贝或剪切粘贴模型树子树',
    });
    await reply.code(200).send({ ok: true, node: res.node, pastedCount: res.pastedCount });
  }));

  // 3. 级联删除模型节点或整棵树
  app.delete('/api/model-tree/nodes/:id', mtRoute('删除模型树节点失败', async (req, reply) => {
    const id = httpCore.readParam(req, 'id');
    if (id.length === 0) { await httpCore.fail(reply, 400, '节点 id 不能为空'); return; }
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'deleteNode', args: [{ id }], reason: '删' });
    await reply.code(200).send({ ok: true, ...res });
  }));

  // 4. 中转台碎片新增、批量收集、局部修订或一键提炼升格为模型节点
  app.post('/api/model-tree/clips', mtRoute('操作中转台碎片失败', async (req, reply) => {
    if (!recordUtils.isPlainObject(req.body)) { await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return; }
    const b = req.body;
    const tne = { trimNonEmpty: true };
    const patchClipId = optStr(b, ['patchClipId', 'patch_clip_id'], 'patchClipId', 80, tne);
    if (patchClipId !== undefined) {
      const status = readOptionalClipStatus(b);
      const role = optStr(
        b, ['suggestedRole', 'suggested_role'], 'suggestedRole', 24, tne,
      ) as ModelTreeCausalRole | undefined;
      const clip = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'patchClip',
        args: [{
          id: patchClipId,
          concept: optStr(b, ['concept'], 'concept', 60),
          text: optStr(b, ['text'], 'text', 4000),
          source: optStr(b, ['source'], 'source', 200),
          suggestedRole: role,
          status,
        }],
        reason: '修订中转台拼图碎片',
      });
      await reply.code(200).send({ ok: true, clip });
      return;
    }

    const promoteClipId = optStr(b, ['promoteClipId', 'clipId'], 'clipId', 80, tne);
    if (promoteClipId !== undefined) {
      const parentId = optStr(b, ['parentId', 'parent_id'], 'parentId', 80, tne) ?? '';
      if (parentId.length === 0) { await httpCore.fail(reply, 400, '提炼入树必须指定 parentId'); return; }
      const role = optStr(b, ['causalRole', 'causal_role'], 'causalRole', 24, tne) as ModelTreeCausalRole | undefined;
      const arg = { clipId: promoteClipId, parentId, title: optStr(b, ['title'], 'title', 120, tne), causalRole: role };
      const node = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'promoteClipToNode', args: [arg], reason: '碎片提炼入树',
      });
      await reply.code(201).send({ ok: true, node });
      return;
    }

    if (Array.isArray(b.clips)) {
      const fallbackTreeId = optStr(b, ['treeId', 'tree_id'], 'treeId', 80, tne) ?? '';
      const clips: ModelTreeTransferClip[] = [];
      for (const rawItem of b.clips) {
        if (!recordUtils.isPlainObject(rawItem)) {
          await httpCore.fail(reply, 400, '参数 clips 内每一项必须为对象');
          return;
        }
        const itemArg = readAddClipInput(rawItem, fallbackTreeId);
        const clip = bus.CallFn({
          from: 'ch_web_api', plugin: 'modelTree', fn: 'addClip', args: [itemArg], reason: '批量写入拼图碎片',
        });
        clips.push(clip);
      }
      await reply.code(201).send({ ok: true, clips });
      return;
    }

    const arg = readAddClipInput(b, '');
    const clip = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'addClip', args: [arg], reason: '写入碎片' });
    await reply.code(201).send({ ok: true, clip });
  }));

  app.delete('/api/model-tree/clips/:id', mtRoute('删除中转碎片失败', async (req, reply) => {
    const id = httpCore.readParam(req, 'id');
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'deleteClip', args: [{ id }], reason: '删' });
    await reply.code(200).send({ ok: true, ...res });
  }));

  // 4.1 本机语舱 AI 已打开对话线程只读桥接探测
  app.get('/api/model-tree/yucang-opened', mtRoute('探测语舱 AI 对话线程失败', async (_req, reply) => {
    const url = resolveYucangThreadsUrl();
    try {
      const resp = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(1_500) });
      if (!resp.ok) {
        await reply.code(200).send({ ok: true, reachable: false, threads: [] });
        return;
      }
      const data: unknown = await resp.json();
      let threads: unknown[] = [];
      if (Array.isArray(data)) {
        threads = data;
      } else if (recordUtils.isPlainObject(data)) {
        if (Array.isArray(data.threads)) threads = data.threads;
        else if (Array.isArray(data.items)) threads = data.items;
        else if (Array.isArray(data.data)) threads = data.data;
      }
      await reply.code(200).send({ ok: true, reachable: true, threads });
    } catch {
      await reply.code(200).send({ ok: true, reachable: false, threads: [] });
    }
  }));

  // 5. 从现有知识库只读复制导入预览树（零修改原知识库）
  app.post('/api/model-tree/import-kb', mtRoute('从知识库导入模型树失败', async (req, reply) => {
    const b = recordUtils.toPlainObject(req.body);
    const tne = { trimNonEmpty: true };
    let maxNodes: number | undefined;
    if (typeof b.maxNodes === 'number' && Number.isFinite(b.maxNodes)) maxNodes = b.maxNodes;
    const arg = {
      parentKbId: optStr(b, ['parentKbId', 'parent_kb_id'], 'parentKbId', 80, tne),
      treeTitle: optStr(b, ['treeTitle', 'tree_title'], 'treeTitle', 100, tne), maxNodes,
    };
    const res = bus.CallFn({
      from: 'ch_web_api', plugin: 'modelTree', fn: 'importFromKnowledgeBase', args: [arg], reason: '从知识库导入预览树',
    });
    await reply.code(201).send({ ok: true, ...res });
  }));
}
