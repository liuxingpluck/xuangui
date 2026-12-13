/**
 * 积木 AI 内建工具插件总装入口（Cordis Service: `builtinTools`，插件名 `builtin-tools`）：
 * 1. 显式声明依赖 `tools` / `resources` / `sessions`，在构造期向 `tools` 骨架集中登记全部内建工具；
 * 2. 涵盖工作区文件读写删搜、受控 CLI 命令执行、`create_work_session` 工作子会话派生、记忆陪伴、飞书发送与聚焦画布；
 * 3. 核心导出：`构造内建工具清单`、`BuiltinTools`（向 Web 路由暴露工具清单与 CLI 审核卡片查询/裁决接口）。
 * 上游调用方：`src/plugins/Index.ts`（插件装配）、`src/plugins/ch_web_api/`（工具审核路由）；
 * 下游依赖：`CompanionOps.ts`、`FileAndCmdOps.ts`、`ch_web_api/HttpCore.ts`、`utils/RecordUtils.ts`。
 */
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import type {
  DecideApprovalInput,
  DecideApprovalResponse,
  ListPendingApprovalsInput,
  ModuleManifest,
  SessionRow,
  ToolApprovalItem,
  ToolRunInput,
  ToolSpec,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from '../ch_web_api/HttpCore.ts';
import * as companionOps from './CompanionOps.ts';
import * as fileAndCmdOps from './FileAndCmdOps.ts';

//==========================================================
//  1. 常量与工作子会话派生（create_work_session）
//==========================================================

/** 前台与后台工作会话均可调用的共享会话类型列表。 */
const SHARED_SESSION_KINDS: readonly ('front' | 'work')[] = ['front', 'work'];
/** 仅允许后台工作会话（`work`）调用的破坏性工具会话范围。 */
const WORK_ONLY_KINDS: readonly ('work')[] = ['work'];
/** 仅允许前台对话会话（`front`）调用的派生工具会话范围。 */
const FRONT_ONLY_KINDS: readonly ('front')[] = ['front'];
/** 子会话完成后回传给父会话的摘要最大字符数（防撑爆上下文）。 */
const MAX_WORK_SUMMARY_CHARS = 1500;

/**
 * 由当前前台 `front` 会话派生并同步等待执行一个完整 `work` 工作子会话。
 * 触发入口：内建工具 `create_work_session`（仅限 `front` 会话可见）。
 * 安全与血缘边界：继承父会话工作区与模型、写入 `forkFromSessionId`，并联动监听父会话 `AbortSignal` 级联中止。
 * 建议英文：executeCreateWorkSession
 */
async function 创建并等待工作子会话(bus: Bus, input: ToolRunInput): Promise<string> {
  // 1. 校验会话类型、必填任务文本与父会话存活状态
  const current = input.session;
  if (current.row.kind !== 'front') throw new Error('仅前台会话可派生工作会话');
  const rawTask = input.args.task;
  if (typeof rawTask !== 'string' || rawTask.trim().length === 0) throw new Error('参数 task 不能为空');
  if (input.signal.aborted) throw new Error('父会话已停止，取消派生工作会话');


  // 2. 继承父会话元数据并按模型能力缓存解析后台 work 默认思考强度
  const parentId = current.row.id;
  const botId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botId'), fallback: 'default' });
  const botName = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botName'), fallback: botId });
  const workspace = current.getWorkspaceId() || 'default';
  const channel = recordUtils.readNonEmptyText({ value: current.读取扩展数据('channel'), fallback: 'app' });
  let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: input.args.thinkingEffort });
  if (thinkingEffort === 'default') {
    const config = bus.ReadVal({
      from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '读取配置快照按目标模型解析后台 work 子会话次高思考强度',
    });
    const resolvedDefault = httpCore.resolveCachedDefaultThinkingLevel({ config, fullModel: current.row.model });
    if (resolvedDefault !== '') thinkingEffort = resolvedDefault;
    else if (!httpCore.inspectCachedModelThinking({ config, fullModel: current.row.model }).hasExplicitSpec) {
      thinkingEffort = 'high';
    }
  }


  // 3. 通过 sessions 插件创建带分叉血缘的 work 子会话并投递初始任务
  const childSession = bus.CallFn({
    from: 'builtin-tools', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'work', model: current.row.model, thinkingEffort,
      originBotId: botId, currentBotId: botId, handledBotIds: [botId],
      meta: { botId, botName, workspace, workspaceId: workspace, channel, forkFromSessionId: parentId, thinkingEffort },
    }],
    reason: '前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘',
  });
  childSession.send(rawTask.trim());
  if (input.signal.aborted) throw new Error('父会话已停止，取消派生工作会话');


  // 4. 绑定父会话中止级联回调并等待子会话运行结束
  /** 父会话停止时中止子会话。建议英文：onParentAbort */
  const 父会话停止时中止子会话 = (): void => {
    if (childSession.row.state !== 'archived') {
      try { childSession.stop('父会话已停止'); } catch { /* 忽略已停机子会话 */ }
    }
  };
  input.signal.addEventListener('abort', 父会话停止时中止子会话, { once: true });
  let finalRow: SessionRow;
  try {
    finalRow = await childSession.run();
  } finally {
    input.signal.removeEventListener('abort', 父会话停止时中止子会话);
  }


  // 5. 截断过长回复并拼装结构化执行摘要返回给父会话模型
  let summary = finalRow.reply.trim() || '（无文本摘要）';
  if (summary.length > MAX_WORK_SUMMARY_CHARS) summary = `${summary.slice(0, MAX_WORK_SUMMARY_CHARS)}…`;
  return [
    '工作子会话执行完成：',
    `sessionId: ${finalRow.id}`,
    `kind: ${finalRow.kind}`,
    `state: ${finalRow.state}`,
    `思考强度：${thinkingEffort}`,
    `steps: ${String(finalRow.steps)}`,
    `forkFromSessionId: ${parentId}`,
    `summary: ${summary}`,
  ].join('\n');
}

//==========================================================
//  2. 内建工具清单装配与 Cordis 插件服务
//==========================================================

/**
 * 构造全部内建工具定义清单（文件 6 项 + 子会话派生 + CLI 命令 + 记忆陪伴 5 项 + 飞书发送 + 聚焦画布）。
 * 调用方：`BuiltinTools` 构造函数（初始化期间逐一登记至 `tools` 骨架）。
 */
export function 构造内建工具清单(deps: {
  readonly bus: Bus;                                             /** 总线门面 */
  readonly approvalStore: fileAndCmdOps.CommandApprovalStore;    /** CLI 审核状态机 */
}): ToolSpec[] {
  // 1. 准备 Schema 构造简写与文件类工具统一参数适配器
  const { bus, approvalStore } = deps;
  const { objSchema, pStr, pNum } = recordUtils;
  type FileOpArg = {
    readonly bus: Bus;                            /** 总线门面 */
    readonly session: ToolRunInput['session'];    /** 当前会话 */
    readonly args: ToolRunInput['args'];          /** 工具入参 */
    readonly signal: AbortSignal;                 /** 中止信号 */
  };
  const fRun = (fn: (p: FileOpArg) => Promise<string> | string) => (
    (i: ToolRunInput) => fn({ bus, session: i.session, args: i.args, signal: i.signal })
  );


  // 2. 声明文件操作、子会话派生、受控命令与陪伴协作工具规格数组
  return [
    {
      name: 'list_dir', owner: 'builtin-tools', sessionKinds: SHARED_SESSION_KINDS,
      description: '列出当前会话绑定工作区内指定目录（默认根目录）的直接子目录与文件。',
      parameters: objSchema({ path: pStr('可选：相对工作区根目录的目录路径（默认 .）') }),
      run: fRun(fileAndCmdOps.执行列出目录),
    },
    {
      name: 'read_file', owner: 'builtin-tools', requiredParams: ['path'], sessionKinds: SHARED_SESSION_KINDS,
      description: '读取工作区文件或本会话收到的渠道附件（自动零脚本提取 docx/pdf/xlsx/pptx 与纯文本，支持 startLine/endLine 行切片）。',
      parameters: objSchema({
        path: pStr('相对工作区路径，或本会话收到的 channels/<ch>/YYYY-MM-DD/attachments/<文件名> 附件路径'),
        startLine: pNum('可选：起始行号（1 基）', true), endLine: pNum('可选：结束行号（1 基）', true),
      }, ['path']),
      run: fRun(fileAndCmdOps.执行读取文件),
    },
    {
      name: 'search_files', owner: 'builtin-tools', requiredParams: ['query'], sessionKinds: SHARED_SESSION_KINDS,
      description: '在工作区内按字面量精确检索文本内容（最多返回 200 条命中，跳过敏感与二进制文件）。',
      parameters: objSchema({
        query: pStr('要检索的纯文本关键词'), path: pStr('可选：限定的相对子目录或文件路径（默认 .）'),
      }, ['query']),
      run: fRun(fileAndCmdOps.执行搜索文件),
    },
    {
      name: 'write_file', owner: 'builtin-tools', requiredParams: ['path', 'content'],
      sessionKinds: SHARED_SESSION_KINDS,
      description: '原子写入或创建工作区纯文本文件（≤1MB，对 front 与 work 会话开放）。',
      parameters: objSchema({
        path: pStr('相对工作区根目录的目标文件路径'), content: pStr('完整文件内容文本'),
      }, ['path', 'content']),
      run: fRun(fileAndCmdOps.执行写入文件),
    },
    {
      name: 'edit_file', owner: 'builtin-tools', requiredParams: ['path', 'oldText', 'newText'],
      sessionKinds: SHARED_SESSION_KINDS,
      description: '对工作区纯文本文件执行唯一匹配片段的精确替换（对 front 与 work 会话开放）。',
      parameters: objSchema({
        path: pStr('相对工作区根目录的目标文件路径'),
        oldText: pStr('文件中必须唯一存在的原文本片段'), newText: pStr('替换后的新文本内容'),
      }, ['path', 'oldText', 'newText']),
      run: fRun(fileAndCmdOps.执行编辑文件),
    },
    {
      name: 'delete_file', owner: 'builtin-tools', requiredParams: ['path'], sessionKinds: WORK_ONLY_KINDS,
      description: '删除工作区内的普通文件，拒绝删除根目录、目录或符号链接（仅限 work 会话使用）。',
      parameters: objSchema({ path: pStr('相对工作区根目录的文件路径') }, ['path']),
      run: fRun(fileAndCmdOps.执行删除文件),
    },
    {
      name: 'create_work_session', owner: 'builtin-tools', requiredParams: ['task'], sessionKinds: FRONT_ONLY_KINDS,
      description: '从当前前台会话一键创建并执行一个完整 work 并发工作会话（继承工作区与模型并记录分叉血缘）。',
      parameters: objSchema({
        task: pStr('交由 work 子会话执行的完整任务说明'),
        thinkingEffort: pStr('可选：后台 work 会话的思考强度，默认取次高档', recordUtils.ORDERED_THINKING_LEVELS),
      }, ['task']),
      run: (input) => 创建并等待工作子会话(bus, input),
    },
    {
      name: 'run_command', owner: 'builtin-tools', requiredParams: ['command'], sessionKinds: SHARED_SESSION_KINDS,
      description: '在当前会话工作区内受控执行一条 CLI / Bash 命令（审核确认模式下弹审核卡片；高危命令恒拦截）。',
      parameters: objSchema({
        command: pStr('待执行的 CLI / Bash 单条命令文本'),
        cwd: pStr('可选：相对工作区根目录的执行子目录（默认 .）'),
        reason: pStr('可选：向用户说明执行原因（展示在审核卡片上）'),
        timeoutMs: pNum('可选：超时上限毫秒数（默认 30000，最大 120000）', true),
      }, ['command']),
      run: (i) => fileAndCmdOps.执行命令({ bus, approvalStore, session: i.session, args: i.args, signal: i.signal }),
    },
    ...companionOps.构造记忆与陪伴工具清单({ bus }),
    ...companionOps.构造飞书发送工具清单({ bus }),
    companionOps.buildFocusSetToolSpec({ bus }),
    companionOps.buildUiControlToolSpec({ bus }),
  ];
}

/** Cordis 内建工具装配插件：显式依赖 tools / resources / sessions 并在构造期注册全部内建工具。 */
export class BuiltinTools extends cordis.Service {
  static inject = ['tools', 'resources', 'sessions'];

  static manifest: ModuleManifest = {
    name: 'builtin-tools',
    serviceKey: 'builtinTools',
    summary: '向 tools 骨架注册受控工作区文件工具与 work 子会话派生工具（显式声明依赖边界）',
    inject: ['tools', 'resources', 'sessions'],
    emits: [],
    listens: [],
    exports: [
      { name: 'listRegisteredToolNames', kind: 'method', description: '列出本内置插件已登记的全部内建工具名称' },
      { name: 'listPendingApprovals', kind: 'method', description: '列出当前挂起等待用户确认的 CLI 命令审核卡片' },
      { name: 'decideApproval', kind: 'method', description: '提交用户对 CLI 命令审核卡片的允许或拒绝裁决' },
    ],
  };

  /** 总线门面，用于向 tools / resources / sessions 插件发起受控调用。 */
  private readonly bus: Bus;
  /** 本插件启动时已登记至 tools 骨架的工具名快照，供健康检查与自检核对。 */
  private readonly registeredToolNames: string[] = [];
  /** CLI 命令审核卡片内存状态机（停机时由 ctx.effect 自动拒绝并清理）。 */
  private readonly approvalStore: fileAndCmdOps.CommandApprovalStore;

  /**
   * 构造内建工具插件，绑定停机清理钩子并经 Bus 向 `tools` 骨架逐一登记全部内建工具。
   * 调用方：Cordis 插件容器（由 `src/plugins/Index.ts` 注册启动）。
   */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus }) {
    // 1. 初始化总线引用与 CLI 命令审核状态机，并注册停机清理钩子
    super(ctx, 'builtinTools');
    this.bus = config.bus;
    this.approvalStore = new fileAndCmdOps.CommandApprovalStore({ bus: this.bus });
    const storeRef = this.approvalStore;
    this.ctx.effect(() => () => { storeRef.disposeAll(); });


    // 2. 装配全部内建工具规格并逐项注册到全局 tools 骨架
    const specs = 构造内建工具清单({ bus: this.bus, approvalStore: this.approvalStore });
    for (const spec of specs) {
      this.bus.CallFn({
        from: 'builtin-tools', plugin: 'tools', fn: 'register', args: [spec],
        reason: `初始化：向 tools 骨架登记内建工具 ${spec.name}`,
      });
      this.registeredToolNames.push(spec.name);
    }
  }

  /** 返回本插件已登记至 tools 骨架的全部内建工具名称列表副本。 */
  listRegisteredToolNames(): readonly string[] {
    return [...this.registeredToolNames];
  }

  /** 列出当前挂起等待用户确认的 CLI 命令审核卡片。 */
  listPendingApprovals(query: ListPendingApprovalsInput | undefined): ToolApprovalItem[] {
    return this.approvalStore.listPending(query);
  }

  /** 提交用户对单条 CLI 命令审核卡片的允许或拒绝裁决。 */
  decideApproval(input: DecideApprovalInput): DecideApprovalResponse {
    return this.approvalStore.decide(input);
  }
}
