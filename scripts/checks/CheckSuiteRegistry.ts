/**
 * 积木 AI 自检门禁插件清单注册表与运行时探针总调度器（`scripts/checks/CheckSuiteRegistry.ts`）：
 * 1. 集中登记全仓 16 个服务/插件的 `ModuleManifest` 与按文件声明的 `fileEmits` 对账映射；
 * 2. 维护禁止裸访问的服务键表（`BARE_SERVICE_NAMES`）与默认必装核心插件清单（`EXPECTED_CORE_MANIFEST_NAMES`）；
 * 3. 核心导出：`buildStaticCheckCatalog`、`runAllProbeSuites`（串联全部 5 大探针套件 26 项全链路离线回归）。
 * 上游调用方：`scripts/checks/Check_App.ts`；下游依赖：全仓插件入口与 5 个 `*Probes.ts` 套件。
 */
import type * as fastify from 'fastify';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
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
import * as sessionStorePlugin from '../../src/plugins/session-store/Index.ts';
import * as storePlugin from '../../src/plugins/store/Index.ts';
import * as workspacesPlugin from '../../src/plugins/workspaces/Index.ts';
import * as resourcesPlugin from '../../src/Resources.ts';
import * as sessionsPlugin from '../../src/Sessions.ts';
import * as toolsPlugin from '../../src/Tools.ts';
import type { ModuleManifest } from '../../src/types/Types.ts';
import * as coreProbes from './CoreRuntimeProbes.ts';
import * as feishuAuditProbes from './FeishuAndAuditProbes.ts';
import * as shareRoutesProbes from './ShareRoutesProbes.ts';
import * as toolsTraceProbes from './ToolsAndTraceProbes.ts';
import * as webExtProbes from './WebVgrAndExtProbes.ts';
import * as wsFeatureProbes from './WorkspaceFeatureProbes.ts';

//==========================================================
//  1. 静态门禁服务名表与核心插件清单
//==========================================================

/** 禁止业务源码通过 `ctx.<service>` 裸访问的受控服务键名列表。 */
export const BARE_SERVICE_NAMES: readonly string[] = [
  'resources', 'tools', 'sessions', 'builtinTools', 'model', 'store', 'sessionStore',
  'webApi', 'bots', 'feishu', 'workspaces', 'checklist', 'scheduler', 'decision', 'modelTree',
];

/** 默认启动装配后必须在 Resources 中登记的核心插件名称列表。 */
export const EXPECTED_CORE_MANIFEST_NAMES: readonly string[] = [
  'resources', 'tools', 'sessions', 'builtin-tools', 'store', 'session-store',
  'model-runner', 'bots', 'workspaces', 'checklist', 'scheduler', 'decision', 'model-tree', 'ch_web_api', 'app',
];

//==========================================================
//  2. 静态清单对账目录与运行时全量探针调度
//==========================================================

/** 构建静态架构对账所需的全仓插件清单列表与按文件声明发出事件映射表。 */
export function buildStaticCheckCatalog(): {
  readonly manifests: readonly ModuleManifest[];                      /** 全仓插件自声明能力清单列表 */
  readonly fileEmits: ReadonlyMap<string, ReadonlySet<string>>;       /** 文件路径到声明发出事件名的只读映射 */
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
    ['plugins/decision/Index.ts', decisionPlugin.Decision.manifest],
    ['plugins/model-tree/Index.ts', modelTreePlugin.ModelTree.manifest],
    ['plugins/ch_web_api/Index.ts', webApiPlugin.WebApiChannel.manifest],
    ['plugins/ch_feishu/Index.ts', feishuPlugin.ChFeishu.manifest],
    ['Flow_A1_Main.ts', mainEntry.APP_MANIFEST],
  ];
  const manifests = entries.map(([, m]) => m);
  const fileEmits = new Map<string, ReadonlySet<string>>(
    entries.map(([rel, m]) => [rel, new Set(m.emits.map((spec) => spec.event))]),
  );
  // 会话实体只发布消息与状态事实。模型推进、审查和战报只允许从主流程派发。
  const notices = new Set(['session/new-message', 'session/change', 'session/run-finished']);
  const gates = sessionsPlugin.Sessions.manifest.emits.map((s) => s.event).filter((event) => !notices.has(event));
  fileEmits.set('Flow_B1_Message.ts', new Set(botsPlugin.Bots.manifest.emits.map((s) => s.event)));
  fileEmits.set('plugins/bots/Index.ts', new Set());
  fileEmits.set('Sessions.ts', new Set());
  fileEmits.set('Flow_B2_Session.ts', notices);
  fileEmits.set('Flow_B3_Turn.ts', new Set(gates));
  return { manifests, fileEmits };
}

/** 串联执行全部 25 个子系统与阶段一扩展能力回归探针套件。 */
export async function runAllProbeSuites(params: {
  readonly errors: string[];                                          /** 契约违例消息收集数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance;     /** 提取 Fastify 实例回调 */
}): Promise<void> {
  const { errors, getFastify } = params;
  await coreProbes.检查两级会话日志(errors);
  await coreProbes.检查存储与HTTP渠道({ errors, getFastify });
  await toolsTraceProbes.检查入站入口轨迹({ errors, getFastify });
  await coreProbes.检查三段式提示词注入({ errors });
  await coreProbes.检查连发合并与并发会话操控({ errors, getFastify });
  await coreProbes.检查聊天归档({ errors });
  await coreProbes.检查工具链补全与串行不短路({ errors });
  await coreProbes.检查本机来源校验({ errors, getFastify });
  await coreProbes.检查会话地图与分叉血缘({ errors, getFastify });
  coreProbes.检查单调编号与配置脱敏({ errors });
  await coreProbes.检查超长会话恢复与停机刷盘({ errors });
  await coreProbes.检查模型重试与步数停机({ errors });
  await toolsTraceProbes.检查内建工具与开发路由({ errors, getFastify });
  await toolsTraceProbes.检查队列与统一收件({ errors });
  await feishuAuditProbes.检查飞书渠道探针({ errors, getFastify });
  await feishuAuditProbes.检查590安全与并发边界({ errors });
  await feishuAuditProbes.检查590索引编辑器与多Bot迁移({ errors });
  await wsFeatureProbes.检查工作区插件闭环({ errors, getFastify });
  await wsFeatureProbes.检查工作清单插件闭环({ errors, getFastify });
  await wsFeatureProbes.检查定时扫描插件闭环({ errors, getFastify });
  await toolsTraceProbes.检查提示词配置与树形轨迹({ errors, getFastify });
  await webExtProbes.检查手机版托管与Serve入口({ errors, getFastify });
  await webExtProbes.检查附件托管闭环({ errors, getFastify });
  await webExtProbes.检查Vgr网关与界面闭环({ errors, getFastify });
  await webExtProbes.检查思考强度与可读审计文档({ errors });
  await webExtProbes.检查阶段一扩展能力({ errors });
  await webExtProbes.检查Antigravity双池额度探测({ errors, getFastify });
  await toolsTraceProbes.检查111父子层级与离线运行时探针({ errors, getFastify });
  await shareRoutesProbes.检查开放目录接口闭环({ errors, getFastify });
  await webExtProbes.检查模型树独立插件闭环({ errors, getFastify });
}
