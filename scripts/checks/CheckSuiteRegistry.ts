/**
 * 积木 AI 自检门禁插件清单注册表与运行时探针总调度器（`scripts/checks/CheckSuiteRegistry.ts`）：
 * 1. 集中登记全仓 17 个服务/插件的 `ModuleManifest` 与按文件声明的 `fileEmits` 对账映射；
 * 2. 维护禁止裸访问的服务键表（`BARE_SERVICE_NAMES`）与默认必装核心插件清单（`EXPECTED_CORE_MANIFEST_NAMES`）；
 * 3. 核心导出：`buildStaticCheckCatalog`、`runAllProbeSuites`（串联全部 6 大探针套件全链路离线回归）。
 * 上游调用方：`scripts/checks/Check_App.ts`；下游依赖：全仓插件入口与 `*Probes.ts` 套件。
 */
import * as mainEntry from '../../src/flow.ts';
import * as botsPlugin from '../../src/plugins/bots/Index.ts';
import * as builtinToolsPlugin from '../../src/plugins/builtin-tools/Index.ts';
import * as externalFlows from '../../src/plugins/ExternalFlows.ts';
import * as feishuPlugin from '../../src/plugins/ch_feishu/Index.ts';
import * as webApiPlugin from '../../src/plugins/ch_web_api/Index.ts';
import * as checklistPlugin from '../../src/plugins/checklist/Index.ts';
import * as decisionPlugin from '../../src/plugins/decision/Index.ts';
import * as modelRunnerPlugin from '../../src/plugins/model-runner/Index.ts';
import * as modelTreePlugin from '../../src/plugins/model-tree/Index.ts';
import * as schedulerPlugin from '../../src/plugins/scheduler/Index.ts';
import * as screenGuidePlugin from '../../src/plugins/screen-guide/Index.ts';
import * as sessionStorePlugin from '../../src/plugins/session-store/Index.ts';
import * as storePlugin from '../../src/plugins/store/Index.ts';
import * as voiceAsrPlugin from '../../src/plugins/voice-asr/Index.ts';
import * as workspacesPlugin from '../../src/plugins/workspaces/Index.ts';
import * as resourcesPlugin from '../../src/Resources.ts';
import * as sessionsPlugin from '../../src/Sessions.ts';
import * as toolsPlugin from '../../src/Tools.ts';
import type { ModuleManifest } from '../../src/types/Types.ts';
import * as coreProbes from './CoreRuntimeProbes.ts';
import * as feishuAuditProbes from './FeishuAndAuditProbes.ts';
import type { ProbeInput } from './ProbeHarness.ts';
import * as releaseProbes from './ReleaseAndFsProbes.ts';
import * as shareRoutesProbes from './ShareRoutesProbes.ts';
import * as toolsTraceProbes from './ToolsAndTraceProbes.ts';
import * as webExtProbes from './WebVgrAndExtProbes.ts';
import * as wsFeatureProbes from './WorkspaceFeatureProbes.ts';


// ======================================= 1. 静态门禁服务名表与核心插件清单 =======================================

export const BARE_SERVICE_NAMES: readonly string[] = [
  'resources', 'tools', 'sessions', 'builtinTools', 'model', 'store', 'sessionStore',
  'webApi', 'bots', 'feishu', 'workspaces', 'checklist', 'scheduler', 'decision', 'voiceAsr', 'modelTree',
  'screenGuide',
];

export const EXPECTED_CORE_MANIFEST_NAMES: readonly string[] = [
  'resources', 'tools', 'sessions', 'builtin-tools', 'store', 'session-store',
  'model-runner', 'bots', 'workspaces', 'checklist', 'scheduler', 'voice-asr', 'decision',
  'model-tree', 'screen-guide', 'ch_web_api', 'app',
];


// ======================================= 2. 静态清单对账目录与运行时全量探针调度 =======================================

/** 构建静态架构对账所需的全仓插件清单列表与按文件声明发出事件映射表。 */
export function buildStaticCheckCatalog(): {
  readonly manifests: readonly ModuleManifest[];
  readonly fileEmits: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const entries: ReadonlyArray<readonly [string, ModuleManifest]> = [
    ['Resources.ts', resourcesPlugin.Resources.manifest],
    ['Tools.ts', toolsPlugin.Tools.manifest],
    ['Sessions.ts', sessionsPlugin.Sessions.manifest],
    ['plugins/builtin-tools/Index.ts', builtinToolsPlugin.BuiltinTools.manifest],
    ['plugins/ExternalFlows.ts', externalFlows.manifest],
    ['plugins/store/Index.ts', storePlugin.Store.manifest],
    ['plugins/session-store/Index.ts', sessionStorePlugin.SessionStore.manifest],
    ['plugins/model-runner/Index.ts', modelRunnerPlugin.ModelRunner.manifest],
    ['plugins/scheduler/Index.ts', schedulerPlugin.Scheduler.manifest],
    ['plugins/bots/Index.ts', botsPlugin.Bots.manifest],
    ['plugins/workspaces/Index.ts', workspacesPlugin.Workspaces.manifest],
    ['plugins/checklist/Index.ts', checklistPlugin.Checklist.manifest],
    ['plugins/voice-asr/Index.ts', voiceAsrPlugin.VoiceAsr.manifest],
    ['plugins/decision/Index.ts', decisionPlugin.Decision.manifest],
    ['plugins/model-tree/Index.ts', modelTreePlugin.ModelTree.manifest],
    ['plugins/screen-guide/Index.ts', screenGuidePlugin.ScreenGuide.manifest],
    ['plugins/ch_web_api/Index.ts', webApiPlugin.WebApiChannel.manifest],
    ['plugins/ch_feishu/Index.ts', feishuPlugin.ChFeishu.manifest],
    ['flow/A1_Main.ts', mainEntry.APP_MANIFEST],
  ];
  const fileEmits = new Map<string, ReadonlySet<string>>(
    entries.map(([rel, m]) => [rel, new Set(m.emits.map((spec) => spec.event))]),
  );
  const notices = new Set(['session/new-message', 'session/change', 'session/run-finished']);
  const gates = sessionsPlugin.Sessions.manifest.emits.map((s) => s.event).filter((event) => !notices.has(event));
  fileEmits.set('flow/B1_Message.ts', new Set(botsPlugin.Bots.manifest.emits.map((s) => s.event)));
  fileEmits.set('plugins/bots/Index.ts', new Set());
  fileEmits.set('Sessions.ts', new Set());
  fileEmits.set('flow/B2_Session.ts', notices);
  fileEmits.set('flow/B3_Turn.ts', new Set(gates));
  return { manifests: entries.map(([, m]) => m), fileEmits };
}

/** 串联执行全部子系统与阶段一扩展能力回归探针套件。 */
export async function runAllProbeSuites(params: ProbeInput): Promise<void> {
  const suites: ReadonlyArray<() => Promise<void> | void> = [
    () => coreProbes.检查两级会话日志(params.errors),
    () => coreProbes.检查存储与HTTP渠道(params),
    () => toolsTraceProbes.检查入站入口轨迹(params),
    () => coreProbes.检查三段式提示词注入(params),
    () => coreProbes.检查连发合并与并发会话操控(params),
    () => coreProbes.检查聊天归档(params),
    () => coreProbes.检查工具链补全与串行不短路(params),
    () => coreProbes.检查本机来源校验(params),
    () => coreProbes.检查会话地图与分叉血缘(params),
    () => coreProbes.检查单调编号与配置脱敏(params),
    () => coreProbes.检查超长会话恢复与停机刷盘(params),
    () => coreProbes.检查模型重试与步数停机(params),
    () => toolsTraceProbes.检查内建工具与开发路由(params),
    () => toolsTraceProbes.检查队列与统一收件(params),
    () => feishuAuditProbes.检查飞书渠道探针(params),
    () => feishuAuditProbes.检查590安全与并发边界(params),
    () => feishuAuditProbes.检查590索引编辑器与多Bot迁移(params),
    () => wsFeatureProbes.检查工作区插件闭环(params),
    () => wsFeatureProbes.检查工作清单插件闭环(params),
    () => wsFeatureProbes.检查定时扫描插件闭环(params),
    () => toolsTraceProbes.检查提示词配置与树形轨迹(params),
    () => webExtProbes.检查手机版托管与Serve入口(params),
    () => webExtProbes.检查附件托管闭环(params),
    () => webExtProbes.检查Vgr网关与界面闭环(params),
    () => webExtProbes.检查思考强度与可读审计文档(params),
    () => webExtProbes.检查阶段一扩展能力(params),
    () => webExtProbes.检查Antigravity双池额度探测(params),
    () => toolsTraceProbes.检查111父子层级与离线运行时探针(params),
    () => releaseProbes.检查发布与文件预览(params),
    () => shareRoutesProbes.检查开放目录接口闭环(params),
    () => webExtProbes.检查模型树独立插件闭环(params),
  ];
  const originalFetch = globalThis.fetch;
  const isolatedFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
      throw new Error('离线探针禁止访问外网');
    }
    if (url.port === '3425' || url.port === '30188') return Response.json({ ok: true });
    return originalFetch(input, init);
  };
  globalThis.fetch = Object.assign(isolatedFetch, originalFetch);
  try {
    for (const run of suites) await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}
