/** 会话集合。按编号创建、复用、筛选和清理。单场会话执行见 flow/B2_Session。 */
import * as cordis from 'cordis';
import type { Bus } from './Bus.ts';
import type * as types from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';
import * as details from './sessions/SessionDetails.ts';
import * as flow from './flow/B2_Session.ts';

const DEFAULT_MAX_CACHED_SESSIONS = 200;


// ======================================= 二、会话管理骨架插件（Cordis Service: sessions） =======================================

/**
 * Cordis 会话管理骨架插件：负责创建、复用、LRU 回收与多维索引会话实例，。
 * 停机保障：通过 `ctx.effect` 绑定卸载钩子，在容器释放前一键停止全部 running 会话。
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
      { name: 'stopAllAndDrain', kind: 'method', description: '停止并等待运行中会话收尾' },
      { name: 'stopAllRunning', kind: 'method', description: '批量停止当前全部处于运行中的内存会话' },
      { name: 'getLogPath', kind: 'method', description: '查询指定会话对应的切片日志绝对路径' },
      { name: 'setArchived', kind: 'method', description: '设置会话归档隐藏或恢复状态并同步落盘' },
      { name: 'setTitle', kind: 'method', description: '设置会话简短目的标题（auto 不覆盖 manual）并同步落盘' },
      { name: 'evict', kind: 'method', description: '停止并从内存缓存与切片追踪器中彻底移除指定会话' },
    ],
  };

  private draining = false;
  private readonly bus: Bus;                                            /** 总线显式门面实例 */
  private readonly sessionRecords = new Map<string, flow.Session>();    /** 内存会话 LRU 缓存表 */
  private readonly maxCachedSessions: number;                           /** 最大缓存条数 */

  /** 初始化会话管理骨架插件：配置缓存上限并绑定停机清理。 */
  constructor(ctx: cordis.Context, options: {
    readonly maxCached?: number;    /** 可选最大缓存条数 */
    readonly bus: Bus;              /** 总线门面实例 */
  }) {
    super(ctx, 'sessions');
    this.bus = options.bus;
    this.maxCachedSessions = options.maxCached ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.ctx.effect(() => () => {
      this.stopAllRunning('服务停机');
    });
  }

  /** 创建或复用内存会话实例，并按容量上限清理最旧空闲会话。 */
  create(options?: types.CreateSessionOptions): flow.Session {
    if (this.draining) throw new Error('服务正在停机');
    const id = options?.id?.trim() || recordUtils.generateId20();
    const existing = this.get(id);
    if (existing) {
      if (options?.model && !options.seed) existing.queueTurnSettings({ model: options.model });
      return existing;
    }
    const row = details.构造初始会话行({ id, options });
    const created = new flow.Session({ bus: this.bus, row });
    if (options?.seed?.messages) {
      for (const item of options.seed.messages) created.messages.push(item);
    }
    this.sessionRecords.set(id, created);
    if (this.sessionRecords.size > this.maxCachedSessions) {
      for (const [key, session] of this.sessionRecords) {
        if (this.sessionRecords.size <= this.maxCachedSessions) break;
        if (session.pinnedUntilMs > Date.now() || session.deleted) continue;
        if (!session.hasActiveOrPendingRun && !session.appendMessages.length) {
          this.sessionRecords.delete(key);
        }
      }
    }
    return created;
  }

  /** 按会话 ID 查询缓存中的会话实例并刷新缓存顺位。 */
  get(sessionId: string): flow.Session | undefined {
    const cached = this.sessionRecords.get(sessionId);
    if (cached) {
      this.sessionRecords.delete(sessionId);
      this.sessionRecords.set(sessionId, cached);
    }
    return cached;
  }

  /** 只读查看缓存中的会话实例（不改写 LRU 缓存顺序）。 */
  peek(sessionId: string): flow.Session | undefined { return this.sessionRecords.get(sessionId); }

  /** 列出当前内存缓存中全部会话的状态行快照。 */
  list(): types.SessionRow[] { return [...this.sessionRecords.values()].map((item) => item.row); }

  /** 按可选机器人、工作区与状态只读筛选内存会话实例列表。 */
  listInstances(filter?: types.SessionInstanceFilter): types.SessionInstance[] {
    const botFilter = typeof filter?.botId === 'string' ? filter.botId.trim() : '';
    const wsFilter = typeof filter?.workspaceId === 'string' ? filter.workspaceId.trim() : '';
    const stateFilter = filter?.state;


    // 2. 逐条按状态、机器人归属与工作区进行平坦筛选
    const matched: types.SessionInstance[] = [];
    for (const session of this.sessionRecords.values()) {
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

  /** 列出运行中会话：返回同一机器人下 running 状态的内存会话（按 20 位 ID 升序）。 */
  listRunning(query: types.RunningSessionQuery): types.SessionInstance[] {
    const matched: types.SessionInstance[] = [];
    const expectedScope = typeof query.scopeKey === 'string' ? query.scopeKey : '';
    let expectedWorkspace = '';
    if (typeof query.workspaceId === 'string') expectedWorkspace = query.workspaceId.trim();
    for (const session of this.sessionRecords.values()) {
      if (session.row.state !== 'running' || session.row.id === query.excludeId) continue;
      if (session.读取扩展数据('botId') !== query.botId) continue;
      const rawScope = session.读取扩展数据('scopeKey');
      const sessionScope = typeof rawScope === 'string' ? rawScope : '';
      const wsOk = expectedWorkspace.length === 0 || session.getWorkspaceId() === expectedWorkspace;
      if (sessionScope === expectedScope && wsOk) matched.push(session);
    }
    matched.sort((left, right) => left.row.id.localeCompare(right.row.id));
    return matched;
  }

  /** 批量停止当前全部处于 running 状态的内存会话。 */
  stopAllRunning(reason = '服务停机'): number {
    let stopReason = '服务停机';
    if (typeof reason === 'string' && reason.trim().length > 0) stopReason = reason.trim();
    let stoppedCount = 0;
    for (const session of this.sessionRecords.values()) {
      if (!session.hasActiveOrPendingRun || session.row.archived === true) continue;
      try {
        session.stop(stopReason);
        stoppedCount += 1;
      } catch {
        // 忽略单场会话状态异常，确保停机时其余全部运行中会话均能收敛停止。
      }
    }
    return stoppedCount;
  }

  /** 停机时先拦截新会话并取消预约，限时等待各轮的持久化通知发出。 */
  async stopAllAndDrain(reason = '服务停机', timeoutMs = 3000): Promise<void> {
    this.draining = true;
    this.stopAllRunning(reason);
    const active = [...this.sessionRecords.values()].filter((session) => session.hasActiveOrPendingRun);
    if (!active.length) return;
    const limit = Promise.withResolvers<void>();
    const timer = setTimeout(limit.resolve, timeoutMs);
    try {
      await Promise.race([Promise.all(active.map((session) => session.waitSettled())), limit.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 查询指定会话对应的单会话切片日志文件绝对路径。 */
  getLogPath(sessionId: string): string { return this.bus.trace.sessions.getSessionLogPath(sessionId); }

  /** 设置会话归档隐藏或恢复状态并同步落盘。 */
  setArchived(input: types.SetSessionArchivedInput): Promise<types.SetSessionArchivedResult> {
    let memSession: flow.Session | undefined;
    if (recordUtils.isPlainObject(input) && typeof input.sessionId === 'string') {
      memSession = this.peek(input.sessionId.trim());
    }
    return details.applySetSessionArchived({ bus: this.bus, memSession, input });
  }

  /** 设置会话简短目的标题（auto 不覆盖 manual）并同步落盘。 */
  setTitle(input: types.SetSessionTitleInput): Promise<types.SetSessionTitleResult> {
    let memSession: flow.Session | undefined;
    if (recordUtils.isPlainObject(input) && typeof input.sessionId === 'string') {
      memSession = this.peek(input.sessionId.trim());
    }
    return details.applySetSessionTitle({ bus: this.bus, memSession, input });
  }

  /** 停止并从内存缓存与切片追踪器中彻底移除指定会话（供物理删除接口调用）。 */
  async evict(sessionId: string): Promise<boolean> {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (cleanId.length === 0) return false;
    const cached = this.sessionRecords.get(cleanId);
    if (cached) {
      cached.deleted = true;
      if (cached.hasActiveOrPendingRun && !cached.row.archived) cached.stop('会话已物理删除');
      await cached.waitSettled();
    }
    this.bus.trace.sessions.forgetSession(cleanId);
    return this.sessionRecords.delete(cleanId);
  }
}
