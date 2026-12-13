/**
 * 积木 AI 极简命令行对话入口（v0.8.106）：
 * 1. 核心职责：解析 CLI 参数并经 `src/Flow_A1_Main.ts` 装配精简运行时（关闭飞书长连接与定时任务），跑通单轮真实模型对话；
 * 2. 核心导出：`parseCliArgs`（解析参数切片）、`runCli`（执行单轮对话并返回进程退出码 0/1/2）；
 * 3. 上下游协作：
 *    - 上游调用方：用户通过 `bun src/Cli.ts "<提问>"` 直接启动，或由 CLI 自检脚本导入 `runCli` 验证；
 *    - 下游协作者：调用 `src/Flow_A1_Main.ts` 总装应用，经 Bus 协同 `resources` 与 `sessions` 完成创建、执行与停机回收。
 */
import * as util from 'node:util';
import * as mainEntry from './Flow_A1_Main.ts';
import type { CliOptions } from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';

//==========================================================
// 一、命令行参数解析
//==========================================================

/**
 * 使用 Node/Bun 内置 `util.parseArgs` 解析命令行参数切片为 `CliOptions` 结构。
 * 支持 `--data`、`--config`、`--bot`、`--model`、`--prompt` 与位置参数自由拼接。
 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  // 1. 解析命名选项与位置参数
  const parsed = util.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      config: { type: 'string' },
      bot: { type: 'string' },
      model: { type: 'string' },
      prompt: { type: 'string' },
    },
  });


  // 2. 合并 --prompt 与位置文本，并回退默认数据目录
  const parts: string[] = [];
  if (parsed.values.prompt !== undefined) parts.push(parsed.values.prompt);
  parts.push(...parsed.positionals);
  const rawData = parsed.values.data;
  const dataDir = rawData !== undefined && rawData.length > 0 ? rawData : mainEntry.DEFAULT_DATA_DIR;
  return {
    dataDir,
    configPath: parsed.values.config,
    botId: parsed.values.bot,
    model: parsed.values.model,
    message: parts.join(' ').trim(),
  };
}

//==========================================================
// 二、单轮命令行对话主流程与进程入口
//==========================================================

/**
 * 执行一次命令行对话并输出模型回复文本，返回标准进程退出码（0 成功 / 1 运行异常 / 2 参数或配置缺失）。
 * 边界保障：CLI 模式下强制禁用飞书通道与定时调度器，并在 `finally` 中确保释放数据库连接与插件容器。
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  // 1. 校验提问内容并装配精简应用实例
  const options = parseCliArgs(argv);
  if (options.message.length === 0) {
    console.error('用法：bun src/Cli.ts [--data <dir>] [--bot <id>] [--model <provider/model>] "<提问内容>"');
    return 2;
  }
  const app = await mainEntry.createApp({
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
      console.error('[jimu] 未指定模型且 config.yaml 对应机器人未配置 model 字段。');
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
      `[jimu] 已加载 ${loadedConfigPath} | id=${session.row.id} | bot=${botLabel}`
        + ` | model=${activeModel} | providers=${String(providerCount)}`,
    );
    if (sessionLogPath.length > 0) console.log(`[jimu] 会话切片日志：${sessionLogPath}`);


    // 3. 投递提问并阻塞等待主循环结束，按终态返回退出码
    session.send(options.message);
    const row = await session.run();
    console.log(row.reply);
    return row.state === 'done' ? 0 : 1;
  } finally {
    await app.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((error: unknown) => {
      console.error(`[jimu] 运行失败：${recordUtils.getErrorMessage(error)}`);
      process.exit(1);
    });
}
