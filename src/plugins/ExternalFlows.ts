/**
 * 可选 Cordis 外部流程适配器。仅传递已批准的流程版本、任务编号与显式输入。
 * 流程编辑、发布、任务归属校验、持久化和幂等由对端负责。模型无权选择服务地址或发布版本。
 */
import type * as cordis from 'cordis';
import type { Bus } from '../Bus.ts';
import type { ModuleManifest, SessionInstance, ToolSpec } from '../types/Types.ts';
import * as audience from '../utils/BoardAndRoomUtils.ts';
import * as records from '../utils/RecordUtils.ts';


export const manifest: ModuleManifest = {
  name: 'external-flows', summary: '按工作区和机器人调用已审核的外部流程',
  inject: ['resources', 'tools'], emits: [], exports: [],
  listens: [{ event: 'session/before-model', handler: '筛选可用流程', description: '限制当前会话可见的流程版本' }],
};


/** 每次展示、执行都读取当前授权。热重载撤销后，即使模型还持有旧请求也无法调用。 建议英文：approved */
function 读取已授权流程(bus: Bus, session: SessionInstance) {
  const config = bus.ReadVal({
    from: manifest.name, plugin: 'resources', key: 'config', reason: '读取已审核的外部流程版本',
  });
  const botId = session.row.currentBotId;
  const workspace = session.getWorkspaceId();
  const entries = config.raw.external_flows;
  if (!botId || !workspace || !Array.isArray(entries) || audience.isNonMasterSession({ config, session, botId })) {
    return [];
  }

  // g: 不接受模型提供的地址。第一版仅允许显式端口的本机 HTTP，禁止凭证、查询串与重定向。
  return entries.flatMap((item: unknown) => {
    const entry = records.toPlainObject(item);
    const { id, revision, endpoint, description } = entry;
    if (entry.bot !== botId || entry.workspace !== workspace || entry.enabled !== true) {
      return [];
    }
    if (typeof id !== 'string' || typeof revision !== 'string' || typeof description !== 'string'
      || !/^[a-zA-Z0-9_-]+@[a-zA-Z0-9._-]+$/u.test(id + '@' + revision)
      || typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/[a-zA-Z0-9/_-]+$/u.test(endpoint)) {
      return [];
    }
    return [{ key: id + '@' + revision, id, revision, description, endpoint, botId, workspace }];
  });
}


/** 装配一个高层工具。每次操作只发一个请求，超时不能推断对端未执行。 建议英文：install */
export function 装配外部流程(_ctx: cordis.Context, { bus }: { readonly bus: Bus /** 宿主总线 */ }): void {
  const name = 'external_flow';
  const parameters = {
    type: 'object', required: ['flow', 'action'], additionalProperties: false,
    properties: {
      flow: { type: 'string' }, action: { type: 'string', enum: ['start', 'status', 'resume'] },
      runId: { type: 'string' }, input: { type: 'object' },
    },
  };
  const tool: ToolSpec = {
    name, owner: manifest.name, sessionKinds: ['front'], requiredParams: parameters.required,
    description: '启动、查询或续跑已审核的流程。查询与续跑需要原任务编号。', parameters,
    async run({ args, session, signal, callId }) {
      // g: 检查版本、归属与操作，不向远端转发整个会话或任意请求字段。
      const matches = 读取已授权流程(bus, session).filter((entry) => entry.key === args.flow);
      if (matches.length !== 1) {
        throw new Error('流程未获授权、已撤销或版本不唯一');
      }
      const { id, revision, endpoint, botId, workspace } = matches[0];
      const { action, runId, input } = args;
      if (action !== 'start' && action !== 'resume' && action !== 'status') {
        throw new Error('未知流程操作');
      }
      if (action !== 'start' && (typeof runId !== 'string' || !runId.trim())) {
        throw new Error('需要原任务编号');
      }
      if (input !== undefined && !records.isPlainObject(input)) {
        throw new Error('流程输入必须是对象');
      }


      // m: 人工等待与不确定结果都交由会话流程收口，禁止模型在同批次盲目重发。
      const requestId = session.row.id + '/' + callId;
      try {
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          body: JSON.stringify({
            id, revision, action, workspace, botId, requestId,
            runId: action === 'start' ? undefined : runId, input,
          }),
        });
        if (!response.ok) {
          throw new Error('对端未确认');
        }
        const payload: unknown = await response.json();
        const result = records.toPlainObject(payload);
        if (result.revision !== revision || typeof result.runId !== 'string' || !result.runId.trim()
          || (action !== 'start' && result.runId !== runId)
          || !['completed', 'running', 'waiting_human', 'failed'].includes(String(result.status))) {
          throw new Error('对端返回的版本、任务编号或状态无效');
        }
        const text = JSON.stringify(result);
        if (result.status === 'waiting_human' || result.status === 'running') {
          return { text, isError: false, stop: '外部任务 ' + result.runId + ' · ' + String(result.status) };
        }
        return { text, isError: result.status === 'failed' };
      } catch {
        const stop = '外部操作结果未确认，请先在对端核对请求 ' + requestId;
        return { text: stop, isError: true, stop };
      }
    },
  };
  bus.CallFn({ from: manifest.name, plugin: 'tools', fn: 'register', args: [tool], reason: '注册外部流程工具' });


  // r: 只缩小模型可见范围，不能重新添加已被其他插件移除的工具。
  bus.On({
    module: manifest.name, event: 'session/before-model', handlerName: '筛选可用流程',
    reason: '只展示当前机器人获准调用的流程版本',
    handler(request) {
      const index = request.tools.findIndex((item) => item.name === name);
      if (index < 0) {
        return;
      }
      const flows = 读取已授权流程(bus, request.session);
      if (!flows.length) {
        request.tools.splice(index, 1);
        return;
      }
      const labels = flows.map((item) => item.key + ' ' + item.description);
      request.tools[index] = { ...request.tools[index], description: tool.description + labels.join('、') };
    },
  });
}
