/**
 * 积木 AI 前端底层 HTTP 传输、鉴权令牌管理与安全字段规整公共底座。
 * 1. 核心职责：管理桌面/手机双端 Bearer 令牌读写、请求头注入、30 秒超时中止、HTTP 401 广播与竖线日志记录。
 * 2. 辅助能力：提供 `buildQueryPath`、`pickDefined` 及安全类型收敛函数（`asRec`/`asStr`/`asTrim`/`asNum`/`asStrArr`）。
 * 3. 调用与协作：由 `web/core/ApiClient.ts` 统一复用，并与 `web/core/Logger.ts` 联动完成带鉴权日志落盘。
 */
import { io, type Socket } from 'socket.io-client';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as logger from './Logger.ts';


// ======================================= 令牌存储键常量与 401 监听器集合 =======================================

const TOKEN_KEY = 'jimubots.web.token';
const MOBILE_TOKEN_STORAGE_KEY = 'jimubots.mobile.authToken';
const SESSION_TOKEN_KEY = 'jimubots.web.sessionToken';
const REQUEST_TIMEOUT_MS = 30_000;
const unauthorizedListeners = new Set<() => void>();
const authTokenListeners = new Set<() => void>();
let authEpoch = 0;


/** 每次显式切换身份都推进代次，包括使用相同令牌重新登录。 */
export function getAuthEpoch(): number {
  return authEpoch;
}


function notifyAuthTokenChanged(): void {
  authEpoch += 1;
  authTokenListeners.forEach((fn) => fn());
}


// ======================================= 路由识别、接口异常类与 Bearer 令牌存取 =======================================

function isMobileRoute(): boolean {
  return typeof window !== 'undefined' && /(?:^|\/)m(?:\/|$)/u.test(window.location.pathname);
}

function stripQueryTokenFromUrl(): void {
  try {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('token');
    window.history?.replaceState?.(null, '', cleanUrl.toString());
  } catch { /* 忽略非标准 history 环境 */ }
}

/** 前端接口调用异常类（携带后端 HTTP 状态码与可读错误文案）。 */
export class WebApiError extends Error {
  readonly statusCode: number;
  constructor(input: { readonly statusCode: number; readonly message: string }) {
    super(input.message);
    this.name = 'WebApiError';
    this.statusCode = input.statusCode;
  }
}

/** 读取本地缓存的远端访问 Bearer 令牌（同时支持 URL `?token=` 一次性导入）。 */
export function getSavedAuthToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    const queryToken = new URLSearchParams(window.location.search).get('token')?.trim() ?? '';
    if (queryToken) {
      stripQueryTokenFromUrl();
      saveAuthToken({ token: queryToken });
      return queryToken;
    }
    const primary = isMobileRoute() ? MOBILE_TOKEN_STORAGE_KEY : TOKEN_KEY;
    const fallback = isMobileRoute() ? TOKEN_KEY : MOBILE_TOKEN_STORAGE_KEY;
    let temporary = '';
    try {
      temporary = window.sessionStorage?.getItem(SESSION_TOKEN_KEY)?.trim() ?? '';
    } catch { /* 隐私模式下仍可读取可用的持久凭据 */ }
    return temporary || commonUtils.readStorageString({ key: primary }).trim()
      || commonUtils.readStorageString({ key: fallback }).trim();
  } catch { return ''; }
}

/** 保存或清除本地 Bearer 访问令牌（支持持久记住登录或仅当前标签页有效）。 */
export function saveAuthToken(input: { readonly token: string; readonly remember?: boolean }): void {
  const clean = input.token.trim();
  const targetKey = isMobileRoute() ? MOBILE_TOKEN_STORAGE_KEY : TOKEN_KEY;
  const setSession = (val: string | null): void => {
    try {
      if (val === null) window.sessionStorage?.removeItem(SESSION_TOKEN_KEY);
      else window.sessionStorage?.setItem(SESSION_TOKEN_KEY, val);
    } catch { /* 忽略隐私模式限制 */ }
  };
  if (!clean) {
    commonUtils.removeStorageKey({ key: TOKEN_KEY });
    commonUtils.removeStorageKey({ key: MOBILE_TOKEN_STORAGE_KEY });
    setSession(null);
    notifyAuthTokenChanged();
    return;
  }
  if (input.remember === false) {
    commonUtils.removeStorageKey({ key: targetKey });
    setSession(clean);
    notifyAuthTokenChanged();
    return;
  }
  setSession(null);
  commonUtils.writeStorageString({ key: targetKey, value: clean });
  notifyAuthTokenChanged();
}

/** 订阅鉴权令牌变更事件（供共享 Socket.IO 在登录后自动建连或切换令牌后重连）。 */
export function onAuthTokenChanged(listener: () => void): () => void {
  authTokenListeners.add(listener);
  return () => { authTokenListeners.delete(listener); };
}

/** 判断当前上下文是否已具备建立远端 Socket.IO 流的条件（本机回环或已有令牌，防未登录 401 红错）。 */
export function canOpenAuthenticatedStream(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
  return getSavedAuthToken().length > 0;
}

export type RealtimeStatus = 'connecting' | 'connected' | 'reconnecting';
interface TopicSub {
  readonly topic: string;
  readonly events: Readonly<Record<string, (data: unknown) => void>>;
  readonly onStatusChange?: (status: RealtimeStatus) => void;
}
let sharedSocket: Socket | null = null;
const topicSubs = new Set<TopicSub>();
const socketConnectListeners = new Set<(socket: Socket) => void>();
let realtimeStatus: RealtimeStatus = 'connecting';

/** 语音与业务流共用部署根及壳端覆盖地址，只返回源和路径，不传递查询串。 */
export function resolveSocketIoEndpoint(): { readonly origin: string; readonly path: string } {
  const custom: unknown = Reflect.get(window, '__JIMUBOTS_SERVER__');
  let url = new URL(logger.resolveApiRequestPath('./api/socket.io'), window.location.href);
  if (typeof custom === 'string' && /^https?:\/\//iu.test(custom.trim())) {
    url = new URL(custom.trim());
    url.pathname = url.pathname.replace(/\/$/u, '') + '/api/socket.io';
  }
  return { origin: url.origin, path: url.pathname };
}

function setRealtimeStatus(next: RealtimeStatus): void {
  realtimeStatus = next;
  topicSubs.forEach((sub) => sub.onStatusChange?.(next));
}

function attachTopicListeners(sock: Socket, sub: TopicSub): void {
  for (const [ev, fn] of Object.entries(sub.events)) sock.on(ev, fn);
}

function detachTopicListeners(sock: Socket, sub: TopicSub): void {
  for (const [ev, fn] of Object.entries(sub.events)) sock.off(ev, fn);
}

function teardownSharedSocket(): void {
  if (!sharedSocket) return;
  sharedSocket.removeAllListeners();
  sharedSocket.disconnect();
  sharedSocket = null;
}

function createSharedSocket(): Socket | null {
  if (typeof window === 'undefined' || !canOpenAuthenticatedStream()) return null;
  const { origin, path } = resolveSocketIoEndpoint();
  const token = getSavedAuthToken();
  const extraHeaders: Record<string, string> = { 'x-jimubots-ui': '1' };
  if (isMobileRoute()) extraHeaders['x-jimubots-mobile'] = '1';
  if (token) extraHeaders.Authorization = `Bearer ${token}`;
  const sock = io(origin, {
    path, transports: ['polling', 'websocket'], extraHeaders, auth: token ? { token } : {},
  });
  sharedSocket = sock;
  setRealtimeStatus('connecting');
  topicSubs.forEach((sub) => attachTopicListeners(sock, sub));
  sock.on('connect', () => {
    setRealtimeStatus('connected');
    const topics = new Set<string>();
    topicSubs.forEach((sub) => topics.add(sub.topic));
    topics.forEach((t) => sock.emit('sub', t));
    socketConnectListeners.forEach((fn) => fn(sock));
  });
  sock.on('disconnect', () => { setRealtimeStatus('reconnecting'); });
  sock.on('connect_error', () => { setRealtimeStatus('reconnecting'); });
  return sock;
}

function maybeTeardownIdleSocket(): void {
  if (topicSubs.size === 0 && socketConnectListeners.size === 0) teardownSharedSocket();
}

onAuthTokenChanged(() => {
  if (!canOpenAuthenticatedStream() || (topicSubs.size === 0 && socketConnectListeners.size === 0)) {
    teardownSharedSocket();
    return;
  }
  teardownSharedSocket();
  createSharedSocket();
});

/** 获取或按需创建全站唯一共享 Socket.IO 客户端连接。 */
export function getRealtimeSocket(): Socket | null {
  if (sharedSocket) return sharedSocket;
  return createSharedSocket();
}

/** 监听共享 Socket.IO 建连/重连事件（已在线时立即回调一次）。 */
export function onRealtimeSocketConnect(fn: (socket: Socket) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  socketConnectListeners.add(fn);
  const sock = getRealtimeSocket();
  if (sock?.connected) fn(sock);
  return () => {
    socketConnectListeners.delete(fn);
    maybeTeardownIdleSocket();
  };
}

/** 复用单一共享 Socket.IO 连接订阅业务主题事件（零 ?token= 暴露，断线重连自动重订）。 */
export function subscribeSocketTopic(input: {
  readonly topic: string;
  readonly events: Readonly<Record<string, (data: unknown) => void>>;
  readonly onStatusChange?: (status: RealtimeStatus) => void;
}): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const hadSocket = sharedSocket !== null;
  topicSubs.add(input);
  const sock = getRealtimeSocket();
  if (sock) {
    if (hadSocket) attachTopicListeners(sock, input);
    if (sock.connected) {
      input.onStatusChange?.('connected');
      sock.emit('sub', input.topic);
    } else input.onStatusChange?.(realtimeStatus);
  }
  return () => {
    topicSubs.delete(input);
    if (sharedSocket) {
      detachTopicListeners(sharedSocket, input);
      const hasOther = [...topicSubs].some((s) => s.topic === input.topic);
      if (!hasOther && sharedSocket.connected) sharedSocket.emit('unsub', input.topic);
    }
    maybeTeardownIdleSocket();
  };
}

/** 订阅 HTTP 401 未授权事件（供顶层登录门禁弹出或切换鉴权状态使用）。 */
export function onUnauthorized(input: { readonly listener: () => void }): () => void {
  unauthorizedListeners.add(input.listener);
  return () => { unauthorizedListeners.delete(input.listener); };
}

logger.configureLoggerAuth({ getToken: getSavedAuthToken });


// ======================================= 统一 JSON HTTP 请求执行器 =======================================

/** 统一执行 JSON HTTP 请求，自动处理鉴权头、超时中止、401 广播与 [HTTP]/[ERROR] 竖线日志。 */
export async function requestJson<T>(input: {
  readonly path: string; readonly method?: string; readonly body?: unknown;
  readonly reason: string; readonly silent?: boolean;
  readonly suppressAuthEvent?: boolean; readonly timeoutMs?: number;
}): Promise<T> {
  const apiPath = logger.resolveApiRequestPath(input.path);
  const method = input.method ?? 'GET';
  let timeoutLimit = REQUEST_TIMEOUT_MS;
  if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutLimit = input.timeoutMs;
  }
  const headers = new Headers({ 'x-jimubots-ui': '1' });
  if (isMobileRoute()) headers.set('x-jimubots-mobile', '1');
  if (input.body !== undefined) headers.set('content-type', 'application/json');
  const token = getSavedAuthToken();
  const epoch = authEpoch;
  if (token) headers.set('authorization', `Bearer ${token}`);

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutLimit);
  const init: RequestInit = { method, headers, signal: controller.signal };
  if (input.body !== undefined) init.body = JSON.stringify(input.body);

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
    const currentAuth = epoch === authEpoch && token === getSavedAuthToken();
    if (response.status === 401 && currentAuth && input.suppressAuthEvent !== true) {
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
  } finally { window.clearTimeout(timeoutId); }
}


// ======================================= 查询串拼装与后端响应字段安全规整工具 =======================================

export function buildQueryPath(base: string, pairs: readonly [string, string | undefined][]): string {
  const params = new URLSearchParams();
  for (const [k, v] of pairs) if (v) params.set(k, v);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function pickDefined(src: object, keys: readonly string[]): Record<string, unknown> {
  const rec = src as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of keys) if (rec[k] !== undefined) out[k] = rec[k];
  return out;
}

export function pickTrimmed(src: object, keys: readonly string[]): Record<string, string> {
  const rec = src as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const k of keys) {
    const val = typeof rec[k] === 'string' ? rec[k].trim() : '';
    if (val) out[k] = val;
  }
  return out;
}

export const asRec = (v: unknown): Record<string, unknown> => (
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
);
export const asStr = (v: unknown, fb = ''): string => (typeof v === 'string' ? v : fb);
export function asTrim(v: unknown, fb = ''): string {
  if (typeof v === 'string' && v.trim()) return v.trim();
  return fb;
}
export function asNum(v: unknown, fb = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return fb;
}

export function asStrArr(v: unknown): readonly string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}
