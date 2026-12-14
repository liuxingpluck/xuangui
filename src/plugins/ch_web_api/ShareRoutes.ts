/**
 * 积木 AI HTTP 渠道原生局域网开放目录读写 API 与配置管理路由（归属 `ch_web_api` 插件目录）：
 * 1. 配置管理（严格本机回环或 Bearer 鉴权）：`GET/PUT /api/settings/shares`，原子写回 `config.yaml` 并热重载；
 * 2. 数据面高速接口（私网局域网免令牌直连或 Bearer 鉴权）：list / stat / read / search / write / mkdir / delete；
 * 3. 安全边界（SEC-01 / SEC-03）：私网 IP 精准校验、`realpathSync.native` 根边界锁死、拒绝越界与符号链接逃逸。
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


// ======================================= 1. 常量、配置契约与 MIME 映射表 =======================================

/** 开放目录标识与读写搜索边界常量。 */
const SAFE_SHARE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;
const DEFAULT_TEXT_MAX_BYTES = 256 * 1024;
const HARD_TEXT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_SEARCH_MAX_RESULTS = 100;
const HARD_SEARCH_MAX_RESULTS = 1000;
const DEFAULT_SEARCH_MAX_DEPTH = 10;
const HARD_SEARCH_MAX_DEPTH = 20;
const SHARE_KNOWN_ERR_CODES = new Set([400, 401, 403, 404, 416, 503]);

/** 递归搜索自动跳过的缓存与依赖目录小写集合。 */
const SEARCH_SKIP_DIRS = new Set([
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
  readonly id: string;          /** 开放目录唯一标识 */
  readonly name: string;        /** 中文展示名称 */
  readonly path: string;        /** 宿主机绝对根目录路径 */
  readonly enabled: boolean;    /** 是否启用对外访问 */
  readonly read: boolean;       /** 是否允许读取与列举 */
  readonly write: boolean;      /** 是否允许写入与建目录 */
  readonly delete: boolean;     /** 是否允许删除文件或目录 */
}

/** 局域网开放目录整体配置结构。 */
export interface SharedDirsConfig {
  readonly lanNoToken: boolean;                /** 是否允许私网局域网 IP 免令牌直连 */
  readonly items: readonly SharedDirItem[];    /** 开放目录配置列表 */
}

/** 已解析通过安全边界校验的目标路径结果。 */
interface ResolvedShareTarget {
  readonly share: SharedDirItem;    /** 命中的开放目录项 */
  readonly realRoot: string;        /** 真实解析后的根目录路径 */
  readonly absTarget: string;       /** 规范化后的目标绝对路径 */
  readonly relPath: string;         /** 正斜杠相对路径（根为空串） */
}

/** 目录条目摘要结构（供 list 与 search 复用）。 */
interface ShareEntryItem {
  readonly name: string;            /** 文件或目录名称 */
  readonly type: 'file' | 'dir';    /** 条目类型 */
  readonly size: number;            /** 文件字节数（目录为 0） */
  readonly mtimeMs: number;         /** 最后修改毫秒时间戳 */
  readonly relPath: string;         /** 相对开放根目录路径 */
}

/** 抛出携带 HTTP 状态码的路由错误。 */
function routeErr(statusCode: number, message: string): never {
  throw httpCore.createRouteError({ statusCode, message });
}


// ======================================= 2. 配置解析、校验、无损写回与私网鉴权 =======================================

/** 构造单条共享目录项（供配置解析与提交校验共用）。 */
function buildShareItem(entry: Record<string, unknown>, id: string, dirPath: string): SharedDirItem {
  return {
    id, name: recordUtils.readStringField({ record: entry, keys: ['name'] }) || id, path: dirPath,
    enabled: entry.enabled !== false, read: entry.read !== false,
    write: entry.write === true, delete: entry.delete === true,
  };
}

/** 构造单条目录/文件列表项（供 list 与 search 共用）。 */
function makeShareEntry(name: string, isDir: boolean, st: fs.Stats, relPath: string): ShareEntryItem {
  const type = isDir ? 'dir' : 'file';
  const size = isDir ? 0 : st.size;
  return { name, type, size, mtimeMs: Math.trunc(st.mtimeMs), relPath };
}

/** 从配置快照中无损提取局域网开放目录配置（兼容 snake_case 与 camelCase）。 */
export function parseSharedDirsConfig(config: ConfigSnapshot): SharedDirsConfig {
  const rawSection = recordUtils.toPlainObject(config.raw.shared_dirs ?? config.raw.sharedDirs);
  let lanNoToken = false;
  if (typeof rawSection.lan_no_token === 'boolean') lanNoToken = rawSection.lan_no_token;
  else if (typeof rawSection.lanNoToken === 'boolean') lanNoToken = rawSection.lanNoToken;
  if (!Array.isArray(rawSection.items)) return { lanNoToken, items: [] };
  const items: SharedDirItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawSection.items) {
    if (!recordUtils.isPlainObject(entry)) continue;
    const id = recordUtils.readStringField({ record: entry, keys: ['id'] });
    const dirPath = recordUtils.readStringField({ record: entry, keys: ['path'] });
    if (!SAFE_SHARE_ID_RE.test(id) || seen.has(id) || dirPath.length === 0) continue;
    seen.add(id);
    items.push(buildShareItem(entry, id, dirPath));
  }
  return { lanNoToken, items };
}

/** 严格校验前端提交的开放目录配置载荷（失败抛出 400 状态码错误）。 */
function validateSharedDirsPayload(rawBody: unknown): SharedDirsConfig {
  if (!recordUtils.isPlainObject(rawBody)) routeErr(400, '请求体必须为 JSON 对象');
  const rawLan = rawBody.lanNoToken ?? rawBody.lan_no_token;
  if (rawLan !== undefined && typeof rawLan !== 'boolean') routeErr(400, '参数 lanNoToken 必须为布尔值');
  if (!Array.isArray(rawBody.items)) routeErr(400, '参数 items 必须为数组');
  const items: SharedDirItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawBody.items.length; i += 1) {
    const rawItem: unknown = rawBody.items[i];
    if (!recordUtils.isPlainObject(rawItem)) routeErr(400, `items[${String(i)}] 必须为对象`);
    const id = recordUtils.readStringField({ record: rawItem, keys: ['id'] });
    const badId = !SAFE_SHARE_ID_RE.test(id)
      || recordUtils.RESERVED_PROTO_KEYS.has(id) || pathGuard.RESERVED_DEVICE_RE.test(id);
    if (badId) routeErr(400, `开放目录 ID 非法（仅允许 1~48 位字母/数字/_/-）：${id}`);
    if (seen.has(id)) routeErr(400, `开放目录 ID 重复：${id}`);
    seen.add(id);
    const dirPath = recordUtils.readStringField({ record: rawItem, keys: ['path'] });
    if (dirPath.length === 0 || dirPath.includes('\0') || !path.isAbsolute(dirPath)) {
      routeErr(400, `开放目录 ${id} 的 path 必须为合法绝对路径`);
    }
    items.push(buildShareItem(rawItem, id, dirPath));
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
  doc.set('shared_dirs', doc.createNode({
    lan_no_token: nextCfg.lanNoToken,
    items: nextCfg.items.map((it) => ({
      id: it.id, name: it.name, path: it.path, enabled: it.enabled, read: it.read, write: it.write, delete: it.delete,
    })),
  }));
  configUtils.原子写入文件({ filePath: configPath, content: doc.toString() });
}

/** 判定客户端源 IP 是否属于本机回环或 RFC1918 私网局域网地址（兼容 IPv4-mapped IPv6）。 */
export function isLanClientIp(rawIp: string | undefined): boolean {
  if (typeof rawIp !== 'string') return false;
  let clean = rawIp.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) clean = clean.slice(7);
  if (clean === '::1' || clean.startsWith('127.') || clean.startsWith('10.') || clean.startsWith('192.168.')) {
    return true;
  }
  if (!clean.startsWith('172.')) return false;
  const parts = clean.split('.');
  const second = Number(parts[1]);
  return parts.length === 4 && Number.isInteger(second) && second >= 16 && second <= 31;
}

/** 校验数据面共享目录访问权限：本机/Bearer 鉴权通过，或开启局域网免令牌且为私网 IP。 */
function assertShareDataAuthorized(bus: Bus, req: FastifyRequest): SharedDirsConfig {
  const config = httpCore.readConfig(bus, '读取配置快照校验开放目录访问鉴权');
  const sharesCfg = parseSharedDirsConfig(config);
  if (httpCore.checkHttpAuth({ req, config }).verified) return sharesCfg;
  if (sharesCfg.lanNoToken && isLanClientIp(req.ip)) return sharesCfg;
  routeErr(401, '未授权的开放目录访问请求');
}


// ======================================= 3. 路径安全边界、权限检查与流式读写辅助 =======================================

/** 沿父目录向上找到最近已存在祖先并校验其真实路径严格落在共享根目录内。 */
function assertNearestAncestorWithinRoot(realRoot: string, startDir: string): void {
  let cursor = startDir;
  for (let depth = 0; depth < 64; depth += 1) {
    if (pathGuard.安全读取链接状态({ targetPath: cursor }) !== undefined) {
      let realAncestor: string;
      try { realAncestor = fs.realpathSync.native(cursor); } catch { routeErr(403, '父目录路径越界拦截'); }
      if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realAncestor, allowRoot: true })) {
        routeErr(403, '父目录符号链接越界拦截');
      }
      return;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  routeErr(403, '父目录路径越界拦截');
}

/** 校验目标目录权限，并基于 `realpathSync.native` 锁死相对路径严格落在开放根目录内。 */
function resolveShareTarget(
  sharesCfg: SharedDirsConfig, shareId: string, rawRelPath: string,
  perm: 'read' | 'write' | 'delete', allowRoot: boolean, mustExist: boolean,
): ResolvedShareTarget {
  const share = sharesCfg.items.find((item) => item.id === shareId);
  if (share === undefined) routeErr(404, '开放目录不存在');
  if (!share.enabled) routeErr(403, '该开放目录未启用');
  if (!share[perm]) routeErr(403, `该开放目录未开启 ${perm} 权限`);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(share.path);
    if (!fs.statSync(realRoot).isDirectory()) throw new Error('not_dir');
  } catch { routeErr(503, '开放目录根路径当前不可用'); }

  let segments: string[];
  try { segments = pathGuard.校验相对路径段({ rawPath: rawRelPath, allowRoot }); }
  catch (err) { routeErr(400, recordUtils.getErrorMessage(err)); }
  if (segments.some((seg) => pathGuard.RESERVED_DEVICE_RE.test(seg))) routeErr(400, '非法文件名：命中系统保留设备名');
  const absTarget = segments.length > 0 ? path.resolve(realRoot, ...segments) : realRoot;
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: absTarget, allowRoot })) routeErr(403, '路径越界拦截');
  if (pathGuard.安全读取链接状态({ targetPath: absTarget }) !== undefined) {
    let realTarget: string;
    try { realTarget = fs.realpathSync.native(absTarget); } catch { routeErr(403, '路径越界拦截'); }
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realTarget, allowRoot })) {
      routeErr(403, '符号链接越界拦截');
    }
    return { share, realRoot, absTarget: realTarget, relPath: segments.join('/') };
  }
  if (mustExist) routeErr(404, '目标文件或目录不存在');
  assertNearestAncestorWithinRoot(realRoot, path.dirname(absTarget));
  return { share, realRoot, absTarget, relPath: segments.join('/') };
}

/** 规范化有限非负整数查询参数（非法或超界时钳制到默认/上限范围）。 */
function parseBoundedInt(raw: unknown, fallback: number, minVal: number, maxVal: number): number {
  const num = Number(raw);
  return Number.isFinite(num) ? Math.max(minVal, Math.min(maxVal, Math.floor(num))) : fallback;
}

/** 解析请求中的扩展名过滤参数（支持字符串逗号分隔或字符串数组）。 */
function parseExtFilter(rawExt: unknown): Set<string> | undefined {
  let rawList: string[] = [];
  if (typeof rawExt === 'string') rawList = rawExt.split(',');
  else if (Array.isArray(rawExt)) rawList = rawExt.filter((v): v is string => typeof v === 'string');
  const clean = rawList.map((s) => s.trim().toLowerCase()).filter(Boolean)
    .map((s) => (s.startsWith('.') ? s : `.${s}`));
  return clean.length > 0 ? new Set(clean) : undefined;
}

/** 解析单区间 HTTP `Range: bytes=start-end` 头（无 Range 返回 undefined，非法抛 416）。 */
function parseSingleByteRange(rangeHeader: string | undefined, totalSize: number) {
  if (typeof rangeHeader !== 'string' || rangeHeader.trim().length === 0) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
  if (match === null || totalSize <= 0) routeErr(416, '请求的字节区间超出文件范围');
  const startStr = match[1] ?? '';
  const endStr = match[2] ?? '';
  if (startStr.length === 0 && endStr.length === 0) routeErr(416, '请求的字节区间格式无效');
  let start: number;
  let end = totalSize - 1;
  if (startStr.length === 0) {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) routeErr(416, '请求的字节区间超出文件范围');
    start = Math.max(0, totalSize - suffixLen);
  } else {
    start = Number(startStr);
    if (endStr.length > 0) end = Math.min(totalSize - 1, Number(endStr));
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= totalSize) {
    routeErr(416, '请求的字节区间超出文件范围');
  }
  return { start, end };
}

/** 读取文件指定偏移与长度的 UTF-8 文本片段。 */
async function readTextSlice(filePath: string, offset: number, maxBytes: number) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const safeOffset = Math.min(offset, size);
    const toRead = Math.max(0, Math.min(maxBytes, size - safeOffset));
    if (toRead === 0) return { content: '', size, offset: safeOffset, bytesRead: 0, truncated: false };
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, safeOffset);
    return {
      content: buf.subarray(0, bytesRead).toString('utf8'), size, offset: safeOffset, bytesRead,
      truncated: safeOffset + bytesRead < size,
    };
  } finally { await fh.close(); }
}

/** 执行广度优先递归搜索（自动跳过无关巨目录与越界符号链接，保障速度与安全）。 */
async function searchShareDirectory(
  startAbs: string, startRel: string, queryLower: string,
  extSet: ReadonlySet<string> | undefined, maxResults: number, maxDepth: number,
) {
  const matches: ShareEntryItem[] = [];
  let truncated = false;
  const queue = [{ absDir: startAbs, relDir: startRel, depth: 0 }];
  while (queue.length > 0 && !truncated) {
    const cur = queue.shift();
    if (cur === undefined) break;
    const dirents = await fsp.readdir(cur.absDir, { withFileTypes: true }).catch(() => undefined);
    if (dirents === undefined) continue;
    for (const dirent of dirents) {
      if (dirent.name.startsWith(pathGuard.TEMP_FILE_PREFIX) || dirent.isSymbolicLink()) continue;
      const isDir = dirent.isDirectory();
      const lowerName = dirent.name.toLowerCase();
      if (isDir && SEARCH_SKIP_DIRS.has(lowerName)) continue;
      const itemRel = cur.relDir.length > 0 ? `${cur.relDir}/${dirent.name}` : dirent.name;
      const itemAbs = path.join(cur.absDir, dirent.name);
      if (isDir && cur.depth < maxDepth) queue.push({ absDir: itemAbs, relDir: itemRel, depth: cur.depth + 1 });
      const nameHit = queryLower.length === 0 || lowerName.includes(queryLower);
      const extHit = extSet === undefined || (!isDir && extSet.has(path.extname(lowerName)));
      if (!nameHit || !extHit) continue;
      const st = await fsp.stat(itemAbs).catch(() => undefined);
      if (st === undefined) continue;
      matches.push(makeShareEntry(dirent.name, isDir, st, itemRel));
      if (matches.length >= maxResults) { truncated = true; break; }
    }
  }
  return { matches, truncated };
}

/** 原子流式写入上传数据流到目标路径（先写临时文件再原子重命名，失败自动清理）。 */
async function streamWriteAtomic(targetAbs: string, bodyStream: stream.Readable): Promise<number> {
  const parentDir = path.dirname(targetAbs);
  await fsp.mkdir(parentDir, { recursive: true });
  const tmpPath = path.join(parentDir, `${pathGuard.TEMP_FILE_PREFIX}share-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await streamPromises.pipeline(bodyStream, fs.createWriteStream(tmpPath));
    const { size } = await fsp.stat(tmpPath);
    await fsp.rename(tmpPath, targetAbs);
    return size;
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}


// ======================================= 4. 路由总装入口（配置管理 + 数据面读写 + 独立流式上传插件） =======================================

/** 注册原生局域网开放目录配置管理与高速数据面全部 HTTP 路由。 */
export function registerShareRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const wrap = (
    fallbackMsg: string,
    fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
  ) => async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try { await fn(req, reply); }
    catch (err) {
      const code = httpCore.readErrorStatusCode(err);
      if (SHARE_KNOWN_ERR_CODES.has(code)) await httpCore.fail(reply, code, recordUtils.getErrorMessage(err));
      else await httpCore.fail(reply, 500, fallbackMsg);
    }
  };
  const openTarget = (
    req: FastifyRequest, perm: 'read' | 'write' | 'delete', allowRoot: boolean, mustExist: boolean, rawRelPath: string,
  ): ResolvedShareTarget => resolveShareTarget(
    assertShareDataAuthorized(bus, req), httpCore.readParam(req, 'id'), rawRelPath, perm, allowRoot, mustExist,
  );
  const queryPath = (req: FastifyRequest): string => (
    httpCore.readScalarQueryString({ query: recordUtils.toPlainObject(req.query), key: 'path' }) ?? ''
  );

  // 1. 系统设置管理接口（严格仅限本机回环或有效 Bearer 令牌）
  app.get('/api/settings/shares', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const sharesCfg = parseSharedDirsConfig(httpCore.readConfig(bus, '读取局域网开放目录配置供设置页展示'));
    return { ok: true, lanNoToken: sharesCfg.lanNoToken, items: sharesCfg.items };
  });

  app.put('/api/settings/shares', wrap('保存开放目录配置失败', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const nextCfg = validateSharedDirsPayload(req.body);
    const configPath = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'configPath', reason: '读取 config.yaml 路径以保存开放目录配置',
    });
    if (configPath.trim().length === 0) {
      await httpCore.fail(reply, 500, '当前运行模式未绑定可写入的配置文件路径'); return;
    }
    writeSharedDirsToConfigYaml(configPath, nextCfg);
    const reloaded = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'reloadConfig', args: [], reason: '保存开放目录配置后立即热重载',
    });
    const latest = parseSharedDirsConfig(reloaded);
    await reply.code(200).send({ ok: true, lanNoToken: latest.lanNoToken, items: latest.items });
  }));


  // 2. 数据面元数据、列举、统计与流式/文本读取接口
  app.get('/api/shares', wrap('读取开放目录清单失败', async (req, reply) => {
    const shares = assertShareDataAuthorized(bus, req).items
      .filter((it) => it.enabled)
      .map((it) => ({
        id: it.id, name: it.name, enabled: it.enabled, read: it.read, write: it.write, delete: it.delete,
      }));
    await reply.code(200).send({ ok: true, count: shares.length, shares });
  }));

  app.get('/api/shares/:id/list', wrap('列举开放目录失败', async (req, reply) => {
    const target = openTarget(req, 'read', true, true, queryPath(req));
    if (!(await fsp.stat(target.absTarget)).isDirectory()) { await httpCore.fail(reply, 400, '目标路径不是目录'); return; }
    const dirents = await fsp.readdir(target.absTarget, { withFileTypes: true });
    const entries: ShareEntryItem[] = [];
    for (const dirent of dirents) {
      if (dirent.name.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
      const st = await fsp.stat(path.join(target.absTarget, dirent.name)).catch(() => undefined);
      if (st === undefined) continue;
      const relPath = target.relPath.length > 0 ? `${target.relPath}/${dirent.name}` : dirent.name;
      entries.push(makeShareEntry(dirent.name, st.isDirectory(), st, relPath));
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    await reply.code(200).send({
      ok: true, share: target.share.id, path: target.relPath, count: entries.length, entries,
    });
  }));

  app.get('/api/shares/:id/stat', wrap('查询文件元信息失败', async (req, reply) => {
    const target = openTarget(req, 'read', true, true, queryPath(req));
    const st = await fsp.stat(target.absTarget);
    const itemType: 'dir' | 'file' = st.isDirectory() ? 'dir' : 'file';
    await reply.code(200).send({
      ok: true, share: target.share.id, path: target.relPath, exists: true,
      type: itemType, size: itemType === 'dir' ? 0 : st.size,
      mtimeMs: Math.trunc(st.mtimeMs), ctimeMs: Math.trunc(st.ctimeMs),
    });
  }));

  app.get('/api/shares/:id/read', wrap('读取开放目录文件失败', async (req, reply) => {
    const query = recordUtils.toPlainObject(req.query);
    const target = openTarget(req, 'read', false, true, queryPath(req));
    const st = await fsp.stat(target.absTarget);
    if (!st.isFile()) { await httpCore.fail(reply, 400, '目标路径不是普通文件'); return; }
    if ((httpCore.readScalarQueryString({ query, key: 'mode' }) ?? '') === 'text') {
      const offset = parseBoundedInt(query.offset, 0, 0, st.size);
      const maxBytes = parseBoundedInt(query.maxBytes, DEFAULT_TEXT_MAX_BYTES, 1, HARD_TEXT_MAX_BYTES);
      const slice = await readTextSlice(target.absTarget, offset, maxBytes);
      await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, ...slice });
      return;
    }
    const rawRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const range = parseSingleByteRange(rawRange, st.size);
    const mime = SHARE_MIME_MAP.get(path.extname(target.absTarget).toLowerCase()) ?? 'application/octet-stream';
    void reply.header('Accept-Ranges', 'bytes');
    void reply.header('Content-Type', mime);
    const encName = encodeURIComponent(path.basename(target.absTarget));
    void reply.header('Content-Disposition', `inline; filename*=UTF-8''${encName}`);
    if (range !== undefined) {
      void reply.header('Content-Range', `bytes ${String(range.start)}-${String(range.end)}/${String(st.size)}`);
      void reply.header('Content-Length', String(range.end - range.start + 1));
      await reply.code(206).send(fs.createReadStream(target.absTarget, { start: range.start, end: range.end }));
      return;
    }
    void reply.header('Content-Length', String(st.size));
    await reply.code(200).send(fs.createReadStream(target.absTarget));
  }));


  // 3. 数据面递归搜索、JSON 文本/Base64 写入、建目录与删除路由
  app.post('/api/shares/:id/search', wrap('搜索开放目录失败', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const target = openTarget(req, 'read', true, true, recordUtils.readStringField({ record: body, keys: ['path'] }));
    if (!(await fsp.stat(target.absTarget)).isDirectory()) { await httpCore.fail(reply, 400, '搜索起始路径不是目录'); return; }
    const startedAt = performance.now();
    const result = await searchShareDirectory(
      target.absTarget, target.relPath,
      recordUtils.readStringField({ record: body, keys: ['query'] }).toLowerCase(),
      parseExtFilter(body.ext),
      parseBoundedInt(body.maxResults, DEFAULT_SEARCH_MAX_RESULTS, 1, HARD_SEARCH_MAX_RESULTS),
      parseBoundedInt(body.maxDepth, DEFAULT_SEARCH_MAX_DEPTH, 0, HARD_SEARCH_MAX_DEPTH),
    );
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    await reply.code(200).send({
      ok: true, share: target.share.id, path: target.relPath,
      count: result.matches.length, truncated: result.truncated, elapsedMs, matches: result.matches,
    });
  }));

  app.post('/api/shares/:id/write', wrap('写入开放目录文件失败', async (req, reply) => {
    const sharesCfg = assertShareDataAuthorized(bus, req);
    if (!recordUtils.isPlainObject(req.body)) { await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return; }
    const body = req.body;
    if (typeof body.content !== 'string') { await httpCore.fail(reply, 400, '参数 content 必须为字符串'); return; }
    const rawRel = recordUtils.readStringField({ record: body, keys: ['path'] });
    const target = resolveShareTarget(sharesCfg, httpCore.readParam(req, 'id'), rawRel, 'write', false, false);
    const buf = Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8');
    const parentDir = path.dirname(target.absTarget);
    await fsp.mkdir(parentDir, { recursive: true });
    if (body.append === true) {
      await fsp.appendFile(target.absTarget, buf);
    } else {
      const tmpName = `${pathGuard.TEMP_FILE_PREFIX}share-${crypto.randomBytes(6).toString('hex')}`;
      const tmpPath = path.join(parentDir, tmpName);
      await fsp.writeFile(tmpPath, buf);
      await fsp.rename(tmpPath, target.absTarget);
    }
    const finalStat = await fsp.stat(target.absTarget);
    await reply.code(200).send({
      ok: true, share: target.share.id, path: target.relPath, size: finalStat.size, bytesWritten: buf.byteLength,
    });
  }));

  app.post('/api/shares/:id/mkdir', wrap('创建目录失败', async (req, reply) => {
    const rawRel = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.body), keys: ['path'] });
    const target = openTarget(req, 'write', false, false, rawRel);
    await fsp.mkdir(target.absTarget, { recursive: true });
    await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, created: true });
  }));

  app.delete('/api/shares/:id/delete', wrap('删除开放目录条目失败', async (req, reply) => {
    const target = openTarget(req, 'delete', false, true, queryPath(req));
    await fsp.rm(target.absTarget, { recursive: true, force: false });
    await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, deleted: true });
  }));


  // 4. 独立 Scoped 插件承载 PUT 原始二进制流式上传（不影响全局 JSON 解析器）
  void app.register(async (rawApp) => {
    rawApp.removeAllContentTypeParsers();
    rawApp.addContentTypeParser('*', (_req, payload, done) => { done(null, payload); });
    rawApp.put('/api/shares/:id/write', wrap('流式上传文件失败', async (req, reply) => {
      const target = openTarget(req, 'write', false, false, queryPath(req));
      const size = await streamWriteAtomic(target.absTarget, req.body as stream.Readable);
      await reply.code(200).send({ ok: true, share: target.share.id, path: target.relPath, size, bytesWritten: size });
    }));
  });
}
