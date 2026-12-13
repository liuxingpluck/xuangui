/**
 * 积木 AI 统一渠道收件核心逻辑（归属 `bots` 插件目录，v0.8.106）：
 * 1. 核心职责：统一收口入站正文校验、Bot/模型与次高思考档位解析、跨工作区分叉拦截、1 秒连发合并、
 *    20 位并发会话创建、`appendMessage` 入队与开跑；
 * 2. 外置中继分流：以 Drizzle `sqliteTable` 单源维护 `relay_messages` 表结构，命中 `relayWorker` 时自动写入中继队列；
 * 3. 核心导出：`relayMessagesTable`、`注册外置中继数据表`、`接收渠道消息`；
 * 4. 上下游协作：由 `src/plugins/bots/Index.ts` 调用，并协同 `resources`、`sessions`、`sessionStore`、`store`
 *    以及 `HarnessPrompt.ts` 的外置中继路由解析器。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  ConfigSnapshot,
  EntryTraceSnapshot,
  MergedTurn,
  MergeMessageInput,
  MergeOutcome,
  ReceiveMessageInput,
  RelayInboxCreatedPayload,
  SessionInstance,
  ThinkingEffort,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docTextUtils from '../../utils/DocTextUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as modelCapabilities from '../ch_web_api/HttpCore.ts';
import * as relayRouting from './HarnessPrompt.ts';

//==========================================================
// 一、保留元数据键与外置中继表 Drizzle Schema
//==========================================================

/** 系统保留会话元数据键集合（禁止入站 `metadata` 透传覆盖以防越权伪造归属）。 */
const RESERVED_META_KEYS = new Set([
  'scopeKey', 'botId', 'botName', 'workspace', 'workspaceId', 'channel', 'sender',
  'forkFromSessionId', 'originBotId', 'currentBotId', 'handledBotIds', 'maxSteps',
  'entryTrace', 'appId', 'thinkingEffort', 'executionMode',
]);

/** 外置中继收件表 Drizzle Schema（全仓唯一建表真相源）。 */
export const relayMessagesTable = sqliteCore.sqliteTable('relay_messages', {
  id: sqliteCore.integer('id').primaryKey({ autoIncrement: true }),
  workerId: sqliteCore.text('worker_id').notNull().default(''),
  botId: sqliteCore.text('bot_id').notNull().default(''),
  sourceChannel: sqliteCore.text('source_channel').notNull().default('api'),
  sessionId: sqliteCore.text('session_id').notNull().default(''),
  text: sqliteCore.text('text').notNull().default(''),
  feishuMetaJson: sqliteCore.text('feishu_meta_json').notNull().default(''),
  defaultChannelsJson: sqliteCore.text('default_channels_json').notNull().default('["web"]'),
  state: sqliteCore.text('state').notNull().default('pending'),
  replyText: sqliteCore.text('reply_text').notNull().default(''),
  createdAt: sqliteCore.integer('created_at').notNull(),
  repliedAt: sqliteCore.integer('replied_at').notNull().default(0),
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),
});

/** 外置中继按状态+工作节点+自增 ID 拉取的联合索引建表语句。 */
const RELAY_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_relay_messages_state_worker ON relay_messages (state, worker_id, id ASC);';
/** 外置中继收件插入语句。 */
const RELAY_INSERT_SQL = 'INSERT INTO relay_messages (worker_id, bot_id, source_channel, session_id, text,'
  + ' feishu_meta_json, default_channels_json, state, reply_text, created_at, replied_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

//==========================================================
// 二、外置中继表注册、入库分流与同工作区分叉校验
//==========================================================

/** 向 Store 按 Drizzle Schema 单点幂等登记 relay_messages 收件表与联合索引。 */
export function 注册外置中继数据表(input: { readonly bus: busService.Bus /** 总线实例 */ }): void {
  const isStoreOnline = input.bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['store'],
    reason: '启动单点注册 relay_messages 表前检测 store 插件是否在线',
  });
  if (!isStoreOnline) return;

  input.bus.CallFn({
    from: 'bots', plugin: 'store', fn: 'registerDrizzleTable',
    args: [{ plugin: 'bots', table: relayMessagesTable, indexes: [RELAY_INDEX_SQL] }],
    reason: '初始化：按 Drizzle Schema 单源注册外置中继收件箱 relay_messages 表与联合索引',
  });
}

/** 为外置中继收件正文追加本作用域内可提取文档的纯文本内容与远端 HTTP 读取提示（不污染会话原文气泡）。 */
function enrichRelayTextWithAttachments(
  bus: busService.Bus,
  session: SessionInstance,
  config: ConfigSnapshot,
  botId: string,
  workspace: string,
  text: string,
): string {
  if (!text.includes('channels/') && !text.includes('/api/attachments/att_')) return text;
  const parts = [text];
  try {
    const channelsRoot = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
      reason: '外置中继收件自动提取本作用域文档附件正文',
    });
    const isMaster = !boardRoomUtils.isNonMasterSession({ config, session, botId });
    const extraChildBotIds = boardRoomUtils.listAccessibleSubBotIds({ config, botId, isMaster });
    const allowedChannelDirs = docTextUtils.buildAllowedChannelDirs({ botId, workspace, extraChildBotIds });
    const extracted = docTextUtils.resolveScopedAttachmentExtracts({
      channelsRoot, messageTexts: [text], allowedChannelDirs,
    });
    if (extracted.length > 0) parts.push(extracted);
  } catch {
    /* 提取失败不阻塞外置中继正常投递 */
  }
  if (text.includes('channels/')) {
    parts.push('[远端附件读取接口: GET /api/attachments/channel?format=text|raw&path=<附件相对路径>]');
  }
  return parts.join('\n\n');
}

/** 将外置模式机器人收到的消息落盘至 relay_messages 表，供外置程序拉取。 */
function 写入外置中继收件(input: {
  readonly bus: busService.Bus;                                              /** 总线实例 */
  readonly workerId: string;                                                 /** 目标外置程序标识 */
  readonly botId: string;                                                    /** 机器人 ID */
  readonly channel: string;                                                  /** 来源渠道 */
  readonly sessionId: string;                                                /** 20 位会话编号 */
  readonly text: string;                                                     /** 消息正文 */
  readonly metadata?: Record<string, unknown>;                               /** 可选渠道元数据 */
  readonly onRelayEnqueued?: (payload: RelayInboxCreatedPayload) => void;    /** 可选唤醒回调 */
}): void {
  const isStoreOnline = input.bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['store'], reason: '外置模式入站分流前检测 store 插件是否在线',
  });
  if (!isStoreOnline) return;

  let defaultChannels = ['web'];
  let feishuMetaJson = '';
  if (input.channel === 'feishu') {
    defaultChannels = ['feishu', 'web'];
    const metaObj = recordUtils.toPlainObject(input.metadata);
    const appId = recordUtils.readStringField({ record: metaObj, keys: ['appId', 'app_id'] });
    const chatId = recordUtils.readStringField({ record: metaObj, keys: ['chatId', 'chat_id'] });
    const messageId = recordUtils.readStringField({ record: metaObj, keys: ['messageId', 'message_id'] });
    if (appId.length > 0 || chatId.length > 0 || messageId.length > 0) {
      feishuMetaJson = JSON.stringify({ appId, chatId, messageId });
    }
  }

  input.bus.CallFn({
    from: 'bots', plugin: 'store', fn: 'runSql',
    args: [{
      sql: RELAY_INSERT_SQL,
      params: [
        input.workerId, input.botId, input.channel, input.sessionId, input.text,
        feishuMetaJson, JSON.stringify(defaultChannels), 'pending', '', Date.now(), 0,
      ],
    }],
    reason: '外置模式入站分流：将消息写入 relay_messages 供外置程序拉取',
  });
  input.onRelayEnqueued?.({ workerId: input.workerId, botId: input.botId, sessionId: input.sessionId });
}

/** 校验同工作区分叉边界：归档或跨工作区父会话均直接抛 409 拒绝。 */
async function 校验同工作区分叉(
  bus: busService.Bus,
  forkFromSessionId: string,
  targetWorkspace: string,
): Promise<void> {
  if (forkFromSessionId.length === 0) return;

  let parentWsId = '';
  let parentState = '';
  let parentArchived = false;
  const isStoreOnline = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
    reason: '校验分叉父会话前检测 session-store 是否在线',
  });
  if (isStoreOnline) {
    const info = await bus.CallFn({
      from: 'bots', plugin: 'sessionStore', fn: 'getSessionWorkspaceInfo', args: [forkFromSessionId],
      reason: '查询分叉来源父会话的工作区归属与状态，拦截跨工作区分叉',
    });
    if (info !== undefined) {
      parentWsId = info.workspaceId;
      parentState = info.state;
      parentArchived = info.archived === true;
    }
  } else {
    const mem = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'peek', args: [forkFromSessionId], reason: '纯内存模式下只读核验分叉来源父会话的工作区归属',
    });
    if (mem !== undefined) {
      parentWsId = mem.getWorkspaceId();
      parentState = mem.row.state;
      parentArchived = mem.row.archived === true || mem.读取扩展数据('archived') === true;
    }
  }

  if (parentState === 'archived' || parentArchived) {
    const err = new Error(`禁止分叉已归档会话：${forkFromSessionId}`) as Error & { statusCode?: number };
    err.statusCode = 409;
    throw err;
  }
  if (parentWsId.length > 0 && parentWsId !== targetWorkspace) {
    const err = new Error(
      `禁止跨工作区分叉会话：父会话属于 ${parentWsId}，当前机器人工作区为 ${targetWorkspace}`,
    ) as Error & { statusCode?: number };
    err.statusCode = 409;
    throw err;
  }
}

//==========================================================
// 三、统一渠道收件主流程
//==========================================================

/**
 * 统一渠道收件核心流程：校验正文、解析机器人/模型与次高思考档位、1 秒窗口合并并创建 20 位并发会话开跑。
 * 调用方：由 `Bots.receiveMessage` 独占调用，供 Web / 飞书 / CLI / 定时调度全部渠道共享。
 */
export async function 接收渠道消息(params: {
  readonly bus: busService.Bus;                                                  /** 总线实例 */
  readonly mergeMessage: (input: MergeMessageInput) => Promise<MergeOutcome>;    /** 1 秒合并窗口函数 */
  readonly input: ReceiveMessageInput;                                           /** 标准入站收件参数 */
  readonly onRelayEnqueued?: (payload: RelayInboxCreatedPayload) => void;        /** 可选中继唤醒回调 */
}): Promise<MergeOutcome> {
  // 1. 校验消息正文与可选 20 位分叉编号，解析机器人、模型并校验同工作区分叉边界
  const { input, bus } = params;
  if (typeof input !== 'object' || input === null || typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new Error('消息正文不能为空');
  }

  const channel = recordUtils.readNonEmptyText({ value: input.channel, fallback: 'web' });
  const sender = recordUtils.readNonEmptyText({ value: input.sender, fallback: 'user' });
  const scopeKey = recordUtils.readNonEmptyText({ value: input.scopeKey });
  const sessionKind = recordUtils.readNonEmptyText({ value: input.sessionKind, fallback: 'front' });
  let forkId = '';
  if (typeof input.forkFromSessionId === 'string') forkId = input.forkFromSessionId.trim();
  if (forkId.length > 0 && !recordUtils.ID20_RE.test(forkId)) {
    throw new Error('无效的 forkFromSessionId，必须为 20 位数字');
  }

  const bot = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'resolveBotAndModel', args: [{ botId: input.botId, model: input.model }],
    reason: '统一收件：按优先级解析目标机器人、默认工作区、模型与外置工作节点',
  });
  await 校验同工作区分叉(bus, forkId, bot.workspace);


  // 2. 推导思考强度档位、清洗透传元数据、归一化入站追踪快照并构造 1 秒合并分组键
  let thinkingEffort: ThinkingEffort = recordUtils.normalizeThinkingEffort({ value: input.thinkingEffort });
  if (thinkingEffort === 'default') {
    const config = bus.ReadVal({
      from: 'bots', plugin: 'resources', key: 'config', reason: '读取配置快照按目标模型解析默认次高思考强度档位',
    });
    const resolvedDefault = modelCapabilities.resolveCachedDefaultThinkingLevel({ config, fullModel: bot.model });
    if (resolvedDefault !== '') thinkingEffort = resolvedDefault;
  }

  const executionMode: 'auto' | 'approve' = input.executionMode === 'auto' ? 'auto' : 'approve';
  const meta: Record<string, unknown> = {};
  const rawMetadata = recordUtils.isPlainObject(input.metadata) ? input.metadata : {};
  for (const [key, value] of Object.entries(rawMetadata)) {
    if (!recordUtils.RESERVED_PROTO_KEYS.has(key) && !RESERVED_META_KEYS.has(key)) meta[key] = value;
  }
  Object.assign(meta, {
    botId: bot.botId, botName: bot.botName, workspace: bot.workspace, workspaceId: bot.workspace,
    channel, sender, originBotId: bot.botId, currentBotId: bot.botId, handledBotIds: [bot.botId],
    thinkingEffort, executionMode,
  });
  if (scopeKey.length > 0) meta.scopeKey = scopeKey;
  if (forkId.length > 0) meta.forkFromSessionId = forkId;

  let rawEntryTrace: EntryTraceSnapshot | undefined = input.entryTrace;
  if (rawEntryTrace === undefined && recordUtils.isPlainObject(input.metadata)) {
    rawEntryTrace = input.metadata.entryTrace as EntryTraceSnapshot | undefined;
  }
  const entryTrace = tracer.NormalizeEntryTrace({ raw: rawEntryTrace, fallbackChannel: channel });

  const customKey = recordUtils.readNonEmptyText({ value: input.mergeKey });
  let mergeKey: string;
  if (customKey.length > 0) {
    mergeKey = JSON.stringify([
      'custom', `${channel}:${bot.botId}:${scopeKey}:${customKey}`,
      sender, bot.model, sessionKind, thinkingEffort, forkId,
    ]);
  } else {
    mergeKey = JSON.stringify([
      'default', channel, bot.botId, scopeKey,
      sender, bot.model, sessionKind, thinkingEffort, forkId,
    ]);
  }


  // 3. 定义窗口收口派发回调：按需走外置中继收件分流，否则创建 20 位并发会话并立即开跑
  const dispatch = async (mergedText: string): Promise<MergedTurn> => {
    const routeConfig = bus.ReadVal({
      from: 'bots', plugin: 'resources', key: 'config', reason: '读取配置快照解析飞书好友私聊、群聊与前缀多路外置中继路由',
    });
    const resolvedRoute = relayRouting.解析外置中继路由({
      config: routeConfig, botId: bot.botId, defaultWorker: bot.relayWorker,
      channel, sender, metadata: input.metadata, text: mergedText,
    });
    let sessionModel = bot.model;
    if (resolvedRoute.workerId.length > 0) {
      meta.relayWorker = resolvedRoute.workerId;
      sessionModel = `external/${resolvedRoute.workerId}`;
    }
    const session = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'create',
      args: [{
        kind: sessionKind, model: sessionModel, thinkingEffort,
        originBotId: bot.botId, currentBotId: bot.botId, handledBotIds: [bot.botId], meta, entryTrace,
      }],
      reason: '统一渠道收件：窗口收口后新建 20 位并发会话并开跑',
    });

    if (resolvedRoute.workerId.length > 0) {
      session.send(resolvedRoute.text);
      session.标记运行中();
      const relayText = enrichRelayTextWithAttachments(
        bus, session, routeConfig, bot.botId, bot.workspace, resolvedRoute.text,
      );
      写入外置中继收件({
        bus, workerId: resolvedRoute.workerId, botId: bot.botId, channel,
        sessionId: session.row.id, text: relayText,
        metadata: input.metadata, onRelayEnqueued: params.onRelayEnqueued,
      });
      return { session, runResult: Promise.resolve(session.row) };
    }

    session.appendMessage({ content: resolvedRoute.text });
    return { session, runResult: session.run() };
  };

  return params.mergeMessage({ key: mergeKey, text: input.text, dispatch });
}
