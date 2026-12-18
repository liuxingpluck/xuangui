/**
 * 玄圭 AI 公开软件分发下载中心路由（归属 `ch_web_api` 插件目录，免 token 公开访问）：
 * 1. 按 `XGAI_RELEASES_DIR` -> `<dataDir>/../releases` -> `<appRoot>/releases` -> 远端默认发布目录解析；
 * 2. `GET /api/releases/manifest`：读取 `manifest.json` 并核验实际存在文件大小与相对下载 URL；
 * 3. `GET /releases/:filename`：严格校验 `[A-Za-z0-9._-]` + `manifest.json` 白名单 + realpath 沙箱后流式下载。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 公开路径常量、发布条目契约与目录解析 =======================================

/** 软件分发下载中心免鉴权公开路径前缀清单。 */
export const PUBLIC_RELEASE_PATHS: readonly string[] = [
  '/api/releases/manifest', '/releases/manifest.json', '/releases/',
];

const SAFE_RELEASE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MODULE_APP_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..', '..');
const LINUX_FALLBACK_RELEASES_DIR = ['', 'home', 'ubuntu', 'zdev', 'apps', 'xgai', 'releases'].join('/');

const RELEASE_MIME_MAP: Readonly<Record<string, string>> = {
  '.apk': 'application/vnd.android.package-archive',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.dmg': 'application/x-apple-diskimage',
  '.msi': 'application/x-msi',
  '.exe': 'application/vnd.microsoft.portable-executable',
};

/** 归一化后的单个客户端分发安装包条目。 */
export interface ReleaseManifestAppItem {
  readonly id: string;              /** 分发应用唯一标识 */
  readonly slotKey: string;         /** 清单对象键名或平台槽位键 */
  readonly name: string;            /** 应用展示名称 */
  readonly platform: string;        /** 目标平台（windows/macos/android 等） */
  readonly arch: string;            /** 目标架构说明（如 x64/universal/arm64） */
  readonly status: string;          /** 发布状态（available/coming_soon） */
  readonly version: string;         /** 版本号字符串 */
  readonly versionCode?: number;    /** 可选 Android 构建号 */
  readonly filename: string;        /** 白名单安装包文件名 */
  readonly fileName: string;        /** 兼容驼峰别名文件名 */
  readonly sizeBytes: number;       /** 实际磁盘文件字节数 */
  readonly sha256: string;          /** SHA-256 校验摘要 */
  readonly changelog: string;       /** 本版更新说明 */
  readonly notes: string;           /** 兼容清单 notes 说明别名 */
  readonly releasedAt: string;      /** 发布时间描述 */
  readonly updatedAt: string;       /** 兼容更新时间别名 */
  readonly available: boolean;      /** 磁盘文件实际存在且可下载 */
  readonly downloadUrl: string;     /** 适配反代前缀的相对下载链接 */
  readonly downloadPath: string;    /** 绝对路径形式下载入口 */
}

interface ResolvedReleaseFile {
  readonly realPath: string;        /** 真实磁盘绝对路径 */
  readonly sizeBytes: number;       /** 实际文件字节大小 */
  readonly mtimeIso: string;        /** 文件修改时间 ISO 字符串 */
}

/** 校验文件名仅含 `[A-Za-z0-9._-]` 且杜绝路径穿越与隐藏点文件。 */
function isSafeReleaseFilename(raw: string): boolean {
  if (!SAFE_RELEASE_FILENAME_RE.test(raw)) return false;
  return !raw.includes('..');
}

/** 按优先级生成候选发布目录列表并选出含 `manifest.json` 或首个存在的目录。 */
export function resolveReleasesDir(bus: Bus): string | undefined {
  const candidates: string[] = [];
  const pushUnique = (rawDir: string | undefined): void => {
    const clean = rawDir?.trim() ?? '';
    if (!clean) return;
    const resolved = path.resolve(clean);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  const explicit = process.env.XGAI_RELEASES_DIR;
  if (explicit !== undefined) return explicit.trim() ? path.resolve(explicit.trim()) : undefined;
  try {
    const dataDir = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'root', reason: '解析数据根目录以推导软件发布目录',
    });
    if (typeof dataDir === 'string' && dataDir.trim().length > 0) {
      pushUnique(path.resolve(dataDir, '..', 'releases'));
    }
  } catch { /* 数据目录读取异常时继续后续候选目录 */ }
  pushUnique(path.resolve(MODULE_APP_ROOT, 'releases'));
  pushUnique(path.resolve(process.cwd(), 'releases'));
  if (process.platform !== 'win32') pushUnique(LINUX_FALLBACK_RELEASES_DIR);

  const withManifest = candidates.find((dir) => fs.existsSync(path.join(dir, 'manifest.json')));
  if (withManifest !== undefined) return withManifest;
  return candidates.find((dir) => {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
  });
}

/** 校验目标分发文件严格位于发布目录实路径内并返回文件元信息。 */
async function statSafeReleaseFile(releasesDir: string, filename: string): Promise<ResolvedReleaseFile | undefined> {
  if (!isSafeReleaseFilename(filename)) return undefined;
  const targetPath = path.join(releasesDir, filename);
  const file = await pathGuard.解析受控已存在实路径({ rootPath: releasesDir, targetPath }).catch(() => undefined);
  if (!file?.stat.isFile() || file.stat.size <= 0) return undefined;
  const { realPath: realFile, stat } = file;
  return { realPath: realFile, sizeBytes: stat.size, mtimeIso: stat.mtime.toISOString() };
}

/** 提取 `manifest.json` 中的 `apps`（同时兼容数组形态与 `{ windows, macos, android_ear }` 对象映射形态）。 */
function extractRawManifestEntries(
  rawApps: unknown,
): readonly (readonly [string, Record<string, unknown>])[] {
  if (Array.isArray(rawApps)) {
    return rawApps.map((item, idx) => [`app_${String(idx + 1)}`, recordUtils.toPlainObject(item)] as const);
  }
  if (recordUtils.isPlainObject(rawApps)) {
    return Object.entries(rawApps).map(([key, item]) => [key, recordUtils.toPlainObject(item)] as const);
  }
  return [];
}

type ReleaseAppsByKeyMap = Readonly<Record<string, ReleaseManifestAppItem>>;

/** 读取并归一化发布目录中的 `manifest.json` 清单及白名单映射。 */
async function loadReleaseManifest(bus: Bus): Promise<{
  readonly releasesDir: string | undefined;                           /** 解析命中的发布目录 */
  readonly schemaVersion: number;                                     /** 清单协议版本号 */
  readonly updatedAt: string;                                         /** 清单整体更新时间 */
  readonly apps: readonly ReleaseManifestAppItem[];                   /** 归一化客户端列表 */
  readonly appsByKey: ReleaseAppsByKeyMap;                            /** 按槽位键索引的客户端映射 */
  readonly whitelist: ReadonlyMap<string, ReleaseManifestAppItem>;    /** 允许下载的白名单文件名映射 */
}> {
  const releasesDir = resolveReleasesDir(bus);
  const whitelist = new Map<string, ReleaseManifestAppItem>();
  const empty = {
    releasesDir, schemaVersion: 1, updatedAt: '',
    apps: [] as ReleaseManifestAppItem[], appsByKey: {} as Record<string, ReleaseManifestAppItem>, whitelist,
  };
  if (releasesDir === undefined) return empty;

  const rawText = await pathGuard.读取发布清单(releasesDir).catch(() => '');
  if (rawText.trim().length === 0) return empty;

  let parsed: Record<string, unknown>;
  try { parsed = recordUtils.toPlainObject(JSON.parse(rawText) as unknown); } catch { return empty; }
  const rawSchema = Number(parsed.schemaVersion ?? 1);
  const schemaVersion = Number.isInteger(rawSchema) && rawSchema > 0 ? rawSchema : 1;
  const updatedAt = recordUtils.readStringField({ record: parsed, keys: ['updatedAt', 'updated_at'] });
  const rawEntries = extractRawManifestEntries(parsed.apps);
  const apps: ReleaseManifestAppItem[] = [];
  const appsByKey: Record<string, ReleaseManifestAppItem> = {};

  for (const [slotKey, rec] of rawEntries) {
    const id = recordUtils.readStringField({ record: rec, keys: ['id', 'slug'] }) || slotKey;
    const name = recordUtils.readStringField({ record: rec, keys: ['name', 'title'] }) || id;
    const platform = recordUtils.readStringField({ record: rec, keys: ['platform', 'os'] }).toLowerCase();
    const arch = recordUtils.readStringField({ record: rec, keys: ['arch'] });
    const version = recordUtils.readStringField({ record: rec, keys: ['version', 'versionName', 'version_name'] });
    const rawCode = Number(rec.versionCode ?? rec.version_code ?? 0);
    const versionCode = Number.isInteger(rawCode) && rawCode > 0 ? rawCode : undefined;
    const rawFile = recordUtils.readStringField({ record: rec, keys: ['filename', 'fileName', 'file_name', 'file'] });
    const filename = isSafeReleaseFilename(rawFile) ? rawFile : '';
    const digest = recordUtils.readStringField({ record: rec, keys: ['sha256'] });
    const sha256 = /^[a-f0-9]{64}$/iu.test(digest) ? digest : '';
    const notes = recordUtils.readStringField({ record: rec, keys: ['notes', 'changelog', 'description'] });
    const rawTime = recordUtils.readStringField({ record: rec, keys: ['updatedAt', 'releasedAt', 'publishedAt'] });
    const rawStatus = recordUtils.readStringField({ record: rec, keys: ['status'] }).toLowerCase();
    let fileInfo: ResolvedReleaseFile | undefined;
    if (filename.length > 0) fileInfo = await statSafeReleaseFile(releasesDir, filename);
    const declaredSize = Number(rec.sizeBytes ?? rec.size ?? 0);
    let sizeBytes = Number.isFinite(declaredSize) && declaredSize > 0 ? Math.round(declaredSize) : 0;
    if (fileInfo !== undefined) sizeBytes = fileInfo.sizeBytes;
    const listed = !rawStatus || rawStatus === 'available';
    const available = fileInfo !== undefined && listed && rec.available !== false;
    let status = rawStatus || 'coming_soon';
    if (available) status = 'available';
    const encoded = filename ? encodeURIComponent(filename) : '';
    const resolvedTime = rawTime || fileInfo?.mtimeIso || '';
    const item: ReleaseManifestAppItem = {
      id, slotKey, name, platform, arch, status, version,
      ...(versionCode !== undefined ? { versionCode } : {}),
      filename, fileName: filename, sizeBytes, sha256, changelog: notes, notes,
      releasedAt: resolvedTime, updatedAt: resolvedTime, available,
      downloadUrl: available ? `./releases/${encoded}` : '',
      downloadPath: available ? `/releases/${encoded}` : '',
    };
    apps.push(item);
    appsByKey[slotKey] = item;
    if (item.available && item.status === 'available' && !whitelist.has(filename)) {
      whitelist.set(filename, item);
    }
  }
  return { releasesDir, schemaVersion, updatedAt, apps, appsByKey, whitelist };
}

/** 按文件扩展名返回下载响应 `Content-Type`。 */
function getReleaseContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return RELEASE_MIME_MAP[ext] ?? 'application/octet-stream';
}

/** 流式发送受控安装包文件，支持 HTTP Range 断点续传。 */
async function streamReleaseFile(
  req: FastifyRequest, reply: FastifyReply, file: ResolvedReleaseFile, filename: string, sha256: string,
): Promise<void> {
  const total = file.sizeBytes;
  const commonHeaders: Record<string, string> = {
    'Content-Type': getReleaseContentType(filename),
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...(sha256.length > 0 ? { 'X-Content-Sha256': sha256 } : {}),
  };
  void reply.headers(commonHeaders);
  await httpCore.sendControlledFileStream(req, reply, file.realPath, total);
}


// ======================================= 2. 注册软件分发下载中心免鉴权公开路由 =======================================

/** 统一响应规范化后的软件分发清单 JSON（供 `/api/releases/manifest` 与 `/releases/manifest.json` 共用）。 */
async function sendManifestJson(bus: Bus, reply: FastifyReply): Promise<void> {
  try {
    const manifest = await loadReleaseManifest(bus);
    await reply.code(200).header('Cache-Control', 'no-store').send({
      ok: true,
      schemaVersion: manifest.schemaVersion,
      updatedAt: manifest.updatedAt,
      basePath: '/releases',
      apps: manifest.apps,
      appsByKey: manifest.appsByKey,
    });
  } catch {
    await reply.code(200).header('Cache-Control', 'no-store').send({
      ok: true, schemaVersion: 1, updatedAt: '', basePath: '/releases', apps: [], appsByKey: {},
    });
  }
}

/** 向 Fastify 实例注册免 token 公开的 `/api/releases/manifest`、`/releases/manifest.json` 与 `/releases/:filename`。 */
export function registerReleaseCenterRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;

  app.get('/api/releases/manifest', async (_req: FastifyRequest, reply: FastifyReply) => {
    await sendManifestJson(bus, reply);
  });

  app.get('/releases/manifest.json', async (_req: FastifyRequest, reply: FastifyReply) => {
    await sendManifestJson(bus, reply);
  });

  app.get('/releases/:filename', async (req: FastifyRequest, reply: FastifyReply) => {
    const filename = httpCore.readParam(req, 'filename');
    if (!isSafeReleaseFilename(filename)) {
      await httpCore.fail(reply, 400, '非法的下载文件名');
      return;
    }
    const manifest = await loadReleaseManifest(bus);
    const entry = manifest.whitelist.get(filename);
    if (manifest.releasesDir === undefined || entry === undefined) {
      await httpCore.fail(reply, 404, '未在发布清单中找到该安装包');
      return;
    }
    const file = await statSafeReleaseFile(manifest.releasesDir, filename);
    if (file === undefined) {
      await httpCore.fail(reply, 404, '目标安装包文件尚未就绪');
      return;
    }
    await streamReleaseFile(req, reply, file, filename, entry.sha256);
  });
}
