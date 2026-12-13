/**
 * 积木 AI HTTP 渠道原生局域网开放目录读写 API 与配置管理路由（归属 `ch_web_api` 插件目录）：
 * 1. 配置管理（严格本机回环或 Bearer 鉴权）：`GET/PUT /api/settings/shares`，原子写回 `config.yaml` 并热重载；
 * 2. 数据面高速接口（支持私网局域网免令牌直连或 Bearer 鉴权）：
 *    - `GET /api/shares`：列出已启用开放目录元数据（不外泄宿主机绝对路径）；
 *    - `GET /api/shares/:id/list`、`stat`、`read`（千兆流式 + Range / UTF-8 文本片段 JSON）；
 *    - `POST /api/shares/:id/search`、`write`（JSON utf8/base64）、`mkdir`；
 *    - `PUT /api/shares/:id/write`（独立 scoped 流式二进制写盘，突破 JSON 缓冲上限）；
 *    - `DELETE /api/shares/:id/delete`（需显式开启 `delete: true` 权限）。
 * 3. 安全边界（SEC-01 / SEC-03）：私网 IP 精准校验、`realpathSync.native` 根边界锁死、拒绝越界与符号链接逃逸。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`HttpCore.ts`、`utils/ConfigUtils.ts`、`utils/PathGuard.ts`。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type * as stream from 'node:stream';
import * as streamPromises from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as yaml from 'yaml';
import type { Bus } from '../../Bus.ts';
import type { ConfigSnapshot } from '../../types/Types.ts';
import * as configUtils from '../../utils/ConfigUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

//==========================================================
//  1. 常量、配置契约与 MIME 映射表
//==========================================================

/** 合法开放目录标识正则（1~48 位字母、数字、下划线或短横线）。 */
const SAFE_SHARE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;
/** 单次文本片段读取默认字节数（256 KiB）。 */
const DEFAULT_TEXT_MAX_BYTES = 256 * 1024;
/** 单次文本片段读取硬上限（4 MiB）。 */
const HARD_TEXT_MAX_BYTES = 4 * 1024 * 1024;
/** 递归搜索默认返回条数与上限。 */
const DEFAULT_SEARCH_MAX_RESULTS = 100;
/** 递归搜索最大允许返回条数。 */
const HARD_SEARCH_MAX_RESULTS = 1000;
/** 递归搜索默认最大深度与上限。 */
const DEFAULT_SEARCH_MAX_DEPTH = 10;
/** 递归搜索最大允许深度。 */
const HARD_SEARCH_MAX_DEPTH = 20;
/** 递归搜索自动跳过的缓存与依赖目录小写集合。 */
const SEARCH_SKIP_DIRS = new Set<string>([
  '.git', 'node_modules', 'cache', '.cache', '__pycache__', '.venv', 'venv',
  'dist', 'build', 'target', '$recycle.bin', 'system volume information',
]);
/** 常见文件后缀到响应 MIME 类型映射表。 */
const SHARE_MIME_MAP = new Map<string, string>([
  ['.txt', 'text/plain; charset=utf-8'], ['.log', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'], ['.csv', 'text/csv; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.yaml', 'application/yaml; charset=utf-8'],
  ['.yml', 'application/yaml; charset=utf-8'], ['.xml', 'application/xml; charset=utf-8'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.bmp', 'image/bmp'], ['.pdf', 'application/pdf'],
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm'], ['.mov', 'video/quicktime'],
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'],
  ['.zip', 'application/zip'], ['.gz', 'application/gzip'], ['.tar', 'application/x-tar'],
]);

/** 单条局域网开放目录配置结构。 */
export interface SharedDirItem {
  readonly id: string;                                                /** 开放目录唯一标识 */
  readonly name: string;                                              /** 中文展示名称 */
  readonly path: string;                                              /** 宿主机绝对根目录路径 */
  readonly enabled: boolean;                                          /** 是否启用对外访问 */
  readonly read: boolean;                                             /** 是否允许读取与列举 */
  readonly write: boolean;                                            /** 是否允许写入与建目录 */
  readonly delete: boolean;                                           /** 是否允许删除文件或目录 */
}

/** 局域网开放目录整体配置结构。 */
export interface SharedDirsConfig {
  readonly lanNoToken: boolean;                                       /** 是否允许私网局域网 IP 免令牌直连 */
  readonly items: readonly SharedDirItem[];                           /** 开放目录配置列表 */
}

/** 已解析通过安全边界校验的目标路径结果。 */
interface ResolvedShareTarget {
  readonly share: SharedDirItem;                                      /** 命中的开放目录项 */
  readonly realRoot: string;                                          /** 真实解析后的根目录路径 */
  readonly absTarget: string;                                         /** 规范化后的目标绝对路径 */
  readonly relPath: string;                                           /** 正斜杠相对路径（根为空串） */
}

/** 目录条目摘要结构（供 list 与 search 复用）。 */
interface ShareEntryItem {
  readonly name: string;                                              /** 文件或目录名称 */
  readonly type: 'file' | 'dir';                                      /** 条目类型 */
  readonly size: number;                                              /** 文件字节数（目录为 0） */
  readonly mtimeMs: number;                                           /** 最后修改毫秒时间戳 */
  readonly relPath: string;                                           /** 相对开放根目录路径 */
}

//==========================================================
//  2. 配置解析、校验、无损写回与私网鉴权
//==========================================================

/** 从配置快照中无损提取局域网开放目录配置（兼容 snake_case 与 camelCase）。 */
export function parseSharedDirsConfig(config: ConfigSnapshot): SharedDirsConfig {
  const rawSection = recordUtils.toPlainObject(config.raw.shared_dirs ?? config.raw.sharedDirs);
  let lanNoToken = false;
  if (typeof rawSection.lan_no_token === 'boolean') lanNoToken = rawSection.lan_no_token;
  else if (typeof rawSection.lanNoToken === 'boolean') lanNoToken = rawSection.lanNoToken;

  const rawItems = rawSection.items;
  if (!Array.isArray(rawItems)) return { lanNoToken, items: [] };
  const items: SharedDirItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawItems) {
    if (!recordUtils.isPlainObject(entry)) continue;
    const id = recordUtils.readStringField({ record: entry, keys: ['id'] });
    const dirPath = recordUtils.readStringField({ record: entry, keys: ['path'] });
    if (!SAFE_SHARE_ID_RE.test(id) || seen.has(id) || dirPath.length === 0) continue;
    seen.add(id);
    const name = recordUtils.readStringField({ record: entry, keys: ['name'] }) || id;
    items.push({
      id, name, path: dirPath,
      enabled: entry.enabled !== false,
      read: entry.read !== false,
      write: entry.write === true,
      delete: entry.delete === true,
    });
  }
  return { lanNoToken, items };
}

/** 严格校验前端提交的开放目录配置载荷（失败抛出 400 状态码错误）。 */
function validateSharedDirsPayload(rawBody: unknown): SharedDirsConfig {
  // 1. 校验顶层对象与 lanNoToken 开关
  if (!recordUtils.isPlainObject(rawBody)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
  }
  const rawLan = rawBody.lanNoToken ?? rawBody.lan_no_token;
  if (rawLan !== undefined && typeof rawLan !== 'boolean') {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 lanNoToken 必须为布尔值' });
  }
  if (!Array.isArray(rawBody.items)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 items 必须为数组' });
  }


  // 2. 逐项校验开放目录 ID 唯一性、绝对路径合法性与读写删权限布尔值
  const items: SharedDirItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawBody.items.length; i += 1) {
    const rawItem: unknown = rawBody.items[i];
    if (!recordUtils.isPlainObject(rawItem)) {
      throw httpCore.createRouteError({ statusCode: 400, message: `items[${String(i)}] 必须为对象` });
    }
    const id = recordUtils.readStringField({ record: rawItem, keys: ['id'] });
    const badId = !SAFE_SHARE_ID_RE.test(id)
      || recordUtils.RESERVED_PROTO_KEYS.has(id)
      || pathGuard.RESERVED_DEVICE_RE.test(id);
    if (badId) {
      throw httpCore.createRouteError({
        statusCode: 400, message: `开放目录 ID 非法（仅允许 1~48 位字母/数字/_/-）：${id}`,
      });
    }
    if (seen.has(id)) {
      throw httpCore.createRouteError({ statusCode: 400, message: `开放目录 ID 重复：${id}` });
    }
    seen.add(id);
    const dirPath = recordUtils.readStringField({ record: rawItem, keys: ['path'] });
    if (dirPath.length === 0 || dirPath.includes('\0') || !path.isAbsolute(dirPath)) {
      throw httpCore.createRouteError({ statusCode: 400, message: `开放目录 ${id} 的 path 必须为合法绝对路径` });
    }
    const name = recordUtils.readStringField({ record: rawItem, keys: ['name'] }) || id;
    items.push({
      id, name, path: dirPath,
      enabled: rawItem.enabled !== false,
      read: rawItem.read !== false,
      write: rawItem.write === true,
      delete: rawItem.delete === true,
    });
  }
  return { lanNoToken: rawLan === true, items };
}

/** 将开放目录配置无损写回磁盘 `config.yaml`（原地保留其他节点、密钥与注释）。 */
function writeSharedDirsToConfigYaml(configPath: string, nextCfg: SharedDirsConfig): void {
  const defaultYaml = 'shared_dirs:\n  lan_no_token: true\n  items: []\n';
  const rawYaml = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : defaultYaml;
  let doc = yaml.parseDocument(rawYaml);
  if (doc.contents !== null && !yaml.isMap(doc.contents)) doc = yaml.parseDocument(defaultYaml);
  doc.delete('sharedDirs');
  const yamlItems = nextCfg.items.map((item) => ({
    id: item.id, name: item.name, path: item.path,
    enabled: item.enabled, read: item.read, write: item.write, delete: item.delete,
  }));
  doc.set('shared_dirs', doc.createNode({ lan_no_token: nextCfg.lanNoToken, items: yamlItems }));
  configUtils.原子写入文件({ filePath: configPath, content: doc.toString() });
}

/** 判定客户端源 IP 是否属于本机回环或 RFC1918 私网局域网地址（兼容 IPv4-mapped IPv6）。 */
export function isLanClientIp(rawIp: string | undefined): boolean {
  if (typeof rawIp !== 'string') return false;
  let clean = rawIp.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) clean = clean.slice(7);
  if (clean === '::1' || clean.startsWith('127.')) return true;
  if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
  if (!clean.startsWith('172.')) return false;
  const parts = clean.split('.');
  if (parts.length !== 4) return false;
  const second = Number(parts[1]);
  return Number.isInteger(second) && second >= 16 && second <= 31;
}

/** 校验数据面共享目录访问权限：本机/Bearer 鉴权通过，或开启局域网免令牌且为私网 IP。 */
function assertShareDataAuthorized(input: {
  readonly bus: Bus;                                                  /** 强类型总线门面 */
  readonly req: FastifyRequest;                                       /** Fastify 请求对象 */
}): SharedDirsConfig {
  const config = input.bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照校验开放目录访问鉴权',
  });
  const sharesCfg = parseSharedDirsConfig(config);
  if (httpCore.checkHttpAuth({ req: input.req, config }).verified) return sharesCfg;
  if (sharesCfg.lanNoToken && isLanClientIp(input.req.ip)) return sharesCfg;
  throw httpCore.createRouteError({ statusCode: 401, message: '未授权的开放目录访问请求' });
}

//==========================================================
//  3. 路径安全边界、权限检查与流式读写辅助
//==========================================================

/** 校验目标目录权限，并基于 `realpathSync.native` 锁死相对路径严格落在开放根目录内。 */
function resolveShareTarget(input: {
  readonly sharesCfg: SharedDirsConfig;                               /** 开放目录配置 */
  readonly shareId: string;                                           /** 目标共享 ID */
  readonly rawRelPath: string;                                        /** 客户端传入相对路径 */
  readonly perm: 'read' | 'write' | 'delete';                         /** 本次操作所需权限 */
  readonly allowRoot: boolean;                                        /** 是否允许定位根目录 */
  readonly mustExist: boolean;                                        /** 目标是否必须已存在 */
}): ResolvedShareTarget {
  // 1. 校验共享项存在、启用状态、操作权限与真实根目录存在性
  const share = input.sharesCfg.items.find((item) => item.id === input.shareId);
  if (share === undefined) throw httpCore.createRouteError({ statusCode: 404, message: '开放目录不存在' });
  if (!share.enabled) throw httpCore.createRouteError({ statusCode: 403, message: '该开放目录未启用' });
  if (!share[input.perm]) {
    throw httpCore.createRouteError({ statusCode: 403, message: `该开放目录未开启 ${input.perm} 权限` });
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(share.path);
    if (!fs.statSync(realRoot).isDirectory()) throw new Error('not_dir');
  } catch {
    throw httpCore.createRouteError({ statusCode: 503, message: '开放目录根路径当前不可用' });
  }


  // 2. 校验相对路径段防穿越并拦截 Windows 保留设备名
  let segments: string[];
  try {
    segments = pathGuard.校验相对路径段({ rawPath: input.rawRelPath, allowRoot: input.allowRoot });
  } catch (err) {
    throw httpCore.createRouteError({ statusCode: 400, message: recordUtils.getErrorMessage(err) });
  }
  if (segments.some((seg) => pathGuard.RESERVED_DEVICE_RE.test(seg))) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法文件名：命中系统保留设备名' });
  }
  const absTarget = segments.length > 0 ? path.resolve(realRoot, ...segments) : realRoot;
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: absTarget, allowRoot: input.allowRoot })) {
    throw httpCore.createRouteError({ statusCode: 403, message: '路径越界拦截' });
  }


  // 3. 依据存在性要求校验符号链接真实落点仍在根目录内部
  const existingLstat = pathGuard.安全读取链接状态({ targetPath: absTarget });
  if (existingLstat !== undefined) {
    let realTarget: string;
    try { realTarget = fs.realpathSync.native(absTarget); }
    catch { throw httpCore.createRouteError({ statusCode: 403, message: '路径越界拦截' }); }
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realTarget, allowRoot: input.allowRoot })) {
      throw httpCore.createRouteError({ statusCode: 403, message: '符号链接越界拦截' });
    }
    return { share, realRoot, absTarget: realTarget, relPath: segments.join('/') };
  }
  if (input.mustExist) {
    throw httpCore.createRouteError({ statusCode: 404, message: '目标文件或目录不存在' });
  }
  assertNearestAncestorWithinRoot(realRoot, path.dirname(absTarget));
  return { share, realRoot, absTarget, relPath: segments.join('/') };
}

/** 沿父目录向上找到最近已存在祖先并校验其真实路径严格落在共享根目录内。 */
function assertNearestAncestorWithinRoot(realRoot: string, startDir: string): void {
  let cursor = startDir;
  for (let depth = 0; depth < 64; depth += 1) {
    if (pathGuard.安全读取链接状态({ targetPath: cursor }) !== undefined) {
      let realAncestor: string;
      try { realAncestor = fs.realpathSync.native(cursor); }
      catch { throw httpCore.createRouteError({ statusCode: 403, message: '父目录路径越界拦截' }); }
      if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realAncestor, allowRoot: true })) {
        throw httpCore.createRouteError({ statusCode: 403, message: '父目录符号链接越界拦截' });
      }
      return;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  throw httpCore.createRouteError({ statusCode: 403, message: '父目录路径越界拦截' });
}

/** 将异常映射为安全 JSON 响应（不暴露宿主机绝对路径）。 */
async function replyShareError(reply: FastifyReply, err: unknown, fallbackMsg: string): Promise<void> {
  const code = httpCore.readErrorStatusCode(err);
  if (code === 400 || code === 401 || code === 403 || code === 404 || code === 416 || code === 503) {
    await reply.code(code).send({ ok: false, error: recordUtils.getErrorMessage(err) });
    return;
  }
  await reply.code(500).send({ ok: false, error: fallbackMsg });
}

/** 规范化有限非负整数查询参数（非法或超界时钳制到默认/上限范围）。 */
function parseBoundedInt(raw: unknown, fallback: number, minVal: number, maxVal: number): number {
  const num = typeof raw === 'string' && raw.trim().length > 0 ? Number(raw) : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(minVal, Math.min(maxVal, Math.floor(num)));
}

/** 解析请求中的扩展名过滤参数（支持字符串逗号分隔或字符串数组）。 */
function parseExtFilter(rawExt: unknown): Set<string> | undefined {
  let rawList: string[] = [];
  if (typeof rawExt === 'string') rawList = rawExt.split(',');
  else if (Array.isArray(rawExt)) rawList = rawExt.filter((v): v is string => typeof v === 'string');
  const clean = rawList
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
    .map((s) => (s.startsWith('.') ? s : `.${s}`));
  return clean.length > 0 ? new Set(clean) : undefined;
}

/** 根据文件后缀推断响应 Content-Type（未知一律返回二进制流）。 */
function resolveFileMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return SHARE_MIME_MAP.get(ext) ?? 'application/octet-stream';
}

/** 解析单区间 HTTP `Range: bytes=start-end` 头（无 Range 返回 undefined，非法抛 416）。 */
function parseSingleByteRange(rangeHeader: string | undefined, totalSize: number): {
  readonly start: number;                                             /** 起始字节偏移 */
  readonly end: number;                                               /** 结束字节偏移（含） */
} | undefined {
  if (typeof rangeHeader !== 'string' || rangeHeader.trim().length === 0) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
  if (match === null || totalSize <= 0) {
    throw httpCore.createRouteError({ statusCode: 416, message: '请求的字节区间超出文件范围' });
  }
  const startStr = match[1] ?? '';
  const endStr = match[2] ?? '';
  if (startStr.length === 0 && endStr.length === 0) {
    throw httpCore.createRouteError({ statusCode: 416, message: '请求的字节区间格式无效' });
  }
  let start: number;
  let end = totalSize - 1;
  if (startStr.length === 0) {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
      throw httpCore.createRouteError({ statusCode: 416, message: '请求的字节区间超出文件范围' });
    }
    start = Math.max(0, totalSize - suffixLen);
  } else {
    start = Number(startStr);
    if (endStr.length > 0) end = Math.min(totalSize - 1, Number(endStr));
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= totalSize) {
    throw httpCore.createRouteError({ statusCode: 416, message: '请求的字节区间超出文件范围' });
  }
  return { start, end };
}

/** 读取文件指定偏移与长度的 UTF-8 文本片段。 */
async function readTextSlice(filePath: string, offset: number, maxBytes: number): Promise<{
  readonly content: string;                                           /** 解码后的 UTF-8 文本片段 */
  readonly size: number;                                              /** 文件总字节数 */
  readonly offset: number;                                            /** 实际起始偏移 */
  readonly bytesRead: number;                                         /** 实际读取字节数 */
  readonly truncated: boolean;                                        /** 之后是否仍有剩余内容 */
}> {
  const fh = await fsp.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const size = st.size;
    const safeOffset = Math.min(offset, size);
    const toRead = Math.max(0, Math.min(maxBytes, size - safeOffset));
    if (toRead === 0) return { content: '', size, offset: safeOffset, bytesRead: 0, truncated: false };
    const buf = Buffer.allocUnsafe(toRead);
    const res = await fh.read(buf, 0, toRead, safeOffset);
    const content = buf.subarray(0, res.bytesRead).toString('utf8');
    return {
      content, size, offset: safeOffset, bytesRead: res.bytesRead,
      truncated: safeOffset + res.bytesRead < size,
    };
  } finally {
    await fh.close();
  }
}

/** 执行广度优先递归搜索（自动跳过无关巨目录与越界符号链接，保障速度与安全）。 */
async function searchShareDirectory(input: {
  readonly realRoot: string;                                          /** 真实开放根目录 */
  readonly startAbs: string;                                          /** 搜索起始绝对目录 */
  readonly startRel: string;                                          /** 搜索起始相对路径 */
  readonly queryLower: string;                                        /** 小写关键字 */
  readonly extSet: ReadonlySet<string> | undefined;                   /** 可选后缀白名单 */
  readonly maxResults: number;                                        /** 最大结果数 */
  readonly maxDepth: number;                                          /** 最大递归深度 */
}): Promise<{ readonly matches: ShareEntryItem[]; readonly truncated: boolean }> {
  const matches: ShareEntryItem[] = [];
  let truncated = false;
  const queue: { readonly absDir: string; readonly relDir: string; readonly depth: number }[] = [
    { absDir: input.startAbs, relDir: input.startRel, depth: 0 },
  ];

  while (queue.length > 0 && !truncated) {
    const cur = queue.shift();
    if (cur === undefined) break;
    let dirents: fs.Dirent[];
    try { dirents = await fsp.readdir(cur.absDir, { withFileTypes: true }); }
    catch { continue; }
    for (const dirent of dirents) {
      if (dirent.name.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
      const isDir = dirent.isDirectory();
      const lowerName = dirent.name.toLowerCase();
      if (isDir && SEARCH_SKIP_DIRS.has(lowerName)) continue;
      if (dirent.isSymbolicLink()) continue;
      const itemRel = cur.relDir.length > 0 ? `${cur.relDir}/${dirent.name}` : dirent.name;
      const itemAbs = path.join(cur.absDir, dirent.name);
      if (isDir && cur.depth < input.maxDepth) {
        queue.push({ absDir: itemAbs, relDir: itemRel, depth: cur.depth + 1 });
      }
      const nameHit = input.queryLower.length === 0 || lowerName.includes(input.queryLower);
      const extHit = input.extSet === undefined || (!isDir && input.extSet.has(path.extname(lowerName)));
      if (!nameHit || !extHit) continue;
      const st = await fsp.stat(itemAbs).catch(() => undefined);
      if (st === undefined) continue;
      matches.push({
        name: dirent.name, type: isDir ? 'dir' : 'file',
        size: isDir ? 0 : st.size, mtimeMs: Math.trunc(st.mtimeMs), relPath: itemRel,
      });
      if (matches.length >= input.maxResults) { truncated = true; break; }
    }
  }
  return { matches, truncated };
}

/** 原子流式写入上传数据流到目标路径（先写临时文件再原子重命名，失败自动清理）。 */
async function streamWriteAtomic(input: {
  readonly targetAbs: string;                                         /** 目标落盘路径 */
  readonly bodyStream: stream.Readable;                               /** 原始请求可读流 */
}): Promise<number> {
  const parentDir = path.dirname(input.targetAbs);
  await fsp.mkdir(parentDir, { recursive: true });
  const tmpName = `${pathGuard.TEMP_FILE_PREFIX}share-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(parentDir, tmpName);
  try {
    await streamPromises.pipeline(input.bodyStream, fs.createWriteStream(tmpPath));
    const st = await fsp.stat(tmpPath);
    await fsp.rename(tmpPath, input.targetAbs);
    return st.size;
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

//==========================================================
//  4. 路由总装入口（配置管理 + 数据面读写 + 独立流式上传插件）
//==========================================================

/** 注册原生局域网开放目录配置管理与高速数据面全部 HTTP 路由。 */
export function registerShareRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;

  // 1. 系统设置管理接口（严格仅限本机回环或有效 Bearer 令牌）
  app.get('/api/settings/shares', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取局域网开放目录配置供设置页展示',
    });
    const sharesCfg = parseSharedDirsConfig(config);
    return { ok: true, lanNoToken: sharesCfg.lanNoToken, items: sharesCfg.items };
  });

  app.put('/api/settings/shares', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    try {
      const nextCfg = validateSharedDirsPayload(req.body);
      const configPath = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'configPath', reason: '读取 config.yaml 路径以保存开放目录配置',
      });
      if (configPath.trim().length === 0) {
        await reply.code(500).send({ ok: false, error: '当前运行模式未绑定可写入的配置文件路径' });
        return;
      }
      writeSharedDirsToConfigYaml(configPath, nextCfg);
      const reloaded = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'reloadConfig', args: [], reason: '保存开放目录配置后立即热重载',
      });
      const latest = parseSharedDirsConfig(reloaded);
      await reply.code(200).send({ ok: true, lanNoToken: latest.lanNoToken, items: latest.items });
    } catch (err) {
      await replyShareError(reply, err, '保存开放目录配置失败');
    }
  });


  // 2. 数据面元数据、列举、统计与流式/文本读取接口
  app.get('/api/shares', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shares = sharesCfg.items
        .filter((item) => item.enabled)
        .map((item) => ({
          id: item.id, name: item.name, enabled: item.enabled,
          read: item.read, write: item.write, delete: item.delete,
        }));
      await reply.code(200).send({ ok: true, count: shares.length, shares });
    } catch (err) {
      await replyShareError(reply, err, '读取开放目录清单失败');
    }
  });

  app.get('/api/shares/:id/list', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const rawRel = httpCore.readScalarQueryString({ query: recordUtils.toPlainObject(req.query), key: 'path' }) ?? '';
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'read', allowRoot: true, mustExist: true,
      });
      const dirStat = await fsp.stat(target.absTarget);
      if (!dirStat.isDirectory()) {
        await reply.code(400).send({ ok: false, error: '目标路径不是目录' });
        return;
      }
      const dirents = await fsp.readdir(target.absTarget, { withFileTypes: true });
      const entries: ShareEntryItem[] = [];
      for (const dirent of dirents) {
        if (dirent.name.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
        const itemAbs = path.join(target.absTarget, dirent.name);
        const st = await fsp.stat(itemAbs).catch(() => undefined);
        if (st === undefined) continue;
        const isDir = st.isDirectory();
        const relPath = target.relPath.length > 0 ? `${target.relPath}/${dirent.name}` : dirent.name;
        entries.push({
          name: dirent.name, type: isDir ? 'dir' : 'file',
          size: isDir ? 0 : st.size, mtimeMs: Math.trunc(st.mtimeMs), relPath,
        });
      }
      entries.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      await reply.code(200).send({
        ok: true, share: target.share.id, path: target.relPath, count: entries.length, entries,
      });
    } catch (err) {
      await replyShareError(reply, err, '列举开放目录失败');
    }
  });

  app.get('/api/shares/:id/stat', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const rawRel = httpCore.readScalarQueryString({ query: recordUtils.toPlainObject(req.query), key: 'path' }) ?? '';
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'read', allowRoot: true, mustExist: true,
      });
      const st = await fsp.stat(target.absTarget);
      const itemType: 'dir' | 'file' = st.isDirectory() ? 'dir' : 'file';
      await reply.code(200).send({
        ok: true, share: target.share.id, path: target.relPath, exists: true,
        type: itemType, size: itemType === 'dir' ? 0 : st.size,
        mtimeMs: Math.trunc(st.mtimeMs), ctimeMs: Math.trunc(st.ctimeMs),
      });
    } catch (err) {
      await replyShareError(reply, err, '查询文件元信息失败');
    }
  });

  app.get('/api/shares/:id/read', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const query = recordUtils.toPlainObject(req.query);
      const rawRel = httpCore.readScalarQueryString({ query, key: 'path' }) ?? '';
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'read', allowRoot: false, mustExist: true,
      });
      const st = await fsp.stat(target.absTarget);
      if (!st.isFile()) {
        await reply.code(400).send({ ok: false, error: '目标路径不是普通文件' });
        return;
      }
      const mode = httpCore.readScalarQueryString({ query, key: 'mode' }) ?? '';
      if (mode === 'text') {
        const offset = parseBoundedInt(query.offset, 0, 0, st.size);
        const maxBytes = parseBoundedInt(query.maxBytes, DEFAULT_TEXT_MAX_BYTES, 1, HARD_TEXT_MAX_BYTES);
        const slice = await readTextSlice(target.absTarget, offset, maxBytes);
        await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, ...slice });
        return;
      }
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const range = parseSingleByteRange(rangeHeader, st.size);
      const mime = resolveFileMime(target.absTarget);
      const safeFileName = encodeURIComponent(path.basename(target.absTarget));
      void reply.header('Accept-Ranges', 'bytes');
      void reply.header('Content-Type', mime);
      void reply.header('Content-Disposition', `inline; filename*=UTF-8''${safeFileName}`);
      if (range !== undefined) {
        const chunkLen = range.end - range.start + 1;
        void reply.header('Content-Range', `bytes ${String(range.start)}-${String(range.end)}/${String(st.size)}`);
        void reply.header('Content-Length', String(chunkLen));
        await reply.code(206).send(fs.createReadStream(target.absTarget, { start: range.start, end: range.end }));
        return;
      }
      void reply.header('Content-Length', String(st.size));
      await reply.code(200).send(fs.createReadStream(target.absTarget));
    } catch (err) {
      await replyShareError(reply, err, '读取开放目录文件失败');
    }
  });


  // 3. 数据面递归搜索、JSON 文本/Base64 写入、建目录与删除路由
  app.post('/api/shares/:id/search', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const body = recordUtils.toPlainObject(req.body);
      const rawRel = recordUtils.readStringField({ record: body, keys: ['path'] });
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'read', allowRoot: true, mustExist: true,
      });
      const st = await fsp.stat(target.absTarget);
      if (!st.isDirectory()) {
        await reply.code(400).send({ ok: false, error: '搜索起始路径不是目录' });
        return;
      }
      const startedAt = performance.now();
      const queryLower = recordUtils.readStringField({ record: body, keys: ['query'] }).toLowerCase();
      const extSet = parseExtFilter(body.ext);
      const maxResults = parseBoundedInt(body.maxResults, DEFAULT_SEARCH_MAX_RESULTS, 1, HARD_SEARCH_MAX_RESULTS);
      const maxDepth = parseBoundedInt(body.maxDepth, DEFAULT_SEARCH_MAX_DEPTH, 0, HARD_SEARCH_MAX_DEPTH);
      const result = await searchShareDirectory({
        realRoot: target.realRoot, startAbs: target.absTarget, startRel: target.relPath,
        queryLower, extSet, maxResults, maxDepth,
      });
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      await reply.code(200).send({
        ok: true, share: target.share.id, path: target.relPath,
        count: result.matches.length, truncated: result.truncated, elapsedMs, matches: result.matches,
      });
    } catch (err) {
      await replyShareError(reply, err, '搜索开放目录失败');
    }
  });

  app.post('/api/shares/:id/write', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      if (!recordUtils.isPlainObject(req.body)) {
        await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
        return;
      }
      const body = recordUtils.toPlainObject(req.body);
      const rawRel = recordUtils.readStringField({ record: body, keys: ['path'] });
      if (typeof body.content !== 'string') {
        await reply.code(400).send({ ok: false, error: '参数 content 必须为字符串' });
        return;
      }
      const encoding = body.encoding === 'base64' ? 'base64' : 'utf8';
      const append = body.append === true;
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'write', allowRoot: false, mustExist: false,
      });
      const buf = Buffer.from(body.content, encoding);
      await fsp.mkdir(path.dirname(target.absTarget), { recursive: true });
      if (append) {
        await fsp.appendFile(target.absTarget, buf);
      } else {
        const tmpName = `${pathGuard.TEMP_FILE_PREFIX}share-${crypto.randomBytes(6).toString('hex')}`;
        const tmpPath = path.join(path.dirname(target.absTarget), tmpName);
        await fsp.writeFile(tmpPath, buf);
        await fsp.rename(tmpPath, target.absTarget);
      }
      const finalStat = await fsp.stat(target.absTarget);
      await reply.code(200).send({
        ok: true, share: target.share.id, path: target.relPath,
        size: finalStat.size, bytesWritten: buf.byteLength,
      });
    } catch (err) {
      await replyShareError(reply, err, '写入开放目录文件失败');
    }
  });

  app.post('/api/shares/:id/mkdir', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const body = recordUtils.toPlainObject(req.body);
      const rawRel = recordUtils.readStringField({ record: body, keys: ['path'] });
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'write', allowRoot: false, mustExist: false,
      });
      await fsp.mkdir(target.absTarget, { recursive: true });
      await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, created: true });
    } catch (err) {
      await replyShareError(reply, err, '创建目录失败');
    }
  });

  app.delete('/api/shares/:id/delete', async (req, reply) => {
    try {
      const sharesCfg = assertShareDataAuthorized({ bus, req });
      const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const rawRel = httpCore.readScalarQueryString({ query: recordUtils.toPlainObject(req.query), key: 'path' }) ?? '';
      const target = resolveShareTarget({
        sharesCfg, shareId, rawRelPath: rawRel, perm: 'delete', allowRoot: false, mustExist: true,
      });
      await fsp.rm(target.absTarget, { recursive: true, force: false });
      await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, deleted: true });
    } catch (err) {
      await replyShareError(reply, err, '删除开放目录条目失败');
    }
  });


  // 4. 独立 Scoped 插件承载 PUT 原始二进制流式上传（不影响全局 JSON 解析器）
  void app.register(async (rawApp) => {
    rawApp.removeAllContentTypeParsers();
    rawApp.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    rawApp.put('/api/shares/:id/write', async (req, reply) => {
      try {
        const sharesCfg = assertShareDataAuthorized({ bus, req });
        const shareId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
        const rawRel = httpCore.readScalarQueryString({
          query: recordUtils.toPlainObject(req.query), key: 'path',
        }) ?? '';
        const target = resolveShareTarget({
          sharesCfg, shareId, rawRelPath: rawRel, perm: 'write', allowRoot: false, mustExist: false,
        });
        const bodyStream = req.body as stream.Readable;
        const size = await streamWriteAtomic({ targetAbs: target.absTarget, bodyStream });
        await reply.code(200).send({
          ok: true, share: target.share.id, path: target.relPath, size, bytesWritten: size,
        });
      } catch (err) {
        await replyShareError(reply, err, '流式上传文件失败');
      }
    });
  });
}
