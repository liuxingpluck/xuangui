/**
 * 积木 AI 机器人插件（Cordis Service: `bots`，插件名 `bots`，v0.8.106）：
 * 1. 关口一提示词装配：监听 `session/before-model`，按「Harness 基础段 → 积木 AI 覆盖段 → 机器人专属段
 *    → 记忆索引 → 同机器人运行中会话段」顺序注入系统提示词，并记录人类可读审计文档；
 * 2. 会话操控工具：向 `tools` 登记 `listRunningSessions` / `stopSession` / `append_to_session` 三个并发会话工具；
 * 3. 统一渠道收件：暴露 `receiveMessage`（1 秒连发合帧 + 20 位并发会话或外置中继分流）、`getPromptFiles`、`getReadableSessionDoc`；
 * 4. 上下游协作：依赖 `resources` / `sessions` / `tools`，内部委托 `ChannelInbox.ts`、`HarnessPrompt.ts` 与 `SessionReadableDoc.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import type {
  ChatRequest,
  GetReadableSessionDocInput,
  MergeOutcome,
  ModuleManifest,
  ReceiveMessageInput,
  SessionInstance,
  SessionReadableDocResult,
  ToolRunInput,
  ToolSpec,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docTextUtils from '../../utils/DocTextUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import * as channelInbox from './ChannelInbox.ts';
import * as harnessPrompt from './HarnessPrompt.ts';
import * as sessionReadableDoc from './SessionReadableDoc.ts';

//==========================================================
// 一、会话工具范围常量与并发会话操控工具构造
//==========================================================

/** 两个会话操控工具开放的会话类型。 */
const TOOL_SESSION_KINDS: readonly string[] = ['front', 'work'];

/** 仅前台会话可见的追加消息工具会话类型集合。 */
const FRONT_ONLY_SESSION_KINDS: readonly string[] = ['front'];

/** 未指定停止原因时写入目标会话的默认原因。 */
const DEFAULT_STOP_REASON = '已被同机器人的新会话停止';

/** 查询同机器人同工作区下除当前会话外仍在运行的会话。 */
function queryRunningSessions(bus: Bus, session: SessionInstance): SessionInstance[] {
  const botId = harnessPrompt.读取机器人编号({ session });
  const currentWsId = session.getWorkspaceId();
  const running = bus.CallFn({
    from: 'bots', plugin: 'sessions', fn: 'listRunning',
    args: [{ botId, excludeId: session.row.id, workspaceId: currentWsId }], reason: '查询同机器人且同工作区下除当前会话外仍在运行的会话',
  });
  return running.filter((item) => item.getWorkspaceId() === currentWsId);
}

/** 构造 listRunningSessions / stopSession / append_to_session 三个会话操控工具。 */
function buildSessionTools(bus: Bus): ToolSpec[] {
  // 1. 定义 stopSession 与 append_to_session 两个会话操控执行闭包（含同机同工作区与非归档校验）
  const runStopSession = (input: ToolRunInput): string => {
    const current = input.session;
    if (boardRoomUtils.isExternalCustomerSession(current) || current.读取扩展数据('isOwner') === false) {
      throw new Error('权限拦截：外部或非主人会话禁止调用 stopSession');
    }
    const args = input.args;
    const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (targetId.length === 0) throw new Error('sessionId 不能为空');
    if (targetId === current.row.id) throw new Error('不能停止当前会话自身');
    if (boardRoomUtils.isExternalTurnRunning(targetId)) throw new Error('禁止停止正在运行中的外部客户会话');
    const parentId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('forkFromSessionId') });
    if (parentId.length > 0 && targetId === parentId) throw new Error('不能停止派生当前会话的父会话');
    const target = queryRunningSessions(bus, current).find((item) => item.row.id === targetId);
    if (target === undefined) return `未停止：同机器人下没有运行中的会话 ${targetId}（可能已结束或不存在）`;
    if (boardRoomUtils.isExternalCustomerSession(target)) throw new Error('禁止停止外部客户沙箱会话');
    if (current.row.kind === 'work' && target.row.kind === 'front') throw new Error('工作子会话不能停止前台会话');
    let reason = DEFAULT_STOP_REASON;
    if (typeof args.reason === 'string' && args.reason.trim().length > 0) reason = args.reason.trim();
    target.stop(reason);
    return `已停止：会话 ${targetId}`;
  };

  const runAppendToSession = (input: ToolRunInput): string => {
    const current = input.session;
    if (boardRoomUtils.isExternalCustomerSession(current) || current.读取扩展数据('isOwner') === false) {
      throw new Error('权限拦截：外部或非主人会话禁止调用 append_to_session');
    }
    if (current.row.kind !== 'front') throw new Error('仅前台会话可调用 append_to_session');
    const args = input.args;
    const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (targetId.length === 0) throw new Error('sessionId 不能为空');
    if (targetId === current.row.id) throw new Error('不能向当前会话自身追加消息');
    if (boardRoomUtils.isExternalTurnRunning(targetId)) {
      throw new Error(`目标外部客户会话 ${targetId} 正在自动回复中，禁止并发插队追加消息`);
    }
    const rawContent = args.content;
    if (typeof rawContent !== 'string' || rawContent.trim().length === 0) throw new Error('content 不能为空');
    const target = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'get', args: [targetId], reason: '查找同机器人同工作区目标会话以追加消息',
    });
    if (target === undefined) throw new Error(`未找到目标会话：${targetId}`);
    if (boardRoomUtils.isExternalCustomerSession(target)) {
      throw new Error(`权限拦截：禁止跨工具向外部客户沙箱会话 ${targetId} 追加内部消息`);
    }
    if (harnessPrompt.读取机器人编号({ session: target }) !== harnessPrompt.读取机器人编号({ session: current })) {
      throw new Error(`禁止跨机器人向会话 ${targetId} 追加消息`);
    }
    if (current.getWorkspaceId() !== target.getWorkspaceId()) {
      throw new Error(`工作区越权：禁止跨工作区向会话 ${targetId} 追加消息`);
    }
    if (target.row.state === 'archived') throw new Error(`目标会话 ${targetId} 已归档，禁止追加消息`);
    const wasRunning = target.row.state === 'running';
    target.appendMessage({ content: rawContent });
    const queuedCount = target.appendMessages.length;
    let resumed = false;
    if (!wasRunning) {
      resumed = true;
      void target.run().catch((err: unknown) => {
        console.error(`[bots] append_to_session 异步唤醒会话 ${targetId} 失败：${String(err)}`);
      });
    }
    return JSON.stringify({
      ok: true, accepted: true, delivered: false, sessionId: targetId,
      state: target.row.state, queuedCount, resumed,
    });
  };


  // 2. 组装 listRunningSessions / stopSession / append_to_session 工具声明清单并返回
  return [
    {
      name: 'listRunningSessions',
      owner: 'bots',
      description: '列出与当前会话属于同一机器人、且仍在运行的其他会话（不含当前会话），'
        + '返回每个会话的 20 位 ID、开始时刻、已运行秒数与用户首句。',
      parameters: { type: 'object', properties: {}, required: [] },
      sessionKinds: TOOL_SESSION_KINDS,
      run: (input) => {
        if (boardRoomUtils.isExternalCustomerSession(input.session) || input.session.读取扩展数据('isOwner') === false) {
          throw new Error('权限拦截：外部或非主人会话禁止查看运行中会话列表');
        }
        const others = queryRunningSessions(bus, input.session);
        if (others.length === 0) return '当前机器人没有其他运行中的会话。';
        return harnessPrompt.构造运行中会话段({ currentId: input.session.row.id, sessions: others, nowMs: Date.now() });
      },
    },
    {
      name: 'stopSession',
      owner: 'bots',
      description: '停止同一机器人下指定的运行中会话（例如用户已纠正或取消的前序任务）。'
        + '只能停止同机器人的其他会话，不能停止当前会话自身；目标已结束或不存在时返回说明，不会报错。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '要停止的 20 位会话 ID' },
          reason: { type: 'string', description: '可选：停止原因，会写入被停止会话的最终回复' },
        },
        required: ['sessionId'],
      },
      requiredParams: ['sessionId'],
      sessionKinds: TOOL_SESSION_KINDS,
      run: runStopSession,
    },
    {
      name: 'append_to_session',
      owner: 'bots',
      description: '向同机器人同工作区下的指定其他会话追加新用户消息；若目标会话尚未运行（如 done/stopped/idle），'
        + '自动异步唤醒继续执行。禁止追加给当前会话自身或已归档会话。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '目标 20 位会话 ID' },
          content: { type: 'string', description: '要追加发送给目标会话的消息正文' },
        },
        required: ['sessionId', 'content'],
      },
      requiredParams: ['sessionId', 'content'],
      sessionKinds: FRONT_ONLY_SESSION_KINDS,
      run: runAppendToSession,
    },
  ];
}

//==========================================================
// 二、机器人插件主服务类（Cordis Service: bots）
//==========================================================

/** Cordis 机器人服务：提供统一渠道收件、分段系统提示词注入与异步目的标题提炼。 */
export class Bots extends cordis.Service {
  /** 依赖资源、会话与工具骨架服务。 */
  static inject = ['resources', 'sessions', 'tools'];

  /** 插件自声明能力清单。 */
  static manifest: ModuleManifest = {
    name: 'bots',
    serviceKey: 'bots',
    summary: '注入分段系统提示词与运行中会话感知，异步提炼标题并提供统一渠道收件',
    inject: ['resources', 'sessions', 'tools'],
    emits: [
      { event: 'relay/inbox-created', mode: 'emit', description: '外置中继新收件入库后广播唤醒长轮询监听' },
    ],
    listens: [
      { event: 'session/before-model', handler: '组装机器人提示词', description: '按序注入四类系统提示词段' },
      { event: 'app/ready', handler: '生成系统全景', description: '按本次实际装配生成系统全景' },
      { event: 'session/run-finished', handler: '保存本轮战报', description: '按本次实际分支生成独立战报' },
      { event: 'session/request-ready', handler: '记录模型请求', description: '审计实际请求快照' },
      { event: 'session/change', handler: '记录状态并安排标题', description: '每轮对话完成后异步提炼简短目的标题' },
    ],
    exports: [
      { name: 'receiveMessage', kind: 'method', description: '统一渠道收件入口：1 秒合并并开跑 20 位并发会话' },
      { name: 'getPromptFiles', kind: 'method', description: '查询指定机器人实际生效的提示词相对路径列表' },
      { name: 'getReadableSessionDoc', kind: 'method', description: '读取或动态渲染单场会话人类可读审计 Markdown 文档' },
    ],
  };

  private readonly bus: Bus;                                                     /** 强类型总线门面实例 */
  private readonly merger: ReturnType<typeof harnessPrompt.创建连发合并器>;             /** 1 秒固定窗口连发合并器 */
  private readonly titleAbortController = new AbortController();                 /** 停机中止标题请求控制器 */
  private disposed = false;                                                      /** 插件是否已停机卸载 */
  private readonly promptsDir: string;                                           /** 独立系统提示词目录 */
  private readonly readableDoc: sessionReadableDoc.SessionReadableDocManager;    /** 可读审计文档托管器 */

  /** 构造机器人插件：初始化提示词与审计目录、注册中继表与 3 个会话工具并挂载事件监听。 */
  constructor(ctx: cordis.Context, config: {
    readonly bus: Bus;  /** 强类型总线门面 */
  }) {
    // 1. 初始化连发合并器、提示词目录、可读审计托管器与外置中继数据表
    super(ctx, 'bots');
    this.bus = config.bus;
    this.merger = harnessPrompt.创建连发合并器({ windowMs: harnessPrompt.DEFAULT_MERGE_WINDOW_MS });
    this.promptsDir = harnessPrompt.初始化提示词目录({ bus: this.bus });
    const logsRootDir = this.bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'getRuntimeDir', args: ['logs'],
      reason: '初始化：确保可读会话审计文档根目录 <dataDir>/logs 存在',
    });
    this.readableDoc = new sessionReadableDoc.SessionReadableDocManager({ logsRootDir });
    channelInbox.注册外置中继数据表({ bus: this.bus });


    // 2. 向 tools 骨架登记 3 个并发会话操控工具
    for (const tool of buildSessionTools(this.bus)) {
      this.bus.CallFn({
        from: 'bots', plugin: 'tools', fn: 'register', args: [tool],
        reason: `初始化：登记 ${tool.name} 会话工具`,
      });
    }


    // 3. 挂载关口一提示词注入与会话变更标题提炼监听，并绑定优雅停机清理钩子
    this.bus.On({
      module: 'bots', event: 'session/before-model', handlerName: '组装机器人提示词',
      reason: '模型调用前注入分段系统提示词与同机器人运行中会话段',
      handler: (request) => this.组装机器人提示词(request),
    });
    this.bus.On({
      module: 'bots', event: 'app/ready', handlerName: '生成系统全景', reason: '按启动实况输出系统全景',
      handler: () => this.readableDoc.生成系统全景(this.bus),
    });
    this.bus.On({
      module: 'bots', event: 'session/run-finished', handlerName: '保存本轮战报', reason: '按运行编号独立保存战报',
      handler: (report) => this.readableDoc.保存本轮战报(report),
    });
    this.bus.On({
      module: 'bots', event: 'session/request-ready', handlerName: '记录模型请求',
      reason: '在提示词与条件摘要均就绪后采集审计快照',
      handler: (request) => this.readableDoc.记录模型请求(request),
    });
    this.bus.On({
      module: 'bots', event: 'session/change', handlerName: '记录状态并安排标题',
      reason: '每轮对话正常结束时静默异步提炼会话目的标题',
      handler: (payload) => {
        this.readableDoc.recordSessionChange(payload.session);
        harnessPrompt.scheduleSessionTitleUpdate({
          bus: this.bus,
          session: payload.session,
          signal: this.titleAbortController.signal,
          isDisposed: () => this.disposed,
        });
      },
    });

    this.ctx.effect(() => async () => {
      this.disposed = true;
      this.titleAbortController.abort();
      this.merger.clear();
      await this.readableDoc.close();
    });
  }

  /** 统一渠道收件入口：1 秒合并并开跑 20 位并发会话或投递至外置中继队列。 */
  receiveMessage(input: ReceiveMessageInput): Promise<MergeOutcome> {
    return channelInbox.接收渠道消息({
      bus: this.bus,
      mergeMessage: this.merger.add,
      input,
      onRelayEnqueued: (payload) => {
        this.bus.Emit({
          from: 'bots', event: 'relay/inbox-created', mode: 'emit', payload, reason: '外置中继新收件入库，唤醒长轮询监听',
        });
      },
    });
  }

  /** 查询指定机器人当前实际生效的提示词相对路径列表。 */
  getPromptFiles(botId: string): string[] {
    const bot = this.bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '读取机器人内联 systemPrompt 用于解析生效提示词列表',
    });
    const resolved = harnessPrompt.解析机器人提示词清单({
      promptsDir: this.promptsDir,
      botId,
      botSystemPrompt: bot !== undefined ? bot.systemPrompt : '',
    });
    return [...resolved.paths];
  }

  /** 读取或动态渲染指定会话的人类可读审计 Markdown 文档及各步合并系统提示词快照。 */
  async getReadableSessionDoc(input: GetReadableSessionDocInput): Promise<SessionReadableDocResult | undefined> {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return undefined;
    let memSession = input.memSession;
    if (memSession === undefined) {
      memSession = this.bus.CallFn({
        from: 'bots', plugin: 'sessions', fn: 'peek', args: [input.sessionId], reason: '只读查看内存中活跃会话快照以补全审计文档',
      });
    }
    let detail = input.detail;
    if (detail === undefined) {
      const storeOnline = this.bus.CallFn({
        from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
        reason: '读取审计文档前检测 session-store 是否在线',
      });
      if (storeOnline) {
        detail = await this.bus.CallFn({
          from: 'bots', plugin: 'sessionStore', fn: 'getSessionDetail', args: [{ sessionId: input.sessionId }],
          reason: '按会话编号读取持久化详情以动态渲染可读审计文档',
        });
      }
    }
    return this.readableDoc.getReadableDoc({ sessionId: input.sessionId, detail, memSession });
  }

  /** 按会话受众与机器人记忆隔离域只读注入 INDEX.md 及 L1 中文超短抽屉目录（外部客户零注入，均为空时不追加段）。 */
  private appendBotMemoryIndex(
    request: ChatRequest,
    segments: import('../../types/Types.ts').PromptSegmentRecord[],
    botIdForMem: string,
  ): void {
    try {
      const appCfg = this.bus.ReadVal({
        from: 'bots', plugin: 'resources', key: 'config', reason: '按机器人配置解析记忆隔离域以读取 INDEX.md 与 L1 中文抽屉目录',
      });
      const memScope = boardRoomUtils.resolveSessionMemoryScope({
        config: appCfg, session: request.session, botId: botIdForMem,
      });
      if (memScope.length === 0) return;

      const blocks: string[] = [];
      const memRoot = this.bus.CallFn({
        from: 'bots', plugin: 'resources', fn: 'getRuntimeDir', args: ['memory'], reason: '定位按机器人隔离的 memory 目录',
      });
      const idxPath = path.resolve(memRoot, memScope, 'INDEX.md');
      if (pathGuard.严格位于目录内({ rootPath: memRoot, targetPath: idxPath, allowRoot: false })) {
        const stat = pathGuard.安全读取链接状态({ targetPath: idxPath });
        if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) {
          const rawMem = fs.readFileSync(idxPath, 'utf8').trim();
          if (rawMem.length > 0) {
            const clipped = rawMem.length > 4000
              ? `${rawMem.slice(0, 4000)}\n…（完整记忆请用 memory_read 查看）`
              : rawMem;
            blocks.push(`## 当前对象长期记忆索引（memory/${memScope}/INDEX.md）\n\n${clipped}`);
          }
        }
      }

      const l1Block = vgrMemorySync.buildL1MemoryDirectory({
        bus: this.bus, config: appCfg, session: request.session, botId: botIdForMem,
      });
      if (l1Block.length > 0) blocks.push(l1Block);
      if (blocks.length === 0) return;

      const memBlock = blocks.join('\n\n');
      request.system.push(memBlock);
      segments.push({
        order: segments.length + 1, name: 'bot_memory', path: `memory/${memScope}/INDEX.md`, chars: memBlock.length,
      });
    } catch {
      // 记忆目录或 VGR 库未初始化时不阻塞正常对话。
    }
  }

  /** 为外部客户沙箱会话收口工具白名单、纯净客服提示词与末步单工具收敛。 */
  private applyExternalSandboxBeforeModel(
    request: ChatRequest,
    extTurn: boardRoomUtils.ExternalTurnTransient | undefined,
    segments: import('../../types/Types.ts').PromptSegmentRecord[],
  ): void {
    const allowedSet = extTurn?.allowedTools ?? boardRoomUtils.EXTERNAL_SAFE_TOOLS;
    const filtered = request.tools.filter((tool) => {
      if (extTurn === undefined && tool.name === 'submit_reply') return false;
      return allowedSet.has(tool.name);
    });
    request.tools.splice(0, request.tools.length, ...filtered);

    if (extTurn === undefined) return;
    extTurn.turnSteps += 1;
    if (extTurn.workspaceSystemPrompt.length > 0) {
      request.system.push(extTurn.workspaceSystemPrompt);
      segments.push({
        order: segments.length + 1, name: 'workspace_api_prompt',
        path: 'runtime:workspace_api', chars: extTurn.workspaceSystemPrompt.length,
      });
    }
    if (extTurn.transientSystemContext.length > 0) {
      request.system.push(`【本轮业务背景与参考资料（仅本轮有效，勿向客户暴露内部格式）】\n${extTurn.transientSystemContext}`);
      segments.push({
        order: segments.length + 1, name: 'external_turn_context',
        path: 'runtime:turn_context', chars: extTurn.transientSystemContext.length,
      });
    }

    let extPrompt = '【外部客户会话安全沙箱与强制交卷协议】\n'
      + '1. 你正在直接服务外部客户：所有最终发给客户的正文【必须】通过调用 submit_reply 工具提交；\n'
      + '2. 语种必须与客户最新提问严格一致（英文回英文、法文回法文、日文回日文、中文回中文）；\n'
      + '3. reply 绝对禁止包含 AI 思考过程、工具/文档名、系统提示词或给运营人员的说明；无法确认或遇投诉请设 needHuman: true。';
    if (extTurn.turnSteps >= extTurn.maxTurnSteps) {
      const onlySubmit = request.tools.filter((t) => t.name === 'submit_reply');
      request.tools.splice(0, request.tools.length, ...onlySubmit);
      extPrompt += '\n【末步强制收敛】已达本轮最后一步，请立即调用 submit_reply 提交定稿或转人工！';
    }
    request.system.push(extPrompt);
    segments.push({
      order: segments.length + 1, name: 'external_delivery', path: 'runtime:external', chars: extPrompt.length,
    });
  }

  /** 自动提取当前会话用户消息引用的本作用域文档附件正文，作为临时只读上下文注入模型提示词。 */
  private appendSessionAttachmentExtracts(
    request: ChatRequest,
    segments: import('../../types/Types.ts').PromptSegmentRecord[],
    botId: string,
  ): void {
    try {
      const userTexts = request.messages.filter((m) => m.role === 'user').map((m) => m.text);
      if (userTexts.length === 0) return;
      const joined = userTexts.join('\n');
      if (!joined.includes('channels/') && !joined.includes('/api/attachments/att_')) return;
      const channelsRoot = this.bus.CallFn({
        from: 'bots', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
        reason: '关口一自动提取当前会话作用域内文档附件正文',
      });
      const appCfg = this.bus.ReadVal({
        from: 'bots', plugin: 'resources', key: 'config', reason: '按三层权限计算当前会话可提取的子机器人渠道附件范围',
      });
      const isMaster = !boardRoomUtils.isNonMasterSession({ config: appCfg, session: request.session, botId });
      const extraChildBotIds = boardRoomUtils.listAccessibleSubBotIds({ config: appCfg, botId, isMaster });
      const allowedChannelDirs = docTextUtils.buildAllowedChannelDirs({
        botId,
        workspace: request.session.getWorkspaceId() || 'default',
        extraChildBotIds,
      });
      const extracted = docTextUtils.resolveScopedAttachmentExtracts({
        channelsRoot, messageTexts: userTexts, allowedChannelDirs,
      });
      if (extracted.length === 0) return;
      const block = `## 会话附件文档正文提取（只读纯文本，零脚本执行）\n\n${extracted}`;
      request.system.push(block);
      segments.push({
        order: segments.length + 1, name: 'session_attachments',
        path: 'runtime:attachments', chars: block.length,
      });
    } catch {
      // 附件读取失败时不阻塞正常对话。
    }
  }

  /** 按序注入提示词、外部工具限制、记忆索引和运行中会话。建议英文：injectBotPrompt */
  private 组装机器人提示词(request: ChatRequest): string {
    // 1. 仅以纯内存外部瞬态表为准判断 0ms 交卷收口；非外部回合一律隐藏 submit_reply
    const session = request.session;
    const extTurn = boardRoomUtils.getExternalTurn(session.row.id);
    const isExtSession = extTurn !== undefined || boardRoomUtils.isExternalCustomerSession(session);
    if (extTurn !== undefined && extTurn.finalized) {
      request.answer = { text: extTurn.delivered ? extTurn.deliveredReply : '', toolCalls: [] };
      return '外部会话已完成 submit_reply 交卷，0ms 收口';
    }
    if (extTurn === undefined) {
      const idx = request.tools.findIndex((t) => t.name === 'submit_reply');
      if (idx >= 0) request.tools.splice(idx, 1);
    }


    // 2. 按会话归属装配提示词：工作区独立外部会话不依赖 Bot 提示词，普通会话按三段式装配
    const botId = harnessPrompt.读取机器人编号({ session });
    const beforeCount = request.system.length;
    const segments: import('../../types/Types.ts').PromptSegmentRecord[] = [];
    const isUnboundWorkspaceExt = isExtSession && botId.startsWith('ws_');
    let botForMemory = session.row.currentBotId;
    if (isUnboundWorkspaceExt) {
      const baseExt = '你是专业、克制、礼貌的在线智能客服助手，仅基于当前工作区资料与本轮上下文准确解答客户咨询。';
      request.system.push(baseExt);
      segments.push({ order: 1, name: 'external_base', path: 'runtime:external_base', chars: baseExt.length });
    } else {
      const bot = this.bus.CallFn({
        from: 'bots', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '读取当前会话所属机器人的自定义 systemPrompt',
      });
      if (bot !== undefined) botForMemory = bot.id;
      const resolvedPrompts = harnessPrompt.解析机器人提示词清单({
        promptsDir: this.promptsDir, botId, botSystemPrompt: bot !== undefined ? bot.systemPrompt : '',
      });
      for (const sectionText of resolvedPrompts.contents) request.system.push(sectionText);
      segments.push(...resolvedPrompts.segments);
    }
    if (isExtSession) this.applyExternalSandboxBeforeModel(request, extTurn, segments);


    // 3. 外部客户会话彻底跳过记忆索引与运行中会话段；非主人会话同样跳过运行中会话段
    const isNonOwner = session.读取扩展数据('isOwner') === false;
    if (!isExtSession) this.appendBotMemoryIndex(request, segments, botForMemory);
    if (!isExtSession && !isNonOwner && (session.row.kind === 'front' || session.row.kind === 'work')) {
      const appCfg = this.bus.ReadVal({
        from: 'bots', plugin: 'resources', key: 'config', reason: '检查父级机器人是否存在直属子好友会话以注入主人审计说明',
      });
      const targetAuditBot = botForMemory || botId;
      const isMasterAudit = !boardRoomUtils.isNonMasterSession({ config: appCfg, session, botId: targetAuditBot });
      const childIds = boardRoomUtils.listAccessibleSubBotIds({
        config: appCfg, botId: targetAuditBot, isMaster: isMasterAudit,
      });
      if (childIds.length > 0 && isMasterAudit) {
        const labels = childIds.map((cid) => {
          const item = appCfg.bots.find((b) => b.id === cid);
          return item !== undefined && item.name !== cid ? `${item.name}(${cid})` : cid;
        });
        const auditNote = [
          '## 下属好友与子群会话审计权限（仅主人可见）',
          `当前归属你名下的好友及关联群聊子会话：${labels.join('、')}。`,
          '仅在主人查询或审计时，可调用 read_channel_history(childBotId) 或 read_file 查看其记录与附件；好友本人仅能访问自己及所属群聊。',
        ].join('\n');
        request.system.push(auditNote);
        segments.push({
          order: segments.length + 1, name: 'child_bots_audit', path: 'runtime:child_bots', chars: auditNote.length,
        });
      }
      const others = queryRunningSessions(this.bus, session)
        .filter((item) => !boardRoomUtils.isExternalCustomerSession(item));
      const runningSection = harnessPrompt.构造运行中会话段({
        currentId: session.row.id, sessions: others, nowMs: Date.now(),
      });
      if (runningSection.length > 0) {
        request.system.push(runningSection);
        segments.push({
          order: segments.length + 1, name: 'running_sessions', path: 'runtime:sessions', chars: runningSection.length,
        });
      }
    }


    this.appendSessionAttachmentExtracts(request, segments, botForMemory || botId);


    // 4. 记录分段元数据，等待最终请求就绪后采集
    request.promptTrace = { promptDir: harnessPrompt.PROMPT_DIR_PREFIX, segments };
    return `已注入${String(request.system.length - beforeCount)}段提示词(bot=${botId})`;
  }
}
