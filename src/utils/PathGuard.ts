/**
 * 积木 AI 通用纯路径安全守卫（归属 `src/utils/`，零总线与零插件耦合，v0.8.106）：
 * 1. 核心职责：提供不跟随符号链接的 `lstat` 安全探测、核心密钥文件名拦截、跨平台根目录边界校验
 *    与相对路径段防穿越解析；
 * 2. 拥有常量与正则：`SAFE_WORKSPACE_ID_RE`、`RESERVED_DEVICE_RE`、`TEMP_FILE_PREFIX`、`SKIP_DIR_NAMES`；
 * 3. 上游调用方：供 `src/plugins/builtin-tools/`、`src/plugins/workspaces/`、`src/utils/ConfigUtils.ts`
 *    与 `src/utils/BoardAndRoomUtils.ts` 共享安全边界。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';


// ======================================= 一、路径安全白名单与敏感名拦截常量 =======================================

const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const SECRET_PREFIXES = ['.env', 'id_rsa'];
const SECRET_SUFFIXES = ['.pem', '.key'];
/** 合法工作区安全单段标识、Windows 保留设备名、临时文件前缀与遍历跳过目录集合。 */
export const SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;
export const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;
export const TEMP_FILE_PREFIX = '.tmp-jimu-';
export const SKIP_DIR_NAMES = new Set<string>(['.git', 'node_modules']);


// ======================================= 二、符号链接探测、敏感名拦截与路径边界守卫 =======================================

/** 安全读取磁盘节点的 lstat 元信息（不跟随符号链接，节点不存在或无权限时返回 undefined）。 */
export function 安全读取链接状态(input: { readonly targetPath: string /** 目标磁盘路径 */ }): fs.Stats | undefined {
  try { return fs.lstatSync(input.targetPath); } catch { return undefined; }
}

/** 判断路径段或文件名是否命中核心密钥保护规则（拦截 .env*、.ssh、id_rsa*、*.pem、*.key）。 */
export function 是否敏感文件名(input: { readonly fileName: string /** 单段目录或文件名 */ }): boolean {
  const lower = input.fileName.toLowerCase();
  return lower === '.ssh' || SECRET_PREFIXES.some((p) => lower.startsWith(p))
    || SECRET_SUFFIXES.some((s) => lower.endsWith(s));
}

/** 校验目标磁盘路径是否严格位于指定根目录内部（Windows 平台自动按大小写不敏感比较）。 */
export function 严格位于目录内(input: {
  readonly rootPath: string;      /** 基准根目录路径 */
  readonly targetPath: string;    /** 待校验目标路径 */
  readonly allowRoot: boolean;    /** 是否允许等于根目录 */
}): boolean {
  const isWin = process.platform === 'win32';
  const root = isWin ? input.rootPath.toLowerCase() : input.rootPath;
  const target = isWin ? input.targetPath.toLowerCase() : input.targetPath;
  if (target === root) return input.allowRoot;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

/** 校验并切分相对工作区的安全路径段（拦截空字节、`..` 穿越、绝对路径与 Windows 盘符路径）。 */
export function 校验相对路径段(input: {
  readonly rawPath: string;       /** 原始输入相对路径 */
  readonly allowRoot: boolean;    /** 是否允许定位工作区根目录 */
}): string[] {
  const raw = input.rawPath;
  if (typeof raw !== 'string' || raw.includes('\0')) throw new Error('非法路径：path 必须为有效字符串');
  if (raw.startsWith('/') || raw.startsWith('\\') || DRIVE_PREFIX_RE.test(raw) || path.isAbsolute(raw)) {
    throw new Error('非法路径：禁止绝对路径或盘符路径');
  }
  if (raw === '' || raw === '.' || raw === './' || raw === '.\\') {
    if (!input.allowRoot) throw new Error('不允许对工作区根目录执行该操作');
    return [];
  }
  const cleanSegments: string[] = [];
  for (const part of raw.split(/[\\/]/u)) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error('非法路径：禁止使用 .. 越界访问');
    cleanSegments.push(part);
  }
  if (cleanSegments.length === 0 && !input.allowRoot) throw new Error('不允许对工作区根目录执行该操作');
  return cleanSegments;
}
