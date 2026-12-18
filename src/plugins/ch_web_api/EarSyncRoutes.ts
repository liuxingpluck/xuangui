/**
 * 玄圭随听（XGAI Ear）N 对 N 对接码同步、高压缩录音配额托管与知识库自动提炼清单路由（归属 `ch_web_api`）：
 * 1. `GET/PUT /api/ear/pairings`：管理任意 N 个对接码、录音配额与自动巡检状态；
 * 2. `POST /api/ear/ingest`：凭对接码直连（零主令牌暴露），幂等接收历史/实时文字与 24kbps `.m4a` 录音并写入知识库；
 * 3. `GET /api/ear/audio/:code/:day/:file`：支持 Range 拖拽的 `.m4a` 音频回放（按配额自动滚动淘汰最旧音频，保留全量文字）；
 * 4. `POST /api/ear/scan-now`：直接复用 `scheduler` 插件定期扫描 `随听归档` 知识库生成/追加工作清单，零重复定时器代码。
 */
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import { 创建随听同步 } from '../../flow/E3_EarSync.ts';
import { loadPairings, SAFE_CODE_RE } from './EarArchive.ts';
export type { EarPairingRule } from './EarArchive.ts';


const SAFE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const SAFE_M4A_FILE_RE = /^[A-Za-z0-9_-]{3,72}\.m4a$/u;


/** 统一输出随听同步路由异常响应。 */
async function sendEarError(reply: FastifyReply, err: unknown, fallbackMessage: string): Promise<void> {
  const mapped = httpCore.mapPluginRouteError({ err, fallbackMessage, extraBadRequestHints: ['非法', '越界'] });
  await httpCore.fail(reply, mapped.statusCode, mapped.errorText);
}


// ======================================= 3. 注册玄圭随听 N 对 N 同步与回放路由 =======================================

/** 注册 `/api/ear/pairings`、`/api/ear/ingest`、`/api/ear/audio/*` 与 `/api/ear/scan-now` 路由。 */
export function registerEarSyncRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const getRoot = (): string => httpCore.getRuntimeDir(bus, 'ear_sync', '定位玄圭随听多对接码同步与压缩录音目录');
  const sync = 创建随听同步(bus);

  app.get('/api/ear/pairings', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      httpCore.requireRoles(httpCore.requestAuth(bus, req), ['boss_admin']);
      const result = await sync.readSettings(getRoot());
      await reply.code(200).send(result);
    } catch (err) {
      await sendEarError(reply, err, '读取随听对接码配置失败');
    }
  });

  app.put('/api/ear/pairings', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      httpCore.requireRoles(httpCore.requestAuth(bus, req), ['boss_admin']);
      const body = await httpCore.requireJsonBody(req, reply);
      if (!body) return;
      if (!Array.isArray(body.items)) { await httpCore.fail(reply, 400, '缺少 items 数组'); return; }
      const result = await sync.saveSettings({ rootDir: getRoot(), items: body.items });
      await reply.code(200).send(result);
    } catch (err) {
      await sendEarError(reply, err, '保存随听对接码配置失败');
    }
  });

  app.post('/api/ear/scan-now', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      httpCore.requireRoles(httpCore.requestAuth(bus, req), ['boss_admin']);
      const result = sync.scanNow();
      if (!result) { await httpCore.fail(reply, 503, 'scheduler_unavailable'); return; }
      await reply.code(200).send(result);
    } catch (err) {
      await sendEarError(reply, err, '触发随听知识库扫描失败');
    }
  });

  app.post('/api/ear/ingest', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = await httpCore.requireJsonBody(req, reply);
      if (!body) return;
      const headerCode = typeof req.headers['x-ear-code'] === 'string' ? req.headers['x-ear-code'] : '';
      const rawCode = headerCode.trim() || recordUtils.readStringField({ record: body, keys: ['pairingCode', 'code'] });
      const result = await sync.ingest({ rootDir: getRoot(), rawCode, body });
      if (!result) { await httpCore.fail(reply, 401, '无效或已停用的随听对接码'); return; }
      await reply.code(200).send(result);
    } catch (err) {
      await sendEarError(reply, err, '接收随听历史文字与压缩录音失败');
    }
  });

  app.get('/api/ear/audio/:code/:day/:file', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const code = httpCore.readParam(req, 'code');
      const day = httpCore.readParam(req, 'day');
      const file = httpCore.readParam(req, 'file');
      if (!SAFE_CODE_RE.test(code) || !SAFE_DAY_RE.test(day) || !SAFE_M4A_FILE_RE.test(file)) {
        await httpCore.fail(reply, 400, '非法的随听录音参数');
        return;
      }
      const rootDir = getRoot();
      const auth = httpCore.requestAuth(bus, req);
      if (auth.hasCredentials && !auth.verified) { await httpCore.fail(reply, 401, '无效凭据'); return; }
      const adminOk = auth.verified && auth.role === 'boss_admin';
      const qCode = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.query), keys: ['code'] });
      const pairings = await loadPairings(rootDir);
      const codeOk = qCode.length > 0 && httpCore.safeTokenMatch(qCode, code)
        && pairings.some((p) => p.enabled && httpCore.safeTokenMatch(p.code, code));
      if (!adminOk && !codeOk) { await httpCore.fail(reply, 401, '未授权访问随听录音'); return; }

      const audioRoot = path.resolve(rootDir, 'audio');
      const target = path.resolve(audioRoot, code, day, file);
      const stored = await pathGuard.解析受控已存在实路径({
        rootPath: audioRoot, targetPath: target,
      }).catch(() => undefined);
      if (!stored?.stat.isFile()) { await httpCore.fail(reply, 404, '录音文件已按配额清理或不存在'); return; }
      void reply.headers({
        'Content-Type': 'audio/mp4', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
      });
      await httpCore.sendControlledFileStream(req, reply, stored.realPath, stored.stat.size);
    } catch (err) {
      await sendEarError(reply, err, '读取随听压缩录音失败');
    }
  });
}
