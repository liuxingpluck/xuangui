/** A2 · 只有 server.enabled 明确开启才允许监听。新对话由 SessionRoutes → bots.receiveMessage → B1。 */
import type { Bus } from './Bus.ts';
import type { CreateAppOptions } from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';

/** 返回 A1 是否需要绑定端口。离线测试可以显式只装配路由。建议英文：mountHttp */
export async function 挂载渠道({ bus, options }: { bus: Bus; options: CreateAppOptions }): Promise<boolean> {
  const web = options.webApi;
  if (options.enableStore === false || web?.enabled === false) return false;
  const config = bus.ReadVal({
    from: 'app', plugin: 'resources', key: 'config', reason: '读取 server.enabled 与监听地址',
  });
  const server = recordUtils.toPlainObject(config.raw.server);
  const 仅装配路由 = web?.enabled === true && web.autoListen === false && server.enabled === undefined;
  if (server.enabled !== true && !仅装配路由) return false;

  const hostText = recordUtils.readStringField({ record: server, keys: ['host'] });
  const host = web?.host ?? (/^[^\s/?#\0]+$/u.test(hostText) ? hostText : undefined);
  const port = web?.port ?? server.port;
  if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error('server.port 必须是 0 到 65535 的整数');
  }
  const webApiPlugin = await import('./plugins/ch_web_api/Index.ts');
  await bus.Mount({
    plugin: webApiPlugin.WebApiChannel, config: { bus, host, port },
    manifest: webApiPlugin.WebApiChannel.manifest, reason: '装配 HTTP 对话与网页渠道',
  });
  return web?.autoListen !== false;
}
