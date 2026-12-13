/**
 * 积木 AI HTTP 服务独立启动入口（v0.8.106）：
 * 1. 核心职责：解析启动参数（支持 `serve` / `version` / `--version`），并装配完整骨架与业务插件启动 Web API 服务；
 * 2. 主机解析策略：显式 `--host` 优先，否则回读 `<dataDir>/config.yaml` 中的 `server.host`（支持 `0.0.0.0`），缺省回退 `127.0.0.1`；
 * 3. 核心导出：`ServeCliOptions`、`parseServeArgs`、`formatServeVersionLine`、`runServe`、`startServeMain`；
 * 4. 上下游协作：
 *    - 上游调用方：由 `src/Serve.js` 垫片、编译后可执行文件或直接 `bun src/ServeCore.ts` 启动；
 *    - 下游协作者：调用 `src/Main.ts` 总装应用并开启 `webApi` 插件，委托 `src/utils/ConfigUtils.ts` 读取版本号与默认主机。
 */
import * as path from 'node:path';
import * as url from 'node:url';
import * as util from 'node:util';
import type { JimuApp } from './Bus.ts';
import * as mainEntry from './Main.ts';
import * as configUtils from './utils/ConfigUtils.ts';
import * as recordUtils from './utils/RecordUtils.ts';

//==========================================================
// 一、默认监听参数常量与配置类型
//==========================================================

/** 默认 HTTP 监听主机地址（未显式传 `--host` 且配置未指定时使用）。 */
const DEFAULT_SERVE_HOST = '127.0.0.1';

/** 默认 HTTP 独立开发端口号（严格与线上 30186 端口隔离，防误冲突）。 */
const DEFAULT_SERVE_PORT = 30086;

/** 解析后的 HTTP 服务端启动参数结构。 */
export interface ServeCliOptions {
  readonly dataDir: string;          /** 数据目录路径 */
  readonly configPath?: string;      /** 可选显式 config.yaml 路径 */
  readonly dbPath?: string;          /** 可选 SQLite 数据库文件路径 */
  readonly host: string;             /** 监听主机地址 */
  readonly hostExplicit: boolean;    /** 命令行是否显式传入 --host */
  readonly port: number;             /** 监听端口号 */
  readonly showVersion: boolean;     /** 是否请求打印版本后立即退出 */
}

//==========================================================
// 二、参数解析与版本输出
//==========================================================

/**
 * 解析服务端命令行启动参数（支持 `serve` 位置子命令与 `version` / `--version` 版本查询）。
 * 边界校验：`--port` 必须为 `0~65535` 之间的合法整数，否则直接抛错中止启动。
 */
export function parseServeArgs(argv: readonly string[]): ServeCliOptions {
  // 1. 解析命令行标志位与位置子命令
  const parsed = util.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      config: { type: 'string' },
      db: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const showVersion = parsed.values.version === true || parsed.positionals[0] === 'version';
  const rawData = parsed.values.data;
  const dataDir = rawData !== undefined && rawData.length > 0 ? rawData : mainEntry.DEFAULT_DATA_DIR;


  // 2. 提取监听主机与端口号并校验端口合法区间
  let host = DEFAULT_SERVE_HOST;
  let hostExplicit = false;
  if (parsed.values.host !== undefined && parsed.values.host.trim().length > 0) {
    host = parsed.values.host.trim();
    hostExplicit = true;
  }
  let port = DEFAULT_SERVE_PORT;
  if (parsed.values.port !== undefined) {
    const parsedPort = Number(parsed.values.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new Error(`非法端口号：${parsed.values.port}`);
    }
    port = parsedPort;
  }
  return {
    dataDir, configPath: parsed.values.config, dbPath: parsed.values.db,
    host, hostExplicit, port, showVersion,
  };
}

/** 格式化服务端版本号输出行（供 `version` 与 `--version` 子命令打印）。 */
export function formatServeVersionLine(): string {
  return `XGAI V${configUtils.readPackageVersion()}`;
}

//==========================================================
// 三、服务启动与进程信号托管
//==========================================================

/**
 * 启动 HTTP 服务并输出实际监听基址横幅。
 * 若命令行未显式指定 `--host`，提前探测目标 `config.yaml` 的 `server.host` 作为默认绑定地址。
 */
export async function runServe(argv: readonly string[]): Promise<JimuApp> {
  // 1. 解析启动参数并回读配置文件中的默认 server.host
  const opts = parseServeArgs(argv);
  let effectiveHost = opts.host;
  if (!opts.hostExplicit) {
    let targetConfigPath = path.join(path.resolve(opts.dataDir), 'config.yaml');
    if (opts.configPath !== undefined && opts.configPath.trim().length > 0) {
      targetConfigPath = path.resolve(opts.configPath);
    }
    const configuredHost = configUtils.readServerHostFromConfig(targetConfigPath);
    if (configuredHost !== undefined) effectiveHost = configuredHost;
  }


  // 2. 装配应用并自动监听 Web API 端口，打印实际监听基址横幅
  const app = await mainEntry.createApp({
    dataDir: opts.dataDir, configPath: opts.configPath, dbPath: opts.dbPath, argv,
    webApi: { enabled: true, host: effectiveHost, port: opts.port, autoListen: true },
  });
  const baseUrl = app.bus.ReadVal({
    from: 'serve', plugin: 'webApi', key: 'baseUrl', reason: '读取 HTTP 服务实际监听地址并打印启动横幅',
  });
  console.log(`[jimu] HTTP 服务已启动：${baseUrl}`);
  return app;
}

/**
 * CLI 进程入口：优先响应 `version`/`--version` 快速退出，否则启动 HTTP 服务并托管 SIGINT/SIGTERM 优雅停机。
 * 边界处理：首次收到退出信号走优雅停机，二次收到退出信号立即强制 `process.exit(1)` 防挂死。
 */
export async function startServeMain(): Promise<void> {
  // 1. 版本查询快路径：打印版本后直接退出，不装配应用
  const rawArgv = process.argv.slice(2);
  if (parseServeArgs(rawArgv).showVersion) {
    console.log(formatServeVersionLine());
    process.exit(0);
    return;
  }


  // 2. 启动 HTTP 服务并注册双段式 SIGINT / SIGTERM 优雅停机句柄
  const app = await runServe(rawArgv);
  let closing = false;
  const handleShutdown = (): void => {
    if (closing) {
      console.error('[jimu] 收到第二次退出信号，立即强制退出');
      process.exit(1);
    }
    closing = true;
    void app.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);
}

/** 判定当前脚本是否作为 CLI 进程直接执行（兼容 Bun 源码直跑与编译单文件二进制）。 */
function isDirectCliRun(): boolean {
  if (import.meta.main) return true;
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(url.fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  startServeMain().catch((error: unknown) => {
    console.error(`[jimu] HTTP 服务启动失败：${recordUtils.getErrorMessage(error)}`);
    process.exit(1);
  });
}
