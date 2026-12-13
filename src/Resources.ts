/**
 * 积木 AI 资源骨架插件（Cordis Service: `resources`，v0.8.106）：
 * 1. 核心职责：无损加载与热重载 `config.yaml`，提供供应商/机器人解析、配置无损回写、插件状态/清单/事件台账查询
 *    以及防路径穿越的运行时子目录管理；
 * 2. 拥有常量与内存台账：`CONFIG_FILE_NAME`、`pluginStatus`、`eventBindings`、`moduleManifests`、`configRevision`；
 * 3. 核心导出：`Resources` 服务类及静态能力清单 `Resources.manifest`；
 * 4. 上下游协作：
 *    - 上游调用方：由 `src/Flow_A1_Main.ts` 首个挂载，被 `Bus`、各业务插件及 `web-api` 设置接口经总线频繁读取与更新；
 *    - 下游协作者：委托 `src/utils/ConfigUtils.ts` 执行 YAML 解析、无损 AST 补丁写回与磁盘文件监听。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Bus } from './Bus.ts';
import type * as types from './types/Types.ts';
import * as configUtils from './utils/ConfigUtils.ts';
import * as recordUtils from './utils/RecordUtils.ts';

//==========================================================
// 一、模块常量与资源骨架服务类
//==========================================================

/** 数据根目录下主配置文件默认文件名。 */
const CONFIG_FILE_NAME = 'config.yaml';

/** Cordis 资源骨架插件：直读 config.yaml、提供供应商/机器人/在线插件与能力声明查询及运行目录管理。 */
export class Resources extends cordis.Service {
  /** 插件能力声明：声明配置广播事件与全部允许外部调用的成员白名单。 */
  static manifest: types.ModuleManifest = {
    name: 'resources',
    serviceKey: 'resources',
    summary: '无损加载 config.yaml，提供配置解析、目录管理与插件/事件清单查询',
    inject: [],
    emits: [{ event: 'resources/config-reloaded', mode: 'emit', description: '磁盘配置重载完成后广播最新配置快照' }],
    listens: [],
    exports: [
      { name: 'root', kind: 'readonly', description: '数据根目录绝对路径' },
      { name: 'configPath', kind: 'readonly', description: 'config.yaml 完整磁盘路径' },
      { name: 'config', kind: 'readonly', description: '当前只读加载的配置快照' },
      { name: 'configRevision', kind: 'readonly', description: '单调递增配置同步版本号' },
      { name: 'reloadConfig', kind: 'method', description: '重载磁盘 config.yaml 并广播通知' },
      { name: 'resolveModel', kind: 'method', description: '按 provider/model 解析供应商与纯模型名' },
      { name: 'pickBot', kind: 'method', description: '按 ID 或名称定位机器人配置' },
      { name: 'resolveBotAndModel', kind: 'method', description: '统一按优先级解析目标机器人、工作区、模型与外置节点' },
      { name: 'updateBotConfig', kind: 'method', description: '局部更新机器人配置并无损写回 config.yaml 后热重载生效' },
      { name: 'updateDevConfig', kind: 'method', description: '局部更新开发源码目录与编辑器路径并写回 config.yaml 后热重载' },
      { name: 'updateGeneralConfig', kind: 'method', description: '局部更新通用设置并无损写回 config.yaml 后热重载' },
      { name: 'recordPluginStatus', kind: 'method', description: '登记已挂载插件的在线或失败状态' },
      { name: 'recordModuleManifest', kind: 'method', description: '登记插件能力声明并绑定卸载清理' },
      { name: 'listModuleManifests', kind: 'method', description: '查询全部已挂载插件的能力声明' },
      { name: 'recordEventBinding', kind: 'method', description: '登记插件对指定事件的响应函数' },
      { name: 'listEventBindings', kind: 'method', description: '查询指定事件或全部事件的响应清单' },
      { name: 'listOnlinePlugins', kind: 'method', description: '单函数查询全部在线插件状态列表' },
      { name: 'isPluginOnline', kind: 'method', description: '判断指定插件当前是否已挂载在线' },
      { name: 'getRuntimeDir', kind: 'method', description: '校验并按需创建运行时子目录' },
    ],
  };

  readonly root: string;                                  /** 数据根目录绝对路径 */
  readonly configPath: string;                            /** config.yaml 完整磁盘路径 */
  config: types.ConfigSnapshot;                           /** 当前只读生效的配置快照 */
  configRevision = 1;                                     /** 单调递增配置同步版本号 */
  private readonly bus: Bus | undefined;                  /** 总线显式门面引用 */
  private readonly hasInlineConfigYaml: boolean;          /** 是否纯内存内联 YAML 测试模式 */
  private ignoreWatchUntilMs = 0;                         /** 自身写盘静音截止时间戳 */
  private readonly configWatcher?: {
    readonly stop: () => void;               /** 停止监听句柄 */
    readonly syncFingerprint: () => void;    /** 刷新文件指纹句柄 */
  };                                                                /** 磁盘外部变更监听器 */
  private readonly pluginStatus: types.PluginStatus[] = [];         /** 插件挂载状态台账 */
  private readonly eventBindings: types.EventBinding[] = [];        /** 事件监听绑定台账 */
  private readonly moduleManifests: types.ModuleManifest[] = [];    /** 模块能力声明台账 */

  /**
   * 初始化资源骨架插件：定位配置文件、无损解析初始快照、按需启动零 CPU 外部变更监听并自登记能力声明。
   * 调用方：由 `src/Flow_A1_Main.ts` 在启动阶段第一个通过 `bus.Mount` 挂载。
   */
  constructor(ctx: cordis.Context, options: {
    readonly dir: string;            /** 运行时数据根目录 */
    readonly configPath?: string;    /** 可选显式 config.yaml 路径 */
    readonly configYaml?: string;    /** 可选内联 YAML 文本 */
    readonly bus?: Bus;              /** 可选总线实例 */
  }) {
    // 1. 绑定总线句柄并归一化数据根目录与 config.yaml 完整路径
    super(ctx, 'resources');
    this.bus = options.bus;
    this.root = path.resolve(options.dir);
    let resolvedConfigPath = path.join(this.root, CONFIG_FILE_NAME);
    if (options.configPath !== undefined) resolvedConfigPath = path.resolve(options.configPath);
    this.configPath = resolvedConfigPath;
    this.hasInlineConfigYaml = options.configYaml !== undefined;


    // 2. 读取初始 YAML（内联测试文本优先，否则直读磁盘文件）并解析为只读配置快照
    let initialRawYaml = options.configYaml ?? '';
    if (options.configYaml === undefined && fs.existsSync(this.configPath)) {
      initialRawYaml = fs.readFileSync(this.configPath, 'utf8');
    }
    this.config = configUtils.parseConfigYaml(initialRawYaml);


    // 3. 磁盘模式下启动外部修改监听器并随 Cordis 卸载自动停表，最后自登记能力清单
    if (!this.hasInlineConfigYaml && fs.existsSync(this.configPath)) {
      this.configWatcher = configUtils.startConfigFileWatcher({
        configPath: this.configPath,
        shouldIgnore: () => Date.now() < this.ignoreWatchUntilMs,
        onExternalChange: () => { this.reloadConfig(); },
      });
      const watcherRef = this.configWatcher;
      this.ctx.effect(() => () => { watcherRef.stop(); });
    }
    this.recordModuleManifest(Resources.manifest);
  }

  /** 向总线广播配置重载通知。 */
  private emitConfigReloaded(nextConfig: types.ConfigSnapshot, reason: string): void {
    if (this.bus === undefined) return;
    this.bus.Emit({ from: 'resources', event: 'resources/config-reloaded', mode: 'emit', payload: nextConfig, reason });
  }

  /** 无损原子写回磁盘 YAML 并触发重载。 */
  private writeDiskAndReload(nextYamlText: string): types.ConfigSnapshot {
    this.ignoreWatchUntilMs = Date.now() + 1800;
    configUtils.原子写入文件({ filePath: this.configPath, content: nextYamlText });
    return this.reloadConfig();
  }

  /** 重载磁盘 config.yaml 并经总线广播 resources/config-reloaded。 */
  reloadConfig(): types.ConfigSnapshot {
    const nextConfig = configUtils.parseConfigYaml(fs.readFileSync(this.configPath, 'utf8'));
    this.config = nextConfig;
    this.configRevision += 1;
    if (this.configWatcher !== undefined) this.configWatcher.syncFingerprint();
    this.emitConfigReloaded(nextConfig, '磁盘 config.yaml 重载完成，广播最新配置快照');
    return nextConfig;
  }

  /** 按完整模型标识（provider/model，支持嵌套斜杠）解析上游供应商配置与纯模型名。 */
  resolveModel(fullModel: string): types.ResolvedModelTarget | undefined {
    const slashIndex = fullModel.indexOf('/');
    if (slashIndex <= 0 || slashIndex >= fullModel.length - 1) return undefined;
    const providerId = fullModel.slice(0, slashIndex).trim();
    const modelId = fullModel.slice(slashIndex + 1).trim();
    const provider = this.config.providers[providerId];
    return provider !== undefined ? { provider, modelId, fullModel } : undefined;
  }

  /** 按 ID 或显示名定位机器人配置（省略时默认取第一个机器人）。 */
  pickBot(botId?: string): types.BotConfig | undefined {
    if (botId !== undefined) return this.config.bots.find((bot) => bot.id === botId || bot.name === botId);
    return this.config.bots[0];
  }

  /**
   * 局部更新指定机器人配置并无损写回 `config.yaml` 后热重载（纯内存测试模式同步更新内存快照）。
   * 调用方：由 Web 设置页配置保存接口经 Bus 调用；边界：botId 缺失抛 400，未命中机器人抛 404。
   */
  updateBotConfig(input: types.UpdateBotConfigInput): types.BotConfig {
    // 1. 校验 botId 入参并定位现有机器人配置、规整补丁字段
    if (!recordUtils.isPlainObject(input) || typeof input.botId !== 'string' || input.botId.trim().length === 0) {
      throw configUtils.创建带状态码错误({ statusCode: 400, message: 'botId 不能为空' });
    }
    const cleanBotId = input.botId.trim();
    const existingBot = this.config.bots.find((bot) => bot.id === cleanBotId);
    if (existingBot === undefined) {
      throw configUtils.创建带状态码错误({ statusCode: 404, message: `找不到机器人：${cleanBotId}` });
    }
    const validated = configUtils.校验与规整Bot补丁({
      existingBot, patch: input.patch, allBots: this.config.bots,
    });


    // 2. 磁盘模式走无损 YAML 回写并热重载，纯内存模式原地更新快照并广播
    if (!this.hasInlineConfigYaml && fs.existsSync(this.configPath)) {
      const nextYaml = configUtils.无损写回BotYaml({
        yamlText: fs.readFileSync(this.configPath, 'utf8'),
        targetBotId: existingBot.id, nextBot: validated.nextBot, patch: validated.normalizedPatch,
      });
      this.writeDiskAndReload(nextYaml);
      return this.config.bots.find((bot) => bot.id === existingBot.id) ?? validated.nextBot;
    }
    this.config = configUtils.内存更新配置快照({ config: this.config, botId: existingBot.id, nextBot: validated.nextBot });
    this.emitConfigReloaded(this.config, '内存模式下更新机器人配置并广播最新配置快照');
    return validated.nextBot;
  }

  /**
   * 局部更新 `dev.source_dir` 与 `dev.editor_path` 并无损写回 `config.yaml` 后热重载。
   * 调用方：由开发工具配置接口调用，确保热更新同时递增 `configRevision`。
   */
  updateDevConfig(input: types.UpdateDevConfigInput): types.DevConfig {
    // 1. 校验并归一化开发目录与编辑器补丁
    const validated = configUtils.校验与规整Dev配置({ existingDev: this.config.dev, input });


    // 2. 磁盘模式无损落盘并重载，纯内存模式同步更新快照与版本号
    if (!this.hasInlineConfigYaml && fs.existsSync(this.configPath)) {
      const nextYaml = configUtils.无损写回DevYaml({
        yamlText: fs.readFileSync(this.configPath, 'utf8'), patch: validated.patch,
      });
      this.writeDiskAndReload(nextYaml);
      return this.config.dev ?? validated.nextDev;
    }
    this.config = configUtils.内存更新Dev配置快照({
      config: this.config, nextDev: validated.nextDev, patch: validated.patch,
    });
    this.configRevision += 1;
    this.emitConfigReloaded(this.config, '内存模式下更新开发配置并广播最新配置快照');
    return validated.nextDev;
  }

  /**
   * 局部更新通用配置（`default_model` / `channels.feishu.*`）并无损写回 `config.yaml` 后热重载。
   * 调用方：由 Web 通用设置面板提交保存时经 Bus 调用。
   */
  updateGeneralConfig(input: types.UpdateGeneralConfigInput): types.ConfigSnapshot {
    // 1. 校验通用设置补丁字段合法性
    const patch = configUtils.validateGeneralSettingsPatch(input);


    // 2. 磁盘模式无损回写并触发热重载，否则在纯内存快照中原地生效
    if (!this.hasInlineConfigYaml && fs.existsSync(this.configPath)) {
      const nextYaml = configUtils.patchGeneralConfigYaml({
        yamlText: fs.readFileSync(this.configPath, 'utf8'), patch,
      });
      return this.writeDiskAndReload(nextYaml);
    }
    this.config = configUtils.applyGeneralConfigInMemory({ config: this.config, patch });
    this.configRevision += 1;
    this.emitConfigReloaded(this.config, '内存模式下更新通用配置并广播最新配置快照');
    return this.config;
  }

  /** 统一按优先级解析目标机器人身份、默认工作区、生效模型标识与外置工作节点。 */
  resolveBotAndModel(input: types.ResolveBotAndModelInput = {}): types.ResolvedBotAndModel {
    return configUtils.resolveBotAndModelFromSnapshot({
      config: this.config, input,
      pickBot: (id) => this.pickBot(id), resolveModel: (m) => this.resolveModel(m),
    });
  }

  /** 登记已挂载插件的在线或失败状态（同名覆盖）。 */
  recordPluginStatus(status: types.PluginStatus): void {
    const idx = this.pluginStatus.findIndex((e) => e.name === status.name);
    if (idx >= 0) this.pluginStatus[idx] = status;
    else this.pluginStatus.push(status);
  }

  /** 登记插件能力声明（幂等去重并随卸载自动注销）并同步登记 manifest.listens。 */
  recordModuleManifest(manifest: types.ModuleManifest): boolean {
    if (this.moduleManifests.some((entry) => entry.name === manifest.name)) return false;
    this.ctx.effect(() => {
      this.moduleManifests.push(manifest);
      return () => {
        const idx = this.moduleManifests.indexOf(manifest);
        if (idx >= 0) this.moduleManifests.splice(idx, 1);
      };
    });
    for (const s of manifest.listens) {
      this.recordEventBinding({ event: s.event, module: manifest.name, handler: s.handler });
    }
    return true;
  }

  /** 查询全部已挂载插件的能力声明。 */
  listModuleManifests(): readonly types.ModuleManifest[] { return [...this.moduleManifests]; }

  /** 登记某插件对指定事件的响应函数（三元组幂等去重，随卸载自动注销）。 */
  recordEventBinding(binding: types.EventBinding): void {
    const exists = this.eventBindings.some(
      (i) => i.event === binding.event && i.module === binding.module && i.handler === binding.handler,
    );
    if (exists) return;
    this.ctx.effect(() => {
      this.eventBindings.push(binding);
      return () => {
        const idx = this.eventBindings.indexOf(binding);
        if (idx >= 0) this.eventBindings.splice(idx, 1);
      };
    });
  }

  /** 查询指定事件（或全部事件）上当前挂载的所有插件与响应函数清单。 */
  listEventBindings(eventName?: string): readonly types.EventBinding[] {
    if (eventName !== undefined) return this.eventBindings.filter((e) => e.event === eventName);
    return [...this.eventBindings];
  }

  /** 单函数查询当前在线插件状态列表。 */
  listOnlinePlugins(): readonly types.PluginStatus[] { return this.pluginStatus.filter((e) => e.state === 'ok'); }

  /** 判断指定插件当前是否在线。 */
  isPluginOnline(pluginName: string): boolean { return this.listOnlinePlugins().some((e) => e.name === pluginName); }

  /** 获取并按需创建运行时子目录（拦截 .. 与绝对/盘符路径防穿越）。 */
  getRuntimeDir(subDir: string): string {
    const segments = subDir.split(/[\\/]/u);
    const badPrefix = subDir.length === 0 || subDir.startsWith('\\') || /^[A-Za-z]:/u.test(subDir);
    if (badPrefix || path.isAbsolute(subDir) || segments.includes('..')) {
      throw new Error(`非法运行时子目录名：${subDir}`);
    }
    const targetDir = path.join(this.root, subDir);
    fs.mkdirSync(targetDir, { recursive: true });
    return targetDir;
  }
}
