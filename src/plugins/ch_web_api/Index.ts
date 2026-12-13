/**
 * 积木 AI 首选纯净 HTTP 渠道插件总装入口（Cordis Service: `webApi`，插件名 `ch_web_api`）：
 * 1. 基于 Fastify 5 挂载桌面端（`dist/web/`）与手机版（`/m/`）前端界面，默认独立开发端口 `127.0.0.1:30086`；
 * 2. 以 Drizzle `webPreferencesTable` 为唯一表结构源登记 `web_preferences`，并集中装配全套业务与开放 API 路由；
 * 3. 核心导出：`webPreferencesTable`、`WebApiChannel`（暴露 `host` / `port` / `baseUrl` / `startListening`）。
 * 上游调用方：`src/plugins/Index.ts`、`srcChecks/`；
 * 下游依赖：`HttpCore.ts`、`StaticServe.ts` 及全部 7 组 `*Routes.ts` 路由模块。
 */
import * as cordis from 'cordis';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import * as fastify from 'fastify';
import type { Bus } from '../../Bus.ts';
import type { ModuleManifest } from '../../types/Types.ts';
import * as configParser from '../../utils/ConfigUtils.ts';
import * as apiRoutes from './ApiRoutes.ts';
import * as featureRoutes from './FeatureRoutes.ts';
import * as groupAndAttachmentRoutes from './GroupAndAttachmentRoutes.ts';
import * as httpCore from './HttpCore.ts';
import * as modelTreeRoutes from './ModelTreeRoutes.ts';
import * as relayRoutes from './RelayRoutes.ts';
import * as sessionRoutes from './SessionRoutes.ts';
import * as shareRoutes from './ShareRoutes.ts';
import * as staticServe from './StaticServe.ts';
import * as vgrRoutes from './VgrRoutes.ts';
import * as workspaceAgentReply from './WorkspaceAgentReply.ts';
import * as workspaceRoutes from './WorkspaceRoutes.ts';

//==========================================================
//  1. 监听常量与前端偏好 Drizzle 表定义
//==========================================================

/** 默认绑定本机回环主机地址（安全默认值，避免误暴露公网）。 */
const DEFAULT_HTTP_HOST = '127.0.0.1';
/** 默认独立开发与桌面壳后端监听端口。 */
const DEFAULT_HTTP_PORT = 30086;
/** Fastify 单次请求体大小上限（150 MiB，用于承载 100 MiB Base64 附件上传）。 */
const MAX_HTTP_BODY_BYTES = 150 * 1024 * 1024;

/** `web_preferences` 表 Drizzle 唯一 Schema 源。 */
export const webPreferencesTable = sqliteTable('web_preferences', {
  prefKey: text('pref_key').primaryKey(),                             /** 前端偏好配置唯一键名（如 default） */
  valueJson: text('value_json').notNull(),                            /** 序列化后的偏好配置 JSON 内容 */
  extJson: text('ext_json').notNull().default('{}'),                  /** 预留扩展字段 JSON */
  updatedAt: integer('updated_at').notNull(),                         /** 最近保存毫秒时间戳 */
});

//==========================================================
//  2. Cordis WebApiChannel 服务类
//==========================================================

/** Cordis HTTP 渠道服务（遵循 ch_ 前缀规范）。 */
export class WebApiChannel extends cordis.Service {
  /** 依赖骨架、存储、决策与机器人服务。 */
  static inject = ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots', 'decision'];

  /** 插件自声明能力清单：暴露绑定主机、端口、基址与启动监听方法。 */
  static manifest: ModuleManifest = {
    name: 'ch_web_api',
    serviceKey: 'webApi',
    summary: '提供纯粹 HTTP+JSON 对话后端并托管 dist/web/ 前端界面',
    inject: ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots', 'decision'],
    emits: [],
    listens: [
      { event: 'relay/inbox-created', handler: 'wakeRelayWaiters', description: '收到中继新消息事件后立即唤醒对应长轮询等待器' },
      { event: 'resources/config-reloaded', handler: 'onConfigReloaded', description: '磁盘或界面配置热重载后通过零 CPU SSE 推送前端刷新' },
      { event: 'session/before-tool', handler: '检查客户工具权限', description: '外部客户沙箱会话工具白名单与单次交卷幂等门禁' },
      { event: 'session/after-model', handler: '检查客户答复是否提交', description: '拦截外部会话未调 submit_reply 的停跑并提醒' },
    ],
    exports: [
      { name: 'host', kind: 'readonly', description: '当前 HTTP 服务监听主机地址' },
      { name: 'port', kind: 'readonly', description: '当前 HTTP 服务实际监听端口号' },
      { name: 'baseUrl', kind: 'readonly', description: '当前 HTTP 服务完整监听基址' },
      { name: 'startListening', kind: 'method', description: '启动监听：绑定并启动 Fastify HTTP 监听端口' },
    ],
  };

  /** 强类型总线显式门面实例。 */
  private readonly bus: Bus;

  /** HTTP 服务监听主机地址。 */
  readonly host: string;

  /** HTTP 服务实际监听端口号。 */
  port: number;

  /** HTTP 服务完整监听基址。 */
  baseUrl: string;

  /** 底层 Fastify 5 HTTP 服务实例。 */
  private readonly app: fastify.FastifyInstance;

  /** 构造 HTTP 渠道插件：按 Drizzle 单源注册偏好表、装配 Fastify 路由并绑定卸载清理。 */
  constructor(
    ctx: cordis.Context,
    config: {
      readonly bus: Bus;                                              /** 强类型总线门面 */
      readonly host?: string;                                         /** 可选监听主机 */
      readonly port?: number;                                         /** 可选监听端口 */
    },
  ) {
    // 1. 解析监听主机/端口与静态构建产物目录，并登记 web_preferences 数据表
    super(ctx, 'webApi');
    this.bus = config.bus;
    const rawHost = config.host?.trim() ?? '';
    this.host = rawHost.length > 0 ? rawHost : DEFAULT_HTTP_HOST;
    let resolvedPort = DEFAULT_HTTP_PORT;
    if (config.port !== undefined && Number.isInteger(config.port) && config.port >= 0) {
      resolvedPort = config.port;
    }
    this.port = resolvedPort;
    this.baseUrl = `http://${this.host}:${String(this.port)}`;

    const webDistDir = staticServe.findStaticDirByName('web');
    const mobileWebDistDir = staticServe.findStaticDirByName('web-mobile');
    const appVersion = configParser.readPackageVersion();

    this.bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'ch_web_api', table: webPreferencesTable }], reason: '初始化：按 Drizzle Schema 单源注册前端引导与界面偏好持久化表',
    });


    // 2. 创建 Fastify 实例并依次装配日志钩子、静态托管与 7 组业务路由模块
    this.app = fastify.fastify({ logger: false, bodyLimit: MAX_HTTP_BODY_BYTES });
    httpCore.挂载请求日志钩子({ app: this.app, bus: this.bus });
    staticServe.挂载前端静态路由({ app: this.app, webDistDir, mobileWebDistDir });
    const configSyncHandle = apiRoutes.registerApiAndSystemRoutes({
      app: this.app, bus: this.bus, getPort: () => this.port, appVersion,
    });
    this.bus.On({
      module: 'ch_web_api', event: 'resources/config-reloaded', handlerName: 'onConfigReloaded',
      reason: '监听配置热重载并经 SSE 通知已打开的设置页同步',
      handler: () => { configSyncHandle.notifyConfigReloaded(); },
    });
    const disposeExternalGuard = workspaceAgentReply.mountExternalReplyGuard(this.bus);
    this.ctx.effect(() => () => { disposeExternalGuard(); });
    workspaceRoutes.registerWorkspaceAndBoardRoutes({ app: this.app, bus: this.bus });
    sessionRoutes.registerSessionRoutes({ app: this.app, bus: this.bus });
    featureRoutes.registerFeatureRoutes({ app: this.app, bus: this.bus });
    const relayHandle = relayRoutes.registerRelayRoutes({ app: this.app, bus: this.bus });
    const groupHandle = groupAndAttachmentRoutes.registerGroupAndAttachmentRoutes({
      app: this.app, bus: this.bus, notifyRelayWaiters: relayHandle.notifyWaiters,
    });
    relayHandle.setGroupReplyHandler(groupHandle.handleRelayGroupReply);
    vgrRoutes.registerVgrRoutes({ app: this.app, bus: this.bus });
    shareRoutes.registerShareRoutes({ app: this.app, bus: this.bus });
    modelTreeRoutes.registerModelTreeRoutes({ app: this.app, bus: this.bus });


    // 3. 登记 Cordis 卸载钩子，停机时先关闭 SSE 长连接再优雅释放 HTTP 监听端口
    const fastifyRef = this.app;
    this.ctx.effect(() => async () => {
      configSyncHandle.closeAll();
      await fastifyRef.close();
    });
  }

  /** 启动监听：绑定并启动 Fastify TCP 端口监听，兼容 port=0 临时端口并更新实际端口号。 */
  async startListening(): Promise<void> {
    await this.app.listen({ host: this.host, port: this.port });
    const addr = this.app.server.address();
    if (addr !== null && typeof addr !== 'string') {
      this.port = addr.port;
      this.baseUrl = `http://${this.host}:${String(this.port)}`;
    }
  }

  /** 暴露底层 Fastify 实例（仅用于离线自检无端口 inject 测试）。 */
  getFastifyForTest(): fastify.FastifyInstance {
    return this.app;
  }
}
