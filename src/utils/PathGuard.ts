/**
 * 积木 AI 通用纯路径安全守卫（归属 `src/utils/`，零总线与零插件耦合，v0.8.106）：
 * 1. 核心职责：提供不跟随符号链接的 `lstat` 安全探测、核心密钥文件名拦截、跨平台根目录边界校验
 *    与相对路径段防穿越解析；
 * 2. 拥有常量与正则：`SAFE_WORKSPACE_ID_RE`、`RESERVED_DEVICE_RE`、`TEMP_FILE_PREFIX`、`SKIP_DIR_NAMES`；
 * 3. 上游调用方：供 `src/plugins/builtin-tools/`、`src/plugins/workspaces/`、`src/utils/ConfigUtils.ts`
 *    与 `src/utils/BoardAndRoomUtils.ts` 共享安全边界。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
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


// ======================================= 校验受控读写路径 =======================================

/** 拒绝 Windows 设备、数据流和尾点别名，避免同一段在不同系统指代不同文件。 */
export function 是否危险路径段(name: string): boolean {
  return RESERVED_DEVICE_RE.test(name) || /[:\0]|[. ]$/u.test(name);
}

function 拒绝越界路径(): never {
  throw Object.assign(new Error('目标不在安全访问范围内'), { statusCode: 403 });
}

interface 受控路径 {
  readonly rootPath: string;      /** 允许访问的目录 */
  readonly targetPath: string;    /** 实际目标 */
}

/** 逐级 lstat，不能只看最终的 realpath，否则会放行中间的链接或设备文件。 */
async function 校验路径链(input: 受控路径, allowMissing: boolean) {
  const root = path.resolve(input.rootPath);
  const target = path.resolve(input.targetPath);
  if (!严格位于目录内({ rootPath: root, targetPath: target, allowRoot: true })) 拒绝越界路径();
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  if (parts.some(是否危险路径段)) 拒绝越界路径();
  let cursor = root;
  let stat = await fsp.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) 拒绝越界路径();
  const realRoot = await fsp.realpath(root);
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      stat = await fsp.lstat(cursor);
    } catch (error) {
      if (allowMissing && error instanceof Error && 'code' in error && error.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) 拒绝越界路径();
    if (stat.isFile() && cursor !== target) 拒绝越界路径();
    const actual = await fsp.realpath(cursor);
    if (!严格位于目录内({ rootPath: realRoot, targetPath: actual, allowRoot: false })) 拒绝越界路径();
  }
  return { realPath: path.join(realRoot, ...parts), stat };
}

/** 校验已存在的文件或目录，返回真实位置及末端类型。 */
export async function 解析受控已存在实路径(input: 受控路径) {
  return 校验路径链(input, false);
}

/** 校验目标及所有已存在的祖先，创建缺失目录后应在写入前复核。 */
export async function 校验受控写入祖先(input: 受控路径): Promise<void> {
  await 校验路径链(input, true);
}

/** 按预算预读文件，只返回实际读取的字节。 */
export async function 读取文件前缀(filePath: string, limit: number): Promise<Buffer> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(limit);
    let received = 0;
    while (received < limit) {
      const { bytesRead } = await handle.read(buf, received, limit - received, received);
      if (bytesRead === 0) break;
      received += bytesRead;
    }
    return buf.subarray(0, received);
  } finally {
    await handle.close();
  }
}

/** 受控发布目录下的清单最大 1 MiB，读取期间变大也不能突破预算。 */
export async function 读取发布清单(rootPath: string): Promise<string> {
  const targetPath = path.join(rootPath, 'manifest.json');
  const file = await 解析受控已存在实路径({ rootPath, targetPath });
  const limit = 1024 * 1024;
  if (!file.stat.isFile() || file.stat.size > limit) return '';
  const buf = await 读取文件前缀(file.realPath, limit + 1);
  return buf.length > limit ? '' : buf.toString('utf8');
}
