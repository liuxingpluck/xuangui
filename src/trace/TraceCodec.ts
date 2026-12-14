/** 总线轨迹编解码、竖线日志格式化、载荷摘要脱敏与 N 层结构化步骤构造器（归属 `src/trace/`）。 */
import * as fs from 'node:fs/promises';
import type {
  BusRootEntryHolder, BusTraceRecord, StructuredTraceStep, TraceMessageTemplate,
  TracePayloadRef, TracePromptInjectTemplate, TraceStateChangeTemplate, TraceStepTemplate, TraceToolExecTemplate,
} from '../types/BusTypes.ts';
import type { EntryTraceSnapshot, PromptSegmentRecord } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as tracePayloadStore from './TracePayloadStore.ts';


// ======================================= 0. 截断宽度、定宽列对齐与缓存常量 =======================================

const MAX_PREVIEW_CHARS = 48;
export const MAX_TRACE_PREVIEW_CHARS = 200;
const MAX_ARRAY_NAME_PREVIEW = 8;
const MAX_ARRAY_NAMES_CHARS = 120;
const SAFE_ENTRY_LOC_RE = /^[A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+$/u;
const ABS_PATH_SANITIZE_RE = new RegExp(
  [
    '[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);
const LOC_COLUMN_WIDTH = 42;
const HEAD_COLUMN_WIDTH = 40;
const REASON_COLUMN_WIDTH = 40;
const DETAIL_PREVIEW_MAX_CHARS = 160;
const HANDLE_RESULT_MAX_CHARS = 120;
const HANDLE_PREFIX_ALIGNED = '  └─ [HANDLE]         ';
const JSON_REF_RE = /JSON:\s*((?:\.\.\/)?payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json))/u;
const PREFIX_COLS_CACHE = new Map<string, string>();
const MAX_PREFIX_COLS_CACHE = 4096;

/** 七类总线日志类别联合类型。 */
export type BusLineKind = 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'HANDLE' | 'HTTP' | 'ENTRY';

/** 从对象读取候选字符串字段。 */
function str(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 单行裁剪文本。 */
function clip(text: string, maxChars: number): string {
  return recordUtils.clipSingleLine({ text, maxChars });
}


// ======================================= 1. 摘要提炼、会话编号提取与文本脱敏（原 TraceSummary） =======================================

/** 擦除文本中的敏感凭据与宿主机绝对路径并折叠裁剪为单行预览。 */
export function sanitizeTraceText(input: {
  readonly text: string;         /** 待脱敏原始文本 */
  readonly maxChars?: number;    /** 可选最大保留字符数 */
}): string {
  if (input.text.length === 0) return '';
  const scrubbed = recordUtils.scrubSecretText({ text: input.text });
  return clip(scrubbed.replace(ABS_PATH_SANITIZE_RE, '<path>'), input.maxChars ?? MAX_TRACE_PREVIEW_CHARS);
}

/** 从候选记录中读取通过 SAFE_SESSION_ID_RE 校验的会话 id 字段。 */
function readSafeRowId(candidate: unknown): string {
  if (!recordUtils.isPlainObject(candidate)) return '';
  const rowId = str(candidate, ['id']);
  return recordUtils.SAFE_SESSION_ID_RE.test(rowId) ? rowId : '';
}

/** 从会话、事件载荷或查询参数对象中安全提取会话编号（拦截非法字符防目录穿越）。 */
export function extractSessionId(source: unknown): string {
  if (typeof source === 'string') {
    const cleanText = source.trim();
    return recordUtils.SAFE_SESSION_ID_RE.test(cleanText) ? cleanText : '';
  }
  if (!recordUtils.isPlainObject(source)) return '';
  const sessionObj = recordUtils.toPlainObject(source.session);
  const turnSessionObj = recordUtils.toPlainObject(recordUtils.toPlainObject(source.turn).session);
  for (const rowCandidate of [source.row, sessionObj.row, turnSessionObj.row]) {
    const hitId = readSafeRowId(rowCandidate);
    if (hitId.length > 0) return hitId;
  }
  const directSid = str(source, ['sessionId']);
  return recordUtils.SAFE_SESSION_ID_RE.test(directSid) ? directSid : '';
}

/** 提炼数组单行摘要：元素为含非空字符串 name 字段的对象时展示名称列表，其余保持 Array(N)。 */
function summarizeArrayValue(list: readonly unknown[]): string {
  const prefix = `Array(${String(list.length)})`;
  if (list.length === 0) return prefix;
  const names: string[] = [];
  let charCount = 0;
  let truncated = false;
  for (const item of list) {
    if (!recordUtils.isPlainObject(item) || typeof item.name !== 'string') return prefix;
    const cleanName = item.name.trim();
    if (cleanName.length === 0) return prefix;
    const nextLen = charCount + cleanName.length + 2;
    if (names.length >= MAX_ARRAY_NAME_PREVIEW || (names.length > 0 && nextLen > MAX_ARRAY_NAMES_CHARS)) {
      truncated = true;
      break;
    }
    names.push(cleanName);
    charCount = nextLen;
  }
  if (names.length === 0) return prefix;
  return truncated ? `${prefix}[${names.join(', ')}, ...]` : `${prefix}[${names.join(', ')}]`;
}

/** 将任意参数或返回值安全提炼为单行摘要（严禁泄漏 apiKey 等敏感配置字段）。 */
export function summarizeValue(value: unknown): string {
  if (value === undefined) return 'void';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return `"${clip(value, MAX_PREVIEW_CHARS)}"`;
  if (Array.isArray(value)) return summarizeArrayValue(value);
  if (value instanceof AbortSignal) return `AbortSignal(aborted=${String(value.aborted)})`;
  if (!recordUtils.isPlainObject(value)) return String(typeof value);

  if (recordUtils.isPlainObject(value.row)) {
    return `session(${str(value.row, ['id'])},${str(value.row, ['state'])})`;
  }
  if (recordUtils.isPlainObject(value.provider) && typeof value.modelId === 'string') {
    return `${str(value.provider, ['id'])}/${value.modelId}`;
  }
  if (recordUtils.isPlainObject(value.providers) && Array.isArray(value.bots)) {
    return `Config(providers=${String(Object.keys(value.providers).length)},bots=${String(value.bots.length)})`;
  }
  if (typeof value.systemPrompt === 'string' && typeof value.model === 'string') {
    return `bot(${str(value, ['id', 'name'])},${value.model})`;
  }
  if (typeof value.text === 'string' && typeof value.isError === 'boolean') {
    return `outcome(err=${String(value.isError)},"${clip(value.text, 28)}")`;
  }
  if (typeof value.name === 'string' && recordUtils.isPlainObject(value.arguments)) return `toolCall(${value.name})`;
  if (typeof value.name === 'string' && Array.isArray(value.emits) && Array.isArray(value.exports)) {
    return `manifest(${value.name})`;
  }
  return `{${Object.keys(value).slice(0, 4).join(',')}}`;
}

/** 提取模型请求与工具载荷里的关键状态字段。 */
function summarizeModelAndToolPayload(firstRec: Record<string, unknown>, parts: string[]): string {
  const model = str(firstRec, ['model']);
  if (model.length > 0) parts.push(`model=${model}`);
  if (Array.isArray(firstRec.messages)) parts.push(`msgs=${String(firstRec.messages.length)}`);
  if (recordUtils.isPlainObject(firstRec.answer)) {
    const reply = clip(str(firstRec.answer, ['text']), MAX_PREVIEW_CHARS);
    const toolCount = Array.isArray(firstRec.answer.toolCalls) ? firstRec.answer.toolCalls.length : 0;
    if (reply.length > 0) parts.push(`reply="${reply}"`);
    if (toolCount > 0) parts.push(`tools=${String(toolCount)}`);
  }
  if (recordUtils.isPlainObject(firstRec.call)) {
    const toolName = str(firstRec.call, ['name']);
    if (toolName.length > 0) parts.push(`tool=${toolName}`);
  }
  if (recordUtils.isPlainObject(firstRec.outcome) && typeof firstRec.outcome.isError === 'boolean') {
    parts.push(`error=${String(firstRec.outcome.isError)}`);
  }
  const stopReason = str(firstRec, ['stop']);
  if (stopReason.length > 0) parts.push(`stop="${clip(stopReason, 24)}"`);
  return parts.join(' ');
}

/** 将不同业务事件的参数列表提炼为一行简明键值对摘要（纯只读，绝不修改载荷）。 */
export function summarizeEventArgs(input: {
  readonly eventName: string;           /** 事件名称 */
  readonly args: readonly unknown[];    /** 事件参数列表 */
}): string {
  const { eventName, args } = input;
  const parts: string[] = [];
  const firstArg = args[0];
  if (eventName === 'app/ready' && recordUtils.isPlainObject(firstArg) && Array.isArray(firstArg.argv)) {
    return `argv=${String(firstArg.argv.length)}`;
  }
  const sessionId = extractSessionId(firstArg);
  if (sessionId.length > 0) parts.push(`id=${sessionId}`);
  if (!recordUtils.isPlainObject(firstArg)) return parts.join(' ');
  if (eventName === 'resources/config-reloaded') {
    let count = 0;
    if (recordUtils.isPlainObject(firstArg.providers)) count = Object.keys(firstArg.providers).length;
    return `providers=${String(count)}`;
  }
  if (eventName === 'session/change') {
    const sessionRow = recordUtils.toPlainObject(recordUtils.toPlainObject(firstArg.session).row);
    parts.push(`state=${str(firstArg, ['prevState'])}->${str(sessionRow, ['state'])}`);
    return parts.join(' ');
  }
  if (eventName === 'session/new-message') {
    const msg = recordUtils.toPlainObject(firstArg.message);
    parts.push(`role=${str(msg, ['role'])}`);
    const text = clip(str(msg, ['text']), MAX_PREVIEW_CHARS);
    if (text.length > 0) parts.push(`text="${text}"`);
    return parts.join(' ');
  }
  return summarizeModelAndToolPayload(firstArg, parts);
}

/** 规整并安全校验入站入口追踪快照（擦除非法或含盘符路径，防止宿主机路径泄漏）。 */
export function normalizeEntryTrace(input: {
  readonly raw: unknown;               /** 原始入口对象 */
  readonly fallbackChannel: string;    /** 默认渠道名 */
}): EntryTraceSnapshot | undefined {
  if (!recordUtils.isPlainObject(input.raw)) return undefined;
  const rec = input.raw;
  const endpoint = str(rec, ['endpoint']);
  const rawLoc = str(rec, ['sourceLocation']);
  if (endpoint.length === 0 && rawLoc.length === 0) return undefined;
  let sourceLocation = 'unknown:0';
  if (SAFE_ENTRY_LOC_RE.test(rawLoc) && !rawLoc.includes('..')) sourceLocation = rawLoc;
  const channel = recordUtils.readTextWithFallback({ record: rec, keys: ['channel'], fallback: input.fallbackChannel });
  return {
    channel, endpoint, handler: str(rec, ['handler']), sourceLocation,
    callChain: recordUtils.readStringList(rec.callChain),
  };
}


// ======================================= 2. 时钟日期与总线七类竖线日志格式化（原 TraceFormat） =======================================

/** 将两位或三位整数左补零为固定长度字符串。 */
export function padDigits(input: {
  readonly value: number;    /** 非负整数 */
  readonly width: number;    /** 目标最小宽度 */
}): string {
  return String(input.value).padStart(input.width, '0');
}

/** 按本地自然日格式化日期串（YYYYMMDD 或带分隔符 YYYY-MM-DD）。 */
export function formatDateStamp(input: {
  readonly date?: Date;           /** 可选基准时间 */
  readonly separator?: string;    /** 可选年月日分隔符 */
} = {}): string {
  const d = input.date ?? new Date();
  const sep = input.separator ?? '';
  const mm = padDigits({ value: d.getMonth() + 1, width: 2 });
  const dd = padDigits({ value: d.getDate(), width: 2 });
  return `${String(d.getFullYear())}${sep}${mm}${sep}${dd}`;
}

/** 格式化本地时分秒毫秒时间戳（HH:mm:ss.SSS）。 */
export function formatClockMs(now: Date = new Date()): string {
  const hh = padDigits({ value: now.getHours(), width: 2 });
  const mm = padDigits({ value: now.getMinutes(), width: 2 });
  const ss = padDigits({ value: now.getSeconds(), width: 2 });
  const ms = padDigits({ value: now.getMilliseconds(), width: 3 });
  return `${hh}:${mm}:${ss}.${ms}`;
}

/** 按本地自然日生成总线日志文件名（jimu-YYYYMMDD.log）。 */
export function getDailyLogFileName(now: Date = new Date()): string {
  return `jimu-${formatDateStamp({ date: now })}.log`;
}

/** 格式化毫秒耗时文本（小于 10ms 保留 1 位小数，其余取整）。 */
export function formatElapsedMs(startMs: number): string {
  const delta = Math.max(0, performance.now() - startMs);
  return delta < 10 ? delta.toFixed(1) : String(Math.round(delta));
}

/** 计算混合中英文文本的等宽终端显示宽度（ASCII 计 1，宽字符计 2）。 */
function getDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    width += code !== undefined && code <= 0x7f ? 1 : 2;
  }
  return width;
}

/** 按等宽终端显示列宽右侧补齐空格，使中英文混排各列纵向齐整。 */
export function padDisplayWidth(input: {
  readonly text: string;        /** 原始文本 */
  readonly minWidth: number;    /** 目标最小终端宽度 */
}): string {
  const current = getDisplayWidth(input.text);
  return current >= input.minWidth ? input.text : `${input.text}${' '.repeat(input.minWidth - current)}`;
}

/** 为总线日志理由文本统一补齐标签+冒号空格前缀并做等宽列对齐。 */
export function formatReasonColumn(rawReason: string): string {
  const trimmed = rawReason.trim();
  const prefixMatch = /^(初始化|说明|响应|监听|请求)：\s*(.*)$/u.exec(trimmed);
  const labeled = prefixMatch !== null ? `${prefixMatch[1]}： ${prefixMatch[2]}` : `说明： ${trimmed}`;
  return padDisplayWidth({ text: labeled, minWidth: REASON_COLUMN_WIDTH });
}

/** 从日志参数对象读取字符串字段（快捷别名）。 */
function textOf(info: Record<string, unknown>, key: string): string {
  return str(info, [key]);
}

/** 按需拼装 42+40+40 定宽前缀列；若已传入或命中记忆化缓存则 O(1) 返回。 */
function resolvePrefixColumns(info: Record<string, unknown>, buildHead: () => string, locKey = 'location'): string {
  const precomputed = textOf(info, 'cols');
  if (precomputed.length > 0) return precomputed;
  const cleanLoc = textOf(info, locKey) || '-';
  const headText = buildHead();
  const reasonText = textOf(info, 'reason');
  const cacheKey = `${cleanLoc}\0${headText}\0${reasonText}`;
  const cached = PREFIX_COLS_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;
  const locCol = padDisplayWidth({ text: cleanLoc, minWidth: LOC_COLUMN_WIDTH });
  const headCol = padDisplayWidth({ text: headText, minWidth: HEAD_COLUMN_WIDTH });
  const cols = `${locCol} ${headCol} | ${formatReasonColumn(reasonText)}`;
  if (PREFIX_COLS_CACHE.size < MAX_PREFIX_COLS_CACHE) PREFIX_COLS_CACHE.set(cacheKey, cols);
  return cols;
}

/** 拼装主行下方的缩进详情折行（含缩略正文与可选可点击 JSON 快照相对路径）。 */
function appendDetailSubline(mainLine: string, detailText: string, jsonRelPath: string): string {
  const clipped = clip(detailText, DETAIL_PREVIEW_MAX_CHARS);
  const subParts: string[] = [];
  if (clipped.length > 0) subParts.push(clipped);
  if (jsonRelPath.length > 0) subParts.push(`JSON: ${jsonRelPath}`);
  return subParts.length === 0 ? mainLine : `${mainLine}\n│   ├─ 详情：${subParts.join('  |  ')}`;
}

/** 尝试将非平凡载荷保存为可点击 JSON 快照文件（禁用落盘或空载荷时直接返回空串）。 */
function persistOptionalPayload(kind: string, target: string, info: Record<string, unknown>): string {
  const logDir = textOf(info, 'logDir');
  if (logDir.length === 0) return '';
  return tracePayloadStore.savePayloadSnapshot({
    logDir, sessionId: textOf(info, 'sessionId'), kind, target,
    location: textOf(info, 'location'), reason: textOf(info, 'reason'),
    rawArgs: Array.isArray(info.rawArgs) ? info.rawArgs : undefined,
    rawResult: info.rawResult, rawPayload: info.rawPayload,
    error: typeof info.error === 'string' ? info.error : undefined,
  });
}

/** 拼装标准带时钟与定宽标签的竖线主行。 */
function formatTaggedLine(tag: string, cols: string, tail = ''): string {
  return `│ ${formatClockMs()} ${tag.padEnd(9, ' ')}${cols}${tail}`;
}

const BUS_LINE_FORMATTERS: Record<BusLineKind, (info: Record<string, unknown>) => string> = {
  MOUNT: (info) => {
    let tail = `耗时 ${textOf(info, 'durationMs')}ms`;
    if (typeof info.error === 'string') tail = `FAIL ${clip(info.error, 60)}`;
    return formatTaggedLine('[MOUNT]', resolvePrefixColumns(info, () => textOf(info, 'module')), ` | ${tail}`);
  },
  CALL: (info) => {
    const rawHead = `${textOf(info, 'from')} -> ${textOf(info, 'plugin')}.${textOf(info, 'fn')}`;
    const cols = resolvePrefixColumns(info, () => rawHead);
    const mainLine = formatTaggedLine('[CALL]', cols, ` | 耗时 ${textOf(info, 'durationMs')}ms`);
    let outPart = textOf(info, 'outSummary');
    if (typeof info.error === 'string') outPart = `FAIL ${clip(info.error, 60)}`;
    const detail = `(${textOf(info, 'argsSummary')}) -> ${outPart}`;
    return appendDetailSubline(mainLine, detail, persistOptionalPayload('CALL', rawHead, info));
  },
  READ: (info) => {
    const head = (): string => `${textOf(info, 'from')} -> ${textOf(info, 'plugin')}.${textOf(info, 'key')}`;
    const cols = resolvePrefixColumns(info, head);
    return appendDetailSubline(formatTaggedLine('[READ]', cols), `值 -> ${textOf(info, 'valSummary')}`, '');
  },
  EMIT: (info) => {
    const rawHead = `${textOf(info, 'from')} -> ${textOf(info, 'event')} [${textOf(info, 'mode')}]`;
    const mainLine = formatTaggedLine('[EMIT]', resolvePrefixColumns(info, () => rawHead));
    return appendDetailSubline(mainLine, textOf(info, 'payloadSummary'), persistOptionalPayload('EMIT', rawHead, info));
  },
  HANDLE: (info) => {
    let summary = summarizeValue(info.result);
    if (typeof info.result === 'string') summary = `"${clip(info.result, HANDLE_RESULT_MAX_CHARS)}"`;
    if (typeof info.error === 'string') summary = `FAIL ${clip(info.error, 60)}`;
    const prefix = resolvePrefixColumns(info, () => `${textOf(info, 'module')}.${textOf(info, 'handlerName')}`);
    const eventName = textOf(info, 'event');
    const eventPart = eventName.length > 0 ? ` | 响应=${eventName}` : '';
    return `│ ${HANDLE_PREFIX_ALIGNED}${prefix}${eventPart} | 耗时 ${textOf(info, 'durationMs')}ms -> ${summary}`;
  },
  HTTP: (info) => {
    const head = (): string => `${textOf(info, 'method')} ${textOf(info, 'url')} -> ${textOf(info, 'module')}`;
    return formatTaggedLine('[HTTP]', resolvePrefixColumns(info, head));
  },
  ENTRY: (info) => {
    const head = (): string => `${textOf(info, 'endpoint')} -> ${textOf(info, 'module')}`;
    const cols = resolvePrefixColumns(info, head, 'sourceLocation');
    const chainText = textOf(info, 'callChainText');
    return formatTaggedLine('[ENTRY]', cols, chainText.length > 0 ? ` | 链路：${chainText}` : '');
  },
};

/** 统一格式化总线七类竖线时间轴日志行（MOUNT/CALL/READ/EMIT/HANDLE/HTTP/ENTRY）。 */
export function formatBusLine(input: {
  readonly kind: BusLineKind;                /** 日志类别 */
  readonly info: Record<string, unknown>;    /** 格式化字段集合 */
}): string {
  return BUS_LINE_FORMATTERS[input.kind](input.info);
}

/** 从 sessions.create 入参提取真实入站入口快照并格式化为首行 [ENTRY] 竖线日志。 */
export function formatOptionalEntryLine(input: {
  readonly args: readonly unknown[];    /** sessions.create 调用参数列表 */
}): string {
  const firstOpt = input.args[0];
  if (!recordUtils.isPlainObject(firstOpt)) return '';
  let rawEntry = firstOpt.entryTrace;
  if (rawEntry === undefined && recordUtils.isPlainObject(firstOpt.meta)) rawEntry = firstOpt.meta.entryTrace;
  const entry = normalizeEntryTrace({ raw: rawEntry, fallbackChannel: 'inbound' });
  if (entry === undefined) return '';
  let moduleName = entry.channel;
  if (entry.sourceLocation.startsWith('plugins/')) {
    const afterPlugins = entry.sourceLocation.slice('plugins/'.length);
    const slashIdx = afterPlugins.indexOf('/');
    if (slashIdx > 0) moduleName = afterPlugins.slice(0, slashIdx);
  }
  return formatBusLine({
    kind: 'ENTRY',
    info: {
      sourceLocation: entry.sourceLocation, endpoint: entry.endpoint, module: moduleName,
      reason: `入口受理：${entry.endpoint}`, callChainText: entry.callChain.join(' -> '),
    },
  });
}


// ===================================== 3. N 层结构化轨迹步骤与精简模板构造器（原 TraceStepBuilder） =====================================

/** 从格式化竖线日志文本中提取可点击 JSON 载荷快照引用。 */
function parsePayloadRefFromLine(line: string): TracePayloadRef | undefined {
  const match = JSON_REF_RE.exec(line);
  if (match === null) return undefined;
  const [, relPath, datePart, filePart] = match;
  if (relPath === undefined || datePart === undefined || filePart === undefined) return undefined;
  return { date: datePart, file: filePart, relPath };
}

/** 尝试从总线调用结果或事件载荷中的 SessionInstance 补充 botId / model / workspaceId。 */
export function extractEntryFallbackMeta(record: BusTraceRecord): {
  readonly botId: string;          /** 补充机器人 ID */
  readonly model: string;          /** 补充模型标识 */
  readonly workspaceId: string;    /** 补充工作区 ID */
} {
  const directRes = recordUtils.isPlainObject(record.result) ? record.result : undefined;
  let sessionObj = directRes;
  if (sessionObj === undefined || !recordUtils.isPlainObject(sessionObj.row)) {
    if (recordUtils.isPlainObject(record.payload) && recordUtils.isPlainObject(record.payload.session)) {
      sessionObj = record.payload.session;
    }
  }
  let rowObj = directRes;
  if (sessionObj !== undefined && recordUtils.isPlainObject(sessionObj.row)) rowObj = sessionObj.row;
  if (rowObj === undefined) return { botId: '', model: '', workspaceId: '' };
  const metaObj = recordUtils.toPlainObject(rowObj.meta);
  return {
    botId: str(rowObj, ['currentBotId', 'originBotId', 'botId']) || str(metaObj, ['botId']),
    model: str(rowObj, ['model']),
    workspaceId: str(rowObj, ['workspaceId', 'workspace']) || str(metaObj, ['workspaceId', 'workspace']),
  };
}

/** 构造 depth=0 的根 ENTRY 结构化轨迹步骤（附带精简 entry 模板）。 */
export function buildEntryStep(input: {
  readonly seq: number;                                                  /** 步骤序号 */
  readonly rootEntry: BusRootEntryHolder;                                /** 根 ENTRY 载体 */
  readonly fallbackMeta: ReturnType<typeof extractEntryFallbackMeta>;    /** 会话补充元数据 */
}): StructuredTraceStep {
  const { entry, spanId, time } = input.rootEntry;
  const pick = (v: unknown, fb: string): string => recordUtils.readNonEmptyText({ value: v, fallback: fb });
  let message = '';
  if (typeof entry.message === 'string') {
    message = sanitizeTraceText({ text: entry.message, maxChars: MAX_TRACE_PREVIEW_CHARS });
  }
  const botId = pick(entry.botId, input.fallbackMeta.botId);
  const model = pick(entry.model, input.fallbackMeta.model);
  const workspaceId = pick(entry.workspaceId, input.fallbackMeta.workspaceId);
  return {
    seq: input.seq, spanId, parentSpanId: '', depth: 0, time, kind: 'ENTRY',
    from: pick(entry.channel, 'ch_web_api'), target: entry.api,
    source: pick(entry.location, 'plugins/ch_web_api/HttpCore.ts:0'),
    reason: `入口受理：${entry.api}`, summary: message,
    template: { type: 'entry', api: entry.api, message, botId, model, workspaceId },
  };
}

/** 提取 session/change 事件的精简 state_change 模板。 */
function buildStateChangeTemplate(payload: unknown): TraceStateChangeTemplate | undefined {
  if (!recordUtils.isPlainObject(payload) || !recordUtils.isPlainObject(payload.session)) return undefined;
  if (!recordUtils.isPlainObject(payload.session.row)) return undefined;
  const rowObj = payload.session.row;
  const steps = typeof rowObj.steps === 'number' && Number.isFinite(rowObj.steps) ? rowObj.steps : 0;
  return {
    type: 'state_change', fromState: str(payload, ['prevState']), toState: str(rowObj, ['state']),
    steps, model: str(rowObj, ['model']),
  };
}

/** 提取 `session/new-message` 事件的精简 `message` 模板（纯工具调用消息自动提炼工具名列表）。 */
function buildMessageTemplate(payload: unknown): TraceMessageTemplate | undefined {
  if (!recordUtils.isPlainObject(payload) || !recordUtils.isPlainObject(payload.message)) return undefined;
  const msgObj = payload.message;
  const role = str(msgObj, ['role']);
  let preview = sanitizeTraceText({ text: str(msgObj, ['text']), maxChars: MAX_TRACE_PREVIEW_CHARS });
  if (preview.length > 0 || !Array.isArray(msgObj.toolCalls) || msgObj.toolCalls.length === 0) {
    return { type: 'message', role, preview };
  }
  const callNames: string[] = [];
  for (const tc of msgObj.toolCalls) {
    if (recordUtils.isPlainObject(tc) && typeof tc.name === 'string') callNames.push(tc.name);
  }
  if (callNames.length > 0) preview = `调用工具：${callNames.join(', ')}`;
  return { type: 'message', role, preview };
}

/** 提取 tools.execute 调用的精简 tool_exec 模板。 */
function buildToolExecTemplate(record: BusTraceRecord): TraceToolExecTemplate | undefined {
  const inputObj = record.args?.[0];
  if (!recordUtils.isPlainObject(inputObj) || !recordUtils.isPlainObject(inputObj.call)) return undefined;
  const callObj = inputObj.call;
  let argsJson = '{}';
  try { argsJson = JSON.stringify(callObj.arguments); } catch { /* 保持空对象兜底 */ }
  let isError = typeof record.error === 'string' && record.error.length > 0;
  let resultRaw = typeof record.error === 'string' ? record.error : '';
  if (recordUtils.isPlainObject(record.result)) {
    if (record.result.isError === true) isError = true;
    if (typeof record.result.text === 'string') resultRaw = record.result.text;
  }
  return {
    type: 'tool_exec', toolName: str(callObj, ['name']),
    argsPreview: sanitizeTraceText({ text: argsJson, maxChars: MAX_TRACE_PREVIEW_CHARS }),
    resultPreview: sanitizeTraceText({ text: resultRaw, maxChars: MAX_TRACE_PREVIEW_CHARS }),
    isError,
  };
}

/** 提取 `bots.组装机器人提示词` 监听响应的精简 `prompt_inject` 模板。 */
function buildPromptInjectTemplate(payload: unknown): TracePromptInjectTemplate | undefined {
  if (!recordUtils.isPlainObject(payload) || !recordUtils.isPlainObject(payload.promptTrace)) return undefined;
  const traceObj = payload.promptTrace;
  const promptDir = recordUtils.readNonEmptyText({ value: traceObj.promptDir, fallback: 'prompts/' });
  const segments: PromptSegmentRecord[] = [];
  for (const rawSeg of Array.isArray(traceObj.segments) ? traceObj.segments : []) {
    if (!recordUtils.isPlainObject(rawSeg)) continue;
    if (
      typeof rawSeg.order !== 'number' || typeof rawSeg.name !== 'string'
      || typeof rawSeg.path !== 'string' || typeof rawSeg.chars !== 'number'
    ) continue;
    segments.push({
      order: rawSeg.order, name: rawSeg.name, chars: rawSeg.chars,
      path: sanitizeTraceText({ text: rawSeg.path, maxChars: MAX_TRACE_PREVIEW_CHARS }),
    });
  }
  return { type: 'prompt_inject', promptDir, segments };
}

/** 按总线记录类别与目标匹配并构造对应的精简预设模板对象（支持 6 类常见轨迹卡片）。 */
function resolveStepTemplate(record: BusTraceRecord): TraceStepTemplate | undefined {
  if (record.kind === 'EMIT' && record.member === 'session/change') return buildStateChangeTemplate(record.payload);
  if (record.kind === 'EMIT' && record.member === 'session/new-message') return buildMessageTemplate(record.payload);
  if (record.kind === 'CALL' && record.plugin === 'tools') {
    if (record.member === 'listForKind' && record.error === undefined && Array.isArray(record.result)) {
      const toolNames = record.result
        .filter((it): it is { readonly name: string } => {
          return recordUtils.isPlainObject(it) && typeof it.name === 'string' && it.name.length > 0;
        })
        .map((it) => it.name);
      return { type: 'tools_list', count: toolNames.length, tools: toolNames };
    }
    if (record.member === 'execute') return buildToolExecTemplate(record);
  }
  if (
    record.kind === 'HANDLE' && record.event === 'session/before-model' && record.from === 'bots'
    && (record.member === '组装机器人提示词' || record.member === 'injectBotPrompt')
  ) {
    return buildPromptInjectTemplate(record.payload);
  }
  if (record.kind === 'EMIT' && record.member === 'session/call-model' && recordUtils.isPlainObject(record.payload)) {
    const messageCount = Array.isArray(record.payload.messages) ? record.payload.messages.length : 0;
    return { type: 'model_call', model: str(record.payload, ['model']), messageCount };
  }
  return undefined;
}

/** 推导当前总线记录在结构化轨迹中的规范目标名称（target）。 */
function resolveStepTarget(record: BusTraceRecord): string {
  if (record.kind === 'CALL' || record.kind === 'READ') return `${record.plugin ?? ''}.${record.member ?? ''}`;
  if (record.kind === 'EMIT') return record.member ?? '';
  if (record.kind === 'HANDLE') return `${record.from ?? ''}.${record.member ?? ''}`;
  return record.member ?? record.plugin ?? record.kind;
}

/** 将单条 BusTraceRecord 转换为支持 N 层树与精简模板的 StructuredTraceStep。 */
export function buildTraceStep(input: {
  readonly seq: number;               /** 单会话递增步骤序号 */
  readonly record: BusTraceRecord;    /** 总线日志记录 */
}): StructuredTraceStep {
  const { record, seq } = input;
  const spanId = record.spanId || `sp_seq_${String(seq)}`;
  let depth = 0;
  if (typeof record.depth === 'number' && Number.isFinite(record.depth) && record.depth >= 0) depth = record.depth;
  let reason = '';
  if (record.reason) reason = sanitizeTraceText({ text: record.reason, maxChars: MAX_TRACE_PREVIEW_CHARS });
  const durationMs = record.durationMs ? `${record.durationMs}ms` : undefined;
  let summary: string | undefined;
  if (record.summary) summary = sanitizeTraceText({ text: record.summary, maxChars: MAX_TRACE_PREVIEW_CHARS });
  return {
    seq, spanId, parentSpanId: record.parentSpanId ?? '', depth, time: record.time ?? '',
    kind: record.kind, from: record.from ?? '', target: resolveStepTarget(record),
    source: record.location ?? '', reason, durationMs, summary,
    payloadRef: parsePayloadRefFromLine(record.line), template: resolveStepTemplate(record),
  };
}

/** 仅读取日志文件尾部指定字节窗口并按行切分，防止超大日志文件占满内存。 */
export async function readLogFileTailLines({ filePath, maxBytes }: {
  filePath: string;    /** 文件路径 */
  maxBytes: number;    /** 最大读取字节数 */
}): Promise<string[]> {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size <= 0) return [];
    const readBytes = Math.min(stat.size, maxBytes);
    const offset = stat.size - readBytes;
    const buffer = Buffer.allocUnsafe(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes) {
      const chunk = await handle.read(buffer, totalRead, readBytes - totalRead, offset + totalRead);
      if (chunk.bytesRead <= 0) break;
      totalRead += chunk.bytesRead;
    }
    let rawText = buffer.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) rawText = rawText.slice(firstNewline + 1);
    }
    const splitLines = rawText.split(/\r?\n/u);
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === '') splitLines.pop();
    return splitLines;
  } finally {
    await handle.close();
  }
}

/** 异步读取指定会话 .trace.jsonl 文件尾部最多 maxSteps 条结构化步骤（文件缺失返回 []）。 */
export async function readTailSteps(input: {
  readonly filePath: string;    /** trace.jsonl 文件完整路径 */
  readonly maxSteps: number;    /** 尾部保留最大条数 */
}): Promise<StructuredTraceStep[]> {
  if (input.filePath.length === 0) return [];
  let lines: string[];
  try {
    lines = await readLogFileTailLines({ filePath: input.filePath, maxBytes: 4 * 1024 * 1024 });
  } catch { return []; }
  const steps: StructuredTraceStep[] = [];
  for (const line of lines.slice(-input.maxSteps)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (recordUtils.isPlainObject(parsed) && typeof parsed.spanId === 'string' && typeof parsed.seq === 'number') {
        steps.push(parsed as unknown as StructuredTraceStep);
      }
    } catch { /* 忽略并发追加或截断导致的残缺行 */ }
  }
  return steps;
}
