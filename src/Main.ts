/**
 * 积木 AI 应用总装主入口（v0.8.106）：
 * 1. 核心职责：创建 Cordis 4 运行时容器与 Bus 强类型总线，按前置依赖顺序装配三大骨架插件与全部内置业务插件，
 *    并在装配完成后广播 `app/ready` 开工通知；
 * 2. 拥有常量与清单：`APP_MANIFEST`（总装入口能力清单）、`DEFAULT_DATA_DIR`（默认数据根目录名 `jimubotsData`）；
 * 3. 核心导出：`APP_MANIFEST`、`DEFAULT_DATA_DIR`、`createApp`（返回含 `ctx / bus / close()` 的 `JimuApp`）；
 * 4. 上下游协作：
 *    - 上游调用方：`src/Cli.ts`（命令行单轮对话）、`src/ServeCore.ts`（HTTP 服务入口）及各类自动化自检探针；
 *    - 下游协作者：`src/Bus.ts`（总线门面）、`src/Resources.ts` / `src/Tools.ts` / `src/sessions/Sessions.ts`（三大骨架）
 *      与 `src/plugins/Index.ts`（内置业务插件总装清单）。
 */
import * as cordis from 'cordis';
import * as busService from './Bus.ts';
import * as pluginsLoader from './plugins/Index.ts';
import * as resourcesPlugin from './Resources.ts';
import * as sessionsPlugin from './sessions/Sessions.ts';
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
  const bus = new busService.Bus(ctx, {
    dataDir, logDir: options.logDir, consoleLog: options.consoleLog, enableLog: options.enableLog, onLog: options.onLog,
  });
  if (bus.logFilePath.length > 0 && options.consoleLog !== false && options.enableLog !== false) {
    console.log(`[jimu] 日志落盘：${bus.logFilePath}`);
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
    await pluginsLoader.mountBuiltinPlugins({ bus, options });
  } catch (startupError) {
    // 启动阶段任一插件挂载失败时释放已挂载容器，防止半初始化泄漏
    await ctx.fiber.dispose();
    throw startupError;
  }


  // 3. 广播 app/ready 开工通知，并返回带幂等优雅停机句柄的 JimuApp 实例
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
