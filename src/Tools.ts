/**
 * 积木 AI 工具骨架插件（Cordis Service: `tools`，v0.8.106）：
 * 1. 核心职责：纯净管理工具定义登记表、按会话类型过滤模型可见工具，并在执行前经 `session/before-tool` 关口三拦门；
 * 2. 架构边界：零依赖 `resources` / `sessions`，全部内建文件与子会话工具由独立插件 `src/plugins/builtin-tools/` 注册；
 * 3. 核心导出：`Tools` 服务类及静态能力清单 `Tools.manifest`（提供 `register` / `listForKind` / `listAll` / `execute`）；
 * 4. 上下游协作：
 *    - 上游调用方：由 `src/flow/A1_Main.ts` 装配，被各领域插件注册工具，被 `src/flow/B3_Turn.ts` 在模型调用工具时触发；
 *    - 下游协作者：通过 `Bus` 发出串行关口事件 `session/before-tool`，供安全审查与审批插件拦截或中止。
 */
import * as cordis from 'cordis';
import type { Bus } from './Bus.ts';
import type * as types from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';


// ======================================= 一、工具骨架服务类定义 =======================================

/** Cordis 工具注册与执行骨架插件：维护只读工具目录并收口关口三安全审查。 */
export class Tools extends cordis.Service {
  /** 插件能力声明：声明关口三事件与允许外部调用的工具管理方法白名单。 */
  static manifest: types.ModuleManifest = {
    name: 'tools',
    serviceKey: 'tools',
    summary: '纯净管理工具定义登记表并在执行前经 session/before-tool 关口三拦门',
    inject: [],
    emits: [{ event: 'session/before-tool', mode: 'serial', description: '关口三：执行工具前串行审查 deny 或 stop' }],
    listens: [],
    exports: [
      { name: 'register', kind: 'method', description: '登记工具定义并随调用方插件卸载自动注销' },
      { name: 'listForKind', kind: 'method', description: '按会话类型过滤并列出可见工具摘要' },
      { name: 'listAll', kind: 'method', description: '列出全部已注册工具目录元数据（含归属插件与会话范围）' },
      { name: 'execute', kind: 'method', description: '经关口三审查后安全执行单个工具调用' },
    ],
  };

  private readonly bus: Bus;                                         /** 总线显式门面实例 */
  private readonly toolSpecs = new Map<string, types.ToolSpec>();    /** 工具名到完整工具定义的映射表 */

  /** 初始化工具注册与执行骨架插件并持有总线门面句柄。 */
  constructor(ctx: cordis.Context, config: {
    readonly bus: Bus;    /** 总线门面实例 */
  }) {
    super(ctx, 'tools');
    this.bus = config.bus;
  }

  /** 登记工具定义并绑定到插件 effect 生命周期，插件卸载时自动注销；禁止同名静默覆盖。 */
  register(toolSpec: types.ToolSpec): void {
    if (this.toolSpecs.has(toolSpec.name)) throw new Error(`工具 ${toolSpec.name} 已经登记过了`);
    this.ctx.effect(() => {
      this.toolSpecs.set(toolSpec.name, toolSpec);
      return () => { this.toolSpecs.delete(toolSpec.name); };
    });
  }

  /** 列出指定会话类型可见的工具摘要清单（供模型声明使用）。 */
  listForKind(sessionKind: string): types.ToolSummary[] {
    const summaries: types.ToolSummary[] = [];
    for (const spec of this.toolSpecs.values()) {
      if (!spec.sessionKinds.includes(sessionKind)) continue;
      summaries.push({
        name: spec.name, description: spec.description,
        parameters: spec.parameters, requiredParams: spec.requiredParams,
      });
    }
    return summaries;
  }

  /** 列出全部已注册工具的目录元数据（含归属插件与允许会话类型，不含执行回调）。 */
  listAll(): types.ToolCatalogItem[] {
    const items: types.ToolCatalogItem[] = [];
    for (const spec of this.toolSpecs.values()) {
      let owner = 'unknown';
      if (typeof spec.owner === 'string' && spec.owner.trim().length > 0) owner = spec.owner.trim();
      items.push({
        name: spec.name, description: spec.description, parameters: spec.parameters,
        requiredParams: spec.requiredParams, sessionKinds: [...spec.sessionKinds], owner,
      });
    }
    return items;
  }

  /**
   * 执行单个工具调用：先经关口三（`session/before-tool`）串行检查 `deny`/`stop`，再校验可见性与必填参数后执行。
   * 调用方：由 `src/flow/B3_Turn.ts` 在主循环拿到模型 toolCall 后逐个触发；
   * 边界：任何工具抛出的异常都会被捕获并包装为 `isError: true` 的工具输出文本，不中断会话主循环。
   */
  async execute(input: types.ToolExecuteInput): Promise<types.ToolOutcome> {
    // 1. 入口状态守卫并派发关口三（session/before-tool）串行审查
    const { call: toolCall, session, signal: abortSignal } = input;
    const independent = input.independent === true && !session.row.archived && session.row.state !== 'archived';
    if ((!independent && session.row.state !== 'running') || abortSignal.aborted) {
      return { text: '未执行：会话已停止', isError: true };
    }
    const toolGate: types.ToolGate = { session, call: toolCall };
    await this.bus.Emit({
      from: 'tools', event: 'session/before-tool', mode: 'serial', payload: toolGate,
      reason: '关口三：执行工具前串行审查 deny 或 stop',
    });
    if (abortSignal.aborted) return { text: '未执行：会话已停止', isError: true };
    if (toolGate.stop !== undefined) {
      return { stop: toolGate.stop, text: `未执行：${toolGate.stop}`, isError: true };
    }
    if (toolGate.deny !== undefined) return { text: `未执行：${toolGate.deny}`, isError: true };


    // 2. 校验工具存在性、当前会话类型可见范围及必填入参完整性
    const toolSpec = this.toolSpecs.get(toolCall.name);
    if (toolSpec === undefined || !toolSpec.sessionKinds.includes(session.row.kind)) {
      return { text: `没有这个工具：${toolCall.name}`, isError: true };
    }
    for (const paramName of toolSpec.requiredParams ?? []) {
      if (toolCall.arguments[paramName] === undefined) {
        return { text: `参数校验失败：缺少必填字段 ${paramName}`, isError: true };
      }
    }


    // 3. 安全执行工具回调并统一兜底异常为错误输出
    try {
      const result = await toolSpec.run({
        callId: toolCall.id, args: toolCall.arguments, session, signal: abortSignal,
      });
      if (typeof result === 'string') {
        return { text: result, isError: false };
      }
      return result;
    } catch (error) {
      return { text: `出错：${recordUtils.getErrorMessage(error)}`, isError: true };
    }
  }
}
