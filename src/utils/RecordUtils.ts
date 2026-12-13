/**
 * 积木 AI 通用对象、字符串、数组、20 位时间 ID、文本脱敏与错误摘要底层工具集（全仓共享原语真源，v0.8.106）：
 * 1. 核心职责：集中维护 20 位时间单调 ID、合法会话编号正则、单行截断、密钥脱敏、去重标识列表、
 *    思考强度归一化、JSON Schema 紧凑构造器及同步/异步执行统一观察包装；
 * 2. 架构边界：纯内存与正则原语，零文件系统、零 Bus、零插件耦合，可被任意骨架与插件安全导入；
 * 3. 核心导出：`generateId20`、`scrubSecretText`、`isPlainObject`、`readStringField`、`observeExecution` 等。
 */

//==========================================================
//  0. 共享类型、正则常量与思考强度权重表
//==========================================================
import type { ThinkingEffort } from '../types/SessionTypes.ts';

/** 非默认思考强度档位联合类型。 */
export type NonDefaultThinkingEffort = Exclude<ThinkingEffort, 'default'>;

/** 防止原型链污染的保留键名集合。 */
export const RESERVED_PROTO_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

/** 20 位纯数字时间有序编号校验正则（全仓唯一真源）。 */
export const ID20_RE = /^\d{20}$/u;

/** 合法会话编号安全白名单正则（6-64 位字母/数字/下划线/短横线，统一拦截路径穿越与短词误匹配）。 */
export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/u;

/** 允许的模型思考强度档位有序常量列表（缺省为 default）。 */
export const THINKING_EFFORT_VALUES = [
  'default', 'none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
] as const;

/** 支持按序排列的非默认思考强度档位升序白名单（用于过滤去重与次高档推导）。 */
export const ORDERED_THINKING_LEVELS = [
  'none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
] as const;

/** 非默认思考强度档位升序权重映射表（none 与 off 同属最低关闭档）。 */
const THINKING_LEVEL_RANK = new Map<NonDefaultThinkingEffort, number>([
  ['none', 0], ['off', 0], ['low', 1], ['medium', 2],
  ['high', 3], ['xhigh', 4], ['max', 5], ['ultra', 6],
]);

/** 匹配行内 Bearer 令牌凭据正则。 */
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配 OpenAI 等上游 sk-* 密钥正则。 */
const SK_KEY_RE = /\bsk-[A-Za-z0-9._-]{6,}\b/gu;

/** 匹配 URL 中 scheme://userinfo@ 的凭据片段（不跨越路径、查询或锚点分隔符）。 */
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\s,"'@]+)@/gu;

/** 匹配文本中内联敏感键值赋值片段（如 app_secret=... / api_key="..." / token: xxx）。 */
const INLINE_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app_secret|appSecret|encrypt_key|encryptKey|api_key|apiKey|token|secret)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/** 进程内最近一次签发的 20 位数字编号（保证同毫秒连续生成严格递增且零碰撞）。 */
let lastIssuedId20 = 0n;

//==========================================================
//  1. 20 位单调编号与文本脱敏/截断原语
//==========================================================

/** 生成 20 位按时间有序的唯一编号（17 位本地毫秒时间戳 + 3 位毫秒内单调尾号）。 */
export function generateId20(now: Date = new Date()): string {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  let candidate = BigInt(`${yyyy}${mm}${dd}${hh}${mi}${ss}${ms}000`);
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
  if (flat.length <= input.maxChars) return flat;
  return `${flat.slice(0, input.maxChars)}…`;
}

/** 统一擦除文本中的显式密钥、Bearer 令牌、sk-* 密钥、URL 凭据与行内敏感键值赋值。 */
export function scrubSecretText(input: {
  readonly text: string;                        /** 待脱敏原始文本 */
  readonly extraSecrets?: readonly string[];    /** 可选显式已知密钥列表 */
}): string {
  // 1. 优先替换调用方显式传入的已知密钥明文
  if (input.text.length === 0) return '';
  let sanitized = input.text;
  for (const secret of input.extraSecrets ?? []) {
    if (secret.length > 0) sanitized = sanitized.replaceAll(secret, '***');
  }


  // 2. 依次擦除 Bearer / sk-* / URL 凭据与行内敏感键值对
  return sanitized
    .replace(BEARER_TOKEN_RE, '$1 ***')
    .replace(SK_KEY_RE, 'sk-***')
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(INLINE_SECRET_KV_RE, '$1***');
}

//==========================================================
//  2. 对象字段、字符串列表与去重标识规整工具
//==========================================================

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
  const val = readStringField({ record: input.record, keys: input.keys });
  if (val.length > 0) return val;
  return input.fallback ?? '';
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
  if (input.allowEmpty === true) {
    return input.trim === true ? raw.trim() : raw;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return input.trim === false ? raw : trimmed;
}

/** 从未知数组字段中提取非空字符串列表（忽略非字符串或空白项）。 */
export function readStringList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const items: string[] = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) items.push(item.trim());
  }
  return items;
}

/** 将未知列表规整为去重保序的非空字符串数组，并可追加必含标识项。 */
export function 规整去重标识列表(input: {
  readonly rawList: unknown;                 /** 原始待规整列表 */
  readonly ensureIds?: readonly string[];    /** 可选必含标识数组 */
}): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const append = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const clean = raw.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  };
  if (Array.isArray(input.rawList)) {
    for (const item of input.rawList) append(item);
  }
  if (input.ensureIds !== undefined) {
    for (const id of input.ensureIds) append(id);
  }
  return result;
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
  if (clean.length === 0) return fallback;
  if (clean === 'default' && input.allowDefault === false) return fallback;
  for (const candidate of THINKING_EFFORT_VALUES) {
    if (clean === candidate) return candidate;
  }
  return fallback;
}

/** 将未知思考档位列表按白名单过滤、去重并按强弱升序排列（忽略 default 与非法取值）。 */
export function normalizeThinkingLevelList(rawLevels: unknown): NonDefaultThinkingEffort[] {
  // 1. 经 O(1) 权重映射表过滤合法档位并去重
  if (!Array.isArray(rawLevels)) return [];
  const seen = new Set<NonDefaultThinkingEffort>();
  for (const item of rawLevels) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase() as NonDefaultThinkingEffort;
    if (THINKING_LEVEL_RANK.has(clean)) seen.add(clean);
  }


  // 2. 按预设强弱权重升序排列返回
  return [...seen].sort((left, right) => {
    const leftVal = THINKING_LEVEL_RANK.get(left) ?? 0;
    const rightVal = THINKING_LEVEL_RANK.get(right) ?? 0;
    return leftVal - rightVal;
  });
}

/** 计算支持档位清单的默认思考强度（锁定最高档之下的第二档 / 次高档）。 */
export function computeSecondHighestThinkingLevel(input: {
  readonly levels: readonly string[];  /** 经白名单过滤去重后的思考档位数组 */
}): NonDefaultThinkingEffort | '' {
  if (!isPlainObject(input)) return '';
  const levels = normalizeThinkingLevelList(input.levels);
  if (levels.length === 0) return '';
  if (levels.length === 1) return levels[0];
  if (levels.length === 2 && (levels[0] === 'none' || levels[0] === 'off')) return levels[1];
  return levels[levels.length - 2];
}

//==========================================================
//  3. 异常摘要提取与同步/异步执行观察包装
//==========================================================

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
export function pBool(description: string): Record<string, unknown> {
  return { type: 'boolean', description };
}

/** 生成紧凑数组属性 JSON Schema（默认元素为 string）。 */
export function pArr(
  description: string,
  items: Record<string, unknown> = { type: 'string' },
): Record<string, unknown> {
  return { type: 'array', description, items };
}

/** 生成紧凑对象根 JSON Schema（自动附加 required 字段，兼容 OpenAI/Anthropic 工具规范）。 */
export function objSchema(
  properties: Record<string, Record<string, unknown>>,
  required?: readonly string[],
): Record<string, unknown> {
  const base: Record<string, unknown> = { type: 'object', properties };
  if (required !== undefined && required.length > 0) base.required = [...required];
  return base;
}

/** 统一观察同步或 PromiseLike 异步执行结果并回调结束钩子，原样透传返回值与异常。 */
export function observeExecution<T>(input: {
  readonly runner: () => T;                                       /** 待执行动作回调 */
  readonly onDone: (result?: unknown, error?: string) => void;    /** 结束观察钩子 */
}): T {
  // 1. 执行业务回调并检测返回值是否为 PromiseLike（异步结果需延后结算）
  try {
    const raw = input.runner();
    const isAsyncResult = raw !== null
      && (typeof raw === 'object' || typeof raw === 'function')
      && typeof Reflect.get(raw, 'then') === 'function';
    if (!isAsyncResult) {
      input.onDone(raw);
      return raw;
    }


    // 2. 挂载成功/失败链式观察回调，并在原样透传异常的同时通知观察钩子
    const promiseLike = raw as unknown as PromiseLike<unknown>;
    const observed = promiseLike.then(
      (resolved) => {
        input.onDone(resolved);
        return resolved;
      },
      (err: unknown) => {
        input.onDone(undefined, getErrorMessage(err));
        throw err;
      },
    );
    return observed as unknown as T;
  } catch (syncError) {
    input.onDone(undefined, getErrorMessage(syncError));
    throw syncError;
  }
}
