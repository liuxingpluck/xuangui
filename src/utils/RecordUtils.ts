/**
 * 积木 AI 通用对象、字符串、数组、20 位时间 ID、文本脱敏与错误摘要底层工具集（全仓共享原语真源，v0.8.106）：
 * 1. 核心职责：集中维护 20 位时间单调 ID、合法会话编号正则、单行截断、密钥脱敏、去重标识列表、
 *    思考强度归一化、JSON Schema 紧凑构造器及同步/异步执行统一观察包装；
 * 2. 架构边界：纯内存与正则原语，零文件系统、零 Bus、零插件耦合，可被任意骨架与插件安全导入；
 * 3. 核心导出：`generateId20`、`scrubSecretText`、`isPlainObject`、`readStringField`、`observeExecution` 等。
 */
import type { ThinkingEffort } from '../types/SessionTypes.ts';


// ======================================= 0. 共享类型、正则常量与思考强度权重表 =======================================

/** 非默认思考强度档位联合类型。 */
export type NonDefaultThinkingEffort = Exclude<ThinkingEffort, 'default'>;
/** 防止原型链污染的保留键名集合、20 位编号与合法会话编号正则。 */
export const RESERVED_PROTO_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
export const ID20_RE = /^\d{20}$/u;
export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/u;
/** 允许的模型思考强度档位常量列表与非默认升序白名单。 */
export const THINKING_EFFORT_VALUES = [
  'default', 'none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
] as const;
export const ORDERED_THINKING_LEVELS = [
  'none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
] as const;

const THINKING_LEVEL_RANK = new Map<NonDefaultThinkingEffort, number>([
  ['none', 0], ['off', 0], ['low', 1], ['medium', 2],
  ['high', 3], ['xhigh', 4], ['max', 5], ['ultra', 6],
]);
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;
const SK_KEY_RE = /\bsk-[A-Za-z0-9._-]{6,}\b/gu;
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\s,"'@]+)@/gu;
const INLINE_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app_secret|appSecret|encrypt_key|encryptKey|api_key|apiKey|token|secret)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);
let lastIssuedId20 = 0n;


// ======================================= 1. 20 位单调编号与文本脱敏/截断原语 =======================================

/** 生成 20 位按时间有序的唯一编号（17 位本地毫秒时间戳 + 3 位毫秒内单调尾号）。 */
export function generateId20(now: Date = new Date()): string {
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  const stamp = `${String(now.getFullYear())}${p2(now.getMonth() + 1)}${p2(now.getDate())}`
    + `${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}${ms}000`;
  let candidate = BigInt(stamp);
  if (candidate <= lastIssuedId20) candidate = lastIssuedId20 + 1n;
  lastIssuedId20 = candidate;
  return candidate.toString().padStart(20, '0');
}

/** 折叠连续空白与换行为单行文本，超出最大字符数时截断并追加中文省略号（…）。 */
export function clipSingleLine(input: {
  readonly text: string;        /** 待折叠裁剪的原始文本 */
  readonly maxChars: number;    /** 最大保留字符数 */
}): string {
  const flat = input.text.replace(/\s+/gu, ' ').trim();
  return flat.length <= input.maxChars ? flat : `${flat.slice(0, input.maxChars)}…`;
}

/** 统一擦除文本中的显式密钥、Bearer 令牌、sk-* 密钥、URL 凭据与行内敏感键值赋值。 */
export function scrubSecretText(input: {
  readonly text: string;                        /** 待脱敏原始文本 */
  readonly extraSecrets?: readonly string[];    /** 可选显式已知密钥列表 */
}): string {
  if (input.text.length === 0) return '';
  let sanitized = input.text;
  for (const secret of input.extraSecrets ?? []) {
    if (secret.length > 0) sanitized = sanitized.replaceAll(secret, '***');
  }
  return sanitized
    .replace(/([?&](?:code|token|ticket)=)[^&#\s]*/giu, '$1***')
    .replace(/(\/api\/ear\/audio\/)[^/?\s]+/gu, '$1***')
    .replace(BEARER_TOKEN_RE, '$1 ***').replace(SK_KEY_RE, 'sk-***')
    .replace(URL_USERINFO_RE, '$1***@').replace(INLINE_SECRET_KV_RE, '$1***');
}


// ======================================= 2. 对象字段、字符串列表与去重标识规整工具 =======================================

/** 判断未知值是否为普通键值对象（排除 null 与数组）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全将未知值规整为普通键值对象（非对象返回空对象）。 */
export function toPlainObject(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

/** 安全读取字符串字段（支持多别名兼容蛇形与驼峰，未命中返回空串）。 */
export function readStringField(input: {
  readonly record: Record<string, unknown>;    /** 目标记录对象 */
  readonly keys: readonly string[];            /** 候选键名列表 */
}): string {
  for (const key of input.keys) {
    const rawValue = input.record[key];
    if (typeof rawValue === 'string' && rawValue.trim().length > 0) return rawValue.trim();
  }
  return '';
}

/** 读取非空裁剪字符串（非字符串或全空白时返回可选兜底串，默认空串）。 */
export function readNonEmptyText(input: {
  readonly value: unknown;       /** 待提取原始值 */
  readonly fallback?: string;    /** 可选兜底字符串 */
}): string {
  if (typeof input.value === 'string' && input.value.trim().length > 0) return input.value.trim();
  return input.fallback ?? '';
}

/** 按候选键名从记录对象读取非空字符串，未命中或为空串时返回可选兜底文本。 */
export function readTextWithFallback(input: {
  readonly record: Record<string, unknown>;    /** 目标记录对象 */
  readonly keys: readonly string[];            /** 候选键名列表 */
  readonly fallback?: string;                  /** 可选兜底文本 */
}): string {
  return readStringField({ record: input.record, keys: input.keys }) || (input.fallback ?? '');
}

/** 从对象记录安全读取可选字符串字段（默认裁剪空白并过滤空串）。 */
export function readOptionalText(input: {
  readonly record: Record<string, unknown>;    /** 记录对象 */
  readonly key: string;                        /** 字段键名 */
  readonly allowEmpty?: boolean;               /** 是否保留空串 */
  readonly trim?: boolean;                     /** 是否裁剪首尾空白 */
}): string | undefined {
  const raw = input.record[input.key];
  if (typeof raw !== 'string') return undefined;
  if (input.allowEmpty === true) return input.trim === true ? raw.trim() : raw;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return input.trim === false ? raw : trimmed;
}

/** 从未知数组字段中提取非空字符串列表（忽略非字符串或空白项）。 */
export function readStringList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

/** 将未知列表规整为去重保序的非空字符串数组，并可追加必含标识项。 */
export function 规整去重标识列表(input: {
  readonly rawList: unknown;                 /** 原始待规整列表 */
  readonly ensureIds?: readonly string[];    /** 可选必含标识数组 */
}): string[] {
  const merged = [...readStringList(input.rawList), ...readStringList(input.ensureIds)];
  return [...new Set(merged)];
}

/** 规整模型思考强度白名单（支持 default 及 none/off/low/medium/high/xhigh/max/ultra）。 */
export function normalizeThinkingEffort(input: {
  readonly value: unknown;               /** 待校验原始值 */
  readonly fallback?: ThinkingEffort;    /** 非法或为空时的兜底档位 */
  readonly allowDefault?: boolean;       /** 是否允许返回 default */
}): ThinkingEffort {
  const fallback: ThinkingEffort = input.fallback ?? 'default';
  if (typeof input.value !== 'string') return fallback;
  const clean = input.value.trim().toLowerCase();
  if (clean.length === 0 || (clean === 'default' && input.allowDefault === false)) return fallback;
  return THINKING_EFFORT_VALUES.find((c) => c === clean) ?? fallback;
}

/** 将未知思考档位列表按白名单过滤、去重并按强弱升序排列（忽略 default 与非法取值）。 */
export function normalizeThinkingLevelList(rawLevels: unknown): NonDefaultThinkingEffort[] {
  if (!Array.isArray(rawLevels)) return [];
  const seen = new Set<NonDefaultThinkingEffort>();
  for (const item of rawLevels) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase() as NonDefaultThinkingEffort;
    if (THINKING_LEVEL_RANK.has(clean)) seen.add(clean);
  }
  return [...seen].sort((l, r) => (THINKING_LEVEL_RANK.get(l) ?? 0) - (THINKING_LEVEL_RANK.get(r) ?? 0));
}

/** 计算支持档位清单的默认思考强度（锁定最高档之下的第二档 / 次高档）。 */
export function computeSecondHighestThinkingLevel(input: {
  readonly levels: readonly string[];    /** 经白名单过滤去重后的思考档位数组 */
}): NonDefaultThinkingEffort | '' {
  if (!isPlainObject(input)) return '';
  const levels = normalizeThinkingLevelList(input.levels);
  if (levels.length === 0) return '';
  if (levels.length === 1) return levels[0];
  if (levels.length === 2 && (levels[0] === 'none' || levels[0] === 'off')) return levels[1];
  return levels[levels.length - 2];
}


// ======================================= 3. 异常摘要提取与同步/异步执行观察包装 =======================================

/** 有界写入 Map，超上限时按插入顺序淘汰最旧键。 */
export function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (typeof oldest === 'string') map.delete(oldest);
  }
}

/** 从未知异常对象中提取可读错误描述文本。 */
export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 生成紧凑字符串属性 JSON Schema（可选枚举值列表）。 */
export function pStr(description: string, enumValues?: readonly string[]): Record<string, unknown> {
  if (enumValues !== undefined) return { type: 'string', description, enum: [...enumValues] };
  return { type: 'string', description };
}

/** 生成紧凑数值/整数属性 JSON Schema。 */
export function pNum(description: string, integer = false): Record<string, unknown> {
  return { type: integer ? 'integer' : 'number', description };
}

/** 生成紧凑布尔属性 JSON Schema。 */
export function pBool(description: string): Record<string, unknown> { return { type: 'boolean', description }; }

/** 生成紧凑数组属性 JSON Schema（默认元素为 string）。 */
export function pArr(
  description: string, items: Record<string, unknown> = { type: 'string' },
): Record<string, unknown> { return { type: 'array', description, items }; }

/** 生成紧凑对象根 JSON Schema（自动附加 required 字段，兼容 OpenAI/Anthropic 工具规范）。 */
export function objSchema(
  properties: Record<string, Record<string, unknown>>, required?: readonly string[],
): Record<string, unknown> {
  const base: Record<string, unknown> = { type: 'object', properties };
  if (required !== undefined && required.length > 0) base.required = [...required];
  return base;
}

/** 剥离宿主残留代理环境变量后，按配置注入专属 HTTP(S) 代理或 `AGY_DIRECT_PROXY=1`。 */
export function buildProxyChildEnv(proxyUrl: string | undefined, directWhenUnset = false): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...process.env };
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'AGY_DIRECT_PROXY'];
  for (const k of keys) delete nextEnv[k];
  if (proxyUrl !== undefined) {
    nextEnv.HTTP_PROXY = proxyUrl;
    nextEnv.HTTPS_PROXY = proxyUrl;
    nextEnv.NO_PROXY = 'localhost,127.0.0.1';
  } else if (directWhenUnset) {
    nextEnv.AGY_DIRECT_PROXY = '1';
  }
  return nextEnv;
}

/** 统一观察同步或 PromiseLike 异步执行结果并回调结束钩子，原样透传返回值与异常。 */
export function observeExecution<T>(input: {
  readonly runner: () => T;                                       /** 待执行动作回调 */
  readonly onDone: (result?: unknown, error?: string) => void;    /** 结束观察钩子 */
}): T {
  try {
    const raw = input.runner();
    const isAsync = raw !== null && (typeof raw === 'object' || typeof raw === 'function')
      && typeof Reflect.get(raw, 'then') === 'function';
    if (!isAsync) { input.onDone(raw); return raw; }
    const promiseLike = raw as unknown as PromiseLike<unknown>;
    return promiseLike.then(
      (resolved) => { input.onDone(resolved); return resolved; },
      (err: unknown) => { input.onDone(undefined, getErrorMessage(err)); throw err; },
    ) as unknown as T;
  } catch (syncError) {
    input.onDone(undefined, getErrorMessage(syncError));
    throw syncError;
  }
}


/** 扫描文本中首个平衡 JSON 对象的闭合右大括号下标（未找到返回 -1）。 */
function findBalancedObjectEnd(text: string, startBrace: number): number {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = startBrace; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr && escaped) { escaped = false; continue; }
    if (inStr && ch === '\\') { escaped = true; continue; }
    if (inStr && ch === '"') { inStr = false; continue; }
    if (inStr) continue;
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { depth += 1; continue; }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 从模型输出剥离 Markdown 代码围栏并提取首个平衡 JSON 对象（失败返回 undefined）。 */
export function extractJsonObject(rawText: string, allowGreedySpan: boolean): Record<string, unknown> | undefined {
  const cleaned = (typeof rawText === 'string' ? rawText : '')
    .trim().replace(/^```json\s*/iu, '').replace(/^```\s*/iu, '').replace(/\s*```$/iu, '').trim();
  const first = cleaned.indexOf('{');
  if (first < 0) return undefined;
  const spans: string[] = [];
  if (allowGreedySpan) {
    const last = cleaned.lastIndexOf('}');
    if (last > first) spans.push(cleaned.slice(first, last + 1));
  }
  const balancedEnd = findBalancedObjectEnd(cleaned, first);
  if (balancedEnd > first) spans.push(cleaned.slice(first, balancedEnd + 1));
  for (const cand of spans) {
    try { return toPlainObject(JSON.parse(cand) as unknown); } catch { continue; }
  }
  return undefined;
}
