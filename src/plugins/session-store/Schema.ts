/**
 * 积木 AI 默认会话与消息 Drizzle 表结构定义与行映射（全仓唯一表结构真源，v0.8.106）：
 * 1. 表结构单源：`sessions` / `messages` / `bot_messages` 均仅通过 Drizzle `sqliteTable` 声明一次，
 *    并经 `Store.buildCreateTableSql` 派生幂等建表 DDL（保留未来切换 MySQL / PostgreSQL 的 ORM 兼容能力）；
 * 2. 行映射与扩展解析：提供 `parseSessionExtState`、`buildSessionSummary`、`buildSessionMessage`、`buildBotChatMessage`；
 * 3. 上游调用方：由 `src/plugins/session-store/Index.ts` 与 `SessionMapHelper.ts` 及离线迁移探针引用。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type {
  BotChatMessage,
  MapNodePosition,
  SessionInstance,
  SessionMessage,
  SessionMeta,
  SessionState,
  StoredSessionSummary,
  ThinkingEffort,
  ToolCall,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import { buildCreateTableSql } from '../store/Index.ts';

//==========================================================
// 一、Drizzle 三表 Schema 与派生建表/索引 DDL
//==========================================================

/** 会话元数据表（主键为 20 位时间有序会话编号）。 */
export const sessionsTable = sqliteCore.sqliteTable('sessions', {
  id: sqliteCore.text('id').primaryKey(),
  botId: sqliteCore.text('bot_id').notNull(),
  botName: sqliteCore.text('bot_name').notNull(),
  originBotId: sqliteCore.text('origin_bot_id').notNull().default(''),
  currentBotId: sqliteCore.text('current_bot_id').notNull().default(''),
  handledBotIds: sqliteCore.text('handled_bot_ids').notNull().default('[]'),
  workspace: sqliteCore.text('workspace').notNull(),
  workspaceId: sqliteCore.text('workspace_id').notNull().default(''),
  customerKey: sqliteCore.text('customer_key').notNull().default(''),
  kind: sqliteCore.text('kind').notNull(),
  channel: sqliteCore.text('channel').notNull(),
  model: sqliteCore.text('model').notNull(),
  state: sqliteCore.text('state').notNull(),
  steps: sqliteCore.integer('steps').notNull(),
  reply: sqliteCore.text('reply').notNull(),
  metaJson: sqliteCore.text('meta_json').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
  createdAt: sqliteCore.integer('created_at').notNull(),
  updatedAt: sqliteCore.integer('updated_at').notNull(),
});

/** 会话消息流水表（主键为 20 位时间有序消息编号，按 sessionId + seq 递增还原）。 */
export const messagesTable = sqliteCore.sqliteTable('messages', {
  id: sqliteCore.text('id').primaryKey(),
  sessionId: sqliteCore.text('session_id').notNull(),
  seq: sqliteCore.integer('seq').notNull(),
  role: sqliteCore.text('role').notNull(),
  text: sqliteCore.text('text').notNull(),
  toolCallsJson: sqliteCore.text('tool_calls_json').notNull(),
  toolCallId: sqliteCore.text('tool_call_id').notNull(),
  isError: sqliteCore.integer('is_error').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
  timestamp: sqliteCore.integer('timestamp').notNull(),
});

/** 机器人统一连续聊天消息表（主键为 20 位时间有序消息 ID）。 */
export const botMessagesTable = sqliteCore.sqliteTable('bot_messages', {
  id: sqliteCore.text('id').primaryKey(),
  botId: sqliteCore.text('bot_id').notNull(),
  sessionId: sqliteCore.text('session_id').notNull().default(''),
  sender: sqliteCore.text('sender').notNull().default('user'),
  role: sqliteCore.text('role').notNull(),
  channel: sqliteCore.text('channel').notNull().default('web'),
  content: sqliteCore.text('content').notNull().default(''),
  createdAt: sqliteCore.integer('created_at').notNull(),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
});

/** 由 Drizzle 表定义单源派生的 `sessions` 幂等建表 DDL（兼容离线探针与升级脚本）。 */
export const SESSIONS_CREATE_SQL = buildCreateTableSql(sessionsTable);
/** 由 Drizzle 表定义单源派生的 `messages` 幂等建表 DDL。 */
export const MESSAGES_CREATE_SQL = buildCreateTableSql(messagesTable);
/** 由 Drizzle 表定义单源派生的 `bot_messages` 幂等建表 DDL。 */
export const BOT_MESSAGES_CREATE_SQL = buildCreateTableSql(botMessagesTable);

/** 会话与消息表加速查询索引 DDL 列表。 */
export const SESSION_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions (bot_id, id DESC);',
  'CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages (session_id, seq ASC, id ASC);',
  'CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_created ON bot_messages(bot_id, created_at DESC, id DESC);',
  'CREATE INDEX IF NOT EXISTS idx_sessions_ws_customer ON sessions (workspace_id, customer_key, id DESC);',
] as const;

/** 合法会话运行状态白名单集合。 */
const SESSION_STATES = new Set<string>(['idle', 'running', 'done', 'stopped', 'failed', 'archived']);

//==========================================================
// 二、扩展字段解析、数据库行映射与落库摘要格式化
//==========================================================

/** 从会话扩展字典中安全读取非空字符串字段。 */
export function 读取扩展文本(input: {
  readonly meta: SessionMeta;    /** 会话扩展元数据字典 */
  readonly key: string;          /** 目标字段键名 */
  readonly fallback: string;     /** 缺失或空白时的兜底值 */
}): string {
  const value = input.meta[input.key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : input.fallback;
}

/** 解析会话运行状态枚举（未知值返回 undefined）。 */
function parseOptionalSessionState(rawState: unknown): SessionState | undefined {
  if (typeof rawState === 'string' && SESSION_STATES.has(rawState)) return rawState as SessionState;
  return undefined;
}

/** 安全解析 JSON 字符串为 ToolCall 数组。 */
function parseToolCallsJson(rawJson: unknown): ToolCall[] | undefined {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) return undefined;
  try {
    const decoded: unknown = JSON.parse(rawJson);
    return Array.isArray(decoded) && decoded.length > 0 ? (decoded as ToolCall[]) : undefined;
  } catch {
    return undefined;
  }
}

/** 解析并规整 handled_bot_ids JSON 数组（去重保序并兜底补入来源与当前 Bot）。 */
export function parseHandledBotIdsJson(input: {
  readonly rawJson: unknown;                /** 数据库原始 JSON 字符串 */
  readonly ensureIds: readonly string[];    /** 必含的兜底机器人 ID 列表 */
}): string[] {
  let decoded: unknown = [];
  if (typeof input.rawJson === 'string' && input.rawJson.trim().length > 0) {
    try {
      decoded = JSON.parse(input.rawJson);
    } catch {
      decoded = [];
    }
  }
  return recordUtils.规整去重标识列表({ rawList: decoded, ensureIds: input.ensureIds });
}

/** 安全反序列化 sessions.ext_json 为普通键值对象。 */
export function parseExtJsonObject(rawExtJson: unknown): Record<string, unknown> {
  if (typeof rawExtJson !== 'string' || rawExtJson.trim().length === 0) return {};
  try {
    return recordUtils.toPlainObject(JSON.parse(rawExtJson));
  } catch {
    return {};
  }
}

/** 从扩展字段安全解析合法二维地图坐标点。 */
export function parseMapNodePosition(rawPos: unknown): MapNodePosition | undefined {
  if (!recordUtils.isPlainObject(rawPos)) return undefined;
  const { x, y } = rawPos;
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    return { x: Math.round(x), y: Math.round(y) };
  }
  return undefined;
}

/** 从 sessions.ext_json 与 state 统一解析标题、归档状态、备注、划掉状态、AI 坐标与思考强度。 */
export function parseSessionExtState(input: {
  readonly rawExtJson: unknown;    /** 原始 ext_json 字段值 */
  readonly rawState: unknown;      /** 原始 state 字段值 */
}): {
  readonly title?: string;                     /** 规范化后的简短目的标题 */
  readonly titleSource?: 'auto' | 'manual';    /** 标题来源标记 */
  readonly titleUpdatedAt?: number;            /** 标题更新毫秒时间戳 */
  readonly note?: string;                      /** 地图节点备注 */
  readonly struck: boolean;                    /** 是否划掉作废 */
  readonly struckReason?: string;              /** 划掉原因说明 */
  readonly aiPosition?: MapNodePosition;       /** AI 分配的地图坐标 */
  readonly archived: boolean;                  /** 是否已归档隐藏 */
  readonly archivedAt?: number;                /** 归档毫秒时间戳 */
  readonly thinkingEffort: ThinkingEffort;     /** 思考强度档位 */
  readonly hasThinkingEffort: boolean;         /** ext_json 是否显式包含思考强度 */
} {
  // 1. 解析 ext_json 并提取标题与节点备注字段
  const ext = parseExtJsonObject(input.rawExtJson);
  let title: string | undefined;
  if (typeof ext.title === 'string' && ext.title.trim().length > 0) title = ext.title.trim();
  let titleSource: 'auto' | 'manual' | undefined;
  if (title !== undefined && (ext.titleSource === 'auto' || ext.titleSource === 'manual')) {
    titleSource = ext.titleSource;
  }
  let titleUpdatedAt: number | undefined;
  if (typeof ext.titleUpdatedAt === 'number' && Number.isFinite(ext.titleUpdatedAt) && ext.titleUpdatedAt > 0) {
    titleUpdatedAt = ext.titleUpdatedAt;
  }
  let note: string | undefined;
  if (typeof ext.note === 'string' && ext.note.trim().length > 0) note = ext.note.trim();


  // 2. 解析划掉作废状态、归档状态与思考强度，汇总返回规整对象
  const struck = ext.struck === true;
  let struckReason: string | undefined;
  if (struck && typeof ext.struckReason === 'string' && ext.struckReason.trim().length > 0) {
    struckReason = ext.struckReason.trim();
  }
  const archived = ext.archived === true || input.rawState === 'archived';
  let archivedAt: number | undefined;
  if (archived && typeof ext.archivedAt === 'number' && Number.isFinite(ext.archivedAt) && ext.archivedAt > 0) {
    archivedAt = ext.archivedAt;
  }
  const hasThinkingEffort = typeof ext.thinkingEffort === 'string' && ext.thinkingEffort.trim().length > 0;
  return {
    title,
    titleSource,
    titleUpdatedAt,
    note,
    struck,
    struckReason,
    aiPosition: parseMapNodePosition(ext.aiPosition),
    archived,
    archivedAt,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: ext.thinkingEffort }),
    hasThinkingEffort,
  };
}

/** 将 sessions 表查询行转换为 StoredSessionSummary 结构。 */
export function buildSessionSummary(dbRow: typeof sessionsTable.$inferSelect): StoredSessionSummary {
  // 1. 解析基础元信息、多 Bot 交接归属与工作区标识
  const parsedMeta: SessionMeta = parseExtJsonObject(dbRow.metaJson);
  const state = parseOptionalSessionState(dbRow.state) ?? 'idle';
  const originBotId = dbRow.originBotId.trim()
    || 读取扩展文本({ meta: parsedMeta, key: 'originBotId', fallback: dbRow.botId });
  const currentBotId = dbRow.currentBotId.trim()
    || 读取扩展文本({ meta: parsedMeta, key: 'currentBotId', fallback: dbRow.botId });
  const handledBotIds = parseHandledBotIdsJson({
    rawJson: dbRow.handledBotIds,
    ensureIds: [originBotId, currentBotId, dbRow.botId],
  });
  const workspaceId = dbRow.workspaceId.trim()
    || 读取扩展文本({ meta: parsedMeta, key: 'workspaceId', fallback: '' })
    || 读取扩展文本({ meta: parsedMeta, key: 'workspace', fallback: '' })
    || dbRow.workspace.trim();


  // 2. 解析扩展状态与思考强度兜底，并组装 StoredSessionSummary
  const extState = parseSessionExtState({ rawExtJson: dbRow.extJson, rawState: dbRow.state });
  let thinkingEffort = extState.thinkingEffort;
  if (!extState.hasThinkingEffort && Object.hasOwn(parsedMeta, 'thinkingEffort')) {
    thinkingEffort = recordUtils.normalizeThinkingEffort({ value: parsedMeta.thinkingEffort });
  }

  return {
    id: dbRow.id,
    botId: dbRow.botId,
    botName: dbRow.botName,
    originBotId,
    currentBotId,
    handledBotIds,
    workspace: dbRow.workspace,
    workspaceId,
    kind: dbRow.kind,
    channel: dbRow.channel,
    model: dbRow.model,
    state,
    steps: dbRow.steps,
    reply: dbRow.reply,
    title: extState.title,
    titleSource: extState.titleSource,
    note: extState.note,
    struck: extState.struck,
    struckReason: extState.struckReason,
    aiPosition: extState.aiPosition,
    archived: extState.archived,
    archivedAt: extState.archivedAt,
    thinkingEffort,
    meta: parsedMeta,
    createdAt: dbRow.createdAt,
    updatedAt: dbRow.updatedAt,
  };
}

/** 将 messages 表记录行还原为 SessionMessage 对象。 */
export function buildSessionMessage(msgRow: typeof messagesTable.$inferSelect): SessionMessage {
  let role: 'user' | 'assistant' | 'toolResult' = 'user';
  if (msgRow.role === 'assistant' || msgRow.role === 'toolResult') role = msgRow.role;
  return {
    role,
    text: msgRow.text,
    toolCalls: parseToolCallsJson(msgRow.toolCallsJson),
    toolCallId: msgRow.toolCallId.length > 0 ? msgRow.toolCallId : undefined,
    isError: role === 'toolResult' ? msgRow.isError === 1 : undefined,
    timestamp: msgRow.timestamp,
  };
}

/** 规整机器人聊天记录来源渠道名称（http / app 归一化为 web）。 */
export function normalizeBotChannel(rawChannel: string): string {
  const clean = rawChannel.trim();
  if (clean.length === 0 || clean === 'http' || clean === 'app') return 'web';
  return clean;
}

/** 将消息扩展字段序列化为 bot_messages.ext_json。 */
export function buildMessageExtJson(message: SessionMessage): string {
  const ext: Record<string, unknown> = {};
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) ext.toolCalls = message.toolCalls;
  if (message.toolCallId !== undefined && message.toolCallId.length > 0) ext.toolCallId = message.toolCallId;
  if (message.role === 'toolResult' || message.isError === true) ext.isError = message.isError === true;
  return Object.keys(ext).length === 0 ? '{}' : JSON.stringify(ext);
}

/** 从 bot_messages 或兼容别名列构建 BotChatMessage 对象。 */
export function buildBotChatMessage(row: Record<string, unknown>): BotChatMessage {
  // 1. 规整角色、工具调用列表及扩展字段（兼容旧列与 ext_json）
  let role: 'user' | 'assistant' | 'toolResult' | 'system' = 'user';
  if (row.role === 'assistant' || row.role === 'toolResult' || row.role === 'system') role = row.role;

  let toolCalls = parseToolCallsJson(row.tool_calls_json);
  const rawLegacyCallId = recordUtils.readStringField({ record: row, keys: ['tool_call_id'] });
  let toolCallId = rawLegacyCallId.length > 0 ? rawLegacyCallId : undefined;
  let isError: boolean | undefined;
  if (role === 'toolResult' && row.is_error !== undefined) isError = Number(row.is_error) === 1;

  const extObj = parseExtJsonObject(row.ext_json);
  if (Array.isArray(extObj.toolCalls) && extObj.toolCalls.length > 0) toolCalls = extObj.toolCalls as ToolCall[];
  if (typeof extObj.toolCallId === 'string' && extObj.toolCallId.length > 0) toolCallId = extObj.toolCallId;
  if (typeof extObj.isError === 'boolean') isError = extObj.isError;


  // 2. 提取联查会话状态、思考强度、步数与模型信息，组装最终消息对象
  const sessionExt = parseExtJsonObject(row.session_ext_json);
  const sessionMeta = parseExtJsonObject(row.session_meta_json);
  let rawEffort = sessionMeta.thinkingEffort;
  if (typeof sessionExt.thinkingEffort === 'string' && sessionExt.thinkingEffort.trim().length > 0) {
    rawEffort = sessionExt.thinkingEffort;
  }

  let sessionSteps: number | undefined;
  if (typeof row.session_steps === 'number' && Number.isFinite(row.session_steps)) sessionSteps = row.session_steps;
  let createdAt = 0;
  if (typeof row.created_at === 'number' && Number.isFinite(row.created_at)) createdAt = row.created_at;
  let sessionModel: string | undefined;
  if (typeof row.session_model === 'string' && row.session_model.trim().length > 0) {
    sessionModel = row.session_model.trim();
  }

  return {
    id: recordUtils.readStringField({ record: row, keys: ['id'] }),
    botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
    sessionId: recordUtils.readStringField({ record: row, keys: ['session_id'] }),
    sender: recordUtils.readStringField({ record: row, keys: ['sender'] }),
    role,
    channel: normalizeBotChannel(recordUtils.readStringField({ record: row, keys: ['channel'] })),
    content: typeof row.content === 'string' ? row.content : '',
    createdAt,
    toolCalls,
    toolCallId,
    isError,
    sessionState: parseOptionalSessionState(row.session_state),
    sessionSteps,
    sessionModel,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: rawEffort }),
  };
}

/** 格式化会话落库单行轨迹摘要。 */
export function formatSessionWriteSummary(session: SessionInstance): string {
  const row = session.row;
  const workspace = session.getWorkspaceId() || 'default';
  return `sessions表入队更新 state=${row.state} steps=${String(row.steps)} model=${row.model} workspace=${workspace}`;
}

/** 格式化消息落库单行轨迹摘要（脱敏并截断至 40 字符）。 */
export function formatMessageWriteSummary(message: SessionMessage): string {
  const scrubbed = recordUtils.scrubSecretText({ text: message.text });
  const preview = recordUtils.clipSingleLine({ text: scrubbed, maxChars: 40 });
  let toolSuffix = '';
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    toolSuffix = ` tools=${String(message.toolCalls.length)}`;
  }
  return `messages表入队写入 role=${message.role} text="${preview}"${toolSuffix}`;
}
