/**
 * 积木 AI 总线载荷 JSON 快照落盘工具（归属 `src/trace/`，v0.8.106）：
 * 1. 核心职责：将活跃会话的跨插件入参、返回值与事件载荷递归脱敏裁剪后写入 `logs/payloads/YYYYMMDD/*.json`；
 * 2. 性能与磁盘护栏：非会话系统/启动期调用跳过落盘，单日最多 2000 个快照文件，过期目录自动按 7 天清理；
 * 3. 核心导出：`savePayloadSnapshot`（返回相对日志文件的正斜杠路径，供竖线日志与轨迹详情跳转）；
 * 4. 上下游协作：由 `src/trace/TraceCodec.ts` 调用，借助 `src/utils/RecordUtils.ts` 执行字符串凭据擦除。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as traceFormat from './TraceCodec.ts';


// ======================================= 一、脱敏裁剪阈值常量与进程级目录状态 =======================================

/** 敏感键名匹配正则及裁剪/日配额/保留期阈值常量。 */
const SECRET_KEY_RE = /(?:api|encrypt|private)[-_]?key|token|secret|password|authorization|cookie|credential/iu;
const MAX_STRING_LEN = 4000;
const MAX_CLONE_DEPTH = 6;
const MAX_OBJECT_KEYS = 80;
const MAX_ARRAY_ITEMS = 60;
const MIN_PERSIST_JSON_LEN = 96;
const MAX_DAILY_PAYLOAD_FILES = 2000;
const PAYLOAD_RETENTION_DAYS = 7;

const ensuredDayDirs = new Set<string>();
const dailyWriteCount = new Map<string, number>();
let payloadSeq = 0;


// ======================================= 二、过期清理、递归脱敏与快照落盘 =======================================

/** 清理超过保留天数的历史载荷快照目录（每日首次落盘顺手执行一次，失败静默忽略）。 */
function pruneExpiredPayloadDirs(payloadsRoot: string, todayDay: string): void {
  try {
    const dayDirs = fs.readdirSync(payloadsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{8}$/u.test(e.name) && e.name <= todayDay)
      .map((e) => e.name).sort();
    for (const oldest of dayDirs.slice(0, Math.max(0, dayDirs.length - PAYLOAD_RETENTION_DAYS))) {
      fs.rmSync(path.join(payloadsRoot, oldest), { recursive: true, force: true });
    }
  } catch { /* 忽略清理失败，不影响主流程 */ }
}

/** 递归脱敏并裁剪任意运行时值，确保可安全 JSON 序列化且零敏感泄漏。 */
function sanitizeForJson(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const scrubbed = recordUtils.scrubSecretText({ text: value });
    if (scrubbed.length <= MAX_STRING_LEN) return scrubbed;
    return `${scrubbed.slice(0, MAX_STRING_LEN)}...(已截断，共 ${String(scrubbed.length)} 字符)`;
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function') return '[Function]';
  if (value instanceof AbortSignal) return { aborted: value.aborted };
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (depth >= MAX_CLONE_DEPTH) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  if (Array.isArray(value)) {
    const arrOut = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeForJson(item, depth + 1, seen));
    if (value.length > MAX_ARRAY_ITEMS) arrOut.push(`...(其余 ${String(value.length - MAX_ARRAY_ITEMS)} 项已省略)`);
    return arrOut;
  }
  const objOut: Record<string, unknown> = {};
  const entries = Object.entries(recordUtils.toPlainObject(value));
  for (const [key, val] of entries.slice(0, MAX_OBJECT_KEYS)) {
    objOut[key] = SECRET_KEY_RE.test(key) ? '[REDACTED]' : sanitizeForJson(val, depth + 1, seen);
  }
  if (entries.length > MAX_OBJECT_KEYS) objOut._truncatedKeys = entries.length - MAX_OBJECT_KEYS;
  return objOut;
}

/** 将活跃会话的总线调用或事件载荷脱敏写入 JSON 快照文件，返回相对日志文件的正斜杠路径。 */
export function savePayloadSnapshot(input: {
  readonly logDir: string;                  /** 日志根目录绝对路径 */
  readonly sessionId: string;               /** 归属会话编号（为空则跳过写盘） */
  readonly kind: string;                    /** 追踪类别 */
  readonly target: string;                  /** 目标服务方法或事件名 */
  readonly location: string;                /** 源码相对定位 */
  readonly reason: string;                  /** 中文业务理由 */
  readonly rawArgs?: readonly unknown[];    /** 可选调用实参数组 */
  readonly rawResult?: unknown;             /** 可选调用返回值 */
  readonly rawPayload?: unknown;            /** 可选事件载荷 */
  readonly error?: string;                  /** 可选错误文本 */
}): string {
  if (input.logDir.length === 0 || input.sessionId.length === 0) return '';
  const seen = new WeakSet<object>();
  const dataBody: Record<string, unknown> = {};
  if (input.rawArgs !== undefined && input.rawArgs.length > 0) dataBody.args = sanitizeForJson(input.rawArgs, 0, seen);
  if (input.rawResult !== undefined) dataBody.result = sanitizeForJson(input.rawResult, 0, seen);
  if (input.rawPayload !== undefined) dataBody.payload = sanitizeForJson(input.rawPayload, 0, seen);
  if (typeof input.error === 'string' && input.error.length > 0) dataBody.error = input.error;
  if (Object.keys(dataBody).length === 0) return '';
  if (JSON.stringify(dataBody).length < MIN_PERSIST_JSON_LEN && typeof input.error !== 'string') return '';

  const now = new Date();
  const day = traceFormat.formatDateStamp({ date: now });
  const pad = (value: number, width: number): string => traceFormat.padDigits({ value, width });
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map((v) => pad(v, 2)).join('')
    + pad(now.getMilliseconds(), 3);
  const payloadsRoot = path.join(input.logDir, 'payloads');
  const dayDir = path.join(payloadsRoot, day);
  const writtenToday = dailyWriteCount.get(dayDir) ?? 0;
  if (writtenToday >= MAX_DAILY_PAYLOAD_FILES) return '';

  if (!ensuredDayDirs.has(dayDir)) {
    fs.mkdirSync(dayDir, { recursive: true });
    ensuredDayDirs.add(dayDir);
    pruneExpiredPayloadDirs(payloadsRoot, day);
  }
  dailyWriteCount.set(dayDir, writtenToday + 1);

  payloadSeq = (payloadSeq + 1) % 10000;
  const fileName = `${input.sessionId}_${stamp}_${pad(payloadSeq, 4)}.json`;
  const snapshot = {
    time: now.toISOString(), kind: input.kind, target: input.target,
    location: input.location, reason: input.reason, ...dataBody,
  };
  try { fs.writeFileSync(path.join(dayDir, fileName), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8'); }
  catch { return ''; }
  return `../payloads/${day}/${fileName}`;
}
