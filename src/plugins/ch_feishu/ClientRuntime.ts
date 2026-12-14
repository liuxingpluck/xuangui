/**
 * 积木 AI 飞书渠道配置解析、SDK 长连接运行时、消息解析与入站媒体引擎（归属 `ch_feishu` 插件）：
 * 1. 负责解析 `channels.feishu` 多应用配置与日志/报错密钥脱敏，构造符合官方 SDK 签名的 WSClient 选项；
 * 2. 管理多应用 WS 长连接生命周期、Typing 表情回执、`im.message.receive_v1` 全类型解析与白名单/群聊 @ 过滤；
 * 3. 提供 20MB 有界流式入站媒体下载、引用父消息摘要拉取与 3500 字 Unicode 码点分片文本回复；
 * 4. 核心导出：`parseFeishuConfig`、`maskAppId`、`sanitizeSecretText`、`maskFeishuConfig`、`createSafeSdkLogger`、
 *    `buildWsClientOptions`、`FeishuClientRuntime`、`parseMessageContent`、`parseInboundEvent`、
 *    `resolveInboundContent`、`splitReplyChunks`、`sendReply`。
 * 上游调用方：`ch_feishu/Index.ts`、`scripts/checks/FeishuAndAuditProbes.ts`；
 * 下游依赖：`@larksuiteoapi/node-sdk`、`trace/Tracer.ts`、`utils/RecordUtils.ts`。
 */
import type { BotConfig } from '../../types/Types.ts';
import { resolveBoundFeishuBot } from '../../utils/BoardAndRoomUtils.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  ConfigSnapshot,
  FeishuReconnectInput,
  FeishuReconnectResult,
  FeishuStatusSnapshot,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

/** 默认 WS 心跳超时秒数（SDK 强制 >= 1）。 */
export const DEFAULT_PING_TIMEOUT_SEC = 10;
/** WS 握手超时上限毫秒数。 */
export const WS_HANDSHAKE_TIMEOUT_MS = 20_000;
/** 传给飞书 SDK 的日志等级（2 = warn，静默冗余 info/debug）。 */
export const SDK_LOGGER_WARN_LEVEL = 2;
/** 单个入站媒体下载的字节硬上限（20 MiB，防大附件打爆内存与磁盘）。 */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
/** 飞书纯文本单条分片默认字数上限（按 Unicode 码点计量）。 */
export const DEFAULT_REPLY_CHUNK_CHARS = 3500;

/** 允许配置的最小心跳超时秒数。 */
const MIN_PING_TIMEOUT_SEC = 1;
/** 允许配置的最大心跳超时秒数。 */
const MAX_PING_TIMEOUT_SEC = 300;
/** App ID 脱敏时保留的前缀字符数。 */
const APP_ID_PREFIX_CHARS = 6;
/** SDK 脱敏日志单行最大保留字符数。 */
const SDK_LOG_MAX_CHARS = 260;
/** 单条 `post` 富文本最多提取的媒体引用数上限。 */
const MAX_POST_MEDIA_REFS = 16;
/** 引用父消息摘要最大字符数。 */
const MAX_QUOTED_CHARS = 500;
/** 匹配飞书 `<at user_id="...">...</at>` 标签的正则。 */
const AT_TAG_RE = /<at\b[^>]*user_id=["']([^"']*)["'][^>]*>([\s\S]*?)<\/at>/giu;
/** 匹配自闭合 `<at .../>` 占位标签的正则。 */
const SELF_CLOSING_AT_TAG_RE = /<at\b[^>]*\/>/giu;
/** 入站媒体常见 MIME 类型到默认扩展名的映射表。 */
const MIME_TO_EXT = new Map<string, string>([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['application/pdf', '.pdf'], ['audio/wav', '.wav'], ['audio/opus', '.opus'], ['audio/ogg', '.ogg'],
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
  register: (h: Record<string, (d: unknown) => unknown>) => unknown;   /** 注册事件回调 */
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
  readonly entry: FeishuAppRuntimeEntry;     /** 来源应用运行态条目 */
  readonly event: unknown;                   /** 原始飞书事件载荷 */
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


// ======================================= 1. 飞书配置解析与密钥脱敏 =======================================

/** 读取多别名布尔字段。 */
function readBoolAlias(rec: Record<string, unknown>, keys: readonly string[], fallback: boolean): boolean {
  for (const key of keys) {
    if (typeof rec[key] === 'boolean') return rec[key];
  }
  return fallback;
}

/** 读取多别名字符串列表字段。 */
function readStrListAlias(rec: Record<string, unknown>, keys: readonly string[]): string[] {
  for (const key of keys) {
    if (Array.isArray(rec[key])) return recordUtils.readStringList(rec[key]);
  }
  return [];
}

/** 解析单个飞书应用配置条目。 */
function parseSingleApp(rawApp: Record<string, unknown>, defaultAllowAllUsers: boolean): FeishuAppConfig {
  return {
    enabled: readBoolAlias(rawApp, ['enabled'], true),
    appId: recordUtils.readStringField({ record: rawApp, keys: ['app_id', 'appId'] }),
    appSecret: recordUtils.readStringField({ record: rawApp, keys: ['app_secret', 'appSecret'] }),
    botId: recordUtils.readStringField({ record: rawApp, keys: ['bot_id', 'botId', 'bot', 'default_bot'] }),
    allowedOpenIds: readStrListAlias(rawApp, ['allowed_open_ids', 'allowedOpenIds']),
    allowAllUsers: readBoolAlias(rawApp, ['allow_all_users', 'allowAllUsers'], defaultAllowAllUsers),
  };
}

/**
 * 解析 `config.yaml` 中的 `channels.feishu` 配置，兼容单应用扁平字段与多应用 `apps` 数组格式。
 * 安全校验：当渠道启用时，所有已启用的应用必须完整配置 `app_id` / `app_secret` / `bot_id`。
 */
export function parseFeishuConfig(input: { readonly config: ConfigSnapshot }): FeishuConfig {
  // 1. 兼容 channels.feishu 与 raw.channels.feishu 两种挂载位置
  let rawRecord: Record<string, unknown> | undefined;
  if (recordUtils.isPlainObject(input.config.channels) && recordUtils.isPlainObject(input.config.channels.feishu)) {
    rawRecord = input.config.channels.feishu;
  } else if (
    recordUtils.isPlainObject(input.config.raw.channels)
    && recordUtils.isPlainObject(input.config.raw.channels.feishu)
  ) {
    rawRecord = input.config.raw.channels.feishu;
  }
  if (rawRecord === undefined) {
    return {
      enabled: false, ownerOpenIds: [], allowAllUsers: false, pingTimeoutSec: DEFAULT_PING_TIMEOUT_SEC, apps: [],
    };
  }


  // 2. 提取全局开关、主人白名单与限幅后的 WS 心跳超时秒数
  const enabled = readBoolAlias(rawRecord, ['enabled'], false);
  const ownerOpenIds = readStrListAlias(rawRecord, ['owner_open_ids', 'ownerOpenIds']);
  const allowAllUsers = readBoolAlias(rawRecord, ['allow_all_users', 'allowAllUsers'], false);
  let pingTimeoutSec = DEFAULT_PING_TIMEOUT_SEC;
  for (const key of ['ping_timeout_sec', 'pingTimeoutSec']) {
    const val = rawRecord[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      pingTimeoutSec = Math.min(MAX_PING_TIMEOUT_SEC, Math.max(MIN_PING_TIMEOUT_SEC, Math.floor(val)));
      break;
    }
  }


  // 3. 解析应用列表并在渠道启用时校验必填凭据完整性
  const apps: FeishuAppConfig[] = [];
  if (Array.isArray(rawRecord.apps)) {
    for (const item of rawRecord.apps) {
      if (recordUtils.isPlainObject(item)) apps.push(parseSingleApp(item, allowAllUsers));
    }
  } else {
    const singleApp = parseSingleApp(rawRecord, allowAllUsers);
    if (singleApp.appId.length > 0 || singleApp.appSecret.length > 0 || singleApp.botId.length > 0) {
      apps.push(singleApp);
    }
  }
  for (const app of enabled ? apps : []) {
    if (app.enabled && (app.appId.length === 0 || app.appSecret.length === 0 || app.botId.length === 0)) {
      throw new Error('channels.feishu 已启用的应用缺少必填字段 app_id / app_secret / bot_id');
    }
  }
  return { enabled, ownerOpenIds, allowAllUsers, pingTimeoutSec, apps };
}

/** 生成飞书应用 ID 脱敏前缀（前 6 位）。 */
export function maskAppId(input: { readonly appId: string }): string {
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
export function maskFeishuConfig(input: { readonly feishuConfig: FeishuConfig }): Record<string, unknown> {
  const maskedApps = input.feishuConfig.apps.map((app) => ({
    enabled: app.enabled,
    app_id: maskAppId({ appId: app.appId }),
    app_secret: app.appSecret.length > 0 ? '***' : '',
    bot_id: app.botId,
    allowed_open_ids: [...app.allowedOpenIds],
    allow_all_users: app.allowAllUsers === true,
  }));
  return {
    enabled: input.feishuConfig.enabled,
    owner_open_ids: [...input.feishuConfig.ownerOpenIds],
    allow_all_users: input.feishuConfig.allowAllUsers === true,
    ping_timeout_sec: input.feishuConfig.pingTimeoutSec,
    apps: maskedApps,
  };
}


// ======================================= 2. SDK 脱敏日志器、WS 参数构造与默认工厂 =======================================

/** 构造脱敏 SDK 日志适配器（静默 info/debug/trace，先全量擦除密钥再截断）。 */
export function createSafeSdkLogger(input: { readonly getSecrets: () => readonly string[] }): larkSdk.Logger {
  const formatLine = (parts: readonly unknown[]): string => {
    const out: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') out.push(part);
      else if (part instanceof Error) out.push(part.message);
      else if (recordUtils.isPlainObject(part) && typeof part.message === 'string') out.push(part.message);
    }
    return sanitizeSecretText({ text: out.join(' '), secrets: input.getSecrets() }).slice(0, SDK_LOG_MAX_CHARS);
  };
  return {
    error: (...parts: unknown[]) => {
      const s = formatLine(parts);
      if (s.length > 0) console.error(`[ch_feishu:sdk] ${s}`);
    },
    warn: (...parts: unknown[]) => {
      const s = formatLine(parts);
      if (s.length > 0) console.warn(`[ch_feishu:sdk] ${s}`);
    },
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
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
  return {
    async createClient(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      return new lark.Client(opts as unknown as ConstructorParameters<typeof lark.Client>[0]);
    },
    async createDispatcher(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      return new lark.EventDispatcher(opts);
    },
    async createWsClient(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const ws = new lark.WSClient(opts as unknown as ConstructorParameters<typeof lark.WSClient>[0]);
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
  /** 解析后的飞书渠道总配置快照。 */
  private readonly config: FeishuConfig;
  /** 收到 `im.message.receive_v1` 事件后的上层异步回调（由 `ChFeishu` 注入）。 */
  private readonly onInboundEvent: FeishuInboundFn;
  /** 可替换的 SDK 客户端与 WSClient 工厂（单测/自检可注入桩对象）。 */
  private readonly sdkFactory: FeishuSdkFactory;
  /** 停机标记：置 `true` 后拒绝启动新连接并静默丢弃晚到事件。 */
  private disposed = false;
  /** 各飞书应用的运行态表（与配置中的 `apps` 一一对应）。 */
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

  /**
   * 启动或重启单个应用的飞书 WS 长连接（强制保留 `wsConfig.pingTimeout >= 1` 并自动回滚半开连接）。
   * 调用方：`startAll`、`reconnect`。
   */
  async startEntry(input: { readonly entry: FeishuAppRuntimeEntry }): Promise<void> {
    // 1. 先安全关闭旧连接并校验停机与启用标志
    const entry = input.entry;
    this.stopEntry({ entry });
    if (this.disposed || !entry.app.enabled) return;

    const secrets = this.collectSecrets();
    const safeLogger = createSafeSdkLogger({ getSecrets: () => secrets });
    let createdWs: FeishuWsClientLike | undefined;
    try {
      // 2. 创建 OpenAPI 客户端并异步探测机器人自身 open_id（用于群聊 @ 精确判定）
      const client = await this.sdkFactory.createClient({
        appId: entry.app.appId, appSecret: entry.app.appSecret,
        loggerLevel: SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      if (this.disposed) return;
      entry.client = client;
      void this.probeBotOpenId(entry);


      // 3. 注册事件分发器：仅把 im.message.receive_v1 异步派发给上层处理，其余已读/表情事件静默吞掉
      const dispatcher = await this.sdkFactory.createDispatcher({
        loggerLevel: SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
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
        'im.message.message_read_v1': () => undefined,
        'im.message.reaction.created_v1': () => undefined,
        'im.message.reaction.deleted_v1': () => undefined,
        'im.chat.access_event.bot_p2p_chat_entered_v1': () => undefined,
      });


      // 4. 构造并启动 WSClient 长连接，挂载就绪/重连/错误状态回调
      const wsOptions = buildWsClientOptions({
        app: entry.app, pingTimeoutSec: this.config.pingTimeoutSec, logger: safeLogger,
        onReady: () => {
          entry.connected = true;
          entry.sdkState = 'connected';
          entry.lastError = '';
          console.log(`[ch_feishu] WS 已就绪 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
          if (entry.botOpenId.length === 0) void this.probeBotOpenId(entry);
        },
        onReconnecting: () => {
          entry.connected = false;
          entry.sdkState = 'reconnecting';
          entry.reconnectCount += 1;
        },
        onReconnected: () => {
          entry.connected = true;
          entry.sdkState = 'connected';
          entry.lastError = '';
          if (entry.botOpenId.length === 0) void this.probeBotOpenId(entry);
        },
        onError: (err) => {
          entry.connected = false;
          entry.sdkState = 'failed';
          entry.lastError = sanitizeSecretText({ text: err.message, secrets });
          console.error(`[ch_feishu] WS 连接错误 app=${entry.appIdPrefix}: ${entry.lastError}`);
        },
      });
      createdWs = await this.sdkFactory.createWsClient(wsOptions);
      if (this.disposed) {
        try { createdWs.close({ force: true }); } catch { /* 忽略停机强制关闭异常 */ }
        return;
      }
      entry.wsClient = createdWs;
      entry.sdkState = 'connecting';
      console.log(`[ch_feishu] 启动 WSClient app=${entry.appIdPrefix} ping=${String(wsOptions.wsConfig.pingTimeout)}s`);
      await createdWs.start({ eventDispatcher: dispatcher });
      this.syncEntryConnectionState(entry);
    } catch (err) {
      // 5. 启动异常时强制关闭半开连接并记录脱敏错误信息
      if (createdWs !== undefined) {
        try { createdWs.close({ force: true }); } catch { /* 忽略回滚关闭异常 */ }
        if (entry.wsClient === createdWs) entry.wsClient = undefined;
      }
      entry.connected = false;
      entry.sdkState = 'failed';
      entry.lastError = sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
      console.error(`[ch_feishu] 启动应用失败 app=${entry.appIdPrefix}: ${entry.lastError}`);
    }
  }

  /** 同步 SDK 连接状态至运行条目。 */
  private syncEntryConnectionState(entry: FeishuAppRuntimeEntry): void {
    if (entry.wsClient === undefined) { entry.connected = false; entry.sdkState = 'idle'; return; }
    if (typeof entry.wsClient.getConnectionStatus !== 'function') return;
    const status = entry.wsClient.getConnectionStatus();
    if (status === undefined || typeof status.state !== 'string') return;
    entry.sdkState = status.state;
    entry.connected = status.state === 'connected';
  }

  /** 手动触发指定或全部已启用应用重连。 */
  async reconnect(input: FeishuReconnectInput = {}): Promise<FeishuReconnectResult> {
    const targetId = typeof input.appId === 'string' ? input.appId.trim() : '';
    const targets = this.entries.filter((e) => {
      if (targetId.length > 0) return e.app.appId === targetId || e.appIdPrefix === targetId;
      return e.app.enabled;
    });
    if (targetId.length > 0 && targets.length === 0) throw new Error(`未找到匹配的飞书应用: ${targetId}`);
    const reconnected: string[] = [];
    for (const entry of targets) {
      if (entry.app.enabled) {
        await this.startEntry({ entry });
        reconnected.push(entry.appIdPrefix);
      }
    }
    return { ok: true, reconnected, status: this.getStatus() };
  }

  /** 停止单个应用的 WS 长连接。 */
  stopEntry(input: { readonly entry: FeishuAppRuntimeEntry }): void {
    const entry = input.entry;
    const prevWs = entry.wsClient;
    entry.wsClient = undefined;
    entry.connected = false;
    entry.sdkState = 'idle';
    if (prevWs !== undefined) {
      try { prevWs.close({ force: true }); } catch { /* 忽略关闭旧长连接异常 */ }
    }
  }

  /** 停机关闭全部应用长连接。 */
  async stopAll(): Promise<void> {
    this.disposed = true;
    for (const entry of this.entries) {
      this.stopEntry({ entry });
      entry.client = undefined;
    }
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
      return recordUtils.readStringField({ record: recordUtils.toPlainObject(res.data), keys: ['reaction_id'] });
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
    const targetId = typeof input.appId === 'string' ? input.appId.trim() : '';
    if (targetId.length > 0) return this.entries.find((i) => i.app.appId === targetId || i.appIdPrefix === targetId);
    const targetBotId = typeof input.botId === 'string' ? input.botId.trim() : '';
    if (targetBotId.length > 0) {
      const botReady = this.entries.find((i) => i.app.enabled && i.client !== undefined && i.app.botId === targetBotId);
      if (botReady !== undefined) return botReady;
      const botAny = this.entries.find((i) => i.app.botId === targetBotId);
      if (botAny !== undefined) return botAny;
      const sharedReady = this.entries.find(
        (i) => i.app.enabled && i.client !== undefined && i.app.allowAllUsers === true,
      );
      if (sharedReady !== undefined) return sharedReady;
    }
    const connected = this.entries.find((item) => item.app.enabled && item.client !== undefined);
    return connected ?? this.entries.find((item) => item.app.enabled);
  }

  /** 导出脱敏连接状态快照。 */
  getStatus(): FeishuStatusSnapshot {
    for (const entry of this.entries) this.syncEntryConnectionState(entry);
    return {
      enabled: this.config.enabled,
      pingTimeoutSec: this.config.pingTimeoutSec,
      apps: this.entries.map((entry) => ({
        appIdPrefix: entry.appIdPrefix, botId: entry.app.botId, enabled: entry.app.enabled,
        connected: entry.connected, sdkState: entry.sdkState, lastEventAt: entry.lastEventAt,
        processedCount: entry.processedCount, reconnectCount: entry.reconnectCount, lastError: entry.lastError,
      })),
    };
  }

  /** 异步探测机器人自身 open_id。 */
  private async probeBotOpenId(entry: FeishuAppRuntimeEntry): Promise<void> {
    if (this.disposed || entry.client === undefined) return;
    try {
      const res: unknown = await entry.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      const botObj = recordUtils.toPlainObject(recordUtils.toPlainObject(res).bot);
      const openId = recordUtils.readStringField({ record: botObj, keys: ['open_id'] });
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
  // 1. 按 key 长度倒序替换 mentions 数组中的 @_user_N 占位符，避免前缀误替换
  let cleaned = text;
  const rawMentions = Array.isArray(mentions) ? mentions : [];
  const sorted = rawMentions
    .filter((item): item is Record<string, unknown> => recordUtils.isPlainObject(item))
    .sort((l, r) => (
      recordUtils.readNonEmptyText({ value: r.key }).length - recordUtils.readNonEmptyText({ value: l.key }).length
    ));
  for (const m of sorted) {
    const key = recordUtils.readNonEmptyText({ value: m.key });
    if (key.length === 0) continue;
    const name = recordUtils.readNonEmptyText({ value: m.name });
    const openId = recordUtils.readNonEmptyText({ value: recordUtils.toPlainObject(m.id).open_id });
    const hitsBot = (botOpenId.length > 0 && openId === botOpenId)
      || (botName.length > 0 && name.toLowerCase() === botName.toLowerCase());
    if (hitsBot) cleaned = cleaned.replaceAll(key, '');
    if (hitsBot && name.length > 0) cleaned = cleaned.replaceAll(`@${name}`, '');
    if (hitsBot) continue;
    if (key.startsWith('@_user_') && name.length > 0) cleaned = cleaned.replaceAll(key, `@${name}`);
  }


  // 2. 清理残余 @机器人名 与富文本内联 <at> 标签
  if (botName.length > 0) cleaned = cleaned.replaceAll(`@${botName}`, '');
  cleaned = cleaned.replace(AT_TAG_RE, (_full, rawUid: string, rawInner: string) => {
    const uid = String(rawUid).trim();
    const noAt = String(rawInner).trim().replace(/^@+/u, '').trim();
    if (botOpenId.length > 0 && uid === botOpenId) return '';
    if (botName.length > 0 && noAt.toLowerCase() === botName.toLowerCase()) return '';
    if (botOpenId.length === 0) return '';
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
    const tag = recordUtils.readNonEmptyText({ value: el.tag });
    if (tag === 'img' || (tag === 'media' && recordUtils.readNonEmptyText({ value: el.file_key }).length === 0)) {
      const imgKey = recordUtils.readNonEmptyText({ value: el.image_key });
      if (imgKey.length > 0 && mediaRefs.length < MAX_POST_MEDIA_REFS) {
        mediaRefs.push({ kind: 'image', fileKey: imgKey, resourceType: 'image', fileName: '', token: '[图片]' });
      }
      chunks.push('[图片]');
      continue;
    }
    if (tag === 'media') {
      const fKey = recordUtils.readNonEmptyText({ value: el.file_key });
      const fName = recordUtils.readNonEmptyText({ value: el.file_name });
      if (mediaRefs.length < MAX_POST_MEDIA_REFS) {
        mediaRefs.push({ kind: 'media', fileKey: fKey, resourceType: 'file', fileName: fName, token: '[视频]' });
      }
      chunks.push('[视频]');
      continue;
    }
    if (tag === 'at') {
      const uid = recordUtils.readNonEmptyText({ value: el.user_id });
      const uname = recordUtils.readNonEmptyText({ value: el.user_name });
      if (botOpenId.length > 0 && uid === botOpenId) continue;
      if (botName.length > 0 && uname.toLowerCase() === botName.toLowerCase()) continue;
      if (uname.length > 0) chunks.push(`@${uname.replace(/^@+/u, '')}`);
      continue;
    }
    const piece = recordUtils.readNonEmptyText({ value: el.text }) || recordUtils.readNonEmptyText({ value: el.href });
    if (piece.length > 0) chunks.push(piece);
  }
  return chunks.join('').trim();
}

/** 解析飞书 `post` 富文本标题、段落与内嵌多图/附件清单。 */
function extractPostBody(
  record: Record<string, unknown>, botOpenId: string, botName: string,
): { readonly text: string; readonly mediaRefs: readonly FeishuMediaDescriptor[] } {
  // 1. 定位多语言正文容器并收集标题与文本段落
  const bodyObj = locatePostBody(record);
  const mediaRefs: FeishuMediaDescriptor[] = [];
  const lines: string[] = [];
  const title = recordUtils.readNonEmptyText({ value: bodyObj.title });
  if (title.length > 0) lines.push(title);

  const paragraphs = Array.isArray(bodyObj.content) ? bodyObj.content : [];
  for (const para of paragraphs) {
    const lineText = parsePostParagraph(para, mediaRefs, botOpenId, botName);
    if (lineText.length > 0) lines.push(lineText);
  }


  // 2. 收集富文本附带的非文件夹文件条目
  const files = Array.isArray(bodyObj.files) ? bodyObj.files : [];
  for (const rawFile of files) {
    if (!recordUtils.isPlainObject(rawFile) || rawFile.is_folder === true) continue;
    const fileKey = recordUtils.readNonEmptyText({ value: rawFile.file_key });
    if (fileKey.length === 0) continue;
    const fileName = recordUtils.readNonEmptyText({ value: rawFile.file_name });
    if (mediaRefs.length < MAX_POST_MEDIA_REFS) {
      mediaRefs.push({ kind: 'file', fileKey, resourceType: 'file', fileName, token: '[文件]' });
    }
    lines.push(fileName.length > 0 ? `[文件] ${fileName}` : '[文件]');
  }
  return { text: lines.join('\n'), mediaRefs };
}

/** 判定群聊消息是否真实 `@` 了当前机器人 `open_id`（依次检查 mentions 数组、text `<at>` 标签与 post 段落）。 */
function hasBotMention(
  msgObj: Record<string, unknown>, messageType: string, content: string, botOpenId: string,
): boolean {
  // 1. 优先核对事件顶层 mentions 数组中的精确 open_id
  const mentions = Array.isArray(msgObj.mentions) ? msgObj.mentions : [];
  for (const item of mentions) {
    if (!recordUtils.isPlainObject(item)) continue;
    const openId = recordUtils.readNonEmptyText({ value: recordUtils.toPlainObject(item.id).open_id });
    if (openId === botOpenId) return true;
  }
  if (content.length === 0) return false;


  // 2. 解析消息正文 JSON，检查 text 的 <at> 标签或 post 段落中的 at 元素
  let parsedJson: unknown;
  try { parsedJson = JSON.parse(content); }
  catch {
    if (messageType !== 'text') return false;
    for (const match of content.matchAll(AT_TAG_RE)) {
      if (String(match[1]).trim() === botOpenId) return true;
    }
    return false;
  }
  const rec = recordUtils.toPlainObject(parsedJson);
  if (messageType === 'text') {
    const rawText = recordUtils.readNonEmptyText({ value: rec.text });
    for (const match of rawText.matchAll(AT_TAG_RE)) {
      if (String(match[1]).trim() === botOpenId) return true;
    }
    return false;
  }
  if (messageType !== 'post') return false;
  const bodyObj = locatePostBody(rec);
  if (!Array.isArray(bodyObj.content)) return false;
  for (const para of bodyObj.content) {
    if (!Array.isArray(para)) continue;
    const hit = para.some((el) => (
      recordUtils.isPlainObject(el)
      && recordUtils.readNonEmptyText({ value: el.tag }) === 'at'
      && recordUtils.readNonEmptyText({ value: el.user_id }) === botOpenId
    ));
    if (hit) return true;
  }
  return false;
}

/**
 * 解析飞书消息内容 JSON（支持 `text` / `post` / `image` / `file` / `audio` / `media` / `sticker` / `merge_forward`）。
 * 调用方：`parseInboundEvent`、`fetchQuotedParentSummary`。
 */
export function parseMessageContent(input: {
  readonly messageType: string;    /** 飞书消息类型 */
  readonly content: string;        /** 原始内容 JSON 字符串 */
  readonly mentions?: unknown;     /** 可选提及列表 */
  readonly botOpenId?: string;     /** 可选机器人 open_id */
  readonly botName?: string;       /** 可选机器人名 */
}): { readonly text: string; readonly mediaRefs: readonly FeishuMediaDescriptor[] } {
  // 1. 快速处理特殊占位消息类型与空正文
  const msgType = input.messageType.trim().toLowerCase();
  const botOpenId = recordUtils.readNonEmptyText({ value: input.botOpenId });
  const botName = recordUtils.readNonEmptyText({ value: input.botName });
  if (msgType === 'merge_forward') return { text: '[合并转发消息]', mediaRefs: [] };
  if (msgType === 'sticker') return { text: '[表情包]', mediaRefs: [] };
  if (input.content.trim().length === 0) return { text: '', mediaRefs: [] };


  // 2. 反序列化内容 JSON（纯文本容错降级），按图片/文件音视频分支提取媒体引用
  let parsedJson: unknown;
  try { parsedJson = JSON.parse(input.content); }
  catch {
    if (msgType !== 'text') return { text: '', mediaRefs: [] };
    const rawClean = stripAllMentions(input.content, input.mentions, botOpenId, botName);
    return { text: rawClean.replace(/[ \t]+\n/gu, '\n').trim(), mediaRefs: [] };
  }
  const rec = recordUtils.toPlainObject(parsedJson);
  if (msgType === 'image') {
    const imgKey = recordUtils.readNonEmptyText({ value: rec.image_key });
    const refs: FeishuMediaDescriptor[] = [];
    if (imgKey.length > 0) {
      refs.push({ kind: 'image', fileKey: imgKey, resourceType: 'image', fileName: '', token: '[图片]' });
    }
    return { text: '[图片]', mediaRefs: refs };
  }
  if (msgType === 'file' || msgType === 'audio' || msgType === 'media') {
    const fileKey = recordUtils.readNonEmptyText({ value: rec.file_key });
    const fileName = recordUtils.readNonEmptyText({ value: rec.file_name });
    let durationMs: number | undefined;
    if (typeof rec.duration === 'number' && Number.isFinite(rec.duration) && rec.duration > 0) {
      durationMs = Math.floor(rec.duration);
    }
    let token = '[视频]';
    if (msgType === 'file') token = '[文件]';
    else if (msgType === 'audio') token = '[语音]';
    const refs: FeishuMediaDescriptor[] = [];
    if (fileKey.length > 0) refs.push({ kind: msgType, fileKey, resourceType: 'file', fileName, durationMs, token });
    if (msgType === 'file' && fileName.length > 0) return { text: `[文件] ${fileName}`, mediaRefs: refs };
    return { text: token, mediaRefs: refs };
  }


  // 3. 解析 text / post 正文并剥离指向机器人自身的 @ 提及
  let bodyText = '';
  let mediaRefs: readonly FeishuMediaDescriptor[] = [];
  if (msgType === 'text') bodyText = recordUtils.readNonEmptyText({ value: rec.text });
  else if (msgType === 'post') {
    const postRes = extractPostBody(rec, botOpenId, botName);
    bodyText = postRes.text;
    mediaRefs = postRes.mediaRefs;
  }
  const cleanText = stripAllMentions(bodyText, input.mentions, botOpenId, botName);
  return { text: cleanText.replace(/[ \t]+\n/gu, '\n').trim(), mediaRefs };
}

/**
 * 解析 `im.message.receive_v1` 入站事件：拦截自回环、校验群聊 `@` 与白名单并推导会话隔离 `scopeKey`。
 * 隔离规则：主人私聊复用主会话（`scopeKey = ''`），外部私聊按 `feishu:<chatId>:<openId>`，群聊按 `feishu:group:<chatId>`。
 */
export function parseInboundEvent(input: {
  readonly event: unknown;                     /** 原始事件载荷 */
  readonly appConfig: FeishuAppConfig;         /** 应用配置 */
  readonly ownerOpenIds: readonly string[];    /** 主人白名单 */
  readonly botOpenId?: string;                 /** 机器人自身 open_id */
  readonly botName?: string;                   /** 机器人展示名称 */
  readonly bots?: readonly BotConfig[];        /** 用最新机器人配置匹配私聊或群聊绑定 */
}): ParsedFeishuInbound {
  // 1. 提取事件基础字段并构造默认拒绝模板
  const eventObj = recordUtils.toPlainObject(input.event);
  const senderObj = recordUtils.toPlainObject(eventObj.sender);
  const msgObj = recordUtils.toPlainObject(eventObj.message);
  const messageId = recordUtils.readNonEmptyText({ value: msgObj.message_id });
  const chatId = recordUtils.readNonEmptyText({ value: msgObj.chat_id });
  const chatType = recordUtils.readNonEmptyText({ value: msgObj.chat_type }).toLowerCase();
  const senderType = recordUtils.readNonEmptyText({ value: senderObj.sender_type }).toLowerCase();
  const senderOpenId = recordUtils.readNonEmptyText({ value: recordUtils.toPlainObject(senderObj.sender_id).open_id });
  const messageType = recordUtils.readNonEmptyText({ value: msgObj.message_type }).toLowerCase();
  const parentId = recordUtils.readNonEmptyText({ value: msgObj.parent_id });
  const botOpenId = recordUtils.readNonEmptyText({ value: input.botOpenId });
  const contentStr = recordUtils.readNonEmptyText({ value: msgObj.content });
  const base: Omit<ParsedFeishuInbound, 'reason'> = {
    accepted: false, messageId, chatId, chatType, senderOpenId, messageType, parentId, isOwner: false,
    scopeKey: '', mergeKey: '', text: '', mediaRefs: [],
  };


  // 2. 依次过滤非法事件、机器人自回环、群聊未 @ 及白名单外用户（fail-closed）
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


  // 3. 推导会话隔离 scopeKey、连发合帧 mergeKey 并解析消息正文与媒体引用
  let scopeKey = `feishu:${chatId}:${senderOpenId}`;
  if (chatType !== 'p2p') scopeKey = `feishu:group:${chatId}`;
  if (chatType === 'p2p' && isOwner) scopeKey = '';
  const parsedBody = parseMessageContent({
    messageType, content: contentStr, mentions: msgObj.mentions,
    botOpenId, botName: recordUtils.readNonEmptyText({ value: input.botName }),
  });
  return {
    boundBotId: boundBot?.id,
    accepted: true, reason: 'ok', messageId, chatId, chatType, senderOpenId, messageType, parentId, isOwner,
    scopeKey, mergeKey: `feishu:${input.appConfig.appId}:${chatId}:${senderOpenId}`,
    text: parsedBody.text, mediaRefs: parsedBody.mediaRefs,
  };
}


// ======================================= 5. 入站媒体下载、引用父消息拉取与 3500 字分片回复 =======================================

/** 净化单段文件名（移除危险路径分隔符、`..` 与控制字符）。 */
function sanitizeSegment(rawText: string, fallback: string, maxLen: number): string {
  const tail = rawText.trim().split(/[\\/]+/u).pop();
  const base = typeof tail === 'string' && tail.trim().length > 0 ? tail.trim() : fallback;
  const clean = base.replace(/\.\./gu, '_').replace(/[<>:"/\\|?*\r\n\t\0]/gu, '_').trim().slice(0, maxLen);
  return clean.length === 0 ? fallback : clean;
}

/**
 * 流式读取有界二进制资源到 0600 权限的临时文件，超 20MB 立即中断流并清理残片。
 * 安全边界：兼顾 `Content-Length` 预检与流式实时字节累计双重防 OOM 门禁。
 */
async function streamResourceToTemp(
  response: unknown, maxBytes: number, tempPath: string,
): Promise<{ readonly totalBytes: number; readonly contentType: string }> {
  // 1. 解析响应头并按 Content-Length 预检体积上限，兼容整块 Buffer 响应
  const resObj = recordUtils.toPlainObject(response);
  const headers = recordUtils.toPlainObject(resObj.headers);
  const rawCt = typeof headers['content-type'] === 'string' ? headers['content-type'] : '';
  const contentType = (rawCt.split(';')[0] ?? '').trim();
  const rawLen = headers['content-length'];
  if (typeof rawLen === 'string' && /^\d+$/u.test(rawLen.trim()) && Number(rawLen.trim()) > maxBytes) {
    throw new Error('附件体积超出 20MB 上限');
  }
  if (Buffer.isBuffer(resObj.data)) {
    if (resObj.data.byteLength > maxBytes) throw new Error('附件体积超出 20MB 上限');
    fs.writeFileSync(tempPath, resObj.data, { mode: 0o600, flag: 'wx' });
    return { totalBytes: resObj.data.byteLength, contentType };
  }


  // 2. 逐块流式落盘至临时文件，超限时销毁上游流并在 finally 中清除不完整文件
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
      if (totalBytes > maxBytes) {
        stream.destroy?.();
        throw new Error('附件下载流超出 20MB 上限');
      }
      await fileHandle.write(bufChunk, 0, bufChunk.byteLength);
    }
    completed = true;
  } finally {
    await fileHandle.close();
    if (!completed) fs.rmSync(tempPath, { force: true });
  }
  return { totalBytes, contentType };
}

/** 拉取飞书引用父消息摘要文本（拉取失败或已撤回时安全降级）。 */
export async function fetchQuotedParentSummary(input: {
  readonly client: larkSdk.Client | undefined;    /** 飞书客户端 */
  readonly parentId: string;                      /** 父消息 ID */
  readonly botOpenId?: string;                    /** 可选机器人 open_id */
  readonly botName?: string;                      /** 可选机器人名称 */
}): Promise<string> {
  const cleanParentId = input.parentId.trim();
  if (input.client === undefined || cleanParentId.length === 0) return '';
  try {
    const res = await input.client.im.v1.message.get({
      path: { message_id: cleanParentId }, params: { user_id_type: 'open_id' },
    });
    const resData = recordUtils.toPlainObject(res.data);
    if (!Array.isArray(resData.items) || resData.items.length === 0) return '';
    const firstObj = recordUtils.toPlainObject(resData.items[0]);
    if (firstObj.deleted === true) return '【回复的消息：已撤回】';
    const parsed = parseMessageContent({
      messageType: recordUtils.readTextWithFallback({ record: firstObj, keys: ['msg_type'], fallback: 'text' }),
      content: recordUtils.readStringField({ record: recordUtils.toPlainObject(firstObj.body), keys: ['content'] }),
      mentions: firstObj.mentions, botOpenId: input.botOpenId, botName: input.botName,
    });
    const clean = parsed.text.replaceAll('【', '[').replaceAll('】', ']').trim().slice(0, MAX_QUOTED_CHARS);
    return clean.length === 0 ? '' : `【回复的消息：${clean}】`;
  } catch { return ''; }
}

/**
 * 解析并下载入站消息附件与引用父消息，拼装给模型的相对路径文本（绝不暴露宿主机绝对路径）。
 * 调用方：`ChFeishu.handleInboundEvent`。
 */
export async function resolveInboundContent(input: {
  readonly client: larkSdk.Client | undefined;    /** 飞书客户端 */
  readonly bus: Bus;                              /** 总线门面 */
  readonly botId: string;                         /** 机器人 ID */
  readonly parsed: ParsedFeishuInbound;           /** 解析后的入站消息 */
  readonly botOpenId?: string;                    /** 可选机器人 open_id */
  readonly botName?: string;                      /** 可选机器人名 */
  readonly secrets?: readonly string[];           /** 可选密钥脱敏列表 */
}): Promise<{ readonly text: string; readonly attachments: Record<string, unknown>[] }> {
  // 1. 拉取引用父消息摘要并准备当前日期的渠道附件归档路径
  const quotePrefix = await fetchQuotedParentSummary({
    client: input.client, parentId: input.parsed.parentId, botOpenId: input.botOpenId, botName: input.botName,
  });
  const attachments: Record<string, unknown>[] = [];
  const mediaNotes: string[] = [];
  const safeBotId = sanitizeSegment(input.botId, 'default', 64);
  const dayDirStr = tracer.FormatDateStamp({ separator: '-' });
  const channelDirName = `ch_feishu_${safeBotId}`;


  // 2. 逐项流式下载入站图片/文件/音视频并原子落盘，异常时脱敏且抹除本机路径前缀
  if (input.parsed.mediaRefs.length > 0 && input.client !== undefined) {
    const mediaDir = input.bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir',
      args: [`channels/${channelDirName}/${dayDirStr}/attachments`], reason: '确保飞书入站媒体落盘目录存在',
    });
    const msgPrefix = sanitizeSegment(input.parsed.messageId, 'msg', 48);
    for (let idx = 0; idx < input.parsed.mediaRefs.length; idx += 1) {
      const ref = input.parsed.mediaRefs[idx];
      if (ref === undefined) continue;
      const tempPath = path.resolve(mediaDir, `.tmp_${msgPrefix}_${String(idx + 1)}_${recordUtils.generateId20()}`);
      try {
        const res = await input.client.im.v1.messageResource.get({
          path: { message_id: input.parsed.messageId, file_key: ref.fileKey }, params: { type: ref.resourceType },
        });
        const loaded = await streamResourceToTemp(res, MAX_MEDIA_BYTES, tempPath);
        const ext = MIME_TO_EXT.get(loaded.contentType.toLowerCase()) ?? '.bin';
        const fallbackName = `${ref.kind}_${String(idx + 1)}${ext}`;
        const safeName = sanitizeSegment(ref.fileName || fallbackName, fallbackName, 96);
        const diskName = `${msgPrefix}_${safeName}`;
        fs.renameSync(tempPath, path.resolve(mediaDir, diskName));
        const relPath = `channels/${channelDirName}/${dayDirStr}/attachments/${diskName}`;
        attachments.push({
          kind: ref.kind, fileKey: ref.fileKey, fileName: diskName,
          mimeType: loaded.contentType || 'application/octet-stream', sizeBytes: loaded.totalBytes, relPath,
        });
        mediaNotes.push(`[附件已保存: ${relPath}]`);
      } catch (err) {
        fs.rmSync(tempPath, { force: true });
        const safeErr = sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets: input.secrets });
        mediaNotes.push(`[附件下载失败(${ref.kind}): ${safeErr.replaceAll(mediaDir, '').trim()}]`);
      }
    }
  }


  // 3. 拼装「引用摘要 + 消息正文 + 附件相对路径说明」交付给 bots 对话链路
  const parts: string[] = [];
  if (quotePrefix.length > 0) parts.push(quotePrefix);
  if (input.parsed.text.length > 0) parts.push(input.parsed.text);
  parts.push(...mediaNotes);
  return { text: parts.join('\n').trim(), attachments };
}

/** 飞书智能自适应出站消息类型（纯文本气泡 / 富文本 md 气泡 / Card 2.0 卡片）。 */
export type FeishuAutoMsgType = 'text' | 'post' | 'interactive';

/** 规范化单段正文内的加粗边界空格与中文标点侧翼空格，避免 CommonMark / 飞书解析器漏出 `**`。 */
function normalizeBoldInProse(prose: string): string {
  let out = prose.replace(/\*\*((?:(?!\*\*)[^\n])+?)\*\*/gu, (full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed.length === 0) return full;
    const lead = inner.startsWith(' ') ? ' ' : '';
    const trail = inner.endsWith(' ') ? ' ' : '';
    return `${lead}**${trimmed}**${trail}`;
  });
  out = out.replace(/(?<=[\p{L}\p{N}])(\*\*[\p{P}\p{S}](?:(?!\*\*)[^\n])*?\*\*)/gu, ' $1');
  out = out.replace(/(\*\*(?:(?!\*\*)[^\n])*?[\p{P}\p{S}]\*\*)(?=[\p{L}\p{N}])/gu, '$1 ');
  return out;
}

/**
 * 保护围栏代码块与行内代码不变，仅对自然语言正文修正中文标点紧贴 `**` 的加粗闭合问题。
 * 调用方：`buildFeishuReplyPayload`、`sendOutboundCard` 与离线探针。
 */
export function normalizeCjkBoldMarkdown(raw: string): string {
  if (!raw.includes('**')) return raw;
  const parts = raw.split(/(`{3,}[\s\S]*?`{3,}|`[^`\n]+`)/gu);
  return parts.map((seg, idx) => (idx % 2 === 1 ? seg : normalizeBoldInProse(seg))).join('');
}

/** 按方案 C 规则对单段飞书回复分级：表格/代码块升 `interactive`，常规 MD 走 `post`，纯文字留 `text`。 */
export function classifyFeishuReplyMode(text: string): FeishuAutoMsgType {
  if (/```/u.test(text)) return 'interactive';
  if (/\|[^\n]+\|\r?\n\s*\|?(?:\s*:?-{2,}:?\s*\|)+/u.test(text)) return 'interactive';
  if (/\*\*(?:(?!\*\*)[^\n])+?\*\*/u.test(text)) return 'post';
  if (/~~(?:(?!~~)[^\n])+?~~/u.test(text) || /`[^`\n]+`/u.test(text)) return 'post';
  if (/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/u.test(text)) return 'post';
  if (/^\s*#{1,6}\s+\S/mu.test(text) || /^\s*(?:---+|\*\*\*+)\s*$/mu.test(text)) return 'post';
  if (/^\s*(?:[-*+]\s+\S|\d+\.\s+\S|>\s+\S)/mu.test(text)) return 'post';
  return 'text';
}

/** 将 Markdown 适配为飞书无框富文本 `post`（`tag: md`）完全支持的格式（消除裸 `#`、`---` 与嵌套列表错位）。 */
function adaptMarkdownForFeishuPost(raw: string): string {
  const normalized = normalizeCjkBoldMarkdown(raw);
  const lines = normalized.split(/\r?\n/u).map((line) => {
    const headingMatch = /^\s*#{1,6}\s+(.+?)\s*$/u.exec(line);
    if (headingMatch !== null) {
      const inner = (headingMatch[1] ?? '').replace(/^\*{1,2}|\*{1,2}$/gu, '').trim();
      return inner.length > 0 ? `**${inner}**` : '';
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/u.test(line)) return '────────────';
    if (/^ {2,}[-*+]\s+/u.test(line)) return line.replace(/^ {2,}[-*+]\s+/u, '　• ');
    return line;
  });
  return lines.join('\n');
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
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: normalizeCjkBoldMarkdown(chunk) }] },
    };
    return { msgType: 'interactive', contentJson: JSON.stringify(card) };
  }
  const postText = adaptMarkdownForFeishuPost(chunk);
  const postPayload = { zh_cn: { content: [[{ tag: 'md', text: postText }]] } };
  return { msgType: 'post', contentJson: JSON.stringify(postPayload) };
}

/** 仅在富文本/卡片接口异常回退纯文本时剥离 Markdown 修饰符，保证降级消息仍清晰易读。 */
function stripMarkdownToPlainFallback(raw: string): string {
  return raw
    .replace(/^\s*#{1,6}\s+/gmu, '')
    .replace(/^\s*(?:---+|\*\*\*+)\s*$/gmu, '────────────')
    .replace(/\*\*((?:(?!\*\*)[^\n])+?)\*\*/gu, '$1')
    .replace(/`([^`\n]+)`/gu, '$1');
}

/** 扫描一段文本中的代码围栏开关，返回末尾若仍未闭合时的开围栏行（已闭合返回空串）。 */
function detectTrailingOpenFence(text: string): string {
  let openFence = '';
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*(`{3,})([^\s`]*)/u.exec(line);
    if (m === null) continue;
    const ticks = m[1] ?? '```';
    if (openFence.length === 0) {
      openFence = `${ticks}${m[2] ?? ''}`;
    } else if (ticks.length >= openFence.match(/^`+/u)![0].length) {
      openFence = '';
    }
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
    if (openFence.length > 0 && cursor < codePoints.length) {
      piece = `${piece}\n\`\`\``;
      carryFence = openFence;
    } else {
      carryFence = '';
    }
    chunks.push(piece);
  }
  return chunks;
}

/** 向飞书投递单条指定类型载荷（首片优先 `message.reply`，失败自动回退 `message.create`）。 */
async function deliverReplyChunkOnce(input: {
  readonly client: larkSdk.Client;                  /** 飞书客户端 */
  readonly chatId: string;                          /** 目标聊天 ID */
  readonly receiveIdType: 'chat_id' | 'open_id';    /** 接收者类型 */
  readonly msgType: FeishuAutoMsgType;              /** 飞书消息类型 */
  readonly contentJson: string;                     /** 消息内容 JSON */
  readonly replyTarget: string;                     /** 非空时优先引用回复 */
}): Promise<string> {
  let replyRes: { readonly code?: number; readonly data?: unknown } | undefined;
  if (input.replyTarget.length > 0) {
    try {
      replyRes = await input.client.im.v1.message.reply({
        path: { message_id: input.replyTarget },
        data: { msg_type: input.msgType, content: input.contentJson },
      });
    } catch { replyRes = undefined; }
  }
  if (replyRes !== undefined && (replyRes.code === undefined || replyRes.code === 0)) {
    const repId = recordUtils.readTextWithFallback({
      record: recordUtils.toPlainObject(replyRes.data), keys: ['message_id'], fallback: 'ok',
    });
    if (repId.length > 0) return repId;
  }
  const c = await input.client.im.v1.message.create({
    params: { receive_id_type: input.receiveIdType },
    data: { receive_id: input.chatId, msg_type: input.msgType, content: input.contentJson },
  });
  if (typeof c.code === 'number' && c.code !== 0) throw new Error(`飞书发送失败: code=${String(c.code)}`);
  return recordUtils.readStringField({ record: recordUtils.toPlainObject(c.data), keys: ['message_id'] });
}

/**
 * 智能分片发送飞书消息（方案 C：纯文字 `text` / 常规 MD `post` / 表格与代码块 Card 2.0 `interactive`，异常自动降级 `text`）。
 * 调用方：`ChFeishu.sendText`、`ChFeishu.handleInboundEvent`、`sendOutboundFile`（附带说明文字）。
 */
export async function sendReply(input: {
  readonly client: larkSdk.Client;       /** 飞书客户端 */
  readonly chatId: string;               /** 目标聊天或用户 ID */
  readonly text: string;                 /** 回复正文 */
  readonly replyToMessageId?: string;    /** 可选引用消息 ID */
}): Promise<{ readonly chunks: string[]; readonly messageIds: string[] }> {
  // 1. 按围栏安全切分文本并判定接收者 ID 类型（ou_ 开头走 open_id，否则走 chat_id）
  const chunks = splitReplyChunks({ text: input.text });
  const messageIds: string[] = [];
  const receiveIdType: 'chat_id' | 'open_id' = input.chatId.startsWith('ou_') ? 'open_id' : 'chat_id';
  const replyTarget = typeof input.replyToMessageId === 'string' ? input.replyToMessageId.trim() : '';


  // 2. 逐片按方案 C 投递；若富文本/卡片被飞书拒收，自动降级为净化纯文本重发保证零丢消息
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx] ?? '';
    const formatted = buildFeishuReplyPayload(chunk);
    const curReplyTarget = idx === 0 ? replyTarget : '';
    let sentMsgId: string;
    try {
      sentMsgId = await deliverReplyChunkOnce({
        client: input.client, chatId: input.chatId, receiveIdType,
        msgType: formatted.msgType, contentJson: formatted.contentJson, replyTarget: curReplyTarget,
      });
    } catch (richErr) {
      if (formatted.msgType === 'text') throw richErr;
      const fallbackJson = JSON.stringify({ text: stripMarkdownToPlainFallback(chunk) });
      sentMsgId = await deliverReplyChunkOnce({
        client: input.client, chatId: input.chatId, receiveIdType,
        msgType: 'text', contentJson: fallbackJson, replyTarget: curReplyTarget,
      });
    }
    if (sentMsgId.length > 0 && sentMsgId !== 'ok') messageIds.push(sentMsgId);
  }
  return { chunks, messageIds };
}
