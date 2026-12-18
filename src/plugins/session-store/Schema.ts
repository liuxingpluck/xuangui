/** 默认会话与消息 Drizzle 表结构定义与行映射（全仓唯一表结构真源）。 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type {
  BotChatMessage, MapNodePosition, SessionInstance, SessionMessage,
  SessionMeta, SessionState, StoredSessionSummary, ThinkingEffort, ToolCall,
} from '../../types/Types.ts';
import { extractDispatcherMetaFields } from '../../sessions/SessionDetails.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import { buildCreateTableSql } from '../store/Index.ts';


// ======================================= 一、Drizzle 三表 Schema 与派生建表/索引 DDL =======================================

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

export const SESSIONS_CREATE_SQL = buildCreateTableSql(sessionsTable);
export const MESSAGES_CREATE_SQL = buildCreateTableSql(messagesTable);
export const BOT_MESSAGES_CREATE_SQL = buildCreateTableSql(botMessagesTable);

export const SESSION_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions (bot_id, id DESC);',
  'CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages (session_id, seq ASC, id ASC);',
  'CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_created ON bot_messages(bot_id, created_at DESC, id DESC);',
  'CREATE INDEX IF NOT EXISTS idx_sessions_ws_customer ON sessions (workspace_id, customer_key, id DESC);',
] as const;

const SESSION_STATES = new Set<string>(['idle', 'running', 'done', 'stopped', 'failed', 'archived']);


// ======================================= 二、扩展字段解析、数据库行映射与落库摘要格式化 =======================================

/** 读取非空裁剪字符串或 undefined。 */
function optStr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

/** 读取有限正数或 undefined。 */
function optPosNum(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  return undefined;
}

/** 从会话扩展字典中安全读取非空字符串字段。 */
export function 读取扩展文本(input: {
  readonly meta: SessionMeta;    /** 会话扩展元数据字典 */
  readonly key: string;          /** 目标字段键名 */
  readonly fallback: string;     /** 缺失或空白时的兜底值 */
}): string {
  return optStr(input.meta[input.key]) ?? input.fallback;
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
  } catch { return undefined; }
}

/** 解析并规整 handled_bot_ids JSON 数组（去重保序并兜底补入来源与当前 Bot）。 */
export function parseHandledBotIdsJson(input: {
  readonly rawJson: unknown;                /** 数据库原始 JSON 字符串 */
  readonly ensureIds: readonly string[];    /** 必含的兜底机器人 ID 列表 */
}): string[] {
  let decoded: unknown = [];
  if (typeof input.rawJson === 'string' && input.rawJson.trim().length > 0) {
    try { decoded = JSON.parse(input.rawJson); } catch { decoded = []; }
  }
  return recordUtils.规整去重标识列表({ rawList: decoded, ensureIds: input.ensureIds });
}

/** 安全反序列化 sessions.ext_json 为普通键值对象。 */
export function parseExtJsonObject(rawExtJson: unknown): Record<string, unknown> {
  if (typeof rawExtJson !== 'string' || rawExtJson.trim().length === 0) return {};
  try { return recordUtils.toPlainObject(JSON.parse(rawExtJson)); } catch { return {}; }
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
  const ext = parseExtJsonObject(input.rawExtJson);
  const title = optStr(ext.title);
  let titleSource: 'auto' | 'manual' | undefined;
  if (title !== undefined && (ext.titleSource === 'auto' || ext.titleSource === 'manual')) {
    titleSource = ext.titleSource;
  }
  const struck = ext.struck === true;
  const archived = ext.archived === true || input.rawState === 'archived';
  return {
    title, titleSource, titleUpdatedAt: optPosNum(ext.titleUpdatedAt), note: optStr(ext.note),
    struck, struckReason: struck ? optStr(ext.struckReason) : undefined,
    aiPosition: parseMapNodePosition(ext.aiPosition), archived,
    archivedAt: archived ? optPosNum(ext.archivedAt) : undefined,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: ext.thinkingEffort }),
    hasThinkingEffort: optStr(ext.thinkingEffort) !== undefined,
  };
}

/** 将 sessions 表查询行转换为 StoredSessionSummary 结构。 */
export function buildSessionSummary(dbRow: typeof sessionsTable.$inferSelect): StoredSessionSummary {
  const parsedMeta: SessionMeta = parseExtJsonObject(dbRow.metaJson);
  const originBotId = dbRow.originBotId.trim()
    || 读取扩展文本({ meta: parsedMeta, key: 'originBotId', fallback: dbRow.botId });
  const currentBotId = dbRow.currentBotId.trim()
    || 读取扩展文本({ meta: parsedMeta, key: 'currentBotId', fallback: dbRow.botId });
  const handledBotIds = parseHandledBotIdsJson({
    rawJson: dbRow.handledBotIds, ensureIds: [originBotId, currentBotId, dbRow.botId],
  });
  const workspaceId = dbRow.workspaceId.trim()
    || 读取扩展文本({ meta: parsedMeta, key: 'workspaceId', fallback: '' })
    || 读取扩展文本({ meta: parsedMeta, key: 'workspace', fallback: '' })
    || dbRow.workspace.trim();
  const extState = parseSessionExtState({ rawExtJson: dbRow.extJson, rawState: dbRow.state });
  let thinkingEffort = extState.thinkingEffort;
  if (!extState.hasThinkingEffort && Object.hasOwn(parsedMeta, 'thinkingEffort')) {
    thinkingEffort = recordUtils.normalizeThinkingEffort({ value: parsedMeta.thinkingEffort });
  }
  const dispatcherFields = extractDispatcherMetaFields(parsedMeta);
  return {
    id: dbRow.id, botId: dbRow.botId, botName: dbRow.botName, originBotId, currentBotId, handledBotIds,
    workspace: dbRow.workspace, workspaceId, kind: dbRow.kind, channel: dbRow.channel, model: dbRow.model,
    state: parseOptionalSessionState(dbRow.state) ?? 'idle', steps: dbRow.steps, reply: dbRow.reply,
    title: extState.title, titleSource: extState.titleSource, note: extState.note, struck: extState.struck,
    struckReason: extState.struckReason, aiPosition: extState.aiPosition, archived: extState.archived,
    archivedAt: extState.archivedAt, thinkingEffort, ...dispatcherFields, meta: parsedMeta,
    createdAt: dbRow.createdAt, updatedAt: dbRow.updatedAt,
  };
}

/** 将 messages 表记录行还原为 SessionMessage 对象。 */
export function buildSessionMessage(msgRow: typeof messagesTable.$inferSelect): SessionMessage {
  let role: 'user' | 'assistant' | 'toolResult' = 'user';
  if (msgRow.role === 'assistant' || msgRow.role === 'toolResult') role = msgRow.role;
  return {
    role, text: msgRow.text, toolCalls: parseToolCallsJson(msgRow.toolCallsJson),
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
  const str = (key: string): string => recordUtils.readStringField({ record: row, keys: [key] });
  let role: 'user' | 'assistant' | 'toolResult' | 'system' = 'user';
  if (row.role === 'assistant' || row.role === 'toolResult' || row.role === 'system') role = row.role;

  let toolCalls = parseToolCallsJson(row.tool_calls_json);
  const rawLegacyCallId = str('tool_call_id');
  let toolCallId = rawLegacyCallId.length > 0 ? rawLegacyCallId : undefined;
  let isError: boolean | undefined;
  if (role === 'toolResult' && row.is_error !== undefined) isError = Number(row.is_error) === 1;

  const extObj = parseExtJsonObject(row.ext_json);
  if (Array.isArray(extObj.toolCalls) && extObj.toolCalls.length > 0) toolCalls = extObj.toolCalls as ToolCall[];
  if (typeof extObj.toolCallId === 'string' && extObj.toolCallId.length > 0) toolCallId = extObj.toolCallId;
  if (typeof extObj.isError === 'boolean') isError = extObj.isError;

  const sessionExt = parseExtJsonObject(row.session_ext_json);
  const sessionMeta = parseExtJsonObject(row.session_meta_json);
  const rawEffort = optStr(sessionExt.thinkingEffort) ?? sessionMeta.thinkingEffort;
  const dispatcherFields = extractDispatcherMetaFields(sessionMeta);
  const topicTitle = optStr(sessionExt.title) ?? optStr(sessionMeta.title);
  let sessionSteps: number | undefined;
  if (typeof row.session_steps === 'number' && Number.isFinite(row.session_steps)) sessionSteps = row.session_steps;
  let createdAt = 0;
  if (typeof row.created_at === 'number' && Number.isFinite(row.created_at)) createdAt = row.created_at;

  return {
    id: str('id'), botId: str('bot_id'), sessionId: str('session_id'), sender: str('sender'),
    role, channel: normalizeBotChannel(str('channel')),
    content: typeof row.content === 'string' ? row.content : '',
    createdAt, toolCalls, toolCallId, isError,
    sessionState: parseOptionalSessionState(row.session_state), sessionSteps,
    sessionModel: optStr(row.session_model),
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: rawEffort }),
    ...(dispatcherFields.dispatcherSessionId !== undefined && {
      dispatcherSessionId: dispatcherFields.dispatcherSessionId,
    }),
    ...(topicTitle !== undefined ? { topicTitle } : {}),
    ...(dispatcherFields.sessionRole !== undefined ? { sessionRole: dispatcherFields.sessionRole } : {}),
  };
}

/** 格式化会话落库单行轨迹摘要。 */
export function formatSessionWriteSummary(session: SessionInstance): string {
  const { state, steps, model } = session.row;
  const ws = session.getWorkspaceId() || 'default';
  return `sessions表入队更新 state=${state} steps=${String(steps)} model=${model} workspace=${ws}`;
}

/** 格式化消息落库单行轨迹摘要（脱敏并截断至 40 字符）。 */
export function formatMessageWriteSummary(message: SessionMessage): string {
  const scrubbed = recordUtils.scrubSecretText({ text: message.text });
  const preview = recordUtils.clipSingleLine({ text: scrubbed, maxChars: 40 });
  let toolSuffix = '';
  if (message.toolCalls && message.toolCalls.length > 0) toolSuffix = ` tools=${String(message.toolCalls.length)}`;
  return `messages表入队写入 role=${message.role} text="${preview}"${toolSuffix}`;
}
