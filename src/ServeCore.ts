/** 玄圭AI 命令行入口。解析参数后交给 A1 启动，渠道开关由 A2、A3 读取配置。 */
import * as path from 'node:path';
import * as url from 'node:url';
import * as util from 'node:util';
import type { JimuApp } from './Bus.ts';
import { createApp, DEFAULT_DATA_DIR } from './flow.ts';
import * as configUtils from './utils/ConfigUtils.ts';
import * as recordUtils from './utils/RecordUtils.ts';


// ======================================= 默认监听参数与配置类型 =======================================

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
  readonly portExplicit: boolean;    /** 是否显式传入 --port */
  readonly port: number;             /** 监听端口号 */
  readonly showVersion: boolean;     /** 是否请求打印版本后立即退出 */
}


// ======================================= 参数解析与版本输出 =======================================

/**
 * 解析服务端命令行启动参数（支持 `serve` 位置子命令与 `version` / `--version` 版本查询）。
 * 边界校验：`--port` 必须为 `0~65535` 之间的合法整数，否则直接抛错中止启动。
 */
export function parseServeArgs(argv: readonly string[]): ServeCliOptions {
  const { values, positionals } = util.parseArgs({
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


  const host = values.host?.trim();
  const port = Number(values.port ?? DEFAULT_SERVE_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`非法端口号：${values.port}`);
  }
  return {
    dataDir: values.data || DEFAULT_DATA_DIR,
    configPath: values.config,
    dbPath: values.db,
    host: host || DEFAULT_SERVE_HOST,
    hostExplicit: Boolean(host),
    port,
    portExplicit: values.port !== undefined,
    showVersion: values.version === true || positionals[0] === 'version',
  };
}


/** 格式化服务端版本号输出行（供 `version` 与 `--version` 子命令打印）。 */
export function formatServeVersionLine(): string {
  return `XGAI V${configUtils.readPackageVersion()}`;
}


// ======================================= 服务启动与进程信号托管 =======================================

/** 传入显式地址覆盖项。HTTP 与飞书是否启动分别由 A2、A3 读取配置。 */
export async function runServe(argv: readonly string[]): Promise<JimuApp> {
  const opts = parseServeArgs(argv);
  const host = opts.hostExplicit ? opts.host : undefined;
  const port = opts.portExplicit ? opts.port : undefined;
  return createApp({
    dataDir: opts.dataDir, configPath: opts.configPath, dbPath: opts.dbPath, argv,
    webApi: { host, port },
  });
}


/** 首次退出信号等待资源释放，再次收到时强制退出。 */
export async function startServeMain(): Promise<void> {
  // 版本查询直接退出，不初始化插件。
  const rawArgv = process.argv.slice(2);
  if (parseServeArgs(rawArgv).showVersion) {
    console.log(formatServeVersionLine());
    process.exit(0);
    return;
  }


  const app = await runServe(rawArgv);
  let closing = false;
  const handleShutdown = (): void => {
    if (closing) {
      console.error('[XGAI] 收到第二次退出信号，立即强制退出');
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
    console.error(`[XGAI] HTTP 服务启动失败：${recordUtils.getErrorMessage(error)}`);
    process.exit(1);
  });
}
