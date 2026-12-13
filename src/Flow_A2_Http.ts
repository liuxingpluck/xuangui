/** A2 · 只有 server.enabled 明确开启才允许监听。新对话由 SessionRoutes → bots.receiveMessage → B1。 */
import type { ChannelStartup } from './Flow_A1_Main.ts';
import type { WebApiApi } from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';


// ======================================= 检查 HTTP 开关 =======================================
/** 只加载已启用的 HTTP 插件。离线测试可只装配路由，实际监听由 A1 决定。 */
export async function loadChannel({ bus, ctx, options, config }: ChannelStartup): Promise<WebApiApi | undefined> {
  const web = options.webApi;
  if (web?.enabled === false) return;
  const server = recordUtils.toPlainObject(config.raw.server);
  const routesOnly = web?.enabled === true && web.autoListen === false && server.enabled === undefined;
  if (server.enabled !== true && !routesOnly) return;


  // ======================================= 确定监听地址和端口 =======================================
  const hostText = recordUtils.readStringField({ record: server, keys: ['host'] });
  const host = web?.host ?? (/^[^\s/?#\0]+$/u.test(hostText) ? hostText : undefined);
  const port = web?.port ?? server.port;
  if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error('server.port 必须是 0 到 65535 的整数');
  }


  // ======================================= 加载 HTTP 插件 =======================================
  const { WebApiChannel } = await import('./plugins/ch_web_api/Index.ts');
  await bus.Mount({
    plugin: WebApiChannel, config: { bus, host, port },
    reason: '装配 HTTP 对话与网页渠道',
  });
  return ctx.webApi;
}
