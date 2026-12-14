// @ts-check
/** 保留 bun src/Serve.js 和旧版导入路径，启动逻辑见 ServeCore.ts。 */
import { startServeMain } from './ServeCore.ts';

export { parseServeArgs, formatServeVersionLine, runServe } from './ServeCore.ts';


// ======================================= 直接执行时启动服务 =======================================
if (import.meta.main) {
  startServeMain().catch((err) => {
    console.error(`[XGAI] HTTP 服务启动失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
