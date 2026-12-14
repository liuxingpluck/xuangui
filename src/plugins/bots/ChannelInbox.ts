/** 渠道收件所需的分叉校验、中继表和附件操作。派发顺序在 flow/B1_Message。 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type * as busService from '../../Bus.ts';
import type {
  ConfigSnapshot,
  RelayInboxCreatedPayload,
  SessionInstance,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docTextUtils from '../../utils/DocTextUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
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


// ======================================= 二、外置中继表注册、入库分流与同工作区分叉校验 =======================================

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
export function enrichRelayTextWithAttachments({ bus, session, config, botId, workspace, text }: {
  bus: busService.Bus;         /** 跨插件调用 */
  session: SessionInstance;    /** 目标会话 */
  config: ConfigSnapshot;      /** 当前配置 */
  botId: string;               /** 机器人编号 */
  workspace: string;           /** 已验证的工作区 */
  text: string;                /** 消息正文 */
}): string {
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
export function 写入外置中继收件(input: {
  readonly bus: busService.Bus;                                              /** 总线实例 */
  readonly workerId: string;                                                 /** 目标外置程序标识 */
  readonly botId: string;                                                    /** 机器人 ID */
  readonly channel: string;                                                  /** 来源渠道 */
  readonly sessionId: string;                                                /** 20 位会话编号 */
  readonly text: string;                                                     /** 消息正文 */
  readonly metadata?: Record<string, unknown>;                               /** 可选渠道元数据 */
}): RelayInboxCreatedPayload | undefined {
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
  return { workerId: input.workerId, botId: input.botId, sessionId: input.sessionId };
}

/** 校验同工作区分叉边界：归档或跨工作区父会话均直接抛 409 拒绝。 */
export async function 校验同工作区分叉({ bus, forkFromSessionId, targetWorkspace }: {
  bus: busService.Bus;          /** 跨插件调用 */
  forkFromSessionId: string;    /** 来源会话 */
  targetWorkspace: string;      /** 目标工作区 */
}): Promise<void> {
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
