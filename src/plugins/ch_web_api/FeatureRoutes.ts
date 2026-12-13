/**
 * 积木 AI HTTP 渠道知识库、思考图、定时任务、实时语音决策与飞书控制路由（归属 `ch_web_api` 插件目录）：
 * 1. 层次化知识库与 Obsidian Vault 同步 REST API（`/api/kb/*`）及思考图 API（`/api/thinking-graph/*`）；
 * 2. 后台定时扫描任务 CRUD 与立即试跑 API（`/api/scheduler/jobs*`）；
 * 3. 实时语音流式识别 WebSocket（`/api/voice/stream`）与单句意图决策（`/api/decision/evaluate`）；
 * 4. 飞书多应用连接状态、重连与主动发送接口（`/api/feishu/*`）；
 * 5. 核心导出：`registerFeatureRoutes`。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`HttpCore.ts`、`decision/Index.ts`、`utils/RecordUtils.ts`。
 */
import * as fastifyWebsocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import type {
  FeishuReconnectInput,
  FeishuSendCardInput,
  FeishuSendFileInput,
  KnowledgeBatchImportItem,
  ThinkingNodeType,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as voiceAsrHelper from '../decision/Index.ts';
import * as httpCore from './HttpCore.ts';

//==========================================================
//  0. 常量、白名单与公共路由辅助
//==========================================================

/** 语音流在 hold 等待期间累计未提交转写文本的最大字符上限。 */
const MAX_PENDING_TRANSCRIPT_CHARS = 800;

/** 允许的思考图节点语义类别白名单映射表。 */
const NODE_TYPE_MAP = new Map<string, ThinkingNodeType>([
  ['topic', 'topic'], ['constraint', 'constraint'], ['execution', 'execution'],
  ['knowledge', 'knowledge'], ['tool', 'tool'],
]);
/** 允许的思考检查台账用途类别白名单映射表。 */
const USAGE_KIND_MAP = new Map<string, 'knowledge' | 'tool' | 'constraint'>([
  ['knowledge', 'knowledge'], ['tool', 'tool'], ['constraint', 'constraint'],
]);

/** 受控 WebSocket 连接最小接口契约。 */
interface VoiceWsSocket {
  readonly readyState: number;                                                     /** 套接字就绪状态码 */
  readonly send: (data: string) => void;                                           /** 发送文本帧 */
  readonly close: (code?: number, reason?: string) => void;                        /** 关闭连接 */
  readonly on: (event: string, listener: (...args: unknown[]) => void) => void;    /** 注册事件监听 */
}

/** 从记录中读取可选字符串数组或有限数字字段。 */
function readOptStrArray(record: Record<string, unknown>, key: string): readonly string[] | undefined {
  const raw = record[key];
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : undefined;
}

/** 从记录中读取可选有限数字字段。 */
function readOptFiniteNum(record: Record<string, unknown>, key: string): number | undefined {
  const raw = record[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** 读取定时任务可选正整数分钟数字段（非法抛 400）。 */
function readOptIntervalMinutes(
  body: Record<string, unknown>, keys: readonly string[], label: string,
): number | undefined {
  for (const key of keys) {
    const rawVal = body[key];
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal !== 'number' || !Number.isInteger(rawVal) || rawVal < 1) {
      throw httpCore.createRouteError({ statusCode: 400, message: `参数 ${label} 必须为不小于 1 的整数` });
    }
    return rawVal;
  }
  return undefined;
}

/** 向 WebSocket 客户端安全发送 JSON 消息（仅在连接打开时发送）。 */
function sendWsJson(socket: VoiceWsSocket, payload: Record<string, unknown>): void {
  if (socket.readyState !== 1) return;
  try { socket.send(JSON.stringify(payload)); } catch { /* 忽略断连异常 */ }
}

/** 统一将知识库插件异常映射为 HTTP 400/404/500 JSON 错误响应。 */
async function replyKbError(reply: FastifyReply, err: unknown, fallbackMessage: string): Promise<void> {
  const mapped = httpCore.mapPluginRouteError({ err, fallbackMessage });
  await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
}

/** 将内部知识节点转换为兼容 `/api/knowledge/*` 协议的精简文档对象。 */
function toCompatKbDoc(item: {
  readonly id: string;                                                /** 文档唯一 ID */
  readonly title: string;                                             /** 文档标题 */
  readonly content?: string;                                          /** 可选文档完整正文 */
  readonly summary: string;                                           /** 文档摘要或正文回退 */
  readonly tags: readonly string[];                                   /** 标签数组 */
  readonly updatedAt: number;                                         /** 更新时间戳 */
}): Record<string, unknown> {
  return {
    id: item.id, title: item.title, content: item.content ?? item.summary,
    tags: item.tags, updatedAt: item.updatedAt,
  };
}

/** 统一校验飞书插件在线状态（不在线回复 503）。 */
async function guardFeishuOnline(bus: Bus, req: FastifyRequest, reply: FastifyReply, reason: string): Promise<boolean> {
  httpCore.assertSessionRequestAuthorized({ bus, req });
  if (!httpCore.isPluginOnline({ bus, pluginName: 'ch_feishu', reason })) {
    await reply.code(503).send({ ok: false, error: '飞书渠道插件未启用或不在线' });
    return false;
  }
  return true;
}

/** 注册知识库、思考图、定时任务、实时语音决策与飞书控制全部路由。 */
export function registerFeatureRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;

  //==========================================================
  //  1. 层次化知识库与 Obsidian Vault 路由（/api/kb/*）
  //==========================================================
  app.get('/api/kb/docs', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const q = recordUtils.toPlainObject(req.query);
    let parentId: string | undefined;
    if (Object.hasOwn(q, 'parentId') && typeof q.parentId === 'string') parentId = q.parentId.trim();
    try {
      const result = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'listKnowledgeDocs',
        args: [{
          botId: recordUtils.readOptionalText({ record: q, key: 'botId', trim: true }),
          parentId,
          category: recordUtils.readOptionalText({ record: q, key: 'category', trim: true }),
          tag: recordUtils.readOptionalText({ record: q, key: 'tag', trim: true }),
          q: recordUtils.readOptionalText({ record: q, key: 'q', trim: true }),
        }],
        reason: 'HTTP 接口多条件检索层次化知识库文档列表',
      });
      await reply.code(200).send({ ok: true, ...result });
    } catch (err) {
      await replyKbError(reply, err, '检索知识库文档列表失败');
    }
  });

  app.get('/api/kb/docs/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (id.length === 0) { await reply.code(400).send({ ok: false, error: 'id 不能为空' }); return; }
    try {
      const found = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'getKnowledgeDoc', args: [{ id }],
        reason: 'HTTP 接口读取单条知识库文档及下级子文档',
      });
      if (found === undefined) { await reply.code(404).send({ ok: false, error: 'kb_doc_not_found' }); return; }
      await reply.code(200).send({ ok: true, item: found.item, children: found.children });
    } catch (err) {
      await replyKbError(reply, err, '读取知识库文档详情失败');
    }
  });

  app.post('/api/kb/docs', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const botId = recordUtils.readStringField({ record: body, keys: ['botId'] }) || 'xiaohe';
    const docId = recordUtils.readOptionalText({ record: body, key: 'id', trim: true });
    const title = recordUtils.readStringField({ record: body, keys: ['title'] });
    if (docId === undefined && title.length === 0) {
      await reply.code(400).send({ ok: false, error: '新建知识文档时 title 不能为空' }); return;
    }
    let nodeType: ThinkingNodeType | undefined;
    if (typeof body.nodeType === 'string') nodeType = NODE_TYPE_MAP.get(body.nodeType.trim().toLowerCase());
    try {
      const item = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'upsertKnowledgeDoc',
        args: [{
          id: docId, botId, title, nodeType,
          parentId: recordUtils.readOptionalText({ record: body, key: 'parentId', allowEmpty: true, trim: true }),
          category: recordUtils.readOptionalText({ record: body, key: 'category', allowEmpty: true, trim: true }),
          content: recordUtils.readOptionalText({ record: body, key: 'content', allowEmpty: true, trim: false }),
          summary: recordUtils.readOptionalText({ record: body, key: 'summary', allowEmpty: true, trim: false }),
          mandatory: typeof body.mandatory === 'boolean' ? body.mandatory : undefined,
          sortOrder: readOptFiniteNum(body, 'sortOrder'),
          tags: readOptStrArray(body, 'tags'),
          links: readOptStrArray(body, 'links'),
          sourceUrl: recordUtils.readOptionalText({ record: body, key: 'sourceUrl', allowEmpty: true, trim: true }),
          actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
          sessionId: recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }),
        }],
        reason: 'HTTP 接口写入知识库文档并镜像同步 Obsidian Markdown 仓库',
      });
      await reply.code(200).send({ ok: true, item });
    } catch (err) {
      await replyKbError(reply, err, '保存知识库文档失败');
    }
  });

  app.post('/api/kb/import', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    if (!Array.isArray(body.items)) { await reply.code(400).send({ ok: false, error: '参数 items 必须为数组' }); return; }
    try {
      const outcome = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'batchImportKnowledge',
        args: [{
          botId: recordUtils.readOptionalText({ record: body, key: 'botId', trim: true }),
          actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
          items: body.items as KnowledgeBatchImportItem[],
        }],
        reason: 'HTTP 接口批量幂等导入树形知识库并同步磁盘 Vault',
      });
      await reply.code(200).send(outcome);
    } catch (err) {
      await replyKbError(reply, err, '批量导入知识库失败');
    }
  });

  app.post('/api/kb/sync-disk', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && req.body !== null && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const bodyRec = recordUtils.toPlainObject(req.body);
    const queryRec = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readOptionalText({ record: bodyRec, key: 'botId', trim: true })
      ?? recordUtils.readOptionalText({ record: queryRec, key: 'botId', trim: true });
    try {
      const syncRes = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'syncKnowledgeDiskVault', args: [{ botId }],
        reason: 'HTTP 接口手动触发原生 Obsidian 文件夹全量磁盘同步',
      });
      await reply.code(200).send(syncRes);
    } catch (err) {
      await replyKbError(reply, err, '同步知识库磁盘仓库失败');
    }
  });

  app.delete('/api/kb/docs/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (id.length === 0) { await reply.code(400).send({ ok: false, error: 'id 不能为空' }); return; }
    try {
      const outcome = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'deleteThinkingNode', args: [{ nodeId: id }],
        reason: 'HTTP 接口级联删除知识库文档、子树与对应磁盘 Markdown 文件',
      });
      if (outcome.deletedIds.length === 0) {
        await reply.code(404).send({ ok: false, error: 'kb_doc_not_found' });
        return;
      }
      await reply.code(200).send({ ok: true, deletedIds: outcome.deletedIds });
    } catch (err) {
      await replyKbError(reply, err, '删除知识库文档失败');
    }
  });

  // 1.1 外部程序兼容知识库检索与乐观锁写回路由（/api/knowledge/search、/api/knowledge/docs*，供语舱 AI jmbots-kb 直连）
  app.get('/api/knowledge/search', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const q = recordUtils.toPlainObject(req.query);
    const rawLimit = Number(q.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 8;
    const includeMemoryRaw = recordUtils.readOptionalText({ record: q, key: 'includeMemory', trim: true }) ?? '0';
    const allowInternalNodes = includeMemoryRaw === '1' || includeMemoryRaw.toLowerCase() === 'true';
    try {
      const result = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'listKnowledgeDocs',
        args: [{
          botId: recordUtils.readOptionalText({ record: q, key: 'botId', trim: true }) ?? 'all',
          q: recordUtils.readOptionalText({ record: q, key: 'q', trim: true }),
        }],
        reason: '兼容知识库检索接口：按关键词检索公开知识文档列表',
      });
      let safeItems = result.items;
      if (!allowInternalNodes) {
        safeItems = result.items.filter((item) => item.nodeType === 'knowledge' || item.id.startsWith('wbfix-'));
      }
      const hits = safeItems.slice(0, limit).map((item) => ({
        id: item.id, title: item.title, snippet: item.summary,
        summary: item.summary, tags: item.tags, updatedAt: item.updatedAt,
      }));
      await reply.code(200).send({ ok: true, hits, total: safeItems.length });
    } catch (err) {
      await replyKbError(reply, err, '知识库检索失败');
    }
  });

  app.get('/api/knowledge/docs/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (id.length === 0) { await reply.code(400).send({ ok: false, error: 'id 不能为空' }); return; }
    try {
      const found = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'getKnowledgeDoc', args: [{ id }],
        reason: '兼容知识库接口：读取单篇知识文档详情',
      });
      if (found === undefined) { await reply.code(404).send({ ok: false, error: 'kb_doc_not_found' }); return; }
      const item = found.item;
      await reply.code(200).send({ ok: true, doc: toCompatKbDoc(item) });
    } catch (err) {
      await replyKbError(reply, err, '读取知识库文档失败');
    }
  });

  app.post('/api/knowledge/docs', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const id = recordUtils.readOptionalText({ record: body, key: 'id', trim: true });
    const title = recordUtils.readStringField({ record: body, keys: ['title'] });
    if (title.length === 0) { await reply.code(400).send({ ok: false, error: 'title 不能为空' }); return; }
    try {
      if (id !== undefined && id.length > 0) {
        const existing = bus.CallFn({
          from: 'ch_web_api', plugin: 'decision', fn: 'getKnowledgeDoc', args: [{ id }],
          reason: '兼容知识库写入前检测确定性 ID 是否已存在',
        });
        if (existing !== undefined) {
          await reply.code(409).send({ ok: false, error: 'doc_exists', doc: toCompatKbDoc(existing.item) });
          return;
        }
      }
      const saved = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'upsertKnowledgeDoc',
        args: [{
          id, botId: recordUtils.readStringField({ record: body, keys: ['botId'] }) || 'shared_kb',
          title, content: recordUtils.readOptionalText({ record: body, key: 'content', allowEmpty: true, trim: false }),
          tags: readOptStrArray(body, 'tags'),
          category: recordUtils.readOptionalText({ record: body, key: 'category', trim: true }),
        }],
        reason: '兼容知识库接口：新建知识文档并同步 Obsidian 磁盘仓库',
      });
      await reply.code(200).send({ ok: true, doc: toCompatKbDoc(saved) });
    } catch (err) {
      await replyKbError(reply, err, '创建知识库文档失败');
    }
  });

  app.put('/api/knowledge/docs/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (id.length === 0 || !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: 'id 与 JSON 请求体均不能为空' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    try {
      const existing = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'getKnowledgeDoc', args: [{ id }],
        reason: '兼容知识库更新前读取现有文档以校验乐观锁时间戳',
      });
      if (existing === undefined) { await reply.code(404).send({ ok: false, error: 'kb_doc_not_found' }); return; }
      const baseUpdatedAt = readOptFiniteNum(body, 'baseUpdatedAt');
      if (baseUpdatedAt !== undefined && baseUpdatedAt !== existing.item.updatedAt) {
        await reply.code(409).send({ ok: false, error: 'version_conflict', doc: toCompatKbDoc(existing.item) });
        return;
      }
      const saved = bus.CallFn({
        from: 'ch_web_api', plugin: 'decision', fn: 'upsertKnowledgeDoc',
        args: [{
          id, botId: existing.item.botId,
          title: recordUtils.readOptionalText({ record: body, key: 'title', trim: true }) ?? existing.item.title,
          content: recordUtils.readOptionalText({ record: body, key: 'content', allowEmpty: true, trim: false }),
          tags: readOptStrArray(body, 'tags'),
        }],
        reason: '兼容知识库接口：通过乐观锁更新文档内容与标签',
      });
      await reply.code(200).send({ ok: true, doc: toCompatKbDoc(saved) });
    } catch (err) {
      await replyKbError(reply, err, '更新知识库文档失败');
    }
  });

  //==========================================================
  //  2. 思考图接口路由（/api/thinking-graph*）
  //==========================================================
  app.get('/api/thinking-graph', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const botId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.query), keys: ['botId'] });
    if (botId.length === 0) { await reply.code(400).send({ ok: false, error: 'botId 不能为空' }); return; }
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'decision', fn: 'getThinkingGraph', args: [{ botId }],
      reason: 'HTTP 接口读取机器人思考图主题、知识双链与检查台账',
    });
    await reply.code(200).send({ ok: true, ...result });
  });

  app.post('/api/thinking-graph/nodes', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const botId = recordUtils.readStringField({ record: body, keys: ['botId'] });
    const title = recordUtils.readStringField({ record: body, keys: ['title'] });
    const nodeId = recordUtils.readOptionalText({ record: body, key: 'id', trim: true });
    if (botId.length === 0) { await reply.code(400).send({ ok: false, error: 'botId 不能为空' }); return; }
    if (nodeId === undefined && title.length === 0) {
      await reply.code(400).send({ ok: false, error: '新建思考节点时 title 不能为空' }); return;
    }
    let nodeType: ThinkingNodeType | undefined;
    if (typeof body.nodeType === 'string') nodeType = NODE_TYPE_MAP.get(body.nodeType.trim().toLowerCase());
    const saved = bus.CallFn({
      from: 'ch_web_api', plugin: 'decision', fn: 'upsertThinkingNode',
      args: [{
        id: nodeId, botId, title, nodeType,
        parentId: recordUtils.readOptionalText({ record: body, key: 'parentId', allowEmpty: true, trim: true }),
        category: recordUtils.readOptionalText({ record: body, key: 'category', allowEmpty: true, trim: true }),
        summary: recordUtils.readOptionalText({ record: body, key: 'summary', allowEmpty: true, trim: true }),
        mandatory: typeof body.mandatory === 'boolean' ? body.mandatory : undefined,
        sortOrder: readOptFiniteNum(body, 'sortOrder'),
        sessionIds: readOptStrArray(body, 'sessionIds'),
        linkSessionId: recordUtils.readOptionalText({ record: body, key: 'linkSessionId', trim: true }),
        unlinkSessionId: recordUtils.readOptionalText({ record: body, key: 'unlinkSessionId', trim: true }),
        tags: readOptStrArray(body, 'tags'),
        links: readOptStrArray(body, 'links'),
        linkNodeId: recordUtils.readOptionalText({ record: body, key: 'linkNodeId', trim: true }),
        unlinkNodeId: recordUtils.readOptionalText({ record: body, key: 'unlinkNodeId', trim: true }),
        toolName: recordUtils.readOptionalText({ record: body, key: 'toolName', allowEmpty: true, trim: true }),
        sourceUrl: recordUtils.readOptionalText({ record: body, key: 'sourceUrl', allowEmpty: true, trim: true }),
        actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
        sessionId: recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }),
      }],
      reason: 'HTTP 接口创建或更新思考图节点、双链与演进版本',
    });
    await reply.code(200).send({ ok: true, node: saved });
  });

  app.delete('/api/thinking-graph/nodes/:id', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const nodeId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (nodeId.length === 0) { await reply.code(400).send({ ok: false, error: 'nodeId 不能为空' }); return; }
    const outcome = bus.CallFn({
      from: 'ch_web_api', plugin: 'decision', fn: 'deleteThinkingNode', args: [{ nodeId }],
      reason: 'HTTP 接口删除思考图节点及全部下级分支',
    });
    await reply.code(200).send({ ok: true, ...outcome });
  });

  app.post('/api/thinking-graph/checks', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const nodeId = recordUtils.readStringField({ record: body, keys: ['nodeId'] });
    const note = recordUtils.readStringField({ record: body, keys: ['note'] });
    if (nodeId.length === 0 || note.length === 0) {
      await reply.code(400).send({ ok: false, error: 'nodeId 与 note 均不能为空（必须登记检查原因）' }); return;
    }
    let usageKind: 'knowledge' | 'tool' | 'constraint' | undefined;
    if (typeof body.usageKind === 'string') usageKind = USAGE_KIND_MAP.get(body.usageKind.trim().toLowerCase());
    const check = bus.CallFn({
      from: 'ch_web_api', plugin: 'decision', fn: 'registerThinkingCheck',
      args: [{
        botId: recordUtils.readOptionalText({ record: body, key: 'botId', trim: true }),
        nodeId, note, usageKind,
        sessionId: recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }),
        actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
        status: recordUtils.readOptionalText({ record: body, key: 'status', trim: true }),
        orderIndex: readOptFiniteNum(body, 'orderIndex'),
      }],
      reason: 'HTTP 接口登记约束遵守、知识使用或工具引用记录',
    });
    await reply.code(200).send({ ok: true, check });
  });

  //==========================================================
  //  3. 后台定时扫描任务路由（/api/scheduler/jobs*）
  //==========================================================
  const schedRoute = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) => (
    async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      try {
        if (!(await httpCore.guardPluginRoute({
          bus, req, reply, pluginName: 'scheduler', unavailableError: 'scheduler_unavailable',
        }))) return;
        await fn(req, reply);
      } catch (err) {
        const mapped = httpCore.mapPluginRouteError({
          err, fallbackMessage: '定时任务内部处理失败，请稍后重试', extraBadRequestHints: ['未指定模型'],
        });
        await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
      }
    }
  );

  app.get('/api/scheduler/jobs', schedRoute(async (req, reply) => {
    const q = recordUtils.toPlainObject(req.query);
    const rawEnabled = httpCore.readScalarQueryString({ query: q, key: 'enabled' });
    let enabled: boolean | undefined;
    if (rawEnabled !== undefined && rawEnabled.trim().length > 0) {
      const lower = rawEnabled.trim().toLowerCase();
      if (lower === 'true' || lower === '1') enabled = true;
      else if (lower === 'false' || lower === '0') enabled = false;
      else throw httpCore.createRouteError({ statusCode: 400, message: '查询参数 enabled 必须为 true 或 false' });
    }
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'listJobs',
      args: [{ enabled, workspaceId: httpCore.readScalarQueryString({ query: q, key: 'workspaceId' }) }],
      reason: 'HTTP 请求列出后台定时扫描任务规则',
    });
    await reply.code(200).send(result);
  }));

  app.post('/api/scheduler/jobs', schedRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const name = httpCore.readOptionalBodyString({ body, keys: ['name'], label: 'name' });
    if (name === undefined || name.trim().length === 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: '定时任务名称不能为空' });
    }
    const intervalMinutes = readOptIntervalMinutes(body, ['intervalMinutes', 'interval_minutes'], 'intervalMinutes');
    if (intervalMinutes === undefined) {
      throw httpCore.createRouteError({ statusCode: 400, message: '参数 intervalMinutes 不能为空' });
    }
    const prompt = httpCore.readOptionalBodyString({ body, keys: ['prompt'], label: 'prompt' });
    if (prompt === undefined || prompt.trim().length === 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: '定时任务指令 prompt 不能为空' });
    }
    const job = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'createJob',
      args: [{
        name, intervalMinutes, prompt,
        workspaceId: httpCore.readOptionalBodyString({
          body, keys: ['workspaceId', 'workspace_id'], label: 'workspaceId', nullAsEmpty: true,
        }),
        botId: httpCore.readOptionalBodyString({ body, keys: ['botId', 'bot_id'], label: 'botId', nullAsEmpty: true }),
        model: httpCore.readOptionalBodyString({ body, keys: ['model'], label: 'model', nullAsEmpty: true }),
        createdFromSessionId: httpCore.readOptionalBodyString({
          body, keys: ['createdFromSessionId', 'created_from_session_id'], label: 'createdFromSessionId',
        }),
        enabled: httpCore.readOptionalBoolean({ body, key: 'enabled' }),
      }],
      reason: 'HTTP 请求新建后台定时扫描任务',
    });
    await reply.code(201).send({ ok: true, job });
  }));

  app.patch('/api/scheduler/jobs/:id', schedRoute(async (req, reply) => {
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const body = recordUtils.toPlainObject(req.body);
    const job = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'updateJob',
      args: [{
        id,
        name: httpCore.readOptionalBodyString({ body, keys: ['name'], label: 'name' }),
        intervalMinutes: readOptIntervalMinutes(body, ['intervalMinutes', 'interval_minutes'], 'intervalMinutes'),
        prompt: httpCore.readOptionalBodyString({ body, keys: ['prompt'], label: 'prompt' }),
        workspaceId: httpCore.readOptionalBodyString({
          body, keys: ['workspaceId', 'workspace_id'], label: 'workspaceId', nullAsEmpty: true,
        }),
        botId: httpCore.readOptionalBodyString({ body, keys: ['botId', 'bot_id'], label: 'botId', nullAsEmpty: true }),
        model: httpCore.readOptionalBodyString({ body, keys: ['model'], label: 'model', nullAsEmpty: true }),
        enabled: httpCore.readOptionalBoolean({ body, key: 'enabled' }),
      }],
      reason: 'HTTP 请求局部更新后台定时扫描任务',
    });
    await reply.code(200).send({ ok: true, job });
  }));

  app.delete('/api/scheduler/jobs/:id', schedRoute(async (req, reply) => {
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'deleteJob', args: [id], reason: 'HTTP 请求删除后台定时扫描任务',
    });
    await reply.code(200).send({ ok: true, deleted: result.deleted, id: result.id });
  }));

  app.post('/api/scheduler/jobs/:id/run', schedRoute(async (req, reply) => {
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'scheduler', fn: 'triggerJobNow', args: [id], reason: 'HTTP 请求手动立即试跑指定后台定时任务',
    });
    await reply.code(200).send(result);
  }));

  //==========================================================
  //  4. 实时语音流式识别 WebSocket 与决策判定路由
  //==========================================================
  app.post('/api/decision/evaluate', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const transcript = recordUtils.readStringField({ record: body, keys: ['transcript', 'text'] });
    if (transcript.length === 0) { await reply.code(400).send({ ok: false, error: 'transcript 不能为空' }); return; }
    const result = await bus.CallFn({
      from: 'ch_web_api', plugin: 'decision', fn: 'evaluateUtterance',
      args: [{
        botId: recordUtils.readOptionalText({ record: body, key: 'botId', trim: false }),
        transcript,
        activeSessionId: recordUtils.readOptionalText({ record: body, key: 'activeSessionId', trim: false }),
        model: recordUtils.readOptionalText({ record: body, key: 'model', trim: false }),
      }],
      reason: 'HTTP 接口触发决策模型分析语音/文本指令',
    });
    await reply.code(200).send(result);
  });

  app.register(fastifyWebsocket.default);
  app.register(async (wsApp) => {
    const onVoiceSocket = (rawSocket: unknown, req: FastifyRequest): void => {
      const socket = rawSocket as VoiceWsSocket;
      try { httpCore.assertSessionRequestAuthorized({ bus, req }); }
      catch { socket.close(1008, 'unauthorized'); return; }

      const resourcesRoot = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'root', reason: '获取当前运行数据根目录用于动态定位本地语音模型',
      });
      const reqQuery = recordUtils.toPlainObject(req.query);
      let botId = recordUtils.readStringField({ record: reqQuery, keys: ['botId'] });
      let activeSessionId = recordUtils.readStringField({ record: reqQuery, keys: ['activeSessionId'] });
      const modeText = recordUtils.readStringField({ record: reqQuery, keys: ['mode'] }).toLowerCase();
      const isDictateOnly = modeText === 'dictate';
      let pendingTranscript = '';
      let lastPartialText = '';
      let lastSpeaking = false;
      let hotwords: string[] = [];
      let evaluating = false;
      let decodeChain: Promise<void> = Promise.resolve();

      const asr = voiceAsrHelper.createVoiceAsrStream(resourcesRoot);
      const cap = voiceAsrHelper.getVoiceAsrCapabilityStatus(resourcesRoot);
      sendWsJson(socket, {
        type: 'ready', asrAvailable: asr.available, engine: asr.engine, asrReason: cap.reason,
      });

      const mergePending = (seg: string): string => {
        if (pendingTranscript.length > 0 && seg.length > 0) return `${pendingTranscript} ${seg}`;
        return pendingTranscript.length > 0 ? pendingTranscript : seg;
      };

      const runDecision = async (finalSegment: string, forceFlush: boolean): Promise<void> => {
        const cleanedSeg = voiceAsrHelper.cleanOralAndAlignHotwords(finalSegment, hotwords);
        const combined = mergePending(cleanedSeg).slice(-MAX_PENDING_TRANSCRIPT_CHARS).trim();
        if (combined.length === 0) return;
        if (evaluating) { pendingTranscript = combined; return; }
        evaluating = true;
        sendWsJson(socket, { type: 'status', phase: 'deciding', text: combined });
        try {
          const result = await bus.CallFn({
            from: 'ch_web_api', plugin: 'decision', fn: 'evaluateUtterance',
            args: [{ botId, transcript: combined, activeSessionId }], reason: '语音流停顿后自动调用决策模型判定意图并编排会话节点',
          });
          pendingTranscript = result.action === 'hold' && !forceFlush ? combined : '';
          sendWsJson(socket, { type: 'decision', transcript: combined, pending: pendingTranscript, result });
        } catch (err) {
          sendWsJson(socket, { type: 'error', message: recordUtils.getErrorMessage(err) });
        } finally {
          evaluating = false;
        }
      };

      const dispatchCleanedUtterance = (rawSegment: string, forceFlush: boolean): void => {
        const cleaned = voiceAsrHelper.cleanOralAndAlignHotwords(rawSegment, hotwords);
        if (cleaned.length === 0) return;
        if (isDictateOnly) sendWsJson(socket, { type: 'final', text: cleaned });
        else void runDecision(cleaned, forceFlush);
      };

      const enqueueVadSegments = (segments: readonly Float32Array[], forceFlush: boolean): void => {
        for (const seg of segments) {
          decodeChain = decodeChain.then(async () => {
            try {
              const decoded = await asr.decodeSegmentAsync(seg);
              dispatchCleanedUtterance(decoded, forceFlush);
            } catch (err) {
              sendWsJson(socket, { type: 'error', message: recordUtils.getErrorMessage(err) });
            }
          });
        }
      };

      socket.on('message', (rawData, isBinaryArg) => {
        // 1. 二进制音频帧分支：灌入本地 16kHz PCM，推送 VAD 状态/实时预览并异步解码完成语段
        if (isBinaryArg === true) {
          if (!asr.available) return;
          const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData as ArrayBuffer);
          const sampleCount = Math.floor(buf.byteLength / 4);
          if (sampleCount <= 0) return;
          const recognized = asr.feedPcmFloat32({ samples: new Float32Array(buf.buffer, buf.byteOffset, sampleCount) });
          const speaking = asr.isSpeaking();
          if (speaking !== lastSpeaking) {
            lastSpeaking = speaking;
            sendWsJson(socket, { type: 'vad', speaking });
          }
          if (recognized !== lastPartialText) {
            lastPartialText = recognized;
            const partialText = isDictateOnly ? recognized : mergePending(recognized);
            sendWsJson(socket, { type: 'partial', text: partialText });
          }
          const vadSegs = asr.popSpeechSegments(false);
          if (vadSegs.length > 0) {
            lastPartialText = '';
            enqueueVadSegments(vadSegs, false);
            return;
          }
          if (!asr.isEndpoint()) return;
          const finalText = asr.getText().trim();
          asr.reset();
          lastPartialText = '';
          dispatchCleanedUtterance(finalText, false);
          return;
        }


        // 2. JSON 文本控制帧分支：支持切换上下文与画布热词（context）、手动文本（text）与强制刷新（flush）
        const msgText = String(rawData).trim();
        if (!msgText.startsWith('{')) return;
        try {
          const ctrl = recordUtils.toPlainObject(JSON.parse(msgText) as unknown);
          const msgType = recordUtils.readStringField({ record: ctrl, keys: ['type'] });
          if (msgType === 'context') {
            const nextBot = recordUtils.readStringField({ record: ctrl, keys: ['botId'] });
            if (nextBot.length > 0) botId = nextBot;
            activeSessionId = recordUtils.readStringField({ record: ctrl, keys: ['activeSessionId'] });
            const nextHotwords = readOptStrArray(ctrl, 'hotwords');
            if (nextHotwords !== undefined) hotwords = nextHotwords.slice(0, 40);
            return;
          }
          if (msgType === 'text') {
            const spoken = recordUtils.readStringField({ record: ctrl, keys: ['text'] });
            if (spoken.length > 0) void runDecision(spoken, ctrl.force === true);
            return;
          }
          if (msgType !== 'flush') return;
          if (asr.available) {
            const flushedSegs = asr.popSpeechSegments(true);
            if (flushedSegs.length > 0) {
              lastPartialText = '';
              enqueueVadSegments(flushedSegs, true);
              return;
            }
            const currentPartial = asr.getText();
            asr.reset();
            lastPartialText = '';
            dispatchCleanedUtterance(currentPartial, true);
          }
        } catch { /* 忽略格式损坏的控制帧 */ }
      });
      socket.on('close', () => { asr.free(); });
    };
    Reflect.apply(wsApp.get, wsApp, ['/api/voice/stream', { websocket: true }, onVoiceSocket]);
  });

  //==========================================================
  //  5. 飞书控制与主动发送路由（/api/feishu/*）
  //==========================================================
  app.get('/api/feishu/status', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!httpCore.isPluginOnline({ bus, pluginName: 'ch_feishu', reason: '判断 ch_feishu 插件当前是否已挂载在线' })) {
      return { ok: true, enabled: false, apps: [] };
    }
    const status = bus.CallFn({
      from: 'ch_web_api', plugin: 'feishu', fn: 'status', args: [], reason: '读取飞书多应用脱敏连接状态快照',
    });
    return { ok: true, ...status };
  });

  app.post('/api/feishu/reconnect', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!httpCore.isPluginOnline({ bus, pluginName: 'ch_feishu', reason: '判断 ch_feishu 插件当前是否已挂载在线' })) {
      return { ok: true, enabled: false, reconnected: [], apps: [] };
    }
    const bodyRec = recordUtils.toPlainObject(req.body);
    const appId = recordUtils.readStringField({ record: bodyRec, keys: ['appId', 'app_id'] });
    const reconnectInput: FeishuReconnectInput = appId.length > 0 ? { appId } : {};
    try {
      const result = await bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'reconnect', args: [reconnectInput], reason: '触发指定或全部启用飞书应用重连',
      });
      return { ok: true, reconnected: result.reconnected, status: result.status };
    } catch (err) {
      await reply.code(400).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  });

  app.post('/api/feishu/send', async (req, reply) => {
    if (!(await guardFeishuOnline(bus, req, reply, '判断 ch_feishu 插件当前是否已挂载在线'))) return undefined;
    const body = recordUtils.toPlainObject(req.body);
    const chatId = recordUtils.readStringField({ record: body, keys: ['chatId', 'chat_id'] });
    const text = recordUtils.readStringField({ record: body, keys: ['text', 'content', 'message'] });
    if (chatId.length === 0 || text.length === 0) {
      await reply.code(400).send({ ok: false, error: 'POST /api/feishu/send 要求非空 chatId 与 text' });
      return undefined;
    }
    try {
      const result = await bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendText',
        args: [{
          chatId, text,
          appId: recordUtils.readStringField({ record: body, keys: ['appId', 'app_id'] }) || undefined,
          botId: recordUtils.readStringField({ record: body, keys: ['botId', 'bot_id'] }) || undefined,
          replyToMessageId: recordUtils.readStringField({
            record: body, keys: ['replyToMessageId', 'reply_to_message_id'],
          }) || undefined,
        }],
        reason: '经 HTTP 控制接口主动向飞书聊天发送分片纯文本消息',
      });
      return { ok: true, chunks: result.chunks, messageIds: result.messageIds };
    } catch (err) {
      await reply.code(400).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  });

  const handleSendFileRoute = async (req: FastifyRequest, reply: FastifyReply, defaultAsImage: boolean) => {
    if (!(await guardFeishuOnline(bus, req, reply, '发送飞书文件前判断 ch_feishu 插件是否在线'))) return undefined;
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return undefined;
    }
    const body = recordUtils.toPlainObject(req.body);
    const chatId = recordUtils.readStringField({ record: body, keys: ['chatId', 'chat_id', 'openId', 'open_id'] });
    if (chatId.length === 0) { await reply.code(400).send({ ok: false, error: '缺少非空字段 chatId' }); return undefined; }
    const rawMsgType = recordUtils.readStringField({ record: body, keys: ['msgType', 'msg_type'] }).toLowerCase();
    let msgType: FeishuSendFileInput['msgType'];
    if (
      rawMsgType === 'auto' || rawMsgType === 'image' || rawMsgType === 'file'
      || rawMsgType === 'audio' || rawMsgType === 'media' || rawMsgType === 'post'
    ) msgType = rawMsgType;
    const rawAsImage = body.asImage ?? body.as_image;
    const rawAsFile = body.asFile ?? body.as_file;
    const rawDuration = body.durationMs ?? body.duration_ms;
    let contentText: string | undefined;
    for (const k of ['content', 'textContent', 'text_content']) {
      if (typeof body[k] === 'string' && (body[k]).length > 0) { contentText = body[k]; break; }
    }
    let durationMs: number | undefined;
    if (typeof rawDuration === 'number' && Number.isFinite(rawDuration)) durationMs = rawDuration;
    const payload: FeishuSendFileInput = {
      chatId, msgType, content: contentText,
      appId: recordUtils.readStringField({ record: body, keys: ['appId', 'app_id'] }) || undefined,
      botId: recordUtils.readStringField({ record: body, keys: ['botId', 'bot_id'] }) || undefined,
      sessionId: recordUtils.readStringField({ record: body, keys: ['sessionId', 'session_id'] }) || undefined,
      replyToMessageId: recordUtils.readStringField({
        record: body, keys: ['replyToMessageId', 'reply_to_message_id'],
      }) || undefined,
      fileName: recordUtils.readStringField({ record: body, keys: ['fileName', 'file_name', 'filename'] }) || undefined,
      filePath: recordUtils.readStringField({ record: body, keys: ['filePath', 'file_path', 'path'] }) || undefined,
      workspace: recordUtils.readStringField({ record: body, keys: ['workspace'] }) || undefined,
      base64: recordUtils.readStringField({
        record: body,
        keys: ['base64', 'dataBase64', 'data_base64', 'contentBase64', 'content_base64', 'dataUrl', 'data_url'],
      }) || undefined,
      attachmentId: recordUtils.readStringField({ record: body, keys: ['attachmentId', 'attachment_id'] }) || undefined,
      url: recordUtils.readStringField({
        record: body, keys: ['url', 'fileUrl', 'file_url', 'imageUrl', 'image_url'],
      }) || undefined,
      asImage: typeof rawAsImage === 'boolean' ? rawAsImage : defaultAsImage || undefined,
      asFile: typeof rawAsFile === 'boolean' ? rawAsFile : undefined,
      caption: recordUtils.readStringField({ record: body, keys: ['caption', 'text'] }) || undefined,
      title: recordUtils.readStringField({ record: body, keys: ['title'] }) || undefined,
      durationMs,
      coverBase64: recordUtils.readStringField({ record: body, keys: ['coverBase64', 'cover_base64'] }) || undefined,
      coverPath: recordUtils.readStringField({ record: body, keys: ['coverPath', 'cover_path'] }) || undefined,
      allowTrustedLocalPath: true,
      recordToWeb: (body.recordToWeb ?? body.record_to_web) !== false,
    };
    try {
      return await bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendFile', args: [payload], reason: '经 HTTP 控制接口向飞书聊天上传并发送文件或媒体消息',
      });
    } catch (err) {
      const code = httpCore.readErrorStatusCode(err);
      let httpCode = 400;
      if (code >= 400 && code < 600) httpCode = code;
      await reply.code(httpCode).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  };

  app.post('/api/feishu/send-file', async (req, reply) => handleSendFileRoute(req, reply, false));
  app.post('/api/feishu/send-image', async (req, reply) => handleSendFileRoute(req, reply, true));

  app.post('/api/feishu/send-card', async (req, reply) => {
    if (!(await guardFeishuOnline(bus, req, reply, '发送飞书卡片前判断 ch_feishu 插件是否在线'))) return undefined;
    const body = recordUtils.toPlainObject(req.body);
    const chatId = recordUtils.readStringField({ record: body, keys: ['chatId', 'chat_id', 'openId', 'open_id'] });
    const markdown = recordUtils.readStringField({ record: body, keys: ['markdown', 'content', 'text'] });
    if (chatId.length === 0 || markdown.length === 0) {
      await reply.code(400).send({ ok: false, error: 'POST /api/feishu/send-card 要求非空 chatId 与 markdown' });
      return undefined;
    }
    const cardInput: FeishuSendCardInput = {
      chatId, markdown,
      appId: recordUtils.readStringField({ record: body, keys: ['appId', 'app_id'] }) || undefined,
      botId: recordUtils.readStringField({ record: body, keys: ['botId', 'bot_id'] }) || undefined,
      title: recordUtils.readStringField({ record: body, keys: ['title'] }) || undefined,
      template: recordUtils.readStringField({ record: body, keys: ['template', 'color'] }) || undefined,
      replyToMessageId: recordUtils.readStringField({
        record: body, keys: ['replyToMessageId', 'reply_to_message_id'],
      }) || undefined,
      sessionId: recordUtils.readStringField({ record: body, keys: ['sessionId', 'session_id'] }) || undefined,
      recordToWeb: body.recordToWeb !== false && body.record_to_web !== false,
    };
    try {
      return await bus.CallFn({
        from: 'ch_web_api', plugin: 'feishu', fn: 'sendCard', args: [cardInput],
        reason: '经 HTTP 控制接口向飞书发送交互式 Markdown 卡片',
      });
    } catch (err) {
      const code = httpCore.readErrorStatusCode(err);
      let httpCode = 400;
      if (code >= 400 && code < 600) httpCode = code;
      await reply.code(httpCode).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  });
}
