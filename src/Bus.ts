/**
 * 玄圭 AI 的 Cordis 调用入口。调用处用 reason 解释目的，日志附带源码位置和耗时。
 * 插件由 plugins/Index.ts 组合。下一步做什么由会话流程决定，这里只检查声明、转交调用并记录结果。
 */
import type * as cordis from 'cordis';
import * as tracer from './trace/Tracer.ts';
import type * as busTypes from './types/BusTypes.ts';
import type {
  BusEventMap, BusEventName, BusServiceMap, EventDispatchMode, EventNamesByMode, ModuleManifest,
  ResourcesApi, ServiceExportSpec, ServiceFnKey, ServiceKey, ServiceMethod, ServiceValKey,
} from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';

export type * from './types/BusTypes.ts';


/** 由 createApp 创建，退出时调用 close 释放 Cordis 和各插件持有的资源。 */
export interface JimuApp {
  readonly ctx: cordis.Context;    /** Cordis 4 插件运行时容器 */
  readonly bus: Bus;               /** 跨插件调用入口 */
  close(): Promise<void>;          /** 优雅释放所有插件与事件监听 */
}


/** 命令用 CallFn，读取属性用 ReadVal，派发和监听用 Emit、On。 */
export class Bus {
  readonly logDirPath: string;               /** 日志根目录，禁用时为空 */
  readonly logFilePath: string;              /** 当日总日志路径 */
  private readonly ctx: cordis.Context;      /** 当前宿主的插件容器 */
  private readonly tracer: tracer.Tracer;    /** 共用的追踪器 */

  /** 只存两类校验索引，完整插件清单由 Resources 保管。 */
  private readonly 事件表 = new Map<string, Map<string, EventDispatchMode>>();
  private readonly 导出表 = new Map<string, Map<string, ServiceExportSpec['kind']>>();


  /** 每个应用各自拥有容器、索引和追踪上下文。 */
  constructor(ctx: cordis.Context, options: busTypes.BusOptions = {}) {
    this.ctx = ctx;
    this.tracer = new tracer.Tracer(options);
    this.logDirPath = this.tracer.logDirPath;
    this.logFilePath = this.tracer.logFilePath;
  }


  /** 主程序和插件共用的登记入口，服务名与插件名可以不同。 */
  RegisterManifest(manifest: ModuleManifest): void {
    this.事件表.set(manifest.name, new Map(manifest.emits.map((item) => [item.event, item.mode])));
    if (manifest.serviceKey) {
      this.导出表.set(manifest.serviceKey, new Map(manifest.exports.map((item) => [item.name, item.kind])));
    }
  }


  /** 先授予初始化所需的声明，再由 Cordis 装配。失败时恢复原有权限并向上传递异常。 */
  async Mount<TConfig = undefined>(params: busTypes.MountParams<TConfig>): Promise<void> {
    const { manifest, reason } = params;
    const { name, serviceKey } = manifest;
    const site = tracer.ResolveCallSite({ kind: 'MOUNT', from: name, target: name, reason, loc: params.__loc });
    const startMs = performance.now();
    const 原事件 = this.事件表.get(name);
    const 原导出 = serviceKey && this.导出表.get(serviceKey);
    let error: string | undefined;

    this.RegisterManifest(manifest);
    try {
      await this.ctx.plugin(params.plugin as cordis.Plugin<unknown>, params.config);
      this.资源服务?.recordModuleManifest(manifest);
    } catch (cause) {
      // g: 同名插件挂载失败时恢复旧表，不能遗留新插件的事件和导出。
      error = recordUtils.getErrorMessage(cause);
      if (原事件) {
        this.事件表.set(name, 原事件);
      } else {
        this.事件表.delete(name);
      }
      if (serviceKey && 原导出) {
        this.导出表.set(serviceKey, 原导出);
      } else if (serviceKey) {
        this.导出表.delete(serviceKey);
      }
      throw cause;
    } finally {
      const state = error === undefined ? 'ok' : 'failed';
      this.资源服务?.recordPluginStatus({ name, state, error: error ?? '' });
      this.tracer.RecordMount({ moduleName: name, reason, location: site.loc, cols: site.cols, startMs, error });
    }
  }


  /** 调用导出方法。保留方法的 this、同步返回值和异步异常，静默模式也检查权限。 */
  CallFn<P extends ServiceKey, K extends ServiceFnKey<P>>(
    params: busTypes.CallFnParams<P, K>,
  ): ReturnType<ServiceMethod<P, K>> {
    const { from, plugin, fn, args, reason } = params;
    const service = this.核对服务成员(params, fn, 'method');
    const method = service[fn];
    if (typeof method !== 'function') {
      throw new Error('[Bus] 成员 ' + plugin + '.' + fn + ' 不是可执行方法');
    }
    /** 保留服务方法的接收者和参数顺序。建议英文：invoke */
    const 调用 = () => Reflect.apply(method, service, args) as ReturnType<ServiceMethod<P, K>>;
    if (!this.tracer.IsActive()) {
      return 调用();
    }

    // r: 在调用前截取参数摘要，等同步返回或异步结算后记录结果。
    const site = tracer.ResolveCallSite({ kind: 'CALL', from, target: plugin + '.' + fn, reason, loc: params.__loc });
    const activeScope = this.tracer.ResolveScope({ kind: 'CALL', plugin, member: fn, args });
    const argsSummary = args.map((item) => tracer.SummarizeValue(item)).join(', ');
    const span = this.创建追踪节点();
    return recordUtils.observeExecution({
      runner: () => this.tracer.RunInSpan({ ...span, fn: 调用 }),
      onDone: (result, error) => this.tracer.RecordCall({
        from, plugin, fn, reason, location: site.loc, cols: site.cols, args, argsSummary, activeScope,
        ...span, callSpanId: span.spanId, callDepth: span.depth, callTime: span.time, result, error,
      }),
    });
  }


  /** 读取清单声明为 readonly 的属性。 */
  ReadVal<P extends ServiceKey, K extends ServiceValKey<P>>(params: busTypes.ReadValParams<P, K>): BusServiceMap[P][K] {
    const { from, plugin, key, reason } = params;
    const service = this.核对服务成员(params, key, 'readonly');
    const value = service[key] as BusServiceMap[P][K];
    if (this.tracer.IsActive()) {
      const site = tracer.ResolveCallSite({
        kind: 'READ', from, target: plugin + '.' + key, reason, loc: params.__loc,
      });
      this.tracer.RecordRead({ from, plugin, key, reason, location: site.loc, cols: site.cols, value });
    }
    return value;
  }


  /** emit 只通知，serial 逐个等待全部响应，first 在首个明确响应后返回。 */
  Emit<E extends EventNamesByMode<'emit'>>(params: busTypes.EmitParams<E, 'emit'>): void;
  /** 串行审查，等待所有监听器处理。 */
  Emit<E extends EventNamesByMode<'serial'>>(params: busTypes.EmitParams<E, 'serial'>): Promise<void>;
  /** 请求一个响应，有监听器接手时返回 true。 */
  Emit<E extends EventNamesByMode<'first'>>(params: busTypes.EmitParams<E, 'first'>): Promise<boolean>;
  /** 校验声明后由 Cordis 投递。 */
  Emit(params: busTypes.EmitParams<BusEventName, EventDispatchMode>): void | Promise<void> | Promise<boolean> {
    const { from, event, mode, payload, reason } = params;
    const events = this.事件表.get(from);
    if (!events) {
      throw new Error('[Bus] 拒绝发出事件：插件 "' + from + '" 未登记 manifest');
    }
    const declared = events.get(event);
    if (!declared) {
      throw new Error('[Bus] 拒绝发出未声明事件：' + from + ' 未声明 "' + event + '"');
    }
    if (declared !== mode) {
      throw new Error('[Bus] 事件语义不匹配：' + event + ' 应为 ' + declared);
    }

    // m: 两种等待模式都由 Cordis 串行调用。On 在 serial 模式下屏蔽监听器的返回值。
    /** 传递本次事件的投递模式。建议英文：dispatch */
    const 派发 = () => this.tracer.RunWithDispatchMode({
      mode,
      fn: () => {
        if (mode === 'emit') {
          this.ctx.emit(event as never, payload as never);
          return;
        }
        const result = this.ctx.serial(event as never, payload as never);
        if (mode === 'first') {
          return result.then((value: unknown) => value !== undefined && value !== false);
        }
        return result;
      },
    });
    if (!this.tracer.IsActive()) {
      return 派发();
    }

    // r: 事件作为其所有监听器的父节点，便于从日志定位响应来源。
    const site = tracer.ResolveCallSite({ kind: 'EMIT', from, target: event, reason, loc: params.__loc });
    const span = this.创建追踪节点();
    this.tracer.RecordEmit({
      from, event, mode, payload, reason, location: site.loc, cols: site.cols,
      ...span, emitSpanId: span.spanId, emitDepth: span.depth, emitTime: span.time,
    });
    return this.tracer.RunInSpan({ ...span, fn: 派发 });
  }

  /** 登记响应者，返回 Cordis 的取消监听函数。静默运行和开启日志时的派发规则相同。 */
  On<E extends BusEventName>(params: busTypes.OnParams<E>): () => boolean {
    const { module, event, handlerName, reason, handler } = params;
    const site = tracer.ResolveCallSite({
      kind: 'ON', from: module, target: event + '#' + handlerName, reason, loc: params.__loc,
    });
    this.资源服务?.recordEventBinding({ event, module, handler: handlerName });

    return this.ctx.on(event as never, (payload: unknown) => {
      /** 调用所登记的监听器。建议英文：handle */
      const 响应 = () => handler(payload as BusEventMap[E]['payload']);
      let result: BusEventMap[E]['result'];
      if (this.tracer.IsActive()) {
        const scopeId = this.tracer.ResolveScope({ kind: 'HANDLE', payload });
        const span = this.创建追踪节点();
        result = recordUtils.observeExecution({
          runner: () => this.tracer.RunInSpan({
            ...span, fn: () => this.RunWithScope({ scopeId, fn: 响应 }),
          }),
          onDone: (value, error) => this.tracer.RecordHandle({
            module, handlerName, event, reason, location: site.loc, cols: site.cols, scopeId, payload,
            ...span, handleSpanId: span.spanId, handleDepth: span.depth, handleTime: span.time, result: value, error,
          }),
        });
      } else {
        result = 响应();
      }

      // g: 插件返回的说明文字可以写入日志，但不能让 Cordis 跳过后面的串行审查。
      if (this.tracer.GetDispatchMode() === 'serial') {
        return Promise.resolve(result).then(() => undefined);
      }
      return result;
    });
  }


  /** 调用和读取共用的校验，返回 Cordis 已挂载的实例。建议英文：resolveExportedService */
  private 核对服务成员(
    source: {
      readonly plugin: string;    /** 目标服务 */
      readonly from: string;      /** 调用方 */
      readonly reason: string;    /** 访问原因 */
    },
    member: string, expected: ServiceExportSpec['kind'],
  ): Record<string, unknown> {
    const { plugin, from, reason } = source;
    const allowed = this.导出表.get(plugin);
    if (!allowed) {
      throw new Error('[Bus] 拒绝访问未登记服务 "' + plugin + '"（调用方：' + from + '）');
    }
    const target = plugin + '.' + member;
    const kind = allowed.get(member);
    if (!kind) {
      throw new Error('[Bus] 拒绝访问未导出成员 ' + target + '（调用方：' + from + '，理由：' + reason + '）');
    }
    if (kind !== expected) {
      throw new Error('[Bus] 成员 ' + target + ' 类别为 ' + kind + '，禁止按 ' + expected + ' 方式访问');
    }
    const service: unknown = Reflect.get(this.ctx, plugin);
    if (!service || typeof service !== 'object') {
      throw new Error('[Bus] 目标服务 "' + plugin + '" 尚未挂载（调用方：' + from + '）');
    }
    return service as Record<string, unknown>;
  }


  /** 资源插件自己启动时可能还未就绪。建议英文：resources */
  private get 资源服务(): ResourcesApi | undefined {
    return this.ctx.resources;
  }


  /** 调用、派发和响应共用同一套父子关系与起始时间。建议英文：createTraceSpan */
  private 创建追踪节点() {
    const parent = this.tracer.ReadCurrentSpan();
    return {
      spanId: this.tracer.AllocateSpanId(), parentSpanId: parent.parentSpanId,
      depth: parent.parentDepth + 1, rootEntry: parent.rootEntry,
      startMs: performance.now(), time: tracer.FormatClockMs(),
    };
  }


  // 以下接口只连接日志系统。业务插件无需关心追踪器的内部状态。

  /** 由会话模块登记日志接管器，卸载时传入 undefined。 */
  SetTraceSink(sink: busTypes.BusTraceSink | undefined): void {
    this.tracer.SetSink(sink);
  }


  /** 将异步调用链上的日志归到指定会话。 */
  RunWithScope<T>(params: busTypes.BusScopeRunParams<T>): T {
    return this.tracer.RunWithScope(params);
  }


  /** 记录请求入口，作为后续调用的根节点。 */
  RunTraceEntry<T>(params: busTypes.BusTraceEntryRunParams<T>): T {
    return this.tracer.RunTraceEntry(params);
  }


  /** 将渠道自行生成的日志接入当前调用链。 */
  EmitCustomLine(params: busTypes.BusCustomLineParams): void {
    this.tracer.EmitCustomLine(params);
  }


  /** 将已排版的日志写到指定文件。 */
  WriteDirectLine(params: busTypes.BusDirectLineParams): void {
    this.tracer.WriteDirectLine(params);
  }


  /** 高频轮询可跳过日志，保留权限校验。 */
  RunSilent<T>(fn: () => T): T {
    return this.tracer.RunSilent(fn);
  }
}
