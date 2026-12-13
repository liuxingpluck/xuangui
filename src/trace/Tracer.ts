// @ts-check
/**
 * 积木 AI 统一追踪控制器与 Go 风格 PascalCase 对外门面（归属 `src/trace/Tracer.ts`，v0.8.106）：
 * 1. 核心职责：封装 `AsyncLocalStorage` 异步上下文（作用域 / 静默 / 派发模式 / N 层 Span 栈）与五类总线轨迹落盘；
 * 2. 统一门面：集中透传 `TraceCodec` 与 `CallSiteResolver` 的全部 PascalCase 公开工具函数，隔离底层实现变更；
 * 3. 核心导出：`Tracer`（兼容别名 `BusTraceController`）及 22 个追踪编解码与源码定位门面函数；
 * 4. 上下游协作：
 *    - 上游调用方：由 `src/Bus.ts` 独占实例化 `Tracer`，并被 `SessionRuntime.ts` 与各业务插件引用工具门面；
 *    - 下游协作者：委托 `src/trace/TraceCodec.ts` 负责竖线格式化/步骤构造，委托 `CallSiteResolver.ts` 解析源码行号。
 */
import * as asyncHooks from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as busTypes from '../types/BusTypes.ts';
import type { BusEventName, EventDispatchMode } from '../types/Types.ts';
import * as callSiteResolver from './CallSiteResolver.ts';
import * as traceCodec from './TraceCodec.ts';

//==========================================================
// 一、默认常量与统一对外工具门面导出
//==========================================================

/** 默认数据目录名（与 `src/Main.ts` 保持一致）。 */
const DEFAULT_DATA_DIR = 'jimubotsData';

/** 【统一对外门面】格式化七类总线竖线日志行。 */
export const FormatBusLine = traceCodec.formatBusLine;

/** 【统一对外门面】从 sessions.create 入参提取并格式化首行 [ENTRY] 竖线日志。 */
export const FormatOptionalEntryLine = traceCodec.formatOptionalEntryLine;

/** 【统一对外门面】为日志理由补齐标签前缀并对齐至 40 显示列宽。 */
export const FormatReasonColumn = traceCodec.formatReasonColumn;

/** 【统一对外门面】按终端显示宽度右补空格对齐。 */
export const PadDisplayWidth = traceCodec.padDisplayWidth;

/** 【统一对外门面】格式化本地时分秒毫秒时间戳（HH:mm:ss.SSS）。 */
export const FormatClockMs = traceCodec.formatClockMs;

/** 【统一对外门面】格式化高精度耗时毫秒文本。 */
export const FormatElapsedMs = traceCodec.formatElapsedMs;

/** 【统一对外门面】按本地自然日格式化日期串（YYYYMMDD 或 YYYY-MM-DD）。 */
export const FormatDateStamp = traceCodec.formatDateStamp;

/** 【统一对外门面】按本地自然日生成每日总线日志文件名（jimu-YYYYMMDD.log）。 */
export const GetDailyLogFileName = traceCodec.getDailyLogFileName;

/** 【统一对外门面】将整数左补零为固定长度字符串。 */
export const PadDigits = traceCodec.padDigits;

/** 【统一对外门面】异步读取 .trace.jsonl 尾部结构化轨迹步骤。 */
export const ReadTailSteps = traceCodec.readTailSteps;

/** 【统一对外门面】擦除凭据与宿主机绝对路径并折叠裁剪轨迹文本。 */
export const SanitizeTraceText = traceCodec.sanitizeTraceText;

/** 【统一对外门面】从总线记录提取入口会话补充元数据。 */
export const ExtractEntryFallbackMeta = traceCodec.extractEntryFallbackMeta;

/** 【统一对外门面】构造 depth=0 根 ENTRY 结构化轨迹步骤。 */
export const BuildEntryStep = traceCodec.buildEntryStep;

/** 【统一对外门面】构造结构化 N 层调用树轨迹步骤。 */
export const BuildTraceStep = traceCodec.buildTraceStep;

/** 【统一对外门面】安全提炼任意值单行摘要。 */
export const SummarizeValue = traceCodec.summarizeValue;

/** 【统一对外门面】安全提炼事件参数列表摘要。 */
export const SummarizeEventArgs = traceCodec.summarizeEventArgs;

/** 【统一对外门面】从载荷或参数提取合法会话编号。 */
export const ExtractSessionId = traceCodec.extractSessionId;

/** 【统一对外门面】规整并校验入站入口追踪快照。 */
export const NormalizeEntryTrace = traceCodec.normalizeEntryTrace;

/** 【统一对外门面】解析调用定位及可选预计算定宽对齐前缀列。 */
export const ResolveCallSite = callSiteResolver.resolveBusCallSite;

/** 【统一对外门面】解析 Bus 调用相对 src/ 源码路径:行号。 */
export const ResolveCallLocation = callSiteResolver.resolveBusCallLocation;

/** 【统一对外门面】解析入站入口相对 src/ 源码路径:行号。 */
export const ResolveEntryLocation = callSiteResolver.resolveEntryLocation;

/** 【统一对外门面】返回当前已记忆化的调用点定位条目总数。 */
export const GetStaticCallMapSize = callSiteResolver.getStaticCallMapSize;

//==========================================================
// 二、总线追踪控制器类（Tracer）
//==========================================================

/**
 * 总线追踪上下文与日志文件写入控制器（外部公开方法全部 Go 风格 PascalCase，内部辅助方法保持小写）。
 * 调用方：由 `src/Bus.ts` 的 `Bus` 类内部独占实例化并委托调用。
 */
export class Tracer {
  readonly logDirPath: string;                                                       /** 日志根目录绝对路径（禁用为空串） */
  readonly logFilePath: string;                                                      /** 当日总日志绝对路径（禁用为空串） */
  private readonly consoleLog: boolean;                                              /** 是否打印竖线日志到控制台 */
  readonly enableLog: boolean;                                                       /** 是否启用日志记录 */
  private readonly onLog: ((line: string) => void) | undefined;                      /** 可选测试观察回调 */
  private readonly scopeStorage = new asyncHooks.AsyncLocalStorage<string>();        /** 异步透传通用作用域标识 */
  private readonly silentStorage = new asyncHooks.AsyncLocalStorage<boolean>();      /** 异步透传高频轮询静默标记 */
  /** 异步透传当前事件派发语义（`emit` / `serial` / `first`），供监听包装层防误短路。 */
  private readonly dispatchModeStorage = new asyncHooks.AsyncLocalStorage<EventDispatchMode>();
  /** 异步透传当前 N 层调用树 Span 上下文（深度、spanId 与可选根 ENTRY 载体）。 */
  private readonly spanStorage = new asyncHooks.AsyncLocalStorage<busTypes.BusSpanContext>();
  private spanSeq = 0;                                                 /** 进程内单调递增调用树 span 序号 */
  private traceSink: busTypes.BusTraceSink | undefined = undefined;    /** 可选外部追踪切片日志接管器 */

  /**
   * 构造追踪控制器并初始化当日总线日志目录与文件路径。
   * @param options 总线日志开关、目录路径与观察回调配置。
   */
  constructor(options: busTypes.BusOptions = {}) {
    // 1. 归一化控制台打印开关、日志总开关与测试观察回调
    this.consoleLog = options.consoleLog !== false;
    this.enableLog = options.enableLog !== false;
    this.onLog = options.onLog;


    // 2. 推导并按需创建日志根目录与当日总日志绝对路径
    let dataDir = DEFAULT_DATA_DIR;
    if (options.dataDir !== undefined) dataDir = options.dataDir;
    let rawLogDir = path.join(path.resolve(dataDir), 'logs');
    if (options.logDir !== undefined) rawLogDir = options.logDir;

    let resolvedDir = '';
    let resolvedFile = '';
    if (this.enableLog && rawLogDir.length > 0) {
      resolvedDir = path.resolve(rawLogDir);
      fs.mkdirSync(resolvedDir, { recursive: true });
      resolvedFile = path.join(resolvedDir, traceCodec.getDailyLogFileName(new Date()));
    }
    this.logDirPath = resolvedDir;
    this.logFilePath = resolvedFile;
  }

  /**
   * 登记或注销外部追踪切片接管器。
   * @param sink 追踪接管器实例（传 undefined 注销）。
   */
  SetSink(sink: busTypes.BusTraceSink | undefined): void {
    this.traceSink = sink;
  }

  /**
   * 判断当前调用栈是否处于活跃追踪状态（总开关开启且不在静默上下文中）。
   * @returns 开启追踪返回 true。
   */
  IsActive(): boolean {
    return this.enableLog && this.silentStorage.getStore() !== true;
  }

  /**
   * 读取当前正在执行的事件派发模式（serial / first / emit）。
   * @returns 当前派发模式或 undefined。
   */
  GetDispatchMode(): EventDispatchMode | undefined {
    return this.dispatchModeStorage.getStore();
  }

  /**
   * 在指定事件派发语义上下文内执行回调函数。
   * @template T
   * @param params 事件派发模式与执行回调。
   * @returns 回调返回值。
   */
  RunWithDispatchMode<T>(params: { readonly mode: EventDispatchMode; readonly fn: () => T }): T {
    return this.dispatchModeStorage.run(params.mode, params.fn);
  }

  /**
   * 在指定通用异步作用域内执行回调。
   * @template T
   * @param params 作用域标识与执行回调。
   * @returns 回调返回值。
   */
  RunWithScope<T>(params: busTypes.BusScopeRunParams<T>): T {
    if (params.scopeId.length === 0) return params.fn();

    return this.scopeStorage.run(params.scopeId, params.fn);
  }

  /**
   * 在静默日志上下文内执行回调。
   * @template T
   * @param fn 待执行的同步或异步回调。
   * @returns 回调返回值。
   */
  RunSilent<T>(fn: () => T): T {
    return this.silentStorage.run(true, fn);
  }

  /**
   * 在会话入口根调用树上下文（depth = 0）内执行回调。
   * @template T
   * @param params 入口元信息与执行回调。
   * @returns 回调返回值。
   */
  RunTraceEntry<T>(params: busTypes.BusTraceEntryRunParams<T>): T {
    if (!this.IsActive()) return params.fn();

    const rootSpanId = this.AllocateSpanId();
    const rootEntry: busTypes.BusRootEntryHolder = {
      spanId: rootSpanId,
      time: traceCodec.formatClockMs(),
      entry: params.entry,
      flushedSessions: new Set(),
    };
    return this.spanStorage.run({ depth: 0, spanId: rootSpanId, rootEntry }, params.fn);
  }

  /**
   * 在指定子 Span 上下文内执行回调函数。
   * @template T
   * @param params 深度、span 编号、根 ENTRY 载体与回调。
   * @returns 回调返回值。
   */
  RunInSpan<T>(params: {
    readonly depth: number;                              /** 当前 Span 深度 */
    readonly spanId: string;                             /** 当前 Span 编号 */
    readonly rootEntry?: busTypes.BusRootEntryHolder;    /** 可选根 ENTRY 载体 */
    readonly fn: () => T;                                /** 业务执行回调 */
  }): T {
    return this.spanStorage.run(
      { depth: params.depth, spanId: params.spanId, rootEntry: params.rootEntry },
      params.fn,
    );
  }

  /**
   * 输出自定义格式化竖线日志行。
   * @param params 日志文本与可选作用域 ID。
   */
  EmitCustomLine(params: busTypes.BusCustomLineParams): void {
    let targetScope = '';
    if (params.scopeId !== undefined && params.scopeId.length > 0) {
      targetScope = params.scopeId;
    }
    if (targetScope.length === 0) targetScope = this.getCurrentScope();
    this.writeRecord({ kind: 'CUSTOM', scopeId: targetScope, line: params.line });
  }

  /**
   * 向终端、测试回调及目标文件直写单行格式化日志。
   * @param params 日志文本与目标磁盘文件绝对路径。
   */
  WriteDirectLine(params: busTypes.BusDirectLineParams): void {
    if (this.consoleLog) console.log(params.line);
    if (params.targetFile.length > 0) fs.appendFileSync(params.targetFile, `${params.line}\n`, 'utf8');
    if (this.onLog !== undefined) this.onLog(params.line);
  }

  /**
   * 分配递增 Span 唯一编号。
   * @returns sp_N 格式字符串。
   */
  AllocateSpanId(): string {
    this.spanSeq += 1;
    return `sp_${String(this.spanSeq)}`;
  }

  /**
   * 读取当前异步上下文中的父级 Span 信息。
   * @returns 父级深度、Span ID 与可选根载体。
   */
  ReadCurrentSpan(): {
    readonly parentDepth: number;                        /** 父节点深度（无父级时为 -1） */
    readonly parentSpanId: string;                       /** 父节点唯一 span 标识 */
    readonly rootEntry?: busTypes.BusRootEntryHolder;    /** 可选关联的根 ENTRY 载体 */
  } {
    const stored = this.spanStorage.getStore();
    if (stored === undefined) return { parentDepth: -1, parentSpanId: '' };

    return { parentDepth: stored.depth, parentSpanId: stored.spanId, rootEntry: stored.rootEntry };
  }

  /**
   * 结合活跃作用域与已挂载 traceSink 推导本次总线记录的作用域 ID。
   * @param query 不含 activeScopeId 的调用上下文。
   * @returns 推导出的作用域字符串。
   */
  ResolveScope(query: Omit<busTypes.BusTraceScopeQuery, 'activeScopeId'>): string {
    const activeScopeId = this.getCurrentScope();
    if (this.traceSink !== undefined && this.traceSink.resolveScopeId !== undefined) {
      return this.traceSink.resolveScopeId({ activeScopeId, ...query });
    }
    return activeScopeId;
  }

  /**
   * 记录 [MOUNT] 插件挂载轨迹日志。
   * @param params 模块名、原因、位置、预计算列、耗时与可选错误。
   */
  RecordMount(params: {
    readonly moduleName: string;    /** 插件名称 */
    readonly reason: string;        /** 挂载原因 */
    readonly location: string;      /** 源码位置 */
    readonly cols?: string;         /** 预计算定宽前缀列 */
    readonly startMs: number;       /** 起始高精度时间戳 */
    readonly error?: string;        /** 可选失败错误信息 */
  }): void {
    const line = traceCodec.formatBusLine({
      kind: 'MOUNT',
      info: {
        module: params.moduleName,
        reason: params.reason,
        location: params.location,
        cols: params.cols,
        durationMs: traceCodec.formatElapsedMs(params.startMs),
        error: params.error,
      },
    });
    this.writeRecord({ kind: 'MOUNT', scopeId: '', line, error: params.error });
  }

  /**
   * 在 callFn 结束时记录 [CALL] 轨迹日志。
   * @param params 调用上下文、预计算列、耗时、结果与错误摘要。
   */
  RecordCall(params: {
    readonly from: string;                               /** 调用源插件 */
    readonly plugin: string;                             /** 目标插件 */
    readonly fn: string;                                 /** 目标方法名 */
    readonly reason: string;                             /** 业务原因 */
    readonly location: string;                           /** 源码定位 */
    readonly cols?: string;                              /** 预计算定宽前缀列 */
    readonly args: readonly unknown[];                   /** 调用实参 */
    readonly argsSummary: string;                        /** 入参单行摘要 */
    readonly activeScope: string;                        /** 初始作用域 */
    readonly startMs: number;                            /** 起始毫秒时间戳 */
    readonly callSpanId: string;                         /** 本次调用 Span ID */
    readonly parentSpanId: string;                       /** 父级 Span ID */
    readonly callDepth: number;                          /** 调用深度 */
    readonly callTime: string;                           /** 起始时钟文本 */
    readonly rootEntry?: busTypes.BusRootEntryHolder;    /** 可选根 ENTRY 载体 */
    readonly result: unknown;                            /** 返回值 */
    readonly error?: string;                             /** 可选错误字符串 */
  }): void {
    // 1. 静默检查并补充推导作用域（例如 sessions.create 返回新建会话后补全作用域）
    if (!this.IsActive()) return;

    let out = '';
    if (params.error === undefined) out = traceCodec.summarizeValue(params.result);
    let targetScope = params.activeScope;
    if (targetScope.length === 0 && params.error === undefined) {
      targetScope = this.ResolveScope({
        kind: 'CALL',
        plugin: params.plugin,
        member: params.fn,
        args: params.args,
        result: params.result,
      });
    }


    // 2. 格式化 [CALL] 竖线日志行并交由 writeRecord 路由落盘
    const durationMs = traceCodec.formatElapsedMs(params.startMs);
    let summary = `(${params.argsSummary}) -> ${out}`;
    if (params.error !== undefined) summary = `(${params.argsSummary}) -> FAIL ${params.error}`;
    const line = traceCodec.formatBusLine({
      kind: 'CALL',
      info: {
        from: params.from,
        plugin: params.plugin,
        fn: params.fn,
        reason: params.reason,
        location: params.location,
        cols: params.cols,
        argsSummary: params.argsSummary,
        outSummary: out,
        durationMs,
        error: params.error,
        logDir: this.logDirPath,
        sessionId: targetScope,
        rawArgs: params.args,
        rawResult: params.result,
      },
    });
    this.writeRecord({
      kind: 'CALL',
      scopeId: targetScope,
      line,
      plugin: params.plugin,
      member: params.fn,
      args: params.args,
      result: params.result,
      error: params.error,
      spanId: params.callSpanId,
      parentSpanId: params.parentSpanId,
      depth: params.callDepth,
      time: params.callTime,
      from: params.from,
      location: params.location,
      reason: params.reason,
      durationMs,
      summary,
      rootEntry: params.rootEntry,
    });
  }

  /**
   * 记录 [READ] 只读属性访问轨迹日志。
   * @param params 来源、目标插件、属性名、原因、定位、预计算列与值对象。
   */
  RecordRead(params: {
    readonly from: string;        /** 调用源插件 */
    readonly plugin: string;      /** 目标插件 */
    readonly key: string;         /** 读取只读属性键 */
    readonly reason: string;      /** 业务原因 */
    readonly location: string;    /** 源码定位 */
    readonly cols?: string;       /** 预计算定宽前缀列 */
    readonly value: unknown;      /** 读取到的只读值 */
  }): void {
    const valSummary = traceCodec.summarizeValue(params.value);
    const parentSpan = this.ReadCurrentSpan();
    const readSpanId = this.AllocateSpanId();
    const readDepth = parentSpan.parentDepth + 1;
    const readTime = traceCodec.formatClockMs();
    const line = traceCodec.formatBusLine({
      kind: 'READ',
      info: {
        from: params.from,
        plugin: params.plugin,
        key: params.key,
        reason: params.reason,
        location: params.location,
        cols: params.cols,
        valSummary,
      },
    });
    this.writeRecord({
      kind: 'READ',
      scopeId: this.getCurrentScope(),
      line,
      plugin: params.plugin,
      member: params.key,
      spanId: readSpanId,
      parentSpanId: parentSpan.parentSpanId,
      depth: readDepth,
      time: readTime,
      from: params.from,
      location: params.location,
      reason: params.reason,
      summary: `值 -> ${valSummary}`,
      rootEntry: parentSpan.rootEntry,
    });
  }

  /**
   * 记录 [EMIT] 事件派发轨迹日志。
   * @param params 发射上下文、预计算列与事件载荷。
   */
  RecordEmit(params: {
    readonly from: string;                               /** 发送源插件 */
    readonly event: BusEventName;                        /** 事件名称 */
    readonly mode: EventDispatchMode;                    /** 派发语义 */
    readonly payload: unknown;                           /** 事件载荷 */
    readonly reason: string;                             /** 业务原因 */
    readonly location: string;                           /** 源码定位 */
    readonly cols?: string;                              /** 预计算定宽前缀列 */
    readonly emitSpanId: string;                         /** 本次事件 Span ID */
    readonly parentSpanId: string;                       /** 父级 Span ID */
    readonly emitDepth: number;                          /** 嵌套深度 */
    readonly emitTime: string;                           /** 起始时钟文本 */
    readonly rootEntry?: busTypes.BusRootEntryHolder;    /** 可选根 ENTRY 载体 */
  }): void {
    const targetScope = this.ResolveScope({ kind: 'EMIT', payload: params.payload });
    const payloadSummary = traceCodec.summarizeEventArgs({ eventName: params.event, args: [params.payload] });
    const line = traceCodec.formatBusLine({
      kind: 'EMIT',
      info: {
        from: params.from,
        event: params.event,
        mode: params.mode,
        reason: params.reason,
        location: params.location,
        cols: params.cols,
        payloadSummary,
        logDir: this.logDirPath,
        sessionId: targetScope,
        rawPayload: params.payload,
      },
    });
    this.writeRecord({
      kind: 'EMIT',
      scopeId: targetScope,
      line,
      member: params.event,
      payload: params.payload,
      spanId: params.emitSpanId,
      parentSpanId: params.parentSpanId,
      depth: params.emitDepth,
      time: params.emitTime,
      from: params.from,
      mode: params.mode,
      location: params.location,
      reason: params.reason,
      summary: payloadSummary,
      rootEntry: params.rootEntry,
    });
  }

  /**
   * 记录 [HANDLE] 事件响应轨迹日志。
   * @param params 响应上下文、预计算列、耗时、返回值与错误。
   */
  RecordHandle(params: {
    readonly module: string;                             /** 响应插件名称 */
    readonly handlerName: string;                        /** 响应函数名称 */
    readonly event: BusEventName;                        /** 监听事件名称 */
    readonly reason: string;                             /** 业务原因 */
    readonly location: string;                           /** 源码定位 */
    readonly cols?: string;                              /** 预计算定宽前缀列 */
    readonly scopeId: string;                            /** 归属作用域 */
    readonly payload: unknown;                           /** 事件载荷 */
    readonly startMs: number;                            /** 起始毫秒时间戳 */
    readonly handleSpanId: string;                       /** 当前响应 Span ID */
    readonly parentSpanId: string;                       /** 父级 Span ID */
    readonly handleDepth: number;                        /** 当前响应深度 */
    readonly handleTime: string;                         /** 起始时钟文本 */
    readonly rootEntry?: busTypes.BusRootEntryHolder;    /** 可选根 ENTRY 载体 */
    readonly result: unknown;                            /** 响应返回值 */
    readonly error?: string;                             /** 可选错误字符串 */
  }): void {
    const ms = traceCodec.formatElapsedMs(params.startMs);
    let summary = traceCodec.summarizeValue(params.result);
    if (typeof params.result === 'string') summary = params.result;
    if (params.error !== undefined) summary = `FAIL ${params.error}`;
    const line = traceCodec.formatBusLine({
      kind: 'HANDLE',
      info: {
        module: params.module,
        handlerName: params.handlerName,
        event: params.event,
        reason: params.reason,
        location: params.location,
        cols: params.cols,
        durationMs: ms,
        result: params.result,
        error: params.error,
      },
    });
    this.writeRecord({
      kind: 'HANDLE',
      scopeId: params.scopeId,
      line,
      member: params.handlerName,
      event: params.event,
      payload: params.payload,
      result: params.result,
      error: params.error,
      spanId: params.handleSpanId,
      parentSpanId: params.parentSpanId,
      depth: params.handleDepth,
      time: params.handleTime,
      from: params.module,
      location: params.location,
      reason: params.reason,
      durationMs: ms,
      summary,
      rootEntry: params.rootEntry,
    });
  }

  /**
   * 【内部私有】读取当前异步作用域 ID（未绑定返回空串）。
   * @private
   * @returns 作用域字符串。
   */
  private getCurrentScope(): string {
    return this.scopeStorage.getStore() ?? '';
  }

  /**
   * 【内部私有】分发一条总线追踪日志记录（优先交由 traceSink 接管）。
   * @private
   * @param record 已格式化的总线追踪记录。
   */
  private writeRecord(record: busTypes.BusTraceRecord): void {
    if (!this.IsActive()) return;
    if (this.traceSink !== undefined && this.traceSink.writeRecord(record)) return;

    this.WriteDirectLine({ line: record.line, targetFile: this.logFilePath });
  }
}

export { Tracer as BusTraceController };
