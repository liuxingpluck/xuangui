/**
 * 积木 AI HTTP 渠道多工作区、工作清单与聚焦画布路由（归属 `ch_web_api` 插件目录）：
 * 1. 工作区路由（`/api/workspaces*`）：列表、安全新建、受控文件清单、会话树形地图与任意节点分叉；
 * 2. 工作清单路由（`/api/checklist/*`）：轻量修订元数据、任务与记录块全套增删改查；
 * 3. 聚焦画布路由（`/api/focus/*`）：Socket.IO 实时变更推送与 6 种卡片交互持久化；
 * 4. 核心导出：`registerWorkspaceAndBoardRoutes`。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Server as SocketIOServer } from 'socket.io';
import type { Bus } from '../../Bus.ts';
import { handleWorkspaceAgentReply } from '../../flow/E2_AgentReply.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { ChecklistSeedBlockInput } from '../../types/Types.ts';
import * as focusBoardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as companionOps from '../builtin-tools/CompanionOps.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 0. 边界常量、异常脱敏映射与参数校验 =======================================

/** 工作区边界上限常量。 */
const DEFAULT_WS_MAP_LIMIT = 200;
const MAX_WS_MAP_LIMIT = 400;
const MAX_WS_NAME_LEN = 80;
const MAX_WS_DESC_LEN = 500;
const MAX_WS_FIELD_LEN = 128;
const MAX_WS_SUBPATH_LEN = 512;
const MAX_WS_TEXT_LEN = 32768;

/** 明确允许对外透传安全提示的 4xx 状态码集合。 */
const SAFE_CLIENT_STATUS_CODES = new Set([400, 404, 409]);
/** 工作区 400 参数校验关键词列表。 */
const WS_BAD_REQUEST_HINTS = [
  '非法', '禁止', '不能为空', '无效', '必须为', '越界', '逃逸', '层级过深', '不是目录', '缺少 model', '超出限制',
];

/** 抛出 400 参数校验路由错误。 */
function err400(message: string): never { throw httpCore.createRouteError({ statusCode: 400, message }); }

/** 简洁读取请求体可选字符串参数。 */
function optBody(
  body: Record<string, unknown>, keys: readonly string[], label: string,
  opts?: { readonly maxLength?: number; readonly trimNonEmpty?: boolean; readonly nullAsEmpty?: boolean },
): string | undefined {
  return httpCore.readOptionalBodyString({ body, keys, label, ...opts });
}

/** 将工作区业务错误映射为语义准确的 HTTP 状态码，并彻底擦除底层异常中的宿主机绝对路径。 */
function mapWorkspaceError(err: unknown): { readonly statusCode: number; readonly errorText: string } {
  const rawMsg = recordUtils.getErrorMessage(err);
  const safeMsg = rawMsg.replace(httpCore.ABS_PATH_SANITIZE_RE, '<path>');
  let errCode = '';
  if (typeof err === 'object' && err !== null) {
    const rawCode: unknown = Reflect.get(err, 'code');
    if (typeof rawCode === 'string') errCode = rawCode;
  }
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
  if (!Array.isArray(rawVal)) err400(`参数 ${key} 必须为字符串数组`);
  return rawVal.map((entry) => {
    if (typeof entry !== 'string') err400(`参数 ${key} 内每一项必须为字符串`);
    return entry;
  });
}

/** 读取请求体中的可选有限数字字段（非有限数字抛 400）。 */
function readOptionalNumber(body: Record<string, unknown>, keys: readonly string[], label: string): number | undefined {
  for (const key of keys) {
    const rawVal = body[key];
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) err400(`参数 ${label} 必须为有效数字`);
    return rawVal;
  }
  return undefined;
}

/** 解析新建清单任务请求体中可选携带的初始记录块数组。 */
function readOptionalSeedBlocks(rawBlocks: unknown): ChecklistSeedBlockInput[] | undefined {
  if (rawBlocks === undefined || rawBlocks === null) return undefined;
  if (!Array.isArray(rawBlocks)) err400('参数 blocks 必须为数组');
  return rawBlocks.map((rawItem) => {
    if (!recordUtils.isPlainObject(rawItem)) err400('参数 blocks 内每一项必须为对象');
    const content = optBody(rawItem, ['content'], 'blocks[].content');
    if (content === undefined || content.trim().length === 0) err400('记录块内容不能为空');
    return {
      type: optBody(rawItem, ['type'], 'blocks[].type'), title: optBody(rawItem, ['title'], 'blocks[].title'),
      author: optBody(rawItem, ['author'], 'blocks[].author'),
      authorRole: optBody(rawItem, ['authorRole', 'author_role'], 'blocks[].authorRole'), content,
    };
  });
}

/** 注册多工作区、工作清单与聚焦画布全部 HTTP 路由。 */
export function registerWorkspaceAndBoardRoutes(deps: {
  readonly app: FastifyInstance;                                                           /** Fastify 实例 */
  readonly bus: Bus;                                                                       /** 强类型总线门面 */
  readonly io: SocketIOServer;                                                             /** 共享 Socket.IO 实例 */
  readonly registerTopic: (topic: string, init: () => Record<string, unknown>) => void;    /** 登记主题首帧推送 */
}): void {
  const { app, bus } = deps;
  const auth = httpCore.createAuthRouter(app, bus);
  const wsField = (
    body: Record<string, unknown>, keys: readonly string[], label: string, maxLen = MAX_WS_FIELD_LEN,
  ) => optBody(body, keys, label, { maxLength: maxLen, trimNonEmpty: true });
  const wsRoute = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) => (
    httpCore.wrapGuardedRoute(bus, 'workspaces', 'workspaces_unavailable', mapWorkspaceError, fn)
  );
  const clMapErr = (err: unknown) => httpCore.mapPluginRouteError({
    err, fallbackMessage: '工作清单内部处理失败，请稍后重试', extraBadRequestHints: ['不能将任务设为自身'],
  });
  const clRoute = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) => (
    httpCore.wrapGuardedRoute(bus, 'checklist', 'checklist_unavailable', clMapErr, fn)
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
    const arg = {
      id: wsField(body, ['id'], 'id') ?? '', name: wsField(body, ['name', 'title'], 'name', MAX_WS_NAME_LEN),
      description: wsField(body, ['description'], 'description', MAX_WS_DESC_LEN),
      defaultBotId: wsField(body, ['defaultBotId', 'default_bot_id'], 'defaultBotId'),
    };
    const workspace = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'createWorkspace', args: [arg],
      reason: 'HTTP 请求安全创建新工作区目录与记录',
    });
    await reply.code(201).send({ ok: true, workspace });
  }));

  app.get('/api/workspaces/:workspaceId/files', wsRoute(async (req, reply) => {
    const workspaceId = httpCore.readParam(req, 'workspaceId');
    const query = recordUtils.toPlainObject(req.query);
    const subPath = httpCore.readScalarQueryString({ query, key: 'path', maxLength: MAX_WS_SUBPATH_LEN });
    const result = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'listWorkspaceFiles', args: [{ workspaceId, subPath }],
      reason: '安全读取工作区相对文件与目录清单',
    });
    await reply.code(200).send({ ok: true, ...result });
  }));

  app.get('/api/workspaces/:workspaceId/sessions/map', wsRoute(async (req, reply) => {
    const workspaceId = httpCore.readParam(req, 'workspaceId');
    const query = recordUtils.toPlainObject(req.query);
    const rawLimit = httpCore.readScalarQueryString({ query, key: 'limit', maxLength: 16 });
    let limit = DEFAULT_WS_MAP_LIMIT;
    if (rawLimit !== undefined && rawLimit.trim().length > 0) {
      const parsedLimit = Number(rawLimit.trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) err400('查询参数 limit 必须为正整数');
      limit = Math.min(parsedLimit, MAX_WS_MAP_LIMIT);
    }
    const rawArch = httpCore.readScalarQueryString({ query, key: 'includeArchived', maxLength: 16 });
    const mapResult = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'buildWorkspaceSessionMap',
      args: [{ workspaceId, limit, includeArchived: httpCore.parseBoolFlag(rawArch) }],
      reason: '组装工作区内全部会话的树形分层地图快照',
    });
    await reply.code(200).send(mapResult);
  }));

  app.post('/api/workspaces/:workspaceId/sessions', wsRoute(async (req, reply) => {
    const workspaceId = httpCore.readParam(req, 'workspaceId');
    const body = recordUtils.toPlainObject(req.body);
    const text = wsField(body, ['text', 'message'], 'text', MAX_WS_TEXT_LEN) ?? '';
    const sourceLocation = tracer.ResolveEntryLocation('POST /api/workspaces/:workspaceId/sessions');
    const effortVal = wsField(body, ['thinkingEffort'], 'thinkingEffort', 32);
    const arg = {
      workspaceId, text, botId: wsField(body, ['botId', 'bot'], 'botId'), model: wsField(body, ['model'], 'model'),
      kind: wsField(body, ['kind'], 'kind', 32), sender: wsField(body, ['sender'], 'sender'),
      forkFromSessionId: wsField(body, ['forkFromSessionId'], 'forkFromSessionId', 64),
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: effortVal }),
      entryTrace: {
        channel: 'workspace', endpoint: 'POST /api/workspaces/:workspaceId/sessions',
        handler: 'WorkspaceRoutes.postWorkspaceSession', sourceLocation,
        callChain: ['WorkspaceRoutes.postWorkspaceSession', 'workspaces.startOrForkSession'],
      },
    };
    const started = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'startOrForkSession', args: [arg],
      reason: 'HTTP 请求在工作区内发起根会话或从任意节点分叉新并发会话',
    });
    await reply.code(202).send({ ok: true, accepted: true, ...started });
  }));

  app.patch('/api/workspaces/:workspaceId', wsRoute(async (req, reply) => {
    const workspaceId = httpCore.readParam(req, 'workspaceId');
    const body = recordUtils.toPlainObject(req.body);
    const rawApi = recordUtils.isPlainObject(body.apiConfig) ? body.apiConfig : body;
    const rawSteps = Number(rawApi.maxSteps);
    const apiConfig: { model?: string; decisionModel?: string; systemPrompt?: string; maxSteps?: number } = {
      model: wsField(rawApi, ['model'], 'model'),
      decisionModel: wsField(rawApi, ['decisionModel', 'decision_model'], 'decisionModel'),
      systemPrompt: wsField(rawApi, ['systemPrompt', 'system_prompt'], 'systemPrompt', 8000),
    };
    if (Number.isInteger(rawSteps) && rawSteps >= 2) apiConfig.maxSteps = Math.min(rawSteps, 16);
    const updated = bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'updateWorkspaceApiConfig', args: [{ workspaceId, apiConfig }],
      reason: 'HTTP 请求更新工作区外部会话 API 直连模型与提示词配置',
    });
    await reply.code(200).send({ ok: true, workspace: updated });
  }));

  app.post('/api/workspaces/:workspaceId/agent/reply', wsRoute(async (req, reply) => {
    await handleWorkspaceAgentReply({ bus, req, reply, explicitWorkspaceId: httpCore.readParam(req, 'workspaceId') });
  }));


  // 2. 注册工作清单路由（/api/checklist/*）
  const readItemFields = (body: Record<string, unknown>, nullParent = false) => {
    const parentOpts = nullParent ? { nullAsEmpty: true } : undefined;
    return {
      content: optBody(body, ['content'], 'content'), tags: readOptionalStringArray(body, 'tags'),
      done: httpCore.readOptionalBoolean({ body, key: 'done' }),
      parentId: optBody(body, ['parentId', 'parent_id'], 'parentId', parentOpts),
      sortOrder: readOptionalNumber(body, ['sortOrder', 'sort_order'], 'sortOrder'),
    };
  };
  app.get('/api/checklist/meta', clRoute(async (_req, reply) => {
    const meta = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'getMeta', args: [], reason: '清单修订号' });
    await reply.code(200).send(meta);
  }));

  app.get('/api/checklist/items', clRoute(async (req, reply) => {
    const query = recordUtils.toPlainObject(req.query);
    const arg = {
      status: httpCore.readScalarQueryString({ query, key: 'status' }),
      tag: httpCore.readScalarQueryString({ query, key: 'tag' }),
      q: httpCore.readScalarQueryString({ query, key: 'q' }),
    };
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'listItems', args: [arg], reason: '清单列表' });
    await reply.code(200).send(res);
  }));

  app.get('/api/checklist/items/:id', clRoute(async (req, reply) => {
    const itemId = httpCore.readParam(req, 'id');
    const item = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'getItem', args: [itemId], reason: '清单详情' });
    if (item === undefined) { await httpCore.fail(reply, 404, `任务不存在：${itemId}`); return; }
    await reply.code(200).send({ ok: true, item });
  }));

  app.post('/api/checklist/items', clRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const title = optBody(body, ['title'], 'title');
    if (title === undefined || title.trim().length === 0) err400('任务标题不能为空');
    const arg = { title, ...readItemFields(body), blocks: readOptionalSeedBlocks(body.blocks) };
    const item = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'createItem', args: [arg], reason: '新建任务' });
    await reply.code(201).send({ ok: true, item });
  }));

  app.patch('/api/checklist/items/:id', clRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const id = httpCore.readParam(req, 'id');
    const arg = { id, title: optBody(body, ['title'], 'title'), ...readItemFields(body, true) };
    const item = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'updateItem', args: [arg], reason: '更新任务' });
    await reply.code(200).send({ ok: true, item });
  }));

  app.delete('/api/checklist/items/:id', clRoute(async (req, reply) => {
    const id = httpCore.readParam(req, 'id');
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'deleteItem', args: [id], reason: '删除任务' });
    await reply.code(200).send({ ok: true, deleted: res.deleted, id: res.id });
  }));

  app.post('/api/checklist/items/:id/blocks', clRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const content = optBody(body, ['content'], 'content');
    if (content === undefined || content.trim().length === 0) err400('记录块内容不能为空');
    const arg = {
      itemId: httpCore.readParam(req, 'id'), content,
      type: optBody(body, ['type'], 'type'), title: optBody(body, ['title'], 'title'),
      author: optBody(body, ['author'], 'author'),
      authorRole: optBody(body, ['authorRole', 'author_role'], 'authorRole'),
    };
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'addBlock', args: [arg], reason: '追加记录块' });
    await reply.code(201).send({ ok: true, item: res.item, block: res.block });
  }));

  app.patch('/api/checklist/items/:id/blocks/:blockId', clRoute(async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const arg = {
      itemId: httpCore.readParam(req, 'id'), blockId: httpCore.readParam(req, 'blockId'),
      type: optBody(body, ['type'], 'type'), title: optBody(body, ['title'], 'title'),
      content: optBody(body, ['content'], 'content'),
    };
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'updateBlock', args: [arg], reason: '编辑块' });
    await reply.code(200).send({ ok: true, item: res.item, block: res.block });
  }));

  app.delete('/api/checklist/items/:id/blocks/:blockId', clRoute(async (req, reply) => {
    const arg = { itemId: httpCore.readParam(req, 'id'), blockId: httpCore.readParam(req, 'blockId') };
    const res = bus.CallFn({ from: 'ch_web_api', plugin: 'checklist', fn: 'deleteBlock', args: [arg], reason: '删除块' });
    await reply.code(200).send({ ok: true, deleted: res.deleted, blockId: res.blockId, item: res.item });
  }));


  // 3. 注册聚焦画布 Socket.IO 推送与卡片交互路由（/api/focus/*）
  deps.registerTopic('focus', () => ({ 'focus:ready': { ok: true } }));
  const unsub1 = focusBoardUtils.subscribeFocusChanges((p) => { deps.io.to('focus').emit('focus:changed', p); });
  const unsub2 = focusBoardUtils.subscribeFocusViewport((p) => { deps.io.to('focus').emit('focus:viewport', p); });
  app.addHook('onClose', async () => { unsub1(); unsub2(); });

  auth.get('/api/focus/:botId', (req) => {
    const botId = httpCore.readParam(req, 'botId') || 'default';
    return { ok: true, board: focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId }) };
  });

  auth.patch('/api/focus/:botId', async (req, reply) => {
    const botId = httpCore.readParam(req, 'botId') || 'default';
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const action = recordUtils.readStringField({ record: body, keys: ['action'] });
    const current = focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId });
    const saveAndSend = async (nextBoard: typeof current): Promise<void> => {
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
      await reply.code(200).send({ ok: true, board: nextBoard });
    };

    if (action === 'viewport') {
      const vp = companionOps.parseViewportFromArgs(body, botId) ?? { scopeId: botId };
      await reply.code(200).send({ ok: true, viewport: focusBoardUtils.emitFocusViewportCommand(vp) });
      return;
    }
    if (action === 'set') {
      if (!Array.isArray(body.cards)) { await httpCore.fail(reply, 400, '参数 cards 必须为数组'); return; }
      const nextCards = body.cards
        .map((item) => focusBoardUtils.normalizeSingleFocusCard(item, 'user'))
        .filter((item) => item !== undefined);
      const board = focusBoardUtils.applyNextTurnFocus({ bus, from: 'ch_web_api', botId, nextCards });
      await reply.code(200).send({ ok: true, board });
      return;
    }

    const cardId = recordUtils.readStringField({ record: body, keys: ['cardId'] });
    if (action === 'hide' || action === 'delete_card') {
      if (cardId.length === 0) { await httpCore.fail(reply, 400, 'cardId 不能为空'); return; }
      const target = current.activeCards.find((c) => c.id === cardId);
      const nextActive = current.activeCards.filter((c) => c.id !== cardId);
      let nextHidden = current.hiddenCards.filter((c) => c.id !== cardId);
      if (action === 'hide') {
        if (target === undefined) { await reply.code(200).send({ ok: true, board: current }); return; }
        nextHidden = target.isOverflowBucket ? [...current.hiddenCards] : [target, ...nextHidden];
      } else if (nextActive.length === current.activeCards.length && nextHidden.length === current.hiddenCards.length) {
        await reply.code(200).send({ ok: true, board: current });
        return;
      }
      const keepOverload = nextActive.length >= focusBoardUtils.MAX_FOCUS_ACTIVE_CARDS && current.overloadWarning;
      await saveAndSend({
        ...current, activeCards: nextActive, hiddenCards: nextHidden,
        overloadWarning: keepOverload, overloadMessage: keepOverload ? current.overloadMessage : '',
        updatedAt: Date.now(),
      });
      return;
    }

    if (action === 'show' || action === 'add_card') {
      let cardToShow = current.hiddenCards.find((c) => c.id === cardId);
      if (cardToShow === undefined && recordUtils.isPlainObject(body.card)) {
        cardToShow = focusBoardUtils.normalizeSingleFocusCard(body.card, 'user');
      }
      if (cardToShow === undefined) { await httpCore.fail(reply, 400, '找不到要加回画布的卡片'); return; }
      const activeBase = current.activeCards.filter((c) => !c.isOverflowBucket && c.id !== cardToShow.id);
      const capped = focusBoardUtils.enforceMaxFiveFocusCards([...activeBase, cardToShow]);
      const activeIds = new Set(capped.activeCards.map((c) => c.id));
      await saveAndSend({
        ...current, activeCards: capped.activeCards,
        hiddenCards: current.hiddenCards.filter((c) => !activeIds.has(c.id)),
        overloadWarning: capped.overloadWarning, overloadMessage: capped.overloadMessage, updatedAt: Date.now(),
      });
      return;
    }

    if (action === 'toggle_subtask') {
      const subtaskId = recordUtils.readStringField({ record: body, keys: ['subtaskId'] });
      if (cardId.length === 0 || subtaskId.length === 0) {
        await httpCore.fail(reply, 400, 'cardId 与 subtaskId 不能为空'); return;
      }
      let changed = false;
      const nextActive = current.activeCards.map((card) => {
        if (card.id !== cardId) return card;
        return {
          ...card, updatedAt: Date.now(),
          subtasks: card.subtasks.map((sub) => {
            if (sub.id !== subtaskId) return sub;
            changed = true;
            return { ...sub, done: !sub.done };
          }),
        };
      });
      if (!changed) { await reply.code(200).send({ ok: true, board: current }); return; }
      await saveAndSend({ ...current, activeCards: nextActive, updatedAt: Date.now() });
      return;
    }

    if (action === 'update_card') {
      if (cardId.length === 0) { await httpCore.fail(reply, 400, 'cardId 不能为空'); return; }
      const patchRaw = recordUtils.isPlainObject(body.patch) ? body.patch : body;
      let matched = false;
      const patchCard = (card: NonNullable<ReturnType<typeof focusBoardUtils.normalizeSingleFocusCard>>) => {
        if (card.id !== cardId) return card;
        matched = true;
        return focusBoardUtils.normalizeSingleFocusCard(
          { ...card, ...patchRaw, id: card.id, updatedAt: Date.now() }, card.source,
        ) ?? card;
      };
      const nextActive = current.activeCards.map(patchCard);
      const nextHidden = current.hiddenCards.map(patchCard);
      if (!matched) { await reply.code(200).send({ ok: true, board: current }); return; }
      await saveAndSend({ ...current, activeCards: nextActive, hiddenCards: nextHidden, updatedAt: Date.now() });
      return;
    }

    await httpCore.fail(reply, 400, `不支持的聚焦画布操作：${action}`);
  });
}
