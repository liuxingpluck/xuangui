/** 玄圭AI 命令行入口。参数解析后交给 D5。 */
import * as util from 'node:util';
import * as mainEntry from './flow.ts';
import type { CliOptions } from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';


// ======================================= 一、命令行参数解析 =======================================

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


// ======================================= 运行命令行会话 =======================================
/** 命令行保留参数解析和进程退出，D5 负责实际问答。 */
export function runCli(argv: readonly string[]): Promise<number> {
  return mainEntry.runCliMessage({ options: parseCliArgs(argv), argv });
}


if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((error: unknown) => {
      console.error(`[jimu] 运行失败：${recordUtils.getErrorMessage(error)}`);
      process.exit(1);
    });
}
