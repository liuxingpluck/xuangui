/**
 * 积木 AI 运行期记忆化源码定位解析器（v0.8.106）：
 * 1. 核心职责：为 Bus 原语与入站入口提供精确的相对 `src/` 路径:行号（绝不泄露宿主机绝对路径）；
 * 2. 双轨定位：单文件 `.exe` 编译期由构建插件注入 `__loc` 零开销直出；
 *    开发/源码直跑模式首次命中解析 `Error.stack` 并按调用键记忆化缓存（上限 4096 条，O(1) 复用）；
 * 3. 核心导出：`CallSiteInfo`、`CallSiteQuery`、`resolveBusCallSite`、`resolveBusCallLocation`、
 *    `resolveEntryLocation`、`getStaticCallMapSize`；
 * 4. 上游调用方：由 `src/trace/Tracer.ts` 统一门面透传，被 `src/Bus.ts` 与各渠道入站入口调用。
 */
import * as path from 'node:path';
import * as url from 'node:url';


// ======================================= 一、定位结果类型与记忆化缓存表 =======================================

/** 调用点解析结果（相对 src/ 路径:行号及可选预计算定宽列）。 */
export interface CallSiteInfo {
  readonly loc: string;     /** 相对 src/ 的源码文件与行号 */
  readonly cols: string;    /** 可选预计算定宽前缀列 */
}

/** 总线调用点定位查询入参。 */
export interface CallSiteQuery {
  readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON';    /** 总线调用类别 */
  readonly from: string;                                       /** 发起调用的插件名 */
  readonly target: string;                                     /** 目标服务或事件名 */
  readonly reason: string;                                     /** 中文业务调用理由 */
  readonly loc?: string;                                       /** 可选编译期注入定位 */
}

const MAX_MEMO_ENTRIES = 4096;
const SRC_DIR_PATH = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const SRC_ROOT_NORM = `${SRC_DIR_PATH.replace(/\\/gu, '/').toLowerCase()}/`;
const INTERNAL_FRAME_PREFIXES = ['bus.ts', 'bus.js', 'trace/'] as const;
const CALL_SITE_MEMO = new Map<string, CallSiteInfo>();
const ENTRY_SITE_MEMO = new Map<string, string>();


// ======================================= 二、调用栈捕获与对外定位查询 API =======================================

/** 从当前调用栈中扫描首个位于 `src/` 且非总线内部帧的源码相对路径与行号（永不泄露宿主机绝对路径）。 */
function captureSrcCallerLocation(): string {
  const stack = new Error().stack;
  if (typeof stack !== 'string' || stack.length === 0) return '';
  for (const rawLine of stack.split('\n').slice(1)) {
    const norm = rawLine.replace(/\\/gu, '/').replace(/file:\/\/\/(?=[A-Za-z]:\/)/giu, '');
    const rootPos = norm.toLowerCase().indexOf(SRC_ROOT_NORM);
    if (rootPos < 0) continue;
    const locMatch = /^([^:)\s]+):(\d+)/u.exec(norm.slice(rootPos + SRC_ROOT_NORM.length));
    if (locMatch === null) continue;
    const relFile = locMatch[1] ?? '';
    const relLower = relFile.toLowerCase();
    if (INTERNAL_FRAME_PREFIXES.some((p) => relLower === p || relLower.startsWith(p))) continue;
    return `${relFile}:${locMatch[2] ?? '0'}`;
  }
  return '';
}

/** 返回当前已记忆化的定位条目总数（兼容旧健康探针接口）。 */
export function getStaticCallMapSize(): number { return CALL_SITE_MEMO.size + ENTRY_SITE_MEMO.size; }

/** 解析入站入口对应的相对 src/ 源码位置与行号（编译期显式位置直出，源码模式首次捕获后缓存）。 */
export function resolveEntryLocation(entryKey: string, explicitLoc?: string): string {
  if (explicitLoc) return explicitLoc;
  const cached = ENTRY_SITE_MEMO.get(entryKey);
  if (cached !== undefined) return cached;
  const captured = captureSrcCallerLocation();
  if (captured.length > 0) {
    if (ENTRY_SITE_MEMO.size < MAX_MEMO_ENTRIES) ENTRY_SITE_MEMO.set(entryKey, captured);
    return captured;
  }
  return `entry:${entryKey}:0`;
}

/** 解析 Bus 调用点对应的相对 src/ 源码路径:行号（编译期 __loc 直出，开发期首次捕获后 O(1) 缓存）。 */
export function resolveBusCallSite(input: CallSiteQuery): CallSiteInfo {
  if (input.loc) return { loc: input.loc, cols: '' };
  const key = `${input.kind}|${input.from}|${input.target}|${input.reason}`;
  const cached = CALL_SITE_MEMO.get(key);
  if (cached !== undefined) return cached;
  const captured = captureSrcCallerLocation();
  if (captured.length > 0) {
    const info: CallSiteInfo = { loc: captured, cols: '' };
    if (CALL_SITE_MEMO.size < MAX_MEMO_ENTRIES) CALL_SITE_MEMO.set(key, info);
    return info;
  }
  return { loc: `${input.from}:0`, cols: '' };
}

/** 仅返回 Bus 调用点对应的相对 src/ 源码路径:行号文本。 */
export function resolveBusCallLocation(input: CallSiteQuery): string { return resolveBusCallSite(input).loc; }
