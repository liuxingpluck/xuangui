/**
 * 积木 AI 前端底层 HTTP 传输、鉴权令牌管理与安全字段规整公共底座。
 * 1. 核心职责：管理桌面/手机双端 Bearer 令牌读写、请求头注入、30 秒超时中止、HTTP 401 广播与竖线日志记录。
 * 2. 辅助能力：提供 `buildQueryPath`、`pickDefined` 及安全类型收敛函数（`asRec`/`asStr`/`asTrim`/`asNum`/`asStrArr`）。
 * 3. 调用与协作：由 `web/core/ApiClient.ts` 统一复用，并与 `web/core/Logger.ts` 联动完成带鉴权日志落盘。
 */
import * as commonUtils from '../utils/CommonUtils.ts';
import * as logger from './Logger.ts';

//==========================================================
// 令牌存储键常量与 401 监听器集合
//==========================================================

/** 桌面端持久化 Bearer 令牌的 localStorage 键名。 */
const TOKEN_KEY = 'jimubots.web.token';

/** 手机端持久化 Bearer 令牌的 localStorage 键名（导出供移动端登录页复用）。 */
export const MOBILE_TOKEN_STORAGE_KEY = 'jimubots.mobile.authToken';

/** 仅限当前浏览器标签页有效的临时令牌 sessionStorage 键名。 */
const SESSION_TOKEN_KEY = 'jimubots.web.sessionToken';

/** 默认单次 HTTP 请求超时上限（毫秒）。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 全局 HTTP 401 未授权事件订阅回调集合。 */
const unauthorizedListeners = new Set<() => void>();

//==========================================================
// 路由识别、接口异常类与 Bearer 令牌存取
//==========================================================

/** 判断当前浏览器是否运行在 `/m/` 手机端路径。 */
function isMobileRoute(): boolean {
  return typeof window !== 'undefined' && /(?:^|\/)m(?:\/|$)/u.test(window.location.pathname);
}

/** 从浏览器地址栏静默抹除一次性 `?token=` 查询参数，避免明文长期滞留历史记录。 */
function stripQueryTokenFromUrl(): void {
  try {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('token');
    window.history?.replaceState?.(null, '', cleanUrl.toString());
  } catch {
    return;
  }
}

/** 前端接口调用异常类（携带后端 HTTP 状态码与可读错误文案）。 */
export class WebApiError extends Error {
  readonly statusCode: number;

  /** 构造前端接口异常实例。 */
  constructor(input: { readonly statusCode: number; readonly message: string }) {
    super(input.message);
    this.name = 'WebApiError';
    this.statusCode = input.statusCode;
  }
}

/**
 * 读取本地缓存的远端访问 Bearer 令牌（同时支持 URL `?token=` 一次性导入）。
 * 调用方：requestJson 与 Logger 鉴权回调。
 * @returns 已保存的 Bearer 令牌字符串；无令牌时返回空串。
 */
export function getSavedAuthToken(): string {
  // 1. 非浏览器环境直接返回空令牌
  if (typeof window === 'undefined') return '';


  // 2. 优先检测地址栏一次性 ?token= 参数，持久化后立即抹除 URL 敏感查询串
  try {
    const queryToken = new URLSearchParams(window.location.search).get('token')?.trim() ?? '';
    if (queryToken.length > 0) {
      commonUtils.writeStorageString({ key: TOKEN_KEY, value: queryToken });
      stripQueryTokenFromUrl();
      return queryToken;
    }
  } catch {
    return '';
  }


  // 3. 按当前端路由优先读取主存储键，再回退另一端缓存与标签页临时令牌
  try {
    const primary = isMobileRoute() ? MOBILE_TOKEN_STORAGE_KEY : TOKEN_KEY;
    const fallback = isMobileRoute() ? TOKEN_KEY : MOBILE_TOKEN_STORAGE_KEY;
    const persisted = commonUtils.readStorageString({ key: primary }).trim()
      || commonUtils.readStorageString({ key: fallback }).trim();
    if (persisted.length > 0) return persisted;
    return window.sessionStorage?.getItem(SESSION_TOKEN_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

/**
 * 保存或清除本地 Bearer 访问令牌（支持持久记住登录或仅当前标签页有效）。
 * 调用方：PcAuthGate、Mobile 登录页及登出流程。
 * @param input 令牌原文与是否持久化标志。
 */
export function saveAuthToken(input: { readonly token: string; readonly remember?: boolean }): void {
  // 1. 归一化令牌并构造 sessionStorage 安全写入器
  const clean = input.token.trim();
  const targetKey = isMobileRoute() ? MOBILE_TOKEN_STORAGE_KEY : TOKEN_KEY;
  const setSession = (val: string | null): void => {
    try {
      if (val === null) window.sessionStorage?.removeItem(SESSION_TOKEN_KEY);
      else window.sessionStorage?.setItem(SESSION_TOKEN_KEY, val);
    } catch {
      return;
    }
  };


  // 2. 空令牌表示登出：一并清空桌面/手机持久化键与临时会话令牌
  if (clean.length === 0) {
    commonUtils.removeStorageKey({ key: TOKEN_KEY });
    commonUtils.removeStorageKey({ key: MOBILE_TOKEN_STORAGE_KEY });
    setSession(null);
    return;
  }


  // 3. 按 remember 偏好写入 sessionStorage 或 localStorage
  if (input.remember === false) {
    commonUtils.removeStorageKey({ key: targetKey });
    setSession(clean);
    return;
  }
  setSession(null);
  commonUtils.writeStorageString({ key: targetKey, value: clean });
}

/** 订阅 HTTP 401 未授权事件（供顶层登录门禁弹出或切换鉴权状态使用）。 */
export function onUnauthorized(input: { readonly listener: () => void }): () => void {
  unauthorizedListeners.add(input.listener);
  return () => { unauthorizedListeners.delete(input.listener); };
}

// 启动阶段将令牌读取器注入日志引擎，保证 /api/client-logs 上报自动携带鉴权头
logger.configureLoggerAuth({ getToken: getSavedAuthToken });

//==========================================================
// 统一 JSON HTTP 请求执行器
//==========================================================

/**
 * 统一执行 JSON HTTP 请求，自动处理鉴权头、超时中止、401 广播与 [HTTP]/[ERROR] 竖线日志。
 * 调用方：web/core/ApiClient.ts 内全部业务接口封装函数。
 * @param input 请求路径、方法、可选请求体、原因说明与超时配置。
 * @returns 解析后的后端 JSON 响应对象。
 */
export async function requestJson<T>(input: {
  readonly path: string;                /** 相对后端路由地址 */
  readonly method?: string;             /** HTTP 方法（默认 GET） */
  readonly body?: unknown;              /** 可选 JSON 请求体对象 */
  readonly reason: string;              /** 业务调用原因中文说明 */
  readonly silent?: boolean;            /** 是否静默本次 HTTP 日志输出 */
  readonly suppressAuthEvent?: boolean; /** 是否抑制 401 全局未鉴权通知 */
  readonly timeoutMs?: number;          /** 可选请求超时毫秒数 */
}): Promise<T> {
  // 1. 解析反代路径、超时上限并装配请求头（含端标记与 Bearer 鉴权）
  const apiPath = logger.resolveApiRequestPath(input.path);
  const method = input.method ?? 'GET';
  const hasCustomTimeout = input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0;
  const timeoutLimit = hasCustomTimeout ? input.timeoutMs : REQUEST_TIMEOUT_MS;
  const headers = new Headers({ 'x-jimubots-ui': '1' });
  if (isMobileRoute()) headers.set('x-jimubots-mobile', '1');
  if (input.body !== undefined) headers.set('content-type', 'application/json');
  const token = getSavedAuthToken();
  if (token.length > 0) headers.set('authorization', `Bearer ${token}`);


  // 2. 构造 AbortController 超时控制器与 fetch 初始化参数
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutLimit);
  const init: RequestInit = { method, headers, signal: controller.signal };
  if (input.body !== undefined) init.body = JSON.stringify(input.body);


  // 3. 发起网络请求并按成功/失败分支记录日志、广播 401 或抛出 WebApiError
  const startedAt = performance.now();
  try {
    const response = await fetch(apiPath, init);
    const elapsedMs = Math.round(performance.now() - startedAt);
    if (response.ok) {
      if (input.silent !== true) {
        logger.logLine({
          tag: 'HTTP', from: 'ApiClient', target: `${method} ${input.path}`,
          reason: input.reason, detail: `${String(response.status)} (${String(elapsedMs)}ms)`,
        });
      }
      return (await response.json()) as T;
    }
    const parsedErr = (await response.json().catch(() => ({}))) as { readonly error?: string };
    const errText = parsedErr.error?.trim() || `请求失败（HTTP ${String(response.status)}）`;
    if (response.status === 401 && input.suppressAuthEvent !== true) {
      unauthorizedListeners.forEach((listener) => listener());
    }
    logger.logLine({
      tag: 'ERROR', from: 'ApiClient', target: `${method} ${input.path}`,
      reason: input.reason, detail: `status=${String(response.status)} ${errText}`,
    });
    throw new WebApiError({ statusCode: response.status, message: errText });
  } catch (err: unknown) {
    if (err instanceof WebApiError) throw err;
    if (controller.signal.aborted) {
      const timeoutMsg = `请求超时（>${String(Math.round(REQUEST_TIMEOUT_MS / 1000))}s）`;
      logger.logLine({
        tag: 'ERROR', from: 'ApiClient', target: `${method} ${input.path}`, reason: input.reason, detail: timeoutMsg,
      });
      throw new WebApiError({ statusCode: 408, message: timeoutMsg });
    }
    throw err;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

//==========================================================
// 查询串拼装与后端响应字段安全规整工具
//==========================================================

/** 拼装可选查询参数的相对路径字符串。 */
export function buildQueryPath(base: string, pairs: readonly [string, string | undefined][]): string {
  const params = new URLSearchParams();
  for (const [k, v] of pairs) {
    if (v !== undefined && v.length > 0) params.set(k, v);
  }
  const qs = params.toString();
  return qs.length > 0 ? `${base}?${qs}` : base;
}

/** 从对象中挑选已定义字段构造局部 PATCH/POST 请求体。 */
export function pickDefined(src: object, keys: readonly string[]): Record<string, unknown> {
  const rec = src as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (rec[k] !== undefined) out[k] = rec[k];
  }
  return out;
}

/** 安全将未知值转为普通键值字典（非对象返回空对象）。 */
export function asRec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/** 安全读取字符串字段（非字符串返回回退值）。 */
export function asStr(v: unknown, fb = ''): string {
  return typeof v === 'string' ? v : fb;
}

/** 安全读取裁剪后的非空字符串字段（为空或非字符串返回回退值）。 */
export function asTrim(v: unknown, fb = ''): string {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : fb;
}

/** 安全读取有限数值字段（非有限数字返回回退值）。 */
export function asNum(v: unknown, fb = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fb;
}

/** 安全读取并去重字符串数组（过滤空白与非字符串项）。 */
export function asStrArr(v: unknown): readonly string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}
