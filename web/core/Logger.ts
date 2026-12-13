/**
 * 积木 AI 前端竖线日志引擎与统一 API 反代路径解析器。
 * 1. 控制台实时输出：在浏览器 Console 以与后端同款的着色竖线时间轴样式打印 ACTION/HTTP/INFO/WARN/ERROR 日志。
 * 2. 防抖批量落盘：缓冲至多 200 条记录，经 1 秒防抖批量调用 `POST ./api/client-logs` 落盘，页面切后台时 keepalive 刷出。
 * 3. 反代路径兼容：统一解析桌面 `/`、手机 `/m/` 及子路径反代 `/s8/m/` 下的相对接口地址。
 * 4. 协作方：由 `HttpBase.ts` 注入令牌读取器，全站 Store 与视图组件直接调用 `logLine` 与 `resolveApiRequestPath`。
 */
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';

//==========================================================
// 缓冲队列常量、样式表与模块运行态
//==========================================================

/** 批量上报防抖延迟（毫秒）。 */
const FLUSH_DEBOUNCE_MS = 1_000;

/** 单次 POST 上报的最大日志条数。 */
const MAX_BATCH_SIZE = 50;

/** 内存待发送队列容量上限（超出时丢弃最旧条目防泄漏）。 */
const MAX_PENDING_QUEUE = 200;

/** 浏览器 Console 不同日志标签的着色样式映射表。 */
const TAG_STYLE_MAP: Readonly<Record<types.ClientLogTag, string>> = {
  ACTION: 'color:#4c8dff;font-weight:700', HTTP: 'color:#93c5fd;font-weight:600',
  INFO: 'color:#b2bdd0;font-weight:600', WARN: 'color:#f59e0b;font-weight:700', ERROR: 'color:#f87171;font-weight:700',
};

/** 尚未落盘的日志条目 FIFO 缓冲队列。 */
const pendingEntries: types.ClientLogEntry[] = [];

/** 当前等待触发的防抖定时器句柄。 */
let flushTimerId: number | undefined;

/** 页面关闭/切后台自动刷盘监听器是否已绑定。 */
let lifecycleBound = false;

/** 是否正在执行批量网络上报（防并发重入）。 */
let flushing = false;

/** 由 HttpBase 注入的 Bearer 令牌读取回调。 */
let authTokenReader: (() => string) | undefined;

//==========================================================
// 鉴权配置、竖线格式化与反代路径解析
//==========================================================

/** 注入认证令牌读取器，供日志上报携带 Bearer 请求头。 */
export function configureLoggerAuth(input: { readonly getToken: () => string }): void {
  authTokenReader = input.getToken;
}

/** 清理字符串中的回车换行并截断超长文本，保持单行竖线可读性。 */
function clipLine(text: string, maxChars: number): string {
  const clean = text.replace(/[\r\n\t]+/gu, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 3)}...`;
}

/** 构造浏览器 Console 实时打印的格式化竖线行。 */
function formatConsoleLine(e: types.ClientLogEntry): string {
  const tagText = `[${e.tag}]`.padEnd(9, ' ');
  let targetHead = e.from;
  if (e.from && e.target) targetHead = `${e.from} -> ${e.target}`;
  else if (!e.from && e.target) targetHead = e.target;
  const detailPart = e.detail ? ` | ${e.detail}` : '';
  const hasPrefix = e.reason.startsWith('初始化：') || e.reason.startsWith('说明：');
  const reasonText = hasPrefix ? e.reason : `说明： ${e.reason}`;
  return `│ ${e.ts}  ${tagText} ${targetHead} | ${reasonText}${detailPart}`;
}

/** 根据当前浏览器路径推导反代应用根前缀（兼容桌面 /、手机 /m/ 及 /s8/m/）。 */
export function resolveApiBasePrefix(): string {
  if (typeof window === 'undefined') return '';
  const p = window.location.pathname;
  const idx = p.lastIndexOf('/m');
  if (idx < 0) return '';
  const tail = p.slice(idx + 2);
  return tail === '' || tail.startsWith('/') ? p.slice(0, idx) : '';
}

/** 兼容旧手机端命名的路径前缀推导别名。 */
export const resolveMobileBasePrefix = resolveApiBasePrefix;

/** 将相对 `./api/...` 路径规整为支持桌面 `/` 与手机 `/m/` 反代子路径的最终请求地址。 */
export function resolveApiRequestPath(rawPath: string): string {
  let clean = rawPath.trim();
  if (typeof window === 'undefined' || !/(?:^|\/)m(?:\/|$)/u.test(window.location.pathname)) return clean;
  if (clean.startsWith('./api/')) clean = clean.slice(1);
  if (clean.startsWith('api/')) clean = `/${clean}`;
  const prefix = resolveApiBasePrefix();
  return prefix.length > 0 && clean.startsWith('/api/') ? `${prefix}${clean}` : clean;
}

//==========================================================
// 防抖批量上报队列与对外日志记录入口
//==========================================================

/** 将本地缓冲队列中的前端竖线日志批量发送至后端 POST ./api/client-logs 落盘。 */
async function flushClientLogs(useKeepalive = false): Promise<void> {
  // 1. 守卫校验：空队列、无 fetch 环境或正在上报时直接退出
  if (pendingEntries.length === 0 || typeof fetch !== 'function' || flushing) return;
  if (flushTimerId !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(flushTimerId);
    flushTimerId = undefined;
  }


  // 2. 切分单批条目并准备附带 Bearer 鉴权的请求头
  const batch = pendingEntries.splice(0, MAX_BATCH_SIZE);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-jimubots-ui': '1' };
  const token = authTokenReader?.() ?? '';
  if (token.length > 0) headers.authorization = `Bearer ${token}`;


  // 3. 发送批量日志并在完成后检查是否仍有剩余条目需续发
  flushing = true;
  try {
    await fetch(resolveApiRequestPath('./api/client-logs'), {
      method: 'POST', headers, body: JSON.stringify({ entries: batch }), keepalive: useKeepalive,
    });
  } catch {
    return;
  } finally {
    flushing = false;
    if (pendingEntries.length > 0) scheduleFlush();
  }
}

/** 调度 1 秒防抖批量上报任务，避免每条交互立即触发网络请求。 */
function scheduleFlush(): void {
  if (typeof window === 'undefined' || flushTimerId !== undefined) return;
  flushTimerId = window.setTimeout(() => {
    flushTimerId = undefined;
    void flushClientLogs(false);
  }, FLUSH_DEBOUNCE_MS);
}

/** 确保浏览器关闭或切后台时将剩余日志刷盘上报。 */
function bindLifecycleOnce(): void {
  if (lifecycleBound || typeof window === 'undefined' || typeof document === 'undefined') return;
  lifecycleBound = true;
  window.addEventListener('pagehide', () => { void flushClientLogs(true); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushClientLogs(true);
  });
}

/** 记录一条前端竖线日志：实时着色输出至浏览器 Console，并入队等待 1 秒防抖落盘。 */
export function logLine(input: {
  readonly tag: types.ClientLogTag; /** 日志类别标签 */
  readonly from: string;            /** 发起模块或组件标识 */
  readonly target: string;          /** 目标对象、方法或接口 */
  readonly reason: string;          /** 业务原因中文说明 */
  readonly detail?: string;         /** 可选上下文详情摘要 */
}): void {
  const entry: types.ClientLogEntry = {
    ts: commonUtils.formatLocalClockMs(), tag: input.tag,
    from: clipLine(input.from, 60), target: clipLine(input.target, 80),
    reason: clipLine(input.reason, 140), detail: clipLine(input.detail ?? '', 220),
  };
  if (typeof console !== 'undefined') {
    console.log(`%c[JimuWeb]%c ${formatConsoleLine(entry)}`, TAG_STYLE_MAP[entry.tag], 'color:inherit');
  }
  if (pendingEntries.length >= MAX_PENDING_QUEUE) pendingEntries.shift();
  pendingEntries.push(entry);
  bindLifecycleOnce();
  scheduleFlush();
}
