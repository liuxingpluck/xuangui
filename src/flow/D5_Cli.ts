/** D5 · 单轮命令行问答，使用独立应用，退出时关闭。 */
import { createApp } from './A1_Main.ts';
import type { CliOptions } from '../types/Types.ts';


// ======================================= 命令行创建并等待一次对话 =======================================
/** 独立运行一次问答，返回进程退出码。 */
export async function runCliMessage({ options, argv }: {
  options: CliOptions;        /** 命令行选项 */
  argv: readonly string[];    /** 原始参数 */
}): Promise<number> {
  if (options.message.length === 0) {
    console.error('用法：bun src/Cli.ts [--data <dir>] [--bot <id>] [--model <provider/model>] "<提问内容>"');
    return 2;
  }
  const app = await createApp({
    dataDir: options.dataDir,
    configPath: options.configPath,
    webApi: { enabled: false }, feishu: { enabled: false },
    scheduler: { autoStart: false },
    argv,
  });


  // 2. 解析机器人与模型配置，创建会话并打印启动摘要
  try {
    const resolvedBot = app.bus.CallFn({
      from: 'cli', plugin: 'resources', fn: 'resolveBotAndModel',
      args: [{ botId: options.botId, model: options.model, allowEmptyModel: true }],
      reason: '按命令行参数或默认配置统一解析机器人与生效模型',
    });
    const activeModel = resolvedBot.model;
    if (activeModel.length === 0) {
      console.error('[玄圭AI] 未指定模型且 config.yaml 对应机器人未配置 model 字段。');
      return 2;
    }
    const { botId, botName: botLabel, workspace: botWorkspace } = resolvedBot;
    const session = app.bus.CallFn({
      from: 'cli', plugin: 'sessions', fn: 'create',
      args: [{
        model: activeModel,
        meta: { botId, botName: botLabel, workspace: botWorkspace, workspaceId: botWorkspace, channel: 'cli' },
      }],
      reason: '创建带 20 位时间有序编号的内存会话实例',
    });
    const loadedConfigPath = app.bus.ReadVal({
      from: 'cli', plugin: 'resources', key: 'configPath', reason: '读取当前生效的 config.yaml 磁盘路径用于启动摘要输出',
    });
    const loadedConfig = app.bus.ReadVal({
      from: 'cli', plugin: 'resources', key: 'config', reason: '读取当前生效的配置快照统计已加载供应商数量',
    });
    const sessionLogPath = app.bus.CallFn({
      from: 'cli', plugin: 'sessions', fn: 'getLogPath', args: [session.row.id], reason: '获取当前会话的切片日志路径',
    });
    const providerCount = Object.keys(loadedConfig.providers).length;
    console.log(
      `[玄圭AI] 已加载 ${loadedConfigPath} | id=${session.row.id} | bot=${botLabel}`
        + ` | model=${activeModel} | providers=${String(providerCount)}`,
    );
    if (sessionLogPath.length > 0) console.log(`[玄圭AI] 会话切片日志：${sessionLogPath}`);


    // 3. 投递提问并阻塞等待主循环结束，按终态返回退出码
    session.send(options.message);
    const row = await session.run();
    console.log(row.reply);
    return row.state === 'done' ? 0 : 1;
  } finally {
    await app.close();
  }
}
