/**
 * 积木 AI 会话运行时引擎（归属 `src/sessions/`，专属 `Sessions` 骨架，v0.8.106）：
 * 1. 切片日志与作用域：`runInSessionScope` 与 `SessionTraceSink` 接管带会话编号的总线日志，
 *    路由输出至 `logs/sessions/<id>.log` 及 N 层调用树 `logs/sessions/<id>.trace.jsonl`；
 * 2. 状态构造与元数据：提供 `构造初始会话行`、`applySwitchCurrentBot`、`applySetSessionArchived`、`applySetSessionTitle`；
 * 3. 会话缓存：提供 `createOrReuseSession`；
 * 4. 上下游协作：
 *    - 上游调用方：由 `src/sessions/Sessions.ts` 独占委托调用；
 *    - 下游协作者：通过 `Bus` 联动 `tools`、`resources`、`sessionStore`，并调用 `src/trace/Tracer.ts` 格式化轨迹步骤。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Bus } from '../Bus.ts';
import * as tracer from '../trace/Tracer.ts';
import type { BusTraceRecord, BusTraceScopeQuery, BusTraceSink } from '../types/BusTypes.ts';
import type {
  AppendMessageInput,
  CreateSessionOptions,
  ExternalSessionMessageInput,
  QueuedAppendMessage,
  RunningSessionQuery,
  SessionInstance,
  SessionInstanceFilter,
  SessionMeta,
  SessionRow,
  SessionState,
  SessionTitleSource,
  SetSessionArchivedInput,
  SetSessionArchivedResult,
  SetSessionTitleInput,
  SetSessionTitleResult,
  SwitchCurrentBotInput,
} from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';

//==========================================================
//  0. 模块常量
//==========================================================

/** 会话目的标题最大保留字符数（超出后自动裁剪，保证侧边栏单行展示整洁）。 */
const MAX_SESSION_TITLE_CHARS = 30;

//==========================================================
//  1. 切片日志作用域与单会话两级切片日志接管器（原 SessionTraceSink）
//==========================================================

/** 在合法会话编号对应的 Bus 异步作用域内执行回调（非法会话 ID 时透传直跑不污染作用域）。 */
export function runInSessionScope<T>(input: {
  readonly bus: Bus;             /** 强类型总线门面 */
  readonly sessionId: string;    /** 目标会话编号 */
  readonly fn: () => T;          /** 业务执行回调 */
}): T {
  if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return input.fn();
  return input.bus.RunWithScope({ scopeId: input.sessionId, fn: input.fn });
}

/**
 * 从跨插件方法调用的实参列表中提取归属会话编号。
 * 边界保护：仅对 `sessions` / `sessionStore` 允许直接匹配裸字符串参数，避免普通文件路径或文本参数误判为会话 ID。
 */
function extractSessionIdFromArgs(plugin: string | undefined, args: readonly unknown[] | undefined): string {
  if (args === undefined) return '';
  const allowBareString = plugin === 'sessions' || plugin === 'sessionStore';
  for (const arg of args) {
    if (typeof arg === 'string' && !allowBareString) continue;
    const extractedSid = tracer.ExtractSessionId(arg);
    if (extractedSid.length > 0) return extractedSid;
  }
  return '';
}

/** 单会话两级切片日志接管器：挂载到 Bus.SetTraceSink，将带会话归属的日志切片至 logs/sessions/<id>.log。 */
export class SessionTraceSink implements BusTraceSink {
  private readonly bus: Bus;                                       /** 总线显式门面引用 */
  private readonly sessionsLogDirPath: string;                     /** 单会话切片日志子目录绝对路径 */
  private readonly announcedSessions = new Set<string>();          /** 已在总日志登记 [SESSION] 指针的集合 */
  private readonly sessionTraceSeq = new Map<string, number>();    /** 单会话 .trace.jsonl 递增序号表 */
  private sessionsDirReady = false;                                /** 切片日志子目录是否已完成懒创建 */

  /** 构造单会话切片日志接管器（从 Bus 日志根目录推导 sessions 子目录）。 */
  constructor(deps: {
    readonly bus: Bus;  /** 强类型总线门面 */
  }) {
    this.bus = deps.bus;
    this.sessionsLogDirPath = '';
    if (deps.bus.logDirPath.length > 0) this.sessionsLogDirPath = path.join(deps.bus.logDirPath, 'sessions');
  }

  /** 获取指定会话对应的结构化 N 层调用树轨迹文件绝对路径（logs/sessions/<id>.trace.jsonl）。 */
  getSessionTracePath(sessionId: string): string {
    if (this.sessionsLogDirPath.length === 0 || !recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) return '';
    return path.join(this.sessionsLogDirPath, `${sessionId}.trace.jsonl`);
  }

  /** 清除指定会话在切片日志接管器中的登记状态（供物理删除会话后防残留计数）。 */
  forgetSession(sessionId: string): void {
    this.announcedSessions.delete(sessionId);
    this.sessionTraceSeq.delete(sessionId);
  }

  /** 获取指定会话对应的单会话切片日志绝对路径（禁用落盘或编号非法时返回空串）。 */
  getSessionLogPath(sessionId: string): string {
    if (this.sessionsLogDirPath.length === 0 || !recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) return '';
    return path.join(this.sessionsLogDirPath, `${sessionId}.log`);
  }

  /** 推导当前总线调用或事件记录归属的合法会话编号。 */
  resolveScopeId(input: BusTraceScopeQuery): string {
    if (input.kind === 'CALL' && (
      input.member === 'getLogPath' || input.member === 'deleteSession'
      || input.member === 'deleteBotMessage' || input.member === 'evict'
    )) return '';
    if (input.kind === 'CALL' && input.result === undefined && (
      input.member === 'getSessionDetail' || input.member === 'peek'
    )) return '';
    if (input.kind === 'CALL' && input.plugin === 'resources' && input.member === 'getRuntimeDir') return '';
    if (recordUtils.SAFE_SESSION_ID_RE.test(input.activeScopeId)) return input.activeScopeId;
    if (input.kind === 'CALL') {
      const fromArgs = extractSessionIdFromArgs(input.plugin, input.args);
      if (fromArgs.length > 0) return fromArgs;
      return input.result !== undefined ? tracer.ExtractSessionId(input.result) : '';
    }
    if (input.kind === 'EMIT' || input.kind === 'HANDLE') return tracer.ExtractSessionId(input.payload);
    return '';
  }

  /**
   * 接管带合法会话归属的总线日志：登记唯一 `[SESSION]` 指针、按需补打 `[ENTRY]` 并路由至单会话切片与轨迹文件。
   * 调用方：由 `Tracer.writeRecord` 在每条总线日志落盘前优先尝试接管；返回 `true` 表示已接管不再重复写入总日志。
   */
  writeRecord(record: BusTraceRecord): boolean {
    // 1. 校验会话编号合法性并懒创建单会话切片文件
    if (!recordUtils.SAFE_SESSION_ID_RE.test(record.scopeId)) return false;
    const sessionId = record.scopeId;
    const sessionLogFile = this.ensureSessionSliceFile(sessionId);


    // 2. 若为首次创建会话且附带入站快照，先补写首行 [ENTRY] 入口轨迹
    const isSessionCreate = record.kind === 'CALL'
      && record.plugin === 'sessions'
      && record.member === 'create'
      && record.error === undefined;
    if (isSessionCreate && !this.announcedSessions.has(sessionId) && record.args !== undefined) {
      const entryLine = tracer.FormatOptionalEntryLine({ args: record.args });
      if (entryLine.length > 0) {
        this.announceSessionPointer(sessionId);
        this.bus.WriteDirectLine({ line: entryLine, targetFile: sessionLogFile });
      }
    }


    // 3. 在总日志登记一次 [SESSION] 指针，并同步落盘文本切片与结构化 JSONL 轨迹
    this.announceSessionPointer(sessionId);
    this.bus.WriteDirectLine({ line: record.line, targetFile: sessionLogFile });
    this.appendStructuredTrace(sessionId, record);
    return true;
  }

  /** 从已有 .trace.jsonl 尾部恢复最大步骤序号（用于重启续聊衔接序号）。 */
  private readLastSeqFromFile(traceFile: string): number {
    if (!fs.existsSync(traceFile)) return 0;
    try {
      const existingLines = fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/u);
      for (let index = existingLines.length - 1; index >= 0; index -= 1) {
        const rawLine = existingLines[index];
        if (rawLine === undefined || rawLine.trim().length === 0) continue;
        const parsed: unknown = JSON.parse(rawLine);
        if (recordUtils.isPlainObject(parsed) && typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)) {
          return parsed.seq;
        }
      }
      return existingLines[0] !== '' ? existingLines.length : 0;
    } catch {
      return 0;
    }
  }

  /** 分配指定会话在 .trace.jsonl 中的单调递增步骤序号（支持重启续聊衔接磁盘已有序号）。 */
  private allocateTraceSeq(sessionId: string, traceFile: string): number {
    const current = this.sessionTraceSeq.get(sessionId) ?? this.readLastSeqFromFile(traceFile);
    const nextSeq = current + 1;
    this.sessionTraceSeq.set(sessionId, nextSeq);
    return nextSeq;
  }

  /** 将结构化 N 层轨迹步骤追加写入 <sessionId>.trace.jsonl。 */
  private appendStructuredTrace(sessionId: string, record: BusTraceRecord): void {
    const traceFile = this.getSessionTracePath(sessionId);
    if (traceFile.length === 0 || record.kind === 'CUSTOM') return;
    const isEmptyLookup = record.kind === 'CALL'
      && (record.member === 'get' || record.member === 'getSessionDetail')
      && record.result === undefined;
    if (record.rootEntry !== undefined && !isEmptyLookup && !record.rootEntry.flushedSessions.has(sessionId)) {
      record.rootEntry.flushedSessions.add(sessionId);
      const entryStep = tracer.BuildEntryStep({
        seq: this.allocateTraceSeq(sessionId, traceFile),
        rootEntry: record.rootEntry,
        fallbackMeta: tracer.ExtractEntryFallbackMeta(record),
      });
      fs.appendFileSync(traceFile, `${JSON.stringify(entryStep)}\n`, 'utf8');
    }
    const step = tracer.BuildTraceStep({ seq: this.allocateTraceSeq(sessionId, traceFile), record });
    fs.appendFileSync(traceFile, `${JSON.stringify(step)}\n`, 'utf8');
  }

  /** 按需懒创建 sessions 切片日志目录并返回目标会话切片文件绝对路径。 */
  private ensureSessionSliceFile(sessionId: string): string {
    if (this.sessionsLogDirPath.length === 0) return '';
    if (!this.sessionsDirReady) {
      fs.mkdirSync(this.sessionsLogDirPath, { recursive: true });
      this.sessionsDirReady = true;
    }
    return this.getSessionLogPath(sessionId);
  }

  /** 确保单会话首次产生切片日志时，在每日总日志中仅登记一条清晰的 [SESSION] 指针行。 */
  private announceSessionPointer(sessionId: string): void {
    if (this.announcedSessions.has(sessionId)) return;
    this.announcedSessions.add(sessionId);
    const clock = tracer.FormatClockMs(new Date());
    const pointerLine = `│ ${clock} [SESSION] ${sessionId} | 新对话已切片记录 -> 详看 logs/sessions/${sessionId}.log`;
    this.bus.WriteDirectLine({ line: pointerLine, targetFile: this.bus.logFilePath });
  }
}

//==========================================================
//  2. 会话状态行构造、多 Bot 归属与归档/标题维护（原 StateHelper）
//==========================================================

/** 从多个候选取值中读取第一个非空字符串（去除首尾空白）。 */
function readFirstNonEmptyText(candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return '';
}

/** 刷新 Map 条目的最近使用缓存顺序（删后重插移到队尾）。 */
export function 刷新缓存顺序<K, V>(input: {
  readonly map: Map<K, V>;    /** 目标缓存 Map 容器 */
  readonly key: K;            /** 条目键名 */
  readonly value: V;          /** 条目值对象 */
}): void {
  input.map.delete(input.key);
  input.map.set(input.key, input.value);
}

/**
 * 依据 `CreateSessionOptions` 构建初始 `SessionRow`：过滤原型污染键、归一多 Bot 三列、还原归档/标题与思考强度。
 * 调用方：由 `createOrReuseSession` 在新建内存会话时调用；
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

/** 将外置中继已落盘的消息与状态同步至内存会话快照（仅更新内存，不派发持久化事件防回环）。 */
export function applyExternalSessionMessage(params: {
  readonly session: SessionInstance;              /** 内存会话实例 */
  readonly input: ExternalSessionMessageInput;    /** 外置消息入参 */
}): void {
  const { session, input } = params;
  session.messages.push({ role: input.role, text: input.text, timestamp: input.timestamp });
  if (input.role === 'assistant') session.row.reply = input.text;
  if (input.state !== undefined) {
    session.row.state = input.state;
    return;
  }
  if (input.role === 'assistant') session.row.state = 'done';
}

/** 归一化读取会话扩展元数据中的生效工作区编号（优先 workspaceId，兼容回退 workspace）。 */
export function resolveSessionWorkspaceId(session: SessionInstance): string {
  const rawWsId = session.读取扩展数据('workspaceId');
  if (typeof rawWsId === 'string' && rawWsId.trim().length > 0) return rawWsId.trim();
  const rawWs = session.读取扩展数据('workspace');
  if (typeof rawWs === 'string' && rawWs.trim().length > 0) return rawWs.trim();
  return '';
}

/** 规范化会话目的标题为单行纯文本（去除换行与首尾空白，截断至最多 30 个字符）。 */
export function normalizeSessionTitle(rawTitle: string): string {
  const singleLine = rawTitle.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  if (singleLine.length <= MAX_SESSION_TITLE_CHARS) return singleLine;
  return singleLine.slice(0, MAX_SESSION_TITLE_CHARS).trim();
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

  const normalizedTitle = normalizeSessionTitle(input.title);
  if (memSession !== undefined) {
    const rawTitle = memSession.读取扩展数据('title');
    let memTitle = '';
    if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) memTitle = normalizeSessionTitle(rawTitle);
    const rawSource = memSession.读取扩展数据('titleSource');
    let memSource: SessionTitleSource = '';
    if (memTitle.length > 0 && (rawSource === 'auto' || rawSource === 'manual')) memSource = rawSource;
    const rawUpdatedAt = memSession.读取扩展数据('titleUpdatedAt');
    let memUpdatedAt = 0;
    if (typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0) {
      memUpdatedAt = rawUpdatedAt;
    }
    if (input.source === 'auto' && memSource === 'manual' && memTitle.length > 0) {
      return { sessionId, title: memTitle, titleSource: 'manual', titleUpdatedAt: memUpdatedAt };
    }
    if (input.source === 'auto' && normalizedTitle.length === 0) {
      return { sessionId, title: memTitle, titleSource: memSource, titleUpdatedAt: memUpdatedAt };
    }
  }


  // 2. 计算待写入字段（手动清空时重置来源与时间戳），并持久化及同步内存快照
  let nextTitle = normalizedTitle;
  let nextSource: SessionTitleSource = input.source;
  let nextUpdatedAt = Date.now();
  if (input.source === 'manual' && normalizedTitle.length === 0) {
    nextTitle = '';
    nextSource = '';
    nextUpdatedAt = 0;
  }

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

//==========================================================
//  3. 筛选、消息入队与缓存管理（原 LoopHelper + TurnHelper）
//==========================================================

/** 按可选机器人、工作区与运行状态条件只读筛选内存会话实例列表（不改写 LRU 缓存顺序）。 */
export function 筛选会话实例(input: {
  readonly sessions: Iterable<SessionInstance>;    /** 内存会话集合 */
  readonly filter?: SessionInstanceFilter;         /** 可选多维度过滤条件 */
}): SessionInstance[] {
  // 1. 归一化过滤维度参数（空串表示不过滤该维度）
  const filter = input.filter;
  const botFilter = typeof filter?.botId === 'string' ? filter.botId.trim() : '';
  const wsFilter = typeof filter?.workspaceId === 'string' ? filter.workspaceId.trim() : '';
  const stateFilter = filter?.state;


  // 2. 逐条按状态、机器人归属与工作区进行平坦筛选
  const matched: SessionInstance[] = [];
  for (const session of input.sessions) {
    if (stateFilter !== undefined && session.row.state !== stateFilter) continue;
    if (wsFilter.length > 0 && session.getWorkspaceId() !== wsFilter) continue;
    const rawBot = botFilter.length > 0 ? session.读取扩展数据('botId') : '';
    const cleanBot = typeof rawBot === 'string' ? rawBot.trim() : '';
    const sessionBotId = cleanBot.length > 0 ? cleanBot : 'default';
    if (botFilter.length > 0 && sessionBotId !== botFilter) continue;
    matched.push(session);
  }
  return matched;
}

/** 筛选同一机器人、同一隔离域及同工作区下正在运行的内存会话实例（按 20 位 ID 升序）。 */
export function 筛选运行中同Bot会话(input: {
  readonly sessions: Iterable<SessionInstance>;    /** 内存会话集合 */
  readonly query: RunningSessionQuery;             /** 运行中会话查询条件 */
}): SessionInstance[] {
  const matched: SessionInstance[] = [];
  const expectedScope = typeof input.query.scopeKey === 'string' ? input.query.scopeKey : '';
  let expectedWorkspace = '';
  if (typeof input.query.workspaceId === 'string') expectedWorkspace = input.query.workspaceId.trim();
  for (const session of input.sessions) {
    if (session.row.state !== 'running' || session.row.id === input.query.excludeId) continue;
    if (session.读取扩展数据('botId') !== input.query.botId) continue;
    const rawScope = session.读取扩展数据('scopeKey');
    const sessionScope = typeof rawScope === 'string' ? rawScope : '';
    const wsOk = expectedWorkspace.length === 0 || session.getWorkspaceId() === expectedWorkspace;
    if (sessionScope === expectedScope && wsOk) matched.push(session);
  }
  matched.sort((left, right) => left.row.id.localeCompare(right.row.id));
  return matched;
}

/** 校验会话未归档与消息入参，将用户消息推入待搬运队列 appendMessages。 */
export function enqueueSessionAppend(params: {
  readonly row: SessionRow;                          /** 会话状态行 */
  readonly appendMessages: QueuedAppendMessage[];    /** 待搬运队列 */
  readonly input: AppendMessageInput;                /** 追加消息入参 */
}): void {
  if (params.row.state === 'archived' || params.row.archived === true) {
    throw new Error(`会话 ${params.row.id} 已归档，禁止追加消息`);
  }
  if (typeof params.input !== 'object' || params.input === null || typeof params.input.content !== 'string') {
    throw new Error('追加消息必须提供字符串类型的 content 字段');
  }
  let createdAt = Date.now();
  const rawTs = params.input.createdAt;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) createdAt = rawTs;
  params.appendMessages.push({ role: 'user', content: params.input.content, createdAt });
}

/**
 * 创建或按 ID 复用内存会话实例，加载历史种子并在超出容量上限时按 LRU 淘汰最旧空闲会话。
 * 保护策略：仅淘汰非 running、非循环互斥中且待搬运队列为空的会话，防止误删活跃对话。
 */
export function createOrReuseSession<T extends SessionInstance>(params: {
  readonly sessionRecords: Map<string, T>;         /** 内存会话缓存表 */
  readonly maxCachedSessions: number;              /** 最大缓存容量 */
  readonly options?: CreateSessionOptions;         /** 可选创建/恢复参数 */
  readonly instantiate: (row: SessionRow) => T;    /** 会话实例工厂 */
}): T {
  // 1. 生成或复用会话 ID；命中缓存时更新可选模型并刷新 LRU 顺位
  let sessionId = typeof params.options?.id === 'string' ? params.options.id.trim() : '';
  if (sessionId.length === 0) sessionId = recordUtils.generateId20();
  const existing = params.sessionRecords.get(sessionId);
  if (existing !== undefined) {
    if (params.options?.model !== undefined) existing.row.model = params.options.model;
    刷新缓存顺序({ map: params.sessionRecords, key: sessionId, value: existing });
    return existing;
  }


  // 2. 实例化新会话并装载历史种子消息，登记到 LRU 队尾
  const created = params.instantiate(构造初始会话行({ id: sessionId, options: params.options }));
  if (params.options?.seed?.messages !== undefined) created.messages.push(...params.options.seed.messages);
  刷新缓存顺序({ map: params.sessionRecords, key: sessionId, value: created });


  // 3. 超出缓存上限时从队头起淘汰空闲且无排队消息的旧会话
  if (params.sessionRecords.size <= params.maxCachedSessions) return created;
  for (const [id, session] of params.sessionRecords.entries()) {
    if (params.sessionRecords.size <= params.maxCachedSessions) break;
    if (session.row.state !== 'running' && !session.loopRunning && session.appendMessages.length === 0) {
      params.sessionRecords.delete(id);
    }
  }
  return created;
}

/** 批量停止当前全部处于 running 状态的内存会话（单场异常绝不阻断其余会话停机）。 */
export function stopAllRunningSessions(params: {
  readonly sessions: Iterable<SessionInstance>;    /** 内存会话集合 */
  readonly reason?: string;                        /** 终止原因 */
}): number {
  let stopReason = '服务停机';
  if (typeof params.reason === 'string' && params.reason.trim().length > 0) stopReason = params.reason.trim();
  let stoppedCount = 0;
  for (const session of params.sessions) {
    if (session.row.state !== 'running' || session.row.archived === true) continue;
    try {
      session.stop(stopReason);
      stoppedCount += 1;
    } catch {
      // 忽略单场会话状态异常，确保停机时其余全部运行中会话均能收敛停止。
    }
  }
  return stoppedCount;
}
