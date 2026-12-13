/** A1 · 从 createApp 读起。启动顺序、渠道开放、失败回滚、服务停机都在这里。 */
import * as botsPlugin from './plugins/bots/Index.ts';
import * as builtinToolsPlugin from './plugins/builtin-tools/Index.ts';
import * as externalFlows from './plugins/ExternalFlows.ts';
import * as checklistPlugin from './plugins/checklist/Index.ts';
import * as decisionPlugin from './plugins/decision/Index.ts';
import * as modelRunnerPlugin from './plugins/model-runner/Index.ts';
import * as modelTreePlugin from './plugins/model-tree/Index.ts';
import * as schedulerPlugin from './plugins/scheduler/Index.ts';
import * as sessionStorePlugin from './plugins/session-store/Index.ts';
import * as storePlugin from './plugins/store/Index.ts';
import * as workspacesPlugin from './plugins/workspaces/Index.ts';
import * as cordis from 'cordis';
import * as busService from './Bus.ts';
import * as tracing from './trace/Tracer.ts';
import * as http from './Flow_A2_Http.ts';
import * as feishu from './Flow_A3_Feishu.ts';
import * as resourcesPlugin from './Resources.ts';
import * as sessionsPlugin from './Sessions.ts';
import * as toolsPlugin from './Tools.ts';
import type { CreateAppOptions, ModuleManifest } from './types/Types.ts';

//==========================================================
// 一、应用清单与默认运行目录常量
//==========================================================

/** 应用总装主入口能力声明（向 Bus 与 Resources 登记 `app/ready` 广播事件）。 */
export const APP_MANIFEST: ModuleManifest = {
  name: 'app',
  summary: '装配 Cordis 4 骨架插件与内置插件，经 Bus 统一登记能力声明并在就绪后广播 app/ready',
  inject: ['resources', 'tools', 'sessions', 'model'],
  emits: [{ event: 'app/ready', mode: 'emit', description: '所有骨架插件与业务插件装配完毕后广播开工通知' }],
  listens: [],
  exports: [],
};

/** 默认运行时数据存储目录名（存放 config.yaml、SQLite 数据库与切片日志，与线上目录保持一致）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';

//==========================================================
// 二、应用总装主入口
//==========================================================

/**
 * 装配 Cordis 4 骨架插件（Resources / Tools / Sessions）、Bus 总线门面与内置业务插件，并广播 `app/ready`。
 * 调用方：由 `src/Cli.ts`、`src/ServeCore.ts` 以及端到端集成测试调用；
 * 异常保障：若装配中途任一插件抛错，立即释放已挂载的 Cordis 容器，避免半初始化泄漏定时器和文件句柄。
 */
export async function createApp(options: CreateAppOptions = {}): Promise<busService.JimuApp> {
  // 1. 解析运行数据根目录并初始化 Cordis 容器与 Bus 总线门面
  let dataDir = DEFAULT_DATA_DIR;
  if (options.dataDir !== undefined && options.dataDir.length > 0) dataDir = options.dataDir;
  const ctx = new cordis.Context();
  const trace = new tracing.Tracer({
    dataDir, logDir: options.logDir, consoleLog: options.consoleLog, enableLog: options.enableLog, onLog: options.onLog,
  });
  const bus = new busService.Bus({ ctx, trace });
  if (trace.logFilePath.length > 0 && options.consoleLog !== false && options.enableLog !== false) {
    console.log(`[jimu] 日志落盘：${trace.logFilePath}`);
  }


  // 2. 按前置依赖序挂载三大骨架插件与全部内置业务插件（任一环节失败即回滚释放容器）
  try {
    await bus.Mount({
      plugin: resourcesPlugin.Resources,
      config: { dir: dataDir, configPath: options.configPath, configYaml: options.configYaml, bus },
      manifest: resourcesPlugin.Resources.manifest, reason: '初始化：挂载资源骨架插件并无损加载 config.yaml',
    });
    await bus.Mount({
      plugin: toolsPlugin.Tools, config: { bus }, manifest: toolsPlugin.Tools.manifest, reason: '初始化：挂载工具登记与前置关口骨架插件',
    });
    await bus.Mount({
      plugin: sessionsPlugin.Sessions, config: { bus },
      manifest: sessionsPlugin.Sessions.manifest, reason: '初始化：挂载会话状态机与主循环骨架插件',
    });
    bus.RegisterManifest(APP_MANIFEST);
    bus.CallFn({
      from: 'app', plugin: 'resources', fn: 'recordModuleManifest', args: [APP_MANIFEST],
      reason: '初始化：集中登记应用总装入口插件能力声明',
    });
    // 3. 先装配所有能力，再允许外部消息进入 B1。
    await 挂载业务插件({ bus, options });
    const 监听网页 = await http.挂载渠道({ bus, options });
    const 连接飞书 = await feishu.挂载渠道({ bus, options });
    for (const entry of options.extraPlugins ?? []) {
      const extraPlugin = typeof entry === 'function' ? entry(bus) : entry;
      await bus.Mount({
        plugin: extraPlugin.plugin, config: extraPlugin.config,
        manifest: extraPlugin.manifest, reason: extraPlugin.reason,
      });
    }

    // 4. HTTP 绑定失败则回滚。飞书在后台连接，个别机器人离线不影响网页使用。
    if (监听网页) {
      await bus.CallFn({
        from: 'app', plugin: 'webApi', fn: 'startListening', args: [],
        reason: '全部插件就绪后启动 HTTP 监听',
      });
      const baseUrl = bus.ReadVal({
        from: 'app', plugin: 'webApi', key: 'baseUrl', reason: '确认 HTTP 服务实际监听地址',
      });
      if (options.consoleLog !== false) console.log('[XGAI] HTTP 服务已启动　' + baseUrl);
    }
    if (连接飞书) {
      void bus.CallFn({
        from: 'app', plugin: 'feishu', fn: 'startAll', args: [], reason: '启动已启用的飞书机器人',
      }).catch(() => console.error('[飞书] 长连接启动失败，请检查渠道状态'));
    }
  } catch (startupError) {
    // 启动阶段任一插件挂载失败时释放已挂载容器，防止半初始化泄漏
    await ctx.fiber.dispose();
    throw startupError;
  }


  // 5. 广播 app/ready 开工通知，并返回带幂等优雅停机句柄的 JimuApp 实例
  const argvCopy = options.argv !== undefined ? [...options.argv] : [];
  bus.Emit({
    from: 'app', event: 'app/ready', mode: 'emit', payload: { argv: argvCopy },
    reason: '初始化：全部骨架插件与内置业务插件装配完毕，广播开工通知',
  });

  let closed = false;
  return {
    ctx,
    bus,
    /** 优雅关闭应用：先中止全部运行中会话防挂死，再级联释放 Cordis 容器与数据库连接。 */
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      bus.CallFn({
        from: 'app', plugin: 'sessions', fn: 'stopAllRunning', args: ['服务停机'], reason: '停机卸载前一键停止全部运行中会话防止挂死',
      });
      await ctx.fiber.dispose();
    },
  };
}

/**
 * 装配内置插件：按前置依赖顺序挂载工具、存储底座、模型运行器、机器人核心、领域插件与外部入站渠道。
 * 边界策略：`enableStore === false` 时跳过所有依赖 SQLite 的插件；CLI 或显式禁用时绝不拉起飞书长连接。
 * 建议英文：mountBuiltinPlugins
 */
async function 挂载业务插件(params: {
  readonly bus: busService.Bus;          /** 强类型总线门面实例 */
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
}
