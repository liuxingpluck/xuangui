/**
 * 积木 AI HTTP 渠道多工作区、工作清单与聚焦画布路由（归属 `ch_web_api` 插件目录）：
 * 1. 工作区路由（`/api/workspaces*`）：列表、安全新建、受控文件清单、会话树形地图与任意节点分叉；
 * 2. 工作清单路由（`/api/checklist/*`）：轻量修订元数据、任务与记录块全套增删改查；
 * 3. 聚焦画布路由（`/api/focus/*`）：零 CPU SSE 实时变更推送与 6 种卡片交互持久化；
 * 4. 核心导出：`registerWorkspaceAndBoardRoutes`。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`HttpCore.ts`、`trace/Tracer.ts`、`utils/BoardAndRoomUtils.ts`。
 */
import type * as http from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { ChecklistSeedBlockInput } from '../../types/Types.ts';
import * as focusBoardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import * as sessionRoutes from './SessionRoutes.ts';
import * as workspaceAgentReply from './WorkspaceAgentReply.ts';

//==========================================================
//  0. 边界常量、异常脱敏映射与通用插件路由包装
//==========================================================

/** 工作区会话地图默认返回节点数。 */
const DEFAULT_WS_MAP_LIMIT = 200;
/** 工作区会话地图允许的最大节点数。 */
const MAX_WS_MAP_LIMIT = 400;
/** 工作区显示名最大长度。 */
const MAX_WS_NAME_LEN = 80;
/** 工作区简介最大长度。 */
const MAX_WS_DESC_LEN = 500;
/** 工作区 ID / 机器人 ID / 模型名等标量标识字段最大长度。 */
const MAX_WS_FIELD_LEN = 128;
/** 工作区文件浏览子路径最大长度。 */
const MAX_WS_SUBPATH_LEN = 512;
/** 在工作区内发起或分叉会话的单次消息文本最大长度。 */
const MAX_WS_TEXT_LEN = 32768;

/** 匹配 Windows 盘符、UNC 与 POSIX 系统绝对路径的脱敏正则。 */
const ABS_PATH_SANITIZE_RE = new RegExp(
  [
    '[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);

/** 明确允许对外透传安全提示的 4xx 状态码集合。 */
const SAFE_CLIENT_STATUS_CODES = new Set([400, 404, 409]);

/** 工作区 400 参数校验关键词列表。 */
const WS_BAD_REQUEST_HINTS = [
  '非法', '禁止', '不能为空', '无效', '必须为', '越界', '逃逸', '层级过深', '不是目录', '缺少 model', '超出限制',
];

/**
 * 将工作区业务错误映射为语义准确的 HTTP 状态码，并彻底擦除底层异常中的宿主机绝对路径。
 * 安全意图：拦截文件系统/SQLite 底层错误码，仅向客户端返回安全的 500 提示而不在响应中暴露本机目录。
 */
function mapWorkspaceError(err: unknown): { readonly statusCode: number; readonly errorText: string } {
  // 1. 提取错误文本与底层系统错误码，先做绝对路径脱敏
  const rawMsg = recordUtils.getErrorMessage(err);
  const safeMsg = rawMsg.replace(ABS_PATH_SANITIZE_RE, '<path>');
  let errCode = '';
  if (typeof err === 'object' && err !== null) {
    const rawCode: unknown = Reflect.get(err, 'code');
    if (typeof rawCode === 'string') errCode = rawCode;
  }


  // 2. 按显式状态码 > 底层系统错误 > 语义关键词优先级映射最终 HTTP 状态码
  const explicitStatus = httpCore.readErrorStatusCode(err);
  if (explicitStatus === 401) return { statusCode: 401, errorText: '未授权的远端请求' };
  if (errCode === 'ENAMETOOLONG') return { statusCode: 400, errorText: '路径长度超出系统允许上限' };
  if (errCode.startsWith('E') || errCode.startsWith('SQLITE_')) {
    console.error(`[ch_web_api/workspaces] system error (${errCode}): ${safeMsg}`);
    return { statusCode: 500, errorText: '工作区内部处理失败，请稍后重试' };
  }
  if (SAFE_CLIENT_STATUS_CODES.has(explicitStatus)) return { statusCode: explicitStatus, errorText: safeMsg };
  if (rawMsg.includes('不存在') || rawMsg.includes('未找到')) return { statusCode: 404, errorText: safeMsg };
  if (rawMsg.includes('已存在') || rawMsg.includes('禁止跨工作区') || rawMsg.includes('已归档')) {
    return { statusCode: 409, errorText: safeMsg };
  }
  if (WS_BAD_REQUEST_HINTS.some((kw) => rawMsg.includes(kw))) return { statusCode: 400, errorText: safeMsg };
  console.error(`[ch_web_api/workspaces] internal error: ${safeMsg}`);
  return { statusCode: 500, errorText: '工作区内部处理失败，请稍后重试' };
}

/** 读取请求体中的可选字符串数组字段（非数组或含非字符串项时抛 400）。 */
function readOptionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const rawVal = body[key];
  if (rawVal === undefined || rawVal === null) return undefined;
  if (!Array.isArray(rawVal)) {
    throw httpCore.createRouteError({ statusCode: 400, message: `参数 ${key} 必须为字符串数组` });
  }
  const items: string[] = [];
  for (const entry of rawVal) {
    if (typeof entry !== 'string') {
      throw httpCore.createRouteError({ statusCode: 400, message: `参数 ${key} 内每一项必须为字符串` });
    }
    items.push(entry);
  }
  return items;
}

/** 读取请求体中的可选有限数字字段（非有限数字抛 400）。 */
function readOptionalNumber(body: Record<string, unknown>, keys: readonly string[], label: string): number | undefined {
  for (const key of keys) {
    const rawVal = body[key];
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
      throw httpCore.createRouteError({ statusCode: 400, message: `参数 ${label} 必须为有效数字` });
    }
    return rawVal;
  }
  return undefined;
}

/** 解析新建清单任务请求体中可选携带的初始记录块数组。 */
function readOptionalSeedBlocks(rawBlocks: unknown): ChecklistSeedBlockInput[] | undefined {
  if (rawBlocks === undefined || rawBlocks === null) return undefined;
  if (!Array.isArray(rawBlocks)) throw httpCore.createRouteError({ statusCode: 400, message: '参数 blocks 必须为数组' });
  const parsed: ChecklistSeedBlockInput[] = [];
  for (const rawItem of rawBlocks) {
    if (!recordUtils.isPlainObject(rawItem)) {
      throw httpCore.createRouteError({ statusCode: 400, message: '参数 blocks 内每一项必须为对象' });
    }
    const content = httpCore.readOptionalBodyString({ body: rawItem, keys: ['content'], label: 'blocks[].content' });
    if (content === undefined || content.trim().length === 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: '记录块内容不能为空' });
    }
    parsed.push({
      type: httpCore.readOptionalBodyString({ body: rawItem, keys: ['type'], label: 'blocks[].type' }),
      title: httpCore.readOptionalBodyString({ body: rawItem, keys: ['title'], label: 'blocks[].title' }),
      author: httpCore.readOptionalBodyString({ body: rawItem, keys: ['author'], label: 'blocks[].author' }),
      authorRole: httpCore.readOptionalBodyString({
        body: rawItem, keys: ['authorRole', 'author_role'], label: 'blocks[].authorRole',
      }),
      content,
    });
  }
  return parsed;
}

/** 包装插件路由，统一执行鉴权、插件在线守卫及异常状态码映射。 */
function wrapGuardedRoute(
  bus: Bus,
  pluginName: string,
  unavailableError: string,
  mapErr: (err: unknown) => { readonly statusCode: number; readonly errorText: string },
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    try {
      if (!(await httpCore.guardPluginRoute({ bus, req, reply, pluginName, unavailableError }))) return;
      await handler(req, reply);
    } catch (err) {
      const mapped = mapErr(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  };
}

/** 注册多工作区、工作清单与聚焦画布全部 HTTP 路由。 */
export function registerWorkspaceAndBoardRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const wsRoute = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) => (
    wrapGuardedRoute(bus, 'workspaces', 'workspaces_unavailable', mapWorkspaceError, fn)
  );
  const clMapErr = (err: unknown) => httpCore.mapPluginRouteError({
    err, fallbackMessage: '工作清单内部处理失败，请稍后重试', extraBadRequestHints: ['不能将任务设为自身'],
  });
  const clRoute = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) => (
    wrapGuardedRoute(bus, 'checklist', 'checklist_unavailable', clMapErr, fn)
  );

  // 1. 注册多工作区路由（/api/workspaces*）
  app.get('/api/workspaces', wsRoute(async (_req, reply) => {
    const workspaces = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'listWorkspaces', args: [], reason: '读取多工作区摘要列表与关联会话统计',
    });
    await reply.code(200).send({ ok: true, workspaces });
  }));

  app.post('/api/workspaces', wsRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const id = httpCore.readOptionalBodyString({
      body, keys: ['id'], maxLength: MAX_WS_FIELD_LEN, label: 'id', trimNonEmpty: true,
    }) ?? '';
    const workspace = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'createWorkspace',
      args: [{
        id,
        name: httpCore.readOptionalBodyString({
          body, keys: ['name', 'title'], maxLength: MAX_WS_NAME_LEN, label: 'name', trimNonEmpty: true,
        }),
        description: httpCore.readOptionalBodyString({
          body, keys: ['description'], maxLength: MAX_WS_DESC_LEN, label: 'description', trimNonEmpty: true,
        }),
        defaultBotId: httpCore.readOptionalBodyString({
          body, keys: ['defaultBotId', 'default_bot_id'], maxLength: MAX_WS_FIELD_LEN,
          label: 'defaultBotId', trimNonEmpty: true,
        }),
      }],
      reason: 'HTTP 请求安全创建新工作区目录与记录',
    });
    await reply.code(201).send({ ok: true, workspace });
  }));

  app.get('/api/workspaces/:workspaceId/files', wsRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const workspaceId = recordUtils.readStringField({ record: params, keys: ['workspaceId'] });
    const subPath = httpCore.readScalarQueryString({
      query: recordUtils.toPlainObject(req.query), key: 'path', maxLength: MAX_WS_SUBPATH_LEN,
    });
    const result = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'listWorkspaceFiles', args: [{ workspaceId, subPath }],
      reason: '安全读取工作区相对文件与目录清单',
    });
    await reply.code(200).send({ ok: true, ...result });
  }));

  app.get('/api/workspaces/:workspaceId/sessions/map', wsRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const workspaceId = recordUtils.readStringField({ record: params, keys: ['workspaceId'] });
    const queryObj = recordUtils.toPlainObject(req.query);
    const rawLimit = httpCore.readScalarQueryString({ query: queryObj, key: 'limit', maxLength: 16 });
    let limit = DEFAULT_WS_MAP_LIMIT;
    if (rawLimit !== undefined && rawLimit.trim().length > 0) {
      const parsedLimit = Number(rawLimit.trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        throw httpCore.createRouteError({ statusCode: 400, message: '查询参数 limit 必须为正整数' });
      }
      limit = Math.min(parsedLimit, MAX_WS_MAP_LIMIT);
    }
    const rawArch = httpCore.readScalarQueryString({ query: queryObj, key: 'includeArchived', maxLength: 16 });
    const normArch = rawArch?.trim().toLowerCase() ?? '';
    const mapResult = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'buildWorkspaceSessionMap',
      args: [{ workspaceId, limit, includeArchived: normArch === '1' || normArch === 'true' }],
      reason: '组装工作区内全部会话的树形分层地图快照',
    });
    await reply.code(200).send(mapResult);
  }));

  app.post('/api/workspaces/:workspaceId/sessions', wsRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const workspaceId = recordUtils.readStringField({ record: params, keys: ['workspaceId'] });
    const body = recordUtils.toPlainObject(req.body);
    const text = httpCore.readOptionalBodyString({
      body, keys: ['text', 'message'], maxLength: MAX_WS_TEXT_LEN, label: 'text', trimNonEmpty: true,
    }) ?? '';
    const rawThinkingEffort = httpCore.readOptionalBodyString({
      body, keys: ['thinkingEffort'], maxLength: 32, label: 'thinkingEffort', trimNonEmpty: true,
    });
    const sourceLocation = tracer.ResolveEntryLocation('POST /api/workspaces/:workspaceId/sessions');
    const started = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'startOrForkSession',
      args: [{
        workspaceId, text,
        botId: httpCore.readOptionalBodyString({
          body, keys: ['botId', 'bot'], maxLength: MAX_WS_FIELD_LEN, label: 'botId', trimNonEmpty: true,
        }),
        model: httpCore.readOptionalBodyString({
          body, keys: ['model'], maxLength: MAX_WS_FIELD_LEN, label: 'model', trimNonEmpty: true,
        }),
        kind: httpCore.readOptionalBodyString({
          body, keys: ['kind'], maxLength: 32, label: 'kind', trimNonEmpty: true,
        }),
        forkFromSessionId: httpCore.readOptionalBodyString({
          body, keys: ['forkFromSessionId'], maxLength: 64, label: 'forkFromSessionId', trimNonEmpty: true,
        }),
        sender: httpCore.readOptionalBodyString({
          body, keys: ['sender'], maxLength: MAX_WS_FIELD_LEN, label: 'sender', trimNonEmpty: true,
        }),
        thinkingEffort: recordUtils.normalizeThinkingEffort({ value: rawThinkingEffort }),
        entryTrace: {
          channel: 'workspace',
          endpoint: 'POST /api/workspaces/:workspaceId/sessions',
          handler: 'WorkspaceRoutes.postWorkspaceSession',
          sourceLocation,
          callChain: ['WorkspaceRoutes.postWorkspaceSession', 'workspaces.startOrForkSession'],
        },
      }],
      reason: 'HTTP 请求在工作区内发起根会话或从任意节点分叉新并发会话',
    });
    await reply.code(202).send({ ok: true, accepted: true, ...started });
  }));

  app.patch('/api/workspaces/:workspaceId', wsRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const workspaceId = recordUtils.readStringField({ record: params, keys: ['workspaceId'] });
    const body = recordUtils.toPlainObject(req.body);
    const rawApi = recordUtils.isPlainObject(body.apiConfig) ? body.apiConfig : body;
    const rawSteps = Number(rawApi.maxSteps);
    const updated = bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'updateWorkspaceApiConfig',
      args: [{
        workspaceId,
        apiConfig: {
          model: httpCore.readOptionalBodyString({
            body: rawApi, keys: ['model'], maxLength: MAX_WS_FIELD_LEN, label: 'model', trimNonEmpty: true,
          }),
          decisionModel: httpCore.readOptionalBodyString({
            body: rawApi, keys: ['decisionModel', 'decision_model'], maxLength: MAX_WS_FIELD_LEN,
            label: 'decisionModel', trimNonEmpty: true,
          }),
          systemPrompt: httpCore.readOptionalBodyString({
            body: rawApi, keys: ['systemPrompt', 'system_prompt'], maxLength: 8000,
            label: 'systemPrompt', trimNonEmpty: true,
          }),
          ...(Number.isInteger(rawSteps) && rawSteps >= 2 ? { maxSteps: Math.min(rawSteps, 16) } : {}),
        },
      }],
      reason: 'HTTP 请求更新工作区外部会话 API 直连模型与提示词配置',
    });
    await reply.code(200).send({ ok: true, workspace: updated });
  }));

  app.post('/api/workspaces/:workspaceId/agent/reply', wsRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const workspaceId = recordUtils.readStringField({ record: params, keys: ['workspaceId'] });
    await workspaceAgentReply.handleWorkspaceAgentReply({
      bus, req, reply, explicitWorkspaceId: workspaceId, resolveAppend: sessionRoutes.resolveSessionForAppend,
    });
  }));


  // 2. 注册工作清单路由（/api/checklist/*）
  app.get('/api/checklist/meta', clRoute(async (_req, reply) => {
    const meta = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'getMeta', args: [], reason: '读取工作清单轻量总数与单调递增修订号',
    });
    await reply.code(200).send(meta);
  }));

  app.get('/api/checklist/items', clRoute(async (req, reply) => {
    const q = recordUtils.toPlainObject(req.query);
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'listItems',
      args: [{
        status: httpCore.readScalarQueryString({ query: q, key: 'status' }),
        tag: httpCore.readScalarQueryString({ query: q, key: 'tag' }),
        q: httpCore.readScalarQueryString({ query: q, key: 'q' }),
      }],
      reason: '按状态、标签与关键词查询工作清单任务列表',
    });
    await reply.code(200).send(result);
  }));

  app.get('/api/checklist/items/:id', clRoute(async (req, reply) => {
    const itemId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const item = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'getItem', args: [itemId], reason: '按编号读取单条完整工作清单任务详情',
    });
    if (item === undefined) { await reply.code(404).send({ ok: false, error: `任务不存在：${itemId}` }); return; }
    await reply.code(200).send({ ok: true, item });
  }));

  app.post('/api/checklist/items', clRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const title = httpCore.readOptionalBodyString({ body, keys: ['title'], label: 'title' });
    if (title === undefined || title.trim().length === 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: '任务标题不能为空' });
    }
    const item = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'createItem',
      args: [{
        title,
        content: httpCore.readOptionalBodyString({ body, keys: ['content'], label: 'content' }),
        tags: readOptionalStringArray(body, 'tags'),
        done: httpCore.readOptionalBoolean({ body, key: 'done' }),
        parentId: httpCore.readOptionalBodyString({ body, keys: ['parentId', 'parent_id'], label: 'parentId' }),
        sortOrder: readOptionalNumber(body, ['sortOrder', 'sort_order'], 'sortOrder'),
        blocks: readOptionalSeedBlocks(body.blocks),
      }],
      reason: 'HTTP 请求新建工作清单任务',
    });
    await reply.code(201).send({ ok: true, item });
  }));

  app.patch('/api/checklist/items/:id', clRoute(async (req, reply) => {
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const body = recordUtils.toPlainObject(req.body);
    const item = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'updateItem',
      args: [{
        id,
        title: httpCore.readOptionalBodyString({ body, keys: ['title'], label: 'title' }),
        content: httpCore.readOptionalBodyString({ body, keys: ['content'], label: 'content' }),
        tags: readOptionalStringArray(body, 'tags'),
        done: httpCore.readOptionalBoolean({ body, key: 'done' }),
        parentId: httpCore.readOptionalBodyString({
          body, keys: ['parentId', 'parent_id'], label: 'parentId', nullAsEmpty: true,
        }),
        sortOrder: readOptionalNumber(body, ['sortOrder', 'sort_order'], 'sortOrder'),
      }],
      reason: 'HTTP 请求局部更新工作清单任务',
    });
    await reply.code(200).send({ ok: true, item });
  }));

  app.delete('/api/checklist/items/:id', clRoute(async (req, reply) => {
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'deleteItem', args: [id], reason: 'HTTP 请求同事务删除工作清单任务并升子级',
    });
    await reply.code(200).send({ ok: true, deleted: result.deleted, id: result.id });
  }));

  app.post('/api/checklist/items/:id/blocks', clRoute(async (req, reply) => {
    const itemId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const body = recordUtils.toPlainObject(req.body);
    const content = httpCore.readOptionalBodyString({ body, keys: ['content'], label: 'content' });
    if (content === undefined || content.trim().length === 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: '记录块内容不能为空' });
    }
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'addBlock',
      args: [{
        itemId, content,
        type: httpCore.readOptionalBodyString({ body, keys: ['type'], label: 'type' }),
        title: httpCore.readOptionalBodyString({ body, keys: ['title'], label: 'title' }),
        author: httpCore.readOptionalBodyString({ body, keys: ['author'], label: 'author' }),
        authorRole: httpCore.readOptionalBodyString({ body, keys: ['authorRole', 'author_role'], label: 'authorRole' }),
      }],
      reason: 'HTTP 请求向指定工作清单任务追加记录块',
    });
    await reply.code(201).send({ ok: true, item: result.item, block: result.block });
  }));

  app.patch('/api/checklist/items/:id/blocks/:blockId', clRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const body = recordUtils.toPlainObject(req.body);
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'updateBlock',
      args: [{
        itemId: recordUtils.readStringField({ record: params, keys: ['id'] }),
        blockId: recordUtils.readStringField({ record: params, keys: ['blockId'] }),
        type: httpCore.readOptionalBodyString({ body, keys: ['type'], label: 'type' }),
        title: httpCore.readOptionalBodyString({ body, keys: ['title'], label: 'title' }),
        content: httpCore.readOptionalBodyString({ body, keys: ['content'], label: 'content' }),
      }],
      reason: 'HTTP 请求局部编辑任务记录块',
    });
    await reply.code(200).send({ ok: true, item: result.item, block: result.block });
  }));

  app.delete('/api/checklist/items/:id/blocks/:blockId', clRoute(async (req, reply) => {
    const params = recordUtils.toPlainObject(req.params);
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'deleteBlock',
      args: [{
        itemId: recordUtils.readStringField({ record: params, keys: ['id'] }),
        blockId: recordUtils.readStringField({ record: params, keys: ['blockId'] }),
      }],
      reason: 'HTTP 请求删除任务记录块',
    });
    await reply.code(200).send({ ok: true, deleted: result.deleted, blockId: result.blockId, item: result.item });
  }));


  // 3. 注册聚焦画布 SSE 推送与卡片交互路由（/api/focus/*）
  const sseClients = new Set<http.ServerResponse>();
  const broadcastFocusSse = (eventName: string, payload: unknown): void => {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  };
  const unsubscribe = focusBoardUtils.subscribeFocusChanges((payload) => {
    broadcastFocusSse('focus_changed', payload);
  });
  const unsubscribeViewport = focusBoardUtils.subscribeFocusViewport((payload) => {
    broadcastFocusSse('focus_viewport', payload);
  });
  app.addHook('onClose', async () => {
    unsubscribe();
    unsubscribeViewport();
    for (const res of [...sseClients]) {
      try { res.end(); } catch { /* 忽略停机关闭异常 */ }
    }
    sseClients.clear();
  });

  app.get('/api/focus/events', (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const rawRes = reply.raw;
    reply.hijack();
    if (rawRes.writableEnded || rawRes.destroyed || req.raw.destroyed) return;
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    try { rawRes.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`); } catch { return; }
    const cleanup = () => {
      sseClients.delete(rawRes);
      req.raw.removeListener('close', cleanup);
      rawRes.removeListener('close', cleanup);
      rawRes.removeListener('error', cleanup);
    };
    sseClients.add(rawRes);
    req.raw.once('close', cleanup);
    rawRes.once('close', cleanup);
    rawRes.once('error', cleanup);
  });

  app.get('/api/focus/:botId', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const botId = recordUtils.readStringField({ record: params, keys: ['botId'] }) || 'default';
    return { ok: true, board: focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId }) };
  });

  app.patch('/api/focus/:botId', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const botId = recordUtils.readStringField({ record: params, keys: ['botId'] }) || 'default';
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const action = recordUtils.readStringField({ record: body, keys: ['action'] });
    const current = focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId });

    if (action === 'viewport') {
      let zoom: number | undefined;
      if (typeof body.zoom === 'number' && Number.isFinite(body.zoom)) {
        zoom = Math.min(1.6, Math.max(0.45, Math.round(body.zoom * 100) / 100));
      }
      const rawZoomAct = recordUtils.readStringField({
        record: body, keys: ['zoomAction', 'zoom_action'],
      }).toLowerCase();
      let zoomAction: 'in' | 'out' | 'fit' | 'reset' | undefined;
      if (rawZoomAct === 'in' || rawZoomAct === 'out' || rawZoomAct === 'fit' || rawZoomAct === 'reset') {
        zoomAction = rawZoomAct;
      }
      const centerCardId = recordUtils.readStringField({ record: body, keys: ['centerCardId', 'center_card_id'] });
      const centerTitle = recordUtils.readStringField({ record: body, keys: ['centerTitle', 'center_title'] });
      const viewport = focusBoardUtils.emitFocusViewportCommand({
        scopeId: botId,
        ...(zoom !== undefined ? { zoom } : {}),
        ...(zoomAction !== undefined ? { zoomAction } : {}),
        ...(centerCardId.length > 0 ? { centerCardId } : {}),
        ...(centerTitle.length > 0 ? { centerTitle } : {}),
      });
      await reply.code(200).send({ ok: true, viewport });
      return;
    }

    if (action === 'set') {
      if (!Array.isArray(body.cards)) { await reply.code(400).send({ ok: false, error: '参数 cards 必须为数组' }); return; }
      const nextCards = body.cards
        .map((item) => focusBoardUtils.normalizeSingleFocusCard(item, 'user'))
        .filter((item) => item !== undefined);
      const board = focusBoardUtils.applyNextTurnFocus({ bus, from: 'ch_web_api', botId, nextCards });
      await reply.code(200).send({ ok: true, board });
      return;
    }

    const cardId = recordUtils.readStringField({ record: body, keys: ['cardId'] });
    if (action === 'hide') {
      if (cardId.length === 0) { await reply.code(400).send({ ok: false, error: 'cardId 不能为空' }); return; }
      const target = current.activeCards.find((c) => c.id === cardId);
      if (target === undefined) { await reply.code(200).send({ ok: true, board: current }); return; }
      const nextActive = current.activeCards.filter((c) => c.id !== cardId);
      let nextHidden = current.hiddenCards;
      if (!target.isOverflowBucket) {
        nextHidden = [target, ...current.hiddenCards.filter((c) => c.id !== cardId)];
      }
      const keepOverload = nextActive.length >= focusBoardUtils.MAX_FOCUS_ACTIVE_CARDS && current.overloadWarning;
      const nextBoard = {
        ...current, activeCards: nextActive, hiddenCards: nextHidden,
        overloadWarning: keepOverload, overloadMessage: keepOverload ? current.overloadMessage : '',
        updatedAt: Date.now(),
      };
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
      await reply.code(200).send({ ok: true, board: nextBoard });
      return;
    }

    if (action === 'show' || action === 'add_card') {
      let cardToShow = current.hiddenCards.find((c) => c.id === cardId);
      if (cardToShow === undefined && recordUtils.isPlainObject(body.card)) {
        cardToShow = focusBoardUtils.normalizeSingleFocusCard(body.card, 'user');
      }
      if (cardToShow === undefined) {
        await reply.code(400).send({ ok: false, error: '找不到要加回画布的卡片' });
        return;
      }
      const activeBase = current.activeCards.filter((c) => !c.isOverflowBucket && c.id !== cardToShow.id);
      const combined = [...activeBase, cardToShow];
      const capped = focusBoardUtils.enforceMaxFiveFocusCards(combined);
      const activeIds = new Set(capped.activeCards.map((c) => c.id));
      const nextBoard = {
        ...current, activeCards: capped.activeCards,
        hiddenCards: current.hiddenCards.filter((c) => !activeIds.has(c.id)),
        overloadWarning: capped.overloadWarning, overloadMessage: capped.overloadMessage, updatedAt: Date.now(),
      };
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
      await reply.code(200).send({ ok: true, board: nextBoard });
      return;
    }

    if (action === 'toggle_subtask') {
      const subtaskId = recordUtils.readStringField({ record: body, keys: ['subtaskId'] });
      if (cardId.length === 0 || subtaskId.length === 0) {
        await reply.code(400).send({ ok: false, error: 'cardId 与 subtaskId 不能为空' });
        return;
      }
      let changed = false;
      const nextActive = current.activeCards.map((card) => {
        if (card.id !== cardId) return card;
        return {
          ...card,
          subtasks: card.subtasks.map((sub) => {
            if (sub.id !== subtaskId) return sub;
            changed = true;
            return { ...sub, done: !sub.done };
          }),
          updatedAt: Date.now(),
        };
      });
      if (!changed) { await reply.code(200).send({ ok: true, board: current }); return; }
      const nextBoard = { ...current, activeCards: nextActive, updatedAt: Date.now() };
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
      await reply.code(200).send({ ok: true, board: nextBoard });
      return;
    }

    if (action === 'update_card') {
      if (cardId.length === 0) { await reply.code(400).send({ ok: false, error: 'cardId 不能为空' }); return; }
      const patchRaw = recordUtils.isPlainObject(body.patch) ? body.patch : body;
      let matched = false;
      const patchCard = (card: NonNullable<ReturnType<typeof focusBoardUtils.normalizeSingleFocusCard>>) => {
        if (card.id !== cardId) return card;
        matched = true;
        return focusBoardUtils.normalizeSingleFocusCard(
          { ...card, ...patchRaw, id: card.id, updatedAt: Date.now() },
          card.source,
        ) ?? card;
      };
      const nextActive = current.activeCards.map(patchCard);
      const nextHidden = current.hiddenCards.map(patchCard);
      if (!matched) { await reply.code(200).send({ ok: true, board: current }); return; }
      const nextBoard = { ...current, activeCards: nextActive, hiddenCards: nextHidden, updatedAt: Date.now() };
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
      await reply.code(200).send({ ok: true, board: nextBoard });
      return;
    }

    if (action === 'delete_card') {
      if (cardId.length === 0) { await reply.code(400).send({ ok: false, error: 'cardId 不能为空' }); return; }
      const nextActive = current.activeCards.filter((c) => c.id !== cardId);
      const nextHidden = current.hiddenCards.filter((c) => c.id !== cardId);
      if (nextActive.length === current.activeCards.length && nextHidden.length === current.hiddenCards.length) {
        await reply.code(200).send({ ok: true, board: current });
        return;
      }
      const keepOverload = nextActive.length >= focusBoardUtils.MAX_FOCUS_ACTIVE_CARDS && current.overloadWarning;
      const nextBoard = {
        ...current, activeCards: nextActive, hiddenCards: nextHidden,
        overloadWarning: keepOverload, overloadMessage: keepOverload ? current.overloadMessage : '',
        updatedAt: Date.now(),
      };
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
      await reply.code(200).send({ ok: true, board: nextBoard });
      return;
    }

    await reply.code(400).send({ ok: false, error: `不支持的聚焦画布操作：${action}` });
  });
}
