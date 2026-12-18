/** 飞书渠道配置解析、SDK 长连接运行时、消息解析、入站媒体引擎与分片回复。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  BotConfig, ConfigSnapshot, FeishuReconnectInput, FeishuReconnectResult, FeishuStatusSnapshot,
} from '../../types/Types.ts';
import { resolveBoundFeishuBot } from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

export const DEFAULT_PING_TIMEOUT_SEC = 10;
export const WS_HANDSHAKE_TIMEOUT_MS = 20_000;
export const SDK_LOGGER_WARN_LEVEL = 2;
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_MEDIA_BYTES = 50 * 1024 * 1024;
export const DEFAULT_REPLY_CHUNK_CHARS = 3500;

const MIN_PING_TIMEOUT_SEC = 1;
const MAX_PING_TIMEOUT_SEC = 300;
const APP_ID_PREFIX_CHARS = 6;
const SDK_LOG_MAX_CHARS = 260;
const MAX_POST_MEDIA_REFS = 16;
const MAX_QUOTED_CHARS = 500;
const AT_TAG_RE = /<at\b[^>]*user_id=["']([^"']*)["'][^>]*>([\s\S]*?)<\/at>/giu;
const SELF_CLOSING_AT_TAG_RE = /<at\b[^>]*\/>/giu;
const MIME_TO_EXT = new Map<string, string>([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['application/pdf', '.pdf'], ['application/zip', '.zip'], ['application/x-zip-compressed', '.zip'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['audio/wav', '.wav'], ['audio/opus', '.opus'], ['audio/ogg', '.ogg'],
  ['video/mp4', '.mp4'], ['text/plain', '.txt'],
]);

/** 单个飞书应用配置条目。 */
export interface FeishuAppConfig {
  readonly enabled: boolean;                     /** 是否启用 */
  readonly appId: string;                        /** 飞书 App ID */
  readonly appSecret: string;                    /** 飞书 App Secret */
  readonly botId: string;                        /** 绑定默认机器人 ID */
  readonly allowedOpenIds: readonly string[];    /** 允许通信的 open_id 白名单 */
  readonly allowAllUsers?: boolean;              /** 是否开放所有飞书用户 */
}

/** 飞书渠道总配置快照。 */
export interface FeishuConfig {
  readonly enabled: boolean;                    /** 渠道总开关 */
  readonly ownerOpenIds: readonly string[];     /** 主人 open_id 列表 */
  readonly allowAllUsers?: boolean;             /** 全局开放开关 */
  readonly pingTimeoutSec: number;              /** WS 心跳超时秒数 */
  readonly apps: readonly FeishuAppConfig[];    /** 多应用配置列表 */
}

/** 飞书 WSClient 最小运行契约。 */
export interface FeishuWsClientLike {
  start: (p: unknown) => Promise<void>;                                   /** 启动长连接 */
  close: (p?: unknown) => void;                                           /** 关闭长连接 */
  getConnectionStatus?: () => { readonly state?: string } | undefined;    /** 查询连接状态 */
}

/** 飞书事件分发器最小契约。 */
export interface FeishuDispatcherLike {
  register: (h: Record<string, (d: unknown) => unknown>) => unknown;  /** 注册事件回调 */
}

/** 可注入的飞书 SDK 客户端与长连接工厂契约。 */
export interface FeishuSdkFactory {
  readonly createClient: (opts: Record<string, unknown>) => Promise<larkSdk.Client>;              /** 创建 OpenAPI 客户端 */
  readonly createDispatcher: (opts: Record<string, unknown>) => Promise<FeishuDispatcherLike>;    /** 创建事件分发器 */
  readonly createWsClient: (opts: Record<string, unknown>) => Promise<FeishuWsClientLike>;        /** 创建 WSClient */
}

/** 单个飞书应用长连接运行态条目。 */
export interface FeishuAppRuntimeEntry {
  readonly app: FeishuAppConfig;               /** 对应应用配置 */
  readonly appIdPrefix: string;                /** 脱敏 App ID 前缀 */
  botOpenId: string;                           /** 探测到的机器人自身 open_id */
  client: larkSdk.Client | undefined;          /** OpenAPI 客户端实例 */
  wsClient: FeishuWsClientLike | undefined;    /** WSClient 实例 */
  connected: boolean;                          /** 是否已连通 */
  sdkState: string;                            /** SDK 连接状态文本 */
  lastEventAt: number;                         /** 最近事件时间戳 */
  processedCount: number;                      /** 累计处理消息数 */
  reconnectCount: number;                      /** 累计重连次数 */
  lastError: string;                           /** 最近一次脱敏错误信息 */
}

/** 飞书入站事件处理回调签名。 */
export type FeishuInboundFn = (p: {
  readonly entry: FeishuAppRuntimeEntry;    /** 来源应用运行态条目 */
  readonly event: unknown;                  /** 原始飞书事件载荷 */
}) => Promise<void>;

/** 飞书入站媒体引用描述符。 */
export interface FeishuMediaDescriptor {
  readonly kind: 'image' | 'file' | 'audio' | 'media';    /** 媒体类别 */
  readonly fileKey: string;                               /** 飞书文件或图片 Key */
  readonly resourceType: 'image' | 'file';                /** 下载接口资源类型 */
  readonly fileName: string;                              /** 原始文件名 */
  readonly durationMs?: number;                           /** 可选音视频时长毫秒 */
  readonly token: string;                                 /** 正文占位标记 */
}

/** 解析并鉴权后的飞书入站事件结果。 */
export interface ParsedFeishuInbound {
  readonly boundBotId?: string;                            /** 命中明确绑定时使用的机器人 */
  readonly accepted: boolean;                              /** 是否通过白名单与过滤 */
  readonly reason: string;                                 /** 放行或拒绝原因 */
  readonly messageId: string;                              /** 飞书消息 ID */
  readonly chatId: string;                                 /** 聊天 ID */
  readonly chatType: string;                               /** 聊天类型（p2p / group） */
  readonly senderOpenId: string;                           /** 发送者 open_id */
  readonly messageType: string;                            /** 消息类型 */
  readonly parentId: string;                               /** 可选引用父消息 ID */
  readonly isOwner: boolean;                               /** 是否命中主人白名单 */
  readonly scopeKey: string;                               /** 会话隔离域键 */
  readonly mergeKey: string;                               /** 连发合帧键 */
  readonly text: string;                                   /** 清洗后消息正文 */
  readonly mediaRefs: readonly FeishuMediaDescriptor[];    /** 提取出的媒体引用清单 */
}

/** 飞书智能自适应出站消息类型（纯文本气泡 / 富文本 md 气泡 / Card 2.0 卡片）。 */
export type FeishuAutoMsgType = 'text' | 'post' | 'interactive';

/** 安全强制关闭单个飞书 WSClient 实例。 */
function closeWsSafely(ws: FeishuWsClientLike | undefined): void {
  if (ws !== undefined) { try { ws.close({ force: true }); } catch { /* 忽略关闭异常 */ } }
}

/** 判定给定用户 ID 或名称是否命中当前机器人自身身份。 */
function isBotIdentity(uid: string, uname: string, botOpenId: string, botName: string): boolean {
  if (botOpenId.length > 0 && uid === botOpenId) return true;
  return botName.length > 0 && uname.toLowerCase() === botName.toLowerCase();
}

/** 在不超过富文本媒体上限前提下追加一条媒体引用。 */
function pushMediaRef(list: FeishuMediaDescriptor[], ref: FeishuMediaDescriptor): void {
  if (list.length < MAX_POST_MEDIA_REFS) list.push(ref);
}

/** 裁剪非空字符串快捷函数。 */
function txt(value: unknown): string { return recordUtils.readNonEmptyText({ value }); }

/** 从记录读取候选字符串字段快捷函数。 */
function str(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}


// ======================================= 1. 飞书配置解析与密钥脱敏 =======================================

/** 读取多别名布尔字段。 */
function readBoolAlias(rec: Record<string, unknown>, keys: readonly string[], fallback: boolean): boolean {
  for (const key of keys) { if (typeof rec[key] === 'boolean') return rec[key]; }
  return fallback;
}

/** 读取多别名字符串列表字段。 */
function readStrListAlias(rec: Record<string, unknown>, keys: readonly string[]): string[] {
  for (const key of keys) { if (Array.isArray(rec[key])) return recordUtils.readStringList(rec[key]); }
  return [];
}

/** 解析单个飞书应用配置条目。 */
function parseSingleApp(rawApp: Record<string, unknown>, defaultAllowAllUsers: boolean): FeishuAppConfig {
  return {
    enabled: readBoolAlias(rawApp, ['enabled'], true),
    appId: str(rawApp, ['app_id', 'appId']),
    appSecret: str(rawApp, ['app_secret', 'appSecret']),
    botId: str(rawApp, ['bot_id', 'botId', 'bot', 'default_bot']),
    allowedOpenIds: readStrListAlias(rawApp, ['allowed_open_ids', 'allowedOpenIds']),
    allowAllUsers: readBoolAlias(rawApp, ['allow_all_users', 'allowAllUsers'], defaultAllowAllUsers),
  };
}

/** 解析 `config.yaml` 中的 `channels.feishu` 配置，兼容单应用扁平字段与多应用 `apps` 数组格式。 */
export function parseFeishuConfig(input: { readonly config: ConfigSnapshot /** 配置快照 */ }): FeishuConfig {
  const chA = recordUtils.toPlainObject(input.config.channels).feishu;
  const chB = recordUtils.toPlainObject(input.config.raw.channels).feishu;
  let rawRecord: Record<string, unknown> | undefined;
  if (recordUtils.isPlainObject(chA)) rawRecord = chA;
  else if (recordUtils.isPlainObject(chB)) rawRecord = chB;
  if (rawRecord === undefined) {
    return {
      enabled: false, ownerOpenIds: [], allowAllUsers: false, pingTimeoutSec: DEFAULT_PING_TIMEOUT_SEC, apps: [],
    };
  }
  const enabled = readBoolAlias(rawRecord, ['enabled'], false);
  const ownerOpenIds = readStrListAlias(rawRecord, ['owner_open_ids', 'ownerOpenIds']);
  const allowAllUsers = readBoolAlias(rawRecord, ['allow_all_users', 'allowAllUsers'], false);
  let pingTimeoutSec = DEFAULT_PING_TIMEOUT_SEC;
  const rawPing = rawRecord.ping_timeout_sec ?? rawRecord.pingTimeoutSec;
  if (typeof rawPing === 'number' && Number.isFinite(rawPing)) {
    pingTimeoutSec = Math.min(MAX_PING_TIMEOUT_SEC, Math.max(MIN_PING_TIMEOUT_SEC, Math.floor(rawPing)));
  }
  const apps: FeishuAppConfig[] = [];
  if (Array.isArray(rawRecord.apps)) {
    for (const item of rawRecord.apps) {
      if (recordUtils.isPlainObject(item)) apps.push(parseSingleApp(item, allowAllUsers));
    }
  } else {
    const single = parseSingleApp(rawRecord, allowAllUsers);
    if (single.appId.length > 0 || single.appSecret.length > 0 || single.botId.length > 0) apps.push(single);
  }
  if (enabled && apps.some((a) => a.enabled && (!a.appId || !a.appSecret || !a.botId))) {
    throw new Error('channels.feishu 已启用的应用缺少必填字段 app_id / app_secret / bot_id');
  }
  return { enabled, ownerOpenIds, allowAllUsers, pingTimeoutSec, apps };
}

/** 生成飞书应用 ID 脱敏前缀（前 6 位）。 */
export function maskAppId(input: { readonly appId: string /** 应用 ID */ }): string {
  const clean = input.appId.trim();
  return clean.length === 0 ? '' : `${clean.slice(0, APP_ID_PREFIX_CHARS)}****`;
}

/** 对文本擦除所有显式应用密钥、Bearer 令牌、sk-* 密钥与 URL 凭据。 */
export function sanitizeSecretText(input: {
  readonly text: string;                   /** 待脱敏原始文本 */
  readonly secrets?: readonly string[];    /** 可选应用密钥列表 */
}): string {
  return recordUtils.scrubSecretText({ text: input.text, extraSecrets: input.secrets });
}

/** 脱敏飞书配置快照（完整打码 app_secret）。 */
export function maskFeishuConfig(input: { readonly feishuConfig: FeishuConfig /** 飞书配置 */ }): Record<string, unknown> {
  const cfg = input.feishuConfig;
  return {
    enabled: cfg.enabled, owner_open_ids: [...cfg.ownerOpenIds],
    allow_all_users: cfg.allowAllUsers === true, ping_timeout_sec: cfg.pingTimeoutSec,
    apps: cfg.apps.map((app) => ({
      enabled: app.enabled, app_id: maskAppId({ appId: app.appId }),
      app_secret: app.appSecret.length > 0 ? '***' : '', bot_id: app.botId,
      allowed_open_ids: [...app.allowedOpenIds], allow_all_users: app.allowAllUsers === true,
    })),
  };
}


// ======================================= 2. SDK 脱敏日志器、WS 参数构造与默认工厂 =======================================

/** 构造脱敏 SDK 日志适配器（静默 info/debug/trace，先全量擦除密钥再截断）。 */
export function createSafeSdkLogger(
  input: { readonly getSecrets: () => readonly string[] /** 密钥读取函数 */ },
): larkSdk.Logger {
  const formatLine = (parts: readonly unknown[]): string => {
    const out: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') out.push(part);
      else if (part instanceof Error) out.push(part.message);
      else if (recordUtils.isPlainObject(part) && typeof part.message === 'string') out.push(part.message);
    }
    return sanitizeSecretText({ text: out.join(' '), secrets: input.getSecrets() }).slice(0, SDK_LOG_MAX_CHARS);
  };
  const emit = (fn: (msg: string) => void) => (...parts: unknown[]): void => {
    const line = formatLine(parts);
    if (line.length > 0) fn(`[ch_feishu:sdk] ${line}`);
  };
  return {
    error: emit(console.error), warn: emit(console.warn),
    info: () => undefined, debug: () => undefined, trace: () => undefined,
  };
}

/** 构造基于真实 @larksuiteoapi/node-sdk WSClient 签名的初始化参数（强制 wsConfig.pingTimeout >= 1）。 */
export function buildWsClientOptions(input: {
  readonly app: FeishuAppConfig;             /** 应用配置 */
  readonly pingTimeoutSec: number;           /** 心跳超时秒数 */
  readonly logger: larkSdk.Logger;           /** 脱敏日志器 */
  readonly onReady: () => void;              /** 就绪回调 */
  readonly onReconnecting: () => void;       /** 重连中回调 */
  readonly onReconnected: () => void;        /** 重连成功回调 */
  readonly onError: (err: Error) => void;    /** 连接错误回调 */
}): Record<string, unknown> & { readonly wsConfig: { readonly pingTimeout: number } } {
  let safePingTimeout = DEFAULT_PING_TIMEOUT_SEC;
  if (typeof input.pingTimeoutSec === 'number' && Number.isFinite(input.pingTimeoutSec)) {
    safePingTimeout = Math.max(MIN_PING_TIMEOUT_SEC, Math.floor(input.pingTimeoutSec));
  }
  return {
    appId: input.app.appId, appSecret: input.app.appSecret, loggerLevel: SDK_LOGGER_WARN_LEVEL,
    logger: input.logger, autoReconnect: true, handshakeTimeoutMs: WS_HANDSHAKE_TIMEOUT_MS,
    wsConfig: { pingTimeout: safePingTimeout }, onReady: input.onReady, onReconnecting: input.onReconnecting,
    onReconnected: input.onReconnected, onError: input.onError,
  };
}

/** 构造默认基于 @larksuiteoapi/node-sdk 的懒加载客户端工厂。 */
export function createDefaultSdkFactory(): FeishuSdkFactory {
  const load = () => import('@larksuiteoapi/node-sdk');
  return {
    createClient: async (opts) => new (await load()).Client(opts as never),
    createDispatcher: async (opts) => new (await load()).EventDispatcher(opts),
    async createWsClient(opts) {
      const ws = new (await load()).WSClient(opts as never);
      return {
        start: (p) => ws.start(p as Parameters<typeof ws.start>[0]),
        close: (p) => { ws.close(p as Parameters<typeof ws.close>[0]); },
        getConnectionStatus: () => ws.getConnectionStatus(),
      };
    },
  };
}


// ======================================= 3. 飞书多应用长连接与表情运行时管理器 =======================================

/** 飞书多应用长连接与表情运行时管理器。 */
export class FeishuClientRuntime {
  private readonly config: FeishuConfig;
  private readonly onInboundEvent: FeishuInboundFn;
  private readonly sdkFactory: FeishuSdkFactory;
  private disposed = false;
  private readonly entries: FeishuAppRuntimeEntry[];

  /** 构造飞书多应用运行时管理器。 */
  constructor(deps: {
    readonly feishuConfig: FeishuConfig;         /** 飞书总配置 */
    readonly onInboundEvent: FeishuInboundFn;    /** 入站消息处理回调 */
    readonly sdkFactory?: FeishuSdkFactory;      /** 可选自定义 SDK 工厂 */
  }) {
    this.config = deps.feishuConfig;
    this.onInboundEvent = deps.onInboundEvent;
    this.sdkFactory = deps.sdkFactory ?? createDefaultSdkFactory();
    this.entries = this.config.apps.map((app) => ({
      app, appIdPrefix: maskAppId({ appId: app.appId }), botOpenId: '',
      client: undefined, wsClient: undefined, connected: false, sdkState: 'idle',
      lastEventAt: 0, processedCount: 0, reconnectCount: 0, lastError: '',
    }));
  }

  /** 收集当前全部应用密钥供日志与报错脱敏。 */
  private collectSecrets(): string[] {
    return this.entries.map((e) => e.app.appSecret).filter((s) => s.length > 0);
  }

  /** 启动全部已启用应用的 WS 长连接。 */
  async startAll(): Promise<void> {
    if (this.disposed) return;
    await Promise.allSettled(this.entries.filter((e) => e.app.enabled).map((entry) => this.startEntry({ entry })));
  }

  /** 启动或重启单个应用的飞书 WS 长连接（强制保留 `wsConfig.pingTimeout >= 1` 并自动回滚半开连接）。 */
  async startEntry(input: { readonly entry: FeishuAppRuntimeEntry /** 应用条目 */ }): Promise<void> {
    const entry = input.entry;
    this.stopEntry({ entry });
    if (this.disposed || !entry.app.enabled) return;

    const secrets = this.collectSecrets();
    const safeLogger = createSafeSdkLogger({ getSecrets: () => secrets });
    const markFailed = (label: string, err: unknown): void => {
      entry.connected = false;
      entry.sdkState = 'failed';
      entry.lastError = sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
      console.error(`[ch_feishu] ${label} app=${entry.appIdPrefix}: ${entry.lastError}`);
    };
    let createdWs: FeishuWsClientLike | undefined;
    try {
      const client = await this.sdkFactory.createClient({
        appId: entry.app.appId, appSecret: entry.app.appSecret,
        loggerLevel: SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      if (this.disposed) return;
      entry.client = client;
      void this.probeBotOpenId(entry);

      const dispatcher = await this.sdkFactory.createDispatcher({
        loggerLevel: SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      const noop = (): undefined => undefined;
      dispatcher.register({
        'im.message.receive_v1': (data) => {
          if (this.disposed) return;
          entry.lastEventAt = Date.now();
          void Promise.resolve().then(() => this.onInboundEvent({ entry, event: data })).catch((err: unknown) => {
            const safeErr = sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
            entry.lastError = safeErr;
            console.error(`[ch_feishu] 入站派发异常 app=${entry.appIdPrefix}: ${safeErr}`);
          });
        },
        'im.message.message_read_v1': noop, 'im.message.reaction.created_v1': noop,
        'im.message.reaction.deleted_v1': noop, 'im.chat.access_event.bot_p2p_chat_entered_v1': noop,
      });

      const markConnected = (logReady: boolean): void => {
        entry.connected = true;
        entry.sdkState = 'connected';
        entry.lastError = '';
        if (logReady) console.log(`[ch_feishu] WS 已就绪 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
        if (entry.botOpenId.length === 0) void this.probeBotOpenId(entry);
      };
      const wsOptions = buildWsClientOptions({
        app: entry.app, pingTimeoutSec: this.config.pingTimeoutSec, logger: safeLogger,
        onReady: () => markConnected(true),
        onReconnecting: () => { entry.connected = false; entry.sdkState = 'reconnecting'; entry.reconnectCount += 1; },
        onReconnected: () => markConnected(false),
        onError: (err) => markFailed('WS 连接错误', err),
      });
      createdWs = await this.sdkFactory.createWsClient(wsOptions);
      if (this.disposed) { closeWsSafely(createdWs); return; }
      entry.wsClient = createdWs;
      entry.sdkState = 'connecting';
      console.log(`[ch_feishu] 启动 WSClient app=${entry.appIdPrefix} ping=${String(wsOptions.wsConfig.pingTimeout)}s`);
      await createdWs.start({ eventDispatcher: dispatcher });
      this.syncEntryConnectionState(entry);
    } catch (err) {
      closeWsSafely(createdWs);
      if (createdWs !== undefined && entry.wsClient === createdWs) entry.wsClient = undefined;
      markFailed('启动应用失败', err);
    }
  }

  /** 同步 SDK 连接状态至运行条目。 */
  private syncEntryConnectionState(entry: FeishuAppRuntimeEntry): void {
    if (entry.wsClient === undefined) { entry.connected = false; entry.sdkState = 'idle'; return; }
    const status = entry.wsClient.getConnectionStatus?.();
    if (status === undefined || typeof status.state !== 'string') return;
    entry.sdkState = status.state;
    entry.connected = status.state === 'connected';
  }

  /** 手动触发指定或全部已启用应用重连。 */
  async reconnect(input: FeishuReconnectInput = {}): Promise<FeishuReconnectResult> {
    const targetId = txt(input.appId);
    const targets = this.entries.filter((e) => (
      targetId.length > 0 ? (e.app.appId === targetId || e.appIdPrefix === targetId) : e.app.enabled
    ));
    if (targetId.length > 0 && targets.length === 0) throw new Error(`未找到匹配的飞书应用: ${targetId}`);
    const reconnected: string[] = [];
    for (const entry of targets) {
      if (!entry.app.enabled) continue;
      await this.startEntry({ entry });
      reconnected.push(entry.appIdPrefix);
    }
    return { ok: true, reconnected, status: this.getStatus() };
  }

  /** 停止单个应用的 WS 长连接。 */
  stopEntry(input: { readonly entry: FeishuAppRuntimeEntry /** 应用条目 */ }): void {
    const { entry } = input;
    const prevWs = entry.wsClient;
    entry.wsClient = undefined;
    entry.connected = false;
    entry.sdkState = 'idle';
    closeWsSafely(prevWs);
  }

  /** 停机关闭全部应用长连接。 */
  async stopAll(): Promise<void> {
    this.disposed = true;
    for (const entry of this.entries) { this.stopEntry({ entry }); entry.client = undefined; }
  }

  /** 为入站消息添加 Typing 敲键盘表情回执。 */
  async addTypingReaction(
    input: { readonly entry: FeishuAppRuntimeEntry; readonly messageId: string },
  ): Promise<string> {
    if (input.entry.client === undefined || input.messageId.trim().length === 0) return '';
    try {
      const res = await input.entry.client.im.v1.messageReaction.create({
        path: { message_id: input.messageId }, data: { reaction_type: { emoji_type: 'Typing' } },
      });
      return str(recordUtils.toPlainObject(res.data), ['reaction_id']);
    } catch { return ''; }
  }

  /** 删除已挂起的 Typing 敲键盘表情回执。 */
  async deleteTypingReaction(input: {
    readonly entry: FeishuAppRuntimeEntry;    /** 运行态条目 */
    readonly messageId: string;               /** 消息 ID */
    readonly reactionId: string;              /** 表情回执 ID */
  }): Promise<void> {
    if (input.entry.client === undefined || input.reactionId.trim().length === 0) return;
    try {
      await input.entry.client.im.v1.messageReaction.delete({
        path: { message_id: input.messageId, reaction_id: input.reactionId },
      });
    } catch { /* 忽略撤回表情偶发异常 */ }
  }

  /** 按 appId 或 botId 定位运行态条目（缺省优先已连接启用条目）。 */
  resolveEntry(input: { readonly appId?: string; readonly botId?: string } = {}): FeishuAppRuntimeEntry | undefined {
    const targetId = txt(input.appId);
    if (targetId.length > 0) return this.entries.find((i) => i.app.appId === targetId || i.appIdPrefix === targetId);
    const isReady = (i: FeishuAppRuntimeEntry): boolean => i.app.enabled && i.client !== undefined;
    const targetBotId = txt(input.botId);
    if (targetBotId.length > 0) {
      return this.entries.find((i) => isReady(i) && i.app.botId === targetBotId)
        ?? this.entries.find((i) => i.app.botId === targetBotId)
        ?? this.entries.find((i) => isReady(i) && i.app.allowAllUsers === true)
        ?? this.entries.find(isReady) ?? this.entries.find((i) => i.app.enabled);
    }
    return this.entries.find(isReady) ?? this.entries.find((i) => i.app.enabled);
  }

  /** 导出脱敏连接状态快照。 */
  getStatus(): FeishuStatusSnapshot {
    for (const entry of this.entries) this.syncEntryConnectionState(entry);
    return {
      enabled: this.config.enabled, pingTimeoutSec: this.config.pingTimeoutSec,
      apps: this.entries.map((e) => ({
        appIdPrefix: e.appIdPrefix, botId: e.app.botId, enabled: e.app.enabled, connected: e.connected,
        sdkState: e.sdkState, lastEventAt: e.lastEventAt, processedCount: e.processedCount,
        reconnectCount: e.reconnectCount, lastError: e.lastError,
      })),
    };
  }

  /** 异步探测机器人自身 open_id。 */
  private async probeBotOpenId(entry: FeishuAppRuntimeEntry): Promise<void> {
    if (this.disposed || entry.client === undefined) return;
    try {
      const res: unknown = await entry.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      const openId = str(recordUtils.toPlainObject(recordUtils.toPlainObject(res).bot), ['open_id']);
      if (openId.length > 0) entry.botOpenId = openId;
    } catch (err) {
      const safeErr = sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets: this.collectSecrets() });
      console.warn(`[ch_feishu] 探测 bot open_id 失败 app=${entry.appIdPrefix}: ${safeErr}`);
    }
  }
}


// ======================================= 4. 飞书全类型消息解析与白名单过滤 =======================================

/** 定位 post 富文本对象内部的多语言正文容器（优先 `zh_cn` / `en_us`）。 */
function locatePostBody(record: Record<string, unknown>): Record<string, unknown> {
  let rootObj = record;
  if (!Array.isArray(rootObj.content) && !Array.isArray(rootObj.files) && recordUtils.isPlainObject(rootObj.post)) {
    rootObj = rootObj.post;
  }
  if (Array.isArray(rootObj.content) || Array.isArray(rootObj.files)) return rootObj;
  const hit = [rootObj.zh_cn, rootObj.en_us, ...Object.values(rootObj)].find((v) => (
    recordUtils.isPlainObject(v) && (Array.isArray(v.content) || Array.isArray(v.files) || typeof v.title === 'string')
  ));
  return recordUtils.isPlainObject(hit) ? hit : rootObj;
}

/** 剥离 `<at user_id="...">...</at>` 占位符与指向机器人自身的 `@` 提及（保留对他人的 `@名字`）。 */
function stripAllMentions(text: string, mentions: unknown, botOpenId: string, botName: string): string {
  let cleaned = text;
  const rawMentions = Array.isArray(mentions) ? mentions : [];
  const sorted = rawMentions
    .filter((item): item is Record<string, unknown> => recordUtils.isPlainObject(item))
    .sort((l, r) => txt(r.key).length - txt(l.key).length);
  for (const m of sorted) {
    const key = txt(m.key);
    if (key.length === 0) continue;
    const name = txt(m.name);
    if (isBotIdentity(txt(recordUtils.toPlainObject(m.id).open_id), name, botOpenId, botName)) {
      cleaned = cleaned.replaceAll(key, '');
      if (name.length > 0) cleaned = cleaned.replaceAll(`@${name}`, '');
      continue;
    }
    if (key.startsWith('@_user_') && name.length > 0) cleaned = cleaned.replaceAll(key, `@${name}`);
  }
  if (botName.length > 0) cleaned = cleaned.replaceAll(`@${botName}`, '');
  cleaned = cleaned.replace(AT_TAG_RE, (_full, rawUid: string, rawInner: string) => {
    const uid = String(rawUid).trim();
    const noAt = String(rawInner).trim().replace(/^@+/u, '').trim();
    if (botOpenId.length === 0 || isBotIdentity(uid, noAt, botOpenId, botName)) return '';
    return noAt.length > 0 ? `@${noAt}` : '';
  });
  return cleaned.replace(SELF_CLOSING_AT_TAG_RE, '');
}

/** 解析单个 `post` 富文本段落的行内元素，提取文本片段并追加内嵌图片/视频媒体引用。 */
function parsePostParagraph(
  para: unknown, mediaRefs: FeishuMediaDescriptor[], botOpenId: string, botName: string,
): string {
  if (!Array.isArray(para)) return '';
  const chunks: string[] = [];
  for (const el of para) {
    if (!recordUtils.isPlainObject(el)) continue;
    const tag = txt(el.tag);
    if (tag === 'img' || (tag === 'media' && txt(el.file_key).length === 0)) {
      const imgKey = txt(el.image_key);
      if (imgKey.length > 0) {
        pushMediaRef(mediaRefs, { kind: 'image', fileKey: imgKey, resourceType: 'image', fileName: '', token: '[图片]' });
      }
      chunks.push('[图片]');
      continue;
    }
    if (tag === 'media') {
      pushMediaRef(mediaRefs, {
        kind: 'media', fileKey: txt(el.file_key), resourceType: 'file', fileName: txt(el.file_name), token: '[视频]',
      });
      chunks.push('[视频]');
      continue;
    }
    if (tag === 'at') {
      const uname = txt(el.user_name);
      if (!isBotIdentity(txt(el.user_id), uname, botOpenId, botName) && uname.length > 0) {
        chunks.push(`@${uname.replace(/^@+/u, '')}`);
      }
      continue;
    }
    const piece = txt(el.text) || txt(el.href);
    if (piece.length > 0) chunks.push(piece);
  }
  return chunks.join('').trim();
}

/** 解析飞书 `post` 富文本标题、段落与内嵌多图/附件清单。 */
function extractPostBody(record: Record<string, unknown>, botOpenId: string, botName: string) {
  const bodyObj = locatePostBody(record);
  const mediaRefs: FeishuMediaDescriptor[] = [];
  const lines: string[] = [];
  const title = txt(bodyObj.title);
  if (title.length > 0) lines.push(title);
  for (const para of Array.isArray(bodyObj.content) ? bodyObj.content : []) {
    const lineText = parsePostParagraph(para, mediaRefs, botOpenId, botName);
    if (lineText.length > 0) lines.push(lineText);
  }
  for (const rawFile of Array.isArray(bodyObj.files) ? bodyObj.files : []) {
    if (!recordUtils.isPlainObject(rawFile) || rawFile.is_folder === true) continue;
    const fileKey = txt(rawFile.file_key);
    if (fileKey.length === 0) continue;
    const fileName = txt(rawFile.file_name);
    pushMediaRef(mediaRefs, { kind: 'file', fileKey, resourceType: 'file', fileName, token: '[文件]' });
    lines.push(fileName.length > 0 ? `[文件] ${fileName}` : '[文件]');
  }
  return { text: lines.join('\n'), mediaRefs };
}

/** 判定群聊消息是否真实 `@` 了当前机器人 `open_id`（依次检查 mentions 数组、text `<at>` 标签与 post 段落）。 */
function hasBotMention(
  msgObj: Record<string, unknown>, messageType: string, content: string, botOpenId: string,
): boolean {
  for (const item of Array.isArray(msgObj.mentions) ? msgObj.mentions : []) {
    if (recordUtils.isPlainObject(item) && txt(recordUtils.toPlainObject(item.id).open_id) === botOpenId) return true;
  }
  if (content.length === 0) return false;
  let parsedJson: unknown;
  try { parsedJson = JSON.parse(content); }
  catch {
    if (messageType !== 'text') return false;
    return [...content.matchAll(AT_TAG_RE)].some((m) => String(m[1]).trim() === botOpenId);
  }
  const rec = recordUtils.toPlainObject(parsedJson);
  if (messageType === 'text') {
    return [...txt(rec.text).matchAll(AT_TAG_RE)].some((m) => String(m[1]).trim() === botOpenId);
  }
  if (messageType !== 'post') return false;
  const bodyObj = locatePostBody(rec);
  if (!Array.isArray(bodyObj.content)) return false;
  for (const para of bodyObj.content) {
    if (!Array.isArray(para)) continue;
    if (para.some((el) => recordUtils.isPlainObject(el) && txt(el.tag) === 'at' && txt(el.user_id) === botOpenId)) {
      return true;
    }
  }
  return false;
}

/** 解析飞书消息内容 JSON（支持 `text` / `post` / `image` / `file` / `audio` / `media` / `sticker` / `merge_forward`）。 */
export function parseMessageContent(input: {
  readonly messageType: string;    /** 飞书消息类型 */
  readonly content: string;        /** 原始内容 JSON 字符串 */
  readonly mentions?: unknown;     /** 可选提及列表 */
  readonly botOpenId?: string;     /** 可选机器人 open_id */
  readonly botName?: string;       /** 可选机器人名 */
}): { readonly text: string; readonly mediaRefs: readonly FeishuMediaDescriptor[] } {
  const msgType = input.messageType.trim().toLowerCase();
  const botOpenId = txt(input.botOpenId);
  const botName = txt(input.botName);
  if (msgType === 'merge_forward') return { text: '[合并转发消息]', mediaRefs: [] };
  if (msgType === 'sticker') return { text: '[表情包]', mediaRefs: [] };
  if (input.content.trim().length === 0) return { text: '', mediaRefs: [] };

  let parsedJson: unknown;
  try { parsedJson = JSON.parse(input.content); }
  catch {
    if (msgType !== 'text') return { text: '', mediaRefs: [] };
    const rawClean = stripAllMentions(input.content, input.mentions, botOpenId, botName);
    return { text: rawClean.replace(/[ \t]+\n/gu, '\n').trim(), mediaRefs: [] };
  }
  const rec = recordUtils.toPlainObject(parsedJson);
  if (msgType === 'image') {
    const imgKey = txt(rec.image_key);
    const refs: FeishuMediaDescriptor[] = [];
    if (imgKey.length > 0) {
      refs.push({ kind: 'image', fileKey: imgKey, resourceType: 'image', fileName: '', token: '[图片]' });
    }
    return { text: '[图片]', mediaRefs: refs };
  }
  if (msgType === 'file' || msgType === 'audio' || msgType === 'media') {
    const fileKey = txt(rec.file_key);
    const fileName = txt(rec.file_name);
    let durationMs: number | undefined;
    if (typeof rec.duration === 'number' && Number.isFinite(rec.duration) && rec.duration > 0) {
      durationMs = Math.floor(rec.duration);
    }
    const tokenMap = { file: '[文件]', audio: '[语音]', media: '[视频]' } as const;
    const token = tokenMap[msgType];
    const refs: FeishuMediaDescriptor[] = [];
    if (fileKey.length > 0) refs.push({ kind: msgType, fileKey, resourceType: 'file', fileName, durationMs, token });
    if (msgType === 'file' && fileName.length > 0) return { text: `[文件] ${fileName}`, mediaRefs: refs };
    return { text: token, mediaRefs: refs };
  }
  let bodyText = '';
  let mediaRefs: readonly FeishuMediaDescriptor[] = [];
  if (msgType === 'text') bodyText = txt(rec.text);
  else if (msgType === 'post') {
    const postRes = extractPostBody(rec, botOpenId, botName);
    bodyText = postRes.text;
    mediaRefs = postRes.mediaRefs;
  }
  const cleanText = stripAllMentions(bodyText, input.mentions, botOpenId, botName);
  return { text: cleanText.replace(/[ \t]+\n/gu, '\n').trim(), mediaRefs };
}

/** 解析 `im.message.receive_v1` 入站事件：拦截自回环、校验群聊 `@` 与白名单并推导会话隔离 `scopeKey`。 */
export function parseInboundEvent(input: {
  readonly event: unknown;                     /** 原始事件载荷 */
  readonly appConfig: FeishuAppConfig;         /** 应用配置 */
  readonly ownerOpenIds: readonly string[];    /** 主人白名单 */
  readonly botOpenId?: string;                 /** 机器人自身 open_id */
  readonly botName?: string;                   /** 机器人展示名称 */
  readonly bots?: readonly BotConfig[];        /** 用最新机器人配置匹配私聊或群聊绑定 */
}): ParsedFeishuInbound {
  const eventObj = recordUtils.toPlainObject(input.event);
  const senderObj = recordUtils.toPlainObject(eventObj.sender);
  const msgObj = recordUtils.toPlainObject(eventObj.message);
  const messageId = txt(msgObj.message_id);
  const chatId = txt(msgObj.chat_id);
  const chatType = txt(msgObj.chat_type).toLowerCase();
  const senderType = txt(senderObj.sender_type).toLowerCase();
  const senderOpenId = txt(recordUtils.toPlainObject(senderObj.sender_id).open_id);
  const messageType = txt(msgObj.message_type).toLowerCase();
  const parentId = txt(msgObj.parent_id);
  const botOpenId = txt(input.botOpenId);
  const contentStr = txt(msgObj.content);
  const base: Omit<ParsedFeishuInbound, 'reason'> = {
    accepted: false, messageId, chatId, chatType, senderOpenId, messageType, parentId, isOwner: false,
    scopeKey: '', mergeKey: '', text: '', mediaRefs: [],
  };

  if (messageId.length === 0 || chatId.length === 0) return { ...base, reason: 'invalid_event' };
  if (senderType === 'app' || senderType === 'bot') return { ...base, reason: 'self_or_bot' };
  if (botOpenId.length > 0 && senderOpenId === botOpenId) return { ...base, reason: 'self_or_bot' };
  if (chatType === 'group' && botOpenId.length > 0 && !hasBotMention(msgObj, messageType, contentStr, botOpenId)) {
    return { ...base, reason: 'not_mentioned' };
  }
  const isOwner = senderOpenId.length > 0 && input.ownerOpenIds.includes(senderOpenId);
  const isListedUser = senderOpenId.length > 0 && input.appConfig.allowedOpenIds.includes(senderOpenId);
  const boundBot = resolveBoundFeishuBot({ bots: input.bots, senderOpenId, chatId });
  if (!isOwner && input.appConfig.allowAllUsers !== true && !isListedUser && !boundBot) {
    return { ...base, reason: 'not_allowed' };
  }
  let scopeKey = `feishu:${chatId}:${senderOpenId}`;
  if (chatType !== 'p2p') scopeKey = `feishu:group:${chatId}`;
  if (chatType === 'p2p' && isOwner) scopeKey = '';
  const parsedBody = parseMessageContent({
    messageType, content: contentStr, mentions: msgObj.mentions, botOpenId, botName: txt(input.botName),
  });
  return {
    boundBotId: boundBot?.id, accepted: true, reason: 'ok', messageId, chatId, chatType, senderOpenId,
    messageType, parentId, isOwner, scopeKey,
    mergeKey: `feishu:${input.appConfig.appId}:${chatId}:${senderOpenId}`,
    text: parsedBody.text, mediaRefs: parsedBody.mediaRefs,
  };
}


// ======================================= 5. 入站媒体下载、引用父消息拉取与 3500 字分片回复 =======================================

/** 净化单段文件名（移除危险路径分隔符、`..` 与控制字符）。 */
function sanitizeSegment(rawText: string, fallback: string, maxLen: number): string {
  const tail = rawText.trim().split(/[\\/]+/u).pop();
  const base = typeof tail === 'string' && tail.trim().length > 0 ? tail.trim() : fallback;
  const clean = base.replace(/\.\./gu, '_').replace(/[<>:"/\\|?*\r\n\t\0]/gu, '_').trim();
  if (clean.length <= maxLen) return clean || fallback;
  const ext = path.extname(clean);
  if (!/^\.[a-z0-9]{1,16}$/iu.test(ext)) return clean.slice(0, maxLen);
  return clean.slice(0, maxLen - ext.length) + ext;
}

async function writeCompleteChunk(handle: fs.promises.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) throw new Error('附件写入未完成');
    offset += bytesWritten;
  }
}

/** 流式读取有界二进制资源到 0600 权限的临时文件，超上限立即中断流并清理残片。 */
async function streamResourceToTemp(
  response: unknown, maxBytes: number, tempPath: string, budget: { remaining: number },
) {
  const limitMb = Math.round(maxBytes / (1024 * 1024));
  const resObj = recordUtils.toPlainObject(response);
  const headers = recordUtils.toPlainObject(resObj.headers);
  const rawCt = typeof headers['content-type'] === 'string' ? headers['content-type'] : '';
  const contentType = (rawCt.split(';')[0] ?? '').trim();
  const rawLen = headers['content-length'];
  if (typeof rawLen === 'string' && /^\d+$/u.test(rawLen.trim()) && Number(rawLen.trim()) > maxBytes) {
    throw new Error(`附件体积超出 ${String(limitMb)}MB 上限`);
  }
  if (Buffer.isBuffer(resObj.data)) {
    budget.remaining -= resObj.data.byteLength;
    if (resObj.data.byteLength > maxBytes) throw new Error(`附件体积超出 ${String(limitMb)}MB 上限`);
    fs.writeFileSync(tempPath, resObj.data, { mode: 0o600, flag: 'wx' });
    return { totalBytes: resObj.data.byteLength, contentType };
  }
  if (typeof resObj.getReadableStream !== 'function') throw new Error('飞书资源响应缺少可读流接口');
  type StreamFactory = () => AsyncIterable<Uint8Array> & { destroy?: () => void };
  const stream = (resObj.getReadableStream as StreamFactory).call(resObj);
  let totalBytes = 0;
  let completed = false;
  const fileHandle = await fs.promises.open(tempPath, 'wx', 0o600);
  try {
    for await (const rawChunk of stream) {
      const bufChunk = Buffer.from(rawChunk);
      if (bufChunk.byteLength === 0) continue;
      totalBytes += bufChunk.byteLength;
      budget.remaining -= bufChunk.byteLength;
      if (totalBytes > maxBytes) { stream.destroy?.(); throw new Error(`附件下载流超出 ${String(limitMb)}MB 上限`); }
      await writeCompleteChunk(fileHandle, bufChunk);
    }
    completed = true;
  } finally {
    await fileHandle.close();
    if (!completed) fs.rmSync(tempPath, { force: true });
  }
  return { totalBytes, contentType };
}

/** 拉取飞书引用父消息的摘要文本与附带文件/图片引用（支持引用压缩包/PDF 等附件同步下载）。 */
export async function fetchQuotedParentDetail(input: {
  readonly client: larkSdk.Client | undefined;    /** 飞书客户端 */
  readonly parentId: string;                      /** 父消息 ID */
  readonly expectedChatId?: string;               /** 当前聊天编号，禁止跨聊天读取 */
  readonly botOpenId?: string;                    /** 可选机器人 open_id */
  readonly botName?: string;                      /** 可选机器人名称 */
}): Promise<{
  readonly summary: string;                                /** 内容摘要 */
  readonly mediaRefs: readonly FeishuMediaDescriptor[];    /** 媒体引用列表 */
  readonly sourceMessageId: string;                        /** 原始消息编号 */
}> {
  const cleanParentId = input.parentId.trim();
  if (input.client === undefined || cleanParentId.length === 0) {
    return { summary: '', mediaRefs: [], sourceMessageId: '' };
  }
  try {
    const res = await input.client.im.v1.message.get({
      path: { message_id: cleanParentId }, params: { user_id_type: 'open_id' },
    });
    const resData = recordUtils.toPlainObject(res.data);
    if (!Array.isArray(resData.items) || resData.items.length === 0) {
      return { summary: '', mediaRefs: [], sourceMessageId: cleanParentId };
    }
    const firstObj = recordUtils.toPlainObject(resData.items[0]);
    if (input.expectedChatId !== undefined && firstObj.chat_id !== input.expectedChatId) {
      return { summary: '', mediaRefs: [], sourceMessageId: '' };
    }
    if (firstObj.deleted === true) return { summary: '【回复的消息：已撤回】', mediaRefs: [], sourceMessageId: cleanParentId };
    const parsed = parseMessageContent({
      messageType: recordUtils.readTextWithFallback({ record: firstObj, keys: ['msg_type'], fallback: 'text' }),
      content: str(recordUtils.toPlainObject(firstObj.body), ['content']),
      mentions: firstObj.mentions, botOpenId: input.botOpenId, botName: input.botName,
    });
    const clean = parsed.text.replaceAll('【', '[').replaceAll('】', ']').trim().slice(0, MAX_QUOTED_CHARS);
    const summary = clean.length === 0 ? '' : `【回复的消息：${clean}】`;
    return { summary, mediaRefs: parsed.mediaRefs, sourceMessageId: cleanParentId };
  } catch { return { summary: '', mediaRefs: [], sourceMessageId: '' }; }
}

/** 拉取飞书引用父消息摘要文本（拉取失败或已撤回时安全降级）。 */
export async function fetchQuotedParentSummary(input: {
  readonly client: larkSdk.Client | undefined;    /** 飞书客户端 */
  readonly parentId: string;                      /** 父消息 ID */
  readonly expectedChatId?: string;               /** 当前聊天编号，禁止跨聊天读取 */
  readonly botOpenId?: string;                    /** 可选机器人 open_id */
  readonly botName?: string;                      /** 可选机器人名称 */
}): Promise<string> {
  return (await fetchQuotedParentDetail(input)).summary;
}

/** 将已落盘的入站附件镜像复制到当前机器人工作区 `inbox/YYYY-MM-DD/` 以便沙箱命令直接解压校验。 */
async function mirrorAttachmentToWorkspaceInbox(input: {
  readonly bus: Bus;                /** 总线实例 */
  readonly botId: string;           /** 机器人编号 */
  readonly dayDirStr: string;       /** 日期目录 */
  readonly savedAbsPath: string;    /** 已保存附件路径 */
  readonly diskName: string;        /** 落盘文件名 */
}): Promise<string> {
  try {
    const botCfg = input.bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'pickBot', args: [input.botId],
      reason: '解析机器人绑定工作区以同步飞书附件副本',
    });
    const safeWs = sanitizeSegment(botCfg?.workspace ?? 'default', 'default', 64);
    const rootPath = input.bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir',
      args: ['channels'], reason: '校验飞书附件镜像目录边界',
    });
    const inboxDir = path.resolve(rootPath, 'ws_' + safeWs, 'inbox', input.dayDirStr);
    const targetPath = path.resolve(inboxDir, input.diskName);
    const bounds = { rootPath, targetPath };
    await pathGuard.校验受控写入祖先(bounds);
    await fs.promises.mkdir(inboxDir, { recursive: true });
    await pathGuard.校验受控写入祖先(bounds);
    const source = await pathGuard.解析受控已存在实路径({ rootPath, targetPath: input.savedAbsPath });
    await fs.promises.copyFile(source.realPath, targetPath, fs.constants.COPYFILE_EXCL);
    return `inbox/${input.dayDirStr}/${input.diskName}`;
  } catch { return ''; }
}

/** 解析并下载入站消息及引用父消息的附件，拼装给模型的相对路径文本（绝不暴露宿主机绝对路径）。 */
export async function resolveInboundContent(input: {
  readonly client: larkSdk.Client | undefined;    /** 飞书客户端 */
  readonly bus: Bus;                              /** 总线门面 */
  readonly botId: string;                         /** 机器人 ID */
  readonly parsed: ParsedFeishuInbound;           /** 解析后的入站消息 */
  readonly botOpenId?: string;                    /** 可选机器人 open_id */
  readonly botName?: string;                      /** 可选机器人名 */
  readonly secrets?: readonly string[];           /** 可选密钥脱敏列表 */
}): Promise<{ readonly text: string; readonly attachments: Record<string, unknown>[] }> {
  const quoted = await fetchQuotedParentDetail({
    expectedChatId: input.parsed.chatId,
    client: input.client, parentId: input.parsed.parentId, botOpenId: input.botOpenId, botName: input.botName,
  });
  const quotePrefix = quoted.summary;
  const attachments: Record<string, unknown>[] = [];
  const mediaNotes: string[] = [];
  const channelDirName = `ch_feishu_${sanitizeSegment(input.botId, 'default', 64)}`;
  const dayDirStr = tracer.FormatDateStamp({ separator: '-' });

  const downloadQueue: { readonly ref: FeishuMediaDescriptor; readonly sourceMessageId: string }[] = [];
  const seenKeys = new Set<string>();
  const enqueueRef = (ref: FeishuMediaDescriptor, sourceMessageId: string): void => {
    const dedupeKey = `${sourceMessageId}:${ref.fileKey}`;
    if (downloadQueue.length >= 8 || sourceMessageId.length === 0 || seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    downloadQueue.push({ ref, sourceMessageId });
  };
  for (const ref of input.parsed.mediaRefs) enqueueRef(ref, input.parsed.messageId);
  for (const ref of quoted.mediaRefs) enqueueRef(ref, quoted.sourceMessageId);

  if (downloadQueue.length > 0 && input.client !== undefined) {
    const rootPath = input.bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir',
      args: ['channels'], reason: '确保飞书入站媒体落盘目录存在',
    });
    const mediaDir = path.resolve(rootPath, channelDirName, dayDirStr, 'attachments');
    await pathGuard.校验受控写入祖先({ rootPath, targetPath: mediaDir });
    await fs.promises.mkdir(mediaDir, { recursive: true });
    await pathGuard.解析受控已存在实路径({ rootPath, targetPath: mediaDir });
    const budget = { remaining: 80 * 1024 * 1024 };
    for (let idx = 0; idx < downloadQueue.length; idx += 1) {
      if (budget.remaining <= 0) break;
      const item = downloadQueue[idx];
      if (item === undefined) continue;
      const { ref, sourceMessageId } = item;
      const msgPrefix = sanitizeSegment(sourceMessageId, 'msg', 48);
      const tempPath = path.resolve(mediaDir, `.tmp_${msgPrefix}_${String(idx + 1)}_${recordUtils.generateId20()}`);
      try {
        const res = await input.client.im.v1.messageResource.get({
          path: { message_id: sourceMessageId, file_key: ref.fileKey }, params: { type: ref.resourceType },
        });
        const maxBytes = ref.kind === 'file' ? MAX_FILE_MEDIA_BYTES : MAX_MEDIA_BYTES;
        const limit = Math.min(maxBytes, budget.remaining);
        const loaded = await streamResourceToTemp(res, limit, tempPath, budget);
        const ext = MIME_TO_EXT.get(loaded.contentType.toLowerCase()) ?? '.bin';
        const fallbackName = `${ref.kind}_${String(idx + 1)}${ext}`;
        const diskName = `${msgPrefix}_${sanitizeSegment(ref.fileName || fallbackName, fallbackName, 96)}`;
        const savedAbsPath = path.resolve(mediaDir, diskName);
        fs.renameSync(tempPath, savedAbsPath);
        const relPath = `channels/${channelDirName}/${dayDirStr}/attachments/${diskName}`;
        const wsInboxRel = await mirrorAttachmentToWorkspaceInbox({
          bus: input.bus, botId: input.botId, dayDirStr, savedAbsPath, diskName,
        });
        attachments.push({
          kind: ref.kind, fileKey: ref.fileKey, fileName: diskName, sourceMessageId,
          mimeType: loaded.contentType || 'application/octet-stream', sizeBytes: loaded.totalBytes, relPath,
          ...(wsInboxRel.length > 0 ? { workspacePath: wsInboxRel } : {}),
        });
        mediaNotes.push(`[附件已保存: ${relPath}]`);
        const copyNotes = wsInboxRel ? [`[工作区附件副本: ${wsInboxRel}]`] : [];
        mediaNotes.push(...copyNotes);
      } catch (err) {
        fs.rmSync(tempPath, { force: true });
        const safeErr = sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets: input.secrets });
        mediaNotes.push(`[附件下载失败(${ref.kind}): ${safeErr.replaceAll(mediaDir, '').trim()}]`);
      }
    }
  }
  const parts: string[] = [];
  if (quotePrefix.length > 0) parts.push(quotePrefix);
  if (input.parsed.text.length > 0) parts.push(input.parsed.text);
  parts.push(...mediaNotes);
  return { text: parts.join('\n').trim(), attachments };
}

/** 规范化单段正文内的加粗边界空格与中文标点侧翼空格，避免 CommonMark / 飞书解析器漏出 `**`。 */
function normalizeBoldInProse(prose: string): string {
  const step1 = prose.replace(/\*\*((?:(?!\*\*)[^\n])+?)\*\*/gu, (full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed.length === 0) return full;
    const lead = inner.startsWith(' ') ? ' ' : '';
    const trail = inner.endsWith(' ') ? ' ' : '';
    return `${lead}**${trimmed}**${trail}`;
  });
  return step1
    .replace(/(?<=[\p{L}\p{N}])(\*\*[\p{P}\p{S}](?:(?!\*\*)[^\n])*?\*\*)/gu, ' $1')
    .replace(/(\*\*(?:(?!\*\*)[^\n])*?[\p{P}\p{S}]\*\*)(?=[\p{L}\p{N}])/gu, '$1 ');
}

/** 保护围栏代码块与行内代码不变，仅对自然语言正文修正中文标点紧贴 `**` 的加粗闭合问题。 */
export function normalizeCjkBoldMarkdown(raw: string): string {
  if (!raw.includes('**')) return raw;
  return raw.split(/(`{3,}[\s\S]*?`{3,}|`[^`\n]+`)/gu)
    .map((seg, idx) => (idx % 2 === 1 ? seg : normalizeBoldInProse(seg))).join('');
}

/** 按方案 C 规则对单段飞书回复分级：表格/代码块升 `interactive`，常规 MD 走 `post`，纯文字留 `text`。 */
export function classifyFeishuReplyMode(text: string): FeishuAutoMsgType {
  if (/```/u.test(text) || /\|[^\n]+\|\r?\n\s*\|?(?:\s*:?-{2,}:?\s*\|)+/u.test(text)) return 'interactive';
  if (
    /\*\*(?:(?!\*\*)[^\n])+?\*\*/u.test(text) || /~~(?:(?!~~)[^\n])+?~~/u.test(text) || /`[^`\n]+`/u.test(text)
    || /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/u.test(text)
    || /^\s*(?:#{1,6}\s+\S|(?:---+|\*\*\*+)\s*$|[-*+]\s+\S|\d+\.\s+\S|>\s+\S)/mu.test(text)
  ) return 'post';
  return 'text';
}

/** 将 Markdown 适配为飞书无框富文本 `post`（`tag: md`）完全支持的格式（消除裸 `#`、`---` 与嵌套列表错位）。 */
function adaptMarkdownForFeishuPost(raw: string): string {
  return normalizeCjkBoldMarkdown(raw).split(/\r?\n/u).map((line) => {
    const headingMatch = /^\s*#{1,6}\s+(.+?)\s*$/u.exec(line);
    if (headingMatch !== null) {
      const inner = (headingMatch[1] ?? '').replace(/^\*{1,2}|\*{1,2}$/gu, '').trim();
      return inner.length > 0 ? `**${inner}**` : '';
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/u.test(line)) return '────────────';
    if (/^ {2,}[-*+]\s+/u.test(line)) return line.replace(/^ {2,}[-*+]\s+/u, '　• ');
    return line;
  }).join('\n');
}

/** 构造飞书单片出站消息类型与 JSON 载荷（实现方案 C：`text` / `post` / Card 2.0 `interactive`）。 */
export function buildFeishuReplyPayload(chunk: string): {
  readonly msgType: FeishuAutoMsgType;    /** 飞书消息类型 */
  readonly contentJson: string;           /** 序列化后的消息内容 JSON */
} {
  const mode = classifyFeishuReplyMode(chunk);
  if (mode === 'text') return { msgType: 'text', contentJson: JSON.stringify({ text: chunk }) };
  if (mode === 'interactive') {
    const card = {
      schema: '2.0', config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: normalizeCjkBoldMarkdown(chunk) }] },
    };
    return { msgType: 'interactive', contentJson: JSON.stringify(card) };
  }
  const postPayload = { zh_cn: { content: [[{ tag: 'md', text: adaptMarkdownForFeishuPost(chunk) }]] } };
  return { msgType: 'post', contentJson: JSON.stringify(postPayload) };
}

/** 仅在富文本/卡片接口异常回退纯文本时剥离 Markdown 修饰符，保证降级消息仍清晰易读。 */
function stripMarkdownToPlainFallback(raw: string): string {
  return raw
    .replace(/^\s*#{1,6}\s+/gmu, '').replace(/^\s*(?:---+|\*\*\*+)\s*$/gmu, '────────────')
    .replace(/\*\*((?:(?!\*\*)[^\n])+?)\*\*/gu, '$1').replace(/`([^`\n]+)`/gu, '$1');
}

/** 扫描一段文本中的代码围栏开关，返回末尾若仍未闭合时的开围栏行（已闭合返回空串）。 */
function detectTrailingOpenFence(text: string): string {
  let openFence = '';
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*(`{3,})([^\s`]*)/u.exec(line);
    if (m === null) continue;
    const ticks = m[1] ?? '```';
    if (openFence.length === 0) openFence = `${ticks}${m[2] ?? ''}`;
    else if (ticks.length >= openFence.match(/^`+/u)![0].length) openFence = '';
  }
  return openFence;
}

/** 按 Unicode 码点切分超长回复（默认 3500 字，优先换行断句并自动闭合跨片围栏代码块）。 */
export function splitReplyChunks(input: { readonly text: string; readonly maxChars?: number }): string[] {
  const trimmed = input.text.trim();
  if (trimmed.length === 0) return [];
  let maxChars = DEFAULT_REPLY_CHUNK_CHARS;
  if (typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars >= 10) {
    maxChars = Math.floor(input.maxChars);
  }
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= maxChars) return [trimmed];
  const chunks: string[] = [];
  let cursor = 0;
  let carryFence = '';
  while (cursor < codePoints.length) {
    const end = Math.min(codePoints.length, cursor + maxChars);
    let splitAt = end;
    if (end < codePoints.length) {
      const sliceStr = codePoints.slice(cursor, end).join('');
      const nl = sliceStr.lastIndexOf('\n');
      if (nl >= Math.floor(sliceStr.length / 2)) splitAt = cursor + Array.from(sliceStr.slice(0, nl)).length + 1;
    }
    let piece = codePoints.slice(cursor, splitAt).join('').trim();
    cursor = splitAt;
    if (piece.length === 0) continue;
    if (carryFence.length > 0) piece = `${carryFence}\n${piece}`;
    const openFence = detectTrailingOpenFence(piece);
    if (openFence.length > 0 && cursor < codePoints.length) { piece = `${piece}\n\`\`\``; carryFence = openFence; }
    else { carryFence = ''; }
    chunks.push(piece);
  }
  return chunks;
}

/** 向飞书投递单条消息（优先 `message.reply`，失败自动回退 `message.create`）。 */
export async function deliverFeishuMessage(input: {
  readonly client: larkSdk.Client;       /** 飞书客户端 */
  readonly chatId: string;               /** 目标聊天 ID */
  readonly msgType: string;              /** 飞书消息类型 */
  readonly contentJson: string;          /** 消息内容 JSON */
  readonly replyToMessageId?: string;    /** 非空时优先引用回复 */
}): Promise<string> {
  const receiveIdType: 'chat_id' | 'open_id' = input.chatId.startsWith('ou_') ? 'open_id' : 'chat_id';
  const replyTarget = typeof input.replyToMessageId === 'string' ? input.replyToMessageId.trim() : '';
  if (replyTarget.length > 0) {
    try {
      const r = await input.client.im.v1.message.reply({
        path: { message_id: replyTarget }, data: { msg_type: input.msgType, content: input.contentJson },
      });
      if (r.code === undefined || r.code === 0) {
        return str(recordUtils.toPlainObject(r.data), ['message_id']);
      }
    } catch { /* 引用回复失败无缝回退直发 */ }
  }
  const c = await input.client.im.v1.message.create({
    params: { receive_id_type: receiveIdType },
    data: { receive_id: input.chatId, msg_type: input.msgType, content: input.contentJson },
  });
  if (typeof c.code === 'number' && c.code !== 0) {
    throw new Error(`飞书消息发送失败: code=${String(c.code)} ${String(c.msg ?? '')}`.trim());
  }
  return str(recordUtils.toPlainObject(c.data), ['message_id']);
}

/** 智能分片发送飞书消息（方案 C：纯文字 `text` / 常规 MD `post` / 表格与代码块 Card 2.0 `interactive`，异常自动降级 `text`）。 */
export async function sendReply(input: {
  readonly client: larkSdk.Client;       /** 飞书客户端 */
  readonly chatId: string;               /** 目标聊天或用户 ID */
  readonly text: string;                 /** 回复正文 */
  readonly replyToMessageId?: string;    /** 可选引用消息 ID */
}): Promise<{ readonly chunks: string[]; readonly messageIds: string[] }> {
  const chunks = splitReplyChunks({ text: input.text });
  const messageIds: string[] = [];
  const replyTarget = typeof input.replyToMessageId === 'string' ? input.replyToMessageId.trim() : '';

  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx] ?? '';
    const formatted = buildFeishuReplyPayload(chunk);
    const replyToMessageId = idx === 0 ? replyTarget : '';
    const send = (msgType: string, contentJson: string) => deliverFeishuMessage({
      client: input.client, chatId: input.chatId, msgType, contentJson, replyToMessageId,
    });
    let sentMsgId: string;
    try { sentMsgId = await send(formatted.msgType, formatted.contentJson); }
    catch (richErr) {
      if (formatted.msgType === 'text') throw richErr;
      sentMsgId = await send('text', JSON.stringify({ text: stripMarkdownToPlainFallback(chunk) }));
    }
    if (sentMsgId.length > 0) messageIds.push(sentMsgId);
  }
  return { chunks, messageIds };
}
