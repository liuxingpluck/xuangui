/** B2 · 单场会话从 run 开始。每次只允许一个任务，停止后可以预约一次重跑。 */
import type { Bus } from '../Bus.ts';
import type * as types from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as details from '../sessions/SessionDetails.ts';
import * as turn from './B3_Turn.ts';


interface SessionRun {
  readonly controller: AbortController;           /** 本轮停止信号源 */
  readonly promise: Promise<types.SessionRow>;    /** 所有并发调用共享的结果 */
}


/** 插件只拿到 SessionInstance。内部写入和状态切换供 B2、B3 使用。 */
export class Session implements types.SessionInstance {
  readonly messages: types.SessionMessage[] = [];
  readonly appendMessages: types.QueuedAppendMessage[] = [];
  readonly bus: Bus;
  readonly row: types.SessionRow;
  runStartedAt = 0;
  private currentRun?: SessionRun;
  private pendingRun?: Promise<types.SessionRow>;


  /** 初始化当前实例。 */
  constructor({ bus, row }: { bus: Bus; row: types.SessionRow }) {
    this.bus = bus;
    this.row = row;
  }


  /** 上一轮退出清理完成前都算占用。 */
  get loopRunning(): boolean { return this.currentRun !== undefined; }


  // ======================================= 运行、停止与重跑 =======================================
  /** 运行中的追加消息由 B3 接收。上轮正在退出时，所有调用者等待同一次重跑。 */
  run(): Promise<types.SessionRow> {
    if (this.row.archived || this.row.state === 'archived') throw new Error('已归档会话禁止继续运行');
    const current = this.currentRun;
    if (current) {
      if (!current.controller.signal.aborted && this.row.state === 'running') return current.promise;
      if (this.pendingRun) return this.pendingRun;
      const next = current.promise.then(() => {
        if (this.pendingRun !== next) return this.row;
        this.pendingRun = undefined;
        return this.run();
      });
      this.pendingRun = next;
      return next;
    }


    // 先登记任务再通知插件，防止状态监听器同步重入 run 时启动第二轮。
    const task = Promise.withResolvers<types.SessionRow>();
    const controller = new AbortController();
    this.currentRun = { controller, promise: task.promise };
    this.runStartedAt = Date.now();
    void this.bus.trace.RunWithScope({
      scopeId: this.row.id,
      fn: () => this.runSession(controller.signal).then(task.resolve, task.reject),
    });
    return task.promise;
  }


  /** 取消等待的重跑。运行中的消息由本轮退出时一次性写回。 */
  stop(reason: string): void {
    if (this.row.archived || this.row.state === 'archived') throw new Error('已归档会话禁止停止或修改');
    this.pendingRun = undefined;
    this.currentRun?.controller.abort();
    this.row.reply = reason;
    this.bus.trace.RunWithScope({ scopeId: this.row.id, fn: () => {
      this.changeState('stopped');
      if (!this.currentRun) this.receiveQueuedMessages();
    } });
  }


  // ======================================= 进入推理循环并收尾 =======================================
  /** 运行一次，退出前保存本轮战报。 */
  private async runSession(signal: AbortSignal): Promise<types.SessionRow> {
    const decisions: string[] = [];
    const initialSteps = this.row.steps;
    try {
      this.changeState('running');
      await turn.runTurn({ session: this, signal, decisions });
    } catch (error) {
      if (!signal.aborted) {
        this.row.reply = recordUtils.getErrorMessage(error);
        this.changeState('failed');
      }
    } finally {
      try {
        this.receiveQueuedMessages();
        this.bus.Emit({
          from: 'sessions', event: 'session/run-finished', mode: 'emit', reason: '记录实际运行路径',
          payload: {
            sessionId: this.row.id, runId: recordUtils.generateId20(), state: this.row.state,
            steps: this.row.steps - initialSteps, elapsedMs: Date.now() - this.runStartedAt,
            result: this.row.reply, decisions,
          },
        });
      } finally {
        this.currentRun = undefined;
      }
    }
    return this.row;
  }


  // ======================================= 会话归属与中继消息 =======================================
  /** 归一化读取当前会话生效的工作区编号（优先 meta.workspaceId，回退 meta.workspace）。 */
  getWorkspaceId(): string {
    for (const key of ['workspaceId', 'workspace']) {
      const value = this.读取扩展数据(key);
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  }


  /** 将外置中继已落盘的消息与会话状态同步至内存快照（不重复派发持久化事件）。 */
  applyExternalMessage(input: types.ExternalSessionMessageInput): void {
    this.messages.push({ role: input.role, text: input.text, timestamp: input.timestamp });
    if (input.role === 'assistant') this.row.reply = input.text;
    if (input.state !== undefined) {
      this.row.state = input.state;
      return;
    }
    if (input.role === 'assistant') this.row.state = 'done';
  }


  /** 将当前会话状态切换为 running 并广播持久化（外置中继占位思考态）。 */
  标记运行中(): void {
    this.bus.trace.RunWithScope({ scopeId: this.row.id, fn: () => this.changeState('running') });
  }


  // ======================================= 接收消息 =======================================
  /** 统一消息追加入口：校验非已归档状态后将消息顺序压入 appendMessages。 */
  appendMessage(input: types.AppendMessageInput): void {
    if (this.row.state === 'archived' || this.row.archived === true) {
      throw new Error(`会话 ${this.row.id} 已归档，禁止追加消息`);
    }
    if (typeof input !== 'object' || input === null || typeof input.content !== 'string') {
      throw new Error('追加消息必须提供字符串类型的 content 字段');
    }
    let createdAt = Date.now();
    const rawTs = input.createdAt;
    if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) createdAt = rawTs;
    this.appendMessages.push({ role: 'user', content: input.content, createdAt });
  }


  /** 兼容追加用户消息入口：委派给 appendMessage，非运行态立即搬运并广播持久化。 */
  send(text: string): void {
    this.appendMessage({ content: text });
    if (this.row.state !== 'running' && !this.loopRunning) {
      this.bus.trace.RunWithScope({ scopeId: this.row.id, fn: () => this.receiveQueuedMessages() });
    }
  }


  // ======================================= 机器人与扩展数据 =======================================
  /** 切换当前处理机器人 ID，同步更新展示名称与 handledBotIds，变更时广播持久化。 */
  switchCurrentBot(input: types.SwitchCurrentBotInput): void {
    if (!details.applySwitchCurrentBot({ bus: this.bus, row: this.row, input })) return;
    this.bus.trace.RunWithScope({
      scopeId: this.row.id,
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


  // ======================================= 写入历史和广播状态 =======================================
  /** 把排队消息写入正式历史，通知存储插件。 */
  receiveQueuedMessages(): void {
    const pending = this.appendMessages.splice(0);
    for (const item of pending) this.writeHistory({ role: item.role, text: item.content, timestamp: item.createdAt });
  }


  /** 向会话内存历史追加消息并广播 session/new-message 通知。 */
  writeHistory(newMessage: types.SessionMessage): void {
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
  changeState(nextState: types.SessionState): void {
    const prevState = this.row.state;
    if (prevState === nextState) return;
    this.row.state = nextState;
    this.广播状态变化({ prevState, reason: '会话状态发生迁移，广播最新运行状态快照' });
  }
}


// ======================================= 统一创建流程会话、后台执行与追加消息 =======================================
/** 统一归一化归属元数据并经 Bus 创建 20 位会话，消除各渠道重复拼装 botId/workspace/handledBotIds 样板。 */
export function createFlowSession(input: {
  readonly bus: Bus;                                      /** 总线门面 */
  readonly from: string;                                  /** 发起插件名 */
  readonly reason: string;                                /** 中文创建原因 */
  readonly id?: string;                                   /** 可选复用会话编号 */
  readonly kind?: string;                                 /** 会话类型（默认 front） */
  readonly model?: string;                                /** 生效模型标识 */
  readonly botId: string;                                 /** 归属机器人 ID */
  readonly botName?: string;                              /** 机器人展示名 */
  readonly workspace?: string;                            /** 归属工作区（默认 default） */
  readonly channel: string;                               /** 来源渠道标识 */
  readonly sender?: string;                               /** 可选发送者 */
  readonly thinkingEffort?: types.ThinkingEffort;         /** 可选思考档位 */
  readonly forkFromSessionId?: string;                    /** 可选父会话分叉血缘 */
  readonly extraMeta?: Record<string, unknown>;           /** 可选附加扩展字段 */
  readonly entryTrace?: types.EntryTraceSnapshot;         /** 可选入口追踪快照 */
}): types.SessionInstance {
  const ws = input.workspace?.trim() || 'default';
  const meta: Record<string, unknown> = {
    ...input.extraMeta,
    botId: input.botId,
    botName: input.botName ?? input.botId,
    workspace: ws,
    workspaceId: ws,
    channel: input.channel,
    originBotId: input.botId,
    currentBotId: input.botId,
    handledBotIds: [input.botId],
  };
  if (input.sender) meta.sender = input.sender;
  if (input.thinkingEffort) meta.thinkingEffort = input.thinkingEffort;
  if (input.forkFromSessionId) meta.forkFromSessionId = input.forkFromSessionId;
  return input.bus.CallFn({
    from: input.from, plugin: 'sessions', fn: 'create',
    args: [{
      id: input.id, kind: input.kind ?? 'front', model: input.model, thinkingEffort: input.thinkingEffort,
      originBotId: input.botId, currentBotId: input.botId, handledBotIds: [input.botId], meta,
      entryTrace: input.entryTrace,
    }],
    reason: input.reason,
  });
}


/** 工作区和定时任务共用异常收尾。建议英文 runInBackground */
export function 后台运行({ session, source }: {
  session: types.SessionInstance;        /** 目标会话 */
  source: 'scheduler' | 'workspaces';    /** 请求来源 */
}): Promise<void> {
  return session.run().then(() => {}, (err: unknown) => {
    const message = recordUtils.getErrorMessage(err);
    console.error(`[${source}] 会话 ${session.row.id} 执行失败：${message}`);
    if (session.row.state !== 'running') return;
    const reason = source === 'scheduler' ? '定时执行异常中止' : '执行异常中止';
    try { session.stop(reason + '：' + message); } catch { /* 已停止 */ }
  });
}


/** 运行中只入队，空闲时唤醒。建议英文 appendAndRun */
export function 追加并运行({ session, content, source }: {
  session: types.SessionInstance;    /** 目标会话 */
  content: string;                   /** 追加正文 */
  source: 'http' | 'tool';           /** 请求来源 */
}) {
  const resumed = session.row.state !== 'running';
  session.appendMessage({ content });
  const queuedCount = session.appendMessages.length;
  // HTTP 也可能冷恢复出标记为 running、但内存没有任务的会话，交给 run() 检查实际任务。
  if (resumed || source === 'http') {
    void session.run().catch((err: unknown) => {
      console.error(`追加会话消息运行异常（${session.row.id}）：${recordUtils.getErrorMessage(err)}`);
    });
  }
  return { queuedCount, resumed };
}
