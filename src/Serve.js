// @ts-check
/**
 * HTTP 服务兼容入口转发垫片（v0.8.106）：
 * 1. 核心职责：保留 `bun src/Serve.js` 命令行习惯与历史导入路径的向后兼容；
 * 2. 转发实现：全部参数解析、主机回读、应用装配与信号停机逻辑收归 `src/ServeCore.ts`；
 * 3. 核心导出：`parseServeArgs`、`formatServeVersionLine`、`runServe`（直接透传自 `ServeCore.ts`）。
 */
import * as serveEntry from './ServeCore.ts';

//==========================================================
// 一、兼容转发导出与直接执行入口
//==========================================================

/** 透传服务端命令行参数解析函数。 */
export const parseServeArgs = serveEntry.parseServeArgs;
/** 透传服务端版本号格式化函数。 */
export const formatServeVersionLine = serveEntry.formatServeVersionLine;
/** 透传 HTTP 服务启动主函数。 */
export const runServe = serveEntry.runServe;

if (import.meta.main) {
  serveEntry.startServeMain().catch((err) => {
    console.error(`[jimu] HTTP 服务启动失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
