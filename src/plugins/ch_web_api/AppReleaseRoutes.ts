/**
 * 玄圭 AI 移动端应用公网 OTA 与网页直下托管路由（归属 `ch_web_api` 插件目录）：
 * 1. `GET /api/app/:appSlug/version`：返回最新 APK 版本号、体积、SHA-256、更新时间与变更说明；
 * 2. `GET /api/app/:appSlug/download`：支持 HTTP Range 断点续传的 APK 二进制流下载；
 * 3. `GET /api/app/:appSlug`：提供手机浏览器可直接打开的深色一键下载页；
 * 4. 全部路由强制校验主体或限时票据，并复核 `pathGuard` 路径边界复核。
 */
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 发布目录边界与安全辅助函数 =======================================

const SAFE_APP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/u;
const SAFE_APK_FILE_RE = /^[A-Za-z0-9._-]+\.apk$/u;

/** 解析并校验合法应用发布清单数据结构。 */
interface AppReleaseManifest {
  readonly appSlug: string;        /** 应用路径标识 */
  readonly appId: string;          /** Android 包名 */
  readonly appName: string;        /** 应用中文展示名 */
  readonly versionCode: number;    /** 递增整数构建号 */
  readonly versionName: string;    /** 语义化版本号 */
  readonly fileName: string;       /** 安全下载文件名 */
  readonly sizeBytes: number;      /** 安装包字节大小 */
  readonly sha256: string;         /** 安装包 SHA-256 摘要 */
  readonly publishedAt: string;    /** 发布时间 ISO 字符串 */
  readonly changelog: string;      /** 本版更新说明 */
  readonly apkPath: string;        /** 校验后的真实安装包路径 */
}

/** 对 HTML 文本做基础实体转义防止 XSS 注入。 */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

/** 校验应用 slug 并读取受控 `app_releases/<slug>` 下的清单与真实 APK 路径。 */
async function loadAppRelease(bus: Bus, rawSlug: string): Promise<AppReleaseManifest | undefined> {
  const appSlug = rawSlug.trim().toLowerCase();
  if (!SAFE_APP_SLUG_RE.test(appSlug)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的 appSlug 参数' });
  }
  const rootDir = httpCore.getRuntimeDir(bus, 'app_releases', '定位移动端应用公网 OTA 发布目录');
  const appDir = path.resolve(rootDir, appSlug);
  const folder = await pathGuard.解析受控已存在实路径({ rootPath: rootDir, targetPath: appDir }).catch(() => undefined);
  if (!folder?.stat.isDirectory()) return undefined;
  const targetPath = path.join(appDir, `${appSlug}-latest.apk`);
  const apk = await pathGuard.解析受控已存在实路径({ rootPath: appDir, targetPath }).catch(() => undefined);
  if (!apk?.stat.isFile() || apk.stat.size <= 0) return undefined;
  const { realPath: realApk, stat: apkStat } = apk;
  let rawManifest: Record<string, unknown> = {};
  const manifestText = await pathGuard.读取发布清单(appDir).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    return undefined;
  });
  if (manifestText === undefined) return undefined;
  if (manifestText.length > 0) {
    try { rawManifest = recordUtils.toPlainObject(JSON.parse(manifestText) as unknown); } catch { rawManifest = {}; }
  }
  const digest = recordUtils.readStringField({ record: rawManifest, keys: ['sha256'] });
  const rawFileName = recordUtils.readStringField({ record: rawManifest, keys: ['fileName', 'file_name'] });
  const fileName = SAFE_APK_FILE_RE.test(rawFileName) ? rawFileName : `${appSlug}-latest.apk`;
  const rawCode = Number(rawManifest.versionCode ?? rawManifest.version_code ?? 1);
  const versionCode = Number.isInteger(rawCode) && rawCode > 0 ? rawCode : 1;

  return {
    appSlug,
    appId: recordUtils.readStringField({ record: rawManifest, keys: ['appId', 'app_id'] }) || appSlug,
    appName: recordUtils.readStringField({ record: rawManifest, keys: ['appName', 'app_name'] }) || appSlug,
    versionCode,
    versionName: recordUtils.readStringField({ record: rawManifest, keys: ['versionName', 'version_name'] }) || '1.0.0',
    fileName,
    sizeBytes: apkStat.size,
    sha256: /^[a-f0-9]{64}$/iu.test(digest) ? digest : '',
    publishedAt: recordUtils.readStringField({ record: rawManifest, keys: ['publishedAt', 'published_at'] })
      || apkStat.mtime.toISOString(),
    changelog: recordUtils.readStringField({ record: rawManifest, keys: ['changelog'] }) || '常规体验优化与问题修复',
    apkPath: realApk,
  };
}

/** 渲染适配手机浏览器的深色一键下载页（零紫色，兼容 /V100 反向代理相对路径）。 */
function renderDownloadPageHtml(info: AppReleaseManifest, ticket: string): string {
  const tokenSuffix = `?ticket=${ticket}`;
  const dlHref = `./${encodeURIComponent(info.appSlug)}/download${tokenSuffix}`;
  const verHref = `./${encodeURIComponent(info.appSlug)}/version${tokenSuffix}`;
  const mb = (info.sizeBytes / (1024 * 1024)).toFixed(2);
  const safeName = escapeHtml(info.appName);
  const safeVer = escapeHtml(info.versionName);
  const safeTime = escapeHtml(info.publishedAt);
  const safeLog = escapeHtml(info.changelog).replace(/\r?\n/gu, '<br/>');
  const safeSha = escapeHtml(info.sha256 || '未提供');
  const safeFile = escapeHtml(info.fileName);

  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8"/>',
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"/>',
    `<title>${safeName} · 公网下载更新</title>`,
    '<style>',
    '*{box-sizing:border-box;margin:0;padding:0}',
    'body{background:#0b1120;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;',
    'min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}',
    '.card{width:100%;max-width:440px;background:#111827;border:1px solid #1f2937;border-radius:18px;padding:24px;',
    'box-shadow:0 20px 50px rgba(0,0,0,.45)}',
    '.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;',
    'background:rgba(16,185,129,.14);color:#34d399;border:1px solid rgba(16,185,129,.35);margin-bottom:12px}',
    'h1{font-size:22px;font-weight:700;color:#f8fafc;margin-bottom:6px}',
    '.meta{font-size:13px;color:#94a3b8;line-height:1.7;margin-bottom:18px}',
    '.box{background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px;margin-bottom:18px}',
    '.box-t{font-size:12px;color:#38bdf8;font-weight:600;margin-bottom:6px}',
    '.box-c{font-size:13px;color:#cbd5e1;line-height:1.65;word-break:break-word}',
    '.btn{display:block;width:100%;text-align:center;text-decoration:none;background:#10b981;color:#052e16;',
    'font-size:16px;font-weight:700;padding:14px 16px;border-radius:12px;margin-bottom:12px}',
    '.btn:active{opacity:.88}',
    '.sub{font-size:11px;color:#64748b;word-break:break-all;line-height:1.5}',
    '.sub a{color:#38bdf8;text-decoration:none}',
    '</style></head><body><main class="card">',
    `<div class="badge">公网 HTTPS 直下 · v${safeVer} (Build ${String(info.versionCode)})</div>`,
    `<h1>${safeName}</h1>`,
    `<div class="meta">安装包：${safeFile}<br/>体积：${mb} MB · 发布：${safeTime}</div>`,
    `<div class="box"><div class="box-t">本版更新内容</div><div class="box-c">${safeLog}</div></div>`,
    `<a class="btn" href="${dlHref}">立即下载安装最新 APK (${mb} MB)</a>`,
    `<div class="sub">SHA-256：${safeSha}<br/>版本接口：<a href="${verHref}">查看 JSON 清单</a></div>`,
    '</main></body></html>',
  ].join('');
}

/** 统一输出应用发布路由错误。 */
async function sendReleaseError(reply: FastifyReply, err: unknown, fallbackMessage: string): Promise<void> {
  const mapped = httpCore.mapPluginRouteError({
    err, fallbackMessage, extraBadRequestHints: ['非法', '越界'],
  });
  await httpCore.fail(reply, mapped.statusCode, mapped.errorText);
}


// ======================================= 2. 注册移动端公网 OTA 与网页直下路由 =======================================

/** 注册 `/api/app/:appSlug`、`/version` 与 `/download` 移动端公网 OTA 托管路由。 */
export function registerAppReleaseRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const tickets = new Map<string, { slug: string; expires: number }>();

  function authorizeDownload(req: FastifyRequest): void {
    const auth = httpCore.requestAuth(bus, req);
    const query = recordUtils.toPlainObject(req.query);
    if (!auth.hasCredentials && typeof query.ticket === 'string') {
      const grant = tickets.get(query.ticket);
      if (grant && grant.slug === httpCore.readParam(req, 'appSlug') && grant.expires > Date.now()) return;
    }
    httpCore.requireRoles(httpCore.requestAuth(bus, req), ['boss_admin', 'worker']);
  }

  app.get('/api/app/:appSlug/version', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      authorizeDownload(req);
      const info = await loadAppRelease(bus, httpCore.readParam(req, 'appSlug'));
      if (!info) {
        await httpCore.fail(reply, 404, '尚未发布该应用安装包');
        return;
      }
      await reply.code(200).header('Cache-Control', 'no-store').send({
        ok: true,
        appSlug: info.appSlug,
        appId: info.appId,
        appName: info.appName,
        versionCode: info.versionCode,
        versionName: info.versionName,
        fileName: info.fileName,
        sizeBytes: info.sizeBytes,
        sha256: info.sha256,
        publishedAt: info.publishedAt,
        changelog: info.changelog,
        downloadPath: `/api/app/${info.appSlug}/download`,
      });
    } catch (err) {
      await sendReleaseError(reply, err, '查询应用版本信息失败');
    }
  });

  app.get('/api/app/:appSlug/download', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      authorizeDownload(req);
      const info = await loadAppRelease(bus, httpCore.readParam(req, 'appSlug'));
      if (!info) {
        await httpCore.fail(reply, 404, '尚未发布该应用安装包');
        return;
      }
      const total = info.sizeBytes;
      const commonHeaders: Record<string, string> = {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': `attachment; filename="${info.fileName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        ...(info.sha256.length > 0 ? { 'X-Content-Sha256': info.sha256 } : {}),
      };

      void reply.headers(commonHeaders);
      await httpCore.sendControlledFileStream(req, reply, info.apkPath, total);
    } catch (err) {
      await sendReleaseError(reply, err, '下载应用安装包失败');
    }
  });

  app.get('/api/app/:appSlug', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      httpCore.requireRoles(httpCore.requestAuth(bus, req), ['boss_admin', 'worker']);
      const info = await loadAppRelease(bus, httpCore.readParam(req, 'appSlug'));
      if (!info) {
        await httpCore.fail(reply, 404, '尚未发布该应用安装包');
        return;
      }
      const ticket = randomBytes(24).toString('hex');
      const grant = { slug: info.appSlug, expires: Date.now() + 5 * 60_000 };
      recordUtils.setBoundedMap(tickets, ticket, grant, 2048);
      void reply.header('Referrer-Policy', 'no-referrer');
      await reply
        .code(200)
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(renderDownloadPageHtml(info, ticket));
    } catch (err) {
      await sendReleaseError(reply, err, '渲染应用公网下载页失败');
    }
  });
}
