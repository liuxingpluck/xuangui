/**
 * 玄圭 AI Antigravity ACP（Agent Client Protocol）常驻双向协议运行器（归属 `model-runner` 插件）：
 * 1. 核心职责：按供应商懒启动并复用单个常驻 `agy acp --dangerously-skip-permissions` 子进程，通过 `stdin/stdout`
 *    按行收发 JSON-RPC 2.0 报文，消除 `agy -p` 每次调用冷启动开销，并支持 `session/cancel` 毫秒级中断；
 * 2. 持久化绑定与迁移续接：按供应商和本地会话编号保存上游 UUID，仅为显式声明的迁移种子维护认领记录，
 *    通过 `session/resume` 零重放恢复大体积历史会话，并在首次切流回合自动附带宿主机环境切换说明；
 * 3. 安全隔离工作区：主人默认会话自动挂载 `playground.source_root`，非主人与命名工作区强制落盘隔离至
 *    `<dataDir>/channels/ws_<workspaceId>`，防止跨目录越权；
 * 4. 核心导出：`AcpRunnerManager`、`AcpRunnerDeps`。
 * 上游调用方：`src/plugins/model-runner/Index.ts`；下游依赖：`Bus.ts`、`utils/RecordUtils.ts`。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withKeyLock } from '../../utils/AsyncQueue.ts';
import type { Bus } from '../../Bus.ts';
import type { ChatRequest, ModelAnswer, ProviderConfig, SessionMessage } from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 1. 协议常量、绑定表结构与外部注入依赖契约 =======================================

/** 持久化 ACP 会话绑定表文件名（位于 `<dataDir>/` 下）。 */
const ACP_BINDINGS_FILE_NAME = 'acp-session-bindings.json';
/** ACP 握手与单次会话管理控制 RPC 默认超时毫秒数。 */
const ACP_CONTROL_TIMEOUT_MS = 30_000;
/** 常驻 ACP 子进程空闲自动回收阈值（45 分钟无活动自动释放，防 2–3h 后代理长连接半开假死）。 */
const ACP_IDLE_RECYCLE_MS = 45 * 60_000;
/** 常驻 ACP 空闲连接定时巡检间隔（10 分钟，不阻止进程退出）。 */
const ACP_IDLE_SWEEP_MS = 10 * 60_000;
/** 复用常驻 ACP 连接时允许透明销毁并重连重试 1 次的断管/握手异常特征正则。 */
const STALE_ACP_CONN_ERR_RE = /连接已关闭|常驻 agy acp 进程已退出|启动 agy acp 进程失败|EPIPE|EOF/iu;
const ACP_HANDSHAKE_TIMEOUT_RE = /请求 (?:initialize|session\/(?:resume|new|set_model)) 超时/iu;
/** 飞书首次从 132 迁移至宿主机原生 ACP 时自动附加的一次性环境切换声明。 */
const MIGRATED_CUTOVER_NOTICE = [
  '【系统环境切换通知】你已从 132 Linux 虚拟机无损迁移至 Windows 宿主机玄圭 AI 原生 ACP 直连通道：',
  '1. 普通文字与 Markdown 直接作为最终回复输出即可，玄圭 AI 会自动回发飞书；严禁再运行 Wait_Relay_V08.mjs 或调 /api/relay/reply 回复正文；',
  '2. 当前工作区已切换至本机 Windows 隔离目录，后续操作一律使用当前工作目录与 Windows 命令；',
  '3. 如需向飞书附加发送截图或文件，请调用本机 POST http://127.0.0.1:30086/api/feishu/send-file；',
  '4. Windows 静默无窗铁律：严禁裸调 Win32_Process.Create、裸 Start-Process 或 cmd /c start 弹黑框，'
    + '常驻服务必须用 pythonw.exe + CREATE_NO_WINDOW (0x08000000) 或 windowsHide: true 静默后台运行。',
].join('\n');

const CHANNELS_AGENTS_MD = [
  '# 玄圭 AI 隔离工作区运行铁律',
  '',
  '- **Windows 后台常驻零弹窗铁律**：严禁裸调 `Win32_Process.Create`、裸 `Start-Process` 或 `cmd /c start` 弹黑框。',
  '- 常驻后台必须带 `CREATE_NO_WINDOW (0x08000000)`（如 `pythonw.exe` + `Popen(creationflags=0x08000200)`'
    + ' 或 Node `spawn({ detached: true, windowsHide: true })`）并重定向日志到文件。',
  '- 单次探测/测试命令必须设超时，严禁遗留卡死孤儿进程。',
].join('\n');

/** 持久化 ACP 绑定表磁盘结构。 */
interface AcpBindingsState {
  readonly botSeeds: Record<string, string>;             /** 机器人预绑定的迁移原会话 UUID（botId -> uuid） */
  readonly claimedSeeds: Record<string, string>;         /** 已认领的迁移种子及对应本地会话键 */
  readonly migratedNotified: Record<string, boolean>;    /** 已完成首次宿主机切流声明的迁移 UUID 集合 */
}

/** 单个未决 JSON-RPC 请求的 Promise 控制句柄。 */
interface PendingRpcWaiter {
  readonly resolve: (result: Record<string, unknown>) => void;    /** 成功回调 */
  readonly reject: (err: Error) => void;                          /** 失败回调 */
  readonly timer: ReturnType<typeof setTimeout>;                  /** 超时定时器 */
}

/** 单个 ACP 会话解析与持久化定位结果。 */
interface ResolvedAcpSessionBinding {
  readonly existingId: string;     /** 已有或预绑定的 ACP 会话 UUID（空串表示新建） */
  readonly isSeeded: boolean;      /** 是否命中从 132 迁移的预绑定 UUID */
  readonly isResumed: boolean;     /** 是否属于续聊会话（已存在上下文） */
}

/** 由 `model-runner/Index.ts` 注入的纯辅助回调，避免双向循环导入。 */
export interface AcpRunnerDeps {
  readonly bus: Bus;                                                                     /** 总线门面实例 */
  readonly resolveExecConfig: (provider: ProviderConfig) => {
    readonly executablePath: string;                                                     /** CLI 可执行文件路径 */
    readonly timeoutMs: number;                                                          /** 超时毫秒数 */
  };                                                                                     /** 可执行路径与超时解析器 */
  readonly buildChildEnv: (rawProxy: string | undefined) => NodeJS.ProcessEnv;           /** 子进程代理环境变量构造器 */
  readonly buildPrompt: (
    systemPrompts: readonly string[], messages: readonly SessionMessage[],
    hasConversation: boolean, reviewFeedback?: string,
  ) => string;                                                                           /** 首轮与续聊提示词拼装器 */
}


// ======================================= 2. 持久化绑定表读写与隔离工作区目录解析 =======================================

/** 创建空白 ACP 会话绑定表对象。 */
function createEmptyBindings(): AcpBindingsState {
  return { botSeeds: {}, claimedSeeds: {}, migratedNotified: {} };
}

/** 从普通对象按过滤器安全提取键值映射（自动剔除原型保留键）。 */
function readFilteredMap<T>(raw: unknown, pick: (v: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  if (!recordUtils.isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (recordUtils.RESERVED_PROTO_KEYS.has(k)) continue;
    const picked = pick(v);
    if (picked !== undefined) out[k] = picked;
  }
  return out;
}

/** 从磁盘读取 `<dataDir>/acp-session-bindings.json`（缺失或损坏时优雅回退空表）。 */
function loadBindingsFile(filePath: string): AcpBindingsState {
  if (!fs.existsSync(filePath)) return createEmptyBindings();
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!recordUtils.isPlainObject(parsed)) return createEmptyBindings();
    const pickStr = (v: unknown): string | undefined => {
      if (typeof v === 'string' && v.trim()) return v.trim();
      return undefined;
    };
    const pickTrue = (v: unknown): boolean | undefined => (v === true ? true : undefined);
    return {
      botSeeds: readFilteredMap(parsed.botSeeds, pickStr),
      claimedSeeds: readFilteredMap(parsed.claimedSeeds, pickStr),
      migratedNotified: readFilteredMap(parsed.migratedNotified, pickTrue),
    };
  } catch { return createEmptyBindings(); }
}

/** 将 ACP 会话绑定表原子写入磁盘（先写临时文件再替换，避免中途断电损坏）。 */
function saveBindingsFile(filePath: string, state: AcpBindingsState): void {
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/** 从权限请求选项列表中挑出首个“允许”类选项 ID（用于无人值守自动放行兜底）。 */
function pickAllowOptionId(rawOptions: unknown): string {
  if (!Array.isArray(rawOptions)) return 'allow_once';
  let firstId = '';
  for (const item of rawOptions) {
    if (!recordUtils.isPlainObject(item)) continue;
    const optionId = recordUtils.readStringField({ record: item, keys: ['optionId', 'id'] });
    const kind = recordUtils.readStringField({ record: item, keys: ['kind'] }).toLowerCase();
    if (firstId.length === 0 && optionId.length > 0) firstId = optionId;
    if (optionId.length > 0 && kind.startsWith('allow')) return optionId;
  }
  return firstId || 'allow_once';
}


// ======================================= 3. 单供应商常驻 ACP JSON-RPC 子进程连接器 =======================================

/** 维护单个供应商对应的常驻 `agy acp` 子进程、JSON-RPC 请求表与流式分片收集器。 */
class AcpConnection {
  private readonly child: childProcess.ChildProcess;                              /** 常驻 agy acp 子进程句柄 */
  private readonly pending = new Map<number, PendingRpcWaiter>();                 /** 未决 RPC 请求映射表 */
  private readonly turnChunks = new Map<string, string[]>();                      /** 各活跃会话本轮流式正文缓冲 */
  private readonly onDead: () => void;                                            /** 进程退出时的连接回收回调 */
  readonly openedSessions = new Set<string>();                                    /** 本进程已创建或恢复的会话集合 */
  readonly sessionModels = new Map<string, string>();                             /** 各会话最近一次生效的模型 ID */
  private nextId = 1;                                                             /** 单调递增 JSON-RPC 请求编号 */
  private stdoutBuf = '';                                                         /** 按行解析 stdout 的残片缓冲区 */
  private disposed = false;
  private closed = false;                                                         /** 连接是否已关闭或进程已退出 */
  private initPromise: Promise<void> | undefined;                                 /** 单飞 initialize 握手 Promise */
  private lastActiveAt = Date.now();                                              /** 最近一次活跃收发时间戳（毫秒） */

  /** 启动常驻 `agy acp --dangerously-skip-permissions` 子进程并挂载行级 JSON-RPC 监听。 */
  constructor(input: {
    readonly executablePath: string;     /** CLI 可执行文件路径 */
    readonly env: NodeJS.ProcessEnv;     /** 注入代理后的子进程环境变量 */
    readonly onDead: () => void;         /** 子进程退出回收回调 */
  }) {
    this.onDead = input.onDead;
    this.child = childProcess.spawn(input.executablePath, ['acp', '--dangerously-skip-permissions'], {
      env: input.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const conn = this.child;
    conn.stdout?.on('data', (chunk: Uint8Array) => this.handleStdoutChunk(Buffer.from(chunk).toString('utf8')));
    conn.stderr?.on('data', () => { /* 持续消费 stderr 避免管道写满阻塞 */ });
    conn.on('error', (err) => this.failAllPending(`启动 agy acp 进程失败：${recordUtils.getErrorMessage(err)}`));
    conn.on('close', (code) => this.failAllPending(`常驻 agy acp 进程已退出（退出码 ${String(code)}）`));
  }

  /** 判断当前 ACP 常驻连接是否仍健康可用。 */
  isAlive(): boolean { return !this.closed && this.child.exitCode === null; }

  /** 判断当前常驻连接是否已无在途任务且连续空闲超过 45 分钟阈值。 */
  isIdleExpired(nowMs: number): boolean {
    return this.pending.size === 0 && this.turnChunks.size === 0 && nowMs - this.lastActiveAt >= ACP_IDLE_RECYCLE_MS;
  }

  /** 确保当前常驻连接已完成一次 JSON-RPC `initialize` 协议握手。 */
  ensureInitialized(): Promise<void> {
    if (this.initPromise !== undefined) return this.initPromise;
    this.initPromise = this.sendRpc(
      'initialize', { protocolVersion: 1, clientCapabilities: {} }, ACP_CONTROL_TIMEOUT_MS,
    ).then(() => undefined);
    return this.initPromise;
  }

  /** 开始收集指定 ACP 会话本轮流式吐出的正文分片。 */
  beginTurnCapture(sessionId: string): void { this.turnChunks.set(sessionId, []); }

  /** 结束并返回指定 ACP 会话本轮收集到的完整流式正文。 */
  endTurnCapture(sessionId: string): string {
    this.lastActiveAt = Date.now();
    const chunks = this.turnChunks.get(sessionId) ?? [];
    this.turnChunks.delete(sessionId);
    return chunks.join('');
  }

  /** 向常驻 `agy acp` 进程发送 JSON-RPC 2.0 请求并等待对应 `id` 响应。 */
  async sendRpc(
    method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if (!this.isAlive() || this.child.stdin === null) throw new Error('agy acp 连接已关闭，无法发送请求');
    this.lastActiveAt = Date.now();
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const timer = setTimeout(() => {
      reject(new Error(`agy acp 请求 ${method} 超时（>${String(timeoutMs)}ms）`));
    }, timeoutMs);
    const abort = () => reject(new Error('上游模型请求已中止'));
    this.pending.set(id, { resolve, reject, timer });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
      return await promise;
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }


  /** 向常驻 `agy acp` 进程发送无需回执的 JSON-RPC 通知（如 `session/cancel`）。 */
  sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.isAlive() || this.child.stdin === null) return;
    try { this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`, 'utf8'); } catch {
      /* 连接已断开时忽略通知写入异常 */
    }
  }

  /** 优雅关闭当前常驻 `agy acp` 子进程并精确回收其 Windows 进程树（不触及任何外部进程）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAllPending('agy acp 连接已随服务停机或空闲换新关闭');
    try { this.child.stdin?.end(); } catch { /* 忽略已关闭管道异常 */ }
    if (process.platform === 'win32' && typeof this.child.pid === 'number' && this.child.exitCode === null) {
      try {
        childProcess.spawn('taskkill.exe', ['/T', '/F', '/PID', String(this.child.pid)], {
          windowsHide: true, stdio: 'ignore',
        }).unref();
      } catch { /* taskkill 不可用时回退标准 kill */ }
    }
    try { this.child.kill(); } catch { /* 忽略已退出进程异常 */ }
  }

  /** 统一收口所有未决 RPC 请求并通知管理器移除失效连接。 */
  private failAllPending(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const err = new Error(reason);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
    this.turnChunks.clear();
    this.openedSessions.clear();
    this.sessionModels.clear();
    this.onDead();
  }

  /** 按换行切分 stdout 数据流并逐条路由 JSON-RPC 报文。 */
  private handleStdoutChunk(text: string): void {
    this.lastActiveAt = Date.now();
    this.stdoutBuf += text;
    let nlIdx = this.stdoutBuf.indexOf('\n');
    while (nlIdx >= 0) {
      const line = this.stdoutBuf.slice(0, nlIdx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
      if (line.startsWith('{')) this.dispatchJsonLine(line);
      nlIdx = this.stdoutBuf.indexOf('\n');
    }
  }

  /** 解析并分发单行 JSON-RPC 消息（响应、流式更新通知或反向权限请求）。 */
  private dispatchJsonLine(line: string): void {
    let msg: Record<string, unknown>;
    try { msg = recordUtils.toPlainObject(JSON.parse(line) as unknown); } catch { return; }
    const method = typeof msg.method === 'string' ? msg.method : '';
    if (method === 'session/update') { this.handleSessionUpdate(msg.params); return; }
    if (method.length > 0 && msg.id !== undefined) { this.handleServerRequest(msg.id, method, msg.params); return; }
    if (typeof msg.id === 'number') this.handleRpcResponse(msg.id, msg);
  }

  /** 处理 `session/update` 通知：提取 `agent_message_chunk` 文本分片写入本轮缓冲。 */
  private handleSessionUpdate(rawParams: unknown): void {
    if (!recordUtils.isPlainObject(rawParams)) return;
    const sessionId = typeof rawParams.sessionId === 'string' ? rawParams.sessionId : '';
    const chunks = this.turnChunks.get(sessionId);
    if (chunks === undefined || !recordUtils.isPlainObject(rawParams.update)) return;
    const update = rawParams.update;
    if (update.sessionUpdate !== 'agent_message_chunk' || !recordUtils.isPlainObject(update.content)) return;
    if (update.content.type === 'text' && typeof update.content.text === 'string') chunks.push(update.content.text);
  }

  /** 处理服务端反向发起的 RPC 请求（例如无头权限确认自动选择允许项防死锁）。 */
  private handleServerRequest(id: unknown, method: string, rawParams: unknown): void {
    if (this.child.stdin === null || !this.isAlive()) return;
    if (method === 'session/request_permission') {
      const paramsObj = recordUtils.isPlainObject(rawParams) ? rawParams : {};
      const optionId = pickAllowOptionId(paramsObj.options);
      const reply = { jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId } } };
      this.child.stdin.write(`${JSON.stringify(reply)}\n`, 'utf8');
      return;
    }
    const unsupported = { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not supported: ${method}` } };
    this.child.stdin.write(`${JSON.stringify(unsupported)}\n`, 'utf8');
  }

  /** 将收到的 JSON-RPC 响应兑现到对应的未决请求 Promise。 */
  private handleRpcResponse(id: number, msg: Record<string, unknown>): void {
    const waiter = this.pending.get(id);
    if (waiter === undefined) return;
    this.pending.delete(id);
    clearTimeout(waiter.timer);
    if (recordUtils.isPlainObject(msg.error)) {
      const errMsg = recordUtils.readStringField({ record: msg.error, keys: ['message'] }) || '未知 ACP 协议错误';
      waiter.reject(new Error(`agy acp 返回错误：${recordUtils.scrubSecretText({ text: errMsg }).slice(0, 300)}`));
      return;
    }
    waiter.resolve(recordUtils.isPlainObject(msg.result) ? msg.result : {});
  }
}


// ======================================= 4. 多供应商 ACP 连接池与会话序列化管理器 =======================================

/** 判断复用常驻连接发生的异常是否属于断管/握手假死，可销毁后透明重连重试 1 次。 */
function isRetryableStaleConnError(err: unknown): boolean {
  const message = recordUtils.getErrorMessage(err);
  return STALE_ACP_CONN_ERR_RE.test(message) || ACP_HANDSHAKE_TIMEOUT_RE.test(message);
}

/** 只中止当前调用者的等待，共享握手仍可由其他会话继续使用。 */
async function waitForSignal<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('上游模型请求已中止'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([task, stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}


/** 续聊只使用同一供应商、本地会话的绑定。旧记录仅允许原模型供应商接管。 */
export function readAgyBinding(request: ChatRequest, providerId: string): string {
  const { id, meta } = request.session.row;
  if (meta.agyLocalSessionId !== undefined && meta.agyLocalSessionId !== id) return '';
  const bindings = recordUtils.toPlainObject(meta.agyProviderBindings);
  const saved = bindings[providerId];
  if (typeof saved === 'string') return saved.trim();
  const owner = meta.agyProviderId ?? request.model.split('/')[0];
  if (owner !== providerId || typeof meta.agyConversationId !== 'string') return '';
  return meta.agyConversationId.trim();
}


/** 先同步供应商归属，最后写入上游编号触发 B2 快照。 */
export function writeAgyBinding(request: ChatRequest, providerId: string, sessionId: string): void {
  const { session } = request;
  const { id, meta } = session.row;
  const stored = recordUtils.toPlainObject(meta.agyProviderBindings);
  const bindings = meta.agyLocalSessionId === id ? stored : {};
  session.写入扩展数据({ key: 'agyLocalSessionId', value: id });
  session.写入扩展数据({ key: 'agyProviderId', value: providerId });
  session.写入扩展数据({ key: 'agyProviderBindings', value: { ...bindings, [providerId]: sessionId } });
  session.写入扩展数据({ key: 'agyConversationId', value: sessionId });
}


/** 统一托管各 `agy-acp` 供应商常驻进程、持久化会话绑定与同会话串行排队。 */
export class AcpRunnerManager {
  private readonly deps: AcpRunnerDeps;                                    /** 上层注入的总线与辅助函数集合 */
  private readonly connections = new Map<string, AcpConnection>();         /** 按供应商与配置键缓存的常驻连接 */
  private readonly connectingByKey = new Map<string, Promise<AcpConnection>>();
  private readonly sessionLocks = new Map<string, Promise<void>>();        /** 同 ACP 会话串行互斥锁尾链 */
  private idleSweepTimer: ReturnType<typeof setInterval> | undefined;      /** 空闲连接定时回收定时器 */

  /** 构造 ACP 运行器管理器并挂载 10 分钟空闲连接轻巡检。 */
  constructor(deps: AcpRunnerDeps) {
    this.deps = deps;
    this.idleSweepTimer = setInterval(() => {
      const nowMs = Date.now();
      for (const [key, conn] of this.connections.entries()) {
        if (!conn.isIdleExpired(nowMs)) continue;
        this.connections.delete(key);
        conn.dispose();
      }
    }, ACP_IDLE_SWEEP_MS);
    this.idleSweepTimer.unref?.();
  }

  /** 关闭并清理所有活跃常驻 `agy acp` 子进程及空闲回收定时器。 */
  disposeAll(): void {
    if (this.idleSweepTimer !== undefined) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
    for (const conn of this.connections.values()) conn.dispose();
    this.connections.clear();
  }

  /** 执行常规对话会话的一轮 ACP 推理（自动恢复迁移原会话、设置模型、支持断管重连 1 次与中止取消）。 */
  async callSession(input: {
    readonly provider: ProviderConfig;    /** 目标供应商配置 */
    readonly modelId: string;             /** 纯模型 ID */
    readonly request: ChatRequest;        /** 当前会话模型请求 */
  }): Promise<ModelAnswer> {
    const { provider, modelId, request } = input;
    const cwd = this.resolveWorkspaceCwd(request);
    const bindingsPath = this.getBindingsFilePath();
    const lockKey = JSON.stringify([provider.id, request.session.row.id]);

    return withKeyLock(this.sessionLocks, lockKey, async () => {
      request.signal.throwIfAborted();
      const execCfg = this.deps.resolveExecConfig(provider);
      return this.runWithStaleRetry(provider, execCfg.executablePath, request.signal, '会话推理', async (conn) => {
        const binding = this.resolveSessionBinding(provider.id, request, bindingsPath);
        const opened = await this.ensureAcpSession(conn, binding.existingId, cwd);
        const sessionId = opened.sessionId;
        const isResumed = binding.isResumed && opened.resumed;

        await this.saveBinding(request, provider.id, sessionId);
        request.signal.throwIfAborted();
        await this.ensureSessionModel(conn, sessionId, modelId, request.signal);

        const alreadyNotified = loadBindingsFile(bindingsPath).migratedNotified[sessionId] === true;
        const needsCutoverNotice = binding.isSeeded && isResumed && !alreadyNotified;
        let promptText = this.deps.buildPrompt(request.system, request.messages, isResumed, request.reviewFeedback);
        if (needsCutoverNotice) promptText = `${MIGRATED_CUTOVER_NOTICE}\n\n${promptText}`;

        let replyText: string;
        try {
          replyText = await this.runPromptWithCancel({
            conn, sessionId, promptText, timeoutMs: execCfg.timeoutMs, signal: request.signal,
          });
        } catch (error) {
          // 上游无明确结束确认，不再续接这个 UUID，避免下一轮混入迟到片段。
          await this.saveBinding(request, provider.id, '');
          throw error;
        }
        if (needsCutoverNotice) {
          const stateAfter = loadBindingsFile(bindingsPath);
          stateAfter.migratedNotified[sessionId] = true;
          saveBindingsFile(bindingsPath, stateAfter);
        }
        return { text: replyText, toolCalls: [] };
      });
    });
  }

  /** 执行单次无状态轻量补全（新建临时 ACP 会话，完成后立即 `session/close` 回收，支持断管重连 1 次）。 */
  async completeSimple(input: {
    readonly provider: ProviderConfig;    /** 目标供应商配置 */
    readonly modelId: string;             /** 纯模型 ID */
    readonly systemPrompt: string;        /** 系统提示词 */
    readonly userPrompt: string;          /** 用户输入提示词 */
    readonly timeoutMs: number;           /** 单次补全超时毫秒数 */
    readonly signal: AbortSignal;         /** 中止信号 */
  }): Promise<string> {
    const execCfg = this.deps.resolveExecConfig(input.provider);
    const cwd = this.resolveDefaultSafeDir();
    const task = async (conn: AcpConnection) => {
      const created = await conn.sendRpc('session/new', { cwd, mcpServers: [] }, ACP_CONTROL_TIMEOUT_MS);
      const sessionId = recordUtils.readStringField({ record: created, keys: ['sessionId'] });
      if (sessionId.length === 0) throw new Error('agy acp session/new 未返回有效的 sessionId');
      try {
        input.signal.throwIfAborted();
        await this.ensureSessionModel(conn, sessionId, input.modelId, input.signal);
        const promptText = this.deps.buildPrompt(
          [input.systemPrompt], [{ role: 'user', text: input.userPrompt, timestamp: Date.now() }], false,
        );
        return await this.runPromptWithCancel({
          conn, sessionId, promptText, timeoutMs: input.timeoutMs, signal: input.signal,
        });
      } finally {
        conn.openedSessions.delete(sessionId);
        conn.sessionModels.delete(sessionId);
        void conn.sendRpc('session/close', { sessionId }, 5000).catch(() => undefined);
      }
    };
    const running = this.runWithStaleRetry(input.provider, execCfg.executablePath, input.signal, '轻量补全', task);
    return waitForSignal(running, input.signal);
  }

  /** 获取连接并执行任务，若复用连接发生可重试断管/假死错误则销毁后透明重连 1 次。 */
  private async runWithStaleRetry<T>(
    provider: ProviderConfig, executablePath: string, signal: AbortSignal,
    label: string, task: (conn: AcpConnection) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      signal.throwIfAborted();
      const connecting = this.getOrCreateConnection(provider, executablePath);
      const { conn, reused } = await waitForSignal(connecting, signal);
      signal.throwIfAborted();
      try {
        return await task(conn);
      } catch (err: unknown) {
        if (!isRetryableStaleConnError(err)) throw err;
        conn.dispose();
        if (attempt === 0 && reused && !signal.aborted) continue;
        throw err;
      }
    }
    throw new Error(`agy acp ${label}重连后仍未返回有效结果`);
  }

  /** 计算 `<dataDir>/acp-session-bindings.json` 路径。 */
  private getBindingsFilePath(): string {
    const dataRoot = this.deps.bus.ReadVal({
      from: 'model-runner', plugin: 'resources', key: 'root', reason: '读取数据根目录定位 acp-session-bindings.json',
    });
    return path.join(dataRoot, ACP_BINDINGS_FILE_NAME);
  }

  /** 获取并创建受控 channels 隔离工作目录。 */
  private ensureChannelsWsDir(safeWs: string, reason: string): string {
    const channelsRoot = this.deps.bus.CallFn({
      from: 'model-runner', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason,
    });
    const agentsFile = path.join(channelsRoot, 'AGENTS.md');
    if (!fs.existsSync(agentsFile)) {
      try { fs.writeFileSync(agentsFile, CHANNELS_AGENTS_MD, { encoding: 'utf8', flag: 'wx' }); } catch { /* 忽略并发 */ }
    }
    const dirPath = path.resolve(channelsRoot, `ws_${safeWs}`);
    fs.mkdirSync(dirPath, { recursive: true });
    return dirPath;
  }

  /** 解析默认受控目录（供无状态 `completeSimple` 使用）。 */
  private resolveDefaultSafeDir(): string {
    return this.ensureChannelsWsDir('default', '获取受控 channels 目录作为轻量 ACP 会话工作目录');
  }

  /** 按工作区与主人身份解析 ACP 会话隔离工作目录 `cwd`。 */
  private resolveWorkspaceCwd(request: ChatRequest): string {
    const rawWsId = request.session.getWorkspaceId().trim() || 'default';
    const isOwner = request.session.读取扩展数据('isOwner') !== false;
    if (rawWsId === 'default' && isOwner) {
      const cfg = this.deps.bus.ReadVal({
        from: 'model-runner', plugin: 'resources', key: 'config', reason: '读取配置快照解析主人默认工作区的源码根目录',
      });
      const playground = recordUtils.isPlainObject(cfg.raw.playground) ? cfg.raw.playground : undefined;
      let sourceRoot = '';
      if (playground) {
        sourceRoot = recordUtils.readStringField({ record: playground, keys: ['source_root', 'sourceRoot'] });
      }
      if (sourceRoot.length > 0 && fs.existsSync(sourceRoot)) return path.resolve(sourceRoot);
    }
    const safeWs = rawWsId.replace(/[^A-Za-z0-9_-]/gu, '_') || 'default';
    return this.ensureChannelsWsDir(safeWs, '获取受控 channels 根目录定位隔离工作区物理路径');
  }

  /** 结合当前会话扩展字段与持久化绑定表解析目标 ACP 会话 ID。 */
  private resolveSessionBinding(
    providerId: string, request: ChatRequest, bindingsPath: string,
  ): ResolvedAcpSessionBinding {
    const state = loadBindingsFile(bindingsPath);
    const { session } = request;
    const existingId = readAgyBinding(request, providerId);
    const readExt = (key: string): string => recordUtils.readNonEmptyText({ value: session.读取扩展数据(key) });
    const botId = readExt('botId');
    const seededId = state.botSeeds[botId];
    if (existingId) return { existingId, isSeeded: seededId === existingId, isResumed: true };
    const claimed = Object.hasOwn(state.claimedSeeds, botId);
    const owner = session.读取扩展数据('isOwner') === true;
    if (readExt('channel') === 'feishu' && owner && typeof seededId === 'string' && !claimed) {
      state.claimedSeeds[botId] = JSON.stringify([providerId, session.row.id]);
      saveBindingsFile(bindingsPath, state);
      return { existingId: seededId, isSeeded: true, isResumed: true };
    }
    return { existingId: '', isSeeded: false, isResumed: false };
  }


  /** 首次绑定和异常重置均等待当前会话快照写入，纯内存运行时跳过。 */
  private async saveBinding(request: ChatRequest, providerId: string, sessionId: string): Promise<void> {
    const { session } = request;
    if (session.row.meta.agyConversationId === sessionId && session.row.meta.agyProviderId === providerId) return;
    writeAgyBinding(request, providerId, sessionId);
    const online = this.deps.bus.CallFn({
      from: 'model-runner', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
      reason: '确认会话存储已装配，再等待模型会话绑定写入',
    });
    if (!online) return;
    await this.deps.bus.CallFn({
      from: 'model-runner', plugin: 'sessionStore', fn: 'flushSnapshot', args: [session.row.id],
      reason: '在发送首条提示词前确认本地会话与上游编号绑定落盘',
    });
  }


  /** 新建并登记一条 `AcpConnection`。 */
  private spawnConnection(connKey: string, executablePath: string, proxy: string | undefined): AcpConnection {
    const conn = new AcpConnection({
      executablePath, env: this.deps.buildChildEnv(proxy),
      onDead: () => { if (this.connections.get(connKey) === conn) this.connections.delete(connKey); },
    });
    this.connections.set(connKey, conn);
    return conn;
  }

  /** 获取或懒启动目标供应商对应的常驻 `AcpConnection` 并完成握手（空闲超 45 分钟自动换新）。 */
  private async getOrCreateConnection(provider: ProviderConfig, executablePath: string) {
    const connKey = `${provider.id}|${executablePath}|${provider.proxy ?? ''}`;
    const pending = this.connectingByKey.get(connKey);
    if (pending) return { conn: await pending, reused: false };
    const current = this.connections.get(connKey);
    const reused = !!current && current.isAlive() && !current.isIdleExpired(Date.now());
    if (current && !reused) current.dispose();
    const opening = (async () => {
      let active = current;
      if (!reused || !active) active = this.spawnConnection(connKey, executablePath, provider.proxy);
      try {
        await active.ensureInitialized();
        return active;
      } catch (error) {
        const retry = reused && this.connections.get(connKey) === active && isRetryableStaleConnError(error);
        active.dispose();
        if (!retry) throw error;
      }
      const fresh = this.spawnConnection(connKey, executablePath, provider.proxy);
      try {
        await fresh.ensureInitialized();
        return fresh;
      } catch (error) {
        fresh.dispose();
        throw error;
      }
    })();
    this.connectingByKey.set(connKey, opening);
    try {
      return { conn: await opening, reused };
    } finally {
      if (this.connectingByKey.get(connKey) === opening) this.connectingByKey.delete(connKey);
    }
  }


  /** 在常驻连接中确保目标会话已通过 `session/resume` 恢复或通过 `session/new` 新建。 */
  private async ensureAcpSession(conn: AcpConnection, existingId: string, cwd: string) {
    if (existingId.length > 0 && conn.openedSessions.has(existingId)) return { sessionId: existingId, resumed: true };
    if (existingId.length > 0) {
      try {
        await conn.sendRpc('session/resume', { sessionId: existingId, cwd, mcpServers: [] }, ACP_CONTROL_TIMEOUT_MS);
        conn.openedSessions.add(existingId);
        return { sessionId: existingId, resumed: true };
      } catch { /* 历史会话文件缺失或损坏时自动回退新建会话 */ }
    }
    const created = await conn.sendRpc('session/new', { cwd, mcpServers: [] }, ACP_CONTROL_TIMEOUT_MS);
    const newId = recordUtils.readStringField({ record: created, keys: ['sessionId'] });
    if (newId.length === 0) throw new Error('agy acp session/new 未返回有效的 sessionId');
    conn.openedSessions.add(newId);
    return { sessionId: newId, resumed: false };
  }

  /** 若会话当前模型与请求模型不同，则发送 `session/set_model` 切换。 */
  private async ensureSessionModel(
    conn: AcpConnection, sessionId: string, modelId: string, signal: AbortSignal,
  ): Promise<void> {
    if (modelId.length === 0 || conn.sessionModels.get(sessionId) === modelId) return;
    await conn.sendRpc('session/set_model', { sessionId, modelId }, ACP_CONTROL_TIMEOUT_MS, signal);
    conn.sessionModels.set(sessionId, modelId);
  }

  /** 发送 `session/prompt` 并在中止信号触发时发 `session/cancel` 优雅打断本轮。 */
  private async runPromptWithCancel(input: {
    readonly conn: AcpConnection;     /** 活跃常驻连接 */
    readonly sessionId: string;       /** 目标 ACP 会话 ID */
    readonly promptText: string;      /** 本轮提示词文本 */
    readonly timeoutMs: number;       /** 超时毫秒数 */
    readonly signal: AbortSignal;     /** 中止信号 */
  }): Promise<string> {
    if (input.signal.aborted) throw new Error('上游模型请求已中止');
    const { conn, sessionId, signal } = input;
    conn.beginTurnCapture(sessionId);
    try {
      const prompt = [{ type: 'text', text: input.promptText }];
      await conn.sendRpc('session/prompt', { sessionId, prompt }, input.timeoutMs, signal);
      signal.throwIfAborted();
      return conn.endTurnCapture(sessionId).trim();
    } catch (err) {
      conn.sendNotification('session/cancel', { sessionId });
      conn.endTurnCapture(sessionId);
      conn.openedSessions.delete(sessionId);
      conn.sessionModels.delete(sessionId);
      if (signal.aborted) throw new Error('上游模型请求已中止', { cause: err });
      throw err;
    }
  }
}
