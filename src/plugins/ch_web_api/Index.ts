/**
 * 积木 AI 首选纯净 HTTP 渠道插件总装入口（Cordis Service: `webApi`，插件名 `ch_web_api`）：
 * 1. 基于 Fastify 5 挂载桌面端（`dist/web/`）与手机版（`/m/`）前端界面，默认独立开发端口 `127.0.0.1:30086`；
 * 2. 以 Drizzle `webPreferencesTable` 为唯一表结构源登记 `web_preferences`，并集中装配全套业务与开放 API 路由；
 * 3. 核心导出：`webPreferencesTable`、`WebApiChannel`（暴露 `host` / `port` / `baseUrl`）。
 * 上游调用方：`src/flow/A1_Main.ts`、`scripts/checks/`；
 * 下游依赖：`HttpCore.ts`、`StaticServe.ts` 及全部 7 组 `*Routes.ts` 路由模块。
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as cordis from 'cordis';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import * as fastify from 'fastify';
import type { Bus } from '../../Bus.ts';
import type { ModuleManifest } from '../../types/Types.ts';
import * as configParser from '../../utils/ConfigUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as apiRoutes from './ApiRoutes.ts';
import * as externalAiRoutes from './ExternalAiRoutes.ts';
import * as featureRoutes from './FeatureRoutes.ts';
import * as fsInspectRoutes from './FsInspectRoutes.ts';
import * as groupAndAttachmentRoutes from './GroupAndAttachmentRoutes.ts';
import * as httpCore from './HttpCore.ts';
import * as modelTreeRoutes from './ModelTreeRoutes.ts';
import * as releaseCenterRoutes from './ReleaseCenterRoutes.ts';
import * as relayRoutes from './RelayRoutes.ts';
import * as sessionRoutes from './SessionRoutes.ts';
import * as shareRoutes from './ShareRoutes.ts';
import * as staticServe from './StaticServe.ts';
import * as turnCanvasTracker from './TurnCanvasTracker.ts';
import * as uiBridgeRoutes from './UiBridgeRoutes.ts';
import * as vgrRoutes from './VgrRoutes.ts';
import * as workspaceAgentReply from './WorkspaceAgentReply.ts';
import * as workspaceRoutes from './WorkspaceRoutes.ts';


// ======================================= 1. 监听常量与前端偏好 Drizzle 表定义 =======================================

const DEFAULT_HTTP_HOST = '127.0.0.1';
const DEFAULT_HTTP_PORT = 30086;
const MAX_HTTP_BODY_BYTES = 150 * 1024 * 1024;

/** `web_preferences` 表 Drizzle 唯一 Schema 源。 */
export const webPreferencesTable = sqliteTable('web_preferences', {
  prefKey: text('pref_key').primaryKey(),               /** 前端偏好配置唯一键名（如 default） */
  valueJson: text('value_json').notNull(),              /** 序列化后的偏好配置 JSON 内容 */
  extJson: text('ext_json').notNull().default('{}'),    /** 预留扩展字段 JSON */
  updatedAt: integer('updated_at').notNull(),           /** 最近保存毫秒时间戳 */
});


// ======================================= 2. Cordis WebApiChannel 服务类 =======================================

/** Cordis HTTP 渠道服务（遵循 ch_ 前缀规范）。 */
export class WebApiChannel extends cordis.Service {
  static inject = ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots', 'decision'];

  static manifest: ModuleManifest = {
    name: 'ch_web_api', serviceKey: 'webApi',
    summary: '提供纯粹 HTTP+JSON 对话后端并托管 dist/web/ 前端界面',
    inject: ['resources', 'tools', 'sessions', 'sessionStore', 'store', 'bots', 'decision'],
    emits: [],
    listens: [
      { event: 'relay/inbox-created', handler: 'wakeRelayWaiters', description: '收到中继新消息事件后立即唤醒对应长轮询等待器' },
      { event: 'resources/config-reloaded', handler: 'onConfigReloaded', description: '配置热重载后经 Socket.IO 推送前端刷新' },
      { event: 'session/before-tool', handler: '检查客户工具权限', description: '外部客户沙箱会话工具白名单与单次交卷幂等门禁' },
      { event: 'session/after-model', handler: '检查客户答复是否提交', description: '拦截外部会话未调 submit_reply 的停跑并提醒' },
      { event: 'session/request-ready', handler: 'trackTurnRequestReady',
        description: '首步上下文就绪时在聚焦画布建立本轮执行卡与初始理解规划节点' },
      { event: 'session/after-model', handler: 'trackTurnAfterModel', description: '模型重试驳回时标记本轮拐点原因，供后续工具步骤挂接分支' },
      { event: 'session/after-tool', handler: 'trackTurnAfterTool', description: '工具调用完成后在聚焦画布实时追加步骤节点或异常拐点子节点' },
      { event: 'session/change', handler: 'trackTurnSessionChange',
        description: '会话收敛为 done/failed/stopped 终态时收口步骤并固化轮次快照' },
    ],
    exports: [
      { name: 'host', kind: 'readonly', description: '当前 HTTP 服务监听主机地址' },
      { name: 'port', kind: 'readonly', description: '当前 HTTP 服务实际监听端口号' },
      { name: 'baseUrl', kind: 'readonly', description: '当前 HTTP 服务完整监听基址' },
    ],
  };

  private readonly bus: Bus;
  readonly host: string;
  port: number;
  baseUrl: string;
  private readonly app: fastify.FastifyInstance;
  private httpsServers: net.Server[] = [];

  /** 构造 HTTP 渠道插件：按 Drizzle 单源注册偏好表、装配 Fastify 路由并绑定卸载清理。 */
  constructor(
    ctx: cordis.Context,
    config: {
      readonly bus: Bus;          /** 强类型总线门面 */
      readonly host?: string;     /** 可选监听主机 */
      readonly port?: number;     /** 可选监听端口 */
    },
  ) {
    super(ctx, 'webApi');
    this.bus = config.bus;
    this.host = config.host?.trim() || DEFAULT_HTTP_HOST;
    let resolvedPort = DEFAULT_HTTP_PORT;
    if (config.port !== undefined && Number.isInteger(config.port) && config.port >= 0) resolvedPort = config.port;
    this.port = resolvedPort;
    this.baseUrl = `http://${this.host}:${String(this.port)}`;

    const webDistDir = staticServe.findStaticDirByName('web');
    const mobileWebDistDir = staticServe.findStaticDirByName('web-mobile');
    const appVersion = configParser.readPackageVersion();
    this.bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'registerDrizzleTable',
      args: [{ plugin: 'ch_web_api', table: webPreferencesTable }], reason: '初始化：按 Drizzle Schema 单源注册前端引导与界面偏好持久化表',
    });

    this.app = fastify.fastify({ logger: false, bodyLimit: MAX_HTTP_BODY_BYTES, forceCloseConnections: true });
    const { io, registerTopic } = httpCore.创建实时网关({ app: this.app, bus: this.bus });
    httpCore.挂载请求日志钩子({ app: this.app, bus: this.bus });
    httpCore.installRoleGuard(this.app, this.bus);
    staticServe.挂载前端静态路由({ bus: this.bus, app: this.app, webDistDir, mobileWebDistDir });
    const configSyncHandle = apiRoutes.registerApiAndSystemRoutes({
      app: this.app, bus: this.bus, io, registerTopic, getPort: () => this.port, appVersion,
    });
    this.bus.On({
      module: 'ch_web_api', event: 'resources/config-reloaded', handlerName: 'onConfigReloaded',
      reason: '监听配置热重载并经 Socket.IO 通知已打开的设置页同步',
      handler: () => { configSyncHandle.notifyConfigReloaded(); },
    });
    const disposeExternalGuard = workspaceAgentReply.mountExternalReplyGuard(this.bus);
    const disposeTurnCanvas = turnCanvasTracker.mountTurnCanvasTracker(this.bus);
    this.ctx.effect(() => () => { disposeExternalGuard(); disposeTurnCanvas(); });

    const routeDeps = { app: this.app, bus: this.bus, io, registerTopic };
    workspaceRoutes.registerWorkspaceAndBoardRoutes(routeDeps);
    sessionRoutes.registerSessionRoutes(routeDeps);
    featureRoutes.registerFeatureRoutes(routeDeps);
    const relayHandle = relayRoutes.registerRelayRoutes(routeDeps);
    const groupHandle = groupAndAttachmentRoutes.registerGroupAndAttachmentRoutes({
      ...routeDeps, notifyRelayWaiters: relayHandle.notifyWaiters,
    });
    relayHandle.setGroupReplyHandler(groupHandle.handleRelayGroupReply);
    externalAiRoutes.registerExternalAiRoutes({
      app: this.app, bus: this.bus,
      waitForInboxWake: relayHandle.waitForInboxWake,
      getGroupReplyHandler: relayHandle.getGroupReplyHandler,
    });
    vgrRoutes.registerVgrRoutes(routeDeps);
    shareRoutes.registerShareRoutes(routeDeps);
    modelTreeRoutes.registerModelTreeRoutes(routeDeps);
    releaseCenterRoutes.registerReleaseCenterRoutes({ app: this.app, bus: this.bus });
    fsInspectRoutes.registerFsInspectRoutes({ app: this.app, bus: this.bus });
    uiBridgeRoutes.registerUiBridgeRoutes(routeDeps);
    this.ctx.effect(() => async () => {
      const servers = this.httpsServers.splice(0);
      for (const srv of servers) {
        await new Promise<void>((resolve) => { srv.close(() => { resolve(); }); });
      }
      await this.app.close();
    });
  }

  /** 启动监听：绑定并启动 Fastify TCP 端口监听，并按配置可选开启同进程局域网 HTTPS 端口。 */
  async startListening(): Promise<void> {
    await this.app.listen({ host: this.host, port: this.port });
    const addr = this.app.server.address();
    if (addr !== null && typeof addr !== 'string') {
      this.port = addr.port;
      this.baseUrl = `http://${this.host}:${String(this.port)}`;
    }
    const cfg = httpCore.readConfig(this.bus, '读取可选局域网 HTTPS TLS 端口与证书路径');
    const srvCfg = recordUtils.toPlainObject(cfg.raw.server);
    const httpsHost = recordUtils.readStringField({ record: srvCfg, keys: ['https_host', 'httpsHost'] }) || this.host;
    const portSet = new Set<number>();
    const addPort = (v: unknown): void => {
      if (typeof v === 'number' && Number.isInteger(v) && v > 0 && !(v === this.port && httpsHost === this.host)) {
        portSet.add(v);
      }
    };
    addPort(srvCfg.https_port);
    if (Array.isArray(srvCfg.https_ports)) srvCfg.https_ports.forEach(addPort);
    const httpsPorts = [...portSet];
    const certPath = recordUtils.readStringField({ record: srvCfg, keys: ['tls_cert', 'tlsCert'] });
    const keyPath = recordUtils.readStringField({ record: srvCfg, keys: ['tls_key', 'tlsKey'] });
    if (httpsPorts.length > 0 && certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      const cert = fs.readFileSync(certPath);
      const key = fs.readFileSync(keyPath);
      for (const httpsPort of httpsPorts) {
        const mux = net.createServer((sock) => {
          const timer = setTimeout(() => { sock.destroy(); }, 5_000);
          timer.unref?.();
          const clearTimer = (): void => { clearTimeout(timer); };
          sock.on('error', clearTimer);
          sock.once('close', clearTimer);
          sock.once('data', (chunk: Buffer) => {
            clearTimeout(timer);
            if (chunk[0] !== 0x16) {
              const head = chunk.toString('latin1');
              if (/^x-forwarded-proto:\s*https\b/imu.test(head)) {
                sock.pause();
                this.app.server.emit('connection', sock);
                sock.unshift(chunk);
                sock.resume();
                return;
              }
              const reqPath = (/^([A-Z]+)\s+(\/\S*)/u.exec(head)?.[2] ?? '/').replace(/[\r\n]/gu, '');
              const rawHost = /^host:\s*([^\r\n]+)/imu.exec(head)?.[1]?.trim() || `${httpsHost}:${String(httpsPort)}`;
              const hostHdr = rawHost.replace(/[\r\n]/gu, '');
              sock.end(
                `HTTP/1.1 308 Permanent Redirect\r\nLocation: https://${hostHdr}${reqPath}\r\n`
                + 'Content-Length: 0\r\nConnection: close\r\n\r\n',
              );
              return;
            }
            sock.pause();
            const tlsSock = new tls.TLSSocket(sock, { isServer: true, cert, key });
            tlsSock.on('error', () => { try { sock.destroy(); } catch { /* 忽略 */ } });
            Object.defineProperty(tlsSock, 'remoteAddress', { get: () => sock.remoteAddress });
            this.app.server.emit('connection', tlsSock);
            sock.unshift(chunk);
            sock.resume();
          });
        });
        await new Promise<void>((resolve, reject) => {
          mux.once('error', reject);
          mux.listen(httpsPort, httpsHost, () => { mux.off('error', reject); resolve(); });
        });
        this.httpsServers.push(mux);
      }
    }
  }

  /** 暴露底层 Fastify 实例（仅用于离线自检无端口 inject 测试）。 */
  getFastifyForTest(): fastify.FastifyInstance { return this.app; }
}
