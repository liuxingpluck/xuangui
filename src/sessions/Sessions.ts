/**
 * 积木 AI 会话骨架插件（Cordis Service: `sessions`，v0.8.106）：
 * 1. 核心职责：管理单场会话状态机、`appendMessages` 排队、单循环互斥主循环、内存 LRU 缓存与单会话切片日志接管；
 * 2. 会话只持有数据与入队入口，推进逻辑统一交给 flows/RunSessionFlow.ts。
 * 3. 核心导出：`Session`（单场会话实例类）、`Sessions`（会话管理骨架插件及静态能力清单 `Sessions.manifest`）；
 * 4. 上下游协作：
 *    - 上游调用方：由 `src/Main.ts` 装配，被 `cli`、`web-api`、`feishu`、`scheduler`、`builtin-tools` 等插件经 Bus 驱动；
 *    - 只广播消息与状态变化，主循环负责派发模型和工具关口。
 */
import * as cordis from 'cordis';
import type { Bus } from '../Bus.ts';
import type * as types from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as flow from '../flows/RunSessionFlow.ts';
import * as runtime from './SessionRuntime.ts';

//==========================================================
// 一、缓存常量与单场会话实例类（Session）
//==========================================================

/** 默认内存中保留的最近会话上限（超出时按 LRU 优先淘汰空闲且队列为空的旧会话）。 */
const DEFAULT_MAX_CACHED_SESSIONS = 200;

/**
 * 单场会话实例：持有正式消息历史、待搬运追加队列与单循环互斥主循环。
 * 调用方：由 `Sessions.create` 统一实例化并缓存，供各渠道与工具插件发送消息、触发推理与读取状态。
 */
export class Session implements types.SessionInstance {
  readonly row: types.SessionRow;                               /** 会话状态行快照 */
  readonly messages: types.SessionMessage[] = [];               /** 正式会话消息历史 */
  readonly appendMessages: types.QueuedAppendMessage[] = [];    /** 待搬运用户追加队列 */
  private readonly bus: Bus;                                    /** 总线显式门面实例 */
  private readonly turn: flow.会话流程参数;                           /** 由唯一主流程管理的运行状态和写入入口 */

  /** 构造单场会话实例（由 Sessions.create 统一创建与缓存）。 */
  constructor(bus: Bus, row: types.SessionRow) {
    this.bus = bus;
    this.row = row;
    this.turn = {
      bus, session: this,
      ctrl: {
        loopRunning: false, stopRequested: false, rerunRequested: false,
        runGeneration: 0, runStartedAt: 0,
        abortController: undefined, activeRunPromise: undefined, pendingRerunPromise: undefined,
      },
      写入历史: (message) => this.追加消息(message),
      切换状态: (state) => this.切换状态(state),
      接收排队消息: () => this.接收排队消息(),
    };
  }

  /** 最近一次进入 running 的毫秒时间戳。 */
  get runStartedAt(): number { return this.turn.ctrl.runStartedAt; }
  /** 内部主循环互斥锁运行态标记。 */
  get loopRunning(): boolean { return this.turn.ctrl.loopRunning; }

  /** 归一化读取当前会话生效的工作区编号（优先 meta.workspaceId，回退 meta.workspace）。 */
  getWorkspaceId(): string { return runtime.resolveSessionWorkspaceId(this); }

  /** 将外置中继已落盘的消息与会话状态同步至内存快照（不重复派发持久化事件）。 */
  applyExternalMessage(input: types.ExternalSessionMessageInput): void {
    runtime.applyExternalSessionMessage({ session: this, input });
  }

  /** 将当前会话状态切换为 running 并广播持久化（外置中继占位思考态）。 */
  标记运行中(): void {
    runtime.runInSessionScope({ bus: this.bus, sessionId: this.row.id, fn: () => this.切换状态('running') });
  }

  /** 统一消息追加入口：校验非已归档状态后将消息顺序压入 appendMessages。 */
  appendMessage(input: types.AppendMessageInput): void {
    runtime.enqueueSessionAppend({ row: this.row, appendMessages: this.appendMessages, input });
  }

  /** 兼容追加用户消息入口：委派给 appendMessage，非运行态立即搬运并广播持久化。 */
  send(text: string): void {
    this.appendMessage({ content: text });
    if (this.row.state !== 'running' && !this.turn.ctrl.loopRunning) {
      runtime.runInSessionScope({ bus: this.bus, sessionId: this.row.id, fn: () => this.接收排队消息() });
    }
  }

  /** 外部或关口主动喊停本轮会话：中止进行中的异步请求并切为 stopped。 */
  stop(reason: string): void {
    flow.停止会话(this.turn, reason);
  }

  /** 切换当前处理机器人 ID，同步更新展示名称与 handledBotIds，变更时广播持久化。 */
  switchCurrentBot(input: types.SwitchCurrentBotInput): void {
    if (!runtime.applySwitchCurrentBot({ bus: this.bus, row: this.row, input })) return;
    runtime.runInSessionScope({
      bus: this.bus, sessionId: this.row.id,
      fn: () => this.广播状态变化({ prevState: this.row.state, reason: '切换当前处理机器人并同步多 Bot 归属轨迹' }),
    });
  }

  /** 读取插件写入 session.row.meta 的自定义扩展字段。 */
  读取扩展数据<T = unknown>(key: string): T | undefined {
    return Object.hasOwn(this.row.meta, key) ? (this.row.meta[key] as T) : undefined;
  }

  /** 向 session.row.meta 写入插件自定义扩展键值对（禁止原型污染保留键）。 */
  写入扩展数据(input: types.SessionExtraDataInput): void {
    if (recordUtils.RESERVED_PROTO_KEYS.has(input.key)) throw new Error(`非法会话扩展键名：${input.key}`);
    this.row.meta[input.key] = input.value;
  }

  /** 推进会话主循环直到产回复、被关口喊停、达兜底上限或异常收敛为 failed（严格单循环互斥）。 */
  run(): Promise<types.SessionRow> {
    return flow.运行会话(this.turn);
  }

  /** 把排队消息写入正式历史，通知存储插件。建议英文：drainAppendMessages */
  private 接收排队消息(): number {
    if (this.appendMessages.length === 0) return 0;
    const pending = this.appendMessages.splice(0, this.appendMessages.length);
    for (const item of pending) this.追加消息({ role: item.role, text: item.content, timestamp: item.createdAt });
    return pending.length;
  }

  /** 向会话内存历史追加消息并广播 session/new-message 通知。 */
  private 追加消息(newMessage: types.SessionMessage): void {
    this.messages.push(newMessage);
    this.bus.Emit({
      from: 'sessions', event: 'session/new-message', mode: 'emit',
      payload: { session: this, message: newMessage }, reason: '会话追加新消息，广播通知存储与旁听插件',
    });
  }

  /** 广播会话状态或归属变化通知。 */
  private 广播状态变化(input: {
    readonly prevState: types.SessionState;    /** 变更前状态 */
    readonly reason: string;                   /** 变更原因 */
  }): void {
    this.bus.Emit({
      from: 'sessions', event: 'session/change', mode: 'emit',
      payload: { session: this, prevState: input.prevState }, reason: input.reason,
    });
  }

  /** 切换会话状态并在状态变化时广播 session/change 通知。 */
  private 切换状态(nextState: types.SessionState): void {
    const prevState = this.row.state;
    if (prevState === nextState) return;
    this.row.state = nextState;
    this.广播状态变化({ prevState, reason: '会话状态发生迁移，广播最新运行状态快照' });
  }
}

//==========================================================
// 二、会话管理骨架插件（Cordis Service: sessions）
//==========================================================

/**
 * Cordis 会话管理骨架插件：负责创建、复用、LRU 回收与多维索引会话实例，并向 Bus 挂载两级切片日志接管器。
 * 停机保障：通过 `ctx.effect` 绑定卸载钩子，在容器释放前一键停止全部 running 会话并卸载 `traceSink`。
 */
export class Sessions extends cordis.Service {
  /** 声明前置依赖 tools 骨架插件。 */
  static inject = ['tools'];

  /** 插件能力声明：声明模型/工具六大事件语义与允许外部调用的会话管理方法白名单。 */
  static manifest: types.ModuleManifest = {
    name: 'sessions',
    serviceKey: 'sessions',
    summary: '管理会话状态机与模型/工具主循环，驱动 serial / first / emit 三类事件并托管切片日志',
    inject: ['tools'],
    emits: [
      { event: 'session/before-model', mode: 'serial', description: '关口一：模型调用前改写上下文或拦停' },
      { event: 'session/request-ready', mode: 'emit', description: '长上下文压缩（如有需要）后审计请求' },
      { event: 'session/call-model', mode: 'first', description: '执行阶段：首个给出回复的模型服务立即收口' },
      { event: 'session/after-model', mode: 'serial', description: '关口二：模型返回后审查或改写回答' },
      { event: 'session/after-tool', mode: 'serial', description: '关口四：工具执行后审查或改写结果' },
      { event: 'session/run-finished', mode: 'emit', description: '运行退出后生成战报' },
      { event: 'session/new-message', mode: 'emit', description: '通知：会话追加新消息后广播' },
      { event: 'session/change', mode: 'emit', description: '通知：会话状态迁移后广播' },
    ],
    listens: [],
    exports: [
      { name: 'create', kind: 'method', description: '创建或按 ID 复用内存会话实例' },
      { name: 'get', kind: 'method', description: '按会话 ID 获取缓存中的会话实例' },
      { name: 'peek', kind: 'method', description: '只读查看缓存中的会话实例（不刷新 LRU 顺序）' },
      { name: 'list', kind: 'method', description: '列出内存中全部会话的状态行快照' },
      { name: 'listInstances', kind: 'method', description: '按可选条件只读筛选内存会话实例列表（不污染 LRU）' },
      { name: 'listRunning', kind: 'method', description: '列出运行中会话：按机器人过滤 running 会话（可排除自身）' },
      { name: 'stopAllRunning', kind: 'method', description: '批量停止当前全部处于运行中的内存会话' },
      { name: 'getLogPath', kind: 'method', description: '查询指定会话对应的切片日志绝对路径' },
      { name: 'setArchived', kind: 'method', description: '设置会话归档隐藏或恢复状态并同步落盘' },
      { name: 'setTitle', kind: 'method', description: '设置会话简短目的标题（auto 不覆盖 manual）并同步落盘' },
      { name: 'evict', kind: 'method', description: '停止并从内存缓存与切片追踪器中彻底移除指定会话' },
    ],
  };

  private readonly bus: Bus;                                       /** 总线显式门面实例 */
  private readonly sessionRecords = new Map<string, Session>();    /** 内存会话 LRU 缓存表 */
  private readonly maxCachedSessions: number;                      /** 最大缓存条数 */
  private readonly traceSink: runtime.SessionTraceSink;            /** 单会话切片日志接管器 */

  /** 初始化会话管理骨架插件：配置缓存上限、注册 Bus 切片日志接管器并绑定停机清理。 */
  constructor(ctx: cordis.Context, options: {
    readonly maxCached?: number;    /** 可选最大缓存条数 */
    readonly bus: Bus;              /** 总线门面实例 */
  }) {
    super(ctx, 'sessions');
    this.bus = options.bus;
    this.maxCachedSessions = options.maxCached ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.traceSink = new runtime.SessionTraceSink({ bus: this.bus });
    this.bus.SetTraceSink(this.traceSink);
    this.ctx.effect(() => () => {
      this.stopAllRunning('服务停机');
      this.bus.SetTraceSink(undefined);
    });
  }

  /** 创建或复用内存会话实例，并按容量上限清理最旧空闲会话。 */
  create(options?: types.CreateSessionOptions): Session {
    return runtime.createOrReuseSession({
      sessionRecords: this.sessionRecords, maxCachedSessions: this.maxCachedSessions,
      options, instantiate: (row) => new Session(this.bus, row),
    });
  }

  /** 按会话 ID 查询缓存中的会话实例并刷新缓存顺位。 */
  get(sessionId: string): Session | undefined {
    const cached = this.sessionRecords.get(sessionId);
    if (cached !== undefined) runtime.刷新缓存顺序({ map: this.sessionRecords, key: sessionId, value: cached });
    return cached;
  }

  /** 只读查看缓存中的会话实例（不改写 LRU 缓存顺序）。 */
  peek(sessionId: string): Session | undefined { return this.sessionRecords.get(sessionId); }

  /** 列出当前内存缓存中全部会话的状态行快照。 */
  list(): types.SessionRow[] { return [...this.sessionRecords.values()].map((item) => item.row); }

  /** 按可选机器人、工作区与状态只读筛选内存会话实例列表。 */
  listInstances(filter?: types.SessionInstanceFilter): types.SessionInstance[] {
    return runtime.筛选会话实例({ sessions: this.sessionRecords.values(), filter });
  }

  /** 列出运行中会话：返回同一机器人下 running 状态的内存会话（按 20 位 ID 升序）。 */
  listRunning(query: types.RunningSessionQuery): types.SessionInstance[] {
    return runtime.筛选运行中同Bot会话({ sessions: this.sessionRecords.values(), query });
  }

  /** 批量停止当前全部处于 running 状态的内存会话。 */
  stopAllRunning(reason = '服务停机'): number {
    return runtime.stopAllRunningSessions({ sessions: this.sessionRecords.values(), reason });
  }

  /** 查询指定会话对应的单会话切片日志文件绝对路径。 */
  getLogPath(sessionId: string): string { return this.traceSink.getSessionLogPath(sessionId); }

  /** 设置会话归档隐藏或恢复状态并同步落盘。 */
  setArchived(input: types.SetSessionArchivedInput): Promise<types.SetSessionArchivedResult> {
    let memSession: Session | undefined;
    if (recordUtils.isPlainObject(input) && typeof input.sessionId === 'string') {
      memSession = this.peek(input.sessionId.trim());
    }
    return runtime.applySetSessionArchived({ bus: this.bus, memSession, input });
  }

  /** 设置会话简短目的标题（auto 不覆盖 manual）并同步落盘。 */
  setTitle(input: types.SetSessionTitleInput): Promise<types.SetSessionTitleResult> {
    let memSession: Session | undefined;
    if (recordUtils.isPlainObject(input) && typeof input.sessionId === 'string') {
      memSession = this.peek(input.sessionId.trim());
    }
    return runtime.applySetSessionTitle({ bus: this.bus, memSession, input });
  }

  /** 停止并从内存缓存与切片追踪器中彻底移除指定会话（供物理删除接口调用）。 */
  evict(sessionId: string): boolean {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (cleanId.length === 0) return false;
    const cached = this.sessionRecords.get(cleanId);
    if (cached !== undefined && cached.row.state === 'running') {
      try { cached.stop('会话已物理删除'); } catch { /* 忽略已中止异常 */ }
    }
    this.traceSink.forgetSession(cleanId);
    return this.sessionRecords.delete(cleanId);
  }
}
