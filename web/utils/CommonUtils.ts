/**
 * 积木 AI 前端通用纯函数工具集（零业务与 core/ 依赖，桌面与移动端共用）。
 * 涵盖 localStorage 容错读写、异常提取、剪贴板、时间/尺寸/标签格式化与 URL 深度直达链接。
 */


// ======================================= 1. 本地存储安全读写与原型链保留键防护 =======================================

const RESERVED_PROTO_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const hasLocalStorage = (): boolean => typeof window !== 'undefined' && window.localStorage !== undefined;

export const isReservedProtoKey = (input: { readonly key: string }): boolean => RESERVED_PROTO_KEYS.has(input.key);

/** localStorage 字符串与 JSON 对象安全读写。 */
export function readStorageString(input: { readonly key: string; readonly fallback?: string }): string {
  const fb = input.fallback ?? '';
  try {
    if (!hasLocalStorage()) return fb;
    return window.localStorage.getItem(input.key) ?? fb;
  } catch { return fb; }
}
export function writeStorageString(input: { readonly key: string; readonly value: string }): void {
  try { if (hasLocalStorage()) window.localStorage.setItem(input.key, input.value); } catch { return; }
}
export function removeStorageKey(input: { readonly key: string }): void {
  try { if (hasLocalStorage()) window.localStorage.removeItem(input.key); } catch { return; }
}
export function readStorageJsonObject(input: { readonly key: string }): Record<string, unknown> | undefined {
  try {
    const raw = readStorageString({ key: input.key });
    if (!raw.trim()) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch { return undefined; }
}
export function writeStorageJson(input: { readonly key: string; readonly value: unknown }): void {
  try {
    const serialized: unknown = JSON.stringify(input.value);
    if (typeof serialized === 'string') writeStorageString({ key: input.key, value: serialized });
  } catch { return; }
}


// ======================================= 2. 异常文本提取与安全剪贴板写入 =======================================

/** 将未知异常对象安全转换为可读错误提示文本。 */
export function extractErrorMessage(input: { readonly err: unknown; readonly fallback?: string }): string {
  if (input.err instanceof Error && input.err.message.trim()) return input.err.message.trim();
  const rawText = String(input.err).trim();
  if (rawText && rawText !== '[object Object]') return rawText;
  return input.fallback?.trim() || '操作失败，请稍后重试';
}

/** 安全写入系统剪贴板文本（失败静默返回 false）。 */
export async function copyTextSafe(input: { readonly text: string }): Promise<boolean> {
  if (!input.text || typeof navigator === 'undefined' || !navigator.clipboard) return false;
  try { await navigator.clipboard.writeText(input.text); return true; } catch { return false; }
}


// ======================================= 3. 时间、尺寸、标签与会话标题格式化 =======================================

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_DAY_MS = 86_400_000;
const TWO_DAYS_MS = 172_800_000;
const LEADING_REPLY_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;
const pad2 = (v: number): string => String(v).padStart(2, '0');

/** 时钟与日期格式化函数。 */
export function formatClockTime(input: { readonly timestampMs: number }): string {
  if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) return '';
  const d = new Date(input.timestampMs);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
export function formatLocalClockMs(input?: { readonly date?: Date }): string {
  const d = input?.date ?? new Date();
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${ms}`;
}
export function formatRelativeTimeLabel(input: { readonly timestamp: number }): string {
  const ts = input.timestamp;
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const now = Date.now();
  const diff = now - ts;
  if (diff < ONE_MINUTE_MS) return '刚刚';
  if (diff < ONE_HOUR_MS) return `${String(Math.floor(diff / ONE_MINUTE_MS))} 分钟前`;
  if (diff < ONE_DAY_MS) return `${String(Math.floor(diff / ONE_HOUR_MS))} 小时前`;
  const d = new Date(ts);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (diff < TWO_DAYS_MS) return `昨天 ${hm}`;
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (d.getFullYear() === new Date(now).getFullYear()) return `${md} ${hm}`;
  return `${String(d.getFullYear())}-${md}`;
}
export function formatFileSize(input: { readonly bytes: number }): string {
  if (input.bytes < 1024) return `${String(Math.max(0, input.bytes))} B`;
  const kb = input.bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(2)} MB`;
}

/** 标签规整与去重。 */
export const normalizeTagText = (input: { readonly raw: unknown }): string =>
  (typeof input.raw === 'string' ? input.raw.trim().replace(/^#+/u, '').trim() : '');
export function normalizeTagList(input: { readonly raw: unknown }): readonly string[] {
  if (!Array.isArray(input.raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input.raw) {
    const clean = normalizeTagText({ raw: item });
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

/** 会话时间、标题与模型短名展示格式化。 */
export function formatDateTimeLabel(input: { readonly timestampMs: number }): string {
  if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) return '';
  const d = new Date(input.timestampMs);
  return `${String(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClockTime(input)}`;
}
export function formatSessionActivityLabel(input: { readonly updatedAt: number; readonly createdAt: number }): string {
  const ts = Number.isFinite(input.updatedAt) && input.updatedAt > 0 ? input.updatedAt : input.createdAt;
  const clock = formatClockTime({ timestampMs: ts });
  return clock ? `最后活跃 ${clock}` : '最近活跃';
}
export function formatSessionTimeTooltip(input: { readonly updatedAt: number; readonly createdAt: number }): string {
  const c = formatDateTimeLabel({ timestampMs: input.createdAt });
  const u = formatDateTimeLabel({ timestampMs: input.updatedAt });
  if (c && u) return `创建：${c} · 最后活跃：${u}`;
  if (u) return `最后活跃：${u}`;
  return c ? `创建：${c}` : '';
}
export function getSessionDisplayTitle(input: {
  readonly title?: string; readonly promptPreview?: string; readonly fallback?: string;
}): string {
  if (typeof input.title === 'string' && input.title.trim()) return input.title.replace(/\s+/gu, ' ').trim();
  if (typeof input.promptPreview === 'string') {
    const collapsed = input.promptPreview.trim().replace(LEADING_REPLY_PREFIX_RE, '').replace(/\s+/gu, ' ').trim();
    if (collapsed) return collapsed;
  }
  return typeof input.fallback === 'string' && input.fallback.trim() ? input.fallback.trim() : '新对话';
}
export function formatCompactModelName(input: { readonly model: string }): string {
  const clean = input.model.trim();
  if (!clean) return '默认模型';
  const slashIdx = clean.indexOf('/');
  return slashIdx >= 0 && slashIdx + 1 < clean.length ? clean.slice(slashIdx + 1) : clean;
}


// ======================================= 4. URL 深度直达链接（Deep-Linking）解析与站内跳转 =======================================

export const DEEP_LINK_EVENT = 'jimubots:deeplink';
type DeepLinkNav = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree' | 'settings' | 'downloads';
type DeepLinkKnowledgeView = 'board' | 'canvas';
type DeepLinkKnowledgeLayout = 'tree-lr' | 'pyramid' | 'star';
interface DeepLinkState {
  readonly nav?: DeepLinkNav; readonly item?: string; readonly doc?: string;
  readonly cat?: string; readonly view?: DeepLinkKnowledgeView; readonly layout?: DeepLinkKnowledgeLayout;
}
interface DeepLinkSyncPatch {
  readonly nav: DeepLinkNav; readonly item?: string; readonly doc?: string;
  readonly cat?: string; readonly view?: DeepLinkKnowledgeView; readonly layout?: DeepLinkKnowledgeLayout;
}
const VALID_NAVS = new Set<string>([
  'bots', 'workspace', 'checklist', 'knowledge', 'model-tree', 'settings', 'downloads',
]);
const VALID_VIEWS = new Set<string>(['board', 'canvas']);
const VALID_LAYOUTS = new Set<string>(['tree-lr', 'pyramid', 'star']);
const DEEP_LINK_KEYS: readonly string[] = ['nav', 'item', 'doc', 'cat', 'view', 'layout'];

function normEnum<T extends string>(raw: string | null | undefined, allowed: ReadonlySet<string>): T | undefined {
  const clean = raw?.trim() ?? '';
  return allowed.has(clean) ? (clean as T) : undefined;
}
function buildDeepLinkUrl(pairs: readonly [string, string | undefined][]): string {
  const params = new URLSearchParams();
  for (const [k, v] of pairs) { if (v?.trim()) params.set(k, v.trim()); }
  let base = '';
  if (typeof window !== 'undefined') base = `${window.location.origin}${window.location.pathname}`;
  return `${base}?${params.toString()}`;
}

/** 从 URL 查询字符串提取标准深度直达参数。 */
export function readDeepLinkFromSearch(search?: string): DeepLinkState {
  let raw = search;
  if (raw === undefined) raw = typeof window !== 'undefined' ? window.location.search : '';
  if (!raw.trim()) return {};
  const p = new URLSearchParams(raw);
  const clean = (k: string): string | undefined => p.get(k)?.trim() || undefined;
  return {
    nav: normEnum<DeepLinkNav>(p.get('nav'), VALID_NAVS), item: clean('item'), doc: clean('doc'), cat: clean('cat'),
    view: normEnum<DeepLinkKnowledgeView>(p.get('view'), VALID_VIEWS),
    layout: normEnum<DeepLinkKnowledgeLayout>(p.get('layout'), VALID_LAYOUTS),
  };
}

/** 使用 history.replaceState 无刷同步当前页面状态到浏览器地址栏。 */
export function syncDeepLinkToUrl(patch: DeepLinkSyncPatch): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  for (const key of DEEP_LINK_KEYS) url.searchParams.delete(key);
  url.searchParams.set('nav', patch.nav);
  if (patch.nav === 'checklist' && patch.item?.trim()) url.searchParams.set('item', patch.item.trim());
  if (patch.nav === 'knowledge') {
    if (patch.doc?.trim()) url.searchParams.set('doc', patch.doc.trim());
    if (patch.cat?.trim()) url.searchParams.set('cat', patch.cat.trim());
    if (patch.view === 'canvas') url.searchParams.set('view', 'canvas');
    if (patch.view === 'canvas' && patch.layout !== undefined) url.searchParams.set('layout', patch.layout);
  }
  const nextRel = `${url.pathname}${url.search}${url.hash}`;
  const curRel = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextRel === curRel) return;
  window.history.replaceState(null, '', nextRel);
  window.dispatchEvent(new CustomEvent<DeepLinkState>(DEEP_LINK_EVENT, { detail: patch }));
}

export const buildChecklistItemUrl = (itemId: string): string =>
  buildDeepLinkUrl([['nav', 'checklist'], ['item', itemId]]);
export const buildKnowledgeDocUrl = (docId: string): string =>
  buildDeepLinkUrl([['nav', 'knowledge'], ['doc', docId]]);

/** 部署根不含尾斜杠。手机页面目录与入口文件不属于 API 路径。 */
export function resolveDeploymentRoot(pathname: string): string {
  return pathname.replace(/\/(?:index\.html)?$/u, '').replace(/\/m$/u, '');
}


/** 尝试拦截站内同源或 `?nav=...` 深度直达链接并广播页内零刷新跳转事件。 */
export function tryNavigateInternalDeepLink(href: string): boolean {
  if (typeof window === 'undefined') return false;
  const cleanHref = href.trim();
  if (!cleanHref || cleanHref.startsWith('#')) return false;
  let parsed: URL;
  try { parsed = new URL(cleanHref, window.location.href); } catch { return false; }
  if (parsed.origin !== window.location.origin) return false;
  const currentRoot = resolveDeploymentRoot(window.location.pathname);
  if (parsed.pathname !== '/' && resolveDeploymentRoot(parsed.pathname) !== currentRoot) return false;
  parsed.searchParams.delete('token');
  const detail = readDeepLinkFromSearch(parsed.search);
  if (detail.nav === undefined) return false;
  window.history.pushState(null, '', `${window.location.pathname}${parsed.search}${parsed.hash}`);
  window.dispatchEvent(new CustomEvent<DeepLinkState>(DEEP_LINK_EVENT, { detail }));
  return true;
}
