import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Tracer } from './Tracer.ts';
import * as tracer from './TraceCodec.ts';
import type { BusTraceRecord, BusTraceScopeQuery } from '../types/BusTypes.ts';
import * as recordUtils from '../utils/RecordUtils.ts';

const SKIP_SCOPE_MEMBERS = new Set(['getLogPath', 'deleteSession', 'deleteBotMessage', 'evict']);

/** 从跨插件方法调用的实参列表中提取归属会话编号（仅 `sessions`/`sessionStore` 允许裸字符串匹配）。 */
function extractSessionIdFromArgs(plugin: string | undefined, args: readonly unknown[] | undefined): string {
  if (args === undefined) return '';
  const allowBare = plugin === 'sessions' || plugin === 'sessionStore';
  for (const arg of args) {
    if (typeof arg === 'string' && !allowBare) continue;
    const sid = tracer.extractSessionId(arg);
    if (sid.length > 0) return sid;
  }
  return '';
}

/** 单会话两级切片日志接管器：挂载到 Tracer，将带会话归属的日志切片至 logs/sessions/<id>.log。 */
export class SessionTraceSink {
  private readonly trace: Tracer;                                  /** 日志输出 */
  private readonly sessionsLogDirPath: string;                     /** 单会话切片日志子目录绝对路径 */
  private readonly announcedSessions = new Map<string, true>();    /** 已在总日志登记 [SESSION] 指针的集合 */
  private readonly sessionTraceSeq = new Map<string, number>();    /** 单会话 .trace.jsonl 递增序号表 */
  private sessionsDirReady = false;                                /** 切片日志子目录是否已完成懒创建 */

  /** 构造单会话切片日志接管器（从 Tracer 日志根目录推导 sessions 子目录）。 */
  constructor(deps: { readonly trace: Tracer /** 日志输出 */ }) {
    this.trace = deps.trace;
    this.sessionsLogDirPath = deps.trace.logDirPath ? path.join(deps.trace.logDirPath, 'sessions') : '';
  }

  /** 按扩展名拼装单会话切片文件绝对路径。 */
  private sessionFile(sessionId: string, ext: string): string {
    if (!this.sessionsLogDirPath || !recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) return '';
    return path.join(this.sessionsLogDirPath, `${sessionId}${ext}`);
  }

  /** 获取指定会话对应的结构化 N 层调用树轨迹文件绝对路径（logs/sessions/<id>.trace.jsonl）。 */
  getSessionTracePath(sessionId: string): string { return this.sessionFile(sessionId, '.trace.jsonl'); }

  /** 获取指定会话对应的单会话切片日志绝对路径（禁用落盘或编号非法时返回空串）。 */
  getSessionLogPath(sessionId: string): string { return this.sessionFile(sessionId, '.log'); }

  /** 清除指定会话在切片日志接管器中的登记状态（供物理删除会话后防残留计数）。 */
  forgetSession(sessionId: string): void {
    this.announcedSessions.delete(sessionId);
    this.sessionTraceSeq.delete(sessionId);
  }

  /** 推导当前总线调用或事件记录归属的合法会话编号。 */
  resolveScopeId(input: BusTraceScopeQuery): string {
    if (input.kind === 'CALL') {
      if (input.member && SKIP_SCOPE_MEMBERS.has(input.member)) return '';
      if (input.result === undefined && (input.member === 'getSessionDetail' || input.member === 'peek')) return '';
      if (input.plugin === 'resources' && input.member === 'getRuntimeDir') return '';
    }
    if (recordUtils.SAFE_SESSION_ID_RE.test(input.activeScopeId)) return input.activeScopeId;
    if (input.kind === 'CALL') {
      return extractSessionIdFromArgs(input.plugin, input.args)
        || (input.result !== undefined ? tracer.extractSessionId(input.result) : '');
    }
    if (input.kind === 'EMIT' || input.kind === 'HANDLE') return tracer.extractSessionId(input.payload);
    return '';
  }

  /** 接管带合法会话归属的总线日志，登记唯一 `[SESSION]` 指针并路由至切片与轨迹文件。 */
  writeRecord(record: BusTraceRecord): boolean {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(record.scopeId)) return false;
    const sessionId = record.scopeId;
    const sessionLogFile = this.ensureSessionSliceFile(sessionId);
    const isSessionCreate = record.kind === 'CALL' && record.plugin === 'sessions'
      && record.member === 'create' && record.error === undefined;
    if (isSessionCreate && !this.announcedSessions.has(sessionId) && record.args !== undefined) {
      const entryLine = tracer.formatOptionalEntryLine({ args: record.args });
      if (entryLine.length > 0) {
        this.announceSessionPointer(sessionId);
        this.trace.WriteDirectLine({ line: entryLine, targetFile: sessionLogFile });
      }
    }
    this.announceSessionPointer(sessionId);
    this.trace.WriteDirectLine({ line: record.line, targetFile: sessionLogFile });
    this.appendStructuredTrace(sessionId, record);
    return true;
  }

  /** 从已有 .trace.jsonl 尾部恢复最大步骤序号（用于重启续聊衔接序号）。 */
  private readLastSeqFromFile(traceFile: string): number {
    if (!fs.existsSync(traceFile)) return 0;
    try {
      const lines = fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/u);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const raw = lines[i]?.trim();
        if (!raw) continue;
        const parsed: unknown = JSON.parse(raw);
        if (recordUtils.isPlainObject(parsed) && typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)) {
          return parsed.seq;
        }
      }
      return lines[0] !== '' ? lines.length : 0;
    } catch { return 0; }
  }

  /** 分配指定会话在 .trace.jsonl 中的单调递增步骤序号（支持重启续聊衔接磁盘已有序号）。 */
  private allocateTraceSeq(sessionId: string, traceFile: string): number {
    const nextSeq = (this.sessionTraceSeq.get(sessionId) ?? this.readLastSeqFromFile(traceFile)) + 1;
    recordUtils.setBoundedMap(this.sessionTraceSeq, sessionId, nextSeq, 4096);
    return nextSeq;
  }

  /** 将结构化 N 层轨迹步骤追加写入 <sessionId>.trace.jsonl。 */
  private appendStructuredTrace(sessionId: string, record: BusTraceRecord): void {
    const traceFile = this.getSessionTracePath(sessionId);
    if (traceFile.length === 0 || record.kind === 'CUSTOM') return;
    const isEmptyLookup = record.kind === 'CALL' && record.result === undefined
      && (record.member === 'get' || record.member === 'getSessionDetail');
    if (record.rootEntry !== undefined && !isEmptyLookup && !record.rootEntry.flushedSessions.has(sessionId)) {
      record.rootEntry.flushedSessions.add(sessionId);
      const entryStep = tracer.buildEntryStep({
        seq: this.allocateTraceSeq(sessionId, traceFile),
        rootEntry: record.rootEntry, fallbackMeta: tracer.extractEntryFallbackMeta(record),
      });
      fs.appendFileSync(traceFile, `${JSON.stringify(entryStep)}\n`, 'utf8');
    }
    const step = tracer.buildTraceStep({ seq: this.allocateTraceSeq(sessionId, traceFile), record });
    fs.appendFileSync(traceFile, `${JSON.stringify(step)}\n`, 'utf8');
  }

  /** 按需懒创建 sessions 切片日志目录并返回目标会话切片文件绝对路径。 */
  private ensureSessionSliceFile(sessionId: string): string {
    if (this.sessionsLogDirPath.length === 0) return '';
    if (!this.sessionsDirReady) {
      fs.mkdirSync(this.sessionsLogDirPath, { recursive: true });
      this.sessionsDirReady = true;
    }
    return this.getSessionLogPath(sessionId);
  }

  /** 确保单会话首次产生切片日志时，在每日总日志中仅登记一条清晰的 [SESSION] 指针行。 */
  private announceSessionPointer(sessionId: string): void {
    if (this.announcedSessions.has(sessionId)) return;
    recordUtils.setBoundedMap(this.announcedSessions, sessionId, true, 4096);
    const clock = tracer.formatClockMs(new Date());
    const line = `│ ${clock} [SESSION] ${sessionId} | 新对话已切片记录 -> 详看 logs/sessions/${sessionId}.log`;
    this.trace.WriteDirectLine({ line, targetFile: this.trace.logFilePath });
  }
}
