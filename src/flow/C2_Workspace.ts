import type * as busService from '../Bus.ts';
import * as tracer from '../trace/Tracer.ts';
import type { WorkspaceRecord, WorkspaceSessionInput, WorkspaceSessionStartResult } from '../types/Types.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import { 后台运行 } from './B2_Session.ts';


// ======================================= 创建工作区会话或分支 =======================================
/** 入口已校验工作区和父会话权限。 */
export function startOrForkSession({ bus, input, workspace }: {
  bus: busService.Bus;             /** 跨插件调用 */
  input: WorkspaceSessionInput;    /** 原始入参 */
  workspace: WorkspaceRecord;      /** 已验证的工作区 */
}): WorkspaceSessionStartResult {
  const safeWsId = workspace.id;
  const cleanForkId = input.forkFromSessionId;
  const bot = bus.CallFn({
    from: 'workspaces', plugin: 'resources', fn: 'resolveBotAndModel',
    args: [{ botId: input.botId, fallbackBotId: workspace.defaultBotId, model: input.model, strictBot: true }],
    reason: '统一按优先级解析工作区会话的目标机器人与生效模型',
  });
  let cleanSender = 'user';
  if (typeof input.sender === 'string' && input.sender.trim().length > 0) cleanSender = input.sender.trim();
  const thinkingEffort = modelCapabilities.解析思考档位({
    bus, from: 'workspaces', model: bot.model, requested: input.thinkingEffort,
  });


  // ======================================= 创建会话并提交首条消息 =======================================
  const meta: Record<string, unknown> = {
    botId: bot.botId, botName: bot.botName, workspace: safeWsId, workspaceId: safeWsId,
    channel: 'workspace', sender: cleanSender, originBotId: bot.botId, currentBotId: bot.botId,
    handledBotIds: [bot.botId], thinkingEffort,
  };
  if (cleanForkId) meta.forkFromSessionId = cleanForkId;

  const entryTrace = tracer.NormalizeEntryTrace({
    raw: input.entryTrace, fallbackChannel: 'workspace',
  });
  const createdAt = Date.now();
  const session = bus.CallFn({
    from: 'workspaces', plugin: 'sessions', fn: 'create',
    args: [{
      kind: input.kind, model: bot.model, thinkingEffort,
      originBotId: bot.botId, currentBotId: bot.botId, handledBotIds: [bot.botId], meta, entryTrace,
    }],
    reason: '在工作区创建 20 位并发会话并记录归属与分叉血缘',
  });
  session.appendMessage({ content: input.text, createdAt });
  void 后台运行({ session, source: 'workspaces' });

  return {
    workspaceId: safeWsId, sessionId: session.row.id, kind: session.row.kind,
    botId: bot.botId, botName: bot.botName, model: session.row.model, thinkingEffort,
    forkFromSessionId: cleanForkId || undefined,
    state: session.row.state, createdAt,
  };
}
