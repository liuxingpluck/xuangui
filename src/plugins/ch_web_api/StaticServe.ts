/**
 * 积木 AI 静态前端文件托管工具（归属 `ch_web_api` 插件目录）：
 * 1. 自动按可执行文件邻近目录与仓库构建产物目录探测静态资源；
 * 2. 挂载桌面端与独立手机版静态资源路由，严格拦截目录穿越与符号链接逃逸。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as httpCore from './HttpCore.ts';
import * as pathGuard from '../../utils/PathGuard.ts';

/** 常见前端静态资源扩展名到 `Content-Type` 映射表。 */
const STATIC_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));
const PC_MISSING_HTML = '<!doctype html><html><body><h3>未检测到 dist/web/ 构建产物，请先运行 npm run build:web</h3></body></html>';
const MOBILE_MISSING_HTML = '<!doctype html><html><body><h3>'
  + '未检测到 dist/web-mobile/ 构建产物，请先运行 npm run build:mobile</h3></body></html>';

/** 按优先级探测前端静态产物目录：可执行文件同级 > `runtime/` 同级 > 仓库 `dist/` > 当前工作目录 `dist/`。 */
export function findStaticDirByName(dirName: string): string | undefined {
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.resolve(execDir, dirName), path.resolve(execDir, 'runtime', dirName),
    path.resolve(MODULE_DIR, '..', '..', '..', 'dist', dirName), path.resolve(process.cwd(), 'dist', dirName),
  ];
  return candidates.find((dirPath) => fsSync.existsSync(path.join(dirPath, 'index.html')));
}

/** 校验相对静态路径是否命中目录穿越、空字节、反斜杠或绝对路径特征（含 URI 解码后二次核验）。 */
function isForbiddenRelativePath(rawRelativePath: string): boolean {
  const hasBad = (s: string) => s.includes('\0') || s.includes('..') || s.includes('\\') || path.isAbsolute(s);
  if (hasBad(rawRelativePath)) return true;
  try { return hasBad(decodeURIComponent(rawRelativePath)); } catch { return true; }
}

/** 校验并发送指定静态目录内的单个静态文件（防 `..`、空字节与符号链接逃逸，命中越界返回 403）。 */
export async function sendWebFile(input: {
  readonly webDistDir: string | undefined;    /** 静态构建产物根目录 */
  readonly relativePath: string;              /** 待访问相对路径 */
  readonly reply: FastifyReply;               /** Fastify 响应对象 */
}): Promise<boolean> {
  const { webDistDir, relativePath, reply } = input;
  const deny = async (): Promise<boolean> => {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  };
  if (isForbiddenRelativePath(relativePath)) return deny();
  if (webDistDir === undefined) return false;
  const candidatePath = path.resolve(webDistDir, relativePath);
  const relCheck = path.relative(webDistDir, candidatePath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return deny();
  try {
    const checked = await pathGuard.解析受控已存在实路径({ rootPath: webDistDir, targetPath: candidatePath });
    if (!checked.stat.isFile()) return false;
    const realFile = checked.realPath;
    const buffer = await fs.readFile(realFile);
    const isCacheable = relativePath.startsWith('assets/') || relativePath.startsWith('avatars/');
    const contentType = STATIC_MIME_MAP[path.extname(realFile).toLowerCase()] ?? 'application/octet-stream';
    void reply.header('content-type', contentType);
    void reply.header('cache-control', isCacheable ? 'public, max-age=3600' : 'no-cache');
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(buffer);
    return true;
  } catch (error) {
    if (httpCore.readErrorStatusCode(error) === 403) return deny();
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
  readonly bus?: Bus;                                /** 总线门面 */
  readonly app: FastifyInstance;                     /** Fastify 实例 */
  readonly webDistDir: string | undefined;           /** 桌面端静态构建目录 */
  readonly mobileWebDistDir?: string | undefined;    /** 手机版静态构建目录 */
}): void {
  const { app, webDistDir, mobileWebDistDir } = deps;
  app.get('/', async (_req, reply) => serveIndexPage(webDistDir, PC_MISSING_HTML, reply));
  app.get('/index.html', async (_req, reply) => serveIndexPage(webDistDir, PC_MISSING_HTML, reply));
  app.get('/SKILL.md', async (req, reply) => {
    if (!deps.bus) { await httpCore.fail(reply, 401, '未授权'); return; }
    httpCore.assertSessionRequestAuthorized({ bus: deps.bus, req });
    if (!(await sendWebFile({ webDistDir, relativePath: 'SKILL.md', reply }))) {
      await reply.code(404).send({ ok: false, error: 'not_found' });
    }
  });
  app.get('/assets/*', async (req, reply) => serveSubdirAssetRequest(req, reply, webDistDir, 'assets'));
  app.get('/avatars/*', async (req, reply) => serveSubdirAssetRequest(req, reply, webDistDir, 'avatars'));
  app.get('/m', async (_req, reply) => { await reply.redirect('/m/', 302); });
  app.get('/m/', async (_req, reply) => serveIndexPage(mobileWebDistDir, MOBILE_MISSING_HTML, reply));
  app.get('/m/index.html', async (_req, reply) => serveIndexPage(mobileWebDistDir, MOBILE_MISSING_HTML, reply));
  app.get('/m/assets/*', async (req, reply) => serveSubdirAssetRequest(req, reply, mobileWebDistDir, 'assets'));
  app.get('/m/avatars/*', async (req, reply) => serveSubdirAssetRequest(req, reply, mobileWebDistDir, 'avatars'));
}
