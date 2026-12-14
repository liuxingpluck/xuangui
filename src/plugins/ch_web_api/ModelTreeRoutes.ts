/**
 * 玄圭AI 独立「模型树（Model Tree）」插件 HTTP 路由模块（归属 `ch_web_api` 插件目录）：
 * 1. 快照与节点 CRUD：`GET /api/model-tree/snapshot`、`POST /api/model-tree/nodes`、`DELETE /api/model-tree/nodes/:id`；
 * 2. 中转台碎片管理与一键提炼：`POST /api/model-tree/clips`、`DELETE /api/model-tree/clips/:id`；
 * 3. 只读知识库桥接：`POST /api/model-tree/import-kb`（零侵入现有知识库）；
 * 4. 安全边界：所有接口均经 `assertSessionRequestAuthorized` 严格鉴权，且经 `guardPluginRoute` 校验 `model-tree` 在线。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`HttpCore.ts`、`model-tree/Index.ts`、`utils/RecordUtils.ts`。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type { ModelTreeCausalRole, ModelTreeNodeKind, ModelTreeTruthState } from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

/** 统一将模型树业务或参数异常映射为标准 HTTP 状态码与 JSON 错误体。 */
async function replyModelTreeError(reply: FastifyReply, err: unknown, fallbackMessage: string): Promise<void> {
  const mapped = httpCore.mapPluginRouteError({
    err, fallbackMessage, extraBadRequestHints: ['必须指定', '不能挂载'],
  });
  await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
}


/** 在 Fastify 实例上注册全部独立模型树 HTTP 路由。 */
export function registerModelTreeRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const guard = (req: FastifyRequest, reply: FastifyReply) => (
    httpCore.guardPluginRoute({
      bus, req, reply, pluginName: 'model-tree', unavailableError: 'model_tree_unavailable',
    })
  );


  // 1. 拉取模型树目录、节点、中转碎片与统计摘要
  app.get('/api/model-tree/snapshot', async (req, reply) => {
    if (!await guard(req, reply)) return;
    try {
      const q = recordUtils.toPlainObject(req.query);
      const treeId = typeof q.treeId === 'string' ? q.treeId.trim() : '';
      const snap = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'getSnapshot',
        args: [treeId.length > 0 ? { treeId } : undefined],
        reason: '读取模型树目录、因果节点与中转台碎片快照',
      });
      await reply.code(200).send({ ok: true, ...snap });
    } catch (err) {
      await replyModelTreeError(reply, err, '读取模型树快照失败');
    }
  });


  // 2. 新建或局部更新顶层树/模型节点
  app.post('/api/model-tree/nodes', async (req, reply) => {
    if (!await guard(req, reply)) return;
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    try {
      const id = httpCore.readOptionalBodyString({
        body, keys: ['id'], label: 'id', maxLength: 80, trimNonEmpty: true,
      });
      const treeId = httpCore.readOptionalBodyString({
        body, keys: ['treeId', 'tree_id'], label: 'treeId', maxLength: 80, trimNonEmpty: true,
      });
      const parentId = httpCore.readOptionalBodyString({
        body, keys: ['parentId', 'parent_id'], label: 'parentId', maxLength: 80, nullAsEmpty: true,
      });
      const nodeKind = httpCore.readOptionalBodyString({
        body, keys: ['nodeKind', 'node_kind'], label: 'nodeKind', maxLength: 16, trimNonEmpty: true,
      }) as ModelTreeNodeKind | undefined;
      const title = httpCore.readOptionalBodyString({ body, keys: ['title'], label: 'title', maxLength: 120 });
      const causalRole = httpCore.readOptionalBodyString({
        body, keys: ['causalRole', 'causal_role'], label: 'causalRole', maxLength: 24, trimNonEmpty: true,
      }) as ModelTreeCausalRole | undefined;
      const truthState = httpCore.readOptionalBodyString({
        body, keys: ['truthState', 'truth_state'], label: 'truthState', maxLength: 24, trimNonEmpty: true,
      }) as ModelTreeTruthState | undefined;
      const content = httpCore.readOptionalBodyString({
        body, keys: ['content'], label: 'content', maxLength: 200_000,
      });
      const collapsed = typeof body.collapsed === 'boolean' ? body.collapsed : undefined;
      const { sortOrder: rawValue } = body;
      const sortOrder = typeof rawValue === 'number' && Number.isFinite(rawValue) ? rawValue : undefined;

      const node = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'upsertNode',
        args: [{ id, treeId, parentId, nodeKind, title, causalRole, truthState, content, collapsed, sortOrder }],
        reason: '保存或更新模型树因果节点',
      });
      await reply.code(id ? 200 : 201).send({ ok: true, node });
    } catch (err) {
      await replyModelTreeError(reply, err, '保存模型树节点失败');
    }
  });


  // 3. 级联删除模型节点或整棵树
  app.delete('/api/model-tree/nodes/:id', async (req, reply) => {
    if (!await guard(req, reply)) return;
    const params = recordUtils.toPlainObject(req.params);
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    if (id.length === 0) {
      await reply.code(400).send({ ok: false, error: '节点 id 不能为空' });
      return;
    }
    try {
      const res = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'deleteNode', args: [{ id }],
        reason: '级联删除模型树节点或整棵模型树',
      });
      await reply.code(200).send({ ok: true, ...res });
    } catch (err) {
      await replyModelTreeError(reply, err, '删除模型树节点失败');
    }
  });


  // 4. 中转台碎片新增或一键提炼升格为模型节点
  app.post('/api/model-tree/clips', async (req, reply) => {
    if (!await guard(req, reply)) return;
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    try {
      const promoteClipId = httpCore.readOptionalBodyString({
        body, keys: ['promoteClipId', 'clipId'], label: 'clipId', maxLength: 80, trimNonEmpty: true,
      });
      if (promoteClipId !== undefined) {
        const parentId = httpCore.readOptionalBodyString({
          body, keys: ['parentId', 'parent_id'], label: 'parentId', maxLength: 80, trimNonEmpty: true,
        }) ?? '';
        if (parentId.length === 0) {
          await reply.code(400).send({ ok: false, error: '提炼入树必须指定 parentId' });
          return;
        }
        const title = httpCore.readOptionalBodyString({
          body, keys: ['title'], label: 'title', maxLength: 120, trimNonEmpty: true,
        });
        const causalRole = httpCore.readOptionalBodyString({
          body, keys: ['causalRole', 'causal_role'], label: 'causalRole', maxLength: 24, trimNonEmpty: true,
        }) as ModelTreeCausalRole | undefined;
        const node = bus.CallFn({
          from: 'ch_web_api', plugin: 'modelTree', fn: 'promoteClipToNode',
          args: [{ clipId: promoteClipId, parentId, title, causalRole }],
          reason: '将中转台碎片一键提炼为模型树子因节点',
        });
        await reply.code(201).send({ ok: true, node });
        return;
      }

      const treeId = httpCore.readOptionalBodyString({
        body, keys: ['treeId', 'tree_id'], label: 'treeId', maxLength: 80, trimNonEmpty: true,
      }) ?? '';
      const text = httpCore.readOptionalBodyString({ body, keys: ['text'], label: 'text', maxLength: 4000 }) ?? '';
      const concept = httpCore.readOptionalBodyString({
        body, keys: ['concept'], label: 'concept', maxLength: 60,
      });
      const clip = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'addClip', args: [{ treeId, text, concept }],
        reason: '向模型树中转台写入经典句子或概念碎片',
      });
      await reply.code(201).send({ ok: true, clip });
    } catch (err) {
      await replyModelTreeError(reply, err, '操作中转台碎片失败');
    }
  });

  app.delete('/api/model-tree/clips/:id', async (req, reply) => {
    if (!await guard(req, reply)) return;
    const params = recordUtils.toPlainObject(req.params);
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    try {
      const res = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'deleteClip', args: [{ id }],
        reason: '删除模型树中转台碎片',
      });
      await reply.code(200).send({ ok: true, ...res });
    } catch (err) {
      await replyModelTreeError(reply, err, '删除中转碎片失败');
    }
  });


  // 5. 从现有知识库只读复制导入预览树（零修改原知识库）
  app.post('/api/model-tree/import-kb', async (req, reply) => {
    if (!await guard(req, reply)) return;
    const body = recordUtils.isPlainObject(req.body) ? recordUtils.toPlainObject(req.body) : {};
    try {
      const parentKbId = httpCore.readOptionalBodyString({
        body, keys: ['parentKbId', 'parent_kb_id'], label: 'parentKbId', maxLength: 80, trimNonEmpty: true,
      });
      const treeTitle = httpCore.readOptionalBodyString({
        body, keys: ['treeTitle', 'tree_title'], label: 'treeTitle', maxLength: 100, trimNonEmpty: true,
      });
      const { maxNodes: rawValue } = body;
      const maxNodes = typeof rawValue === 'number' && Number.isFinite(rawValue) ? rawValue : undefined;
      const res = bus.CallFn({
        from: 'ch_web_api', plugin: 'modelTree', fn: 'importFromKnowledgeBase',
        args: [{ parentKbId, treeTitle, maxNodes }],
        reason: '从现有知识库只读复制导入一棵预览模型树',
      });
      await reply.code(201).send({ ok: true, ...res });
    } catch (err) {
      await replyModelTreeError(reply, err, '从知识库导入模型树失败');
    }
  });
}
