/**
 * 积木 AI 前端核心强类型契约定义（聚合导航、健康鉴权、机器人、定时任务、飞书、会话、轨迹与聊天流）。
 * 1. 协议对称：与后端 `src/types/` 严格对称，覆盖全站基础业务数据结构与请求/响应契约。
 * 2. 分层约束：本模块零外部依赖，供 `DomainTypes.ts` 及全站 `core/`、`utils/`、`stores/`、`shared/`、`plugins/`、`mobile/` 单向引用。
 */

//==========================================================
// 1. 全局枚举、健康探针、伴生程序与鉴权偏好契约
//==========================================================

/** 前端主导航、移动端导航、主题、会话状态、日志视图与思考强度联合枚举。 */
export type ActiveNavTab = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree' | 'settings';
export type MobileNavId = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree';
export type ThemeMode = 'dark-tech' | 'light';
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';
export type SessionLogViewMode = 'timeline' | 'matrix' | 'readable' | 'raw';
export type ThinkingEffort = 'default' | 'none' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ChatStreamRole = 'user' | 'assistant' | 'toolResult' | 'running-turn';
export type ClientLogTag = 'ACTION' | 'HTTP' | 'INFO' | 'WARN' | 'ERROR';

/** 后端能力门控开关映射表。 */
export interface ConsoleCapabilities {
  readonly bots: boolean;       /** 是否启用机器人对话视图 */
  readonly workspace: boolean;  /** 是否启用工作区视图 */
  readonly checklist?: boolean; /** 是否启用工作清单工作台 */
  readonly modelTree?: boolean; /** 是否启用独立可插拔模型树视图 */
  readonly settings: boolean;   /** 是否启用系统设置中心 */
  readonly guide: boolean;      /** 是否启用交互式新手引导 */
  readonly theme: boolean;      /** 是否启用主题一键切换 */
}

/** GET ./api/health 返回的服务运行态与路径摘要。 */
export interface HealthInfo {
  readonly ok: boolean;                      /** 后端服务健康状态 */
  readonly project: string;                  /** 项目标识名称 */
  readonly engine: string;                   /** 底层 HTTP 服务引擎名称 */
  readonly sourceDir: string;                /** 后端源码根目录名称 */
  readonly dataDirName: string;              /** 当前运行时数据目录名称 */
  readonly port: number;                     /** 当前实际监听端口号 */
  readonly version: string;                  /** 内核语义化版本号 */
  readonly dbPath: string;                   /** SQLite 主库相对或展示路径 */
  readonly logDir: string;                   /** 日志根目录展示路径 */
  readonly busLogFile: string;               /** 当日总线总日志文件路径 */
  readonly webLogFile: string;               /** 当日前端竖线日志文件路径 */
  readonly plugins: readonly string[];       /** 当前在线后端插件名列表 */
  readonly enabledNavs: readonly string[];   /** 后端下发的可见导航菜单列表 */
  readonly capabilities: ConsoleCapabilities; /** 功能门控布尔开关对象 */
  readonly sourceAvailable?: boolean;        /** 本地源码目录是否存在且允许 VSCode 跳转 */
}

/** GET ./api/programs 返回的伴生程序运行态摘要条目。 */
export interface ProgramStatusItem {
  readonly id: string;       /** 伴生程序唯一标识 */
  readonly name: string;     /** 伴生程序展示名称 */
  readonly port: number;     /** 监听端口号 */
  readonly online: boolean;  /** 当前是否在线可用 */
  readonly version?: string; /** 可选语义化版本号 */
  readonly summary?: string; /** 可选状态摘要或说明文本 */
}

/** GET ./api/d3runtime/status 返回的第三方离线运行时条目。 */
export type D3RuntimeId = 'docparse' | 'voice-asr' | 'python' | 'mineru' | 'strata' | 'rust';
export type D3NetworkRegion = 'cn' | 'global';
export interface D3RuntimeItem {
  readonly id: D3RuntimeId;                                     /** 运行时唯一标识 */
  readonly title: string;                                       /** 中文展示名称 */
  readonly category: string;                                    /** 能力分类 */
  readonly summary: string;                                     /** 一句话用途说明 */
  readonly approxSizeMb: number;                                /** 预估体积（MB） */
  readonly relDir: string;                                      /** 相对数据目录（d3runtime/<id>） */
  readonly ready: boolean;                                      /** 是否已就绪可用 */
  readonly state: 'not_installed' | 'downloading' | 'ready' | 'error';  /** 当前生命周期状态 */
  readonly progress: number;                                    /** 下载/安装进度（0~100） */
  readonly downloadedBytes: number;                             /** 已下载字节数 */
  readonly totalBytes: number;                                  /** 预计总字节数 */
  readonly region: D3NetworkRegion;                             /** 最近下载线路 */
  readonly message: string;                                     /** 状态或错误说明 */
}

/** PATCH ./api/settings/dev 更新本地开发映射入参与响应。 */
export interface UpdateDevSettingsInput {
  readonly sourceDir?: string;  /** 本地源码根目录路径 */
  readonly editorPath?: string; /** 本地编辑器命令或路径 */
}
export interface UpdateDevSettingsResult {
  readonly ok: boolean;                        /** 请求成功标记 */
  readonly sourceAvailable?: boolean;          /** 更新后源码映射是否可用 */
  readonly settings?: Record<string, unknown>; /** 更新后的脱敏服务端配置快照 */
}

/** GET ./api/auth/me 返回的当前登录用户摘要与认证响应。 */
export interface AuthUserInfo {
  readonly id: string;          /** 用户唯一标识 */
  readonly username: string;    /** 登录用户名 */
  readonly displayName: string; /** 界面展示昵称 */
  readonly role: string;        /** 权限角色标识 */
  readonly status: string;      /** 账号启用状态 */
}
export interface AuthMeResponse {
  readonly ok: boolean;            /** 请求成功标记 */
  readonly authenticated: boolean; /** 当前会话是否已完成鉴权 */
  readonly role: string;           /** 当前生效角色标识 */
  readonly isLocal: boolean;       /** 是否为本机回环请求 */
  readonly user: AuthUserInfo;     /** 当前登录用户详情 */
}

//==========================================================
// 2. 机器人配置、定时巡检任务与飞书渠道状态契约
//==========================================================

/** 机器人外置出站 Webhook 通知配置项与飞书应用脱敏摘要。 */
export interface BotWebhookConfig {
  readonly id: string;      /** Webhook 条目唯一标识符 */
  readonly name: string;    /** Webhook 中文显示名称 */
  readonly url: string;     /** Webhook 目标回调地址 */
  readonly enabled: boolean; /** 当前 Webhook 是否启用 */
  readonly proxy?: string;  /** 可选 HTTP 出网代理地址 */
  readonly token?: string;  /** 可选 Bearer 鉴权令牌 */
}
export interface BotFeishuBinding {
  readonly enabled: boolean;    /** 飞书应用渠道是否启用 */
  readonly appIdMasked: string; /** 脱敏处理后的飞书 App ID */
}

/** GET ./api/bots 返回的机器人配置摘要。 */
export interface BotProfile {
  readonly id: string;                              /** 机器人配置唯一 ID */
  readonly name: string;                            /** 机器人中文显示名称 */
  readonly model: string;                           /** 默认绑定模型标识 */
  readonly workspace: string;                       /** 默认绑定工作区名称 */
  readonly systemPrompt?: string;                   /** 机器人专属系统提示词文本 */
  readonly relayWorker?: string;                    /** 绑定的外置中继 Worker 名称 */
  readonly parentBotId?: string;                    /** 可选直属父级机器人 ID（支持最多三层：通道 → 好友 → 飞书群） */
  readonly sharedMemberBotIds?: readonly string[];  /** 群节点可选共同参与好友机器人 ID 列表（供好友端聚合可见） */
  readonly avatar?: string;                         /** 可选自定义头像地址（如 ./avatars/qbot-commander.gif） */
  readonly webhooks?: readonly BotWebhookConfig[];  /** 绑定的出站 Webhook 配置清单 */
  readonly feishuOpenIds?: readonly string[];       /** 纳管的飞书 OpenID / 群 ChatID 列表 */
  readonly feishu?: BotFeishuBinding;               /** 绑定的飞书应用脱敏状态摘要 */
  readonly promptDir?: string;                      /** 生效提示词存储相对目录 */
  readonly promptFiles?: readonly string[];         /** 该机器人当前生效的提示词相对路径列表 */
  readonly lastMessageAt?: number;                  /** 最近一条消息毫秒时间戳 */
  readonly lastMessagePreview?: string;             /** 最近一条消息简短预览正文 */
}

/** PATCH ./api/bots/:botId 局部修改机器人配置入参与响应。 */
export interface PatchBotConfigInput {
  readonly botId: string;                          /** 目标机器人配置唯一 ID */
  readonly name?: string;                          /** 可选新显示名称 */
  readonly model?: string;                         /** 可选新默认模型标识 */
  readonly workspace?: string;                     /** 可选新默认工作区 ID */
  readonly systemPrompt?: string;                  /** 可选新系统提示词正文 */
  readonly relayWorker?: string;                   /** 可选外置中继 Worker 名称 */
  readonly parentBotId?: string;                   /** 可选直属父级机器人 ID（空串解绑） */
  readonly sharedMemberBotIds?: readonly string[]; /** 可选共同参与好友机器人 ID 列表 */
  readonly avatar?: string;                        /** 可选自定义头像地址（空串恢复默认） */
  readonly webhooks?: readonly BotWebhookConfig[]; /** 可选外置 Webhook 配置清单 */
  readonly feishuOpenIds?: readonly string[];      /** 可选纳管的飞书 OpenID 列表 */
}
export interface PatchBotConfigResult<TBot> {
  readonly ok: boolean; /** 请求成功标记 */
  readonly bot: TBot;   /** 更新并热重载生效后的最新机器人配置 */
}

/** 后台定时扫描任务数据结构与 CRUD 入参/响应契约。 */
export interface ScheduledJob {
  readonly id: string;                   /** 20 位毫秒有序定时任务唯一编号 */
  readonly name: string;                 /** 定时任务名称 */
  readonly intervalMinutes: number;      /** 执行间隔分钟数（整数，最小 1） */
  readonly prompt: string;               /** 每次到点触发发送的指令正文 */
  readonly workspaceId: string;          /** 归属工作区编号 */
  readonly botId: string;                /** 归属机器人编号 */
  readonly model: string;                /** 可选覆盖模型标识 */
  readonly createdFromSessionId: string; /** 创建来源会话编号 */
  readonly enabled: boolean;             /** 当前启停状态 */
  readonly lastRunAt: number | null;     /** 上次触发毫秒时间戳 */
  readonly lastSessionId: string;        /** 最近一次触发创建的后台会话编号 */
  readonly createdAt: number;            /** 创建毫秒时间戳 */
  readonly updatedAt: number;            /** 最近更新毫秒时间戳 */
}
export interface SchedulerListQuery {
  readonly enabled?: boolean;    /** 可选启停过滤条件 */
  readonly workspaceId?: string; /** 可选归属工作区筛选 */
  readonly silent?: boolean;     /** 是否静默输出 HTTP 日志 */
}
export interface SchedulerCreateInput {
  readonly name: string;                  /** 定时任务名称 */
  readonly intervalMinutes: number;       /** 执行间隔分钟数 */
  readonly prompt: string;                /** 每次触发执行的提示词指令 */
  readonly workspaceId?: string;          /** 可选绑定工作区编号 */
  readonly botId?: string;                /** 可选绑定机器人编号 */
  readonly model?: string;                /** 可选覆盖模型标识 */
  readonly createdFromSessionId?: string; /** 可选创建来源会话编号 */
  readonly enabled?: boolean;             /** 可选初始启用状态 */
}
export interface SchedulerUpdateInput {
  readonly id: string;               /** 目标定时任务 20 位编号 */
  readonly name?: string;            /** 可选新任务名称 */
  readonly intervalMinutes?: number; /** 可选新执行间隔分钟数 */
  readonly prompt?: string;          /** 可选新指令正文 */
  readonly workspaceId?: string;     /** 可选新归属工作区编号 */
  readonly botId?: string;           /** 可选新归属机器人编号 */
  readonly model?: string;           /** 可选新覆盖模型标识 */
  readonly enabled?: boolean;        /** 可选新启停状态开关 */
}
export interface SchedulerDeleteResult {
  readonly ok: boolean;      /** 请求成功标记 */
  readonly deleted: boolean; /** 删除确认标记 */
  readonly id: string;       /** 已删除任务编号 */
}
export interface SchedulerTriggerResult {
  readonly ok: boolean;          /** 触发成功标记 */
  readonly jobId: string;        /** 定时任务编号 */
  readonly sessionId: string;    /** 本次触发拉起的后台会话编号 */
  readonly workspaceId: string;  /** 后台会话实际归属工作区编号 */
  readonly botId: string;        /** 后台会话生效机器人编号 */
  readonly model: string;        /** 后台会话生效模型标识 */
  readonly triggeredAt: number;  /** 本次触发毫秒时间戳 */
  readonly job: ScheduledJob;    /** 更新后的最新任务快照 */
}

/** GET ./api/feishu/status 单应用状态与总响应快照。 */
export interface FeishuAppStatus {
  readonly appIdPrefix: string;    /** 脱敏后的飞书 App ID 前缀 */
  readonly botId: string;          /** 绑定的目标机器人 ID */
  readonly enabled: boolean;       /** 当前应用是否启用 */
  readonly connected: boolean;     /** 长连接是否在线 */
  readonly sdkState?: string;      /** SDK 实时连接生命周期状态 */
  readonly lastEventAt: number;    /** 最近一次收到飞书事件毫秒时间戳 */
  readonly processedCount: number; /** 累计处理消息条数 */
  readonly reconnectCount: number; /** 累计重连次数 */
  readonly lastError: string;      /** 最近一次脱敏后的连接错误摘要 */
}
export interface FeishuStatusSnapshot {
  readonly ok: boolean;                     /** 接口成功标记 */
  readonly enabled: boolean;                /** 飞书渠道总开关是否启用 */
  readonly pingTimeoutSec?: number;         /** 心跳超时秒数 */
  readonly apps: readonly FeishuAppStatus[]; /** 各飞书应用运行态快照列表 */
}

//==========================================================
// 3. 模型目录、工具调用、会话详情与连续聊天流契约
//==========================================================

/** GET ./api/models 与 GET ./api/tools 返回的模型与工具目录条目。 */
export interface ModelOptionItem {
  readonly id: string;                          /** 完整模型标识（provider/model） */
  readonly provider: string;                    /** 所属供应商唯一 ID */
  readonly model: string;                       /** 上游纯模型名称 */
  readonly api: string;                         /** 上游协议类型标识 */
  readonly reasoningLevels?: readonly string[]; /** 模型真实支持的思考强度档位列表 */
  readonly defaultReasoningLevel?: string;      /** 后端推荐的默认思考强度档位 */
}
export interface ToolCatalogEntry {
  readonly name: string;                    /** 工具唯一名称 */
  readonly description: string;             /** 工具功能中文说明 */
  readonly sessionKinds: readonly string[]; /** 允许调用该工具的会话类型列表 */
  readonly owner: string;                   /** 工具归属注册模块名 */
}

/** 单次工具调用、会话消息、会话摘要与详情契约。 */
export interface ToolCallItem {
  readonly id: string;                         /** 工具调用唯一标识 */
  readonly name: string;                       /** 目标工具名称 */
  readonly arguments: Record<string, unknown>; /** 结构化工具入参字典 */
}
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult'; /** 发送方角色 */
  readonly text: string;                              /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCallItem[];       /** 助手发起的工具调用数组 */
  readonly toolCallId?: string;                       /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                         /** 工具执行是否失败 */
  readonly thinkingEffort?: ThinkingEffort;           /** 本轮消息关联的思考强度档位 */
  readonly timestamp: number;                         /** 消息写入毫秒时间戳 */
}
export interface SessionSummary {
  readonly id: string;                        /** 20 位时间有序会话主键 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly botName: string;                   /** 归属机器人展示名称 */
  readonly originBotId?: string;              /** 最初发起会话的来源机器人 ID */
  readonly currentBotId?: string;             /** 当前正在处理会话的机器人 ID */
  readonly handledBotIds?: readonly string[]; /** 历史参与处理过的机器人 ID 列表 */
  readonly workspace: string;                 /** 绑定工作区名称 */
  readonly kind: string;                      /** 会话类型标识（front / work） */
  readonly channel: string;                   /** 入站渠道标识 */
  readonly model: string;                     /** 当前或最近使用的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;   /** 当前或最近使用的思考强度档位 */
  readonly state: SessionState;               /** 当前会话运行状态 */
  readonly steps: number;                     /** 累计推理步数 */
  readonly reply: string;                     /** 最近一轮回复摘要文本 */
  readonly meta: Record<string, unknown>;     /** 会话扩展元数据字典 */
  readonly title?: string;                    /** 会话简短展示标题 */
  readonly titleSource?: 'auto' | 'manual';   /** 会话标题来源 */
  readonly archived?: boolean;                /** 会话是否已归档隐藏 */
  readonly archivedAt?: number;               /** 会话归档毫秒时间戳 */
  readonly createdAt: number;                 /** 会话创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 会话最近更新毫秒时间戳 */
}
export interface SessionDetail extends SessionSummary {
  readonly transcript: readonly SessionMessage[]; /** 按时间序排列的历史多轮消息轨迹 */
}

/** GET ./api/bots/:botId/messages 返回的连续聊天流单条消息记录。 */
export interface BotChatMessage {
  readonly id: string;                                         /** 20 位时间有序聊天消息 ID */
  readonly botId: string;                                      /** 所属机器人 ID */
  readonly sessionId: string;                                  /** 关联执行的 20 位并发会话 ID */
  readonly sender: string;                                     /** 发言人标识 */
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system'; /** 消息角色类别 */
  readonly channel: string;                                    /** 来源渠道 */
  readonly content: string;                                    /** 消息正文内容 */
  readonly createdAt: number;                                  /** 消息写入毫秒时间戳 */
  readonly toolCalls?: readonly ToolCallItem[];                /** 可选助手工具调用数组 */
  readonly toolCallId?: string;                                /** 可选工具结果关联 ID */
  readonly isError?: boolean;                                  /** 可选工具执行是否报错 */
  readonly sessionState?: SessionState;                        /** 关联并发会话当前状态 */
  readonly sessionSteps?: number;                              /** 关联并发会话累计推理步数 */
  readonly sessionModel?: string;                              /** 关联并发会话实际模型标识 */
  readonly thinkingEffort?: ThinkingEffort;                    /** 关联会话实际生效的思考强度档位 */
}

/** 异步发消息、多轮续聊、停止会话与局部更新会话契约。 */
export interface SendMessageAsyncResult {
  readonly ok: boolean;                     /** 异步受理是否成功 */
  readonly accepted: boolean;               /** 已进入后台执行标志 */
  readonly merged?: boolean;                /** 是否已并入同批次尾条会话 */
  readonly mergedInto?: string;             /** 合并目标 20 位会话编号 */
  readonly mergedCount?: number;            /** 同批次合并消息总数 */
  readonly mergedIndex?: number;            /** 当前消息在合并批次中的序号 */
  readonly sessionId: string;               /** 所属 20 位会话编号 */
  readonly botId: string;                   /** 实际受理机器人 ID */
  readonly botName: string;                 /** 实际受理机器人展示名称 */
  readonly model?: string;                  /** 实际绑定的模型标识 */
  readonly thinkingEffort?: ThinkingEffort; /** 实际生效的思考强度档位 */
  readonly forkFromSessionId?: string;      /** 可选分叉来源会话编号 */
  readonly status: SessionState | 'merged'; /** 初始执行状态或已并入状态 */
  readonly messageId?: string;              /** 服务端分配的消息编号 */
}
export interface AppendSessionMessageInput {
  readonly sessionId: string;               /** 目标已有 20 位会话编号 */
  readonly text: string;                    /** 本轮追加的用户消息正文 */
  readonly model?: string;                  /** 可选覆盖本轮推理使用的模型标识 */
  readonly thinkingEffort?: ThinkingEffort; /** 可选覆盖本轮推理使用的思考强度档位 */
  readonly botId?: string;                  /** 可选动态切换当前执行机器人 ID */
}
export interface AppendSessionMessageResult {
  readonly ok: boolean;                     /** 请求受理是否成功 */
  readonly sessionId: string;               /** 续聊的目标 20 位会话编号 */
  readonly state: SessionState;             /** 触发异步运行后的当前会话状态 */
  readonly model: string;                   /** 本轮实际生效的模型标识 */
  readonly thinkingEffort?: ThinkingEffort; /** 本轮实际生效的思考强度档位 */
  readonly botId: string;                   /** 本轮实际负责执行的机器人 ID */
}
export interface StopSessionResult {
  readonly ok: boolean;         /** 请求是否成功 */
  readonly sessionId: string;   /** 目标会话编号 */
  readonly stopped: boolean;    /** 是否实际触发中止 */
  readonly state: SessionState; /** 停止后的最新会话状态 */
}
export interface PatchSessionInput {
  readonly sessionId: string;  /** 目标 20 位会话编号 */
  readonly archived?: boolean; /** 可选归档状态开关 */
  readonly title?: string;     /** 可选更新后的简短标题文本 */
}
export interface PatchSessionResult {
  readonly ok: boolean;                    /** 请求是否成功 */
  readonly sessionId: string;              /** 目标 20 位会话编号 */
  readonly archived: boolean;              /** 最新归档隐藏标记 */
  readonly archivedAt?: number;            /** 最新归档毫秒时间戳 */
  readonly title: string;                  /** 最新会话简短标题 */
  readonly titleSource: 'auto' | 'manual'; /** 最新标题来源 */
}

//==========================================================
// 4. 结构化执行轨迹、审计文档与前端运行态契约
//==========================================================

/** 结构化执行轨迹载荷引用、7 类精简模板与 N 层调用树步骤契约。 */
export interface TracePayloadRef {
  readonly date: string;    /** 日期子目录（YYYYMMDD） */
  readonly file: string;    /** 快照 JSON 文件名 */
  readonly relPath: string; /** 日志中的相对路径文本 */
}
export interface TraceEntryTemplate {
  readonly type?: 'entry';      /** 模板类型标识 */
  readonly kind?: 'entry';      /** 兼容可选 kind 别名 */
  readonly api: string;         /** 入口 HTTP API 或渠道标识 */
  readonly message: string;     /** 发送的原始消息正文 */
  readonly botId: string;       /** 目标受理机器人 ID */
  readonly model: string;       /** 目标或解析后的模型标识 */
  readonly workspaceId: string; /** 归属工作区 ID */
}
export interface TraceStateChangeTemplate {
  readonly type?: 'state_change'; /** 模板类型标识 */
  readonly kind?: 'state_change'; /** 兼容可选 kind 别名 */
  readonly fromState: string;     /** 变更前会话状态 */
  readonly toState: string;       /** 变更后新会话状态 */
  readonly steps: number;         /** 当前累计推理步数 */
  readonly model: string;         /** 当前绑定模型标识 */
}
export interface TraceMessageTemplate {
  readonly type?: 'message'; /** 模板类型标识 */
  readonly kind?: 'message'; /** 兼容可选 kind 别名 */
  readonly role: string;     /** 消息角色 */
  readonly preview: string;  /** 裁剪后的消息正文预览 */
}
export interface TraceToolsListTemplate {
  readonly type?: 'tools_list';     /** 模板类型标识 */
  readonly kind?: 'tools_list';     /** 兼容可选 kind 别名 */
  readonly count: number;           /** 可用工具总数量 */
  readonly tools: readonly string[]; /** 可用工具唯一名称列表 */
}
export interface TraceToolExecTemplate {
  readonly type?: 'tool_exec';   /** 模板类型标识 */
  readonly kind?: 'tool_exec';   /** 兼容可选 kind 别名 */
  readonly toolName: string;     /** 执行的目标工具名称 */
  readonly argsPreview: string;  /** 工具入参精简摘要 */
  readonly resultPreview: string; /** 工具执行返回精简摘要 */
  readonly isError: boolean;     /** 工具执行是否发生报错 */
}
export interface TracePromptSegmentItem {
  readonly order: number; /** 注入顺序编号（1 起） */
  readonly name: string;  /** 提示词段中文名称 */
  readonly path: string;  /** 提示词相对文件路径 */
  readonly chars: number; /** 该段提示词字符数 */
}
export interface TracePromptInjectTemplate {
  readonly type?: 'prompt_inject';                    /** 模板类型标识 */
  readonly kind?: 'prompt_inject';                    /** 兼容可选 kind 别名 */
  readonly promptDir: string;                         /** 生效提示词根目录 */
  readonly segments: readonly TracePromptSegmentItem[]; /** 按顺序注入的各段提示词列表 */
}
export interface TraceModelCallTemplate {
  readonly type?: 'model_call';  /** 模板类型标识 */
  readonly kind?: 'model_call';  /** 兼容可选 kind 别名 */
  readonly model: string;        /** 调用的模型标识 */
  readonly messageCount: number; /** 携带的上下文消息条数 */
}
export type TraceStepTemplate =
  | TraceEntryTemplate | TraceStateChangeTemplate | TraceMessageTemplate | TraceToolsListTemplate
  | TraceToolExecTemplate | TracePromptInjectTemplate | TraceModelCallTemplate;

export interface StructuredTraceStep {
  readonly seq: number;                       /** 递增步骤序号 */
  readonly spanId: string;                    /** 当前调用跨度唯一 ID */
  readonly parentSpanId?: string | null;      /** 父级调用跨度 ID */
  readonly depth: number;                     /** 调用树嵌套深度 */
  readonly time: string;                      /** 触发时刻文本 */
  readonly kind: string;                      /** 节点日志类别 */
  readonly from: string;                      /** 发起调用的插件或来源标识 */
  readonly target: string;                    /** 目标函数、插件方法或事件名称 */
  readonly source: string;                    /** 相对 src/ 的源码文件与行号位置 */
  readonly reason: string;                    /** 中文业务原因说明 */
  readonly durationMs?: number | string;      /** 可选执行耗时 */
  readonly summary?: string;                  /** 可选补充返回值或执行摘要文本 */
  readonly payloadRef?: string | TracePayloadRef; /** 可选脱敏 JSON 载荷路径或结构引用 */
  readonly template?: TraceStepTemplate;      /** 可选预设精简展示模板数据 */
}

/** 会话执行轨迹日志、可读审计 Markdown 与提示词大文件响应契约。 */
export interface SessionLogResponse {
  readonly ok: boolean;                                 /** 请求成功标记 */
  readonly sessionId: string;                           /** 目标 20 位会话编号 */
  readonly logPath: string;                             /** 服务端切片日志相对路径 */
  readonly lines: readonly string[];                    /** 按行切分的竖线日志条目列表 */
  readonly treeSteps?: readonly StructuredTraceStep[];  /** 可选 N 层结构化树形调用轨迹步骤 */
}
export interface SessionPromptSnapshotItem {
  readonly step: number;      /** 所属推理步骤序号 */
  readonly relPath: string;   /** 提示词快照文件相对数据根路径 */
  readonly charCount: number; /** 系统提示词正文字符数量 */
  readonly content: string;   /** 完整注入的系统提示词正文文本 */
}
export interface SessionReadableMdResponse {
  readonly ok: boolean;                                           /** 请求成功标记 */
  readonly sessionId: string;                                     /** 目标 20 位会话编号 */
  readonly relPath: string;                                       /** 审计 Markdown 文件相对路径 */
  readonly markdown: string;                                      /** 人类可读的会话审计 Markdown 全文 */
  readonly promptSnapshots: readonly SessionPromptSnapshotItem[]; /** 本轮注入的系统提示词快照清单 */
}
export interface SessionPromptArtifactResponse {
  readonly ok: boolean;       /** 请求成功标记 */
  readonly sessionId: string; /** 目标 20 位会话编号 */
  readonly file: string;      /** 目标相对文件路径 */
  readonly content: string;   /** 完整纯文本或 Markdown 正文 */
  readonly charCount: number; /** 正文字符数 */
}

/** 引用回复、工具执行配对、聊天流条目与并发运行中状态追踪契约。 */
export interface QuotedMessageRef {
  readonly id: string;          /** 被引用消息条目唯一 ID */
  readonly senderLabel: string; /** 发送者展示标签 */
  readonly preview: string;     /** 单行裁剪后的引用预览正文 */
}
export interface PairedToolExecution {
  readonly id: string;                         /** 工具调用唯一标识 */
  readonly name: string;                       /** 目标工具名称 */
  readonly arguments: Record<string, unknown>; /** 结构化工具入参字典 */
  readonly resultText?: string;                /** 匹配到的工具返回文本 */
  readonly hasResult: boolean;                 /** 是否已匹配到对应工具返回 */
  readonly isError: boolean;                   /** 工具执行是否失败 */
}
export interface ChatStreamEntry {
  readonly id: string;                                   /** Virtuoso 稳定行主键 */
  readonly sessionId: string;                            /** 归属 20 位会话编号 */
  readonly role: ChatStreamRole;                         /** 消息条目角色类型 */
  readonly text: string;                                 /** 正文或工具输出文本 */
  readonly timestamp: number;                            /** 写入毫秒时间戳 */
  readonly toolCalls?: readonly ToolCallItem[];          /** 助手发起的工具调用数组 */
  readonly pairedTools?: readonly PairedToolExecution[]; /** 已配对的工具执行清单 */
  readonly toolCallId?: string;                          /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                            /** 工具执行是否失败 */
  readonly replyToText?: string;                         /** 关联的用户原提问摘要 */
  readonly turnState?: SessionState;                     /** 归属回合实时运行状态 */
  readonly steps?: number;                               /** 归属回合累计推理步数 */
  readonly sessionModel?: string;                        /** 归属并发会话实际模型标识 */
  readonly thinkingEffort?: ThinkingEffort;              /** 归属会话实际思考强度档位 */
  readonly channel?: string;                             /** 来源渠道标识 */
  readonly sender?: string;                              /** 发言人标识 */
}
export interface RunningTurnMeta {
  readonly sessionId: string;                 /** 20 位会话编号 */
  readonly botId: string;                     /** 所属机器人 ID */
  readonly botName: string;                   /** 所属机器人展示名称 */
  readonly originBotId?: string;              /** 最初来源机器人 ID */
  readonly currentBotId?: string;             /** 当前正在处理的机器人 ID */
  readonly handledBotIds?: readonly string[]; /** 历史处理过的机器人 ID 列表 */
  readonly kind?: string;                     /** 会话类型标识 */
  readonly model?: string;                    /** 本轮实际运行的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;   /** 本轮实际运行的思考强度档位 */
  readonly state: SessionState;               /** 最新实时运行状态 */
  readonly steps: number;                     /** 累计推理步数 */
  readonly liveReplyPreview: string;          /** 轮询获取的最新回复预览 */
  readonly promptText: string;                /** 本轮触发提问的用户原文 */
  readonly entryId: string;                   /** 对应正在跑状态的 Virtuoso 行主键 */
  readonly baseTranscriptLen: number;         /** 发送前既有会话消息条数起点 */
  readonly startedAt: number;                 /** 发起毫秒时间戳 */
}

/** 前端偏好、竖线日志条目、新手引导步骤与附件上传契约。 */
export interface WebPreferences {
  readonly theme?: ThemeMode;                  /** 持久化的界面主题偏好 */
  readonly guideCompleted?: readonly string[]; /** 已完成的引导步骤 ID 列表 */
  readonly guideStepIndex?: number;            /** 最近停留的新手引导步下标 */
}
export interface ClientLogEntry {
  readonly ts: string;        /** 本地 HH:mm:ss.SSS 时钟文本 */
  readonly tag: ClientLogTag; /** 日志分类标签 */
  readonly from: string;      /** 发起模块或组件名 */
  readonly target: string;    /** 目标动作、方法或接口 */
  readonly reason: string;    /** 业务原因说明 */
  readonly detail: string;    /** 补充摘要细节 */
}
export interface GuideStepItem {
  readonly id: string;          /** 步骤唯一标识 */
  readonly title: string;       /** 步骤中文标题 */
  readonly summary: string;     /** 本步核心概念说明 */
  readonly actionHint: string;  /** 推荐操作指引 */
  readonly targetLabel: string; /** 关联操作按钮文案 */
}
export interface UploadedAttachment {
  readonly id: string;        /** 附件唯一标识 */
  readonly fileName: string;  /** 原始文件名称 */
  readonly mimeType: string;  /** 文件 MIME 类型 */
  readonly size: number;      /** 文件字节大小 */
  readonly isImage: boolean;  /** 是否属于可预览图片附件 */
  readonly url: string;       /** 相对访问路由 */
  readonly apiPath: string;   /** 服务端标准化接口路径 */
  readonly createdAt: number; /** 创建毫秒时间戳 */
}
