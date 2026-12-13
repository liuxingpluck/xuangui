/**
 * 积木 AI 静态前端文件托管工具（归属 `ch_web_api` 插件目录）：
 * 1. 自动按可执行文件邻近目录（`web` / `runtime/web`）与仓库构建产物目录（`dist/web`、`dist/web-mobile`）探测静态资源；
 * 2. 挂载桌面端（`/`、`/index.html`、`/assets/*`、`/SKILL.md`）与独立手机版（`/m`、`/m/`、`/m/index.html`、`/m/assets/*`）；
 * 3. 安全边界：严格拦截 `..`、空字节、反斜杠与符号链接逃逸，命中越界路径一律返回 403；
 * 4. 核心导出：`findStaticDirByName`、`sendWebFile`、`挂载前端静态路由`。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`utils/PathGuard.ts`。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as pathGuard from '../../utils/PathGuard.ts';

//==========================================================
//  1. 静态 MIME 映射与构建产物目录探测
//==========================================================

/** 常见前端静态资源扩展名到 `Content-Type` 映射表。 */
const STATIC_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** 当前模块文件所在目录绝对路径（用于推导仓库 `dist/` 构建产物位置）。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 未检测到桌面端静态产物时返回的 503 中文构建引导页面。 */
const PC_MISSING_HTML = '<!doctype html><html><body><h3>'
  + '未检测到 dist/web/ 构建产物，请先运行 npm run build:web</h3></body></html>';
/** 未检测到手机端静态产物时返回的 503 中文构建引导页面。 */
const MOBILE_MISSING_HTML = '<!doctype html><html><body><h3>'
  + '未检测到 dist/web-mobile/ 构建产物，请先运行 npm run build:mobile</h3></body></html>';

/** 按优先级探测前端静态产物目录：可执行文件同级 > `runtime/` 同级 > 仓库 `dist/` > 当前工作目录 `dist/`。 */
export function findStaticDirByName(dirName: string): string | undefined {
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.resolve(execDir, dirName),
    path.resolve(execDir, 'runtime', dirName),
    path.resolve(MODULE_DIR, '..', '..', '..', 'dist', dirName),
    path.resolve(process.cwd(), 'dist', dirName),
  ];
  for (const dirPath of candidates) {
    if (fsSync.existsSync(path.join(dirPath, 'index.html'))) return dirPath;
  }
  return undefined;
}

//==========================================================
//  2. 安全静态文件发送与 Fastify 路由挂载
//==========================================================

/** 校验相对静态路径是否命中目录穿越、空字节、反斜杠或绝对路径特征（含 URI 解码后二次核验）。 */
function isForbiddenRelativePath(rawRelativePath: string): boolean {
  const hasBadChars = (s: string): boolean => (
    s.includes('\0') || s.includes('..') || s.includes('\\') || path.isAbsolute(s)
  );
  if (hasBadChars(rawRelativePath)) return true;
  try {
    return hasBadChars(decodeURIComponent(rawRelativePath));
  } catch {
    return true;
  }
}

/**
 * 校验并发送指定静态目录内的单个静态文件（防 `..`、空字节与符号链接逃逸，命中越界返回 403）。
 * 返回 `true` 表示已写出响应（200 或 403），返回 `false` 表示文件不存在或目录缺失。
 */
export async function sendWebFile(input: {
  readonly webDistDir: string | undefined;                            /** 静态构建产物根目录 */
  readonly relativePath: string;                                      /** 待访问相对路径 */
  readonly reply: FastifyReply;                                       /** Fastify 响应对象 */
}): Promise<boolean> {
  // 1. 词法级路径校验与目录边界预检
  const { webDistDir, relativePath, reply } = input;
  if (isForbiddenRelativePath(relativePath)) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }
  if (webDistDir === undefined) return false;

  const candidatePath = path.resolve(webDistDir, relativePath);
  const relCheck = path.relative(webDistDir, candidatePath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }


  // 2. 通过 realpath 二次校验符号链接边界并按扩展名设置 MIME 与缓存策略发送
  try {
    if (!(await fs.stat(candidatePath)).isFile()) return false;
    const realRoot = await fs.realpath(webDistDir);
    const realFile = await fs.realpath(candidatePath);
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realFile, allowRoot: false })) {
      await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
      return true;
    }

    const buffer = await fs.readFile(realFile);
    const isCacheable = relativePath.startsWith('assets/') || relativePath.startsWith('avatars/');
    const cacheControl = isCacheable ? 'public, max-age=3600' : 'no-cache';
    const contentType = STATIC_MIME_MAP[path.extname(realFile).toLowerCase()] ?? 'application/octet-stream';
    void reply.header('content-type', contentType);
    void reply.header('cache-control', cacheControl);
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(buffer);
    return true;
  } catch {
    return false;
  }
}

/** 统一响应指定静态目录的入口 `index.html`，缺少构建产物时返回 503 构建引导 HTML。 */
async function serveIndexPage(webDistDir: string | undefined, missingHtml: string, reply: FastifyReply): Promise<void> {
  if (await sendWebFile({ webDistDir, relativePath: 'index.html', reply })) return;
  await reply.code(503).header('content-type', 'text/html; charset=utf-8').send(missingHtml);
}

/** 统一响应 `/assets/*`、`/avatars/*` 及 `/m/` 对应子目录通配静态资源请求。 */
async function serveSubdirAssetRequest(
  req: FastifyRequest, reply: FastifyReply, webDistDir: string | undefined, subdir: 'assets' | 'avatars',
): Promise<void> {
  const rawParams = req.params as Record<string, unknown>;
  const assetSubPath = typeof rawParams['*'] === 'string' ? rawParams['*'] : '';
  if (!(await sendWebFile({ webDistDir, relativePath: `${subdir}/${assetSubPath}`, reply }))) {
    await reply.code(404).send({ ok: false, error: 'asset_not_found' });
  }
}

/** 向 Fastify 实例挂载桌面端与独立手机版静态资源路由。 */
export function 挂载前端静态路由(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly webDistDir: string | undefined;                            /** 桌面端静态构建目录 */
  readonly mobileWebDistDir?: string | undefined;                     /** 手机版静态构建目录 */
}): void {
  deps.app.get('/', async (_req, reply) => serveIndexPage(deps.webDistDir, PC_MISSING_HTML, reply));
  deps.app.get('/index.html', async (_req, reply) => serveIndexPage(deps.webDistDir, PC_MISSING_HTML, reply));
  deps.app.get('/SKILL.md', async (_req, reply) => {
    if (!(await sendWebFile({ webDistDir: deps.webDistDir, relativePath: 'SKILL.md', reply }))) {
      await reply.code(404).send({ ok: false, error: 'not_found' });
    }
  });
  deps.app.get('/assets/*', async (req, reply) => serveSubdirAssetRequest(req, reply, deps.webDistDir, 'assets'));
  deps.app.get('/avatars/*', async (req, reply) => serveSubdirAssetRequest(req, reply, deps.webDistDir, 'avatars'));

  deps.app.get('/m', async (_req, reply) => { await reply.redirect('/m/', 302); });
  deps.app.get('/m/', async (_req, reply) => serveIndexPage(deps.mobileWebDistDir, MOBILE_MISSING_HTML, reply));
  deps.app.get('/m/index.html', async (_req, reply) => {
    await serveIndexPage(deps.mobileWebDistDir, MOBILE_MISSING_HTML, reply);
  });
  deps.app.get(
    '/m/assets/*', async (req, reply) => serveSubdirAssetRequest(req, reply, deps.mobileWebDistDir, 'assets'),
  );
  deps.app.get(
    '/m/avatars/*', async (req, reply) => serveSubdirAssetRequest(req, reply, deps.mobileWebDistDir, 'avatars'),
  );
}
