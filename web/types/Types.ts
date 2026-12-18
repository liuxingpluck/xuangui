/**
 * 积木 AI 前端核心强类型契约定义（聚合导航、健康鉴权、机器人、定时任务、飞书、会话、轨迹与聊天流）。
 * 与后端 `src/types/` 严格对称，零外部依赖。
 */


// ======================================= 1. 全局枚举、健康探针、伴生程序与鉴权偏好契约 =======================================

/** 前端主导航、移动端导航、主题、会话状态、日志视图与思考强度联合枚举。 */
export type ActiveNavTab = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree' | 'settings' | 'downloads';
export type MobileNavId = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree';
export type ThemeMode = 'dark-tech' | 'light';
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';
export type SessionLogViewMode = 'timeline' | 'matrix' | 'readable' | 'raw';
export type ThinkingEffort = 'default' | 'none' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ChatStreamRole = 'user' | 'assistant' | 'toolResult' | 'running-turn';
export type ClientLogTag = 'ACTION' | 'HTTP' | 'INFO' | 'WARN' | 'ERROR';

/** 后端能力门控开关映射表与健康探针响应。 */
interface ConsoleCapabilities {
  readonly bots: boolean; readonly workspace: boolean; readonly checklist?: boolean; readonly modelTree?: boolean;
  readonly settings: boolean; readonly guide: boolean; readonly theme: boolean;
}


/** 公网探活只公开可用状态，控制台详情仅在鉴权通过后提供。 */
export interface HealthInfo {
  readonly ok: boolean; readonly status?: string; readonly publicDownloadEnabled?: boolean;
  readonly project?: string; readonly engine?: string; readonly sourceDir?: string;
  readonly dataDirName?: string; readonly port?: number; readonly version?: string; readonly dbPath?: string;
  readonly logDir?: string; readonly busLogFile?: string; readonly webLogFile?: string;
  readonly plugins?: readonly string[]; readonly enabledNavs?: readonly string[];
  readonly capabilities?: Partial<ConsoleCapabilities>; readonly sourceAvailable?: boolean;
}

/** 伴生程序运行态与第三方离线运行时条目。 */
export interface ProgramStatusItem {
  readonly id: string; readonly name: string; readonly port: number;
  readonly online: boolean; readonly version?: string; readonly summary?: string;
}
export type D3RuntimeId = 'docparse' | 'voice-asr' | 'python' | 'mineru' | 'strata' | 'rust';
export type D3NetworkRegion = 'cn' | 'global';
export interface D3RuntimeItem {
  readonly id: D3RuntimeId; readonly title: string; readonly category: string; readonly summary: string;
  readonly approxSizeMb: number; readonly relDir: string; readonly ready: boolean;
  readonly state: 'not_installed' | 'downloading' | 'ready' | 'error'; readonly progress: number;
  readonly downloadedBytes: number; readonly totalBytes: number; readonly region: D3NetworkRegion;
  readonly message: string;
}

/** 本地开发映射与当前鉴权响应。 */
export interface UpdateDevSettingsInput { readonly sourceDir?: string; readonly editorPath?: string; }
export interface UpdateDevSettingsResult {
  readonly ok: boolean; readonly sourceAvailable?: boolean; readonly settings?: Record<string, unknown>;
}
interface AuthUserInfo {
  readonly id: string; readonly username: string; readonly displayName: string;
  readonly role: string; readonly status: string;
}
export interface AuthMeResponse {
  readonly ok: boolean; readonly authenticated: boolean; readonly role: string;
  readonly isLocal: boolean; readonly user: AuthUserInfo;
}


// ======================================= 2. 机器人配置、定时巡检任务与飞书渠道状态契约 =======================================

/** 机器人外置出站 Webhook、飞书绑定与配置摘要。 */
export interface BotWebhookConfig {
  readonly id: string; readonly name: string; readonly url: string;
  readonly enabled: boolean; readonly proxy?: string; readonly token?: string;
}
export interface BotFeishuBinding { readonly enabled: boolean; readonly appIdMasked: string; }
export interface BotProfile {
  readonly id: string; readonly name: string; readonly model: string; readonly workspace: string;
  readonly systemPrompt?: string; readonly relayWorker?: string; readonly parentBotId?: string;
  readonly sharedMemberBotIds?: readonly string[]; readonly avatar?: string;
  readonly webhooks?: readonly BotWebhookConfig[]; readonly feishuOpenIds?: readonly string[];
  readonly feishu?: BotFeishuBinding; readonly promptDir?: string; readonly promptFiles?: readonly string[];
  readonly lastMessageAt?: number; readonly lastMessagePreview?: string;
  readonly isDefaultDriver?: boolean;
}
export interface PatchBotConfigInput {
  readonly botId: string; readonly name?: string; readonly model?: string; readonly workspace?: string;
  readonly systemPrompt?: string; readonly relayWorker?: string; readonly parentBotId?: string;
  readonly sharedMemberBotIds?: readonly string[]; readonly avatar?: string;
  readonly webhooks?: readonly BotWebhookConfig[]; readonly feishuOpenIds?: readonly string[];
}
export interface PatchBotConfigResult<TBot> { readonly ok: boolean; readonly bot: TBot; }

/** 后台定时扫描任务数据结构与 CRUD 契约。 */
export interface ScheduledJob {
  readonly id: string; readonly name: string; readonly intervalMinutes: number; readonly prompt: string;
  readonly workspaceId: string; readonly botId: string; readonly model: string;
  readonly createdFromSessionId: string; readonly enabled: boolean; readonly lastRunAt: number | null;
  readonly lastSessionId: string; readonly createdAt: number; readonly updatedAt: number;
}
export interface SchedulerListQuery {
  readonly enabled?: boolean; readonly workspaceId?: string; readonly silent?: boolean;
}
export interface SchedulerCreateInput {
  readonly name: string; readonly intervalMinutes: number; readonly prompt: string;
  readonly workspaceId?: string; readonly botId?: string; readonly model?: string;
  readonly createdFromSessionId?: string; readonly enabled?: boolean;
}
export interface SchedulerUpdateInput {
  readonly id: string; readonly name?: string; readonly intervalMinutes?: number; readonly prompt?: string;
  readonly workspaceId?: string; readonly botId?: string; readonly model?: string; readonly enabled?: boolean;
}
export interface SchedulerDeleteResult { readonly ok: boolean; readonly deleted: boolean; readonly id: string; }
export interface SchedulerTriggerResult {
  readonly ok: boolean; readonly jobId: string; readonly sessionId: string; readonly workspaceId: string;
  readonly botId: string; readonly model: string; readonly triggeredAt: number; readonly job: ScheduledJob;
}

/** 飞书应用状态与总响应快照。 */
export interface FeishuAppStatus {
  readonly appIdPrefix: string; readonly botId: string; readonly enabled: boolean; readonly connected: boolean;
  readonly sdkState?: string; readonly lastEventAt: number; readonly processedCount: number;
  readonly reconnectCount: number; readonly lastError: string;
}
export interface FeishuStatusSnapshot {
  readonly ok: boolean; readonly enabled: boolean; readonly pingTimeoutSec?: number;
  readonly apps: readonly FeishuAppStatus[];
}


// ======================================= 3. 模型目录、工具调用、会话详情与连续聊天流契约 =======================================

/** 模型与工具目录条目。 */
export interface ModelOptionItem {
  readonly id: string; readonly provider: string; readonly model: string; readonly api: string;
  readonly reasoningLevels?: readonly string[]; readonly defaultReasoningLevel?: string;
}
export interface ToolCatalogEntry {
  readonly name: string; readonly description: string;
  readonly sessionKinds: readonly string[]; readonly owner: string;
}

/** 工具调用、会话消息、会话摘要与详情。 */
interface ToolCallItem { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown>; }
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult'; readonly text: string;
  readonly toolCalls?: readonly ToolCallItem[]; readonly toolCallId?: string;
  readonly isError?: boolean; readonly thinkingEffort?: ThinkingEffort; readonly timestamp: number;
}
interface SessionSummary {
  readonly id: string; readonly botId: string; readonly botName: string; readonly originBotId?: string;
  readonly currentBotId?: string; readonly handledBotIds?: readonly string[]; readonly workspace: string;
  readonly kind: string; readonly channel: string; readonly model: string; readonly thinkingEffort?: ThinkingEffort;
  readonly state: SessionState; readonly steps: number; readonly reply: string;
  readonly meta: Record<string, unknown>; readonly title?: string; readonly titleSource?: 'auto' | 'manual';
  readonly archived?: boolean; readonly archivedAt?: number; readonly createdAt: number; readonly updatedAt: number;
}
export interface SessionDetail extends SessionSummary { readonly transcript: readonly SessionMessage[]; }

/** 连续聊天流单条消息与会话提交/更新响应契约。 */
export interface BotChatMessage {
  readonly id: string; readonly botId: string; readonly sessionId: string; readonly sender: string;
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system'; readonly channel: string;
  readonly content: string; readonly createdAt: number; readonly toolCalls?: readonly ToolCallItem[];
  readonly toolCallId?: string; readonly isError?: boolean; readonly sessionState?: SessionState;
  readonly sessionSteps?: number; readonly sessionModel?: string; readonly thinkingEffort?: ThinkingEffort;
  readonly dispatcherSessionId?: string; readonly topicTitle?: string; readonly sessionRole?: string;
}
export interface SendMessageAsyncResult {
  readonly control?: boolean;
  readonly ok: boolean; readonly accepted: boolean; readonly merged?: boolean; readonly mergedInto?: string;
  readonly mergedCount?: number; readonly mergedIndex?: number; readonly sessionId: string;
  readonly botId: string; readonly botName: string; readonly model?: string;
  readonly thinkingEffort?: ThinkingEffort; readonly forkFromSessionId?: string;
  readonly status: SessionState | 'merged'; readonly messageId?: string;
  readonly baseTranscriptLen?: number;
}
export interface AppendSessionMessageInput {
  readonly sessionId: string; readonly text: string; readonly model?: string;
  readonly thinkingEffort?: ThinkingEffort; readonly botId?: string;
}
export interface AppendSessionMessageResult {
  readonly ok: boolean; readonly sessionId: string; readonly state: SessionState;
  readonly model: string; readonly thinkingEffort?: ThinkingEffort; readonly botId: string;
}
export interface StopSessionResult {
  readonly ok: boolean; readonly sessionId: string; readonly stopped: boolean; readonly state: SessionState;
}
export interface PatchSessionInput {
  readonly sessionId: string; readonly archived?: boolean; readonly title?: string;
}
export interface PatchSessionResult {
  readonly ok: boolean; readonly sessionId: string; readonly archived: boolean; readonly archivedAt?: number;
  readonly title: string; readonly titleSource: 'auto' | 'manual';
}


// ======================================= 4. 结构化执行轨迹、审计文档与前端运行态契约 =======================================

/** 结构化执行轨迹载荷引用、7 类模板与 N 层调用树步骤。 */
export interface TracePayloadRef { readonly date: string; readonly file: string; readonly relPath: string; }
export interface TraceEntryTemplate {
  readonly type?: 'entry'; readonly kind?: 'entry'; readonly api: string; readonly message: string;
  readonly botId: string; readonly model: string; readonly workspaceId: string;
}
export interface TraceStateChangeTemplate {
  readonly type?: 'state_change'; readonly kind?: 'state_change'; readonly fromState: string;
  readonly toState: string; readonly steps: number; readonly model: string;
}
export interface TraceMessageTemplate {
  readonly type?: 'message'; readonly kind?: 'message'; readonly role: string; readonly preview: string;
}
export interface TraceToolsListTemplate {
  readonly type?: 'tools_list'; readonly kind?: 'tools_list';
  readonly count: number; readonly tools: readonly string[];
}
export interface TraceToolExecTemplate {
  readonly type?: 'tool_exec'; readonly kind?: 'tool_exec'; readonly toolName: string;
  readonly argsPreview: string; readonly resultPreview: string; readonly isError: boolean;
}
interface TracePromptSegmentItem {
  readonly order: number; readonly name: string; readonly path: string; readonly chars: number;
}
export interface TracePromptInjectTemplate {
  readonly type?: 'prompt_inject'; readonly kind?: 'prompt_inject';
  readonly promptDir: string; readonly segments: readonly TracePromptSegmentItem[];
}
export interface TraceModelCallTemplate {
  readonly type?: 'model_call'; readonly kind?: 'model_call';
  readonly model: string; readonly messageCount: number;
}
export type TraceStepTemplate =
  | TraceEntryTemplate | TraceStateChangeTemplate | TraceMessageTemplate | TraceToolsListTemplate
  | TraceToolExecTemplate | TracePromptInjectTemplate | TraceModelCallTemplate;

export interface StructuredTraceStep {
  readonly seq: number; readonly spanId: string; readonly parentSpanId?: string | null; readonly depth: number;
  readonly time: string; readonly kind: string; readonly from: string; readonly target: string;
  readonly source: string; readonly reason: string; readonly durationMs?: number | string;
  readonly summary?: string; readonly payloadRef?: string | TracePayloadRef; readonly template?: TraceStepTemplate;
}

/** 会话执行轨迹日志、审计 Markdown 与提示词大文件响应。 */
export interface SessionLogResponse {
  readonly ok: boolean; readonly sessionId: string; readonly logPath: string;
  readonly lines: readonly string[]; readonly treeSteps?: readonly StructuredTraceStep[];
}
interface SessionPromptSnapshotItem {
  readonly step: number; readonly relPath: string; readonly charCount: number; readonly content: string;
}
export interface SessionReadableMdResponse {
  readonly ok: boolean; readonly sessionId: string; readonly relPath: string;
  readonly markdown: string; readonly promptSnapshots: readonly SessionPromptSnapshotItem[];
}
export interface SessionPromptArtifactResponse {
  readonly ok: boolean; readonly sessionId: string; readonly file: string;
  readonly content: string; readonly charCount: number;
}

/** 引用回复、工具执行配对、聊天流条目与并发运行中状态追踪。 */
export interface QuotedMessageRef { readonly id: string; readonly senderLabel: string; readonly preview: string; }
export interface PairedToolExecution {
  readonly id: string; readonly name: string; readonly arguments: Record<string, unknown>;
  readonly resultText?: string; readonly hasResult: boolean; readonly isError: boolean;
}
export interface ChatStreamEntry {
  readonly id: string; readonly sessionId: string; readonly role: ChatStreamRole; readonly text: string;
  readonly timestamp: number; readonly toolCalls?: readonly ToolCallItem[];
  readonly pairedTools?: readonly PairedToolExecution[]; readonly toolCallId?: string; readonly isError?: boolean;
  readonly replyToText?: string; readonly turnState?: SessionState; readonly steps?: number;
  readonly sessionModel?: string; readonly thinkingEffort?: ThinkingEffort;
  readonly channel?: string; readonly sender?: string;
  readonly dispatcherSessionId?: string; readonly topicTitle?: string; readonly sessionRole?: string;
}
export interface RunningTurnMeta {
  readonly sessionId: string; readonly botId: string; readonly botName: string; readonly originBotId?: string;
  readonly currentBotId?: string; readonly handledBotIds?: readonly string[]; readonly kind?: string;
  readonly model?: string; readonly thinkingEffort?: ThinkingEffort; readonly state: SessionState;
  readonly steps: number; readonly liveReplyPreview: string; readonly promptText: string;
  readonly entryId: string; readonly baseTranscriptLen: number; readonly startedAt: number;
}

/** 前端偏好、竖线日志条目、新手引导步骤与附件上传契约。 */
export interface WebPreferences {
  readonly theme?: ThemeMode; readonly guideCompleted?: readonly string[]; readonly guideStepIndex?: number;
}
export interface ClientLogEntry {
  readonly ts: string; readonly tag: ClientLogTag; readonly from: string;
  readonly target: string; readonly reason: string; readonly detail: string;
}
export interface GuideStepItem {
  readonly id: string; readonly title: string; readonly summary: string;
  readonly actionHint: string; readonly targetLabel: string;
}
export interface UploadedAttachment {
  readonly id: string; readonly fileName: string; readonly mimeType: string; readonly size: number;
  readonly isImage: boolean; readonly url: string; readonly apiPath: string; readonly createdAt: number;
}
