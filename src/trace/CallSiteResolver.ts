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

//==========================================================
// 一、定位结果类型与记忆化缓存表
//==========================================================

/** 调用点解析结果（相对 src/ 路径:行号及可选预计算定宽列）。 */
export interface CallSiteInfo {
  readonly loc: string;     /** 相对 src/ 的源码文件与行号 */
  readonly cols: string;    /** 可选预计算定宽前缀列 */
}

/** 记忆化缓存条目上限（防止带动态数字/ID 的临时理由无限增长）。 */
const MAX_MEMO_ENTRIES = 4096;

/** 当前应用 `src/` 根目录绝对路径（用于计算跨平台相对路径，不对外暴露）。 */
const SRC_DIR_PATH = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
/** 正斜杠小写归一化后的 `src/` 根目录前缀（匹配调用栈帧时剥离宿主机路径）。 */
const SRC_ROOT_NORM = `${SRC_DIR_PATH.replace(/\\/gu, '/').toLowerCase()}/`;

/** 需跳过的内部总线与追踪框架帧前缀。 */
const INTERNAL_FRAME_PREFIXES = ['bus.ts', 'bus.js', 'trace/'] as const;

/** 调用点记忆化索引表（key -> 相对 src/ 位置）。 */
const CALL_SITE_MEMO = new Map<string, CallSiteInfo>();

/** 入站入口记忆化索引表（entryKey -> 相对 src/ 位置）。 */
const ENTRY_SITE_MEMO = new Map<string, string>();

//==========================================================
// 二、调用栈捕获与对外定位查询 API
//==========================================================

/**
 * 从当前调用栈中扫描首个位于 `src/` 且非总线内部帧的源码相对路径与行号。
 * 保证永不泄露宿主机绝对路径；若调用方位于 `src/` 之外（如离线探针），返回空串由调用方回退。
 * @returns 相对 `src/` 的 `path:line`，未命中返回空串。
 */
function captureSrcCallerLocation(): string {
  // 1. 获取当前调用栈文本并按行切分
  const stack = new Error().stack;
  if (typeof stack !== 'string' || stack.length === 0) return '';
  const lines = stack.split('\n');


  // 2. 逐帧归一化路径前缀，跳过 Bus/Trace 内部帧，返回首个业务源码帧
  for (let idx = 1; idx < lines.length; idx += 1) {
    const rawLine = lines[idx] ?? '';
    const norm = rawLine.replace(/\\/gu, '/').replace(/file:\/\/\/(?=[A-Za-z]:\/)/giu, '');
    const lower = norm.toLowerCase();
    const rootPos = lower.indexOf(SRC_ROOT_NORM);
    if (rootPos < 0) continue;

    const afterSrc = norm.slice(rootPos + SRC_ROOT_NORM.length);
    const locMatch = /^([^:)\s]+):(\d+)/u.exec(afterSrc);
    if (locMatch === null) continue;

    const relFile = locMatch[1] ?? '';
    const lineNo = locMatch[2] ?? '0';
    const relLower = relFile.toLowerCase();
    if (INTERNAL_FRAME_PREFIXES.some((prefix) => relLower === prefix || relLower.startsWith(prefix))) {
      continue;
    }
    return `${relFile}:${lineNo}`;
  }
  return '';
}

/**
 * 返回当前已记忆化的定位条目总数（兼容旧健康探针接口）。
 * @returns 已缓存的调用点与入口点数量之和。
 */
export function getStaticCallMapSize(): number {
  return CALL_SITE_MEMO.size + ENTRY_SITE_MEMO.size;
}

/**
 * 解析入站入口（如 POST /api/message/async）对应的相对 src/ 源码位置与行号。
 * 支持编译期注入显式位置直出；源码运行模式按首次调用栈自动捕捉并缓存。
 * @param entryKey 入站入口标识串。
 * @param explicitLoc 可选编译期静态注入的相对 src/ 位置。
 * @returns 相对 src/ 的 `path:line`（绝不含宿主机绝对路径）。
 */
export function resolveEntryLocation(entryKey: string, explicitLoc?: string): string {
  if (explicitLoc !== undefined && explicitLoc.length > 0) return explicitLoc;

  const cached = ENTRY_SITE_MEMO.get(entryKey);
  if (cached !== undefined) return cached;

  const captured = captureSrcCallerLocation();
  if (captured.length > 0) {
    if (ENTRY_SITE_MEMO.size < MAX_MEMO_ENTRIES) ENTRY_SITE_MEMO.set(entryKey, captured);
    return captured;
  }
  return `entry:${entryKey}:0`;
}

export interface CallSiteQuery {
  readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON';    /** 总线调用类别 */
  readonly from: string;                                       /** 发起调用的插件名 */
  readonly target: string;                                     /** 目标服务或事件名 */
  readonly reason: string;                                     /** 中文业务调用理由 */
  readonly loc?: string;                                       /** 可选编译期注入定位 */
}

/**
 * 解析 Bus 调用点对应的相对 src/ 源码路径:行号（编译期 __loc 直出，开发期首次捕获后 O(1) 缓存）。
 * 调用方：由 src/Bus.ts 经 Tracer 统一门面调用。
 * @param input 本次总线调用类别、调用方、目标、业务理由与可选编译期注入定位。
 * @returns 源码定位与可选预计算定宽列前缀。
 */
export function resolveBusCallSite(input: CallSiteQuery): CallSiteInfo {
  if (input.loc !== undefined && input.loc.length > 0) return { loc: input.loc, cols: '' };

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

/**
 * 仅返回 Bus 调用点对应的相对 src/ 源码路径:行号文本。
 * @param input 本次总线调用元数据。
 * @returns 相对 src/ 的源码文件:行号。
 */
export function resolveBusCallLocation(input: CallSiteQuery): string {
  return resolveBusCallSite(input).loc;
}
