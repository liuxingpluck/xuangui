/**
 * 积木 AI 前端通用纯函数工具集（零业务与 core/ 依赖，桌面与移动端共用）。
 * 1. 本地存储与安全防护：localStorage 异常容错读写及原型链保留键拦截。
 * 2. 异常与剪贴板：未知错误安全文本提取与浏览器剪贴板静默写入。
 * 3. 时间与展示格式化：本地时钟、相对时间、耗时、文件尺寸、标签规整、会话标题与模型短名。
 * 4. URL 深度直达链接：解析、无刷 `replaceState` 同步与站内同源链接拦截广播。
 * 5. 调用方：全站 `web/core/`、`web/stores/`、`web/shared/`、`web/plugins/` 与 `web/mobile/`。
 */

//==========================================================
// 1. 本地存储安全读写与原型链保留键防护
//==========================================================

/** 禁止作为动态对象属性键写入的原型链保留关键字集合。 */
const RESERVED_PROTO_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

/** 判断候选对象属性键是否属于原型链保留键名。 */
export function isReservedProtoKey(input: { readonly key: string }): boolean {
  return RESERVED_PROTO_KEYS.has(input.key);
}

/** 判断当前运行环境是否具备可用的浏览器 localStorage。 */
function hasLocalStorage(): boolean {
  return typeof window !== 'undefined' && window.localStorage !== undefined;
}

/** 从 localStorage 安全读取字符串值（缺省或异常时回落默认值）。 */
export function readStorageString(input: { readonly key: string; readonly fallback?: string }): string {
  const fb = input.fallback ?? '';
  try {
    if (!hasLocalStorage()) return fb;
    return window.localStorage.getItem(input.key) ?? fb;
  } catch {
    return fb;
  }
}

/** 安全写入字符串值至 localStorage（隐私模式或超额静默忽略）。 */
export function writeStorageString(input: { readonly key: string; readonly value: string }): void {
  try {
    if (hasLocalStorage()) window.localStorage.setItem(input.key, input.value);
  } catch {
    return;
  }
}

/** 安全删除 localStorage 指定键名。 */
export function removeStorageKey(input: { readonly key: string }): void {
  try {
    if (hasLocalStorage()) window.localStorage.removeItem(input.key);
  } catch {
    return;
  }
}

/** 从 localStorage 安全读取并解析普通 JSON 对象（非对象或解析异常返回 undefined）。 */
export function readStorageJsonObject(input: { readonly key: string }): Record<string, unknown> | undefined {
  try {
    const raw = readStorageString({ key: input.key });
    if (raw.trim().length === 0) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 安全序列化任意可 JSON 化数据并写入 localStorage。 */
export function writeStorageJson(input: { readonly key: string; readonly value: unknown }): void {
  try {
    const serialized: unknown = JSON.stringify(input.value);
    if (typeof serialized === 'string') writeStorageString({ key: input.key, value: serialized });
  } catch {
    return;
  }
}

//==========================================================
// 2. 异常文本提取与安全剪贴板写入
//==========================================================

/** 将未知异常对象安全转换为可读错误提示文本。 */
export function extractErrorMessage(input: { readonly err: unknown; readonly fallback?: string }): string {
  if (input.err instanceof Error && input.err.message.trim().length > 0) return input.err.message.trim();
  const rawText = String(input.err).trim();
  if (rawText.length > 0 && rawText !== '[object Object]') return rawText;
  return input.fallback?.trim() || '操作失败，请稍后重试';
}

/** 安全写入系统剪贴板文本（失败静默返回 false，不抛出异常）。 */
export async function copyTextSafe(input: { readonly text: string }): Promise<boolean> {
  if (input.text.length === 0 || typeof navigator === 'undefined' || navigator.clipboard === undefined) return false;
  try {
    await navigator.clipboard.writeText(input.text);
    return true;
  } catch {
    return false;
  }
}

//==========================================================
// 3. 时间、尺寸、标签与会话标题格式化
//==========================================================

/** 相对时间换算基准常量（毫秒）。 */
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_DAY_MS = 86_400_000;
const TWO_DAYS_MS = 172_800_000;

/** 会话首句预览中用于剥离引用回复前缀的正则。 */
const LEADING_REPLY_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;

/** 将非负整数补齐为两位固定宽度字符串。 */
function pad2(v: number): string {
  return String(v).padStart(2, '0');
}

/** 将毫秒时间戳格式化为本地时钟文本（HH:mm:ss）。 */
export function formatClockTime(input: { readonly timestampMs: number }): string {
  if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) return '';
  const d = new Date(input.timestampMs);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 格式化本地时分秒毫秒时钟文本（HH:mm:ss.SSS）。 */
export function formatLocalClockMs(input?: { readonly date?: Date }): string {
  const d = input?.date ?? new Date();
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${ms}`;
}

/** 格式化毫秒耗时为直观中文时长或紧凑英文时长。 */
export function formatDurationLabel(input: { readonly ms: number; readonly style?: 'zh' | 'compact' }): string {
  const safeMs = Math.max(0, input.ms);
  const compact = input.style === 'compact';
  if (safeMs < 1000) {
    const r = String(Math.round(safeMs));
    return compact ? `${r}ms` : `${r} 毫秒`;
  }
  const sec = safeMs / 1000;
  if (sec < 60) return compact ? `${sec.toFixed(1)}s` : `${sec.toFixed(1)} 秒`;
  const mins = String(Math.floor(sec / 60));
  const rem = String(Math.round(sec % 60));
  return compact ? `${mins}m${rem}s` : `${mins} 分 ${rem} 秒`;
}

/** 将毫秒时间戳格式化为友好中文相对时间（刚刚 / N 分钟前 / 昨天 / 日期）。 */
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

/** 将文件字节大小格式化为易读尺寸标签（B / KB / MB）。 */
export function formatFileSize(input: { readonly bytes: number }): string {
  if (input.bytes < 1024) return `${String(Math.max(0, input.bytes))} B`;
  const kb = input.bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(2)} MB`;
}

/** 规整单个标签值（去除首尾空白及全部前导井号）。 */
export function normalizeTagText(input: { readonly raw: unknown }): string {
  return typeof input.raw === 'string' ? input.raw.trim().replace(/^#+/u, '').trim() : '';
}

/** 清洗并按原有顺序去重标签列表，过滤无效项与空白标签。 */
export function normalizeTagList(input: { readonly raw: unknown }): readonly string[] {
  if (!Array.isArray(input.raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input.raw) {
    const clean = normalizeTagText({ raw: item });
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** 格式化完整本地日期时间字符串（YYYY-MM-DD HH:mm:ss）。 */
export function formatDateTimeLabel(input: { readonly timestampMs: number }): string {
  if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) return '';
  const d = new Date(input.timestampMs);
  return `${String(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClockTime(input)}`;
}

/** 生成会话头部的「最后活跃 HH:mm:ss」自然展示文本。 */
export function formatSessionActivityLabel(input: { readonly updatedAt: number; readonly createdAt: number }): string {
  const ts = Number.isFinite(input.updatedAt) && input.updatedAt > 0 ? input.updatedAt : input.createdAt;
  const clock = formatClockTime({ timestampMs: ts });
  return clock.length > 0 ? `最后活跃 ${clock}` : '最近活跃';
}

/** 生成会话节点创建时间与最后活跃时间的完整悬停提示文案。 */
export function formatSessionTimeTooltip(input: { readonly updatedAt: number; readonly createdAt: number }): string {
  const c = formatDateTimeLabel({ timestampMs: input.createdAt });
  const u = formatDateTimeLabel({ timestampMs: input.updatedAt });
  if (c && u) return `创建：${c} · 最后活跃：${u}`;
  if (u) return `最后活跃：${u}`;
  return c ? `创建：${c}` : '';
}

/** 解析会话展示用简短标题：优先显式标题，缺失时剥离引用前缀后回退首句摘要。 */
export function getSessionDisplayTitle(input: {
  readonly title?: string;         /** 显式简短标题 */
  readonly promptPreview?: string; /** 首条用户提问摘要兜底 */
  readonly fallback?: string;      /** 均为空时的默认展示标题 */
}): string {
  if (typeof input.title === 'string' && input.title.trim().length > 0) {
    return input.title.replace(/\s+/gu, ' ').trim();
  }
  if (typeof input.promptPreview === 'string') {
    const collapsed = input.promptPreview.trim().replace(LEADING_REPLY_PREFIX_RE, '').replace(/\s+/gu, ' ').trim();
    if (collapsed.length > 0) return collapsed;
  }
  if (typeof input.fallback === 'string' && input.fallback.trim().length > 0) return input.fallback.trim();
  return '新对话';
}

/** 裁剪超长模型标识为适合窄屏徽章或按钮展示的紧凑短名。 */
export function formatCompactModelName(input: { readonly model: string }): string {
  const clean = input.model.trim();
  if (clean.length === 0) return '默认模型';
  const slashIdx = clean.indexOf('/');
  return slashIdx >= 0 && slashIdx + 1 < clean.length ? clean.slice(slashIdx + 1) : clean;
}

//==========================================================
// 4. URL 深度直达链接（Deep-Linking）解析与站内跳转
//==========================================================

/** 站内深度直达链接触发的全局自定义事件名。 */
export const DEEP_LINK_EVENT = 'jimubots:deeplink';

/** 深度直达支持的一级主导航页签枚举。 */
export type DeepLinkNav = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree' | 'settings';

/** 知识库主舞台视图模式枚举。 */
export type DeepLinkKnowledgeView = 'board' | 'canvas';

/** 知识画布图形排版形态枚举。 */
export type DeepLinkKnowledgeLayout = 'tree-lr' | 'pyramid' | 'star';

/** 从 URL 查询参数解析得到的标准化深度直达状态对象。 */
export interface DeepLinkState {
  readonly nav?: DeepLinkNav;                /** 主导航页签标识 */
  readonly item?: string;                    /** 工作清单任务唯一 ID */
  readonly doc?: string;                     /** 知识库文档唯一 ID */
  readonly cat?: string;                     /** 知识库分类名称 */
  readonly view?: DeepLinkKnowledgeView;     /** 知识库主舞台视图模式 */
  readonly layout?: DeepLinkKnowledgeLayout; /** 知识画布图形排版形态 */
}

/** 同步更新浏览器地址栏时传入的局部深度直达状态补丁。 */
export interface DeepLinkSyncPatch {
  readonly nav: DeepLinkNav;                 /** 当前所在主导航页签 */
  readonly item?: string;                    /** 工作清单任务 ID */
  readonly doc?: string;                     /** 知识文档 ID */
  readonly cat?: string;                     /** 知识分类名称 */
  readonly view?: DeepLinkKnowledgeView;     /** 知识视图模式 */
  readonly layout?: DeepLinkKnowledgeLayout; /** 知识画布形态 */
}

/** 允许写入 URL 查询参数的白名单枚举集合与全量深链参数键。 */
const VALID_NAVS = new Set<string>(['bots', 'workspace', 'checklist', 'knowledge', 'model-tree', 'settings']);
const VALID_VIEWS = new Set<string>(['board', 'canvas']);
const VALID_LAYOUTS = new Set<string>(['tree-lr', 'pyramid', 'star']);
const DEEP_LINK_KEYS: readonly string[] = ['nav', 'item', 'doc', 'cat', 'view', 'layout'];

/** 校验并规整允许枚举集合内的查询参数值。 */
function normEnum<T extends string>(raw: string | null | undefined, allowed: ReadonlySet<string>): T | undefined {
  const clean = raw?.trim() ?? '';
  return allowed.has(clean) ? (clean as T) : undefined;
}

/** 根据非空键值对拼装完整页面深度直达 URL。 */
function buildDeepLinkUrl(pairs: readonly [string, string | undefined][]): string {
  const params = new URLSearchParams();
  for (const [k, v] of pairs) {
    if (v?.trim()) params.set(k, v.trim());
  }
  let base = '';
  if (typeof window !== 'undefined') base = `${window.location.origin}${window.location.pathname}`;
  return `${base}?${params.toString()}`;
}

/** 从 URL 查询字符串（默认当前 window.location.search）中提取标准深度直达参数。 */
export function readDeepLinkFromSearch(search?: string): DeepLinkState {
  let raw = search;
  if (raw === undefined) {
    raw = '';
    if (typeof window !== 'undefined') raw = window.location.search;
  }
  if (raw.trim().length === 0) return {};
  const p = new URLSearchParams(raw);
  const clean = (k: string): string | undefined => p.get(k)?.trim() || undefined;
  return {
    nav: normEnum<DeepLinkNav>(p.get('nav'), VALID_NAVS), item: clean('item'), doc: clean('doc'), cat: clean('cat'),
    view: normEnum<DeepLinkKnowledgeView>(p.get('view'), VALID_VIEWS),
    layout: normEnum<DeepLinkKnowledgeLayout>(p.get('layout'), VALID_LAYOUTS),
  };
}

/**
 * 使用 history.replaceState 无刷同步当前页面状态到浏览器地址栏。
 * 调用方：App.tsx 及工作清单/知识库视图切换逻辑。
 * @param patch 需要同步的导航与视图子状态补丁。
 */
export function syncDeepLinkToUrl(patch: DeepLinkSyncPatch): void {
  // 1. 清空旧深链参数并写入当前一级导航
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  for (const key of DEEP_LINK_KEYS) url.searchParams.delete(key);
  url.searchParams.set('nav', patch.nav);


  // 2. 按不同一级页签写入对应上下文参数（扁平条件判断，避免深层嵌套）
  if (patch.nav === 'checklist' && patch.item?.trim()) url.searchParams.set('item', patch.item.trim());
  if (patch.nav === 'knowledge') {
    if (patch.doc?.trim()) url.searchParams.set('doc', patch.doc.trim());
    if (patch.cat?.trim()) url.searchParams.set('cat', patch.cat.trim());
    if (patch.view === 'canvas') url.searchParams.set('view', 'canvas');
    if (patch.view === 'canvas' && patch.layout !== undefined) url.searchParams.set('layout', patch.layout);
  }


  // 3. 仅在相对地址确有变化时触发 replaceState，避免无意义的浏览器历史操作
  const nextRel = `${url.pathname}${url.search}${url.hash}`;
  const curRel = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextRel !== curRel) window.history.replaceState(null, '', nextRel);
}

/** 构造指定工作清单任务的完整可复制深度直达链接。 */
export function buildChecklistItemUrl(itemId: string): string {
  return buildDeepLinkUrl([['nav', 'checklist'], ['item', itemId]]);
}

/** 构造指定知识文档的完整可复制深度直达链接。 */
export function buildKnowledgeDocUrl(docId: string): string {
  return buildDeepLinkUrl([['nav', 'knowledge'], ['doc', docId]]);
}

/** 尝试拦截站内同源或 `?nav=...` 深度直达链接并广播页内零刷新跳转事件。 */
export function tryNavigateInternalDeepLink(href: string): boolean {
  if (typeof window === 'undefined') return false;
  const cleanHref = href.trim();
  if (cleanHref.length === 0 || cleanHref.startsWith('#')) return false;
  let parsed: URL;
  try {
    parsed = new URL(cleanHref, window.location.href);
  } catch {
    return false;
  }
  if (parsed.origin !== window.location.origin) return false;
  if (parsed.pathname !== window.location.pathname && parsed.pathname !== '/') return false;
  const detail = readDeepLinkFromSearch(parsed.search);
  if (detail.nav === undefined) return false;
  window.history.pushState(null, '', `${window.location.pathname}${parsed.search}${parsed.hash}`);
  window.dispatchEvent(new CustomEvent<DeepLinkState>(DEEP_LINK_EVENT, { detail }));
  return true;
}
