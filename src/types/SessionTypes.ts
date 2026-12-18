/**
 * 积木 AI 会话生命周期、排队消息、连发合并、持久化视图与统一渠道收件类型定义（v0.8.106）：
 * 1. 核心职责：定义会话状态机、工具调用与输出、内存会话契约（`SessionInstance`）、统一渠道收件入参、
 *    会话地图节点/边快照、归档/标题维护回执、机器人连续聊天流与可读审计文档类型；
 * 2. 上下游关系：从 `src/types/Types.ts` 拆出以保持单文件精炼，并由 `Types.ts` 全量重导出供全仓共享。
 */


// ======================================= 一、会话状态机、消息历史与单场会话实例契约 =======================================

/** 会话生命周期运行状态（空闲 / 运行中 / 已完成 / 已停止 / 异常失败 / 已归档）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';

/** 模型思考强度档位（default 交由模型能力或供应商默认，其余值按能力白名单显式覆盖）。 */
export type ThinkingEffort = 'default' | 'none' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** 模型单步请求执行的一次工具调用载荷。 */
export interface ToolCall {
  readonly id: string;                            /** 模型生成的工具调用 ID */
  readonly name: string;                          /** 目标工具名称 */
  readonly arguments: Record<string, unknown>;    /** 结构化工具入参对象 */
}

/** 单个工具执行后的统一产出结构（错误收敛为 isError，不拖垮主循环）。 */
export interface ToolOutcome {
  readonly stop?: string;    /** 工具关口要求主流程停止的原因 */
  text: string;              /** 工具执行输出或错误描述文本 */
  isError: boolean;          /** 工具执行是否失败 */
}

/** 会话内存与持久化共享的单条结构化消息记录。 */
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult';    /** 消息发送角色 */
  readonly text: string;                                 /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCall[];              /** 助手消息发起的工具调用列表 */
  readonly toolCallId?: string;                          /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                            /** 工具结果是否表示执行报错 */
  readonly timestamp: number;                            /** 消息写入毫秒时间戳 */
}

/** 待搬运进会话正式历史的用户或外部追加消息条目。 */
export interface QueuedAppendMessage {
  readonly role: 'user';         /** 消息发送角色（固定为用户/外部入站） */
  readonly content: string;      /** 消息正文内容 */
  readonly createdAt: number;    /** 入队毫秒时间戳 */
}

/** 向会话统一追加消息的入参结构。 */
export interface AppendMessageInput {
  readonly content: string;       /** 待追加的消息正文内容 */
  readonly createdAt?: number;    /** 可选写入毫秒时间戳（默认当前时间） */
}

/** 供各插件自由扩展会话元数据的键值容器。 */
export interface SessionMeta {
  thinkingEffort?: ThinkingEffort;    /** 可选模型思考强度档位 */
  [key: string]: unknown;             /** 插件自定义扩展键值对 */
}

/** 单场会话的核心状态行快照。 */
export interface SessionRow {
  readonly id: string;        /** 会话唯一 ID */
  readonly kind: string;      /** 会话类型（如 front / work） */
  model: string;              /** 当前绑定的模型标识 */
  state: SessionState;        /** 当前会话运行状态 */
  steps: number;              /** 已累计执行的模型推理步数 */
  reply: string;              /** 最近一轮最终回复或终止原因 */
  originBotId: string;        /** 来源机器人 ID（发起本会话的 Bot） */
  currentBotId: string;       /** 当前正在处理的机器人 ID */
  handledBotIds: string[];    /** 历史已处理过的机器人 ID 数组（去重保序） */
  archived?: boolean;         /** 可选会话归档隐藏标记（true 表示已归档隐藏） */
  meta: SessionMeta;          /** 插件自由扩展的键值数据 */
}

/** 从外部恢复会话状态的可选种子数据。 */
export interface SessionSeed {
  readonly state?: SessionState;                    /** 从历史恢复的初始状态 */
  readonly steps?: number;                          /** 已完成的累计步数 */
  readonly reply?: string;                          /** 历史最终回复文本 */
  readonly originBotId?: string;                    /** 历史来源机器人 ID */
  readonly currentBotId?: string;                   /** 历史当前处理机器人 ID */
  readonly handledBotIds?: readonly string[];       /** 历史已处理机器人 ID 列表 */
  readonly title?: string;                          /** 可选历史会话目的标题 */
  readonly titleSource?: 'auto' | 'manual';         /** 可选历史标题来源 */
  readonly archived?: boolean;                      /** 可选历史归档隐藏标记 */
  readonly archivedAt?: number;                     /** 可选历史归档隐藏时间戳 */
  readonly thinkingEffort?: ThinkingEffort;         /** 可选历史模型思考强度档位 */
  readonly messages?: readonly SessionMessage[];    /** 历史消息轨迹切片 */
  readonly meta?: Record<string, unknown>;          /** 历史插件扩展元数据快照 */
}

/** 入站请求真实入口与函数调用链追踪快照（用于补全单会话切片日志第 0 步）。 */
export interface EntryTraceSnapshot {
  readonly channel: string;                 /** 入站渠道标识（如 web / workspace / feishu） */
  readonly endpoint: string;                /** 真实入口端点（如 POST /api/message/async） */
  readonly handler: string;                 /** 首跳路由或事件处理函数名称 */
  readonly sourceLocation: string;          /** 相对 src/ 的精确源码文件与行号 */
  readonly callChain: readonly string[];    /** 到达会话创建前经过的有序函数调用链 */
}

/** 创建新会话或从历史种子恢复会话的可选参数。 */
export interface CreateSessionOptions {
  readonly id?: string;                          /** 指定会话 ID（省略则生成 20 位时间有序 ID） */
  readonly kind?: string;                        /** 会话类型（默认 front） */
  readonly model?: string;                       /** 覆盖使用的模型标识 */
  readonly originBotId?: string;                 /** 显式指定来源机器人 ID */
  readonly currentBotId?: string;                /** 显式指定当前处理机器人 ID */
  readonly handledBotIds?: readonly string[];    /** 显式指定历史处理机器人 ID 列表 */
  readonly thinkingEffort?: ThinkingEffort;      /** 可选模型思考强度档位 */
  readonly meta?: Record<string, unknown>;       /** 初始插件扩展元数据 */
  readonly seed?: SessionSeed;                   /** 从外部恢复会话状态的种子数据 */
  readonly entryTrace?: EntryTraceSnapshot;      /** 可选入站入口与调用链追踪快照 */
}

/** 写入会话扩展数据入参。 */
export interface SessionExtraDataInput {
  readonly key: string;       /** 扩展数据键名 */
  readonly value: unknown;    /** 可序列化的扩展数据 */
}

/** 切换会话当前处理机器人入参。 */
export interface SwitchCurrentBotInput {
  readonly botId: string;       /** 目标当前处理机器人 ID */
  readonly botName?: string;    /** 可选目标机器人展示名称 */
}

/** 向内存会话同步外置中继消息的单对象入参（仅更新内存快照，不重复触发持久化事件）。 */
export interface ExternalSessionMessageInput {
  readonly role: 'user' | 'assistant';    /** 外置消息角色（用户入站或助手回复） */
  readonly text: string;                  /** 外置消息正文内容 */
  readonly timestamp: number;             /** 外置消息落盘毫秒时间戳 */
  readonly state?: SessionState;          /** 可选同步更新的会话状态（助手回复默认 done） */
}

/** 筛选内存中活跃会话实例的可选条件（全部字段可选，省略表示返回全量缓存实例）。 */
export interface SessionInstanceFilter {
  readonly botId?: string;          /** 可选按机器人 ID 过滤 */
  readonly workspaceId?: string;    /** 可选按工作区 ID 过滤 */
  readonly state?: SessionState;    /** 可选按会话运行状态过滤 */
}

/** 已解析的下一次模型请求设置。 */
export interface TurnSettings {
  readonly bot?: SwitchCurrentBotInput;             /** 下一步处理机器人 */
  readonly model?: string;                          /** 下一步模型 */
  readonly thinkingEffort?: ThinkingEffort;         /** 下一步思考强度 */
  readonly executionMode?: 'auto' | 'approve';      /** 下一步执行权限 */
}


/** 单场会话对外暴露的运行接口契约。 */
export interface SessionInstance {
  readonly row: SessionRow;                                          /** 当前会话状态行快照 */
  readonly messages: SessionMessage[];                               /** 会话内存消息历史 */
  readonly appendMessages: QueuedAppendMessage[];                    /** 待搬运进正式历史的追加消息队列 */
  readonly runStartedAt: number;                                     /** 最近一次进入 running 的毫秒时间戳（从未运行为 0） */
  readonly hasActiveOrPendingRun: boolean;                           /** 是否正在执行、收尾或等待重跑 */
  waitSettled(): Promise<void>;                                      /** 等待已发起的任务退出 */
  queueTurnSettings(settings: TurnSettings): void;                   /** 在下一步接收消息时应用配置 */
  readonly loopRunning: boolean;                                     /** 内部主循环是否仍在执行中（仅在 finally 释放） */
  getWorkspaceId(): string;                                          /** 归一化读取当前会话生效的工作区编号 */
  applyExternalMessage(input: ExternalSessionMessageInput): void;    /** 同步外置中继消息与状态至内存快照 */
  标记运行中(): void;                                                     /** 将会话状态切为 running 并广播持久化 */
  appendMessage(input: AppendMessageInput): void;                    /** 将消息压入待搬运队列（已归档会话报错） */
  send(text: string): void;                                          /** 追加用户消息并按运行态队列/立即广播 */
  stop(reason: string): void;                                        /** 主动喊停本轮会话 */
  switchCurrentBot(input: SwitchCurrentBotInput): void;              /** 切换当前处理 Bot 并去重追加进 handledBotIds */
  读取扩展数据<T = unknown>(key: string): T | undefined;                   /** 读取扩展数据（建议英文：getExtraData） */
  写入扩展数据(input: SessionExtraDataInput): void;                        /** 写入扩展数据（建议英文：setExtraData） */
  run(): Promise<SessionRow>;                                        /** 推进会话主循环直到收工或终止 */
}


// ======================================= 二、连发合并、统一渠道收件与外置中继消息契约 =======================================

/** 同机器人运行中会话查询条件。 */
export interface RunningSessionQuery {
  readonly botId: string;           /** 机器人 ID */
  readonly excludeId: string;       /** 需排除的会话 ID（通常为当前会话） */
  readonly scopeKey?: string;       /** 可选隔离域键（如渠道+发言人，防多租户/群访客串看或停他人会话） */
  readonly workspaceId?: string;    /** 可选工作区 ID（非空时仅返回同工作区运行中会话） */
}

/** 连发合并派发后真正开跑的单轮会话句柄。 */
export interface MergedTurn {
  readonly control?: boolean;                 /** 仅执行即时停止，不启动新一轮 */
  readonly session: SessionInstance;          /** 合并后开跑的会话实例 */
  readonly runResult: Promise<SessionRow>;    /** 会话主循环收工承诺 */
  readonly baseTranscriptLen?: number;        /** 复用会话追加前的历史条数 */
}

/** 单条碎片消息在窗口收口后得到的结果。 */
export interface MergeOutcome {
  readonly turn: MergedTurn;    /** 同批共享的会话句柄 */
  readonly index: number;       /** 本条在批次内的到达序号（0 起） */
  readonly count: number;       /** 本批合并的碎片总条数 */
}

/** Bots 统一渠道收件入口入参（供 web / feishu / cli 等所有入站渠道调用）。 */
export interface ReceiveMessageInput {
  readonly channel: string;                       /** 来源渠道标识（如 web / feishu / cli） */
  readonly text: string;                          /** 入站消息正文 */
  readonly botId?: string;                        /** 可选目标机器人 ID 或名称 */
  readonly sender?: string;                       /** 可选发送者标识（默认 user） */
  readonly model?: string;                        /** 可选覆盖使用的模型标识 */
  readonly forkFromSessionId?: string;            /** 可选分叉来源 20 位会话编号 */
  readonly sessionKind?: string;                  /** 可选会话类型（默认 front） */
  readonly thinkingEffort?: ThinkingEffort;       /** 可选模型思考强度档位 */
  readonly executionMode?: 'auto' | 'approve';    /** 可选工具执行模式（auto 自动执行 / approve 审核卡片确认） */
  readonly scopeKey?: string;                     /** 可选多租户/访客隔离域键 */
  readonly metadata?: Record<string, unknown>;    /** 可选渠道附加扩展元数据 */
  readonly mergeKey?: string;                     /** 可选自定义合并分组键 */
  readonly newSession?: boolean;                  /** 是否强制新开独立前台会话 */
  readonly entryTrace?: EntryTraceSnapshot;       /** 可选入站入口与调用链追踪快照 */
}

/** 外置中继正式写入会话与聊天消息的单对象入参（经 sessionStore.recordExternalMessage 同步落盘）。 */
export interface RecordExternalMessageInput {
  readonly sessionId?: string;            /** 可选 20 位会话编号（省略时自动生成） */
  readonly botId: string;                 /** 归属机器人 ID */
  readonly workspaceId?: string;          /** 可选归属工作区编号（缺省取机器人默认工作区） */
  readonly channel?: string;              /** 可选来源渠道标识（api 或空串规整为 web） */
  readonly role: 'user' | 'assistant';    /** 消息发送角色（用户入站或外置助手回复） */
  readonly text: string;                  /** 消息正文内容 */
  readonly model?: string;                /** 可选模型标识（缺省取机器人模型或 relay/external） */
  readonly state?: SessionState;          /** 可选会话目标状态（助手回复默认 done，用户默认 idle） */
}

/** 外置中继写入会话消息后的标准回执。 */
export interface RecordExternalMessageResult {
  readonly sessionId: string;    /** 实际落库的 20 位会话编号 */
  readonly messageId: string;    /** 实际落库的 20 位消息编号 */
}


// ======================================= 三、会话地图、归档/标题管理与持久化列表详情 =======================================

/** 组装机器人或工作区会话地图的单对象查询入参。 */
export interface BuildSessionMapQuery {
  readonly botId?: string;               /** 可选按机器人 ID 过滤 */
  readonly workspaceId?: string;         /** 可选按工作区 ID 过滤 */
  readonly limit?: number;               /** 可选返回节点数上限 */
  readonly includeArchived?: boolean;    /** 可选是否包含已归档隐藏会话（默认 false） */
}

/** 会话地图图谱组装标准结果。 */
export interface BuiltSessionMapResult {
  readonly nodes: readonly Record<string, unknown>[];    /** 会话节点列表（含多 Bot 归属、预览与分叉血缘） */
  readonly edges: readonly Record<string, unknown>[];    /** 图谱边集合（fork 与 sequence） */
  readonly archivedCount: number;                        /** 当前筛选范围下已归档隐藏会话总数 */
  readonly generatedAt: number;                          /** 快照生成毫秒时间戳 */
}

/** 单个工作区的持久化与内存合并会话聚合统计快照。 */
export interface WorkspaceSessionStat {
  readonly workspaceId: string;     /** 工作区编号 */
  readonly sessionCount: number;    /** 关联会话总数量 */
  readonly runningCount: number;    /** 当前运行中会话数量 */
  readonly lastActiveAt: number;    /** 最近活跃会话毫秒时间戳 */
}

/** 单场会话的工作区归属与运行状态轻量查询结果（供分叉边界校验）。 */
export interface SessionWorkspaceInfo {
  readonly id: string;              /** 20 位会话唯一编号 */
  readonly workspaceId: string;     /** 归一化所属工作区编号 */
  readonly state: SessionState;     /** 当前会话运行状态 */
  readonly archived?: boolean;      /** 会话是否已归档隐藏 */
}

/** 按工作区与客户唯一标识查找最近未归档持久化会话入参。 */
export interface FindCustomerSessionQuery {
  readonly workspaceId: string;    /** 目标固定工作区 ID（如 ins） */
  readonly customerKey: string;    /** 清洗后的客户唯一会话键（如 ins_17842910_sarah） */
}

/** 前台会话作用域匹配特征（用于内存索引、冷启动回查与话题自动分发隔离）。 */
export interface FrontScopeTarget {
  readonly channel: string;                      /** 来源渠道标识 */
  readonly botId: string;                        /** 机器人 ID */
  readonly workspace: string;                    /** 归一化工作区 ID */
  readonly scopeKey: string;                     /** 隔离域键 */
  readonly sender: string;                       /** 发信人标识 */
  readonly model: string;                        /** 生效模型标识 */
  readonly executionMode: 'auto' | 'approve';    /** 工具执行权限模式 */
  readonly isOwner: boolean;                     /** 是否为主人会话 */
  readonly sessionAudience: string;              /** 会话受众标记 */
}

/** 会话摘要查询过滤条件。 */
export interface SessionListQuery {
  readonly frontScope?: FrontScopeTarget;    /** 话题路由只查询同一隔离域的前台记录 */
  readonly botId?: string;                   /** 可选按机器人 ID 筛选 */
  readonly limit?: number;                   /** 可选返回条数上限 */
  readonly includeArchived?: boolean;        /** 可选是否包含已归档隐藏会话（默认 false） */
}

/** 会话标题来源分类（自动提炼 / 手动修改 / 未设置空串）。 */
export type SessionTitleSource = 'auto' | 'manual' | '';

/** 设置会话归档隐藏状态单对象入参。 */
export interface SetSessionArchivedInput {
  readonly sessionId: string;    /** 目标 20 位会话编号 */
  readonly archived: boolean;    /** 是否归档隐藏（true 归档，false 恢复） */
}

/** 设置会话归档隐藏状态标准回执。 */
export interface SetSessionArchivedResult {
  readonly sessionId: string;     /** 目标会话编号 */
  readonly archived: boolean;     /** 生效后的归档状态 */
  readonly archivedAt: number;    /** 归档毫秒时间戳（未归档为 0） */
}

/** 设置会话简短目的标题单对象入参。 */
export interface SetSessionTitleInput {
  readonly sessionId: string;               /** 目标 20 位会话编号 */
  readonly title: string;                   /** 候选标题正文 */
  readonly source: 'auto' | 'manual';       /** 标题来源（auto 不覆盖已有 manual 标题） */
}

/** 设置会话简短目的标题标准回执。 */
export interface SetSessionTitleResult {
  readonly sessionId: string;                   /** 目标会话编号 */
  readonly title: string;                       /** 生效后的单行纯文本标题 */
  readonly titleSource: SessionTitleSource;     /** 生效后的标题来源标记 */
  readonly titleUpdatedAt: number;              /** 标题更新毫秒时间戳（清空时为 0） */
}

/** 持久化更新会话归档隐藏状态单对象入参（供 sessions 驱动 session-store 落盘）。 */
export interface UpdateSessionArchiveStateInput {
  readonly sessionId: string;     /** 目标 20 位会话编号 */
  readonly archived: boolean;     /** 归档标记 */
  readonly archivedAt: number;    /** 归档毫秒时间戳（恢复时为 0） */
}

/** 持久化更新会话标题单对象入参（供 sessions 驱动 session-store 落盘）。 */
export interface UpdateSessionTitleInput {
  readonly sessionId: string;             /** 目标 20 位会话编号 */
  readonly title: string;                 /** 规范化后的标题文本 */
  readonly source: 'auto' | 'manual';     /** 写入来源（auto 不覆盖已有 manual 标题） */
  readonly updatedAt: number;             /** 标题更新毫秒时间戳 */
}

/** 二维会话地图节点坐标。 */
export interface MapNodePosition {
  readonly x: number;    /** 画布横坐标（像素） */
  readonly y: number;    /** 画布纵坐标（像素） */
}

/** 持久化更新会话地图节点元信息（标题、备注、划掉删除线状态、AI 坐标）单对象入参。 */
export interface UpdateSessionMapMetaInput {
  readonly sessionId: string;               /** 目标 20 位会话编号 */
  readonly title?: string;                  /** 可选新标题文本 */
  readonly note?: string;                   /** 可选节点备注文本（传空串清空） */
  readonly struck?: boolean;                /** 可选划掉作废删除线标记 */
  readonly struckReason?: string;           /** 可选划掉原因说明 */
  readonly aiPosition?: MapNodePosition;    /** 可选 AI 决策分配的地图坐标 */
}

/** 持久化更新会话地图节点元信息标准回执。 */
export interface UpdateSessionMapMetaResult {
  readonly sessionId: string;                  /** 目标会话编号 */
  readonly title?: string;                     /** 生效后的简短目的标题 */
  readonly titleSource?: 'auto' | 'manual';    /** 生效后的标题来源 */
  readonly note?: string;                      /** 生效后的节点备注 */
  readonly struck: boolean;                    /** 生效后的划掉作废状态 */
  readonly struckReason?: string;              /** 生效后的划掉原因 */
  readonly aiPosition?: MapNodePosition;       /** 生效后的 AI 指定坐标 */
}

/** 持久化会话列表项摘要结构。 */
export interface StoredSessionSummary {
  readonly id: string;                            /** 20 位时间有序会话主键 */
  readonly botId: string;                         /** 关联机器人 ID */
  readonly botName: string;                       /** 关联机器人名称 */
  readonly originBotId: string;                   /** 来源机器人 ID */
  readonly currentBotId: string;                  /** 当前正在处理的机器人 ID */
  readonly handledBotIds: readonly string[];      /** 历史已处理过的机器人 ID 列表 */
  readonly workspace: string;                     /** 绑定工作区名 */
  readonly workspaceId?: string;                  /** 关联工作区编号（兼容老库回退读取） */
  readonly kind: string;                          /** 会话类型 */
  readonly channel: string;                       /** 来源渠道标识 */
  readonly model: string;                         /** 模型标识 */
  readonly state: SessionState;                   /** 当前会话状态 */
  readonly steps: number;                         /** 累计推理步数 */
  readonly reply: string;                         /** 最近一轮回复摘要 */
  readonly title?: string;                        /** 可选会话简短目的标题 */
  readonly titleSource?: 'auto' | 'manual';       /** 可选标题来源标记 */
  readonly note?: string;                         /** 可选地图节点备注说明 */
  readonly struck?: boolean;                      /** 可选地图节点划掉删除线状态 */
  readonly struckReason?: string;                 /** 可选地图节点划掉原因 */
  readonly aiPosition?: MapNodePosition;          /** 可选 AI 决策分配的地图坐标 */
  readonly archived?: boolean;                    /** 可选是否已归档隐藏 */
  readonly archivedAt?: number;                   /** 可选归档隐藏毫秒时间戳 */
  readonly thinkingEffort?: ThinkingEffort;       /** 可选模型思考强度档位 */
  readonly sessionRole?: string;                  /** 可选会话角色标识（如 dispatcher） */
  readonly dispatcherSessionId?: string;          /** 可选关联的 20 位分配对话会话编号 */
  readonly dispatcherTargetSessionId?: string;    /** 可选分配对话指向的目标主题会话编号 */
  readonly dispatcherAction?: string;             /** 可选分配动作类型（append_topic / new_topic / queued_running） */
  readonly meta: SessionMeta;                     /** 扩展元数据对象 */
  readonly createdAt: number;                     /** 创建毫秒时间戳 */
  readonly updatedAt: number;                     /** 更新毫秒时间戳 */
}

/** 持久化完整会话详情（含消息轨迹）。 */
export interface StoredSessionDetail extends StoredSessionSummary {
  readonly transcript: readonly SessionMessage[];    /** 按时间序排列的完整消息列表 */
}

/** 读取单场会话详情查询入参。 */
export interface SessionDetailQuery {
  readonly limit?: number;       /** 缺省返回最近五百条，零表示完整历史 */
  readonly sessionId: string;    /** 20 位会话唯一编号 */
}

/** 读取单场会话消息查询入参。 */
export interface SessionMessagesQuery {
  readonly sessionId: string;    /** 20 位会话唯一编号 */
  readonly limit?: number;       /** 可选返回条数上限 */
}


// ======================================= 四、机器人连续聊天流与可读审计文档快照 =======================================

/** 机器人统一连续聊天流查询入参。 */
export interface BotMessagesQuery {
  readonly botId: string;      /** 目标机器人 ID */
  readonly limit?: number;     /** 可选返回条数上限（默认 200） */
  readonly before?: string;    /** 可选向前翻页游标（消息 ID 或 createdAt:id） */
}

/** 机器人统一连续聊天流单条消息记录（兼容历史会话回填与活跃态合并）。 */
export interface BotChatMessage {
  readonly id: string;                                              /** 20 位时间有序聊天消息 ID */
  readonly botId: string;                                           /** 所属机器人 ID */
  readonly sessionId: string;                                       /** 关联执行的 20 位并发会话 ID */
  readonly sender: string;                                          /** 发言人标识（如 user / assistant / 渠道发言人） */
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system';    /** 消息角色 */
  readonly channel: string;                                         /** 来源渠道（web / feishu / cli） */
  readonly content: string;                                         /** 消息正文内容 */
  readonly createdAt: number;                                       /** 毫秒时间戳 */
  readonly toolCalls?: readonly ToolCall[];                         /** 可选助手工具调用列表 */
  readonly toolCallId?: string;                                     /** 可选工具结果关联 ID */
  readonly isError?: boolean;                                       /** 可选工具结果是否报错 */
  readonly sessionState?: SessionState;                             /** 关联并发会话当前状态 */
  readonly sessionSteps?: number;                                   /** 关联并发会话累计推理步数 */
  readonly sessionModel?: string;                                   /** 关联并发会话模型标识 */
  readonly thinkingEffort?: ThinkingEffort;                         /** 关联并发会话思考强度档位 */
  readonly dispatcherSessionId?: string;                            /** 可选关联的 20 位分配对话会话编号 */
  readonly topicTitle?: string;                                     /** 可选所属主题会话简短标题 */
  readonly sessionRole?: string;                                    /** 可选所属会话角色标识（如 dispatcher） */
}

/** 单步完整合并系统提示词磁盘快照描述项。 */
export interface PromptSnapshotSummary {
  readonly step: number;         /** 模型推理步数编号（从 1 起） */
  readonly relPath: string;      /** 相对数据根目录的快照正斜杠路径 */
  readonly charCount: number;    /** 快照文本字符数 */
  readonly content: string;      /** 合并系统提示词完整文本内容 */
}

/** 单场会话人类可读审计 Markdown 文档读取或动态渲染结果。 */
export interface SessionReadableDocResult {
  readonly ok: boolean;                                          /** 请求是否成功 */
  readonly sessionId: string;                                    /** 目标会话编号 */
  readonly relPath: string;                                      /** 相对数据根目录的主审计文档路径 */
  readonly markdown: string;                                     /** 完整人类可读审计 Markdown 正文 */
  readonly promptSnapshots: readonly PromptSnapshotSummary[];    /** 各步合并系统提示词快照清单 */
}

/** 读取或动态渲染单场会话人类可读审计文档的单对象入参。 */
export interface GetReadableSessionDocInput {
  readonly sessionId: string;               /** 目标会话编号 */
  readonly detail?: StoredSessionDetail;    /** 可选持久化详情（避免重复查询） */
  readonly memSession?: SessionInstance;    /** 可选内存会话实例快照 */
}

/** 物理彻底删除整场会话入参（级联清理三表、内存态、磁盘归档/日志及 VGR 原文抽屉）。 */
export interface DeleteSessionInput {
  readonly sessionId: string;        /** 目标会话唯一编号 */
  readonly purgeVgr?: boolean;       /** 是否同步清理 VGR 记忆抽屉与图谱关系（默认 true） */
  readonly purgeFiles?: boolean;     /** 是否同步清理磁盘聊天归档、切片日志与载荷快照（默认 true） */
}

/** 物理彻底删除整场会话返回回执。 */
export interface DeleteSessionResult {
  readonly sessionId: string;             /** 目标会话编号 */
  readonly deleted: boolean;              /** 是否命中并物理清除了任意记录或文件 */
  readonly deletedSessions: number;       /** 删除的 sessions 主表行数 */
  readonly deletedMessages: number;       /** 删除的 messages 流水行数 */
  readonly deletedBotMessages: number;    /** 删除的 bot_messages 聊天流行数 */
  readonly removedFiles: number;          /** 删除或剥离的磁盘归档/日志/快照文件数 */
  readonly removedVgrSources: number;     /** 从 VGR 移除的抽屉 source 批次数 */
}

/** 物理删除机器人连续聊天流中单条消息入参。 */
export interface DeleteBotMessageInput {
  readonly botId: string;        /** 归属机器人 ID */
  readonly messageId: string;    /** 目标 bot_messages 记录 ID */
}

/** 物理删除机器人单条聊天消息返回回执。 */
export interface DeleteBotMessageResult {
  readonly botId: string;              /** 归属机器人 ID */
  readonly messageId: string;          /** 目标消息 ID */
  readonly sessionId: string;          /** 关联会话 ID（未命中为空串） */
  readonly deleted: boolean;           /** 是否成功删除 */
  readonly deletedMessages: number;    /** 同步从 messages 表删除的对应行数 */
}
