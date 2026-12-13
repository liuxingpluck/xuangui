/** A3 · 飞书的入站回调在 ChFeishu.handleInboundEvent，去重和解析后交给 bots.receiveMessage → B1。 */
import type { Bus } from './Bus.ts';
import type { CreateAppOptions } from './types/Types.ts';
import * as feishuConfig from './plugins/ch_feishu/ClientRuntime.ts';

/** 挂载多机器人服务，返回 A1 是否应在装配完成后连接。建议英文：mountFeishu */
export async function 挂载渠道({ bus, options }: { bus: Bus; options: CreateAppOptions }): Promise<boolean> {
  const feishu = options.feishu;
  if (options.enableStore === false || feishu?.enabled === false) return false;
  const config = bus.ReadVal({
    from: 'app', plugin: 'resources', key: 'config', reason: '按配置决定是否启用飞书',
  });
  const channel = feishuConfig.parseFeishuConfig({ config });
  if (!channel.enabled) return false;
  const feishuPlugin = await import('./plugins/ch_feishu/Index.ts');
  const sdkFactory = feishu?.sdkFactory as feishuConfig.FeishuSdkFactory | undefined;
  await bus.Mount({
    plugin: feishuPlugin.ChFeishu, config: { bus, channel, sdkFactory },
    manifest: feishuPlugin.ChFeishu.manifest, reason: '装配飞书多应用长连接渠道',
  });
  return feishu?.autoConnect !== false;
}
