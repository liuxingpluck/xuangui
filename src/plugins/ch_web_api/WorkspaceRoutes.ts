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
  const fallbackMessage = '工作区内部处理失败，请稍后重试';
  let errCode = '';
  if (typeof err === 'object' && err !== null) {
    const rawCode: unknown = Reflect.get(err, 'code');
    if (typeof rawCode === 'string') errCode = rawCode;
  }
  const explicitStatus = httpCore.readErrorStatusCode(err);
  if (explicitStatus) return httpCore.mapPluginRouteError({ err, fallbackMessage });
  if (errCode === 'ENAMETOOLONG') return { statusCode: 400, errorText: '路径长度超出系统允许上限' };
  if (errCode.startsWith('E') || errCode.startsWith('SQLITE_')) {
    return { statusCode: 500, errorText: fallbackMessage };
  }
  if (rawMsg.includes('已存在') || rawMsg.includes('禁止跨工作区') || rawMsg.includes('已归档')) {
    const conflict = httpCore.createRouteError({ statusCode: 409, message: rawMsg });
    return httpCore.mapPluginRouteError({ err: conflict, fallbackMessage });
  }
  return httpCore.mapPluginRouteError({ err, fallbackMessage, extraBadRequestHints: WS_BAD_REQUEST_HINTS });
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

/** 递归查找并切换任意深度子节点树中指定 subtaskId 的完成状态与 status。 */
function toggleSubtaskRecursive(
  list: readonly focusBoardUtils.FocusSubtask[], targetId: string,
): { readonly list: readonly focusBoardUtils.FocusSubtask[]; readonly changed: boolean } {
  let changed = false;
  const nextList = list.map((sub) => {
    if (sub.id === targetId) {
      changed = true;
      const nextDone = !sub.done;
      return { ...sub, done: nextDone, status: nextDone ? ('done' as const) : ('pending' as const) };
    }
    if (sub.children !== undefined && sub.children.length > 0) {
      const childRes = toggleSubtaskRecursive(sub.children, targetId);
      if (childRes.changed) {
        changed = true;
        return { ...sub, children: childRes.list };
      }
    }
    return sub;
  });
  return { list: nextList, changed };
}

let lastFocusEditSnapMs = 0;
/** 生成单调递增的编辑快照毫秒时间戳，保证同毫秒连续批注也各自留存独立时间轴点。 */
function nextFocusEditSnapMs(): number {
  lastFocusEditSnapMs = Math.max(Date.now(), lastFocusEditSnapMs + 1);
  return lastFocusEditSnapMs;
}

/** 应用单个子任务标题补丁（超长时自动把完整标题收入 detail）。 */
function applySubtaskTitlePatch(
  sub: focusBoardUtils.FocusSubtask, patch: Record<string, unknown>,
): { readonly title: string; readonly detail: string | undefined } {
  let nextTitle = sub.title;
  let nextDetail = sub.detail;
  if (typeof patch.title === 'string' && patch.title.trim().length > 0) {
    const fullTitle = focusBoardUtils.stripMarkdownPlain(patch.title.trim());
    if (fullTitle.length > 0) {
      const shortened = focusBoardUtils.shortenFocusTitle(fullTitle);
      nextTitle = shortened.shortTitle || sub.title;
      if (shortened.overflowed && typeof patch.detail !== 'string') {
        const prevDetail = nextDetail ?? '';
        const merged = [fullTitle, prevDetail].filter(Boolean).join('\n');
        nextDetail = prevDetail.includes(fullTitle) ? prevDetail : merged;
      }
    }
  }
  if (typeof patch.detail === 'string') {
    const cleanDetail = patch.detail.trim();
    nextDetail = cleanDetail.length > 0 ? cleanDetail : undefined;
  }
  return { title: nextTitle, detail: nextDetail };
}

/** 递归查找并更新指定 subtaskId 的标题、详情、人类批注、完成态或状态。 */
function updateSubtaskRecursive(
  list: readonly focusBoardUtils.FocusSubtask[],
  targetId: string,
  patch: Record<string, unknown>,
): {
  readonly list: readonly focusBoardUtils.FocusSubtask[];    /** 子任务列表 */
  readonly changed: boolean;                                 /** 是否发生变化 */
  readonly updatedTitle: string;                             /** 更新后的标题 */
} {
  let changed = false;
  let updatedTitle = '';
  const nextList = list.map((sub) => {
    if (sub.id === targetId) {
      changed = true;
      const patchedTitle = applySubtaskTitlePatch(sub, patch);
      const nextTitle = patchedTitle.title;
      const nextDetail = patchedTitle.detail;
      let nextUserNote = sub.userNote;
      let nextDone = sub.done;
      let nextStatus = sub.status;
      let nextKind = sub.kind;
      let nextCausalRole = sub.causalRole;
      let rawUserNote;
      if (typeof patch.userNote === 'string') {
        rawUserNote = patch.userNote;
      } else if (typeof patch.user_note === 'string') {
        rawUserNote = patch.user_note;
      } else {
        rawUserNote = undefined;
      }
      if (rawUserNote !== undefined) {
        const cleanNote = rawUserNote.trim();
        nextUserNote = cleanNote.length > 0 ? cleanNote : undefined;
      }
      if (typeof patch.done === 'boolean') {
        nextDone = patch.done;
        if (typeof patch.status !== 'string') nextStatus = nextDone ? 'done' : 'pending';
      }
      if (typeof patch.status === 'string') {
        const s = patch.status.trim().toLowerCase();
        if (s === 'pending' || s === 'running' || s === 'done' || s === 'error') {
          nextStatus = s;
          nextDone = typeof patch.done === 'boolean' ? patch.done : s === 'done';
        }
      }
      if (typeof patch.kind === 'string') {
        const k = patch.kind.trim().toLowerCase();
        if (k === 'task' || k === 'tool' || k === 'pivot') nextKind = k;
      }
      let rawCausalRole: string | undefined;
      if (typeof patch.causalRole === 'string') {
        rawCausalRole = patch.causalRole;
      } else if (typeof patch.causal_role === 'string') {
        rawCausalRole = patch.causal_role;
      } else if (patch.causalRole === null || patch.causal_role === null) {
        rawCausalRole = '';
      }
      if (rawCausalRole !== undefined) {
        const role = rawCausalRole.trim().toLowerCase();
        if (role.length === 0) {
          nextCausalRole = undefined;
        } else if (
          role === 'root' || role === 'cause_pos' || role === 'cause_neg' || role === 'axiom' || role === 'gap'
        ) {
          nextCausalRole = role;
        }
      }
      updatedTitle = nextTitle;
      const updated: focusBoardUtils.FocusSubtask = {
        id: sub.id, title: nextTitle, done: nextDone,
        ...(nextDetail !== undefined ? { detail: nextDetail } : {}),
        ...(nextUserNote !== undefined ? { userNote: nextUserNote } : {}),
        ...(nextKind !== undefined ? { kind: nextKind } : {}),
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(nextCausalRole !== undefined ? { causalRole: nextCausalRole } : {}),
        ...(sub.dispatcherSessionId !== undefined && { dispatcherSessionId: sub.dispatcherSessionId }),
        ...(sub.children !== undefined ? { children: sub.children } : {}),
      };
      return updated;
    }
    if (sub.children !== undefined && sub.children.length > 0) {
      const childRes = updateSubtaskRecursive(sub.children, targetId, patch);
      if (childRes.changed) {
        changed = true;
        updatedTitle = childRes.updatedTitle;
        return { ...sub, children: childRes.list };
      }
    }
    return sub;
  });
  return { list: nextList, changed, updatedTitle };
}

/** 递归从子节点树中移除指定 subtaskId（连同其全部子孙）。 */
function deleteSubtaskRecursive(
  list: readonly focusBoardUtils.FocusSubtask[],
  targetId: string,
): {
  readonly list: readonly focusBoardUtils.FocusSubtask[];    /** 过滤后的子任务列表 */
  readonly changed: boolean;                                 /** 是否命中并移除 */
  readonly removedTitle: string;                             /** 被移除节点标题 */
} {
  let changed = false;
  let removedTitle = '';
  const nextList: focusBoardUtils.FocusSubtask[] = [];
  for (const sub of list) {
    if (sub.id === targetId) {
      changed = true;
      removedTitle = sub.title;
      continue;
    }
    if (sub.children === undefined || sub.children.length === 0) {
      nextList.push(sub);
      continue;
    }
    const childRes = deleteSubtaskRecursive(sub.children, targetId);
    if (!childRes.changed) {
      nextList.push(sub);
      continue;
    }
    changed = true;
    removedTitle = childRes.removedTitle;
    nextList.push({
      id: sub.id, title: sub.title, done: sub.done,
      ...(sub.detail !== undefined ? { detail: sub.detail } : {}),
      ...(sub.userNote !== undefined ? { userNote: sub.userNote } : {}),
      ...(sub.kind !== undefined ? { kind: sub.kind } : {}),
      ...(sub.status !== undefined ? { status: sub.status } : {}),
      ...(sub.causalRole !== undefined ? { causalRole: sub.causalRole } : {}),
      ...(sub.dispatcherSessionId !== undefined && { dispatcherSessionId: sub.dispatcherSessionId }),
      ...(childRes.list.length > 0 ? { children: childRes.list } : {}),
    });
  }
  return { list: nextList, changed, removedTitle };
}

/** 合并卡片局部补丁（兼容 aiDetail/ai_detail、userNote/user_note 并允许传空串清空）。 */
function applyFocusCardPatch(
  card: focusBoardUtils.FocusCard, patchRaw: Record<string, unknown>, now: number,
): focusBoardUtils.FocusCard {
  const merged: Record<string, unknown> = { ...card, ...patchRaw, id: card.id, updatedAt: now };
  if (!('aiDetail' in patchRaw) && typeof patchRaw.ai_detail === 'string') merged.aiDetail = patchRaw.ai_detail;
  if (!('userNote' in patchRaw) && typeof patchRaw.user_note === 'string') merged.userNote = patchRaw.user_note;
  if ('aiDetail' in merged && typeof merged.aiDetail === 'string' && merged.aiDetail.trim().length === 0) {
    delete merged.aiDetail;
    delete merged.ai_detail;
  }
  if ('userNote' in merged && typeof merged.userNote === 'string' && merged.userNote.trim().length === 0) {
    delete merged.userNote;
    delete merged.user_note;
  }
  const normalized = focusBoardUtils.normalizeSingleFocusCard(merged, card.source) ?? card;
  if (Array.isArray(patchRaw.subtasks)) {
    return {
      ...normalized,
      subtasks: focusBoardUtils.preserveSubtaskNotes(normalized.subtasks, card.subtasks),
    };
  }
  return normalized;
}

/** 为聚焦画布内容或批注编辑写入独立时间戳轮次快照，确保时间轴保留每一步历史记录。 */
function recordFocusEditSnapshot(input: {
  readonly bus: Bus;                                             /** 总线实例 */
  readonly botId: string;                                        /** 机器人编号 */
  readonly turnSessionId: string;                                /** 本轮会话编号 */
  readonly activeCards: readonly focusBoardUtils.FocusCard[];    /** 当前显示的卡片 */
  readonly title: string;                                        /** 显示标题 */
  readonly isNoteEdit: boolean;                                  /** 是否编辑备注 */
  readonly at: number;                                           /** 记录时间 */
}): void {
  const shortTitle = focusBoardUtils.shortenFocusTitle(input.title).shortTitle || input.title.slice(0, 8) || '画布';
  const turnKey = `edit_${String(input.at)}`;
  focusBoardUtils.recordFocusTurnSnapshot({
    bus: input.bus, from: 'ch_web_api', botId: input.botId,
    sessionId: input.turnSessionId || turnKey,
    label: `${input.isNoteEdit ? '批注' : '更新'}·${shortTitle}`,
    activeCards: input.activeCards, turnKey, at: input.at,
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
  app.get('/api/workspaces', wsRoute(async (req, reply) => {
    const workspaces = await bus.CallFn({
      from: 'ch_web_api', plugin: 'workspaces', fn: 'listWorkspaces', args: [], reason: '读取多工作区摘要列表与关联会话统计',
    });
    const identity = httpCore.requestAuth(bus, req);
    if (identity.role === 'invited_user') {
      const allowed = workspaces.filter((ws) => httpCore.allows(identity.allowedWorkspaces, ws.id));
      const summaries = allowed.map(({ id, name, description }) => ({ id, name, description }));
      await reply.send({ ok: true, workspaces: summaries });
      return;
    }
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

  const handleWorkspaceSessionMap = wsRoute(async (req, reply) => {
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
  });

  app.get('/api/workspaces/:workspaceId/sessions/map', handleWorkspaceSessionMap);
  app.get('/api/workspaces/:workspaceId/map', handleWorkspaceSessionMap);

  app.post('/api/workspaces/:workspaceId/sessions', wsRoute(async (req, reply) => {
    const workspaceId = httpCore.readParam(req, 'workspaceId');
    const body = recordUtils.toPlainObject(req.body);
    const text = wsField(body, ['text', 'message'], 'text', MAX_WS_TEXT_LEN) ?? '';
    const sourceLocation = tracer.ResolveEntryLocation('POST /api/workspaces/:workspaceId/sessions');
    const identity = httpCore.requestAuth(bus, req);
    const subjectId = identity.role === 'invited_user' ? identity.subjectId : undefined;
    const forkFromSessionId = wsField(body, ['forkFromSessionId'], 'forkFromSessionId', 64);
    if (forkFromSessionId) await httpCore.assertSessionScope(bus, identity, forkFromSessionId);
    const botId = httpCore.authorizedBotId(bus, identity, wsField(body, ['botId', 'bot'], 'botId'));
    const effortVal = wsField(body, ['thinkingEffort'], 'thinkingEffort', 32);
    const arg = {
      workspaceId, text, botId, subjectId, model: wsField(body, ['model'], 'model'),
      kind: subjectId ? 'front' : wsField(body, ['kind'], 'kind', 32),
      sender: subjectId || wsField(body, ['sender'], 'sender'),
      forkFromSessionId,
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

  auth.get('/api/focus', (req) => {
    const query = recordUtils.toPlainObject(req.query);
    const q = (httpCore.readScalarQueryString({ query, key: 'q', maxLength: 160 })
      ?? httpCore.readScalarQueryString({ query, key: 'query', maxLength: 160 }) ?? '').trim();
    const rawHidden = httpCore.readScalarQueryString({ query, key: 'includeHidden', maxLength: 16 });
    const includeHidden = httpCore.parseBoolFlag(rawHidden);
    const res = focusBoardUtils.listAllChannelFocusBoards({
      bus, from: 'ch_web_api', query: q, includeHidden,
    });
    return { ok: true, query: q, includeHidden, channels: res.channels, matchedCards: res.matchedCards };
  });

  /** 统一处理聚焦卡片与子任务的内容/双栏批注更新并自动落盘独立时间轴快照。 */
  const handleFocusContentUpdate = async (
    botId: string, action: string, body: Record<string, unknown>, reply: FastifyReply,
  ): Promise<boolean> => {
    const isCardEdit = action === 'update_card' || action === 'update_note';
    const isSubtaskDelete = action === 'delete_subtask';
    const isSubtaskEdit = action === 'update_subtask' || action === 'update_subtask_note' || isSubtaskDelete;
    if (!isCardEdit && !isSubtaskEdit) return false;

    const current = focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId });
    const cardId = recordUtils.readStringField({ record: body, keys: ['cardId', 'card_id'] });
    if (cardId.length === 0) { await httpCore.fail(reply, 400, 'cardId 不能为空'); return true; }
    const patchRaw = recordUtils.isPlainObject(body.patch) ? body.patch : body;
    const now = nextFocusEditSnapMs();

    if (isCardEdit) {
      let matchedCard: focusBoardUtils.FocusCard | undefined;
      const patchCard = (card: focusBoardUtils.FocusCard) => {
        if (card.id !== cardId) return card;
        const updated = applyFocusCardPatch(card, patchRaw, now);
        matchedCard = updated;
        return updated;
      };
      const nextActive = current.activeCards.map(patchCard);
      const nextHidden = current.hiddenCards.map(patchCard);
      if (matchedCard === undefined) {
        await reply.code(200).send({
          ok: true, board: current, snapshots: focusBoardUtils.readFocusTurnSnapshots({ bus,
            from: 'ch_web_api', botId }),
        });
        return true;
      }
      const nextBoard = { ...current, activeCards: nextActive, hiddenCards: nextHidden, updatedAt: now };
      const hasContentChange = action === 'update_note'
        || 'aiDetail' in patchRaw || 'ai_detail' in patchRaw
        || 'userNote' in patchRaw || 'user_note' in patchRaw
        || 'summary' in patchRaw || 'subtasks' in patchRaw || 'title' in patchRaw;
      const isNoteEdit = action === 'update_note' || 'userNote' in patchRaw || 'user_note' in patchRaw;
      focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard,
        skipSnapshot: hasContentChange });
      if (hasContentChange) {
        recordFocusEditSnapshot({
          bus, botId, turnSessionId: current.turnSessionId, activeCards: nextActive,
          title: matchedCard.title, isNoteEdit, at: now,
        });
      }
      await reply.code(200).send({
        ok: true, board: nextBoard, snapshots: focusBoardUtils.readFocusTurnSnapshots({ bus,
          from: 'ch_web_api', botId }),
      });
      return true;
    }

    const subtaskId = recordUtils.readStringField({ record: body, keys: ['subtaskId', 'subtask_id'] });
    if (subtaskId.length === 0) { await httpCore.fail(reply, 400, 'cardId 与 subtaskId 不能为空'); return true; }
    let changed = false;
    let editedLabelTitle = '';
    const patchSubCard = (card: focusBoardUtils.FocusCard) => {
      if (card.id !== cardId) return card;
      if (isSubtaskDelete) {
        const delRes = deleteSubtaskRecursive(card.subtasks, subtaskId);
        if (!delRes.changed) return card;
        changed = true;
        editedLabelTitle = delRes.removedTitle || card.title;
        return { ...card, updatedAt: now, subtasks: delRes.list };
      }
      const res = updateSubtaskRecursive(card.subtasks, subtaskId, patchRaw);
      if (!res.changed) return card;
      changed = true;
      editedLabelTitle = res.updatedTitle || card.title;
      return { ...card, updatedAt: now, subtasks: res.list };
    };
    const nextActive = current.activeCards.map(patchSubCard);
    const nextHidden = current.hiddenCards.map(patchSubCard);
    if (!changed) {
      await reply.code(200).send({
        ok: true, board: current, snapshots: focusBoardUtils.readFocusTurnSnapshots({ bus, from: 'ch_web_api', botId }),
      });
      return true;
    }
    const nextBoard = { ...current, activeCards: nextActive, hiddenCards: nextHidden, updatedAt: now };
    const isNoteEdit = !isSubtaskDelete
      && (action === 'update_subtask_note' || 'userNote' in patchRaw || 'user_note' in patchRaw);
    focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard, skipSnapshot: true });
    recordFocusEditSnapshot({
      bus, botId, turnSessionId: current.turnSessionId, activeCards: nextActive,
      title: editedLabelTitle, isNoteEdit, at: now,
    });
    await reply.code(200).send({
      ok: true, board: nextBoard, snapshots: focusBoardUtils.readFocusTurnSnapshots({ bus, from: 'ch_web_api', botId }),
    });
    return true;
  };

  auth.post('/api/focus', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const targetBotId = recordUtils.readStringField({
      record: body, keys: ['channelId', 'channel_id', 'botId', 'bot_id'],
    }) || 'assistant';
    const action = (recordUtils.readStringField({ record: body, keys: ['action'] }) || 'add_card').toLowerCase();
    if (await handleFocusContentUpdate(targetBotId, action, body, reply)) return;
    if (action === 'set') {
      if (!Array.isArray(body.cards)) { await httpCore.fail(reply, 400, '参数 cards 必须为数组'); return; }
      const nextCards = body.cards
        .map((item) => focusBoardUtils.normalizeSingleFocusCard(item, 'user'))
        .filter((item) => item !== undefined);
      const board = focusBoardUtils.applyNextTurnFocus({ bus, from: 'ch_web_api', botId: targetBotId, nextCards });
      await reply.code(200).send({ ok: true, channelId: targetBotId, board });
      return;
    }
    if (action !== 'add_card' && action !== 'add') {
      await httpCore.fail(reply, 400, `不支持的聚焦画布创建操作：${action}`);
      return;
    }
    let rawCard: unknown = body.card;
    if (!recordUtils.isPlainObject(rawCard) && Array.isArray(body.cards)) rawCard = body.cards[0];
    if (!recordUtils.isPlainObject(rawCard) && typeof body.title === 'string') rawCard = body;
    const parsedCard = focusBoardUtils.normalizeSingleFocusCard(rawCard, 'user');
    if (parsedCard === undefined) { await httpCore.fail(reply, 400, '请提供有效的聚焦卡对象（至少包含 title）'); return; }
    const current = focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId: targetBotId });
    const cardToAdd = focusBoardUtils.preserveFocusCardNotes(parsedCard, [...current.activeCards,
      ...current.hiddenCards]);
    const activeBase = current.activeCards.filter((c) => !c.isOverflowBucket && c.id !== cardToAdd.id);
    const capped = focusBoardUtils.enforceFocusSlotsPreservingTrace([...activeBase, cardToAdd]);
    const activeIds = new Set(capped.activeCards.map((c) => c.id));
    const nextBoard = {
      ...current, activeCards: capped.activeCards,
      hiddenCards: current.hiddenCards.filter((c) => !activeIds.has(c.id)),
      overloadWarning: capped.overloadWarning, overloadMessage: capped.overloadMessage, updatedAt: Date.now(),
    };
    focusBoardUtils.writeFocusBoardState({ bus, from: 'ch_web_api', state: nextBoard });
    await reply.code(200).send({ ok: true, channelId: targetBotId, board: nextBoard });
  });

  auth.get('/api/focus/:botId', (req) => {
    const botId = httpCore.readParam(req, 'botId') || 'default';
    return {
      ok: true,
      board: focusBoardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId }),
      snapshots: focusBoardUtils.readFocusTurnSnapshots({ bus, from: 'ch_web_api', botId }),
    };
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
      const turnSessionId = recordUtils.readStringField({ record: body, keys: ['turnSessionId', 'turn_session_id'] });
      const messageId = recordUtils.readStringField({ record: body, keys: ['messageId', 'message_id'] });
      const turnLabel = recordUtils.readStringField({ record: body, keys: ['turnLabel', 'turn_label'] });
      const board = focusBoardUtils.applyNextTurnFocus({
        bus, from: 'ch_web_api', botId, nextCards,
        ...(turnSessionId.length > 0 ? { turnSessionId } : {}),
        ...(messageId.length > 0 ? { messageId } : {}),
        ...(turnLabel.length > 0 ? { turnLabel } : {}),
      });
      await reply.code(200).send({
        ok: true, board, snapshots: focusBoardUtils.readFocusTurnSnapshots({ bus, from: 'ch_web_api', botId }),
      });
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
      const focusActiveCount = nextActive.filter((c) => !focusBoardUtils.isTraceFocusCard(c)).length;
      const keepOverload = focusActiveCount >= focusBoardUtils.MAX_FOCUS_ACTIVE_CARDS && current.overloadWarning;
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
      const capped = focusBoardUtils.enforceFocusSlotsPreservingTrace([...activeBase, cardToShow]);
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
        const toggled = toggleSubtaskRecursive(card.subtasks, subtaskId);
        if (!toggled.changed) return card;
        changed = true;
        return { ...card, updatedAt: Date.now(), subtasks: toggled.list };
      });
      if (!changed) { await reply.code(200).send({ ok: true, board: current }); return; }
      await saveAndSend({ ...current, activeCards: nextActive, updatedAt: Date.now() });
      return;
    }

    if (await handleFocusContentUpdate(botId, action, body, reply)) return;

    await httpCore.fail(reply, 400, `不支持的聚焦画布操作：${action}`);
  });
}
