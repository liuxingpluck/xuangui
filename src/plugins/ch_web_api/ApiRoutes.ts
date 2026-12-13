/**
 * 积木 AI HTTP 渠道系统、配置热同步、目录、工具执行、审批与本机开发路由（归属 `ch_web_api` 插件目录）：
 * 1. 系统与偏好：`/api/health`、`/api/programs`、`/api/auth/*`、`/api/client-logs`、`/api/logs/payload/*`；
 * 2. 机器人与配置热同步：`GET/POST/PATCH /api/bots*`、`GET/PATCH /api/settings*`、`GET /api/settings/events` SSE；
 * 3. 模型/工具目录与执行：`/api/models`、`/api/tools`、`POST /api/tools/execute`；
 * 4. 审核与本机开发：`/api/approvals*`、`/api/shell/attention`、`/api/dev/*`、`/api/prompts/file`；
 * 5. 核心导出：`registerApiAndSystemRoutes`（返回 `notifyConfigReloaded` 与 `closeAll` 句柄）。
 * 上游调用方：`ch_web_api/Index.ts`；下游依赖：`HttpCore.ts`、`builtin-tools/FileAndCmdOps.ts`、`utils/ConfigUtils.ts`。
 */
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import type * as http from 'node:http';
import * as path from 'node:path';
import * as url from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import * as yaml from 'yaml';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { BotConfig, BotWebhookConfig, ConfigSnapshot, SessionInstance, SessionState } from '../../types/Types.ts';
import * as agyQuotaProbe from '../../utils/AgyQuotaProbe.ts';
import * as botConfigWriter from '../../utils/ConfigUtils.ts';
import * as d3RuntimeManager from '../../utils/D3RuntimeManager.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as companionOps from '../builtin-tools/CompanionOps.ts';
import * as shellAttention from '../builtin-tools/FileAndCmdOps.ts';
import * as httpCore from './HttpCore.ts';

//==========================================================
//  0. 常量与安全路径/配置/会话辅助函数
//==========================================================

/** 单次 `POST /api/client-logs` 允许批量落盘的最大日志条数。 */
const MAX_CLIENT_LOG_BATCH = 100;
/** 单条前端日志行格式化后的最大字符宽度。 */
const MAX_CLIENT_LOG_LINE_LENGTH = 500;
/** 机器人档案中展示飞书 `app_id` 时保留的脱敏前缀长度。 */
const FEISHU_APP_ID_PREFIX_CHARS = 6;
/** 当前模块推导的本地源码 `src/` 根目录路径。 */
const SRC_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..');

/** 校验真实解析路径是否仍严格处于根目录内部，防符号链接逃逸。 */
function isRealpathWithinRoot(rootDir: string, targetPath: string, allowRoot: boolean): boolean {
  try {
    return pathGuard.严格位于目录内({
      rootPath: fs.realpathSync(rootDir),
      targetPath: fs.realpathSync(targetPath),
      allowRoot,
    });
  } catch {
    return false;
  }
}

/** 跨运行时异步分离启动本机桌面进程（优先 Bun.spawn，缺省回退 child_process）。 */
function launchDetachedCommand(cmd: string, args: readonly string[]): void {
  if (globalThis.Bun !== undefined && typeof globalThis.Bun.spawn === 'function') {
    globalThis.Bun.spawn([cmd, ...args], { stdout: 'ignore', stderr: 'ignore' }).unref();
    return;
  }
  childProcess.spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

/** 解析当前生效的本地源码 src/ 根目录（定位 Flow_A1_Main，绝不暴露给远端）。 */
function resolveEffectiveSourceRoot(bus?: Bus): { readonly available: boolean; readonly srcRoot: string } {
  let configuredSourceDir = '';
  if (bus !== undefined) {
    const cfg = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '解析本地开发源码根目录以判定源码跳转可用性',
    });
    if (cfg.dev !== undefined && typeof cfg.dev.sourceDir === 'string') {
      configuredSourceDir = cfg.dev.sourceDir.trim();
    }
  }
  const hasMainEntry = (root: string): boolean => (
    fs.existsSync(path.join(root, 'Flow_A1_Main.ts')) || fs.existsSync(path.join(root, 'Flow_A1_Main.js'))
  );
  if (configuredSourceDir.length > 0) {
    const configuredSrcRoot = path.resolve(configuredSourceDir, 'src');
    return { available: hasMainEntry(configuredSrcRoot), srcRoot: configuredSrcRoot };
  }
  const slashRoot = SRC_ROOT.replace(/\\/gu, '/');
  const isBunVirtual = slashRoot.includes('/~BUN/') || slashRoot.includes('/$bunfs/');
  return { available: !isBunVirtual && hasMainEntry(SRC_ROOT), srcRoot: SRC_ROOT };
}

/**
 * 解析并校验允许跳转的本地文件绝对路径与行号（仅放行 `src/` 源码与 `prompts/` 提示词文件）。
 * 安全边界：拦截 `..`、空字节、盘符绝对路径与符号链接逃逸，拒绝越界读取或打开宿主机任意文件。
 */
function resolveAllowedOpenTarget(location: string, bus?: Bus):
  | { readonly ok: true; readonly absFile: string; readonly lineStr: string }
  | { readonly ok: false; readonly statusCode: number; readonly error: string } {
  // 1. 解析并校验路径段与行号语法（prompts/ 路径允许省略行号）
  if (location.length === 0 || location.includes('..') || location.includes('\0')) {
    return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
  }
  let relFile = location;
  let lineStr = '1';
  const colonIdx = location.lastIndexOf(':');
  const isPromptOnly = location.replace(/\\/gu, '/').startsWith('prompts/') && colonIdx < 0;
  if (!isPromptOnly) {
    if (colonIdx <= 0) return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
    relFile = location.slice(0, colonIdx);
    lineStr = location.slice(colonIdx + 1);
    if (!/^\d+$/u.test(lineStr) || Number(lineStr) < 1) {
      return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
    }
  }
  const relSlash = relFile.replace(/\\/gu, '/');
  if (path.isAbsolute(relFile) || relFile.includes(':') || relFile.startsWith('/') || relFile.startsWith('\\')) {
    return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
  }


  // 2. 分支一：prompts/ 目录下独立提示词文件（拒绝符号链接）
  if (relSlash.startsWith('prompts/') && bus !== undefined) {
    const promptsRoot = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['prompts'],
      reason: '解析提示词根目录以在编辑器打开独立提示词文件',
    });
    const absPrompt = path.resolve(promptsRoot, relSlash.slice('prompts/'.length));
    if (!pathGuard.严格位于目录内({ rootPath: promptsRoot, targetPath: absPrompt, allowRoot: false })) {
      return { ok: false, statusCode: 400, error: '提示词路径越界' };
    }
    const stat = pathGuard.安全读取链接状态({ targetPath: absPrompt });
    if (stat === undefined) return { ok: false, statusCode: 404, error: 'source_file_not_found' };
    if (stat.isSymbolicLink() || !isRealpathWithinRoot(promptsRoot, absPrompt, false)) {
      return { ok: false, statusCode: 400, error: '提示词路径越界' };
    }
    if (!stat.isFile()) return { ok: false, statusCode: 404, error: 'source_file_not_found' };
    return { ok: true, absFile: absPrompt, lineStr };
  }


  // 3. 分支二：本地源码 src/ 目录文件（复核源码目录可用性与符号链接真实边界）
  const resolvedSource = resolveEffectiveSourceRoot(bus);
  if (!resolvedSource.available) return { ok: false, statusCode: 404, error: 'source_dir_unavailable' };
  const absSrc = path.resolve(resolvedSource.srcRoot, relFile);
  if (!pathGuard.严格位于目录内({ rootPath: resolvedSource.srcRoot, targetPath: absSrc, allowRoot: false })) {
    return { ok: false, statusCode: 400, error: '源码路径越界' };
  }
  const srcStat = pathGuard.安全读取链接状态({ targetPath: absSrc });
  if (srcStat === undefined) return { ok: false, statusCode: 404, error: 'source_file_not_found' };
  if (srcStat.isSymbolicLink() && !isRealpathWithinRoot(resolvedSource.srcRoot, absSrc, false)) {
    return { ok: false, statusCode: 400, error: '源码路径越界' };
  }
  let realIsFile = srcStat.isFile();
  if (srcStat.isSymbolicLink()) {
    try { realIsFile = fs.statSync(absSrc).isFile(); } catch { realIsFile = false; }
  }
  if (!realIsFile) return { ok: false, statusCode: 404, error: 'source_file_not_found' };
  return { ok: true, absFile: absSrc, lineStr };
}

/** 从配置快照安全提取指定机器人关联的飞书应用脱敏绑定状态。 */
function resolveBotFeishuBinding(config: ConfigSnapshot, bot: BotConfig): {
  readonly enabled: boolean;                                          /** 是否已启用飞书绑定 */
  readonly appIdMasked: string;                                       /** 脱敏后的 App ID 前缀 */
} {
  let channelsObj = recordUtils.toPlainObject(config.channels);
  if (Object.keys(channelsObj).length === 0) channelsObj = recordUtils.toPlainObject(config.raw.channels);
  const feishuRaw = recordUtils.toPlainObject(channelsObj.feishu);
  if (Object.keys(feishuRaw).length === 0) return { enabled: false, appIdMasked: '' };

  const channelEnabled = feishuRaw.enabled === true;
  let candidates: Record<string, unknown>[] = [feishuRaw];
  if (Array.isArray(feishuRaw.apps)) {
    candidates = feishuRaw.apps.filter(
      (rawApp): rawApp is Record<string, unknown> => recordUtils.isPlainObject(rawApp),
    );
  }

  let matchedApp: Record<string, unknown> | undefined;
  for (const appRec of candidates) {
    const targetBot = recordUtils.readStringField({ record: appRec, keys: ['bot_id', 'botId', 'bot', 'default_bot'] });
    if (targetBot !== bot.id && targetBot !== bot.name) continue;
    if (matchedApp === undefined || appRec.enabled !== false) matchedApp = appRec;
    if (appRec.enabled !== false) break;
  }
  if (matchedApp === undefined) {
    const hasBoundIds = Array.isArray(bot.feishuOpenIds) && bot.feishuOpenIds.length > 0;
    return { enabled: channelEnabled && hasBoundIds && candidates.some((r) => r.enabled !== false), appIdMasked: '' };
  }
  const rawAppId = recordUtils.readStringField({ record: matchedApp, keys: ['app_id', 'appId'] });
  const appIdMasked = rawAppId.length > 0 ? `${rawAppId.slice(0, FEISHU_APP_ID_PREFIX_CHARS)}****` : '';
  return { enabled: channelEnabled && matchedApp.enabled !== false, appIdMasked };
}

/** 组装返回给前端的丰富化 Bot 详情（含提示词相对路径、脱敏 Webhook 与飞书状态）。 */
function buildRichBotProfile(bus: Bus, config: ConfigSnapshot, bot: BotConfig): Record<string, unknown> {
  const webhooks = (bot.webhooks ?? []).map((hook) => ({
    ...hook,
    ...(hook.token && hook.token.length > 0 ? { token: '******' } : {}),
  }));
  const promptFiles = bus.CallFn({
    from: 'ch_web_api', plugin: 'bots', fn: 'getPromptFiles', args: [bot.id], reason: '查询机器人当前实际生效的独立提示词相对路径列表',
  });
  let sharedMemberBotIds: string[] = [];
  if (Array.isArray(bot.sharedMemberBotIds)) sharedMemberBotIds = [...(bot.sharedMemberBotIds as string[])];
  return {
    id: bot.id, name: bot.name, model: bot.model, workspace: bot.workspace,
    systemPrompt: bot.systemPrompt, relayWorker: bot.relayWorker ?? '', parentBotId: bot.parentBotId ?? '',
    sharedMemberBotIds, avatar: bot.avatar ?? '', webhooks,
    feishuOpenIds: Array.isArray(bot.feishuOpenIds) ? [...(bot.feishuOpenIds as string[])] : [],
    feishu: resolveBotFeishuBinding(config, bot), promptDir: 'prompts/', promptFiles,
  };
}

/** 从 SQLite web_preferences 读取默认界面偏好 JSON。 */
function readDefaultWebPreferences(bus: Bus): Record<string, unknown> {
  const row = bus.CallFn({
    from: 'ch_web_api', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT value_json FROM web_preferences WHERE pref_key = ?', params: ['default'] }],
    reason: '读取界面引导与偏好配置快照',
  });
  if (row === undefined || typeof row.value_json !== 'string') return {};
  try { return recordUtils.toPlainObject(JSON.parse(row.value_json) as unknown); } catch { return {}; }
}

/** 将配置写回异常映射为语义化 HTTP 400/404/500 JSON 响应。 */
async function replyConfigWriteError(reply: FastifyReply, err: unknown): Promise<void> {
  const code = httpCore.readErrorStatusCode(err);
  const httpStatus = code === 400 || code === 404 ? code : 500;
  await reply.code(httpStatus).send({ ok: false, error: recordUtils.getErrorMessage(err) });
}

/** 校验并规整新建机器人请求中的出站 Webhook 列表。 */
function parseNewBotWebhooks(rawHooks: unknown): BotWebhookConfig[] {
  if (rawHooks === undefined) return [];
  if (!Array.isArray(rawHooks)) throw httpCore.createRouteError({ statusCode: 400, message: '参数 webhooks 必须为数组' });
  const cleanHooks: BotWebhookConfig[] = [];
  for (const h of rawHooks) {
    if (!recordUtils.isPlainObject(h)) {
      throw httpCore.createRouteError({ statusCode: 400, message: 'webhooks 元素必须为对象' });
    }
    const targetUrl = recordUtils.readStringField({ record: h, keys: ['url'] });
    if (!/^https?:\/\//iu.test(targetUrl)) {
      throw httpCore.createRouteError({ statusCode: 400, message: 'Webhook 地址必须以 http:// 或 https:// 开头' });
    }
    try {
      if (new URL(targetUrl).hostname.length === 0) throw new Error('missing_host');
    } catch {
      throw httpCore.createRouteError({ statusCode: 400, message: 'Webhook 地址不是合法的 HTTP(S) URL' });
    }
    const proxy = recordUtils.readStringField({ record: h, keys: ['proxy'] });
    const token = recordUtils.readStringField({ record: h, keys: ['token'] });
    cleanHooks.push({
      id: recordUtils.readStringField({ record: h, keys: ['id'] }) || `wh_${crypto.randomBytes(3).toString('hex')}`,
      name: recordUtils.readStringField({ record: h, keys: ['name'] }) || 'Webhook',
      url: targetUrl,
      enabled: h.enabled !== false,
      ...(proxy.length > 0 ? { proxy } : {}),
      ...(token.length > 0 ? { token } : {}),
    });
  }
  return cleanHooks;
}

/** 解析并校验外部工具调用绑定会话（传入合法 20 位 ID 则复用，否则新建临时隔离会话）。 */
function resolveToolExecSession(bus: Bus, botId: string, sessionId: string): {
  readonly session: SessionInstance;                                  /** 目标会话实例 */
  readonly created: boolean;                                          /** 是否本次临时创建 */
  readonly prevState: SessionState;                                   /** 调用前状态 */
} {
  if (recordUtils.ID20_RE.test(sessionId)) {
    const existing = bus.CallFn({
      from: 'ch_web_api', plugin: 'sessions', fn: 'get', args: [sessionId], reason: '外部 HTTP 工具调用复用指定 20 位会话上下文',
    });
    if (existing !== undefined) return { session: existing, created: false, prevState: existing.row.state };
  }
  let workspaceId = 'default';
  const resolvedBotId = botId.length > 0 ? botId : 'default';
  if (botId.length > 0) {
    const picked = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '为外部 HTTP 工具调用匹配所属机器人与工作区范围',
    });
    if (picked !== undefined && picked.workspace.trim().length > 0) workspaceId = picked.workspace.trim();
  }
  const createdSession = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', originBotId: resolvedBotId, currentBotId: resolvedBotId,
      meta: { botId: resolvedBotId, workspace: workspaceId, workspaceId, channel: 'http_tool' },
    }],
    reason: '为外部 HTTP 工具调用创建受控会话容器',
  });
  return { session: createdSession, created: true, prevState: createdSession.row.state };
}

/** 注册系统、配置热同步、目录与工具执行、审批与本机开发全部 HTTP 路由。 */
export function registerApiAndSystemRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
  readonly getPort: () => number;                                     /** 获取监听端口 */
  readonly appVersion: string;                                        /** 当前包版本号 */
}): { readonly notifyConfigReloaded: () => void; readonly closeAll: () => void } {
  const { app, bus } = deps;

  // 1. 注册系统健康探针、伴生微服务与身份/偏好读写路由
  app.get('/api/health', async () => {
    const rootDir = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'root', reason: '读取数据根目录名称返回健康摘要' });
    const dbPath = bus.ReadVal({ from: 'ch_web_api', plugin: 'store', key: 'dbPath', reason: '返回 SQLite 数据库文件路径' });
    const onlinePlugins = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'listOnlinePlugins', args: [], reason: '返回当前在线插件清单',
    });
    const pluginNames = onlinePlugins.map((item) => item.name);
    const nowDate = new Date();
    const workspaceEnabled = pluginNames.includes('workspaces');
    const checklistEnabled = pluginNames.includes('checklist');
    const modelTreeEnabled = pluginNames.includes('model-tree');
    const enabledNavs = ['bots'];
    if (workspaceEnabled) enabledNavs.push('workspace');
    if (checklistEnabled) enabledNavs.push('checklist');
    if (modelTreeEnabled) enabledNavs.push('model-tree');
    return {
      ok: true, project: 'jimubots', engine: 'fastify', sourceDir: 'src',
      sourceAvailable: resolveEffectiveSourceRoot(bus).available,
      dataDirName: path.basename(rootDir), port: deps.getPort(), version: deps.appVersion,
      shellVersion: '', dbPath: path.basename(dbPath), logDir: 'logs',
      busLogFile: `logs/${tracer.GetDailyLogFileName(nowDate)}`,
      webLogFile: `logs/${httpCore.生成前端日志名称(nowDate)}`,
      plugins: pluginNames, enabledNavs,
      capabilities: {
        bots: true, workspace: workspaceEnabled, checklist: checklistEnabled, modelTree: modelTreeEnabled,
        settings: true, guide: true, theme: true, tasks: false, arch: false,
      },
    };
  });

  app.post('/api/ui/control', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const cfg = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '解析前端操控目标机器人' });
    const cmd = companionOps.parseUiControlPayload(recordUtils.toPlainObject(req.body), cfg);
    if (Object.keys(cmd).length === 0) {
      await reply.code(400).send({ ok: false, error: '至少提供一个前端操控参数' });
      return;
    }
    const emitted = groupRoomUtils.emitUiControlCommand(cmd);
    const hasVp = cmd.zoom !== undefined || cmd.zoomAction !== undefined
      || cmd.centerCardId !== undefined || cmd.centerTitle !== undefined;
    if (hasVp) {
      groupRoomUtils.emitFocusViewportCommand({
        scopeId: cmd.selectBotId || 'default',
        zoom: cmd.zoom, zoomAction: cmd.zoomAction,
        centerCardId: cmd.centerCardId, centerTitle: cmd.centerTitle,
      });
    }
    await reply.code(200).send({ ok: true, command: emitted });
  });

  app.get('/api/programs', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    return httpCore.probeCompanionPrograms();
  });

  app.get('/api/d3runtime/status', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const d3Root = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['d3runtime'],
      reason: '查询 d3runtime 第三方离线运行时安装状态清单',
    });
    return { ok: true, dirName: 'd3runtime', items: d3RuntimeManager.getD3RuntimeStatusList(d3Root) };
  });

  app.post('/api/d3runtime/install', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const id = d3RuntimeManager.parseD3RuntimeId(body.id);
    if (id === undefined) {
      await reply.code(400).send({ ok: false, error: '非法运行时 id（可选 voice-asr / mineru / python / strata / rust）' });
      return;
    }
    const region = d3RuntimeManager.parseD3NetworkRegion(body.region);
    const d3Root = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['d3runtime'],
      reason: `按 ${region} 线路启动 ${id} 离线运行时安装任务`,
    });
    const res = d3RuntimeManager.startD3RuntimeInstall({ d3Root, id, region });
    await reply.code(202).send({ ok: true, started: res.started, item: res.status });
  });

  app.post('/api/d3runtime/cancel', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const id = d3RuntimeManager.parseD3RuntimeId(body.id);
    if (id === undefined) {
      await reply.code(400).send({ ok: false, error: '非法运行时 id' });
      return;
    }
    const d3Root = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['d3runtime'],
      reason: `取消 ${id} 离线运行时安装任务`,
    });
    const cancelled = d3RuntimeManager.cancelD3RuntimeInstall(d3Root, id);
    await reply.code(200).send({ ok: true, cancelled, id });
  });

  app.get('/api/auth/me', async (req, reply) => {
    const config = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '探测当前请求登录态与身份' });
    const auth = httpCore.checkHttpAuth({ req, config });
    if (!auth.verified) {
      await reply.code(401).send({ ok: false, authenticated: false, error: 'unauthorized' });
      return;
    }
    await reply.code(200).send({
      ok: true, authenticated: true, role: 'boss_admin', isLocal: auth.isLocal,
      user: {
        id: 'local-boss', username: 'boss', displayName: '本机老板',
        role: 'boss_admin', status: 'active', allowedWorkspaces: [],
      },
    });
  });

  app.get('/api/auth/preferences', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    return { ok: true, persisted: true, username: 'boss', preferences: readDefaultWebPreferences(bus) };
  });

  app.patch('/api/auth/preferences', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const merged = { ...readDefaultWebPreferences(bus), ...recordUtils.toPlainObject(body.preferences) };
    const upsertSql = [
      'INSERT INTO web_preferences (pref_key, value_json, updated_at) VALUES (?, ?, ?)',
      'ON CONFLICT(pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;',
    ].join(' ');
    bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'runSql',
      args: [{ sql: upsertSql, params: ['default', JSON.stringify(merged), Date.now()] }],
      reason: '持久化前端引导与界面偏好至 SQLite',
    });
    return { ok: true, persisted: true, username: 'boss', preferences: merged };
  });


  // 2. 注册机器人档案增改查路由（GET / POST / PATCH /api/bots*）
  app.get('/api/bots', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取 config.yaml 机器人配置清单',
    });
    const activityMap = groupRoomUtils.readLastActivityByBotId({ bus, from: 'ch_web_api' });
    const bots = config.bots.map((bot) => {
      const act = activityMap.get(bot.id);
      return {
        ...buildRichBotProfile(bus, config, bot),
        lastMessageAt: act !== undefined ? act.lastMessageAt : 0,
        lastMessagePreview: act !== undefined ? act.lastMessagePreview : '',
      };
    });
    return { ok: true, bots };
  });

  app.patch('/api/bots/:botId', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const botId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['botId'] });
    if (botId.length === 0) { await reply.code(400).send({ ok: false, error: 'botId 不能为空' }); return; }
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    const patch: Record<string, unknown> = {};
    const patchKeys = [
      'name', 'model', 'workspace', 'systemPrompt', 'relayWorker',
      'parentBotId', 'sharedMemberBotIds', 'avatar', 'webhooks', 'feishuOpenIds',
    ];
    for (const key of patchKeys) {
      if (Object.hasOwn(body, key) && body[key] !== undefined) patch[key] = body[key];
    }
    if (patch.parentBotId === undefined && body.parent_bot_id !== undefined) {
      patch.parentBotId = body.parent_bot_id;
    }
    if (patch.sharedMemberBotIds === undefined && body.shared_member_bot_ids !== undefined) {
      patch.sharedMemberBotIds = body.shared_member_bot_ids;
    }
    if (patch.feishuOpenIds === undefined && body.feishu_open_ids !== undefined) {
      patch.feishuOpenIds = body.feishu_open_ids;
    }
    if (Array.isArray(patch.webhooks)) {
      const existingBot = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '还原脱敏 Webhook 令牌',
      });
      let oldHooks: readonly BotWebhookConfig[] = [];
      if (existingBot !== undefined && Array.isArray(existingBot.webhooks)) oldHooks = existingBot.webhooks;
      patch.webhooks = (patch.webhooks as unknown[]).map((rawH) => {
        if (!recordUtils.isPlainObject(rawH)) return rawH;
        const old = oldHooks.find((o) => o.id === rawH.id || o.url === rawH.url);
        if (rawH.token === '******' && old !== undefined && typeof old.token === 'string' && old.token.length > 0) {
          return { ...rawH, token: old.token };
        }
        return rawH;
      });
    }
    if (Object.keys(patch).length === 0) { await reply.code(400).send({ ok: false, error: '至少需要提供一个可更新字段' }); return; }

    try {
      const updatedBot = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'updateBotConfig', args: [{ botId, patch }],
        reason: '局部更新机器人配置并无损写回 config.yaml 后热重载生效',
      });
      const latestConfig = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取热重载后的配置快照以组装最新机器人详情',
      });
      await reply.code(200).send({ ok: true, bot: buildRichBotProfile(bus, latestConfig, updatedBot) });
    } catch (err) {
      await replyConfigWriteError(reply, err);
    }
  });

  app.post('/api/bots', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const cleanName = groupRoomUtils.sanitizeGroupName(recordUtils.readStringField({ record: body, keys: ['name'] }));
    if (cleanName.length === 0) {
      await reply.code(400).send({ ok: false, error: '机器人名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字' });
      return;
    }

    const rawBotId = recordUtils.readStringField({ record: body, keys: ['id'] });
    let botId = rawBotId.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 48);
    if (botId.length === 0 || recordUtils.RESERVED_PROTO_KEYS.has(botId) || pathGuard.RESERVED_DEVICE_RE.test(botId)) {
      botId = `bot_${crypto.randomBytes(3).toString('hex')}`;
    }
    const configPath = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'configPath', reason: '读取 config.yaml 路径以新建机器人',
    });
    const currentCfg = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '校验新建机器人 ID 是否重名',
    });
    if (currentCfg.bots.some((b) => b.id === botId)) botId = `${botId}_${crypto.randomBytes(2).toString('hex')}`;

    const relayWorker = recordUtils.readStringField({ record: body, keys: ['relayWorker', 'relay_worker'] });
    const rawParentBotId = recordUtils.readStringField({ record: body, keys: ['parentBotId', 'parent_bot_id'] });
    let resolvedParentBotId = '';
    if (rawParentBotId.length > 0) {
      const parentTarget = currentCfg.bots.find((b) => b.id === rawParentBotId || b.name === rawParentBotId);
      if (parentTarget === undefined) {
        await reply.code(400).send({ ok: false, error: `找不到父级机器人：${rawParentBotId}` });
        return;
      }
      const grandParentId = parentTarget.parentBotId ?? '';
      let grandParent: typeof parentTarget | undefined;
      if (grandParentId.length > 0) grandParent = currentCfg.bots.find((b) => b.id === grandParentId);
      const hasGrandParentParent = grandParent !== undefined
        && typeof grandParent.parentBotId === 'string' && grandParent.parentBotId.length > 0;
      if (hasGrandParentParent) {
        await reply.code(400).send({ ok: false, error: '层级最多支持三层（通道主 Bot → 好友个人 → 飞书群）' });
        return;
      }
      resolvedParentBotId = parentTarget.id;
    }
    const rawShared = body.sharedMemberBotIds ?? body.shared_member_bot_ids;
    let cleanSharedMembers: string[] = [];
    if (Array.isArray(rawShared)) {
      cleanSharedMembers = [
        ...new Set(rawShared.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean)),
      ];
    }
    const avatar = recordUtils.readStringField({ record: body, keys: ['avatar'] });
    const workspace = recordUtils.readStringField({ record: body, keys: ['workspace'] }) || 'default';
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(workspace) || pathGuard.RESERVED_DEVICE_RE.test(workspace)) {
      await reply.code(400).send({ ok: false, error: `非法工作区名称（仅允许 1-48 位字母/数字/_/-）：${workspace}` });
      return;
    }
    const systemPrompt = recordUtils.readStringField({ record: body, keys: ['systemPrompt', 'system_prompt'] });
    let model = recordUtils.readStringField({ record: body, keys: ['model'] });
    if (model.length === 0 && relayWorker.length > 0) model = `external/${relayWorker}`;
    if (model.length === 0) {
      const rawCfgObj = recordUtils.toPlainObject(currentCfg.raw);
      model = recordUtils.readStringField({ record: rawCfgObj, keys: ['default_model', 'defaultModel'] })
        || 'agy_cli/gemini-4-neon-high';
    }

    let cleanHooks: BotWebhookConfig[];
    let cleanFeishuIds: string[] = [];
    try {
      cleanHooks = parseNewBotWebhooks(body.webhooks);
      const rawFeishuIds = body.feishuOpenIds ?? body.feishu_open_ids;
      if (rawFeishuIds !== undefined) cleanFeishuIds = botConfigWriter.validateFeishuOpenIdsList(rawFeishuIds);
    } catch (err) {
      await reply.code(400).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return;
    }

    try {
      const rawYaml = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : 'bots: []\n';
      let doc = yaml.parseDocument(rawYaml);
      if (doc.contents !== null && !yaml.isMap(doc.contents)) doc = yaml.parseDocument('bots: []\n');
      let botsNode = doc.get('bots', true);
      if (!yaml.isSeq(botsNode)) { botsNode = doc.createNode([]); doc.set('bots', botsNode); }
      const newEntry = {
        id: botId, name: cleanName, model, workspace,
        ...(relayWorker.length > 0 ? { relay_worker: relayWorker } : {}),
        ...(resolvedParentBotId.length > 0 ? { parent_bot_id: resolvedParentBotId } : {}),
        ...(cleanSharedMembers.length > 0 ? { shared_member_bot_ids: cleanSharedMembers } : {}),
        ...(avatar.length > 0 ? { avatar } : {}),
        ...(cleanFeishuIds.length > 0 ? { feishu_open_ids: cleanFeishuIds } : {}),
        system_prompt: systemPrompt, webhooks: cleanHooks,
      };
      (botsNode as yaml.YAMLSeq).items.push(doc.createNode(newEntry));
      botConfigWriter.原子写入文件({ filePath: configPath, content: doc.toString() });
      bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'reloadConfig', args: [], reason: '新建机器人后重载 config.yaml',
      });
      const created = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '读取刚创建的机器人配置',
      });
      const rawBot = created ?? {
        id: botId, name: cleanName, model, workspace, systemPrompt,
        ...(relayWorker.length > 0 ? { relayWorker } : {}),
        ...(resolvedParentBotId.length > 0 ? { parentBotId: resolvedParentBotId } : {}),
        ...(cleanSharedMembers.length > 0 ? { sharedMemberBotIds: cleanSharedMembers } : {}),
        ...(avatar.length > 0 ? { avatar } : {}),
        ...(cleanFeishuIds.length > 0 ? { feishuOpenIds: cleanFeishuIds } : {}),
        webhooks: cleanHooks,
      };
      let feishuOpenIds: string[] = [];
      if (Array.isArray(rawBot.feishuOpenIds)) feishuOpenIds = [...(rawBot.feishuOpenIds as string[])];
      const safeBot = {
        ...rawBot,
        feishuOpenIds,
        webhooks: (rawBot.webhooks ?? []).map((hook) => ({
          ...hook,
          ...(hook.token && hook.token.length > 0 ? { token: '******' } : {}),
        })),
      };
      await reply.code(201).send({ ok: true, bot: safeBot });
    } catch (err) {
      await reply.code(500).send({ ok: false, error: recordUtils.getErrorMessage(err) });
    }
  });


  // 3. 注册系统配置读写、热重载与零 CPU SSE 推送路由（/api/settings*）
  const sseClients = new Set<http.ServerResponse>();
  const notifyConfigReloaded = (): void => {
    if (sseClients.size === 0) return;
    const revision = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'configRevision', reason: '读取最新配置版本号并推送给已订阅设置页客户端',
    });
    const frame = `event: config_changed\ndata: ${JSON.stringify({ revision, updatedAt: Date.now() })}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  };
  const closeAll = (): void => {
    for (const res of [...sseClients]) {
      try { res.end(); } catch { /* 忽略关闭异常 */ }
    }
    sseClients.clear();
  };
  app.addHook('onClose', async () => { closeAll(); });

  app.get('/api/settings', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照并脱敏返还给设置面板' });
    const configRevision = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'configRevision', reason: '返回当前配置版本号供前端校验同步状态',
    });
    return { ok: true, configRevision, settings: httpCore.脱敏配置对象({ value: config.raw }) };
  });

  app.get('/api/providers/agy-quota', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const query = recordUtils.toPlainObject(req.query);
    const refreshRaw = typeof query.refresh === 'string' ? query.refresh.trim().toLowerCase() : '';
    const forceRefresh = refreshRaw === '1' || refreshRaw === 'true';
    const config = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取供应商配置以探测 Antigravity 多账号实时额度',
    });
    const summary = await agyQuotaProbe.probeAgyAccountsQuota({ providers: config.providers, forceRefresh });
    return { ok: true, ...summary };
  });

  // 实机监听模式下启动 2.5 秒后执行一次静默预热（不设周期轮询，零闲时 CPU 开销）
  const agyWarmTimer = setTimeout(() => {
    if (deps.getPort() <= 0 || (process.env.JIMUBOTS_AGY_CLOUDCODE_BASE?.trim().length ?? 0) > 0) return;
    try {
      const cfg = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '启动后一次性预热 Antigravity 多账号实时额度缓存',
      });
      if (agyQuotaProbe.discoverAgyAccounts(cfg.providers).length > 0) {
        void agyQuotaProbe.probeAgyAccountsQuota({ providers: cfg.providers }).catch(() => undefined);
      }
    } catch { /* 停机或配置尚未就绪时静默忽略 */ }
  }, 2_500);
  agyWarmTimer.unref();
  app.addHook('onClose', async () => { clearTimeout(agyWarmTimer); });

  app.patch('/api/settings', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const rawDefaultModel = body.defaultModel ?? body.default_model;
    const rawFeishuEnabled = body.feishuEnabled ?? body.feishu_enabled;
    const rawPingSec = body.feishuPingTimeoutSec ?? body.feishu_ping_timeout_sec;
    const rawVoiceBot = body.voiceDefaultBot ?? body.voice_default_bot;
    if (rawDefaultModel !== undefined && typeof rawDefaultModel !== 'string') {
      await reply.code(400).send({ ok: false, error: 'defaultModel 必须为字符串' }); return;
    }
    if (rawFeishuEnabled !== undefined && typeof rawFeishuEnabled !== 'boolean') {
      await reply.code(400).send({ ok: false, error: 'feishuEnabled 必须为布尔值' }); return;
    }
    if (rawPingSec !== undefined && typeof rawPingSec !== 'number') {
      await reply.code(400).send({ ok: false, error: 'feishuPingTimeoutSec 必须为数字' }); return;
    }
    if (rawVoiceBot !== undefined && typeof rawVoiceBot !== 'string') {
      await reply.code(400).send({ ok: false, error: 'voiceDefaultBot 必须为字符串' }); return;
    }
    try {
      const nextConfig = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'updateGeneralConfig',
        args: [{
          defaultModel: rawDefaultModel, feishuEnabled: rawFeishuEnabled,
          feishuPingTimeoutSec: rawPingSec, voiceDefaultBot: rawVoiceBot,
        }],
        reason: '更新通用设置并无损写回 config.yaml 后热重载',
      });
      const configRevision = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'configRevision', reason: '返回最新配置版本号供前端校验同步状态',
      });
      await reply.code(200).send({ ok: true, configRevision, settings: httpCore.脱敏配置对象({ value: nextConfig.raw }) });
    } catch (err) {
      await replyConfigWriteError(reply, err);
    }
  });

  app.post('/api/settings/reload', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const nextConfig = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'reloadConfig', args: [], reason: '响应设置抽屉请求重读磁盘 config.yaml',
    });
    return { ok: true, reloaded: true, written: false, settings: httpCore.脱敏配置对象({ value: nextConfig.raw }) };
  });

  app.patch('/api/settings/dev', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    let sourceDir: string | undefined;
    if (Object.hasOwn(body, 'sourceDir')) sourceDir = body.sourceDir as string;
    else if (Object.hasOwn(body, 'source_dir')) sourceDir = body.source_dir as string;
    let editorPath: string | undefined;
    if (Object.hasOwn(body, 'editorPath')) editorPath = body.editorPath as string;
    else if (Object.hasOwn(body, 'editor_path')) editorPath = body.editor_path as string;
    try {
      bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'updateDevConfig', args: [{ sourceDir, editorPath }],
        reason: '更新开发源码目录与编辑器路径并热重载 config.yaml',
      });
      const nextConfig = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取更新后的配置快照以返还脱敏设置与源码可用状态',
      });
      await reply.code(200).send({
        ok: true, sourceAvailable: resolveEffectiveSourceRoot(bus).available,
        settings: httpCore.脱敏配置对象({ value: nextConfig.raw }),
      });
    } catch (err) {
      await replyConfigWriteError(reply, err);
    }
  });

  app.get('/api/settings/events', (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const rawRes = reply.raw;
    reply.hijack();
    if (rawRes.writableEnded || rawRes.destroyed || req.raw.destroyed) return;
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const revision = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'configRevision', reason: 'SSE 建连时下发当前配置版本号',
    });
    try { rawRes.write(`event: ready\ndata: ${JSON.stringify({ revision })}\n\n`); } catch { return; }
    const cleanup = () => {
      sseClients.delete(rawRes);
      req.raw.removeListener('close', cleanup);
      rawRes.removeListener('close', cleanup);
      rawRes.removeListener('error', cleanup);
    };
    sseClients.add(rawRes);
    req.raw.once('close', cleanup);
    rawRes.once('close', cleanup);
    rawRes.once('error', cleanup);
  });


  // 4. 注册前端操作日志落盘、脱敏载荷快照、模型/工具目录与执行路由
  app.post('/api/client-logs', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    if (!Array.isArray(body.entries)) { await reply.code(400).send({ ok: false, error: 'entries 必须为数组' }); return; }
    const lines: string[] = [];
    for (const rawItem of body.entries.slice(0, MAX_CLIENT_LOG_BATCH)) {
      if (recordUtils.isPlainObject(rawItem)) {
        lines.push(httpCore.格式化前端日志行({ entry: rawItem, maxLineLength: MAX_CLIENT_LOG_LINE_LENGTH }));
      }
    }
    const logsDir = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['logs'], reason: '解析并确保前端日志落盘目录 logs 存在',
    });
    const webLogName = httpCore.生成前端日志名称(new Date());
    if (lines.length > 0) await fsp.appendFile(path.join(logsDir, webLogName), `${lines.join('\n')}\n`, 'utf8');
    await reply.code(200).send({ ok: true, written: lines.length, logFile: `logs/${webLogName}` });
  });

  app.get('/api/logs/payload/:date/:file', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const datePart = recordUtils.readStringField({ record: params, keys: ['date'] });
    const filePart = recordUtils.readStringField({ record: params, keys: ['file'] });
    if (!/^\d{8}$/u.test(datePart) || !/^[A-Za-z0-9_-]{4,80}\.json$/u.test(filePart)) {
      await reply.code(400).send({ ok: false, error: '非法的载荷快照路径参数' }); return;
    }
    const logsDir = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['logs'], reason: '解析日志根目录读取脱敏载荷 JSON 快照',
    });
    const payloadsRoot = path.resolve(logsDir, 'payloads');
    const targetPath = path.resolve(payloadsRoot, datePart, filePart);
    if (!targetPath.startsWith(`${payloadsRoot}${path.sep}`)) {
      await reply.code(403).send({ ok: false, error: '路径越界拦截' }); return;
    }
    try {
      const rawJsonText = await fsp.readFile(targetPath, 'utf8');
      const parsedData: unknown = JSON.parse(rawJsonText);
      await reply.code(200).send({ ok: true, relPath: `payloads/${datePart}/${filePart}`, data: parsedData });
    } catch {
      await reply.code(404).send({ ok: false, error: 'payload_not_found' });
    }
  });

  app.get('/api/models', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取供应商模型列表供顶部选择器使用' });
    const models = await httpCore.buildSanitizedModelCatalog({ config });
    return { ok: true, count: models.length, models };
  });

  app.get('/api/tools', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const tools = bus.CallFn({
      from: 'ch_web_api', plugin: 'tools', fn: 'listAll', args: [], reason: '读取全部已注册工具清单与参数 Schema 供内外 AI 发现调用',
    });
    return { ok: true, count: tools.length, tools };
  });

  app.post('/api/tools/execute', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const toolName = recordUtils.readStringField({ record: body, keys: ['name', 'tool'] });
    if (toolName.length === 0) { await reply.code(400).send({ ok: false, error: 'name 不能为空' }); return; }
    const rawArgs = body.arguments ?? body.args;
    if (rawArgs !== undefined && rawArgs !== null && !recordUtils.isPlainObject(rawArgs)) {
      await reply.code(400).send({ ok: false, error: '参数 arguments 必须为 JSON 对象' }); return;
    }
    const ctx = resolveToolExecSession(
      bus,
      recordUtils.readStringField({ record: body, keys: ['botId'] }),
      recordUtils.readStringField({ record: body, keys: ['sessionId'] }),
    );
    if (ctx.prevState === 'archived' || ctx.session.row.archived === true) {
      await reply.code(409).send({ ok: false, error: '目标会话已归档，禁止执行工具' }); return;
    }
    const ac = new AbortController();
    const onClientAbort = () => { if (!reply.raw.writableEnded) ac.abort(); };
    reply.raw.once('close', onClientAbort);

    const prevReply = ctx.session.row.reply;
    const prevMsgLen = ctx.session.messages.length;
    if (ctx.prevState !== 'running') ctx.session.标记运行中();
    let outcome;
    try {
      const toolCall = {
        id: recordUtils.generateId20(), name: toolName, arguments: recordUtils.toPlainObject(rawArgs),
      };
      outcome = await bus.CallFn({
        from: 'ch_web_api', plugin: 'tools', fn: 'execute',
        args: [{ call: toolCall, session: ctx.session, signal: ac.signal }], reason: '外部 HTTP 接口按机器人与会话边界安全执行已注册工具',
      });
    } finally {
      reply.raw.removeListener('close', onClientAbort);
      if (ctx.prevState !== 'running') {
        ctx.session.applyExternalMessage({
          role: 'assistant', text: '', timestamp: Date.now(),
          state: ctx.prevState === 'idle' ? 'done' : ctx.prevState,
        });
        if (!ctx.created) { ctx.session.messages.length = prevMsgLen; ctx.session.row.reply = prevReply; }
      }
    }
    await reply.code(200).send({
      ok: !outcome.isError, name: toolName, isError: outcome.isError,
      text: outcome.text, sessionId: ctx.session.row.id,
    });
  });


  // 5. 注册命令审核、任务栏闪烁与本机开发调试/提示词编辑路由
  app.get('/api/approvals', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!httpCore.isPluginOnline({ bus, pluginName: 'builtin-tools', reason: '查询待审核命令卡片前确认 builtin-tools 插件在线' })) {
      return { ok: true, count: 0, items: [] };
    }
    const q = recordUtils.toPlainObject(req.query);
    const items = bus.CallFn({
      from: 'ch_web_api', plugin: 'builtinTools', fn: 'listPendingApprovals',
      args: [{
        botId: recordUtils.readOptionalText({ record: q, key: 'botId' }),
        sessionId: recordUtils.readOptionalText({ record: q, key: 'sessionId' }),
      }],
      reason: '读取等待用户确认的 CLI 命令审核卡片列表',
    });
    return { ok: true, count: items.length, items };
  });

  app.post('/api/approvals/:id/decide', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const id = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    const body = recordUtils.toPlainObject(req.body);
    const rawDec = body.decision;
    let decision: 'approve' | 'approve_all' | 'deny' | undefined;
    if (rawDec === 'approve' || rawDec === 'approve_all' || rawDec === 'deny') decision = rawDec;
    if (id.length === 0 || decision === undefined) {
      await reply.code(400).send({ ok: false, error: '需要合法的审核卡片 id 与 decision（approve / approve_all / deny）' });
      return;
    }
    if (!httpCore.isPluginOnline({ bus, pluginName: 'builtin-tools', reason: '处理命令审核裁决前确认 builtin-tools 插件在线' })) {
      await reply.code(503).send({ ok: false, error: 'builtin-tools 插件未在线' }); return;
    }
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'builtinTools', fn: 'decideApproval',
      args: [{ id, decision, note: recordUtils.readOptionalText({ record: body, key: 'note' }) }],
      reason: '提交用户对 CLI 命令审核卡片的允许或拒绝裁决',
    });
    if (!result.found) { await reply.code(404).send({ ok: false, error: 'approval_not_found', id }); return; }
    await reply.code(200).send(result);
  });

  app.post('/api/shell/attention', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    return { ok: true, flashed: await shellAttention.触发桌面任务栏闪烁({ bus, fromModule: 'ch_web_api' }) };
  });

  app.post('/api/dev/open-in-vscode', async (req, reply) => {
    if (!httpCore.是否本机回环地址(req.ip)) { await reply.code(403).send({ ok: false, error: '仅允许本机请求打开编辑器' }); return; }
    const location = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.body), keys: ['location'] });
    const target = resolveAllowedOpenTarget(location, bus);
    if (!target.ok) { await reply.code(target.statusCode).send({ ok: false, error: target.error }); return; }
    const cfg = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取编辑器' });
    let editorCmd = process.platform === 'win32' ? 'code.cmd' : 'code';
    if (cfg.dev !== undefined && cfg.dev.editorPath.length > 0) editorCmd = cfg.dev.editorPath;
    try {
      launchDetachedCommand(editorCmd, ['--reuse-window', '--goto', `${target.absFile}:${target.lineStr}`]);
    } catch {
      await reply.code(500).send({ ok: false, error: 'vscode_launch_failed' }); return;
    }
    await reply.code(200).send({ ok: true, opened: location });
  });

  app.get('/api/prompts/file', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const queryRec = recordUtils.toPlainObject(req.query);
    const relPath = recordUtils.readStringField({ record: queryRec, keys: ['path'] }).replace(/\\/gu, '/');
    if (!relPath.startsWith('prompts/')) {
      await reply.code(400).send({ ok: false, error: '仅允许读取 prompts/ 目录内的提示词文件' }); return;
    }
    const target = resolveAllowedOpenTarget(relPath, bus);
    if (!target.ok) { await reply.code(target.statusCode).send({ ok: false, error: target.error }); return; }
    try {
      await reply.code(200).send({ ok: true, path: relPath, content: fs.readFileSync(target.absFile, 'utf8') });
    } catch {
      await reply.code(404).send({ ok: false, error: 'source_file_not_found' });
    }
  });

  app.put('/api/prompts/file', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const relPath = recordUtils.readStringField({ record: body, keys: ['path'] }).replace(/\\/gu, '/');
    if (!relPath.startsWith('prompts/') || !/\.(?:md|txt)$/iu.test(relPath) || relPath.includes('\0')) {
      await reply.code(400).send({ ok: false, error: '仅允许编辑 prompts/ 下的 .md 或 .txt 提示词文件' }); return;
    }
    if (typeof body.content !== 'string') {
      await reply.code(400).send({ ok: false, error: 'content 必须为字符串' });
      return;
    }
    let segments: string[];
    try { segments = pathGuard.校验相对路径段({ rawPath: relPath.slice('prompts/'.length), allowRoot: false }); }
    catch { await reply.code(400).send({ ok: false, error: '提示词路径越界' }); return; }
    if (segments.some((seg) => pathGuard.RESERVED_DEVICE_RE.test(seg))) {
      await reply.code(400).send({ ok: false, error: '非法的提示词文件名' }); return;
    }
    const promptsRoot = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['prompts'], reason: '解析提示词根目录以保存用户编辑',
    });
    const absTarget = path.resolve(promptsRoot, ...segments);
    if (!pathGuard.严格位于目录内({ rootPath: promptsRoot, targetPath: absTarget, allowRoot: false })) {
      await reply.code(400).send({ ok: false, error: '提示词路径越界' }); return;
    }
    const existingStat = pathGuard.安全读取链接状态({ targetPath: absTarget });
    if (existingStat !== undefined && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      await reply.code(400).send({ ok: false, error: '禁止写入非普通文件或符号链接目标' }); return;
    }
    const targetParent = path.dirname(absTarget);
    fs.mkdirSync(targetParent, { recursive: true });
    if (!isRealpathWithinRoot(promptsRoot, targetParent, true)) {
      await reply.code(400).send({ ok: false, error: '提示词路径越界' }); return;
    }
    botConfigWriter.原子写入文件({ filePath: absTarget, content: body.content });
    await reply.code(200).send({ ok: true, path: relPath, size: body.content.length });
  });

  app.post('/api/dev/open-prompts-dir', async (req, reply) => {
    if (!httpCore.是否本机回环地址(req.ip)) { await reply.code(403).send({ ok: false, error: '仅允许本机打开提示词目录' }); return; }
    const promptsRoot = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['prompts'], reason: '在文件管理器中打开 prompts 目录',
    });
    fs.mkdirSync(promptsRoot, { recursive: true });
    try {
      let openCmd = 'xdg-open';
      if (process.platform === 'win32') openCmd = 'explorer.exe';
      else if (process.platform === 'darwin') openCmd = 'open';
      launchDetachedCommand(openCmd, [promptsRoot]);
    } catch {
      await reply.code(500).send({ ok: false, error: 'open_dir_failed' }); return;
    }
    await reply.code(200).send({ ok: true, opened: 'prompts/' });
  });

  return { notifyConfigReloaded, closeAll };
}
