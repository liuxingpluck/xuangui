/**
 * 玄圭 AI 本地文件与目录在线检查及本机资源管理器直开路由（归属 `ch_web_api` 插件目录，强制鉴权）：
 * 1. `GET /api/fs/inspect?path=<path>`：自动识别文件/文件夹，目录返回前 200 项，文本返回前 200KB，图片支持小图预览；
 * 2. `POST /api/fs/open-local`：仅限 `win32`/`darwin` 且本机回环请求时静默调用系统资源管理器打开目录或定位文件；
 * 3. 全部路由强制经 `httpCore.createAuthRouter` 鉴权，绝不暴露免登录公网入口。
 */
import * as childProcess from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import { resolveReleasesDir } from './ReleaseCenterRoutes.ts';
import { parseSharedDirsConfig } from './ShareRoutes.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 常量、类型与路径归一化辅助 =======================================

const MAX_DIR_ENTRIES = 200;
const MAX_TEXT_PREVIEW_BYTES = 200 * 1024;
const MAX_INLINE_IMAGE_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

const IMAGE_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

interface FsDirEntry {
  readonly name: string;             /** 条目名称 */
  readonly path: string;             /** 条目完整绝对路径 */
  readonly kind: 'dir' | 'file';     /** 条目类型（目录或文件） */
  readonly size: number;             /** 文件字节数（目录为 0） */
  readonly mtimeMs: number;          /** 最近修改毫秒时间戳 */
}

/** 将 `file://` URL 或原始系统路径规整为安全的绝对路径，拦截空字节与空输入。 */
function normalizeTargetPath(rawInput: string): string {
  let clean = rawInput.trim();
  if (clean.length === 0 || clean.includes('\0')) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 path 不能为空或包含非法字符' });
  }
  if (/^file:\/\//iu.test(clean)) {
    const hashIdx = clean.indexOf('#');
    if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
    const qIdx = clean.indexOf('?');
    if (qIdx >= 0) clean = clean.slice(0, qIdx);
    clean = clean.replace(/^file:\/\//iu, '');
    try { clean = decodeURIComponent(clean); } catch { /* 保留原始路径 */ }
    clean = clean.replace(/^\/([A-Za-z]:[\\/])/u, '$1');
  }
  if (/^[\\/]{2}/u.test(clean) || !clean || clean.replace(/^[A-Za-z]:[\\/]/u, '').includes(':')) {
    throw httpCore.createRouteError({ statusCode: 403, message: '禁止访问设备或网络路径' });
  }
  const resolved = path.resolve(clean);
  if (resolved.includes('\0')) {
    throw httpCore.createRouteError({ statusCode: 400, message: '路径包含非法字符' });
  }
  return resolved;
}

function blockedName(fileName: string): boolean {
  return pathGuard.是否敏感文件名({ fileName }) || pathGuard.是否危险路径段(fileName)
    || /^(?:\.git|\.gnupg|\.aws|config\.ya?ml|jimu(?:bots)?\.db.*|pairings\.json|id_ed25519.*)$/iu.test(fileName);
}

function inspectRoots(bus: Bus): string[] {
  const cfg = httpCore.readConfig(bus);
  const server = recordUtils.toPlainObject(cfg.raw.server);
  const extra: unknown[] = Array.isArray(server.fs_inspect_roots) ? server.fs_inspect_roots : [];
  const shared = parseSharedDirsConfig(cfg).items.filter((item) => item.enabled && item.read);
  const legacyShares: unknown[] = Array.isArray(cfg.raw.shared_dirs) ? cfg.raw.shared_dirs : [];
  const roots = [
    httpCore.getRuntimeDir(bus, 'channels', '定位渠道附件预览根目录'),
    httpCore.getRuntimeDir(bus, 'logs', '定位日志预览根目录'),
    resolveReleasesDir(bus), cfg.dev?.sourceDir, ...extra, ...shared.map((item) => item.path),
    ...legacyShares.map((raw) => recordUtils.toPlainObject(raw).path),
  ];
  return roots.filter((value): value is string => typeof value === 'string' && path.isAbsolute(value));
}

function hasBlockedPathText(targetPath: string): boolean {
  const diskRoot = path.parse(targetPath).root;
  const segments = path.relative(diskRoot, targetPath).split(path.sep);
  const restrictedSystemDir = /(?:^|[\\/])(?:windows[\\/]system32|etc[\\/]shadow)(?:[\\/]|$)/iu;
  return segments.some(blockedName) || restrictedSystemDir.test(targetPath);
}

async function inspectTarget(bus: Bus, targetPath: string, restricted: boolean) {
  if (hasBlockedPathText(targetPath)) {
    throw httpCore.createRouteError({ statusCode: 403, message: '拒绝访问敏感路径' });
  }
  let checkRoot = path.parse(targetPath).root;
  if (restricted) {
    const matched = inspectRoots(bus)
      .map((root) => path.resolve(root))
      .filter((root) => pathGuard.严格位于目录内({ rootPath: root, targetPath, allowRoot: true }))
      .sort((a, b) => b.length - a.length)[0];
    if (!matched) throw httpCore.createRouteError({ statusCode: 403, message: '目标不在允许预览的目录内' });
    checkRoot = matched;
  }
  const checked = await pathGuard.解析受控已存在实路径({ rootPath: checkRoot, targetPath });
  if (hasBlockedPathText(checked.realPath)) {
    throw httpCore.createRouteError({ statusCode: 403, message: '拒绝访问敏感路径' });
  }
  return checked.stat;
}

/** 读取目录前 200 项（目录在前、名称自然排序），跳过无权访问的单个子项。 */
async function readDirEntries(dirPath: string): Promise<{
  readonly entries: readonly FsDirEntry[];    /** 截断排序后的目录条目列表 */
  readonly totalCount: number;                /** 原始条目总数 */
  readonly truncated: boolean;                /** 是否超出 200 项上限 */
}> {
  const children = await fsp.readdir(dirPath, { withFileTypes: true });
  const dirents = children.filter((d) => !blockedName(d.name) && (d.isDirectory() || d.isFile()));
  const totalCount = dirents.length;
  const sorted = [...dirents].sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });
  const sliced = sorted.slice(0, MAX_DIR_ENTRIES);
  const entries: FsDirEntry[] = [];
  for (const d of sliced) {
    const childPath = path.join(dirPath, d.name);
    const kind: 'dir' | 'file' = d.isDirectory() ? 'dir' : 'file';
    const checked = await pathGuard.解析受控已存在实路径({
      rootPath: dirPath, targetPath: childPath,
    }).catch(() => undefined);
    if (!checked) continue;
    const size = kind === 'file' ? checked.stat.size : 0;
    const mtimeMs = Math.round(checked.stat.mtimeMs);
    entries.push({ name: d.name, path: childPath, kind, size, mtimeMs });
  }
  return { entries, totalCount, truncated: totalCount > MAX_DIR_ENTRIES };
}

/** 读取文件受控预览载荷（小图返回 Base64，文本返回前 200KB UTF-8，二进制返回元信息）。 */
async function inspectFilePayload(filePath: string, size: number, mtimeMs: number): Promise<Record<string, unknown>> {
  const ext = path.extname(filePath).toLowerCase();
  const imgMime = IMAGE_MIME_MAP[ext];
  if (imgMime !== undefined) {
    if (size <= MAX_INLINE_IMAGE_BYTES) {
      const buf = await pathGuard.读取文件前缀(filePath, size);
      const head = buf.subarray(0, 12).toString('hex');
      const signature = /^(?:89504e470d0a1a0a|ffd8ff|47494638|52494646.{8}57454250|424d|00000100)/u;
      if (!signature.test(head) && !(ext === '.svg' && /<svg\b/iu.test(buf.subarray(0, 1024).toString()))) {
        return { size, mtimeMs: Math.round(mtimeMs), binary: true, truncated: false };
      }
      return {
        size, mtimeMs: Math.round(mtimeMs), isImage: true, binary: false,
        imageDataUrl: `data:${imgMime};base64,${buf.toString('base64')}`,
      };
    }
    return {
      size, mtimeMs: Math.round(mtimeMs), isImage: true, binary: true,
      note: '图片体积超过 512 KB，建议直接复制路径或在本地资源管理器中打开查看',
    };
  }
  const toRead = Math.min(size, MAX_TEXT_PREVIEW_BYTES);
  const buf = await pathGuard.读取文件前缀(filePath, toRead);
  const sniffLen = Math.min(buf.length, BINARY_SNIFF_BYTES);
  const isBinary = buf.subarray(0, sniffLen).includes(0);
  if (isBinary) {
    return { size, mtimeMs: Math.round(mtimeMs), binary: true, truncated: false };
  }
  return {
    size, mtimeMs: Math.round(mtimeMs), encoding: 'utf8', binary: false,
    truncated: size > MAX_TEXT_PREVIEW_BYTES, content: buf.toString('utf8'),
  };
}

/** 静默无窗调用本机系统资源管理器打开文件夹或选中目标文件（仅 `win32`/`darwin`）。 */
function spawnLocalExplorer(targetPath: string, isDirectory: boolean): void {
  if (process.platform === 'win32') {
    const args = isDirectory ? [targetPath] : [`/select,${targetPath}`];
    const child = childProcess.spawn('explorer.exe', args, {
      windowsHide: true, detached: true, stdio: 'ignore',
    });
    child.unref();
    return;
  }
  if (process.platform === 'darwin') {
    const args = isDirectory ? [targetPath] : ['-R', targetPath];
    const child = childProcess.spawn('open', args, { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

/** 统一映射文件系统检查接口异常状态码。 */
async function sendFsError(
  reply: FastifyReply, err: unknown, canOpenLocal: boolean, fallbackMessage: string,
): Promise<void> {
  let code = '';
  if (typeof err === 'object' && err !== null) code = String(Reflect.get(err, 'code') ?? '');
  if (code === 'ENOENT') {
    await httpCore.fail(reply, 404, '目标路径不存在', { canOpenLocal });
    return;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    await httpCore.fail(reply, 403, '当前进程无权访问该路径', { canOpenLocal });
    return;
  }
  const mapped = httpCore.mapPluginRouteError({ err, fallbackMessage });
  await httpCore.fail(reply, mapped.statusCode, mapped.errorText, { canOpenLocal });
}


// ======================================= 2. 注册受鉴权的本地文件检查与打开路由 =======================================

/** 向 Fastify 实例注册受登录鉴权保护的 `GET /api/fs/inspect` 与 `POST /api/fs/open-local`。 */
export function registerFsInspectRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const auth = httpCore.createRoleAuthRouter(app, bus, ['boss_admin']);

  auth.get('/api/fs/inspect', async (req: FastifyRequest, reply: FastifyReply) => {
    const isDesktop = process.platform === 'win32' || process.platform === 'darwin';
    const origin = httpCore.resolveClientOrigin(req, httpCore.readConfig(bus));
    const canOpenLocal = isDesktop && origin.isLocal;
    try {
      const queryObj = recordUtils.toPlainObject(req.query);
      const rawPath = httpCore.readScalarQueryString({ query: queryObj, key: 'path', maxLength: 1024 }) ?? '';
      const targetPath = normalizeTargetPath(rawPath);
      const stat = await inspectTarget(bus, targetPath, origin.viaProxy);
      const parentRaw = path.dirname(targetPath);
      const parentPath = parentRaw !== targetPath ? parentRaw : '';
      if (stat.isDirectory()) {
        const dirData = await readDirEntries(targetPath);
        await reply.code(200).send({
          ok: true, kind: 'dir', path: targetPath, parentPath, canOpenLocal,
          totalCount: dirData.totalCount, truncated: dirData.truncated, entries: dirData.entries,
        });
        return;
      }
      if (!stat.isFile()) {
        await httpCore.fail(reply, 400, '目标不是常规文件或目录', { canOpenLocal });
        return;
      }
      const fileData = await inspectFilePayload(targetPath, stat.size, stat.mtimeMs);
      await reply.code(200).send({
        ok: true, kind: 'file', path: targetPath, parentPath, canOpenLocal, ...fileData,
      });
    } catch (err) {
      await sendFsError(reply, err, canOpenLocal, '读取目标路径信息失败');
    }
  });

  auth.post('/api/fs/open-local', async (req: FastifyRequest, reply: FastifyReply) => {
    const isDesktop = process.platform === 'win32' || process.platform === 'darwin';
    if (!httpCore.resolveClientOrigin(req, httpCore.readConfig(bus)).isLocal) {
      await httpCore.fail(reply, 403, '安全拦截：仅本机回环访问允许调用本地资源管理器');
      return;
    }
    if (!isDesktop) {
      await httpCore.fail(reply, 400, '当前服务端运行于非桌面系统，无法打开本地资源管理器');
      return;
    }
    const body = await httpCore.requireJsonBody(req, reply);
    if (body === undefined) return;
    try {
      const rawPath = httpCore.readOptionalBodyString({
        body, keys: ['path'], label: 'path', maxLength: 1024, trimNonEmpty: true,
      }) ?? '';
      const targetPath = normalizeTargetPath(rawPath);
      const stat = await inspectTarget(bus, targetPath, true);
      const isDir = stat.isDirectory();
      spawnLocalExplorer(targetPath, isDir);
      const kind = isDir ? 'dir' : 'file';
      await reply.code(200).send({ ok: true, opened: true, path: targetPath, kind });
    } catch (err) {
      await sendFsError(reply, err, true, '调用本地资源管理器失败');
    }
  });
}
