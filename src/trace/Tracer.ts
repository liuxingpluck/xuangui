/** 只观察调用。一个异步上下文同时携带日志归属、静默开关和调用树位置。 */
import * as asyncHooks from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as busTypes from '../types/BusTypes.ts';
import type { BusEventName, EventDispatchMode } from '../types/Types.ts';
import * as traceCodec from './TraceCodec.ts';
import * as sessionLog from './SessionLog.ts';

export {
  formatBusLine as FormatBusLine,
  formatReasonColumn as FormatReasonColumn,
  padDisplayWidth as PadDisplayWidth,
  formatClockMs as FormatClockMs,
  formatDateStamp as FormatDateStamp,
  getDailyLogFileName as GetDailyLogFileName,
  readTailSteps as ReadTailSteps,
  summarizeValue as SummarizeValue,
  normalizeEntryTrace as NormalizeEntryTrace,
} from './TraceCodec.ts';
export {
  resolveBusCallSite as ResolveCallSite,
  resolveEntryLocation as ResolveEntryLocation,
} from './CallSiteResolver.ts';

interface 日志上下文 {
  readonly sessionId?: string;                /** 这条调用链的日志归属 */
  readonly silent?: boolean;                  /** 是否跳过记录 */
  readonly span?: busTypes.BusSpanContext;    /** 当前调用树位置 */
}

interface 记录位置 {
  readonly location: string;                  /** 调用位置 */
  readonly cols?: string;                     /** 预计算的显示列 */
  readonly reason: string;                    /** 调用原因 */
}


/** 一个应用一个实例。会话编号只决定日志写到哪里，插件怎么执行由 Bus 决定。 */
export class Tracer {
  readonly logDirPath: string;
  readonly logFilePath: string;
  readonly sessions: sessionLog.SessionTraceSink;
  private readonly context = new asyncHooks.AsyncLocalStorage<日志上下文>();
  private spanSeq = 0;
  private warned = false;


  /** 初始化当前实例。 */
  constructor(private readonly options: busTypes.BusOptions = {}) {
    const dir = options.logDir ?? path.join(options.dataDir ?? 'jimubotsData', 'logs');
    this.logDirPath = this.IsActive() && dir ? path.resolve(dir) : '';
    const name = traceCodec.getDailyLogFileName(new Date());
    this.logFilePath = this.logDirPath ? path.join(this.logDirPath, name) : '';
    this.sessions = new sessionLog.SessionTraceSink({ trace: this });
    if (this.logDirPath) this.尝试记录(() => fs.mkdirSync(this.logDirPath, { recursive: true }));
  }


  // ======================================= 日志异常隔离与开关 =======================================
  /** 只包围日志计算和写入。任何业务调用必须在此回调之外执行。建议英文：tryLog */
  尝试记录<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch {
      if (!this.warned) console.warn('[Trace] 日志记录异常，业务继续执行');
      this.warned = true;
      return undefined;
    }
  }


  /** 日志开关不参与派发。 */
  IsActive(): boolean {
    return this.options.enableLog !== false && !this.context.getStore()?.silent;
  }


  // ======================================= 异步日志归属 =======================================
  /** 例如父会话 A 等待 B，B 内的异步调用记到 B，返回后自动恢复 A。 */
  RunWithScope<T>({ scopeId, fn }: busTypes.BusScopeRunParams<T>): T {
    if (!scopeId || !this.IsActive() || scopeId === this.context.getStore()?.sessionId) return fn();
    return this.context.run({ ...this.context.getStore(), sessionId: scopeId }, fn);
  }


  /** 仅让当前异步链跳过日志。 */
  RunSilent<T>(fn: () => T): T {
    return this.context.run({ silent: true }, fn);
  }


  /** 记录入站请求作为调用树根。 */
  RunTraceEntry<T>({ entry, fn }: busTypes.BusTraceEntryRunParams<T>): T {
    if (!this.IsActive()) return fn();
    const spanId = 'sp_' + String(++this.spanSeq);
    const rootEntry = { spanId, time: traceCodec.formatClockMs(), entry, flushedSessions: new Set<string>() };
    return this.context.run({ span: { depth: 0, spanId, rootEntry } }, fn);
  }


  /** 在进入插件之前保存调用位置，异步结束时仍能找到原父节点。建议英文：startSpan */
  创建追踪节点() {
    const parent = this.context.getStore()?.span;
    return {
      spanId: 'sp_' + String(++this.spanSeq), parentSpanId: parent?.spanId ?? '',
      depth: (parent?.depth ?? -1) + 1, rootEntry: parent?.rootEntry,
      startMs: performance.now(), time: traceCodec.formatClockMs(),
    };
  }


  /** 子调用继承当前会话编号。 */
  RunInSpan<T>({ span, scopeId, fn }: { span: busTypes.BusSpanContext; scopeId?: string; fn: () => T }): T {
    const current = this.context.getStore();
    return this.context.run({ sessionId: scopeId || current?.sessionId, span }, fn);
  }


  /** 查找日志所属会话。 */
  ResolveScope(query: Omit<busTypes.BusTraceScopeQuery, 'activeScopeId'>): string {
    return this.sessions.resolveScopeId({ activeScopeId: this.context.getStore()?.sessionId ?? '', ...query });
  }


  // ======================================= 输出与回调 =======================================
  /** 记录渠道提供的文本。 */
  EmitCustomLine({ scopeId, line }: busTypes.BusCustomLineParams): void {
    if (!this.IsActive()) return;
    const id = scopeId || this.context.getStore()?.sessionId || '';
    this.尝试记录(() => this.writeRecord({ kind: 'CUSTOM', scopeId: id, line }));
  }


  /** 写入日志，隔离观察回调异常。 */
  WriteDirectLine({ line, targetFile }: busTypes.BusDirectLineParams): void {
    if (this.options.consoleLog !== false) console.log(line);
    if (targetFile) fs.appendFileSync(targetFile, line + '\n', 'utf8');
    if (this.options.onLog) this.尝试记录(() => this.options.onLog?.(line));
  }

  private writeRecord(record: busTypes.BusTraceRecord): void {
    if (!this.sessions.writeRecord(record)) this.WriteDirectLine({ line: record.line, targetFile: this.logFilePath });
  }


  // ======================================= 插件调用和事件记录 =======================================
  /** 记录插件装配结果。 */
  RecordMount(info: 记录位置 & { module: string; startMs: number; error?: string }): void {
    if (!this.IsActive()) return;
    this.尝试记录(() => {
      const durationMs = traceCodec.formatElapsedMs(info.startMs);
      const line = traceCodec.formatBusLine({ kind: 'MOUNT', info: { ...info, durationMs } });
      this.WriteDirectLine({ line, targetFile: this.logFilePath });
    });
  }


  /** 方法返回后补全新建会话的归属。 */
  RecordCall(p: 记录位置 & 节点 & {
    from: string;                             /** 发起方 */
    plugin: string;                           /** 目标服务 */
    fn: string;                               /** 方法名 */
    args: readonly unknown[];                 /** 原始参数 */
    argsSummary: string;                      /** 调用前的参数摘要 */
    activeScope: string;                      /** 调用时的会话编号 */
    result: unknown;                          /** 执行结果 */
    error?: string;                           /** 异常摘要 */
  }): void {
    this.尝试记录(() => {
      const { plugin, fn: member, args, result, error, argsSummary } = p;
      const scopeId = p.activeScope || this.ResolveScope({ kind: 'CALL', plugin, member, args, result });
      const durationMs = traceCodec.formatElapsedMs(p.startMs);
      const outSummary = error === undefined ? traceCodec.summarizeValue(result) : '';
      const summary = '(' + argsSummary + ') -> ' + (error === undefined ? outSummary : 'FAIL ' + error);
      const line = traceCodec.formatBusLine({ kind: 'CALL', info: {
        ...p, durationMs, outSummary, logDir: this.logDirPath, sessionId: scopeId, rawArgs: args, rawResult: result,
      } });
      this.writeRecord({ ...p, kind: 'CALL', member, scopeId, line, durationMs, summary });
    });
  }


  /** 记录只读访问。 */
  RecordRead(p: 记录位置 & { from: string; plugin: string; key: string; value: unknown }): void {
    this.尝试记录(() => {
      const valSummary = traceCodec.summarizeValue(p.value);
      const line = traceCodec.formatBusLine({ kind: 'READ', info: { ...p, valSummary } });
      this.writeRecord({ ...this.创建追踪节点(), ...p, kind: 'READ', member: p.key, line,
        scopeId: this.context.getStore()?.sessionId ?? '', summary: '值 -> ' + valSummary });
    });
  }


  /** 记录事件与派发方式。 */
  RecordEmit(p: 记录位置 & 节点 & { from: string; event: BusEventName; mode: EventDispatchMode; payload: unknown }): void {
    this.尝试记录(() => {
      const scopeId = this.ResolveScope({ kind: 'EMIT', payload: p.payload });
      const summary = traceCodec.summarizeEventArgs({ eventName: p.event, args: [p.payload] });
      const line = traceCodec.formatBusLine({ kind: 'EMIT', info: {
        ...p, payloadSummary: summary, logDir: this.logDirPath, sessionId: scopeId, rawPayload: p.payload,
      } });
      this.writeRecord({ ...p, kind: 'EMIT', member: p.event, scopeId, line, summary });
    });
  }


  /** 记录响应者、耗时和错误。 */
  RecordHandle(p: 记录位置 & 节点 & {
    module: string;                           /** 响应插件 */
    handlerName: string;                      /** 处理方法 */
    event: BusEventName;                      /** 事件名称 */
    scopeId: string;                          /** 会话编号 */
    payload: unknown;                         /** 事件数据 */
    result: unknown;                          /** 执行结果 */
    error?: string;                           /** 异常摘要 */
  }): void {
    this.尝试记录(() => {
      const durationMs = traceCodec.formatElapsedMs(p.startMs);
      let summary = typeof p.result === 'string' ? p.result : traceCodec.summarizeValue(p.result);
      if (p.error !== undefined) summary = 'FAIL ' + p.error;
      const line = traceCodec.formatBusLine({ kind: 'HANDLE', info: { ...p, durationMs } });
      this.writeRecord({ ...p, kind: 'HANDLE', from: p.module, member: p.handlerName, line, durationMs, summary });
    });
  }
}

type 节点 = ReturnType<Tracer['创建追踪节点']>;
