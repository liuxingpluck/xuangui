/**
 * 玄圭AI 独立「模型树（Model Tree）」插件 HTTP 路由模块（归属 `ch_web_api` 插件目录）：
 * 1. 快照与节点 CRUD：`GET /api/model-tree/snapshot`、`POST /api/model-tree/nodes`、`DELETE /api/model-tree/nodes/:id`；
 * 2. 中转台碎片管理与一键提炼：`POST /api/model-tree/clips`、`DELETE /api/model-tree/clips/:id`；
 * 3. 只读知识库桥接：`POST /api/model-tree/import-kb`（零侵入现有知识库）。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type { ModelTreeCausalRole, ModelTreeNodeKind, ModelTreeTruthState } from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

/** 简洁读取模型树请求体可选字符串参数。 */
function optStr(
  body: Record<string, unknown>, keys: readonly string[], label: string, maxLength: number,
  extra?: { readonly trimNonEmpty?: boolean; readonly nullAsEmpty?: boolean },
): string | undefined {
  return httpCore.readOptionalBodyString({ body, keys, label, maxLength, ...extra });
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
    (err) => httpCore.mapPluginRouteError({ err, fallbackMessage, extraBadRequestHints: ['必须指定', '不能挂载'] }),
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

  // 3. 级联删除模型节点或整棵树
  app.delete('/api/model-tree/nodes/:id', mtRoute('删除模型树节点失败', async (req, reply) => {
    const id = httpCore.readParam(req, 'id');
    if (id.length === 0) { await httpCore.fail(reply, 400, '节点 id 不能为空'); return; }
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'deleteNode', args: [{ id }], reason: '删' });
    await reply.code(200).send({ ok: true, ...res });
  }));

  // 4. 中转台碎片新增或一键提炼升格为模型节点
  app.post('/api/model-tree/clips', mtRoute('操作中转台碎片失败', async (req, reply) => {
    if (!recordUtils.isPlainObject(req.body)) { await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return; }
    const b = req.body;
    const tne = { trimNonEmpty: true };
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
    const arg = {
      treeId: optStr(b, ['treeId', 'tree_id'], 'treeId', 80, tne) ?? '',
      text: optStr(b, ['text'], 'text', 4000) ?? '', concept: optStr(b, ['concept'], 'concept', 60),
    };
    const clip = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'addClip', args: [arg], reason: '写入碎片' });
    await reply.code(201).send({ ok: true, clip });
  }));

  app.delete('/api/model-tree/clips/:id', mtRoute('删除中转碎片失败', async (req, reply) => {
    const id = httpCore.readParam(req, 'id');
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'modelTree', fn: 'deleteClip', args: [{ id }], reason: '删' });
    await reply.code(200).send({ ok: true, ...res });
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
