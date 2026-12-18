/**
 * 积木 AI 核心公共类型与跨插件服务/事件契约定义（全仓唯一类型真源，v0.8.106）：
 * 1. 核心职责：集中定义工具规格、供应商/机器人配置快照、插件能力声明（`ModuleManifest`）、
 *    各领域服务导出接口（`BusServiceMap`）以及全部总线事件载荷与派发语义（`BusEventMap`）；
 * 2. 模块组织：会话相关高频类型拆分在 `src/types/SessionTypes.ts` 并由本文件统一重导出，
 *    Bus 原语入参拆分在 `src/types/BusTypes.ts`；
 * 3. 上游引用方：被 `src/Bus.ts`、三大骨架服务（`Resources` / `Tools` / `Sessions`）及全部内置插件共享。
 */
import type { FeishuSdkFactory } from '../plugins/ch_feishu/ClientRuntime.ts';
import type * as cordis from 'cordis';
import type * as bunDrizzle from 'drizzle-orm/bun-sqlite';
import type * as sqliteCore from 'drizzle-orm/sqlite-core';
import type {
  BotChatMessage, BotMessagesQuery, BuildSessionMapQuery, BuiltSessionMapResult,
  CreateSessionOptions, DeleteBotMessageInput, DeleteBotMessageResult, DeleteSessionInput, DeleteSessionResult,
  EntryTraceSnapshot, FindCustomerSessionQuery, GetReadableSessionDocInput,
  MergeOutcome, ReceiveMessageInput, RecordExternalMessageInput, RecordExternalMessageResult,
  RunningSessionQuery, SessionDetailQuery, SessionInstance, SessionInstanceFilter, SessionListQuery,
  SessionMessage, SessionMessagesQuery, SessionReadableDocResult, SessionRow, SessionState,
  SessionWorkspaceInfo, SetSessionArchivedInput, SetSessionArchivedResult, SetSessionTitleInput,
  SetSessionTitleResult, StoredSessionDetail, StoredSessionSummary, ThinkingEffort, ToolCall, ToolOutcome,
  UpdateSessionArchiveStateInput, UpdateSessionMapMetaInput, UpdateSessionMapMetaResult,
  UpdateSessionTitleInput, WorkspaceSessionStat,
} from './SessionTypes.ts';

export * from './SessionTypes.ts';
export type {
  FocusBoardState, FocusCard, FocusSubtask, FocusTurnSnapshot,
} from '../utils/BoardAndRoomUtils.ts';

/** 暴露给模型声明的工具元数据摘要与入参结构。 */
export interface ToolSummary {
  readonly name: string;                            /** 工具唯一名称 */
  readonly description: string;                     /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;    /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];      /** 必填参数名列表 */
}

/** 对外展示的已注册工具目录元数据摘要（不含执行回调）。 */
export interface ToolCatalogItem {
  readonly name: string;                                 /** 工具唯一名称 */
  readonly description: string;                          /** 工具功能说明 */
  readonly parameters?: Record<string, unknown>;         /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];           /** 必填参数名称列表 */
  readonly sessionKinds: readonly string[];              /** 允许调用该工具的会话类型列表 */
  readonly owner: string;                                /** 归属注册插件名称（如 tools / bots） */
}

/** 单步模型推理产出的文本回复与待执行工具调用清单。 */
export interface ModelAnswer {
  text: string;             /** 模型本步产出的自然语言回复 */
  toolCalls: ToolCall[];    /** 模型请求继续执行的工具调用列表 */
}

/** 单个上游模型供应商配置项（完整兼容现有 config.yaml）。 */
export interface ProviderConfig {
  readonly id: string;                   /** 供应商唯一 ID */
  readonly api: string;                  /** 协议类型（如 openai-completions / anthropic-messages） */
  readonly baseUrl: string;              /** 上游 API 根地址 */
  readonly apiKey: string;               /** 上游访问密钥 */
  readonly models: readonly string[];    /** 预声明模型 ID 清单 */
  readonly proxy?: string;               /** 可选出站代理策略 */
  readonly timeout_ms?: number;          /** 可选单次上游请求超时毫秒数 */
  readonly planName?: string;            /** 账号套餐名称 */
  readonly plan_name?: string;           /** 兼容下划线写法的套餐名称 */
}

/** 单个机器人 Webhook 回调配置项。 */
export interface BotWebhookConfig {
  readonly id: string;          /** Webhook 条目唯一 ID */
  readonly name: string;        /** Webhook 显示名称 */
  readonly url: string;         /** Webhook 回调地址（仅支持 http:// 或 https://） */
  readonly enabled: boolean;    /** 是否启用该 Webhook */
  readonly proxy?: string;      /** 可选 HTTP 代理（如 http://127.0.0.1:7892） */
  readonly token?: string;      /** 可选 Bearer 鉴权令牌 */
}

/** 单个机器人配置项（完整兼容现有 config.yaml）。 */
export interface BotConfig {
  readonly id: string;                                  /** 机器人配置唯一 ID */
  readonly name: string;                                /** 机器人显示名称 */
  readonly model: string;                               /** 默认模型标识（provider/model） */
  readonly fallbackModels?: readonly string[];          /** 可选备用模型链 */
  readonly systemPrompt: string;                        /** 机器人专属系统提示词 */
  readonly workspace: string;                           /** 默认绑定的工作区名称 */
  readonly relayWorker?: string;                        /** 可选绑定的外置中继工作节点标识 */
  readonly webhooks?: readonly BotWebhookConfig[];      /** 可选 Webhook 回调配置列表 */
  readonly feishuOpenIds?: readonly string[];           /** 可选纳管的飞书 OpenID / 群 ChatID 列表 */
  readonly parentBotId?: string;                        /** 可选归属上级机器人 ID（支持最多三层：通道→好友→群） */
  readonly sharedMemberBotIds?: readonly string[];      /** 可选共享该飞书群的其他好友机器人 ID 列表 */
  readonly avatar?: string;                             /** 可选机器人头像 URL 或内置动图路径（如 ./avatars/qbot-commander.gif） */
}

/** 更新单个机器人配置的局部补丁字段。 */
export interface BotConfigPatch {
  readonly name?: string;                               /** 可选新显示名称 */
  readonly model?: string;                              /** 可选新默认模型标识 */
  readonly workspace?: string;                          /** 可选新默认工作区名称 */
  readonly systemPrompt?: string;                       /** 可选新专属系统提示词 */
  readonly relayWorker?: string;                        /** 可选新外置中继工作节点标识（空串清空） */
  readonly webhooks?: readonly BotWebhookConfig[];      /** 可选新 Webhook 配置列表 */
  readonly feishuOpenIds?: readonly string[];           /** 可选新纳管飞书 OpenID / 群 ChatID 列表（空数组清空） */
  readonly parentBotId?: string;                        /** 可选归属上级机器人 ID（空串清空，支持三层层级） */
  readonly sharedMemberBotIds?: readonly string[];      /** 可选共享该群的其他好友机器人 ID 列表（空数组清空） */
  readonly avatar?: string;                             /** 可选机器人头像路径或 URL（空串清空） */
}

/** Resources.updateBotConfig 局部更新机器人配置单对象入参。 */
export interface UpdateBotConfigInput {
  readonly botId: string;            /** 目标机器人配置唯一 ID */
  readonly patch: BotConfigPatch;    /** 待局部更新的配置补丁对象 */
}

/** 本地开发与编辑器跳转配置项。 */
export interface DevConfig {
  readonly editorPath: string;    /** 可选本地编辑器可执行文件路径（空串使用系统 PATH 的 code） */
  readonly sourceDir: string;     /** 可选本地开发源码仓库根目录路径（空串回退未编译 src/） */
}

/** Resources.updateDevConfig 局部更新本地开发配置单对象入参。 */
export interface UpdateDevConfigInput {
  readonly sourceDir?: string;     /** 可选源码仓库根目录路径 */
  readonly editorPath?: string;    /** 可选本地编辑器可执行文件路径 */
}

/** Resources.updateGeneralConfig 局部更新通用配置单对象入参。 */
export interface UpdateGeneralConfigInput {
  readonly defaultModel?: string;                /** 可选全局默认模型标识 */
  readonly feishuEnabled?: boolean;              /** 可选飞书渠道总开关 */
  readonly feishuPingTimeoutSec?: number;        /** 可选飞书心跳超时秒数 */
  readonly voiceDefaultBot?: string;             /** 可选全局语音默认指向机器人 ID（空串跟随置顶首位） */
  readonly dispatcherModel?: string;             /** 可选话题分配默认快模型标识（写入 decision.dispatcher_model） */
  readonly dispatcherThinkingEffort?: string;    /** 可选话题分配思考强度档位（写入 decision.dispatcher_thinking_effort） */
}

/** 积木 AI 无损解析后的 config.yaml 配置快照（保留原始 raw 以防丢字段）。 */
export interface ConfigSnapshot {
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** 上游模型供应商映射表 */
  readonly bots: readonly BotConfig[];                             /** 机器人配置清单 */
  readonly channels?: Readonly<Record<string, unknown>>;           /** 各入站渠道原始配置映射 */
  readonly dev?: DevConfig;                                        /** 可选本地开发与编辑器配置 */
  readonly raw: Readonly<Record<string, unknown>>;                 /** 原始 config.yaml 完整键值（未用字段原样保留） */
}

/** 单个插件的挂载状态记录。 */
export interface PluginStatus {
  readonly name: string;     /** 插件名称 */
  state: 'ok' | 'failed';    /** 挂载状态（ok 成功 / failed 失败） */
  error: string;             /** 挂载失败时的错误摘要 */
}

/** 单条事件监听器登记记录（便于随时追踪“哪个插件用哪个函数响应了某事件”）。 */
export interface EventBinding {
  readonly event: string;      /** 监听的 Cordis 事件名称 */
  readonly module: string;     /** 注册监听的插件名称 */
  readonly handler: string;    /** 响应函数名称 */
}

/** 解析后的目标模型与供应商配对结果。 */
export interface ResolvedModelTarget {
  readonly provider: ProviderConfig;    /** 命中的上游模型供应商配置 */
  readonly modelId: string;             /** 发送给上游接口的纯模型名称 */
  readonly fullModel: string;           /** 原始完整模型标识（provider/model） */
}

/** 统一解析目标机器人与生效模型的单对象入参。 */
export interface ResolveBotAndModelInput {
  readonly botId?: string;               /** 可选显式指定的机器人 ID 或显示名 */
  readonly fallbackBotId?: string;       /** 可选兜底机器人 ID（如工作区 defaultBotId） */
  readonly model?: string;               /** 可选显式覆盖使用的模型标识 */
  readonly strictBot?: boolean;          /** 显式传入 botId 未命中时是否抛 404 错误（默认 false） */
  readonly allowEmptyModel?: boolean;    /** 模型解析为空时是否返回空串而不抛错（默认 false） */
}

/** 统一解析后的机器人身份、工作区、模型与外置工作节点摘要。 */
export interface ResolvedBotAndModel {
  readonly botId: string;          /** 生效机器人唯一 ID（缺省回退 default） */
  readonly botName: string;        /** 生效机器人展示名称（缺省回退 默认助手） */
  readonly workspace: string;      /** 生效默认工作区名称（缺省回退 default） */
  readonly model: string;          /** 生效模型标识（显式 > 机器人 > 全局 default_model > 外置占位） */
  readonly relayWorker: string;    /** 绑定的外置中继工作节点标识（未配置为空串） */
  readonly matched: boolean;       /** 是否在 config.bots 中命中具体机器人配置 */
}

/** 事件投递语义：serial 顺序等待全部监听者，first 首个有效回复即收口，emit 纯广播通知。 */
export type EventDispatchMode = 'serial' | 'first' | 'emit';

/** 插件发出事件的能力声明项。 */
export interface EventEmitSpec {
  readonly event: string;              /** 发出的 Cordis 事件名称 */
  readonly mode: EventDispatchMode;    /** 事件投递语义（serial / first / emit） */
  readonly description: string;        /** 事件触发时机与职责说明 */
}

/** 插件监听事件的能力声明项。 */
export interface EventListenSpec {
  readonly event: string;          /** 监听的 Cordis 事件名称 */
  readonly handler: string;        /** 负责响应该事件的方法或函数名称 */
  readonly description: string;    /** 监听响应逻辑说明 */
}

/** 插件对外暴露服务成员的白名单声明项（未声明一律视为内部私有，禁止外部访问）。 */
export interface ServiceExportSpec {
  readonly name: string;                   /** 允许外部访问的方法名或只读属性名 */
  readonly kind: 'method' | 'readonly';    /** 成员类别（method 可调用方法 / readonly 只读属性） */
  readonly description: string;            /** 成员用途与调用契约说明 */
}

/** 每个 积木 AI 插件必须自声明的能力清单（声明依赖、发出的事件、监听的事件与对外白名单）。 */
export interface ModuleManifest {
  readonly name: string;                             /** 插件唯一名称 */
  readonly serviceKey?: string;                      /** 挂载到 Cordis 上下文的服务键名 */
  readonly summary: string;                          /** 插件一句话核心职责说明 */
  readonly inject: readonly string[];                /** 依赖的前置服务键名列表 */
  readonly emits: readonly EventEmitSpec[];          /** 本插件会发出的事件及投递语义清单 */
  readonly listens: readonly EventListenSpec[];      /** 本插件监听的事件与响应方法清单 */
  readonly exports: readonly ServiceExportSpec[];    /** 允许外部插件调用的服务成员白名单 */
}

/** 单段注入系统提示词清单项。 */
export interface PromptSegmentRecord {
  readonly order: number;    /** 提示词段顺序编号（1 起） */
  readonly name: string;     /** 提示词段逻辑标识名称 */
  readonly path: string;     /** 提示词相对文件路径或来源标识 */
  readonly chars: number;    /** 该段提示词文本字符数 */
}

/** 单步模型调用时系统提示词注入结构化轨迹记录。 */
export interface PromptInjectTrace {
  readonly promptDir: string;                           /** 提示词存储相对根目录（prompts/） */
  readonly segments: readonly PromptSegmentRecord[];    /** 本轮按序注入的各段提示词明细 */
}

/** 模型调用三段式（before-model / call-model / after-model）流转的对话请求载荷。 */
export interface ChatRequest {
  readonly reviewFeedback?: string;            /** 上一步被驳回时的临时意见，供 CLI 和 ACP 续聊使用 */
  readonly session: SessionInstance;           /** 当前关联的会话实例 */
  readonly model: string;                      /** 目标模型标识（如 provider/model） */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选模型思考强度档位 */
  readonly system: string[];                   /** 注入的系统提示词列表 */
  readonly tools: ToolSummary[];               /** 本轮可用的工具 Schema 清单 */
  readonly messages: SessionMessage[];         /** 本轮发送给模型的消息历史 */
  readonly signal: AbortSignal;                /** 本轮运行的中止控制信号 */
  stop?: string;                               /** 非空时由关口拦停整轮会话的原因 */
  answer?: ModelAnswer;                        /** 模型 Service 在 session/call-model 阶段回写的结构化回复 */
  promptTrace?: PromptInjectTrace;             /** 本轮提示词分段注入结构化清单（供轨迹模板输出） */
}

/** 关口二（session/after-model）审查阶段的对话请求载荷（已保证填充 answer）。 */
export interface AnsweredRequest extends ChatRequest {
  retry?: string;         /** 驳回本次候选，反馈仅供下一步模型使用，受最大步数限制 */
  answer: ModelAnswer;    /** 执行阶段（session/call-model）已回写确认的模型回复结果 */
}

/** 工具执行回调单对象入参。 */
export interface ToolRunInput {
  readonly callId: string;                   /** 本次工具请求编号，用于关联外部操作结果 */
  readonly args: Record<string, unknown>;    /** 结构化工具入参对象 */
  readonly session: SessionInstance;         /** 当前所属会话实例 */
  readonly signal: AbortSignal;              /** 本轮运行中止控制信号 */
}

/** 单个已注册工具的元数据、入参 Schema 与执行回调契约。 */
export interface ToolSpec {
  readonly name: string;                                  /** 工具唯一名称 */
  readonly description: string;                           /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;          /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];            /** 必填参数名称列表 */
  readonly sessionKinds: readonly string[];               /** 允许调用该工具的会话类型列表 */
  readonly owner?: string;                                /** 工具归属注册插件名称（默认 unknown） */

  /** 字符串是普通结果。需要中止当前批次或标记失败时返回结构化结果。 */
  run(input: ToolRunInput): Promise<string | ToolOutcome> | string | ToolOutcome;    /** 返回工具结果和控制反馈 */
}

/** 关口三（session/before-tool）传递给插件的拦截审查载荷。 */
export interface ToolGate {
  readonly session: SessionInstance;    /** 发起工具调用的会话实例 */
  readonly call: ToolCall;              /** 待审查的工具调用载荷 */
  stop?: string;                        /** 写入非空原因以喊停整轮会话 */
  deny?: string;                        /** 写入非空原因以仅拦截本次工具调用 */
}

/** 关口四（session/after-tool）传递给插件的工具执行结果审查载荷。 */
export interface ToolDone {
  readonly session: SessionInstance;    /** 发起工具调用的会话实例 */
  readonly call: ToolCall;              /** 已执行的工具调用载荷 */
  stop?: string;                        /** 写入非空原因以喊停整轮会话 */
  outcome: ToolOutcome;                 /** 工具执行产出结果（允许关口四改写） */
}

/** 扩展在显式装配时可接收当前宿主的总线。 */
type Extension = ExtraPluginSpec | ((bus: import('../Bus.ts').Bus) => ExtraPluginSpec);


/** 可选扩展插件挂载描述项。 */
export interface ExtraPluginSpec {
  readonly plugin: cordis.Plugin<unknown>;    /** Cordis 插件构造函数或应用函数 */
  readonly config?: unknown;                  /** 传递给插件的可选初始化配置 */
  readonly manifest: ModuleManifest;          /** 插件自声明能力清单 */
  readonly reason: string;                    /** 挂载该扩展插件的业务理由 */
}

/** 应用装配可选参数。 */
export interface CreateAppOptions {
  readonly dataDir?: string;                             /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;                          /** 显式指定 config.yaml 路径（可选） */
  readonly configYaml?: string;                          /** 内联 YAML 文本（测试用，优先于磁盘） */
  readonly dbPath?: string;                              /** 可选数据库文件覆盖（支持 :memory:） */
  readonly recoverStaleRunningOnBoot?: boolean;          /** 主服务启动时收敛遗留运行状态 */
  readonly enableStore?: boolean;                        /** 是否默认挂载 Store 与 SessionStore */
  readonly scheduler?: SchedulerMountConfig;             /** 可选后台定时扫描插件挂载配置 */
  readonly webApi?: WebApiMountConfig;                   /** 可选 HTTP 渠道挂载配置 */
  readonly feishu?: FeishuMountConfig;                   /** 可选飞书渠道挂载配置 */
  readonly argv?: readonly string[];                     /** 透传给 app/ready 事件的命令行参数切片 */
  readonly logDir?: string;                              /** 日志目录路径（传空串禁用写盘） */
  readonly consoleLog?: boolean;                         /** 是否在控制台输出总线竖线日志 */
  readonly enableLog?: boolean;                          /** 是否启用总线日志总开关 */
  readonly onLog?: (line: string) => void;               /** 可选总线日志行观察回调（测试用） */
  readonly extraPlugins?: readonly Extension[];          /** 额外挂载的事件插件列表（可选） */
}

/** 解析后的 CLI 启动参数。 */
export interface CliOptions {
  readonly dataDir: string;        /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;    /** 可选显式 config.yaml 路径 */
  readonly botId?: string;         /** 指定使用的机器人 ID 或名称 */
  readonly model?: string;         /** 可选覆盖使用的模型标识（provider/model） */
  readonly message: string;        /** 待发送的对话文本 */
}

/** Store 注册业务数据表入参。 */
export interface StoreRegisterTableInput {
  readonly plugin: string;                 /** 所属业务插件名称 */
  readonly name: string;                   /** 物理数据表名称 */
  readonly createSql: string;              /** 幂等建表 DDL（CREATE TABLE IF NOT EXISTS ...） */
  readonly indexes?: readonly string[];    /** 可选索引 DDL 语句列表 */
}

/** Store 原生参数化 SQL 执行入参。 */
export interface StoreSqlInput {
  readonly sql: string;                    /** 参数化 SQL 语句 */
  readonly params?: readonly unknown[];    /** 绑定标量参数数组 */
}

/** Store 写语句执行结果摘要。 */
export interface StoreSqlRunResult {
  readonly changes: number;             /** 受影响行数 */
  readonly lastInsertRowid: number;     /** 最近插入行主键值 */
}

/** Store 登记业务数据表返回结果。 */
export interface StoreRegisterTableResult {
  readonly plugin: string;         /** 登记归属插件名 */
  readonly name: string;           /** 登记数据表名 */
  readonly registered: boolean;    /** 建表与登记是否成功 */
}

/** Store 按 Drizzle 表结构单源注册数据表入参。 */
export interface StoreRegisterDrizzleTableInput {
  readonly plugin: string;                      /** 所属业务插件名称 */
  readonly table: sqliteCore.AnySQLiteTable;    /** Drizzle SQLite 表结构定义 */
  readonly indexes?: readonly string[];         /** 可选索引 DDL 语句列表 */
}

/** Store 对外暴露的 Drizzle + bun:sqlite 底座服务接口。 */
export interface StoreApi {
  readonly dbPath: string;                                                                  /** 当前 SQLite 文件路径 */
  readonly db: bunDrizzle.BunSQLiteDatabase;                                                /** 共享 Drizzle ORM 实例 */
  registerTable(input: StoreRegisterTableInput): StoreRegisterTableResult;                  /** 注册数据表：登记并幂等建表 */
  registerDrizzleTable(input: StoreRegisterDrizzleTableInput): StoreRegisterTableResult;    /** Drizzle 单源建表登记 */
  transaction<T>(fn: () => T): T;                                                           /** 原子事务执行回调 */
  runSql(input: StoreSqlInput): StoreSqlRunResult;                                          /** 执行语句：执行参数化 SQL 写语句 */
  queryAll(input: StoreSqlInput): Record<string, unknown>[];                                /** 查询多行：执行参数化 SQL 查询多行 */
  queryOne(input: StoreSqlInput): Record<string, unknown> | undefined;                      /** 查询单行：执行参数化 SQL 查询单行 */
}

/** SessionStore 会话持久化插件对外接口（独占 sessions / messages / bot_messages 三表读写）。 */
export interface SessionStoreApi {
  listRecentSessions(query?: SessionListQuery): Promise<StoredSessionSummary[]>;                          /** 查询最近会话 */
  archiveOlderJobSessions(jobId: string, keep: number): void;                                             /** 归档旧任务会话 */
  listGroupMessages(id: string): { role: string; sender: string; text: string }[];                        /** 读取最近发言 */
  getSessionDetail(query: SessionDetailQuery): Promise<StoredSessionDetail | undefined>;                  /** 读取会话详情 */
  getSessionMessages(query: SessionMessagesQuery): Promise<SessionMessage[]>;                             /** 读取会话消息 */
  listBotMessages(query: BotMessagesQuery): Promise<BotChatMessage[]>;                                    /** 查询聊天流 */
  flushSnapshot(sessionId?: string): Promise<void>;                                                       /** 等待批次落盘 */
  recordExternalMessage(input: RecordExternalMessageInput): Promise<RecordExternalMessageResult>;         /** 写入外置消息 */
  buildSessionMap(query?: BuildSessionMapQuery): Promise<BuiltSessionMapResult>;                          /** 组装会话地图 */
  queryWorkspaceStats(): Promise<Record<string, WorkspaceSessionStat>>;                                   /** 统计工作区 */
  getSessionWorkspaceInfo(sessionId: string): Promise<SessionWorkspaceInfo | undefined>;                  /** 查询归属状态 */
  updateSessionArchiveState(input: UpdateSessionArchiveStateInput): Promise<SetSessionArchivedResult>;    /** 更新归档 */
  updateSessionTitle(input: UpdateSessionTitleInput): Promise<SetSessionTitleResult>;                     /** 更新标题 */
  updateSessionMapMeta(input: UpdateSessionMapMetaInput): Promise<UpdateSessionMapMetaResult>;            /** 地图元信息 */
  findActiveCustomerSession(query: FindCustomerSessionQuery): Promise<string | undefined>;                /** 查找客户会话 */
  deleteSession(input: DeleteSessionInput): Promise<DeleteSessionResult>;                                 /** 物理删除会话 */
  deleteBotMessage(input: DeleteBotMessageInput): Promise<DeleteBotMessageResult>;                        /** 删除单条聊天 */
}

/** Resources 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ResourcesApi {
  readonly root: string;                                                       /** 数据根目录绝对路径 */
  readonly configPath: string;                                                 /** config.yaml 完整磁盘路径 */
  readonly config: ConfigSnapshot;                                             /** 当前只读加载的配置快照 */
  readonly configRevision: number;                                             /** 单调递增配置同步版本号 */
  reloadConfig(): ConfigSnapshot;                                              /** 重载磁盘 config.yaml 并广播通知 */
  resolveModel(fullModel: string): ResolvedModelTarget | undefined;            /** 解析供应商与纯模型名 */
  pickBot(botId?: string): BotConfig | undefined;                              /** 按 ID 或名称定位机器人 */
  resolveBotAndModel(input?: ResolveBotAndModelInput): ResolvedBotAndModel;    /** 统一解析目标机器人、模型与外置节点 */
  updateBotConfig(input: UpdateBotConfigInput): BotConfig;                     /** 局部更新机器人配置并写回重载 */
  updateDevConfig(input: UpdateDevConfigInput): DevConfig;                     /** 局部更新开发源码目录与编辑器路径 */
  updateGeneralConfig(input: UpdateGeneralConfigInput): ConfigSnapshot;        /** 局部更新通用设置并无损写回 config.yaml */
  recordPluginStatus(status: PluginStatus): void;                              /** 登记插件在线或失败状态 */
  recordModuleManifest(manifest: ModuleManifest): boolean;                     /** 登记插件自声明清单 */
  listModuleManifests(): readonly ModuleManifest[];                            /** 查询全部插件自声明清单 */
  recordEventBinding(binding: EventBinding): void;                             /** 登记事件响应绑定记录 */
  listEventBindings(eventName?: string): readonly EventBinding[];              /** 查询事件响应绑定清单 */
  listOnlinePlugins(): readonly PluginStatus[];                                /** 查询在线插件状态列表 */
  isPluginOnline(pluginName: string): boolean;                                 /** 判断指定插件当前是否在线 */
  getRuntimeDir(subDir: string): string;                                       /** 校验并创建运行时子目录 */
}

/** Tools.execute 安全执行工具单对象入参。 */
export interface ToolExecuteInput {
  readonly independent?: boolean;       /** 主人独立调用，使用请求信号控制生命周期 */
  readonly call: ToolCall;              /** 待执行的工具调用载荷 */
  readonly session: SessionInstance;    /** 发起工具调用的会话实例 */
  readonly signal: AbortSignal;         /** 本轮运行的中止控制信号 */
}

/** Tools 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ToolsApi {
  register(toolSpec: ToolSpec): void;                        /** 登记工具定义 */
  listForKind(sessionKind: string): ToolSummary[];           /** 按会话类型列出工具摘要 */
  listAll(): ToolCatalogItem[];                              /** 列出全部已注册工具目录元数据 */
  execute(input: ToolExecuteInput): Promise<ToolOutcome>;    /** 经关口三审查后安全执行工具调用 */
}

/** Sessions 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface SessionsApi {
  create(options?: CreateSessionOptions): SessionInstance;                           /** 创建或复用内存会话实例 */
  get(sessionId: string): SessionInstance | undefined;                               /** 按会话 ID 获取会话实例 */
  peek(sessionId: string): SessionInstance | undefined;                              /** 只读查看会话实例（不刷新 LRU 缓存顺序） */
  list(): SessionRow[];                                                              /** 列出全部会话状态行快照 */
  listInstances(filter?: SessionInstanceFilter): SessionInstance[];                  /** 按条件只读筛选内存会话实例列表 */
  listRunning(query: RunningSessionQuery): SessionInstance[];                        /** 列出同机器人运行中会话 */
  stopAllAndDrain(reason?: string, timeoutMs?: number): Promise<void>;               /** 停止并等待运行中会话收尾 */
  stopAllRunning(reason?: string): number;                                           /** 批量停止当前全部运行中内存会话 */
  getLogPath(sessionId: string): string;                                             /** 查询指定会话的切片日志绝对路径 */
  setArchived(input: SetSessionArchivedInput): Promise<SetSessionArchivedResult>;    /** 设置会话归档隐藏或恢复状态 */
  setTitle(input: SetSessionTitleInput): Promise<SetSessionTitleResult>;             /** 设置会话简短标题并校验优先级 */
  evict(sessionId: string): Promise<boolean>;                                        /** 停止并从内存缓存与追踪器驱逐会话 */
}

/** BuiltinTools 内建工具插件对外暴露的服务接口。 */
export interface BuiltinToolsApi {
  revokeSessionAutoApproval(sessionId: string): void;                             /** 撤销会话命令自动放行 */
  listRegisteredToolNames(): readonly string[];                                   /** 列出已注册工具名 */
  listPendingApprovals(query?: ListPendingApprovalsInput): ToolApprovalItem[];    /** 查询待审批卡片 */
  decideApproval(input: DecideApprovalInput): DecideApprovalResponse;             /** 提交审批裁决 */
}

/** Bots 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface BotsApi {
  receiveMessage(input: ReceiveMessageInput): Promise<MergeOutcome>;    /** 统一渠道收件入口 */
  getPromptFiles(botId: string): string[];                              /** 查询机器人提示词清单 */
  /** 读取或动态渲染单场会话人类可读审计文档 */
  getReadableSessionDoc(input: GetReadableSessionDocInput): Promise<SessionReadableDocResult | undefined>;
}

/** ModelRunner 轻量单轮文本补全单对象入参。 */
export interface CompleteSimpleInput {
  readonly temperature?: number;               /** 可选采样温度，话题分类固定为零 */
  readonly model: string;                      /** 模型标识（provider/model） */
  readonly systemPrompt: string;               /** 系统提示词正文 */
  readonly userPrompt: string;                 /** 用户提问正文 */
  readonly maxTokens?: number;                 /** 可选最大输出 Token 上限 */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选思考强度档位 */
  readonly signal?: AbortSignal;               /** 可选外部中止信号 */
}

/** ModelRunner 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ModelRunnerApi {
  completeSimple(input: CompleteSimpleInput): Promise<string>;    /** 轻量单轮文本补全（15 秒超时、不重试） */
}

/** ScreenGuide 纯内部桌面屏幕导读插件对外暴露的服务接口。 */
export interface ScreenGuideApi {
  getStatus(): Promise<Record<string, unknown>>;                                     /** 查询引擎就绪状态 */
  executeAction(args: Record<string, unknown>): Promise<Record<string, unknown>>;    /** 执行屏幕导读动作 */
}

/** 模型树因果节点角色枚举（果/目标、促进因、阻碍因、起点公理、拼图缺口）。 */
export type ModelTreeCausalRole = 'root' | 'cause_pos' | 'cause_neg' | 'axiom' | 'gap';

/** 模型树节点证真状态枚举（假设、实测证真、不变公理、已证伪）。 */
export type ModelTreeTruthState = 'hypothesis' | 'verified' | 'axiom' | 'refuted';

/** 模型树节点层级类别（顶层树目录或树内模型果子节点）。 */
export type ModelTreeNodeKind = 'tree' | 'model';

/** 单个模型树节点持久化记录结构。 */
export interface ModelTreeNodeRecord {
  readonly id: string;                         /** 节点唯一编号 */
  readonly treeId: string;                     /** 所属顶层树 ID（顶层树自身为空串） */
  readonly parentId: string;                   /** 直接父节点 ID（顶层树自身为空串） */
  readonly nodeKind: ModelTreeNodeKind;        /** 节点类别（tree / model） */
  readonly title: string;                      /** 节点标题 */
  readonly causalRole: ModelTreeCausalRole;    /** 因果语义角色 */
  readonly truthState: ModelTreeTruthState;    /** 证真/掌握状态 */
  readonly content: string;                    /** Markdown 因果推导与存量案例正文 */
  readonly collapsed: boolean;                 /** 画布子树是否折叠 */
  readonly sortOrder: number;                  /** 同级排序权重 */
  readonly createdAt: number;                  /** 创建毫秒时间戳 */
  readonly updatedAt: number;                  /** 更新毫秒时间戳 */
}

/** 模型树中转台碎片/经典句子记录结构。 */
export interface ModelTreeTransferClip {
  readonly id: string;                             /** 碎片唯一编号 */
  readonly treeId: string;                         /** 所属顶层树 ID */
  readonly text: string;                           /** 原文金句或碎片内容 */
  readonly concept: string;                        /** 概念标记短词 */
  readonly source?: string;                        /** 可选来源标注 */
  readonly suggestedRole?: ModelTreeCausalRole;    /** 可选建议因果角色 */
  readonly status?: 'pending' | 'excluded';        /** 可选拼图状态（待处理/已排除伪因） */
  readonly dedupeKey?: string;                     /** 可选幂等去重键 */
  readonly createdAt: number;                      /** 创建毫秒时间戳 */
}

/** 查询模型树快照可选过滤入参。 */
export interface ModelTreeSnapshotQuery {
  readonly treeId?: string;    /** 可选按指定顶层树 ID 过滤节点与碎片 */
}

/** 模型树全量或单树快照返回载荷。 */
export interface ModelTreeSnapshotResult {
  readonly trees: readonly ModelTreeNodeRecord[];      /** 全部顶层树列表 */
  readonly nodes: readonly ModelTreeNodeRecord[];      /** 模型节点列表 */
  readonly clips: readonly ModelTreeTransferClip[];    /** 中转台碎片列表 */
  readonly stats: {
    readonly treeCount: number;                       /** 顶层树总数 */
    readonly modelCount: number;                      /** 模型节点总数 */
    readonly verifiedCount: number;                   /** 已证真/公理节点数 */
    readonly gapCount: number;                        /** 问号拼图缺口数 */
    readonly clipCount: number;                       /** 中转台碎片总数 */
  };                                                  /** 认知积累统计摘要 */
}

/** 新建或局部更新模型树节点单对象入参。 */
export interface ModelTreeUpsertInput {
  readonly id?: string;                         /** 传入则更新已有节点，省略则新建 */
  readonly treeId?: string;                     /** 新建模型节点时所属顶层树 ID */
  readonly parentId?: string;                   /** 可选父节点 ID */
  readonly nodeKind?: ModelTreeNodeKind;        /** 可选节点类别（tree / model） */
  readonly title?: string;                      /** 可选标题 */
  readonly causalRole?: ModelTreeCausalRole;    /** 可选因果角色 */
  readonly truthState?: ModelTreeTruthState;    /** 可选证真状态 */
  readonly content?: string;                    /** 可选正文 */
  readonly collapsed?: boolean;                 /** 可选折叠状态 */
  readonly sortOrder?: number;                  /** 可选同级排序号 */
}

/** 删除模型树节点结果。 */
export interface ModelTreeDeleteResult {
  readonly deletedIds: readonly string[];    /** 级联删除的节点 ID 列表 */
  readonly deletedCount: number;             /** 删除节点总数 */
}

/** 新增中转台碎片入参。 */
export interface ModelTreeAddClipInput {
  readonly treeId: string;                         /** 所属顶层树 ID */
  readonly text: string;                           /** 经典句子或碎片正文 */
  readonly concept?: string;                       /** 可选概念标记 */
  readonly source?: string;                        /** 可选来源标注 */
  readonly suggestedRole?: ModelTreeCausalRole;    /** 可选建议因果角色 */
  readonly status?: 'pending' | 'excluded';        /** 可选拼图状态 */
  readonly dedupeKey?: string;                     /** 可选幂等去重键 */
}

/** 局部修订模型树中转台碎片入参。 */
export interface ModelTreePatchClipInput {
  readonly id: string;                             /** 目标碎片 ID */
  readonly concept?: string;                       /** 可选更新概念短词 */
  readonly text?: string;                          /** 可选更新正文 */
  readonly source?: string;                        /** 可选更新来源标注 */
  readonly suggestedRole?: ModelTreeCausalRole;    /** 可选更新建议因果角色 */
  readonly status?: 'pending' | 'excluded';        /** 可选更新拼图状态 */
}

/** 将中转台碎片提炼升格为模型节点入参。 */
export interface ModelTreePromoteClipInput {
  readonly clipId: string;                      /** 中转台碎片 ID */
  readonly parentId: string;                    /** 挂载的目标父节点 ID */
  readonly title?: string;                      /** 可选提炼后的节点短标题 */
  readonly causalRole?: ModelTreeCausalRole;    /** 可选因果角色（默认 cause_pos） */
}

/** 从现有知识库只读导入生成一棵模型树入参。 */
export interface ModelTreeImportKbInput {
  readonly parentKbId?: string;    /** 可选指定知识库根节点 ID（省略导入顶层概览） */
  readonly treeTitle?: string;     /** 可选新模型树名称 */
  readonly maxNodes?: number;      /** 可选最大导入节点上限（默认 40） */
}

/** 移动模型树子树入参（支持防环校验、同级重排与跨树迁移）。 */
export interface ModelTreeMoveSubtreeInput {
  readonly nodeId: string;            /** 待移动的模型节点 ID */
  readonly targetParentId: string;    /** 目标父节点或顶层树 ID */
  readonly targetIndex?: number;      /** 可选同级插入位置（0 起，省略追加末尾） */
}

/** 移动模型树子树结果。 */
export interface ModelTreeMoveSubtreeResult {
  readonly ok: true;                     /** 移动是否成功 */
  readonly node: ModelTreeNodeRecord;    /** 移动后的根节点最新记录 */
  readonly movedCount: number;           /** 本次移动涉及的节点总数（含自身与全部子孙） */
}

/** 深拷贝粘贴模型树子树时的序列化子树载荷结构。 */
export interface ModelTreeSubtreePayload {
  readonly title: string;                        /** 节点标题 */
  readonly causalRole?: ModelTreeCausalRole;     /** 可选因果角色 */
  readonly truthState?: ModelTreeTruthState;     /** 可选证真状态 */
  readonly content?: string;                     /** 可选正文 */
  readonly collapsed?: boolean;                  /** 可选折叠状态 */
  readonly children?: readonly unknown[];        /** 可选下级子节点列表 */
}

/** 粘贴模型树子树入参（支持 copy 原子深拷贝与 cut 剪切移动）。 */
export interface ModelTreePasteSubtreeInput {
  readonly targetParentId: string;               /** 目标父节点或顶层树 ID */
  readonly mode: 'copy' | 'cut';                 /** 粘贴模式：copy 深拷贝 / cut 剪切移动 */
  readonly sourceNodeId?: string;                /** 可选源节点 ID（copy 从库快照或 cut 移动目标） */
  readonly targetIndex?: number;                 /** 可选目标同级插入位置（0 起，省略追加末尾） */
  readonly subtree?: ModelTreeSubtreePayload;    /** 可选序列化子树载荷（copy 时可替代 sourceNodeId） */
}

/** 粘贴模型树子树结果。 */
export interface ModelTreePasteSubtreeResult {
  readonly node: ModelTreeNodeRecord;    /** 粘贴或移动后的根节点记录 */
  readonly pastedCount: number;          /** 本次写入或移动的节点总数 */
}

/** 模型树独立插件对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ModelTreeApi {
  getSnapshot(query?: ModelTreeSnapshotQuery): ModelTreeSnapshotResult;                 /** 获取模型树目录、节点、中转碎片与统计 */
  upsertNode(input: ModelTreeUpsertInput): ModelTreeNodeRecord;                         /** 新建或更新树/模型节点 */
  deleteNode(input: { readonly id: string }): ModelTreeDeleteResult;                    /** 级联删除节点或整棵树 */
  moveSubtree(input: ModelTreeMoveSubtreeInput): ModelTreeMoveSubtreeResult;            /** 防环移动子树（支持同级重排与跨树迁移） */
  pasteSubtree(input: ModelTreePasteSubtreeInput): ModelTreePasteSubtreeResult;         /** 原子深拷贝或剪切粘贴子树 */
  addClip(input: ModelTreeAddClipInput): ModelTreeTransferClip;                         /** 写入中转台经典句子/概念碎片 */
  patchClip(input: ModelTreePatchClipInput): ModelTreeTransferClip;                     /** 修订中转台碎片或标记排除 */
  deleteClip(input: { readonly id: string }): { readonly deleted: boolean };            /** 删除中转台碎片 */
  promoteClipToNode(input: ModelTreePromoteClipInput): ModelTreeNodeRecord;             /** 将中转碎片一键提炼为模型子因 */
  importFromKnowledgeBase(input?: ModelTreeImportKbInput): {
    readonly tree: ModelTreeNodeRecord;    /** 导入生成的模型树 */
    readonly importedCount: number;        /** 导入条数 */
  };                                                                                    /** 只读从现有知识库复制导入模型树 */
}

/** 总线强类型服务键名到服务接口的映射表。 */
export interface BusServiceMap {
  readonly resources: ResourcesApi;                      /** 资源骨架服务 */
  readonly tools: ToolsApi;                              /** 工具骨架服务 */
  readonly sessions: SessionsApi;                        /** 会话骨架服务 */
  readonly builtinTools: BuiltinToolsApi;                /** 内建文件与工作子会话工具插件服务 */
  readonly store: StoreApi;                              /** Drizzle + bun:sqlite 存储底座服务 */
  readonly sessionStore: SessionStoreApi;                /** 会话消息自动落盘服务 */
  readonly model: ModelRunnerApi;                        /** 模型运行服务 */
  readonly bots: BotsApi;                                /** 机器人提示词与连发合并服务 */
  readonly decision: DecisionApi;                        /** 实时语音与地图神经生长决策服务 */
  readonly voiceAsr: VoiceAsrApi;                        /** 本机离线与本地服务语音识别插件 */
  readonly workspaces: WorkspacesApi;                    /** 多工作区登记、文件清单与树形会话服务 */
  readonly checklist: ChecklistApi;                      /** 极简工作清单任务与记录块持久化服务 */
  readonly scheduler: SchedulerApi;                      /** 极简后台定时扫描与自动任务触发服务 */
  readonly modelTree: ModelTreeApi;                      /** 独立可插拔模型树因果认知工作台服务 */
  readonly screenGuide: ScreenGuideApi;                  /** 纯内部桌面透明标注与代码领读服务 */
  readonly webApi: Omit<WebApiApi, 'startListening'>;    /** HTTP 渠道与前端托管服务 */
  readonly feishu: Omit<FeishuApi, 'startAll'>;          /** 飞书多应用长连接渠道服务 */
}

/** 总线强类型服务键名联合类型。 */
export type ServiceKey = keyof BusServiceMap;

/** app/ready 事件载荷。 */
export interface AppReadyPayload {
  readonly argv: readonly string[];    /** 透传的命令行参数切片 */
}

/** 只在主流程退出时发布的运行快照，不持有可变会话或工具参数。 */
export interface RunReport {
  readonly runId: string;                   /** 单次运行编号 */
  readonly sessionId: string;               /** 原会话编号 */
  readonly state: SessionState;             /** 退出时的状态 */
  readonly elapsedMs: number;               /** 本次运行耗时，毫秒 */
  readonly steps: number;                   /** 本次模型循环次数 */
  readonly result: string;                  /** 终态回复或停止原因，交给审计器脱敏 */
  readonly decisions: readonly string[];    /** 按执行顺序记录分支与工具结果 */
}


/** session/new-message 事件载荷。 */
export interface SessionNewMessagePayload {
  readonly session: SessionInstance;    /** 所属会话实例 */
  readonly message: SessionMessage;     /** 新增的结构化消息 */
}

/** session/change 事件载荷。 */
export interface SessionChangePayload {
  readonly session: SessionInstance;      /** 所属会话实例 */
  readonly prevState: SessionState;       /** 迁移前的会话状态 */
}

/** relay/inbox-created 事件载荷（外置中继新收件入库后唤醒长轮询）。 */
export interface RelayInboxCreatedPayload {
  readonly workerId: string;     /** 目标外置工作节点标识 */
  readonly botId: string;        /** 关联机器人编号 */
  readonly sessionId: string;    /** 关联 20 位会话编号 */
}

/** 单条事件契约定义辅助类型。 */
export type BusEventDef<M extends EventDispatchMode, P, R> = {
  readonly mode: M;       /** 事件投递语义 */
  readonly payload: P;    /** 事件载荷类型 */
  readonly result: R;     /** 监听函数返回值类型 */
};

/** 总线强类型事件契约表（锁死事件名、投递语义、载荷类型与返回值类型）。 */
export interface BusEventMap {
  'app/ready': BusEventDef<'emit', AppReadyPayload, void>;                                               /** 开工通知 */
  'resources/config-reloaded': BusEventDef<'emit', ConfigSnapshot, void>;                                /** 配置重载 */
  'session/before-model': BusEventDef<'serial', ChatRequest, string | void | Promise<string | void>>;    /** 关口一 */
  'session/run-finished': BusEventDef<'emit', RunReport, void>;                                          /** 单次运行战报 */
  'session/request-ready': BusEventDef<'emit', Readonly<ChatRequest>, void>;                             /** 最终请求快照 */
  'session/call-model': BusEventDef<'first', ChatRequest, boolean | void | Promise<boolean | void>>;     /** 模型调用 */
  'session/after-model': BusEventDef<'serial', AnsweredRequest, void | Promise<void>>;                   /** 关口二 */
  'session/before-tool': BusEventDef<'serial', ToolGate, void | Promise<void>>;                          /** 关口三 */
  'session/after-tool': BusEventDef<'serial', ToolDone, void | Promise<void>>;                           /** 关口四 */
  'session/new-message': BusEventDef<'emit', SessionNewMessagePayload, string | void>;                   /** 新增消息 */
  'session/change': BusEventDef<'emit', SessionChangePayload, string | void>;                            /** 状态迁移 */
  'relay/inbox-created': BusEventDef<'emit', RelayInboxCreatedPayload, void>;                            /** 外置中继新收件 */
}

/** 总线强类型事件名称联合类型。 */
export type BusEventName = keyof BusEventMap;

/** 从指定服务接口提取所有可调用方法键名（排除只读属性）。 */
export type ServiceFnKey<P extends ServiceKey> = {
  [K in keyof BusServiceMap[P]]: BusServiceMap[P][K] extends (...args: never[]) => unknown ? K : never;
}[keyof BusServiceMap[P]] & string;

/** 从指定服务接口提取所有只读属性键名（排除可调用方法）。 */
export type ServiceValKey<P extends ServiceKey> = {
  [K in keyof BusServiceMap[P]]: BusServiceMap[P][K] extends (...args: never[]) => unknown ? never : K;
}[keyof BusServiceMap[P]] & string;

/** 提取指定服务方法的真实函数签名。 */
export type ServiceMethod<P extends ServiceKey, K extends ServiceFnKey<P>> =
  BusServiceMap[P][K] extends (...args: infer A) => infer R ? (...args: A) => R : never;

/** 按事件投递语义筛选对应的强类型事件名称联合类型。 */
export type EventNamesByMode<M extends EventDispatchMode> = {
  [E in BusEventName]: BusEventMap[E]['mode'] extends M ? E : never;
}[BusEventName];

declare module 'cordis' {
  interface Context {
    resources: ResourcesApi;          /** 资源骨架服务实例 */
    tools: ToolsApi;                  /** 工具骨架服务实例 */
    sessions: SessionsApi;            /** 会话骨架服务实例 */
    builtinTools: BuiltinToolsApi;    /** 内建工具插件服务实例 */
    store: StoreApi;                  /** 存储底座服务实例 */
    sessionStore: SessionStoreApi;    /** 会话持久化服务实例 */
    model: ModelRunnerApi;            /** 模型运行服务实例 */
    bots: BotsApi;                    /** 机器人服务实例 */
    decision: DecisionApi;            /** 智能决策服务实例 */
    voiceAsr: VoiceAsrApi;            /** 本地语音识别服务实例 */
    workspaces: WorkspacesApi;        /** 多工作区服务实例 */
    checklist: ChecklistApi;          /** 工作清单服务实例 */
    scheduler: SchedulerApi;          /** 后台定时扫描服务实例 */
    webApi: WebApiApi;                /** HTTP 渠道服务实例 */
    feishu: FeishuApi;                /** 飞书渠道服务实例 */
  }
  interface Events {
    'app/ready'(payload: AppReadyPayload): void;                                              /** 开工通知 */
    'resources/config-reloaded'(payload: ConfigSnapshot): void;                               /** 配置重载通知 */
    'session/before-model'(payload: ChatRequest): void | Promise<void>;                       /** 关口一 */
    'session/run-finished'(payload: RunReport): void;                                         /** 单次运行战报 */
    'session/request-ready'(payload: Readonly<ChatRequest>): void;                            /** 审计最终请求 */
    'session/call-model'(payload: ChatRequest): boolean | void | Promise<boolean | void>;     /** 模型执行 */
    'session/after-model'(payload: AnsweredRequest): void | Promise<void>;                    /** 关口二 */
    'session/before-tool'(payload: ToolGate): void | Promise<void>;                           /** 关口三 */
    'session/after-tool'(payload: ToolDone): void | Promise<void>;                            /** 关口四 */
    'session/new-message'(payload: SessionNewMessagePayload): void;                           /** 新增消息通知 */
    'session/change'(payload: SessionChangePayload): void;                                    /** 状态变更通知 */
    'relay/inbox-created'(payload: RelayInboxCreatedPayload): void;                           /** 外置中继新收件唤醒 */
  }
}

/** 单条挂起等待用户拍板的 CLI/Bash 命令审核卡片快照。 */
export interface ToolApprovalItem {
  readonly id: string;            /** 20 位审核卡片唯一 ID */
  readonly sessionId: string;     /** 发起调用的 20 位会话编号 */
  readonly botId: string;         /** 所属机器人 ID */
  readonly toolName: string;      /** 工具名称（如 run_command） */
  readonly command: string;       /** 待执行的完整 CLI/Bash 命令正文 */
  readonly cwd: string;           /** 相对工作区的执行子目录 */
  readonly reason: string;        /** AI 填写的执行理由说明 */
  readonly status: 'pending';     /** 当前挂起状态 */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
}

/** 查询待审核命令卡片列表的可选过滤入参。 */
export interface ListPendingApprovalsInput {
  readonly botId?: string;        /** 可选按机器人 ID 过滤 */
  readonly sessionId?: string;    /** 可选按 20 位会话编号过滤 */
}

/** 用户对 CLI 命令审核卡片的裁决枚举。 */
export type ToolApprovalDecision = 'approve' | 'approve_all' | 'deny';

/** 提交审核卡片裁决单对象入参。 */
export interface DecideApprovalInput {
  readonly id: string;                        /** 目标审核卡片 ID */
  readonly decision: ToolApprovalDecision;    /** 裁决动作（允许 / 本会话自动放行 / 拒绝） */
  readonly note?: string;                     /** 可选附加备注 */
}

/** 审核状态机唤醒 Promise 后的内部裁决结果。 */
export interface ToolApprovalDecisionResult {
  readonly approved: boolean;                 /** 是否放行执行 */
  readonly decision: ToolApprovalDecision;    /** 最终裁决枚举 */
  readonly note: string;                      /** 备注或拒绝原因 */
}

/** HTTP 提交审核裁决的返回快照。 */
export interface DecideApprovalResponse {
  readonly ok: boolean;                       /** 处理是否成功 */
  readonly found: boolean;                    /** 是否找到对应挂起卡片 */
  readonly id: string;                        /** 卡片 ID */
  readonly decision: ToolApprovalDecision;    /** 提交的裁决 */
  readonly sessionId?: string;                /** 关联会话编号 */
}

/** 可选 HTTP 渠道插件（ch_web_api）挂载参数。 */
export interface WebApiMountConfig {
  readonly enabled?: boolean;       /** false 禁用，实际监听需要 server.enabled 为 true */
  readonly host?: string;           /** 监听主机地址（默认 127.0.0.1） */
  readonly port?: number;           /** 监听端口（默认 30086，严禁撞 30186） */
  readonly autoListen?: boolean;    /** 是否立即 listen（测试 inject 时可设为 false） */
}

/** 可选飞书渠道插件（ch_feishu）挂载参数。 */
export interface FeishuMountConfig {
  readonly enabled?: boolean;                /** false 禁用，挂载需要 channels.feishu.enabled 为 true */
  readonly autoConnect?: boolean;            /** 是否立即启动长连接（默认 true，离线测试可传 false） */
  readonly sdkFactory?: FeishuSdkFactory;    /** 离线自检用的 SDK 工厂 */
}

/** HTTP 渠道插件（ch_web_api）对外暴露的服务接口。 */
export interface WebApiApi {
  readonly host: string;              /** 实际绑定主机地址 */
  readonly port: number;              /** 实际绑定端口号 */
  readonly baseUrl: string;           /** 完整监听基址 */
  startListening(): Promise<void>;    /** 启动监听：绑定并启动端口监听 */
}

/** 单个飞书应用脱敏运行状态快照。 */
export interface FeishuAppStatus {
  readonly appIdPrefix: string;       /** 脱敏后的应用 ID 前缀 */
  readonly botId: string;             /** 绑定的目标机器人 ID */
  readonly enabled: boolean;          /** 当前应用是否启用 */
  readonly connected: boolean;        /** 长连接是否在线 */
  readonly sdkState?: string;         /** SDK 长连接实时生命周期状态 */
  readonly lastEventAt: number;       /** 最近一次收到飞书事件的毫秒时间戳 */
  readonly processedCount: number;    /** 累计处理消息条数 */
  readonly reconnectCount: number;    /** 累计重连次数 */
  readonly lastError: string;         /** 最近一次脱敏后的连接错误摘要 */
}

/** 飞书渠道总运行状态快照（绝不含 appSecret）。 */
export interface FeishuStatusSnapshot {
  readonly enabled: boolean;                    /** 飞书渠道是否启用 */
  readonly pingTimeoutSec: number;              /** WS 心跳超时秒数 */
  readonly apps: readonly FeishuAppStatus[];    /** 各应用脱敏状态列表 */
}

/** 飞书手动触发重连入参。 */
export interface FeishuReconnectInput {
  readonly appId?: string;    /** 可选指定重连的应用 ID 或前缀（省略则重连全部启用应用） */
}

/** 飞书手动触发重连返回结果。 */
export interface FeishuReconnectResult {
  readonly ok: boolean;                       /** 重连动作是否执行完成 */
  readonly reconnected: readonly string[];    /** 已触发重连的应用脱敏前缀清单 */
  readonly status: FeishuStatusSnapshot;      /** 重连后的脱敏状态快照 */
}

/** 飞书出站发送文本消息入参。 */
export interface FeishuSendTextInput {
  readonly appId?: string;               /** 可选发送应用 ID */
  readonly botId?: string;               /** 可选发送机器人 ID */
  readonly chatId: string;               /** 目标飞书聊天 ID 或用户 open_id */
  readonly text: string;                 /** 待发送正文（自动分片） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
}

/** 飞书出站发送文本消息回执。 */
export interface FeishuSendTextResult {
  readonly ok: boolean;                      /** 是否发送成功 */
  readonly chunks: readonly string[];        /** 实际切分后的消息分片数组 */
  readonly messageIds: readonly string[];    /** 飞书返回的消息 ID 列表 */
}

/** 飞书出站媒体发送模式枚举。 */
export type FeishuOutboundMsgType = 'auto' | 'image' | 'file' | 'audio' | 'media' | 'post';

/** 飞书出站发送文件/图片/音视频/富文本图文入参。 */
export interface FeishuSendFileInput {
  readonly appId?: string;                     /** 可选飞书应用 ID 或脱敏前缀 */
  readonly botId?: string;                     /** 可选机器人 ID（自动解析对应飞书应用与归档目录） */
  readonly chatId: string;                     /** 目标聊天 ID（oc_*）或 open_id（ou_*） */
  readonly sessionId?: string;                 /** 可选关联会话 20 位编号 */
  readonly replyToMessageId?: string;          /** 可选引用回复的原飞书消息 ID */
  readonly fileName?: string;                  /** 可选展示文件名（如 report.pdf / chart.png） */
  readonly filePath?: string;                  /** 可选本地或工作区文件路径 */
  readonly workspace?: string;                 /** 可选工作区 ID（解析相对路径时优先查找） */
  readonly base64?: string;                    /** 可选 Base64 或 data URL（远程 132 直传） */
  readonly content?: string;                   /** 可选纯文本/Markdown/CSV/代码正文直接打包为文件发送 */
  readonly attachmentId?: string;              /** 可选站内已上传附件 ID（att_*） */
  readonly url?: string;                       /** 可选公网 HTTP(S) 文件或图片地址 */
  readonly msgType?: FeishuOutboundMsgType;    /** 发送模式（默认 auto） */
  readonly asImage?: boolean;                  /** 是否强制按原生内嵌预览图发送 */
  readonly asFile?: boolean;                   /** 是否强制按无损原文件卡片发送 */
  readonly caption?: string;                   /** 可选随文件/图片附带的说明文字 */
  readonly title?: string;                     /** 可选富文本图文（post）标题 */
  readonly durationMs?: number;                /** 可选语音/视频时长（毫秒） */
  readonly coverBase64?: string;               /** 可选视频封面图 Base64 */
  readonly coverPath?: string;                 /** 可选视频封面图本地路径 */
  readonly allowTrustedLocalPath?: boolean;    /** 是否允许受信任管理员/本机会话读取本机绝对路径 */
  readonly recordToWeb?: boolean;              /** 是否同步留痕到玄圭AI 聊天流（默认 true） */
}

/** 飞书出站发送文件/媒体回执。 */
export interface FeishuSendFileResult {
  readonly ok: boolean;                      /** 是否发送成功 */
  readonly appIdPrefix: string;              /** 实际使用的飞书应用脱敏前缀 */
  readonly botId: string;                    /** 归档与留痕使用的目标机器人 ID */
  readonly chatId: string;                   /** 目标飞书聊天 ID 或用户 open_id */
  readonly msgType: string;                  /** 飞书实际发送的消息类型（image/file/audio/media/post） */
  readonly messageId: string;                /** 首条飞书返回消息 ID */
  readonly messageIds: readonly string[];    /** 全部发出消息 ID（含可选说明文案） */
  readonly fileKey: string;                  /** 飞书文件 file_key（纯图片时为空串） */
  readonly imageKey?: string;                /** 飞书图片 image_key（图片/图文/视频封面时返回） */
  readonly fileName: string;                 /** 实际发送的规整文件名 */
  readonly sizeBytes: number;                /** 实际上传字节数 */
  readonly savedRelPath?: string;            /** 本机 channels/ 归档副本相对路径 */
}

/** 飞书出站交互式 Markdown 卡片入参。 */
export interface FeishuSendCardInput {
  readonly appId?: string;               /** 可选飞书应用 ID 或脱敏前缀 */
  readonly botId?: string;               /** 可选机器人 ID */
  readonly chatId: string;               /** 目标飞书聊天 chat_id 或用户 open_id */
  readonly title?: string;               /** 可选卡片顶部标题 */
  readonly markdown: string;             /** 卡片 Markdown 正文内容 */
  readonly template?: string;            /** 可选标题栏主题色（blue/green/turquoise/orange/red/indigo） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
  readonly sessionId?: string;           /** 可选关联会话编号 */
  readonly recordToWeb?: boolean;        /** 是否同步留痕到玄圭AI 聊天流（默认 true） */
}

/** 飞书出站交互式 Markdown 卡片回执。 */
export interface FeishuSendCardResult {
  readonly ok: boolean;            /** 是否发送成功 */
  readonly appIdPrefix: string;    /** 实际使用的飞书应用脱敏前缀 */
  readonly botId: string;          /** 归档与留痕目标机器人 ID */
  readonly chatId: string;         /** 目标飞书聊天 ID */
  readonly messageId: string;      /** 飞书返回的消息 ID */
}

/** 飞书渠道插件（ch_feishu）对外暴露的服务接口。 */
export interface FeishuApi {
  startAll(): Promise<void>;                                                  /** 在全部插件装配后启动连接 */
  status(): FeishuStatusSnapshot;                                             /** 查询脱敏连接状态快照 */
  reconnect(input?: FeishuReconnectInput): Promise<FeishuReconnectResult>;    /** 触发指定或全部应用长连接重连 */
  sendText(input: FeishuSendTextInput): Promise<FeishuSendTextResult>;        /** 发送并自动分片纯文本消息 */
  sendFile(input: FeishuSendFileInput): Promise<FeishuSendFileResult>;        /** 上传并发送图片、文档、音视频或富文本图文 */
  sendCard(input: FeishuSendCardInput): Promise<FeishuSendCardResult>;        /** 发送交互式 Markdown 消息卡片 */
}

/** 单条任务下的进展或讨论记录块对外结构。 */
export interface ChecklistBlock {
  readonly id: string;            /** 记录块唯一编号（格式为 blk_<10hex>） */
  readonly type: string;          /** 记录块展示类型（默认 markdown） */
  readonly title: string;         /** 记录块可选标题（无标题时为空串） */
  readonly author: string;        /** 记录块署名作者（人名或 AI 名称） */
  readonly authorRole: string;    /** 作者角色（human 或 ai） */
  readonly content: string;       /** 记录块正文内容 */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
  readonly updatedAt: number;     /** 最近更新毫秒时间戳 */
}

/** 话题分类需要的待办字段。 */
export type ChecklistSummary = Pick<ChecklistItem, 'id' | 'title' | 'tags'>;

/** 工作清单单条完整任务对外结构（含关联记录块列表）。 */
export interface ChecklistItem {
  readonly id: string;                           /** 20 位毫秒有序任务唯一编号 */
  readonly parentId: string;                     /** 父任务编号（顶层根任务为空串） */
  readonly title: string;                        /** 任务标题 */
  readonly content: string;                      /** 任务 Markdown 正文说明 */
  readonly tags: readonly string[];              /** 归一化后的标签列表（不含前导 #、已去重） */
  readonly done: boolean;                        /** 完成状态（true 已完成 / false 未完成） */
  readonly sortOrder: number;                    /** 手动排序权重（数值越小越靠前） */
  readonly blocks: readonly ChecklistBlock[];    /** 按创建时间升序排列的进展记录块列表 */
  readonly createdAt: number;                    /** 创建毫秒时间戳 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
}

/** 清单轻量元数据快照（供外部脚本低开销轮询检测修订号变化）。 */
export interface ChecklistMeta {
  readonly ok: boolean;          /** 查询成功标记 */
  readonly count: number;        /** 当前清单任务总条数 */
  readonly revision: number;     /** 单调递增修订号（以服务启动毫秒时间戳为下界） */
  readonly updatedAt: number;    /** 最近一次任务变更毫秒时间戳（无任务时为 0） */
}

/** 查询工作清单列表单对象入参。 */
export interface ChecklistListQuery {
  readonly status?: string;    /** 可选状态过滤：all（全部）/ todo（未完成）/ done（已完成） */
  readonly tag?: string;       /** 可选标签过滤（支持前导 # 与逗号分隔多标签 AND 筛选） */
  readonly q?: string;         /** 可选关键词全文模糊筛选（匹配标题、正文、标签与记录块） */
}

/** 查询工作清单列表返回结果。 */
export interface ChecklistListResult {
  readonly ok: boolean;                        /** 查询成功标记 */
  readonly count: number;                      /** 命中筛选条件的任务条数 */
  readonly items: readonly ChecklistItem[];    /** 符合条件的完整任务数组 */
}

/** 建任务时可选附带的初始记录块入参。 */
export interface ChecklistSeedBlockInput {
  readonly type?: string;          /** 可选记录块类型（默认 markdown） */
  readonly title?: string;         /** 可选记录块标题 */
  readonly author?: string;        /** 可选记录块作者 */
  readonly authorRole?: string;    /** 可选作者角色（human / ai） */
  readonly content: string;        /** 记录块正文内容 */
}

/** 新建工作清单任务单对象入参。 */
export interface ChecklistCreateInput {
  readonly title: string;                                  /** 任务标题（必填非空） */
  readonly content?: string;                               /** 可选任务 Markdown 正文 */
  readonly tags?: readonly string[];                       /** 可选标签列表（自动去前导 # 与去重） */
  readonly done?: boolean;                                 /** 可选初始完成状态（默认 false） */
  readonly parentId?: string;                              /** 可选父任务编号（空串为根任务） */
  readonly sortOrder?: number;                             /** 可选排序权重整数（默认 0） */
  readonly blocks?: readonly ChecklistSeedBlockInput[];    /** 可选随任务一同落库的初始记录块 */
}

/** 局部更新工作清单任务单对象入参。 */
export interface ChecklistUpdateInput {
  readonly id: string;                   /** 目标任务唯一编号 */
  readonly title?: string;               /** 可选新标题（传入时不能为空白） */
  readonly content?: string;             /** 可选新正文内容 */
  readonly tags?: readonly string[];     /** 可选新标签数组（全量替换并归一化） */
  readonly done?: boolean;               /** 可选新完成状态 */
  readonly parentId?: string;            /** 可选新父任务编号（空串提升为根任务） */
  readonly sortOrder?: number;           /** 可选新排序权重整数 */
}

/** 删除任务返回结果。 */
export interface ChecklistDeleteResult {
  readonly deleted: boolean;    /** 删除完成标记 */
  readonly id: string;          /** 已删除的目标任务编号 */
}

/** 追加任务记录块单对象入参。 */
export interface ChecklistAddBlockInput {
  readonly itemId: string;         /** 所属目标任务编号 */
  readonly type?: string;          /** 可选记录块类型（默认 markdown） */
  readonly title?: string;         /** 可选记录块标题 */
  readonly author?: string;        /** 可选记录块署名作者 */
  readonly authorRole?: string;    /** 可选作者角色（ai 或 human，默认 human） */
  readonly content: string;        /** 记录块正文内容（必填非空） */
}

/** 编辑任务记录块单对象入参。 */
export interface ChecklistUpdateBlockInput {
  readonly itemId: string;      /** 所属目标任务编号 */
  readonly blockId: string;     /** 目标记录块编号 */
  readonly type?: string;       /** 可选新记录块类型 */
  readonly title?: string;      /** 可选新记录块标题 */
  readonly content?: string;    /** 可选新记录块正文内容 */
}

/** 删除任务记录块单对象入参。 */
export interface ChecklistDeleteBlockInput {
  readonly itemId: string;     /** 所属目标任务编号 */
  readonly blockId: string;    /** 待删除的记录块编号 */
}

/** 新增或编辑记录块后的组合返回结构。 */
export interface ChecklistBlockResult {
  readonly item: ChecklistItem;      /** 刷新 updatedAt 后的最新完整任务对象 */
  readonly block: ChecklistBlock;    /** 新增或编辑后的最新记录块对象 */
}

/** 删除记录块后的组合返回结构。 */
export interface ChecklistDeleteBlockResult {
  readonly deleted: boolean;        /** 删除完成标记 */
  readonly blockId: string;         /** 已删除的记录块编号 */
  readonly item: ChecklistItem;     /** 移除该块并刷新 updatedAt 后的完整任务对象 */
}

/** Checklist 工作清单服务对外暴露的白名单接口（与 manifest.exports 严格一致）。 */
export interface ChecklistApi {
  getMeta(): ChecklistMeta;                                                     /** 查询轻量元数据与修订号 */
  listSummaries(title?: string): ChecklistSummary[];                            /** 读取待办摘要或查重 */
  listItems(input?: ChecklistListQuery): ChecklistListResult;                   /** 按条件筛选并列出任务 */
  getItem(id: string): ChecklistItem | undefined;                               /** 按编号查询单条完整任务 */
  createItem(input: ChecklistCreateInput): ChecklistItem;                       /** 新建任务与可选初始记录块 */
  updateItem(input: ChecklistUpdateInput): ChecklistItem;                       /** 局部更新任务核心字段 */
  deleteItem(id: string): ChecklistDeleteResult;                                /** 同事务删任务并提升子任务 */
  addBlock(input: ChecklistAddBlockInput): ChecklistBlockResult;                /** 追加任务进展或讨论记录块 */
  updateBlock(input: ChecklistUpdateBlockInput): ChecklistBlockResult;          /** 局部编辑已有任务记录块 */
  deleteBlock(input: ChecklistDeleteBlockInput): ChecklistDeleteBlockResult;    /** 删除指定任务记录块 */
}

/** 语音/地图智能决策模型判定单对象入参。 */
export interface DecisionEvaluateInput {
  readonly botId?: string;              /** 目标机器人 ID */
  readonly transcript: string;          /** 本段语音转写或输入指令正文 */
  readonly activeSessionId?: string;    /** 当前界面选中的 20 位会话 ID */
  readonly model?: string;              /** 可选显式覆盖使用的决策模型 */
}

/** 语音/地图智能决策模型判定与执行结果。 */
export interface DecisionEvaluateResult {
  readonly ok: boolean;                   /** 判定执行是否成功 */
  readonly action: string;                /** 选定动作名称（hold / new_session / fork_session / strike_node 等） */
  readonly reason: string;                /** 决策原因短句 */
  readonly targetSessionId?: string;      /** 匹配到的目标/父会话 20 位 ID */
  readonly createdSessionId?: string;     /** 新创建的 20 位会话 ID */
  readonly updatedSessionId?: string;     /** 被编辑/划掉/停止的 20 位会话 ID */
  readonly mutated: boolean;              /** 本次是否实际改动了会话或地图 */
}

/** 待质检会话中的单轮客户或助手干净对话条目。 */
export interface OutboundReplyReviewTurn {
  readonly role: 'user' | 'assistant';    /** 发言角色（客户 user / 助手 assistant） */
  readonly text: string;                  /** 不含工具噪音的对话正文 */
}

/** 决策模型对客答复全上下文质检单对象入参。 */
export interface OutboundReplyReviewInput {
  readonly botId?: string;                                    /** 归属机器人 ID */
  readonly model?: string;                                    /** 可选显式指定的质检决策模型 */
  readonly fallbackModel?: string;                            /** 当前会话主模型（供决策模型兜底回退） */
  readonly latestCustomerMessage?: string;                    /** 可选本轮最新客户原始纯净提问 */
  readonly transcript: readonly OutboundReplyReviewTurn[];    /** 完整客户与 AI 历史聊天上下文（含最新客户提问） */
  readonly candidateReply: string;                            /** AI 通过 submit_reply 提交的待发答复定稿 */
  readonly signal?: AbortSignal;                              /** 可选中止信号 */
}

/** 决策模型对客答复全上下文质检判定结果。 */
export interface OutboundReplyReviewResult {
  readonly pass: boolean;                                     /** 是否通过质检允许外发 */
  readonly status?: 'pass' | 'rejected' | 'infra_error';      /** 质检细分状态（通过/内容驳回/基础设施故障） */
  readonly customerLanguage: string;                          /** 识别出的客户最新提问语种 */
  readonly replyLanguage: string;                             /** 识别出的候选答复语种 */
  readonly reason: string;                                    /** 通过评语或打回重写具体原因 */
  readonly reviewerModel: string;                             /** 实际执行质检的模型标识（硬规则拦截时为 hard-rule） */
}

/** 思考图节点语义类别（主题 / 强行约束 / 执行分支 / 知识卡片 / 工具节点）。 */
export type ThinkingNodeType = 'topic' | 'constraint' | 'execution' | 'knowledge' | 'tool';

/** 思考节点演进副本历史快照记录。 */
export interface ThinkingNodeRevision {
  readonly version: number;              /** 演进递增版本号（从 1 起） */
  readonly sessionId: string;            /** 触发该版演进的会话编号 */
  readonly title: string;                /** 该版本留存的节点标题 */
  readonly summary: string;              /** 该版本留存的节点摘要正文 */
  readonly tags: readonly string[];      /** 该版本留存的知识标签数组 */
  readonly actor: string;                /** 触发演进的操作方标识 */
  readonly atMs: number;                 /** 版本生成毫秒时间戳 */
}

/** 单条持久化思考图与知识库节点记录。 */
export interface ThinkingNodeRecord {
  readonly id: string;                                    /** 思考节点唯一编号 */
  readonly botId: string;                                 /** 归属机器人 ID */
  readonly parentId: string;                              /** 父思考节点 ID（中心主题为空串） */
  readonly nodeType: ThinkingNodeType;                    /** 节点类别（含知识卡与工具节点） */
  readonly category: string;                              /** 自定义知识分类标签（缺省由 nodeType 映射） */
  readonly title: string;                                 /** 节点标题（最多 60 字符） */
  readonly summary: string;                               /** 节点描述、规则、知识或执行总结 */
  readonly mandatory: boolean;                            /** 是否为强行约束规则节点 */
  readonly sortOrder: number;                             /** 同层展示顺序号 */
  readonly sessionIds: readonly string[];                 /** 关联的 20 位会话编号列表 */
  readonly tags: readonly string[];                       /** 去重去空后的知识标签列表 */
  readonly links: readonly string[];                      /** 双向双链关联的思考节点 ID 列表 */
  readonly toolName: string;                              /** 关联工具名称（非工具节点为空串） */
  readonly sourceUrl: string;                             /** 可选来源 URL 或引用链接 */
  readonly revisions: readonly ThinkingNodeRevision[];    /** 演进副本历史快照（最多保留 30 条） */
  readonly createdAt: number;                             /** 创建毫秒时间戳 */
  readonly updatedAt: number;                             /** 最近更新毫秒时间戳 */
}

/** 单条强制约束与知识工具引用检查登记记录（防注意力稀释）。 */
export interface ThinkingCheckRecord {
  readonly id: string;            /** 登记记录唯一编号 */
  readonly botId: string;         /** 归属机器人 ID */
  readonly nodeId: string;        /** 关联思考节点 ID */
  readonly sessionId: string;     /** 关联 20 位会话编号（可为空串） */
  readonly actor: string;         /** 登记执行方（如 external/XiaoHe） */
  readonly status: string;        /** 状态（used/traversed/followed/waived/pending） */
  readonly note: string;          /** 已遵循依据、使用摘要或未遵循原因说明 */
  readonly orderIndex: number;    /** 单次会话调用轨迹顺序号（非负整数） */
  readonly usageKind: string;     /** 引用检查用途类别（knowledge/tool/constraint） */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
  readonly updatedAt: number;     /** 最近更新毫秒时间戳 */
}

/** 机器人思考图完整查询结果快照。 */
export interface ThinkingGraphResult {
  readonly botId: string;                             /** 查询的机器人 ID */
  readonly nodes: readonly ThinkingNodeRecord[];      /** 思考节点有序列表 */
  readonly checks: readonly ThinkingCheckRecord[];    /** 强行约束登记历史列表 */
}

/** 创建或更新思考图节点的单对象入参。 */
export interface UpsertThinkingNodeInput {
  readonly id?: string;                         /** 可选既有节点 ID（缺省新建） */
  readonly botId: string;                       /** 归属机器人 ID */
  readonly parentId?: string;                   /** 可选父思考节点 ID */
  readonly nodeType?: ThinkingNodeType;         /** 节点类别（默认 topic） */
  readonly category?: string;                   /** 可选自定义知识分类标签 */
  readonly title: string;                       /** 节点标题（落盘截断前 60 字符） */
  readonly summary?: string;                    /** 节点正文、约束细节或知识内容 */
  readonly mandatory?: boolean;                 /** 是否为强行约束规则节点 */
  readonly sortOrder?: number;                  /** 同层排序权重 */
  readonly sessionIds?: readonly string[];      /** 可选全量替换关联会话列表 */
  readonly linkSessionId?: string;              /** 可选追加关联的单个 20 位会话编号 */
  readonly unlinkSessionId?: string;            /** 可选解除关联的单个 20 位会话编号 */
  readonly tags?: readonly string[];            /** 可选知识标签列表（自动去空去重） */
  readonly links?: readonly string[];           /** 可选全量替换双链节点 ID 列表 */
  readonly linkNodeId?: string;                 /** 可选双向建链目标节点 ID（双边同步） */
  readonly unlinkNodeId?: string;               /** 可选双向解链目标节点 ID（双边移除） */
  readonly toolName?: string;                   /** 可选关联工具名称 */
  readonly sourceUrl?: string;                  /** 可选来源 URL 或外部引用地址 */
  readonly actor?: string;                      /** 可选触发本次演进的操作方标识 */
  readonly sessionId?: string;                  /** 可选触发本次演进的 20 位会话编号 */
}

/** 登记强行约束或知识工具使用情况的单对象入参。 */
export interface RegisterThinkingCheckInput {
  readonly botId?: string;                                     /** 可选归属机器人 ID */
  readonly nodeId: string;                                     /** 目标约束或知识思考节点 ID */
  readonly sessionId?: string;                                 /** 可选关联 20 位会话编号 */
  readonly actor?: string;                                     /** 登记执行方标识 */
  readonly status?: string;                                    /** 状态（used/traversed/followed/waived/pending） */
  readonly note: string;                                       /** 必填：已遵守情况、引用说明或未遵循原因 */
  readonly orderIndex?: number;                                /** 可选单次会话调用轨迹顺序号（非负整数） */
  readonly usageKind?: 'knowledge' | 'tool' | 'constraint';    /** 可选引用检查类别（默认 knowledge） */
}

/** 知识库文档过滤查询单对象入参。 */
export interface KnowledgeListQuery {
  readonly botId?: string;       /** 可选机器人 ID（省略或 all 返回跨机器人文档） */
  readonly parentId?: string;    /** 可选父节点 ID 过滤（空串仅查顶层文档） */
  readonly category?: string;    /** 可选分类标签过滤 */
  readonly tag?: string;         /** 可选标签过滤 */
  readonly q?: string;           /** 可选关键词模糊检索（匹配标题/正文/分类/标签/来源） */
}

/** 知识库文档列表查询结果。 */
export interface KnowledgeListResult {
  readonly count: number;                           /** 命中知识文档条数 */
  readonly vaultRelDir: string;                     /** Obsidian 知识库磁盘同步相对根目录 */
  readonly categories: readonly string[];           /** 当前范围已存在分类列表 */
  readonly tags: readonly string[];                 /** 当前范围已存在标签列表 */
  readonly items: readonly ThinkingNodeRecord[];    /** 命中的知识文档节点列表 */
}

/** 知识库单文档详情与直属子节点查询结果。 */
export interface KnowledgeDocDetail {
  readonly item: ThinkingNodeRecord;                   /** 目标知识文档详情 */
  readonly children: readonly ThinkingNodeRecord[];    /** 直属下级文档列表 */
}

/** 知识库单文档写入入参（兼容 content 与 summary）。 */
export interface UpsertKnowledgeDocInput extends UpsertThinkingNodeInput {
  readonly content?: string;    /** 可选 Markdown 正文别名（缺省读取 summary） */
}

/** 知识库批量导入树形条目入参。 */
export interface KnowledgeBatchImportItem {
  readonly title: string;                                      /** 文档标题 */
  readonly content?: string;                                   /** 文档 Markdown 正文 */
  readonly summary?: string;                                   /** 可选摘要别名 */
  readonly category?: string;                                  /** 可选自定义分类 */
  readonly nodeType?: ThinkingNodeType;                        /** 可选节点类型（默认 knowledge） */
  readonly mandatory?: boolean;                                /** 可选强行约束标记 */
  readonly tags?: readonly string[];                           /** 可选标签数组 */
  readonly links?: readonly string[];                          /** 可选关联节点 ID 数组 */
  readonly parentId?: string;                                  /** 可选显式父节点 ID */
  readonly parentTitle?: string;                               /** 可选父文档标题定位 */
  readonly sourceUrl?: string;                                 /** 可选来源 URL */
  readonly sortOrder?: number;                                 /** 可选同层排序权重 */
  readonly children?: readonly KnowledgeBatchImportItem[];     /** 可选嵌套子文档条目列表 */
}

/** 知识库批量幂等导入单对象入参。 */
export interface KnowledgeBatchImportInput {
  readonly botId?: string;                                 /** 目标机器人 ID（默认 xiaohe） */
  readonly actor?: string;                                 /** 可选导入操作方标识 */
  readonly items: readonly KnowledgeBatchImportItem[];     /** 待导入的知识文档树条目列表 */
}

/** 知识库批量导入执行回执。 */
export interface KnowledgeBatchImportResult {
  readonly ok: boolean;                             /** 导入是否成功 */
  readonly botId: string;                           /** 归属机器人 ID */
  readonly created: number;                         /** 本次新建文档数量 */
  readonly updated: number;                         /** 本次幂等更新文档数量 */
  readonly total: number;                           /** 本次处理条目总数 */
  readonly syncedFiles: number;                     /** 同步落盘的 Markdown 文件总数 */
  readonly items: readonly ThinkingNodeRecord[];    /** 导入并更新后的文档记录列表 */
}

/** 知识库原生 Markdown 磁盘同步执行回执。 */
export interface KnowledgeSyncVaultResult {
  readonly ok: boolean;              /** 同步是否成功 */
  readonly botId: string;            /** 目标机器人 ID（全量同步时为 all） */
  readonly vaultRelDir: string;      /** 同步根目录相对路径（knowledge/） */
  readonly writtenFiles: number;     /** 本次写入或更新的 Markdown 文件数 */
  readonly removedFiles: number;     /** 本次清理的陈旧 Markdown 文件数 */
}

/** Decision 智能决策与层次化知识库对外服务接口（与 manifest.exports 严格一致）。 */
export interface DecisionApi {
  evaluateUtterance(input: DecisionEvaluateInput): Promise<DecisionEvaluateResult>;             /** 判定意图 */
  reviewOutboundReply(input: OutboundReplyReviewInput): Promise<OutboundReplyReviewResult>;     /** 质检对客答复 */
  listActionNames(): readonly string[];                                                         /** 动作清单 */
  getThinkingGraph(input: { readonly botId: string }): ThinkingGraphResult;                     /** 查思考图 */
  upsertThinkingNode(input: UpsertThinkingNodeInput): ThinkingNodeRecord;                       /** 写思考点 */
  deleteThinkingNode(input: { readonly nodeId: string }): { readonly deletedIds: string[] };    /** 删思考点 */
  registerThinkingCheck(input: RegisterThinkingCheckInput): ThinkingCheckRecord;                /** 记检查单 */
  listKnowledgeDocs(query?: KnowledgeListQuery): KnowledgeListResult;                           /** 查知识库 */
  getKnowledgeDoc(input: { readonly id: string }): KnowledgeDocDetail | undefined;              /** 读知识卡 */
  upsertKnowledgeDoc(input: UpsertKnowledgeDocInput): ThinkingNodeRecord;                       /** 写知识卡 */
  batchImportKnowledge(input: KnowledgeBatchImportInput): KnowledgeBatchImportResult;           /** 批量导入 */
  syncKnowledgeDiskVault(input?: { readonly botId?: string }): KnowledgeSyncVaultResult;        /** 同步磁盘 */
}

/** 本地离线语音引擎运行模式。 */
export type VoiceAsrEngineKind = 'sense-voice-vad' | 'streaming-zipformer' | 'local-service' | 'none';

/** 本地语音识别能力状态快照（零宿主机路径泄露）。 */
export interface VoiceAsrStatusSnapshot {
  readonly available: boolean;            /** 本地语音识别是否就绪 */
  readonly engine: VoiceAsrEngineKind;    /** 当前生效的本地语音引擎类型 */
  readonly reason: string;                /** 不可用时的脱敏原因提示 */
}

/** 本地语音识别模型显存驻留探测结果。 */
export interface VoiceAsrModelLoadedSnapshot {
  readonly loaded: boolean;          /** 目标语音模型当前是否已载入显存/内存 */
  readonly estimatedSec: number;     /** 未加载时的预估冷启动等待秒数（已加载为 0） */
  readonly model: string;            /** 目标语音模型标识 */
}

/** 本地语音识别模型按需预热就绪结果。 */
export interface VoiceAsrModelReadyResult {
  readonly ready: boolean;           /** 目标语音模型是否已就绪可供实时收音 */
  readonly coldLoaded: boolean;      /** 本次是否经历了冷启动显存加载 */
  readonly elapsedMs: number;        /** 本次预热等待耗时（毫秒） */
  readonly reason?: string;          /** 未就绪时的脱敏失败说明 */
}

/** 对外暴露的流式语音识别器操控句柄。 */
export interface VoiceAsrStreamHandle {
  readonly available: boolean;                                                       /** 本机语音识别是否就绪 */
  readonly engine: VoiceAsrEngineKind;                                               /** 当前生效的本地离线引擎类型 */
  readonly reason: string;                                                           /** 不可用时的脱敏原因提示 */
  readonly feedPcmFloat32: (input: { readonly samples: Float32Array }) => string;    /** 送入 16kHz PCM 返回实时预览 */
  readonly isSpeaking: () => boolean;                                                /** VAD 是否检测到人声 */
  readonly popSpeechSegments: (flush?: boolean) => Float32Array[];                   /** 取出切分完成的完整语段 */
  readonly decodeSegmentAsync: (samples: Float32Array) => Promise<string>;           /** 异步高精度解码语段 */
  readonly previewSegmentAsync?: () => Promise<string>;                              /** 可选异步流式增量预览 */
  readonly getText: () => string;                                                    /** 读取当前流式预览转写结果 */
  readonly isEndpoint: () => boolean;                                                /** 流式模式下是否命中停顿端点 */
  readonly setHotwords?: (words: readonly string[]) => void;                         /** 可选注入当前画布热词提示 */
  readonly reset: () => void;                                                        /** 重置当前语句流状态 */
  readonly free: () => void;                                                         /** 释放底层流资源 */
}

/** VoiceAsr 独立本地语音插件对外服务接口（与 manifest.exports 严格一致）。 */
export interface VoiceAsrApi {
  getStatus(): VoiceAsrStatusSnapshot;                                      /** 查询本地语音引擎就绪状态 */
  createStream(): VoiceAsrStreamHandle;                                     /** 创建单连接实时语音识别流 */
  cleanText(rawText: string, hotwords?: readonly string[]): string;         /** 0ms 口语清洗与热词纠偏 */
  checkModelLoaded(): Promise<VoiceAsrModelLoadedSnapshot>;                 /** 轻量探测语音模型是否已载入显存 */
  ensureModelReady(): Promise<VoiceAsrModelReadyResult>;                    /** 按需预热并等待语音模型载入就绪 */
}

/** 定时扫描插件挂载配置项（供 CreateAppOptions.scheduler 与测试探针按需控制自动扫描）。 */
export interface SchedulerMountConfig {
  readonly autoStart?: boolean;         /** 是否在挂载时自动启动 30 秒定时扫描循环（默认 true） */
  readonly scanIntervalMs?: number;     /** 可选扫描轮询间隔毫秒数（缺省 30000 毫秒） */
}

/** 单条后台定时扫描任务对外结构。 */
export interface ScheduledJob {
  readonly id: string;                      /** 20 位毫秒有序定时任务唯一编号 */
  readonly name: string;                    /** 定时任务名称 */
  readonly intervalMinutes: number;         /** 执行间隔分钟数（最小 1） */
  readonly prompt: string;                  /** 每次定时触发发给后台会话的指令与约束 */
  readonly workspaceId: string;             /** 归属工作区编号（默认 default） */
  readonly botId: string;                   /** 可选归属机器人编号（空串走默认机器人） */
  readonly model: string;                   /** 可选覆盖模型标识（空串用机器人或全局默认模型） */
  readonly createdFromSessionId: string;    /** 创建来源会话编号（用于全链路溯源） */
  readonly enabled: boolean;                /** 是否启用（true 启用 / false 暂停） */
  readonly lastRunAt: number | null;        /** 上次触发毫秒时间戳（尚未触发时为 null） */
  readonly lastSessionId: string;           /** 最近一次触发生成的后台会话编号 */
  readonly createdAt: number;               /** 创建毫秒时间戳 */
  readonly updatedAt: number;               /** 最近更新毫秒时间戳 */
}

/** 查询定时任务列表单对象入参。 */
export interface SchedulerListQuery {
  readonly enabled?: boolean;       /** 可选启停过滤（省略则返回全部规则） */
  readonly workspaceId?: string;    /** 可选按归属工作区编号过滤 */
}

/** 查询定时任务列表返回结果。 */
export interface SchedulerListResult {
  readonly ok: boolean;                      /** 查询成功标记 */
  readonly count: number;                    /** 命中条件的定时任务条数 */
  readonly jobs: readonly ScheduledJob[];    /** 定时任务规则数组 */
}

/** 新建定时扫描任务单对象入参。 */
export interface SchedulerCreateInput {
  readonly name: string;                     /** 定时任务名称（必填非空） */
  readonly intervalMinutes: number;          /** 执行间隔分钟数（整数，最小 1） */
  readonly prompt: string;                   /** 每次到点发给后台会话的指令与约束（必填非空） */
  readonly workspaceId?: string;             /** 可选归属工作区编号（缺省 default） */
  readonly botId?: string;                   /** 可选归属机器人编号（空串走默认机器人） */
  readonly model?: string;                   /** 可选覆盖模型标识（空串走机器人或全局默认模型） */
  readonly createdFromSessionId?: string;    /** 可选创建来源会话编号（用于全链路溯源） */
  readonly enabled?: boolean;                /** 可选初始启用状态（默认 true） */
}

/** 局部更新定时扫描任务单对象入参。 */
export interface SchedulerUpdateInput {
  readonly id: string;                  /** 目标定时任务 20 位编号 */
  readonly name?: string;               /** 可选新定时任务名称 */
  readonly intervalMinutes?: number;    /** 可选新执行间隔分钟数（整数，最小 1） */
  readonly prompt?: string;             /** 可选新触发指令正文 */
  readonly workspaceId?: string;        /** 可选新归属工作区编号 */
  readonly botId?: string;              /** 可选新归属机器人编号 */
  readonly model?: string;              /** 可选新覆盖模型标识 */
  readonly enabled?: boolean;           /** 可选新启停状态 */
}

/** 删除定时扫描任务返回结果。 */
export interface SchedulerDeleteResult {
  readonly deleted: boolean;    /** 删除完成标记 */
  readonly id: string;          /** 已删除的目标定时任务编号 */
}

/** 触发单条定时任务拉起后台 work 会话的返回结果。 */
export interface SchedulerTriggerResult {
  readonly ok: boolean;             /** 触发成功标记 */
  readonly jobId: string;           /** 本次触发的定时任务编号 */
  readonly sessionId: string;       /** 本次触发创建的后台 work 会话 20 位编号 */
  readonly workspaceId: string;     /** 后台会话归属工作区编号 */
  readonly botId: string;           /** 后台会话生效机器人编号 */
  readonly model: string;           /** 后台会话生效模型标识 */
  readonly triggeredAt: number;     /** 本次触发毫秒时间戳 */
  readonly job: ScheduledJob;       /** 回写 lastRunAt 与 lastSessionId 后的最新任务快照 */
}

/** 单轮到期定时任务扫描返回摘要。 */
export interface SchedulerScanResult {
  readonly scanned: number;                                 /** 本轮扫描到的启用定时任务总数 */
  readonly triggered: readonly SchedulerTriggerResult[];    /** 本轮到期并成功触发的任务结果列表 */
}

/** Scheduler 后台定时扫描服务对外暴露的白名单接口（与 manifest.exports 严格一致）。 */
export interface SchedulerApi {
  listJobs(input?: SchedulerListQuery): SchedulerListResult;    /** 列出全部或筛选后的定时任务规则 */
  getJob(id: string): ScheduledJob | undefined;                 /** 按编号读取单条定时任务规则 */
  createJob(input: SchedulerCreateInput): ScheduledJob;         /** 新建一条定时扫描任务规则 */
  updateJob(input: SchedulerUpdateInput): ScheduledJob;         /** 局部更新定时任务字段或启停状态 */
  deleteJob(id: string): SchedulerDeleteResult;                 /** 删除指定定时任务规则 */
  triggerJobNow(jobId: string): SchedulerTriggerResult;         /** 立即触发指定任务拉起后台 work 会话 */
  scanDueJobs(nowMs?: number): SchedulerScanResult;             /** 执行一次到期任务扫描并触发到期规则 */
}

/** 工作区专属外部会话 API 配置（存储在 workspaces.ext_json，与 Bot 完全解耦）。 */
export interface WorkspaceApiConfig {
  readonly model?: string;            /** 可选工作区直连默认模型（缺省回退全局 default_model） */
  readonly decisionModel?: string;    /** 可选工作区质检决策模型（缺省回退全局 decision_model/default_model） */
  readonly systemPrompt?: string;     /** 可选工作区外部客服专属系统提示词 */
  readonly maxSteps?: number;         /** 可选单轮外部推理最大步数上限（2~16） */
}

/** 更新工作区 API 配置单对象入参。 */
export interface UpdateWorkspaceApiConfigInput {
  readonly workspaceId: string;              /** 目标工作区 ID */
  readonly apiConfig: WorkspaceApiConfig;    /** 要写入或更新的工作区 API 配置 */
}

/** 持久化工作区记录（workspaces 表映射，仅存相对 <dataDir>/workspaces/ 的安全相对路径）。 */
export interface WorkspaceRecord {
  readonly id: string;                        /** 工作区安全短标识（^[A-Za-z0-9_-]{1,48}$） */
  readonly name: string;                      /** 工作区中文显示名称 */
  readonly rootRelPath: string;               /** 相对 <dataDir>/workspaces/ 的安全相对路径 */
  readonly description: string;               /** 工作区说明文本 */
  readonly defaultBotId: string;              /** 默认关联机器人 ID（可为空串） */
  readonly apiConfig?: WorkspaceApiConfig;    /** 可选工作区外部会话 API 配置 */
  readonly createdAt: number;                 /** 创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 最近更新毫秒时间戳 */
}

/** 含关联会话活跃度聚合统计的工作区摘要。 */
export interface WorkspaceSummary extends WorkspaceRecord {
  readonly sessionCount: number;    /** 关联会话总数量 */
  readonly runningCount: number;    /** 当前运行中会话数量 */
  readonly lastActiveAt: number;    /** 最近活跃会话毫秒时间戳（无会话为 0） */
}

/** 工作区内安全目录/文件列表条目（零宿主机绝对路径）。 */
export interface WorkspaceFileEntry {
  readonly name: string;             /** 目录或文件基名称 */
  readonly relPath: string;          /** 相对工作区根目录的正斜杠路径 */
  readonly kind: 'dir' | 'file';     /** 条目类型（目录或普通文件） */
  readonly size: number;             /** 字节大小（目录固定为 0） */
  readonly updatedAt: number;        /** 最近修改毫秒时间戳 */
}

/** 列出工作区相对文件/目录清单的返回结构。 */
export interface WorkspaceFilesResult {
  readonly workspaceId: string;                        /** 目标工作区 ID */
  readonly path: string;                               /** 归一化相对子路径（根目录为 .） */
  readonly entries: readonly WorkspaceFileEntry[];     /** 过滤敏感条目后的安全条目列表 */
  readonly truncated: boolean;                         /** 是否达到条目数上限而被截断 */
}

/** 创建新工作区单对象入参。 */
export interface CreateWorkspaceInput {
  readonly id: string;               /** 工作区安全短标识（防穿越校验） */
  readonly name?: string;            /** 可选中文显示名称（缺省回退 id） */
  readonly description?: string;     /** 可选工作区说明 */
  readonly defaultBotId?: string;    /** 可选默认机器人 ID */
}

/** 查询工作区文件列表单对象入参。 */
export interface WorkspaceFilesQuery {
  readonly workspaceId: string;    /** 目标工作区 ID */
  readonly subPath?: string;       /** 可选工作区内相对子路径（默认根目录 .） */
}

/** 在工作区内新建根会话或分叉子会话单对象入参。 */
export interface WorkspaceSessionInput {
  readonly subjectId?: string;                 /** 已验证的受邀主体 */
  readonly workspaceId: string;                /** 目标工作区 ID */
  readonly text: string;                       /** 首条指令正文（必填非空） */
  readonly botId?: string;                     /** 可选指定机器人 ID 或名称 */
  readonly model?: string;                     /** 可选指定模型标识 */
  readonly kind?: string;                      /** 可选会话类型（front / work） */
  readonly forkFromSessionId?: string;         /** 可选分叉来源 20 位会话编号（须同工作区） */
  readonly sender?: string;                    /** 可选发起者标识 */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选模型思考强度档位 */
  readonly entryTrace?: EntryTraceSnapshot;    /** 可选入站入口与调用链追踪快照 */
}

/** 工作区内新建或分叉会话成功回执摘要。 */
export interface WorkspaceSessionStartResult {
  readonly workspaceId: string;                /** 所属工作区 ID */
  readonly sessionId: string;                  /** 新创建的 20 位会话编号 */
  readonly kind: string;                       /** 会话类型（front / work） */
  readonly botId: string;                      /** 解析后的执行机器人 ID */
  readonly botName: string;                    /** 执行机器人展示名称 */
  readonly model: string;                      /** 生效模型标识 */
  readonly thinkingEffort: ThinkingEffort;     /** 生效的模型思考强度档位 */
  readonly forkFromSessionId?: string;         /** 分叉来源 20 位会话编号（根会话省略） */
  readonly state: SessionState;                /** 当前运行状态 */
  readonly createdAt: number;                  /** 创建毫秒时间戳 */
}

/** 查询工作区树形会话地图单对象入参。 */
export interface WorkspaceSessionMapQuery {
  readonly workspaceId: string;          /** 目标工作区 ID */
  readonly limit?: number;               /** 可选返回节点数上限（默认 200） */
  readonly includeArchived?: boolean;    /** 可选是否包含已归档隐藏会话（默认 false） */
}

/** 工作区树形会话地图快照返回结构。 */
export interface WorkspaceSessionMapResult {
  readonly ok: boolean;                                  /** 接口成功标记 */
  readonly workspaceId: string;                          /** 所属工作区 ID */
  readonly count: number;                                /** 节点总数 */
  readonly archivedCount: number;                        /** 该工作区内已归档隐藏会话总数 */
  readonly nodes: readonly Record<string, unknown>[];    /** 会话节点列表（含多 Bot 归属与分叉血缘） */
  readonly edges: readonly Record<string, unknown>[];    /** 图谱边集合（fork / sequence） */
  readonly generatedAt: number;                          /** 快照生成毫秒时间戳 */
}

/** Workspaces 服务对外暴露的白名单接口（与 manifest.exports 严格一致）。 */
export interface WorkspacesApi {
  listWorkspaces(): Promise<WorkspaceSummary[]>;                                                  /** 列出工作区及统计 */
  hasWorkspace(workspaceId: string): boolean;                                                     /** O(1) 检查工作区是否存在 */
  getWorkspace(workspaceId: string): WorkspaceRecord | undefined;                                 /** O(1) 读取单条工作区配置 */
  updateWorkspaceApiConfig(input: UpdateWorkspaceApiConfigInput): WorkspaceRecord;                /** 更新工作区 API 配置 */
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceSummary>;                        /** 安全创建工作区 */
  listWorkspaceFiles(input: WorkspaceFilesQuery): Promise<WorkspaceFilesResult>;                  /** 列出相对安全文件 */
  startOrForkSession(input: WorkspaceSessionInput): Promise<WorkspaceSessionStartResult>;         /** 发起或分叉会话 */
  buildWorkspaceSessionMap(input: WorkspaceSessionMapQuery): Promise<WorkspaceSessionMapResult>;  /** 组装工作区地图 */
}
