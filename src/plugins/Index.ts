/**
 * 积木 AI 内置插件装配总表（v0.8.106）：
 * 1. 核心职责：按严格依赖拓扑序向 Cordis 4 容器挂载全部内置业务插件（工具、存储、模型、机器人、
 *    工作区、工作清单、决策引擎、定时调度、HTTP 渠道、飞书长连接渠道与可选扩展插件）；
 * 2. 架构边界：唯一合法聚合 `src/plugins/*` 的装配入口，保持骨架（`Main.ts`）到插件层的单向依赖；
 * 3. 核心导出：`mountBuiltinPlugins`（由 `src/Main.ts` 的 `createApp` 在三大骨架就绪后调用）。
 */
import type { Bus } from '../Bus.ts';
import type { CreateAppOptions } from '../types/Types.ts';
import * as botsPlugin from './bots/Index.ts';
import * as builtinToolsPlugin from './builtin-tools/Index.ts';
import * as externalFlows from './ExternalFlows.ts';
import * as feishuConfig from './ch_feishu/ClientRuntime.ts';
import * as feishuPlugin from './ch_feishu/Index.ts';
import * as webApiPlugin from './ch_web_api/Index.ts';
import * as checklistPlugin from './checklist/Index.ts';
import * as decisionPlugin from './decision/Index.ts';
import * as modelRunnerPlugin from './model-runner/Index.ts';
import * as modelTreePlugin from './model-tree/Index.ts';
import * as schedulerPlugin from './scheduler/Index.ts';
import * as sessionStorePlugin from './session-store/Index.ts';
import * as storePlugin from './store/Index.ts';
import * as workspacesPlugin from './workspaces/Index.ts';

//==========================================================
// 一、内置业务插件总装配主流程
//==========================================================

/**
 * 装配内置插件：按前置依赖顺序挂载工具、存储底座、模型运行器、机器人核心、领域插件与外部入站渠道。
 * 边界策略：`enableStore === false` 时跳过所有依赖 SQLite 的插件；CLI 或显式禁用时绝不拉起飞书长连接。
 */
export async function mountBuiltinPlugins(params: {
  readonly bus: Bus;                     /** 强类型总线门面实例 */
  readonly options: CreateAppOptions;    /** 应用启动装配可选配置 */
}): Promise<void> {
  // 1. 挂载基础工具（内建文件/子会话）、可选存储底座、模型运行器与机器人插件
  const { bus, options } = params;

  await bus.Mount({
    plugin: builtinToolsPlugin.BuiltinTools, config: { bus },
    manifest: builtinToolsPlugin.BuiltinTools.manifest, reason: '初始化：挂载内建工作区文件与工作子会话工具插件',
  });

  if (options.enableStore !== false) {
    await bus.Mount({
      plugin: storePlugin.Store, config: { bus, dbPath: options.dbPath },
      manifest: storePlugin.Store.manifest, reason: '初始化：挂载 bun:sqlite + Drizzle 存储底座服务',
    });
    await bus.Mount({
      plugin: sessionStorePlugin.SessionStore, config: { bus },
      manifest: sessionStorePlugin.SessionStore.manifest, reason: '初始化：挂载默认会话与消息自动持久化插件',
    });
  }

  await bus.Mount({
    plugin: modelRunnerPlugin.ModelRunner, config: { bus },
    manifest: modelRunnerPlugin.ModelRunner.manifest, reason: '初始化：挂载事件驱动模型运行插件（响应 session/call-model）',
  });
  await bus.Mount({
    plugin: botsPlugin.Bots, config: { bus },
    manifest: botsPlugin.Bots.manifest, reason: '初始化：挂载机器人提示词注入、运行中会话感知与连发合并插件',
  });


  // r: 只挂载已显式配置的外部服务桥接。流程修订、人工审核和任务存储归外部服务。
  const config = bus.ReadVal({
    from: 'app', plugin: 'resources', key: 'config', reason: '检查外部流程接入开关',
  });
  if (Array.isArray(config.raw.external_flows)) {
    await bus.Mount({
      plugin: externalFlows.装配外部流程, config: { bus }, manifest: externalFlows.manifest,
      reason: '挂载受控的外部流程调用工具',
    });
  }


  // 2. 存储在线时，依次挂载工作区、工作清单、决策与后台定时扫描插件
  if (options.enableStore !== false) {
    await bus.Mount({
      plugin: workspacesPlugin.Workspaces, config: { bus },
      manifest: workspacesPlugin.Workspaces.manifest, reason: '初始化：挂载多工作区登记、安全文件清单与树形会话分支插件',
    });
    await bus.Mount({
      plugin: checklistPlugin.Checklist, config: { bus },
      manifest: checklistPlugin.Checklist.manifest, reason: '初始化：挂载极简工作清单任务与进展记录块持久化插件',
    });
    await bus.Mount({
      plugin: decisionPlugin.Decision, config: { bus },
      manifest: decisionPlugin.Decision.manifest, reason: '初始化：挂载实时语音与会话地图智能决策插件',
    });
    const cfgForPlugins = bus.ReadVal({
      from: 'app', plugin: 'resources', key: 'config', reason: '初始化：检查可选插件 model-tree 是否启用',
    });
    const rawMt = cfgForPlugins.raw.model_tree;
    const mtDisabled = typeof rawMt === 'object' && rawMt !== null && Reflect.get(rawMt, 'enabled') === false;
    if (!mtDisabled) {
      await bus.Mount({
        plugin: modelTreePlugin.ModelTree, config: { bus },
        manifest: modelTreePlugin.ModelTree.manifest, reason: '初始化：挂载独立可插拔模型树因果认知插件',
      });
    }
    await bus.Mount({
      plugin: schedulerPlugin.Scheduler,
      config: {
        bus,
        autoStart: options.scheduler?.autoStart ?? true,
        scanIntervalMs: options.scheduler?.scanIntervalMs,
      },
      manifest: schedulerPlugin.Scheduler.manifest,
      reason: '初始化：挂载极简后台定时扫描与自动任务触发插件',
    });
  }


  // 3. 按需挂载 Fastify HTTP 渠道（ch_web_api）并在 autoListen 开启时立即启动端口监听
  if (options.webApi?.enabled === true) {
    await bus.Mount({
      plugin: webApiPlugin.WebApiChannel, config: { bus, host: options.webApi.host, port: options.webApi.port },
      manifest: webApiPlugin.WebApiChannel.manifest, reason: '初始化：挂载纯净 HTTP 对话与前端托管渠道插件',
    });
    if (options.webApi.autoListen !== false) {
      await bus.CallFn({
        from: 'app', plugin: 'webApi', fn: 'startListening', args: [],
        reason: '初始化：启动 ch_web_api Fastify HTTP 服务端口监听',
      });
    }
  }


  // 4. 按配置条件挂载纯 Bun 飞书渠道插件（CLI 或显式关闭时绝不拨号）与外部自定义扩展插件
  const feishuOpt = options.feishu;
  if (options.enableStore !== false && feishuOpt?.enabled !== false) {
    const loadedConfig = bus.ReadVal({
      from: 'app', plugin: 'resources', key: 'config', reason: '初始化：读取 config.yaml 判断是否按配置挂载 ch_feishu 渠道',
    });
    const mountByOpt = feishuOpt?.enabled === true;
    const mountByConfig = feishuConfig.parseFeishuConfig({ config: loadedConfig }).enabled;
    if (mountByOpt || mountByConfig) {
      const sdkFactory = feishuOpt?.sdkFactory as feishuConfig.FeishuSdkFactory | undefined;
      await bus.Mount({
        plugin: feishuPlugin.ChFeishu, config: { bus, autoConnect: feishuOpt?.autoConnect ?? true, sdkFactory },
        manifest: feishuPlugin.ChFeishu.manifest, reason: '初始化：按配置条件挂载纯 Bun 飞书 WS 长连接渠道插件',
      });
    }
  }

  for (const entry of options.extraPlugins ?? []) {
    const extraPlugin = typeof entry === 'function' ? entry(bus) : entry;
    await bus.Mount({
      plugin: extraPlugin.plugin, config: extraPlugin.config,
      manifest: extraPlugin.manifest, reason: extraPlugin.reason,
    });
  }
}
