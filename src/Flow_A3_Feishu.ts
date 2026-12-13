/** A3 · 飞书入站由 ChFeishu.handleInboundEvent 去重、解析，再交给 bots.receiveMessage → B1。 */
import type { ChannelStartup } from './Flow_A1_Main.ts';
import type { FeishuApi } from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';


// ======================================= 检查飞书开关 =======================================
/** 开关通过后才加载飞书插件。应用凭据由插件校验，连接时机由 A1 决定。 */
export async function loadChannel({ bus, ctx, options, config }: ChannelStartup): Promise<FeishuApi | undefined> {
  if (options.feishu?.enabled === false) return;
  if (recordUtils.toPlainObject(config.channels?.feishu).enabled !== true) return;


  // ======================================= 加载飞书插件 =======================================
  const { ChFeishu } = await import('./plugins/ch_feishu/Index.ts');
  await bus.Mount({
    plugin: ChFeishu, config: { bus, snapshot: config, sdkFactory: options.feishu?.sdkFactory },
    reason: '加载飞书多应用插件',
  });
  return ctx.feishu;
}
