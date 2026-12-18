/** 会话属性、机器人归属、归档与标题管理。不发起推理。 */
import type { Bus } from '../Bus.ts';
import type {
  FrontScopeTarget,
  CreateSessionOptions,
  SessionInstance,
  SessionMeta,
  SessionRow,
  SessionState,
  SessionTitleSource,
  SetSessionArchivedInput,
  SetSessionArchivedResult,
  SetSessionTitleInput,
  SetSessionTitleResult,
  UpdateSessionTitleInput,
  SwitchCurrentBotInput,
} from '../types/Types.ts';
import * as boardUtils from '../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';


/** 运行期字段在写入和恢复时一律剔除。 */
export const TRANSIENT_EXTERNAL_META_KEYS = new Set([
  'externalTurnActive', 'externalDelivered', 'externalDeliveredText', 'externalTurnSteps', 'externalMaxTurnSteps',
]);


/** 前台范围判定的缺省值，数据库过滤与内存匹配保持一致。 */
export const FRONT_DEFAULTS = {
  channel: 'web', workspace: 'default', sender: 'user', executionMode: 'approve',
} as const;


/** 汇总当前消息或历史会话的作用域，避免不同入口对缺省字段采用不同回退值。 */
export function normalizeFrontScope(input: {
  channel: unknown;             /** 来源渠道 */
  botId: string;                /** 当前机器人 */
  workspace: unknown;           /** 当前工作区 */
  scopeKey: unknown;            /** 外部隔离域键 */
  sender: unknown;              /** 发言人 */
  model: string;                /** 模型 */
  executionMode: unknown;       /** 执行权限 */
  isOwner: unknown;             /** 主人身份 */
  sessionAudience: unknown;     /** 隔离受众 */
}): FrontScopeTarget {
  return {
    channel: recordUtils.readNonEmptyText({ value: input.channel, fallback: FRONT_DEFAULTS.channel }),
    botId: input.botId, model: input.model,
    workspace: recordUtils.readNonEmptyText({ value: input.workspace, fallback: FRONT_DEFAULTS.workspace }),
    sender: recordUtils.readNonEmptyText({ value: input.sender, fallback: FRONT_DEFAULTS.sender }),
    scopeKey: recordUtils.readNonEmptyText({ value: input.scopeKey }),
    executionMode: input.executionMode === 'auto' ? 'auto' : FRONT_DEFAULTS.executionMode,
    isOwner: input.isOwner === true,
    sessionAudience: recordUtils.readNonEmptyText({ value: input.sessionAudience }),
  };
}


/** 构造用于前台持续复用的唯一作用域键。 */
export function buildFrontScopeKey(target: FrontScopeTarget): string {
  return JSON.stringify([
    target.channel, target.botId, target.workspace, target.scopeKey, target.sender,
    target.model, target.executionMode, target.isOwner, target.sessionAudience,
  ]);
}


/** 从多个候选取值中读取第一个非空字符串（去除首尾空白）。 */
function readFirstNonEmptyText(candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return '';
}

/**
 * 依据 `CreateSessionOptions` 构建初始 `SessionRow`：过滤原型污染键、归一多 Bot 三列、还原归档/标题与思考强度。
 * 调用方：由 `Sessions.create` 在新建内存会话时调用；
 * 边界保护：历史持久化种子若残留 `running` 状态（进程异常退出所致），加载时统一降级为 `idle` 防止重入死锁。
 */
export function 构造初始会话行(input: {
  readonly id: string;                        /** 会话唯一 20 位 ID */
  readonly options?: CreateSessionOptions;    /** 可选创建/恢复参数 */
}): SessionRow {
  // 1. 归一化初始状态并过滤 meta 中的原型污染保留键
  const { id, options } = input;
  let initialState: SessionState = options?.seed?.state ?? 'idle';
  if (initialState === 'running') initialState = 'idle';

  const rawMeta = options?.seed?.meta ?? options?.meta;
  const initialMeta: SessionMeta = {};
  for (const [key, value] of Object.entries(rawMeta ?? {})) {
    if (!recordUtils.RESERVED_PROTO_KEYS.has(key)) initialMeta[key] = value;
  }


  // 2. 归一化多 Bot 归属三列（originBotId / currentBotId / handledBotIds）并回填 meta
  const originBotId = readFirstNonEmptyText([
    options?.originBotId, options?.seed?.originBotId, initialMeta.originBotId, initialMeta.botId,
  ]);
  const currentBotId = readFirstNonEmptyText([
    options?.currentBotId, options?.seed?.currentBotId, initialMeta.currentBotId, initialMeta.botId, originBotId,
  ]);
  const rawHandled = options?.handledBotIds ?? options?.seed?.handledBotIds ?? initialMeta.handledBotIds;
  const handledBotIds = recordUtils.规整去重标识列表({
    rawList: rawHandled,
    ensureIds: [originBotId, currentBotId],
  });
  if (originBotId.length > 0) initialMeta.originBotId = originBotId;
  if (currentBotId.length > 0) initialMeta.currentBotId = currentBotId;
  if (handledBotIds.length > 0) initialMeta.handledBotIds = [...handledBotIds];


  // 3. 合并归档标记、标题元数据与思考强度，组装完整初始 SessionRow
  let initialArchived = initialState === 'archived' || initialMeta.archived === true;
  if (options?.seed !== undefined) {
    if (options.seed.archived === true) initialArchived = true;
    if (options.seed.archivedAt !== undefined) initialMeta.archivedAt = options.seed.archivedAt;
    if (options.seed.title !== undefined) initialMeta.title = options.seed.title;
    if (options.seed.titleSource !== undefined) initialMeta.titleSource = options.seed.titleSource;
  }
  if (initialArchived) initialMeta.archived = true;
  if (typeof initialMeta.title === 'string') {
    if (initialMeta.titleSource === 'auto') initialMeta.title = boardUtils.clampTopicTitleNoPunct(initialMeta.title);
    else initialMeta.title = boardUtils.normalizeSessionTitle(initialMeta.title);
  }

  const rawEffort = options?.thinkingEffort ?? options?.seed?.thinkingEffort ?? initialMeta.thinkingEffort;
  initialMeta.thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });

  return {
    id,
    kind: options?.kind ?? 'front',
    model: options?.model ?? '',
    state: initialState,
    steps: options?.seed?.steps ?? 0,
    reply: options?.seed?.reply ?? '',
    originBotId,
    currentBotId,
    handledBotIds,
    archived: initialArchived,
    meta: initialMeta,
  };
}

/**
 * 校验并执行当前处理机器人切换（更新 `originBotId` / `currentBotId` / `handledBotIds` 与 `meta.botName`）。
 * 调用方：由 `Session.switchCurrentBot` 在多 Bot 接力或前端手动切换机器人时调用；返回是否发生实质字段变更。
 */
export function applySwitchCurrentBot(params: {
  readonly bus: Bus;                        /** 总线显式门面 */
  readonly row: SessionRow;                 /** 目标会话状态行 */
  readonly input: SwitchCurrentBotInput;    /** 机器人切换入参 */
}): boolean {
  // 1. 校验未归档状态及 botId 合法性，补齐首任 originBotId
  const { bus, row, input } = params;
  if (row.state === 'archived' || row.archived === true) throw new Error(`会话 ${row.id} 已归档，禁止切换处理机器人`);
  if (typeof input !== 'object' || input === null || typeof input.botId !== 'string') {
    throw new Error('切换当前处理机器人必须提供字符串类型的 botId');
  }
  const nextBotId = input.botId.trim();
  if (nextBotId.length === 0) throw new Error('切换当前处理机器人时 botId 不能为空');
  if (row.originBotId.length === 0) row.originBotId = nextBotId;


  // 2. 解析目标机器人展示名（显式传入优先，否则经 resources.pickBot 查询，离线回退 botId）
  let nextBotName = nextBotId;
  if (typeof input.botName === 'string' && input.botName.trim().length > 0) {
    nextBotName = input.botName.trim();
  } else {
    let picked: { readonly name: string } | undefined;
    try {
      picked = bus.CallFn({
        from: 'sessions', plugin: 'resources', fn: 'pickBot', args: [nextBotId], reason: '切换当前处理机器人时同步解析最新机器人展示名称',
      });
    } catch {
      // 独立测试场景未挂载 resources 时回退使用 botId 作为展示名称。
    }
    if (picked !== undefined && picked.name.trim().length > 0) nextBotName = picked.name.trim();
  }


  // 3. 写回多 Bot 轨迹与扩展元数据，返回是否发生真实变更
  const changed = row.currentBotId !== nextBotId || row.meta.botName !== nextBotName;
  row.currentBotId = nextBotId;
  if (!row.handledBotIds.includes(nextBotId)) row.handledBotIds.push(nextBotId);
  row.meta.originBotId = row.originBotId;
  row.meta.currentBotId = row.currentBotId;
  row.meta.handledBotIds = [...row.handledBotIds];
  row.meta.botId = nextBotId;
  row.meta.botName = nextBotName;
  return changed;
}

/** 安全探测 session-store 插件当前是否已挂载在线。 */
function isSessionStoreOnline(bus: Bus): boolean {
  try {
    return bus.CallFn({
      from: 'sessions', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
      reason: '更新会话归档状态或标题前检查 session-store 插件是否在线',
    });
  } catch {
    return false;
  }
}

/** 校验并提取合法会话编号。 */
function assertValidSessionId(rawSessionId: unknown): string {
  if (typeof rawSessionId !== 'string') throw new Error('sessionId 必须为字符串');
  const cleanId = rawSessionId.trim();
  if (!recordUtils.SAFE_SESSION_ID_RE.test(cleanId)) throw new Error(`无效的 sessionId：${cleanId}`);
  return cleanId;
}

/** 将已确认生效的标题、来源与更新时间同步写入内存会话扩展字段。 */
function syncMemoryTitleState(
  session: SessionInstance,
  title: string,
  titleSource: SessionTitleSource,
  titleUpdatedAt: number,
): void {
  session.写入扩展数据({ key: 'title', value: title });
  session.写入扩展数据({ key: 'titleSource', value: titleSource });
  session.写入扩展数据({ key: 'titleUpdatedAt', value: titleUpdatedAt });
}

/**
 * 设置会话归档隐藏或恢复状态：校验参数、停止在途运行会话、经 `sessionStore` 落盘并同步内存缓存。
 * 调用方：由 `Sessions.setArchived` 调用；若数据库离线且内存也不存在该会话则报错。
 */
export async function applySetSessionArchived(params: {
  readonly bus: Bus;                                   /** 总线门面 */
  readonly memSession: SessionInstance | undefined;    /** 可选内存会话实例 */
  readonly input: SetSessionArchivedInput;             /** 归档设置入参 */
}): Promise<SetSessionArchivedResult> {
  // 1. 校验参数并在归档 running 会话前先触发安全停跑
  const { bus, memSession, input } = params;
  if (!recordUtils.isPlainObject(input)) throw new Error('设置会话归档状态入参必须为对象');
  const sessionId = assertValidSessionId(input.sessionId);
  if (typeof input.archived !== 'boolean') throw new Error('archived 必须为布尔值');
  const archivedAt = input.archived ? Date.now() : 0;

  if (memSession !== undefined && input.archived && memSession.row.state === 'running') {
    memSession.stop('会话已归档隐藏');
  }


  // 2. 优先经 sessionStore 持久化，并回写内存会话快照与扩展字段
  let result: SetSessionArchivedResult = { sessionId, archived: input.archived, archivedAt };
  const storeOnline = isSessionStoreOnline(bus);
  if (storeOnline) {
    result = await bus.CallFn({
      from: 'sessions', plugin: 'sessionStore', fn: 'updateSessionArchiveState',
      args: [{ sessionId, archived: input.archived, archivedAt }], reason: '更新会话归档隐藏状态并持久化写入 sessions.ext_json',
    });
  }
  if (!storeOnline && memSession === undefined) throw new Error(`会话不存在：${sessionId}`);
  if (memSession !== undefined) {
    memSession.row.archived = result.archived;
    if (!result.archived && memSession.row.state === 'archived') memSession.row.state = 'stopped';
    memSession.写入扩展数据({ key: 'archived', value: result.archived });
    memSession.写入扩展数据({ key: 'archivedAt', value: result.archivedAt });
  }
  return result;
}

/** 标题统一在内存与持久化写队列内检查人工优先级，以当前记录为准。 */
export function decideSessionTitle(input: UpdateSessionTitleInput, previous: Record<string, unknown>) {
  const { sessionId, source } = input;
  const oldTitle = recordUtils.readNonEmptyText({ value: previous.title });
  let oldSource: SessionTitleSource = '';
  if (oldTitle && (previous.titleSource === 'manual' || previous.titleSource === 'auto')) {
    oldSource = previous.titleSource;
  }
  const at = previous.titleUpdatedAt;
  let titleUpdatedAt = 0;
  if (typeof at === 'number' && at > 0 && Number.isFinite(at)) titleUpdatedAt = at;
  let title = boardUtils.normalizeSessionTitle(input.title);
  if (source === 'auto') title = boardUtils.clampTopicTitleNoPunct(input.title);
  if (source === 'auto' && (oldSource === 'manual' || !title)) {
    return { changed: false, result: { sessionId, title: oldTitle, titleSource: oldSource, titleUpdatedAt } };
  }
  const titleSource: SessionTitleSource = title ? source : '';
  titleUpdatedAt = title ? input.updatedAt : 0;
  return { changed: true, result: { sessionId, title, titleSource, titleUpdatedAt } };
}


/**
 * 设置会话简短目的标题：规范化文本、保护手动标题不被自动覆盖、同步内存并经 `sessionStore` 落盘。
 * 调用方：由 `Sessions.setTitle` 调用（来自前端手动改名或模型自动概括标题）。
 */
export async function applySetSessionTitle(params: {
  readonly bus: Bus;                                   /** 总线门面 */
  readonly memSession: SessionInstance | undefined;    /** 可选内存会话实例 */
  readonly input: SetSessionTitleInput;                /** 标题设置入参 */
}): Promise<SetSessionTitleResult> {
  // 1. 校验参数并对内存态已有的手动标题执行防自动覆盖保护
  const { bus, memSession, input } = params;
  if (!recordUtils.isPlainObject(input)) throw new Error('设置会话标题入参必须为对象');
  const sessionId = assertValidSessionId(input.sessionId);
  if (typeof input.title !== 'string') throw new Error('title 必须为字符串');
  if (input.source !== 'auto' && input.source !== 'manual') throw new Error('source 必须为 auto 或 manual');

  const decision = decideSessionTitle({ ...input, sessionId, updatedAt: Date.now() }, memSession?.row.meta ?? {});
  if (!decision.changed && memSession) return decision.result;
  const { title: nextTitle, titleSource: nextSource, titleUpdatedAt: nextUpdatedAt } = decision.result;
  if (isSessionStoreOnline(bus)) {
    const persisted = await bus.CallFn({
      from: 'sessions', plugin: 'sessionStore', fn: 'updateSessionTitle',
      args: [{ sessionId, title: nextTitle, source: input.source, updatedAt: nextUpdatedAt }],
      reason: '更新会话目的标题并持久化写入 sessions.ext_json',
    });
    if (memSession !== undefined) {
      syncMemoryTitleState(memSession, persisted.title, persisted.titleSource, persisted.titleUpdatedAt);
    }
    return persisted;
  }
  if (memSession === undefined) throw new Error(`会话不存在：${sessionId}`);
  syncMemoryTitleState(memSession, nextTitle, nextSource, nextUpdatedAt);
  return { sessionId, title: nextTitle, titleSource: nextSource, titleUpdatedAt: nextUpdatedAt };
}


/** 从会话 meta 中提取分配对话审计关联字段（sessionRole / dispatcherSessionId / Target / Action）。 */
export function extractDispatcherMetaFields(meta: Record<string, unknown>): {
  readonly sessionRole?: string;                  /** 会话角色 */
  readonly dispatcherSessionId?: string;          /** 分配审计会话编号 */
  readonly dispatcherTargetSessionId?: string;    /** 分配目标会话编号 */
  readonly dispatcherAction?: string;             /** 话题分配动作 */
} {
  const lastRoute = recordUtils.toPlainObject(meta.lastTopicRoute);
  const sessionRole = recordUtils.readOptionalText({ record: meta, key: 'sessionRole' });
  const dispatcherSessionId = recordUtils.readOptionalText({ record: meta, key: 'dispatcherSessionId' })
    ?? recordUtils.readOptionalText({ record: lastRoute, key: 'dispatcherSessionId' });
  const dispatcherTargetSessionId = recordUtils.readOptionalText({ record: meta, key: 'dispatcherTargetSessionId' });
  const dispatcherAction = recordUtils.readOptionalText({ record: meta, key: 'dispatcherAction' })
    ?? recordUtils.readOptionalText({ record: lastRoute, key: 'mode' });
  return {
    ...(sessionRole !== undefined ? { sessionRole } : {}),
    ...(dispatcherSessionId !== undefined ? { dispatcherSessionId } : {}),
    ...(dispatcherTargetSessionId !== undefined ? { dispatcherTargetSessionId } : {}),
    ...(dispatcherAction !== undefined ? { dispatcherAction } : {}),
  };
}
