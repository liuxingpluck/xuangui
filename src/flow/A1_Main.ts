/** A1 · 从 createApp 读起。启动顺序、渠道开放、失败回滚、服务停机都在这里。 */
import { Bots } from '../plugins/bots/Index.ts';
import { BuiltinTools } from '../plugins/builtin-tools/Index.ts';
import * as externalFlows from '../plugins/ExternalFlows.ts';
import { Checklist } from '../plugins/checklist/Index.ts';
import { Decision } from '../plugins/decision/Index.ts';
import { ModelRunner } from '../plugins/model-runner/Index.ts';
import { ModelTree } from '../plugins/model-tree/Index.ts';
import { Scheduler } from '../plugins/scheduler/Index.ts';
import { ScreenGuide } from '../plugins/screen-guide/Index.ts';
import { SessionStore } from '../plugins/session-store/Index.ts';
import { Store } from '../plugins/store/Index.ts';
import { VoiceAsr } from '../plugins/voice-asr/Index.ts';
import { Workspaces } from '../plugins/workspaces/Index.ts';
import * as cordis from 'cordis';
import * as busService from '../Bus.ts';
import * as tracing from '../trace/Tracer.ts';
import * as http from './A2_Http.ts';
import * as feishu from './A3_Feishu.ts';
import { Resources } from '../Resources.ts';
import { Sessions } from '../Sessions.ts';
import { Tools } from '../Tools.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import type { ConfigSnapshot, CreateAppOptions, FeishuApi, ModuleManifest, WebApiApi } from '../types/Types.ts';


// ======================================= 应用清单与启动参数 =======================================
/** 应用总装主入口能力声明（向 Bus 与 Resources 登记 `app/ready` 广播事件）。 */
export const APP_MANIFEST: ModuleManifest = {
  name: 'app',
  summary: '装配 Cordis 4 骨架插件与内置插件，经 Bus 统一登记能力声明并在就绪后广播 app/ready',
  inject: ['resources', 'tools', 'sessions', 'model'],
  emits: [{ event: 'app/ready', mode: 'emit', description: '所有骨架插件与业务插件装配完毕后广播开工通知' }],
  listens: [],
  exports: [],
};


/** 默认运行时数据存储目录名（存放 config.yaml、SQLite 数据库与切片日志，与线上目录保持一致）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';


/** A2、A3 共用启动时读取的同一份配置。 */
export interface ChannelStartup {
  ctx: cordis.Context;           /** 获取已装配的渠道实例 */
  bus: busService.Bus;           /** 登记插件清单 */
  options: CreateAppOptions;     /** 启动参数 */
  config: ConfigSnapshot;        /** 本次启动的配置快照 */
}


// ======================================= 启动应用 =======================================
/** 从命令行、桌面服务或离线测试启动。任何同步装配错误都由这里回滚。 */
export async function createApp(options: CreateAppOptions = {}): Promise<busService.JimuApp> {
  // ======================================= 1. 初始化运行目录、日志和总线 =======================================
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const ctx = new cordis.Context();
  const trace = new tracing.Tracer({
    dataDir, logDir: options.logDir, consoleLog: options.consoleLog, enableLog: options.enableLog, onLog: options.onLog,
  });
  const bus = new busService.Bus({ ctx, trace });
  if (trace.logFilePath.length > 0 && options.consoleLog !== false && options.enableLog !== false) {
    console.log(`[jimu] 日志落盘：${trace.logFilePath}`);
  }


  // ======================================= 2. 加载基础服务 =======================================
  try {
    await bus.Mount({
      plugin: Resources, config: { dir: dataDir, configPath: options.configPath, configYaml: options.configYaml, bus },
      reason: '加载 config.yaml 与运行目录',
    });
    await bus.Mount({ plugin: Tools, config: { bus }, reason: '登记工具与执行前审查' });
    await bus.Mount({ plugin: Sessions, config: { bus }, reason: '管理会话实例与运行状态' });
    bus.RegisterManifest(APP_MANIFEST);
    bus.CallFn({
      from: 'app', plugin: 'resources', fn: 'recordModuleManifest', args: [APP_MANIFEST],
      reason: '将启动入口登记到系统全景',
    });


    // ======================================= 3. 按依赖顺序加载业务插件 =======================================
    const config = bus.ReadVal({
      from: 'app', plugin: 'resources', key: 'config', reason: '统一读取可选插件与渠道开关',
    });
    const enableStore = options.enableStore !== false;
    await bus.Mount({ plugin: BuiltinTools, config: { bus }, reason: '登记文件操作与工作子会话工具' });
    if (enableStore) {
      await bus.Mount({ plugin: Store, config: { bus, dbPath: options.dbPath }, reason: '打开 SQLite 数据库' });
      const recoverStaleRunningOnBoot = options.recoverStaleRunningOnBoot ?? true;
      await bus.Mount({ plugin: SessionStore, config: { bus, recoverStaleRunningOnBoot }, reason: '持久化会话与消息' });
    }
    await bus.Mount({ plugin: ModelRunner, config: { bus }, reason: '响应模型调用' });
    await bus.Mount({ plugin: Bots, config: { bus }, reason: '接收渠道消息、组装提示词与保存战报' });
    if (recordUtils.toPlainObject(config.raw.screen_overlay ?? config.raw.screen_guide).enabled !== false) {
      await bus.Mount({ plugin: ScreenGuide, config: { bus }, reason: '加载桌面透明标注与代码领读内部插件' });
    }
    if (Array.isArray(config.raw.external_flows) && config.raw.external_flows.length > 0) {
      await bus.Mount({
        plugin: externalFlows.装配外部流程, config: { bus }, manifest: externalFlows.manifest,
        reason: '登记外部服务提供的流程工具',
      });
    }
    if (enableStore) {
      await bus.Mount({ plugin: Workspaces, config: { bus }, reason: '管理工作区与会话分支' });
      await bus.Mount({ plugin: Checklist, config: { bus }, reason: '管理工作清单与进展' });
      if (recordUtils.toPlainObject(config.raw.voice_asr).enabled !== false) {
        await bus.Mount({ plugin: VoiceAsr, config: { bus }, reason: '加载本地语音识别引擎' });
      }
      await bus.Mount({ plugin: Decision, config: { bus }, reason: '提供语音与会话地图决策' });
      if (recordUtils.toPlainObject(config.raw.model_tree).enabled !== false) {
        await bus.Mount({ plugin: ModelTree, config: { bus }, reason: '管理因果模型树' });
      }
      await bus.Mount({
        plugin: Scheduler, reason: '扫描并触发定时任务',
        config: {
          bus, autoStart: options.scheduler?.autoStart ?? true, scanIntervalMs: options.scheduler?.scanIntervalMs,
        },
      });
    }


    // ======================================= 4. 检查渠道开关，加载外部扩展 =======================================
    let webApi: WebApiApi | undefined;
    let feishuClient: FeishuApi | undefined;
    if (enableStore) {
      const startup = { ctx, bus, options, config };
      webApi = await http.loadChannel(startup);
      feishuClient = await feishu.loadChannel(startup);
    }
    for (const entry of options.extraPlugins ?? []) {
      await bus.Mount(typeof entry === 'function' ? entry(bus) : entry);
    }


    // ======================================= 5. 开放入口并通知插件 =======================================
    // HTTP 绑定失败则回滚。飞书在后台连接，个别机器人离线不影响网页使用。
    if (webApi && options.webApi?.autoListen !== false) {
      await webApi.startListening();
      if (options.consoleLog !== false) console.log('[XGAI] HTTP 服务已启动　' + webApi.baseUrl);
    }
    if (feishuClient && options.feishu?.autoConnect !== false) {
      void feishuClient.startAll().catch(() => console.error('[飞书] 长连接启动失败，请检查渠道状态'));
    }


    bus.Emit({
      from: 'app', event: 'app/ready', mode: 'emit', payload: { argv: [...(options.argv ?? [])] },
      reason: '全部插件就绪，通知各模块',
    });
  } catch (startupError) {
    await ctx.fiber.dispose();
    throw startupError;
  }


  // ======================================= 6. 停止会话并释放资源 =======================================
  let closed = false;
  return {
    ctx, bus,
    /** 重复关闭只执行一次。 */
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await bus.CallFn({
        from: 'app', plugin: 'sessions', fn: 'stopAllAndDrain', args: ['服务停机'], reason: '卸载前停止并等待会话收尾',
      });
      await ctx.fiber.dispose();
    },
  };
}
