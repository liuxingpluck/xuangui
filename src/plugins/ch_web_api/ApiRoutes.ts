/**
 * 积木 AI HTTP 渠道系统、配置热同步、目录、工具执行、审批与本机开发路由（归属 `ch_web_api` 插件目录）：
 * 1. 系统与偏好：`/api/health`、`/api/programs`、`/api/auth/*`、`/api/client-logs`、`/api/logs/payload/*`；
 * 2. 机器人与配置热同步：`GET/POST/PATCH /api/bots*`、`GET/PATCH /api/settings*` 与 `settings` Socket.IO 主题；
 * 3. 模型/工具目录与执行：`/api/models`、`/api/tools`、`POST /api/tools/execute`；
 * 4. 审核与本机开发：`/api/approvals*`、`/api/shell/attention`、`/api/dev/*`、`/api/prompts/file`；
 * 5. 核心导出：`registerApiAndSystemRoutes`（返回 `notifyConfigReloaded` 句柄）。
 */
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Server as SocketIOServer } from 'socket.io';
import * as yaml from 'yaml';
import type { Bus } from '../../Bus.ts';
import { executeHttpTool } from '../../flow/D1_Http.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { BotConfig, BotWebhookConfig, ConfigSnapshot } from '../../types/Types.ts';
import * as agyQuotaProbe from '../../utils/AgyQuotaProbe.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as configUtils from '../../utils/ConfigUtils.ts';
import * as d3RuntimeManager from '../../utils/D3RuntimeManager.ts';
import * as modelCapabilities from '../../utils/ModelCapabilities.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as companionOps from '../builtin-tools/CompanionOps.ts';
import * as shellAttention from '../builtin-tools/FileAndCmdOps.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 0. 常量与安全路径/配置/会话辅助函数 =======================================

const MAX_CLIENT_LOG_BATCH = 100;
const MAX_CLIENT_LOG_LINE_LENGTH = 500;
const FEISHU_APP_ID_PREFIX_CHARS = 6;
const SRC_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..');
const BOT_PATCH_KEYS = [
  'name', 'model', 'workspace', 'systemPrompt', 'relayWorker',
  'parentBotId', 'sharedMemberBotIds', 'avatar', 'webhooks', 'feishuOpenIds',
] as const;
const BOT_PATCH_ALIASES: readonly (readonly [string, string])[] = [
  ['parentBotId', 'parent_bot_id'], ['sharedMemberBotIds', 'shared_member_bot_ids'],
  ['feishuOpenIds', 'feishu_open_ids'],
];

/** 从对象安全读取候选字符串字段。 */
function readStr(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 复制只读字符串数组字段，避免外部直接修改原配置引用。 */
function copyStrList(val: readonly string[] | undefined): string[] {
  return val === undefined ? [] : [...val];
}

/** 脱敏机器人 Webhook 列表中的 token 字段。 */
function maskWebhooks(hooks: readonly BotWebhookConfig[] | undefined): BotWebhookConfig[] {
  return (hooks ?? []).map((hook) => (hook.token ? { ...hook, token: '******' } : { ...hook }));
}

/** 跨运行时异步分离启动本机桌面进程（隐藏命令窗口）。 */
function launchDetachedCommand(cmd: string, args: readonly string[]): void {
  childProcess.spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** 解析当前生效的本地源码 src/ 根目录（定位 flow/A1_Main，绝不暴露给远端）。 */
function resolveEffectiveSourceRoot(bus?: Bus): { readonly available: boolean; readonly srcRoot: string } {
  let configuredSourceDir = '';
  if (bus !== undefined) {
    const cfg = httpCore.readConfig(bus, '解析本地开发源码根目录以判定源码跳转可用性');
    if (cfg.dev !== undefined && typeof cfg.dev.sourceDir === 'string') configuredSourceDir = cfg.dev.sourceDir.trim();
  }
  const hasMain = (root: string): boolean => (
    fs.existsSync(path.join(root, 'flow/A1_Main.ts')) || fs.existsSync(path.join(root, 'flow/A1_Main.js'))
  );
  if (configuredSourceDir.length > 0) {
    const configuredSrcRoot = path.resolve(configuredSourceDir, 'src');
    return { available: hasMain(configuredSrcRoot), srcRoot: configuredSrcRoot };
  }
  const slashRoot = SRC_ROOT.replace(/\\/gu, '/');
  const isBunVirtual = slashRoot.includes('/~BUN/') || slashRoot.includes('/$bunfs/');
  return { available: !isBunVirtual && hasMain(SRC_ROOT), srcRoot: SRC_ROOT };
}

type OpenTargetResult =
  | { readonly ok: true; readonly absFile: string; readonly lineStr: string }
  | { readonly ok: false; readonly statusCode: number; readonly error: string };

/** 校验目标文件严格位于指定根目录内且为普通文件。 */
async function verifyTargetFileInRoot(
  rootPath: string, targetPath: string, outOfBoundsMsg: string, lineStr: string,
): Promise<OpenTargetResult> {
  try {
    const target = await pathGuard.解析受控已存在实路径({ rootPath, targetPath });
    if (target.stat.isFile()) return { ok: true, absFile: target.realPath, lineStr };
  } catch (error) {
    if (httpCore.readErrorStatusCode(error) === 403) return { ok: false, statusCode: 400, error: outOfBoundsMsg };
  }
  return { ok: false, statusCode: 404, error: 'source_file_not_found' };
}

/** 解析并校验允许跳转的本地文件绝对路径与行号（仅放行 `src/` 源码与 `prompts/` 提示词文件）。 */
async function resolveAllowedOpenTarget(location: string, bus?: Bus): Promise<OpenTargetResult> {
  const badArg = { ok: false as const, statusCode: 400, error: '非法的源码位置参数' };
  if (location.length === 0 || location.includes('..') || location.includes('\0')) return badArg;
  let relFile = location;
  let lineStr = '1';
  const colonIdx = location.lastIndexOf(':');
  const isPromptOnly = location.replace(/\\/gu, '/').startsWith('prompts/') && colonIdx < 0;
  if (!isPromptOnly) {
    if (colonIdx <= 0) return badArg;
    relFile = location.slice(0, colonIdx);
    lineStr = location.slice(colonIdx + 1);
    if (!/^\d+$/u.test(lineStr) || Number(lineStr) < 1) return badArg;
  }
  const relSlash = relFile.replace(/\\/gu, '/');
  if (path.isAbsolute(relFile) || relFile.includes(':') || relFile.startsWith('/') || relFile.startsWith('\\')) {
    return badArg;
  }
  if (relSlash.startsWith('prompts/') && bus !== undefined) {
    const promptsRoot = httpCore.getRuntimeDir(bus, 'prompts', '解析提示词根目录以在编辑器打开独立提示词文件');
    const absPrompt = path.resolve(promptsRoot, relSlash.slice('prompts/'.length));
    return verifyTargetFileInRoot(promptsRoot, absPrompt, '提示词路径越界', lineStr);
  }
  const resolvedSource = resolveEffectiveSourceRoot(bus);
  if (!resolvedSource.available) return { ok: false, statusCode: 404, error: 'source_dir_unavailable' };
  const targetAbs = path.resolve(resolvedSource.srcRoot, relFile);
  return verifyTargetFileInRoot(resolvedSource.srcRoot, targetAbs, '源码路径越界', lineStr);
}

/** 从配置快照安全提取指定机器人关联的飞书应用脱敏绑定状态。 */
function resolveBotFeishuBinding(config: ConfigSnapshot, bot: BotConfig) {
  let channelsObj = recordUtils.toPlainObject(config.channels);
  if (Object.keys(channelsObj).length === 0) channelsObj = recordUtils.toPlainObject(config.raw.channels);
  const feishuRaw = recordUtils.toPlainObject(channelsObj.feishu);
  if (Object.keys(feishuRaw).length === 0) return { enabled: false, appIdMasked: '' };
  const channelEnabled = feishuRaw.enabled === true;
  let candidates: Record<string, unknown>[] = [feishuRaw];
  if (Array.isArray(feishuRaw.apps)) {
    candidates = feishuRaw.apps.filter((app): app is Record<string, unknown> => recordUtils.isPlainObject(app));
  }
  let matchedApp: Record<string, unknown> | undefined;
  for (const appRec of candidates) {
    const targetBot = readStr(appRec, ['bot_id', 'botId', 'bot', 'default_bot']);
    if (targetBot !== bot.id && targetBot !== bot.name) continue;
    if (matchedApp === undefined || appRec.enabled !== false) matchedApp = appRec;
    if (appRec.enabled !== false) break;
  }
  if (matchedApp === undefined) {
    const hasBoundIds = Array.isArray(bot.feishuOpenIds) && bot.feishuOpenIds.length > 0;
    return { enabled: channelEnabled && hasBoundIds && candidates.some((r) => r.enabled !== false), appIdMasked: '' };
  }
  const rawAppId = readStr(matchedApp, ['app_id', 'appId']);
  const appIdMasked = rawAppId.length > 0 ? `${rawAppId.slice(0, FEISHU_APP_ID_PREFIX_CHARS)}****` : '';
  return { enabled: channelEnabled && matchedApp.enabled !== false, appIdMasked };
}

/** 定位默认驱动首要入口机器人 ID（优先级：assistant -> default -> 列表首个，仅唯一首个为 true）。 */
function resolveDefaultDriverBotId(bots: readonly BotConfig[]): string {
  const hit = bots.find((b) => b.id === 'assistant')
    ?? bots.find((b) => b.id === 'default')
    ?? bots[0];
  return hit?.id ?? '';
}

/** 构造通用设置摘要与脱敏配置快照载荷（同步暴露 settings / config / general）。 */
function buildSettingsSnapshotPayload(config: ConfigSnapshot, configRevision: number) {
  const sanitized = recordUtils.toPlainObject(httpCore.脱敏配置对象({ value: config.raw }));
  const rawDecision = recordUtils.toPlainObject(config.raw.decision);
  const dispatcherModel = readStr(rawDecision, ['dispatcher_model', 'dispatcherModel', 'fast_model', 'fastModel']);
  const dispatcherThinkingEffort = recordUtils.normalizeThinkingEffort({
    value: rawDecision.dispatcher_thinking_effort ?? rawDecision.dispatcherThinkingEffort,
    fallback: 'low',
    allowDefault: false,
  });
  const sanitizedDecision = {
    ...recordUtils.toPlainObject(sanitized.decision),
    ...(dispatcherModel.length > 0 ? { dispatcher_model: dispatcherModel } : {}),
    dispatcher_thinking_effort: dispatcherThinkingEffort,
    dispatcherModel,
    dispatcherThinkingEffort,
  };
  sanitized.decision = sanitizedDecision;
  const rawFeishu = recordUtils.toPlainObject(recordUtils.toPlainObject(config.raw.channels).feishu);
  const rawPing = rawFeishu.ping_timeout_sec ?? rawFeishu.pingTimeoutSec;
  const feishuPingTimeoutSec = typeof rawPing === 'number' && Number.isFinite(rawPing) ? rawPing : 30;
  const general = {
    defaultModel: readStr(recordUtils.toPlainObject(config.raw), ['default_model', 'defaultModel']),
    feishuEnabled: rawFeishu.enabled === true,
    feishuPingTimeoutSec,
    voiceDefaultBot: readStr(recordUtils.toPlainObject(config.raw), ['voice_default_bot', 'voiceDefaultBot']),
    dispatcherModel,
    dispatcherThinkingEffort,
  };
  return { ok: true, configRevision, settings: sanitized, config: sanitized, general };
}

/** 组装返回给前端的丰富化 Bot 详情（含提示词相对路径、脱敏 Webhook、飞书状态与默认入口标记）。 */
function buildRichBotProfile(
  bus: Bus, config: ConfigSnapshot, bot: BotConfig, isDefaultDriver = false,
): Record<string, unknown> {
  const promptFiles = bus.CallFn({
    from: 'ch_web_api', plugin: 'bots', fn: 'getPromptFiles', args: [bot.id], reason: '查询机器人当前实际生效的独立提示词相对路径列表',
  });
  const sharedMemberBotIds = copyStrList(bot.sharedMemberBotIds);
  const feishuOpenIds = copyStrList(bot.feishuOpenIds);
  return {
    id: bot.id, name: bot.name, model: bot.model, workspace: bot.workspace, systemPrompt: bot.systemPrompt,
    relayWorker: bot.relayWorker ?? '', parentBotId: bot.parentBotId ?? '', sharedMemberBotIds,
    avatar: bot.avatar ?? '', webhooks: maskWebhooks(bot.webhooks), feishuOpenIds,
    feishu: resolveBotFeishuBinding(config, bot), promptDir: 'prompts/', promptFiles,
    isDefaultDriver,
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
  const mapped = httpCore.mapPluginRouteError({ err, fallbackMessage: '写入配置失败' });
  await httpCore.fail(reply, mapped.statusCode, mapped.errorText);
}

/** 注册系统、配置热同步、目录与工具执行、审批与本机开发全部 HTTP 路由。 */
export function registerApiAndSystemRoutes(deps: {
  readonly app: FastifyInstance;                                                           /** Fastify 实例 */
  readonly bus: Bus;                                                                       /** 强类型总线门面 */
  readonly io: SocketIOServer;                                                             /** 共享 Socket.IO 实例 */
  readonly registerTopic: (topic: string, init: () => Record<string, unknown>) => void;    /** 登记主题首帧推送 */
  readonly getPort: () => number;                                                          /** 获取监听端口 */
  readonly appVersion: string;                                                             /** 当前包版本号 */
}): { readonly notifyConfigReloaded: () => void } {
  const { app, bus } = deps;
  const auth = httpCore.createAuthRouter(app, bus);
  const readRev = (reason: string): number => bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'configRevision', reason,
  });

  // 1. 注册系统健康探针、伴生微服务与身份/偏好读写路由
  app.get('/api/health', async (req) => {
    if (!httpCore.requestAuth(bus, req).verified) return { ok: true, status: 'ok', publicDownloadEnabled: true };
    const rootDir = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'root', reason: '数据根目录' });
    const dbPath = bus.ReadVal({ from: 'ch_web_api', plugin: 'store', key: 'dbPath', reason: 'SQLite 路径' });
    const plugins = bus.CallFn({
      from: 'ch_web_api', plugin: 'resources', fn: 'listOnlinePlugins', args: [], reason: '在线插件',
    });
    const pluginNames = plugins.map((item) => item.name);
    const nowDate = new Date();
    const [workspace, checklist, modelTree] = [
      pluginNames.includes('workspaces'), pluginNames.includes('checklist'), pluginNames.includes('model-tree'),
    ];
    const enabledNavs = ['bots'];
    if (workspace) enabledNavs.push('workspace');
    if (checklist) enabledNavs.push('checklist');
    if (modelTree) enabledNavs.push('model-tree');
    return {
      ok: true, project: 'jimubots', engine: 'fastify', sourceDir: 'src',
      sourceAvailable: resolveEffectiveSourceRoot(bus).available,
      dataDirName: path.basename(rootDir), port: deps.getPort(), version: deps.appVersion,
      shellVersion: '', dbPath: path.basename(dbPath), logDir: 'logs',
      busLogFile: `logs/${tracer.GetDailyLogFileName(nowDate)}`, webLogFile: `logs/${httpCore.生成前端日志名称(nowDate)}`,
      plugins: pluginNames, enabledNavs,
      capabilities: {
        bots: true, workspace, checklist, modelTree, settings: true, guide: true, theme: true,
        tasks: false, arch: false,
      },
    };
  });

  auth.post('/api/ui/control', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const cmd = companionOps.parseUiControlPayload(body, httpCore.readConfig(bus, '解析前端操控目标机器人'));
    if (Object.keys(cmd).length === 0) { await httpCore.fail(reply, 400, '至少提供一个前端操控参数'); return; }
    const emitted = boardUtils.emitUiControlCommand(cmd);
    const hasVp = cmd.zoom !== undefined || cmd.zoomAction !== undefined
      || cmd.centerCardId !== undefined || cmd.centerTitle !== undefined;
    if (hasVp) {
      boardUtils.emitFocusViewportCommand({
        scopeId: cmd.selectBotId || 'default',
        zoom: cmd.zoom, zoomAction: cmd.zoomAction, centerCardId: cmd.centerCardId, centerTitle: cmd.centerTitle,
      });
    }
    await reply.code(200).send({ ok: true, command: emitted });
  });

  auth.get('/api/programs', () => httpCore.probeCompanionPrograms());
  auth.get('/api/d3runtime/status', () => {
    const d3Root = httpCore.getRuntimeDir(bus, 'd3runtime', '查询 d3runtime 第三方离线运行时安装状态清单');
    return { ok: true, dirName: 'd3runtime', items: d3RuntimeManager.getD3RuntimeStatusList(d3Root) };
  });

  auth.post('/api/d3runtime/install', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    const id = d3RuntimeManager.parseD3RuntimeId(body.id);
    if (id === undefined) {
      await httpCore.fail(reply, 400, '非法运行时 id（可选 voice-asr / mineru / python / strata / rust）'); return;
    }
    const region = d3RuntimeManager.parseD3NetworkRegion(body.region);
    const d3Root = httpCore.getRuntimeDir(bus, 'd3runtime', `按 ${region} 线路启动 ${id} 离线运行时安装任务`);
    const res = d3RuntimeManager.startD3RuntimeInstall({ d3Root, id, region });
    await reply.code(202).send({ ok: true, started: res.started, item: res.status });
  });

  auth.post('/api/d3runtime/cancel', async (req, reply) => {
    const id = d3RuntimeManager.parseD3RuntimeId(recordUtils.toPlainObject(req.body).id);
    if (id === undefined) { await httpCore.fail(reply, 400, '非法运行时 id'); return; }
    const d3Root = httpCore.getRuntimeDir(bus, 'd3runtime', `取消 ${id} 离线运行时安装任务`);
    await reply.code(200).send({ ok: true, cancelled: d3RuntimeManager.cancelD3RuntimeInstall(d3Root, id), id });
  });

  app.get('/api/auth/me', async (req, reply) => {
    const authRes = httpCore.checkHttpAuth({ req, config: httpCore.readConfig(bus, '探测当前请求登录态与身份') });
    if (!authRes.verified) { await httpCore.fail(reply, 401, 'unauthorized', { authenticated: false }); return; }
    await reply.code(200).send({
      ok: true, authenticated: true, role: authRes.role, isLocal: authRes.isLocal, viaProxy: authRes.viaProxy,
      user: {
        id: authRes.subjectId, username: authRes.username, displayName: authRes.displayName,
        role: authRes.role, status: 'active', allowedWorkspaces: authRes.allowedWorkspaces,
        allowedBots: authRes.allowedBots,
      },
    });
  });

  auth.get('/api/auth/preferences', () => ({
    ok: true, persisted: true, username: 'boss', preferences: readDefaultWebPreferences(bus),
  }));

  auth.patch('/api/auth/preferences', (req) => {
    const merged = {
      ...readDefaultWebPreferences(bus), ...recordUtils.toPlainObject(recordUtils.toPlainObject(req.body).preferences),
    };
    const sql = 'INSERT INTO web_preferences (pref_key, value_json, updated_at) VALUES (?, ?, ?) '
      + 'ON CONFLICT(pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;';
    bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'runSql',
      args: [{ sql, params: ['default', JSON.stringify(merged), Date.now()] }], reason: '持久化前端界面偏好',
    });
    return { ok: true, persisted: true, username: 'boss', preferences: merged };
  });

  // 2. 注册机器人档案增改查路由（GET / POST / PATCH /api/bots*）
  auth.get('/api/bots', (req) => {
    const config = httpCore.readConfig(bus, '读取 config.yaml 机器人配置清单');
    const authRes = httpCore.requestAuth(bus, req);
    if (authRes.role !== 'boss_admin') {
      const bots = config.bots.filter((bot) => httpCore.allows(authRes.allowedBots, bot.id)
        && httpCore.allows(authRes.allowedWorkspaces, bot.workspace || 'default'))
        .map(({ id, name, model, workspace, avatar }) => ({ id, name, model, workspace, avatar }));
      return { ok: true, bots };
    }
    const activityMap = boardUtils.readLastActivityByBotId({ bus, from: 'ch_web_api' });
    const defaultDriverId = resolveDefaultDriverBotId(config.bots);
    const bots = config.bots.map((bot) => {
      const act = activityMap.get(bot.id);
      return {
        ...buildRichBotProfile(bus, config, bot, bot.id === defaultDriverId),
        lastMessageAt: act?.lastMessageAt ?? 0, lastMessagePreview: act?.lastMessagePreview ?? '',
      };
    });
    return { ok: true, bots };
  });

  auth.patch('/api/bots/:botId', async (req, reply) => {
    const botId = httpCore.readParam(req, 'botId');
    if (botId.length === 0) { await httpCore.fail(reply, 400, 'botId 不能为空'); return; }
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const patch: Record<string, unknown> = {};
    for (const key of BOT_PATCH_KEYS) {
      if (Object.hasOwn(body, key) && body[key] !== undefined) patch[key] = body[key];
    }
    for (const [camel, snake] of BOT_PATCH_ALIASES) {
      if (patch[camel] === undefined && body[snake] !== undefined) patch[camel] = body[snake];
    }
    if (Array.isArray(patch.webhooks)) {
      const existingBot = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '还原脱敏 Webhook 令牌',
      });
      const oldHooks: readonly BotWebhookConfig[] = existingBot?.webhooks ?? [];
      patch.webhooks = (patch.webhooks as unknown[]).map((rawH) => {
        if (!recordUtils.isPlainObject(rawH)) return rawH;
        const old = oldHooks.find((o) => o.id === rawH.id);
        const { id, url, proxy, token } = rawH;
        return { ...rawH, token: configUtils.resolveWebhookToken({ id, url, proxy, token }, old) };
      });
    }
    if (Object.keys(patch).length === 0) { await httpCore.fail(reply, 400, '至少需要提供一个可更新字段'); return; }
    try {
      const updatedBot = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'updateBotConfig', args: [{ botId, patch }],
        reason: '局部更新机器人配置并无损写回 config.yaml 后热重载生效',
      });
      const latestConfig = httpCore.readConfig(bus, '读取热重载后的配置快照以组装最新机器人详情');
      const isDriver = updatedBot.id === resolveDefaultDriverBotId(latestConfig.bots);
      await reply.code(200).send({ ok: true, bot: buildRichBotProfile(bus, latestConfig, updatedBot, isDriver) });
    } catch (err) { await replyConfigWriteError(reply, err); }
  });

  auth.post('/api/bots', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const cleanName = boardUtils.sanitizeGroupName(readStr(body, ['name']));
    if (cleanName.length === 0) {
      await httpCore.fail(reply, 400, '机器人名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字');
      return;
    }
    let botId = readStr(body, ['id']).replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 48);
    if (botId.length === 0 || recordUtils.RESERVED_PROTO_KEYS.has(botId) || pathGuard.RESERVED_DEVICE_RE.test(botId)) {
      botId = `bot_${crypto.randomBytes(3).toString('hex')}`;
    }
    const configPath = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'configPath', reason: '读取 config.yaml 路径以新建机器人',
    });
    const currentCfg = httpCore.readConfig(bus, '校验新建机器人 ID 是否重名');
    if (currentCfg.bots.some((b) => b.id === botId)) botId = `${botId}_${crypto.randomBytes(2).toString('hex')}`;

    const relayWorker = readStr(body, ['relayWorker', 'relay_worker']);
    const rawParentBotId = readStr(body, ['parentBotId', 'parent_bot_id']);
    let resolvedParentBotId = '';
    if (rawParentBotId.length > 0) {
      const parentTarget = currentCfg.bots.find((b) => b.id === rawParentBotId || b.name === rawParentBotId);
      if (parentTarget === undefined) { await httpCore.fail(reply, 400, `找不到父级机器人：${rawParentBotId}`); return; }
      const gpId = parentTarget.parentBotId ?? '';
      const grandParent = gpId ? currentCfg.bots.find((b) => b.id === gpId) : undefined;
      if (grandParent?.parentBotId) {
        await httpCore.fail(reply, 400, '层级最多支持三层（通道主 Bot → 好友个人 → 飞书群）'); return;
      }
      resolvedParentBotId = parentTarget.id;
    }
    const cleanSharedMembers = recordUtils.规整去重标识列表({
      rawList: body.sharedMemberBotIds ?? body.shared_member_bot_ids,
    });
    const avatar = readStr(body, ['avatar']);
    const workspace = readStr(body, ['workspace']) || 'default';
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(workspace) || pathGuard.RESERVED_DEVICE_RE.test(workspace)) {
      await httpCore.fail(reply, 400, `非法工作区名称（仅允许 1-48 位字母/数字/_/-）：${workspace}`); return;
    }
    const systemPrompt = readStr(body, ['systemPrompt', 'system_prompt']);
    let model = readStr(body, ['model']) || (relayWorker ? `external/${relayWorker}` : '');
    if (model.length === 0) {
      model = readStr(recordUtils.toPlainObject(currentCfg.raw), ['default_model', 'defaultModel'])
        || 'agy_cli/gemini-4-neon-high';
    }

    let cleanHooks: BotWebhookConfig[];
    let cleanFeishuIds: string[] = [];
    try {
      cleanHooks = configUtils.validateWebhooksList(body.webhooks ?? [], true);
      const rawFeishuIds = body.feishuOpenIds ?? body.feishu_open_ids;
      if (rawFeishuIds !== undefined) cleanFeishuIds = configUtils.validateFeishuOpenIdsList(rawFeishuIds);
    } catch (err) { await httpCore.fail(reply, 400, recordUtils.getErrorMessage(err)); return; }

    try {
      const rawYaml = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : 'bots: []\n';
      let doc = yaml.parseDocument(rawYaml);
      if (doc.contents !== null && !yaml.isMap(doc.contents)) doc = yaml.parseDocument('bots: []\n');
      let botsNode = doc.get('bots', true);
      if (!yaml.isSeq(botsNode)) { botsNode = doc.createNode([]); doc.set('bots', botsNode); }
      const newEntry: Record<string, unknown> = {
        id: botId, name: cleanName, model, workspace, system_prompt: systemPrompt, webhooks: cleanHooks,
      };
      const fallbackBot: Record<string, unknown> = {
        id: botId, name: cleanName, model, workspace, systemPrompt, webhooks: cleanHooks,
      };
      const optFields: readonly (readonly [string, string, unknown])[] = [
        ['relay_worker', 'relayWorker', relayWorker || undefined],
        ['parent_bot_id', 'parentBotId', resolvedParentBotId || undefined],
        ['shared_member_bot_ids', 'sharedMemberBotIds', cleanSharedMembers],
        ['avatar', 'avatar', avatar || undefined],
        ['feishu_open_ids', 'feishuOpenIds', cleanFeishuIds],
      ];
      for (const [sn, cm, v] of optFields) {
        if (v !== undefined && (!Array.isArray(v) || v.length > 0)) { newEntry[sn] = v; fallbackBot[cm] = v; }
      }
      (botsNode as yaml.YAMLSeq).items.push(doc.createNode(newEntry));
      configUtils.原子写入文件({ filePath: configPath, content: doc.toString() });
      bus.CallFn({ from: 'ch_web_api', plugin: 'resources', fn: 'reloadConfig', args: [], reason: '重载 config.yaml' });
      const created = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'pickBot', args: [botId], reason: '读取新建机器人',
      });
      const rawBot = created ?? (fallbackBot as unknown as BotConfig);
      const feishuOpenIds = copyStrList(rawBot.feishuOpenIds);
      const botOut = { ...rawBot, feishuOpenIds, webhooks: maskWebhooks(rawBot.webhooks) };
      await reply.code(201).send({ ok: true, bot: botOut });
    } catch (err) { await replyConfigWriteError(reply, err); }
  });

  // 3. 注册系统配置读写、热重载与 Socket.IO 实时推送主题（/api/settings*）
  deps.registerTopic('settings', () => ({
    'settings:ready': { revision: readRev('建立连接时下发当前配置版本') },
  }));
  const notifyConfigReloaded = (): void => {
    deps.io.to('settings').emit('settings:config_changed', {
      revision: readRev('配置重载后向设置页推送最新版本'), updatedAt: Date.now(),
    });
  };

  auth.get('/api/settings', () => {
    const config = httpCore.readConfig(bus, '读取配置快照并脱敏返还给设置面板');
    return buildSettingsSnapshotPayload(config, readRev('返回当前配置版本号供前端校验同步状态'));
  });

  auth.get('/api/providers/agy-quota', async (req) => {
    const forceRefresh = httpCore.parseBoolFlag(recordUtils.toPlainObject(req.query).refresh);
    const config = httpCore.readConfig(bus, '读取供应商配置以探测 Antigravity 多账号实时额度');
    const summary = await agyQuotaProbe.probeAgyAccountsQuota({ providers: config.providers, forceRefresh });
    return { ok: true, ...summary };
  });

  const agyWarmTimer = setTimeout(() => {
    if (deps.getPort() <= 0 || (process.env.JIMUBOTS_AGY_CLOUDCODE_BASE?.trim().length ?? 0) > 0) return;
    try {
      const cfg = httpCore.readConfig(bus, '启动后一次性预热 Antigravity 多账号实时额度缓存');
      if (agyQuotaProbe.discoverAgyAccounts(cfg.providers).length > 0) {
        void agyQuotaProbe.probeAgyAccountsQuota({ providers: cfg.providers }).catch(() => undefined);
      }
    } catch { /* 停机或配置尚未就绪时静默忽略 */ }
  }, 2_500);
  agyWarmTimer.unref();
  app.addHook('onClose', async () => { clearTimeout(agyWarmTimer); });

  const handlePatchGeneralSettings = async (req: Parameters<typeof httpCore.requireJsonBody>[0],
    reply: FastifyReply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const defaultModel = body.defaultModel ?? body.default_model;
    const feishuEnabled = body.feishuEnabled ?? body.feishu_enabled;
    const feishuPingTimeoutSec = body.feishuPingTimeoutSec ?? body.feishu_ping_timeout_sec;
    const voiceDefaultBot = body.voiceDefaultBot ?? body.voice_default_bot;
    const dispatcherModel = body.dispatcherModel ?? body.dispatcher_model;
    const dispatcherThinkingEffort = body.dispatcherThinkingEffort ?? body.dispatcher_thinking_effort;
    const checks: readonly (readonly [unknown, string, string])[] = [
      [defaultModel, 'string', 'defaultModel 必须为字符串'],
      [feishuEnabled, 'boolean', 'feishuEnabled 必须为布尔值'],
      [feishuPingTimeoutSec, 'number', 'feishuPingTimeoutSec 必须为数字'],
      [voiceDefaultBot, 'string', 'voiceDefaultBot 必须为字符串'],
      [dispatcherModel, 'string', 'dispatcherModel 必须为字符串'],
      [dispatcherThinkingEffort, 'string', 'dispatcherThinkingEffort 必须为字符串'],
    ];
    for (const [val, typ, msg] of checks) {
      if (val !== undefined && typeof val !== typ) { await httpCore.fail(reply, 400, msg); return; }
    }
    try {
      const arg = {
        defaultModel: defaultModel as string | undefined, feishuEnabled: feishuEnabled as boolean | undefined,
        feishuPingTimeoutSec: feishuPingTimeoutSec as number | undefined,
        voiceDefaultBot: voiceDefaultBot as string | undefined,
        dispatcherModel: dispatcherModel as string | undefined,
        dispatcherThinkingEffort: dispatcherThinkingEffort as string | undefined,
      };
      const nextConfig = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'updateGeneralConfig', args: [arg], reason: '更新通用设置并热重载',
      });
      await reply.code(200).send(buildSettingsSnapshotPayload(nextConfig, readRev('返回最新配置版本号')));
    } catch (err) { await replyConfigWriteError(reply, err); }
  };

  auth.patch('/api/settings', handlePatchGeneralSettings);
  auth.patch('/api/settings/general', handlePatchGeneralSettings);

  auth.post('/api/settings/reload', () => {
    const cfg = bus.CallFn({ from: 'ch_web_api', plugin: 'resources', fn: 'reloadConfig', args: [], reason: '重载' });
    return { ok: true, reloaded: true, written: false, settings: httpCore.脱敏配置对象({ value: cfg.raw }) };
  });

  auth.patch('/api/settings/dev', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    let sourceDir = body.source_dir as string | undefined;
    if (Object.hasOwn(body, 'sourceDir')) sourceDir = body.sourceDir as string | undefined;
    let editorPath = body.editor_path as string | undefined;
    if (Object.hasOwn(body, 'editorPath')) editorPath = body.editorPath as string | undefined;
    try {
      bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'updateDevConfig', args: [{ sourceDir, editorPath }],
        reason: '更新开发源码目录与编辑器路径并热重载 config.yaml',
      });
      const nextConfig = httpCore.readConfig(bus, '读取更新后的配置快照以返还脱敏设置与源码可用状态');
      await reply.code(200).send({
        ok: true, sourceAvailable: resolveEffectiveSourceRoot(bus).available,
        settings: httpCore.脱敏配置对象({ value: nextConfig.raw }),
      });
    } catch (err) { await replyConfigWriteError(reply, err); }
  });

  // 4. 注册前端操作日志落盘、脱敏载荷快照、模型/工具目录与执行路由
  auth.post('/api/client-logs', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);
    if (!Array.isArray(body.entries)) { await httpCore.fail(reply, 400, 'entries 必须为数组'); return; }
    const lines = body.entries.slice(0, MAX_CLIENT_LOG_BATCH)
      .filter((item): item is Record<string, unknown> => recordUtils.isPlainObject(item))
      .map((entry) => httpCore.格式化前端日志行({ entry, maxLineLength: MAX_CLIENT_LOG_LINE_LENGTH }));
    const logsDir = httpCore.getRuntimeDir(bus, 'logs', '解析并确保前端日志落盘目录 logs 存在');
    const webLogName = httpCore.生成前端日志名称(new Date());
    if (lines.length > 0) await fsp.appendFile(path.join(logsDir, webLogName), `${lines.join('\n')}\n`, 'utf8');
    await reply.code(200).send({ ok: true, written: lines.length, logFile: `logs/${webLogName}` });
  });

  auth.get('/api/logs/payload/:date/:file', async (req, reply) => {
    const datePart = httpCore.readParam(req, 'date');
    const filePart = httpCore.readParam(req, 'file');
    if (!/^\d{8}$/u.test(datePart) || !/^[A-Za-z0-9_-]{4,80}\.json$/u.test(filePart)) {
      await httpCore.fail(reply, 400, '非法的载荷快照路径参数'); return;
    }
    const payloadsRoot = path.resolve(httpCore.getRuntimeDir(bus, 'logs', '解析日志根目录读取脱敏载荷 JSON 快照'), 'payloads');
    const targetPath = path.resolve(payloadsRoot, datePart, filePart);
    if (!targetPath.startsWith(`${payloadsRoot}${path.sep}`)) { await httpCore.fail(reply, 403, '路径越界拦截'); return; }
    try {
      const rawJson = await fsp.readFile(targetPath, 'utf8');
      const data: unknown = JSON.parse(rawJson);
      await reply.code(200).send({ ok: true, relPath: `payloads/${datePart}/${filePart}`, data });
    } catch { await httpCore.fail(reply, 404, 'payload_not_found'); }
  });

  auth.get('/api/models', async () => {
    const config = httpCore.readConfig(bus, '读取供应商模型列表供顶部选择器使用');
    const models = await modelCapabilities.buildSanitizedModelCatalog({ config });
    return { ok: true, count: models.length, models };
  });

  auth.get('/api/tools', () => {
    const tools = bus.CallFn({ from: 'ch_web_api', plugin: 'tools', fn: 'listAll', args: [], reason: '读取已注册工具清单' });
    return { ok: true, count: tools.length, tools };
  });

  auth.post('/api/tools/execute', async (req, reply) => {
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await httpCore.fail(reply, 400, '请求体必须为 JSON 对象'); return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const toolName = readStr(body, ['name', 'tool']);
    if (toolName.length === 0) { await httpCore.fail(reply, 400, 'name 不能为空'); return; }
    const rawArgs = body.arguments ?? body.args;
    if (rawArgs !== undefined && rawArgs !== null && !recordUtils.isPlainObject(rawArgs)) {
      await httpCore.fail(reply, 400, '参数 arguments 必须为 JSON 对象'); return;
    }
    const ac = new AbortController();
    const abort = () => { if (!reply.raw.writableEnded) ac.abort(); };
    reply.raw.once('close', abort);
    try {
      const result = await executeHttpTool({
        bus, toolName, args: recordUtils.toPlainObject(rawArgs), signal: ac.signal,
        botId: readStr(body, ['botId']), sessionId: readStr(body, ['sessionId']),
      });
      if (!result) await httpCore.fail(reply, 409, '目标会话已归档，禁止执行工具');
      else await reply.code(200).send(result);
    } finally { reply.raw.removeListener('close', abort); }
  });

  // 5. 注册命令审核、任务栏闪烁与本机开发调试/提示词编辑路由
  auth.get('/api/approvals', (req) => {
    if (!httpCore.isPluginOnline({ bus, pluginName: 'builtin-tools', reason: '查询待审核命令前确认在线' })) {
      return { ok: true, count: 0, items: [] };
    }
    const q = recordUtils.toPlainObject(req.query);
    const arg = {
      botId: recordUtils.readOptionalText({ record: q, key: 'botId' }),
      sessionId: recordUtils.readOptionalText({ record: q, key: 'sessionId' }),
    };
    const items = bus.CallFn({
      from: 'ch_web_api', plugin: 'builtinTools', fn: 'listPendingApprovals', args: [arg], reason: '读取待审核命令列表',
    });
    return { ok: true, count: items.length, items };
  });

  auth.post('/api/approvals/:id/decide', async (req, reply) => {
    const id = httpCore.readParam(req, 'id');
    const body = recordUtils.toPlainObject(req.body);
    const rawDec = body.decision;
    let decision: 'approve' | 'approve_all' | 'deny' | undefined;
    if (rawDec === 'approve' || rawDec === 'approve_all' || rawDec === 'deny') decision = rawDec;
    if (id.length === 0 || decision === undefined) {
      await httpCore.fail(reply, 400, '需要合法的审核卡片 id 与 decision（approve / approve_all / deny）'); return;
    }
    if (!httpCore.isPluginOnline({ bus, pluginName: 'builtin-tools', reason: '处理命令审核裁决前确认 builtin-tools 插件在线' })) {
      await httpCore.fail(reply, 503, 'builtin-tools 插件未在线'); return;
    }
    const result = bus.CallFn({
      from: 'ch_web_api', plugin: 'builtinTools', fn: 'decideApproval',
      args: [{ id, decision, note: recordUtils.readOptionalText({ record: body, key: 'note' }) }],
      reason: '提交用户对 CLI 命令审核卡片的允许或拒绝裁决',
    });
    if (!result.found) { await httpCore.fail(reply, 404, 'approval_not_found', { id }); return; }
    await reply.code(200).send(result);
  });

  auth.post('/api/shell/attention', async () => ({
    ok: true, flashed: await shellAttention.触发桌面任务栏闪烁({ bus, fromModule: 'ch_web_api' }),
  }));

  app.post('/api/dev/open-in-vscode', async (req, reply) => {
    if (!httpCore.requestAuth(bus, req).isLocal) { await httpCore.fail(reply, 403, '仅允许本机请求打开编辑器'); return; }
    const location = readStr(recordUtils.toPlainObject(req.body), ['location']);
    const target = await resolveAllowedOpenTarget(location, bus);
    if (!target.ok) { await httpCore.fail(reply, target.statusCode, target.error); return; }
    const cfg = httpCore.readConfig(bus, '读取编辑器');
    const editorCmd = cfg.dev?.editorPath || (process.platform === 'win32' ? 'code.cmd' : 'code');
    try { launchDetachedCommand(editorCmd, ['--reuse-window', '--goto', `${target.absFile}:${target.lineStr}`]); }
    catch { await httpCore.fail(reply, 500, 'vscode_launch_failed'); return; }
    await reply.code(200).send({ ok: true, opened: location });
  });

  auth.get('/api/prompts/file', async (req, reply) => {
    const relPath = readStr(recordUtils.toPlainObject(req.query), ['path']).replace(/\\/gu, '/');
    if (!relPath.startsWith('prompts/')) {
      await httpCore.fail(reply, 400, '仅允许读取 prompts/ 目录内的提示词文件'); return;
    }
    const target = await resolveAllowedOpenTarget(relPath, bus);
    if (!target.ok) { await httpCore.fail(reply, target.statusCode, target.error); return; }
    try { await reply.code(200).send({ ok: true, path: relPath, content: fs.readFileSync(target.absFile, 'utf8') }); }
    catch { await httpCore.fail(reply, 404, 'source_file_not_found'); }
  });

  auth.put('/api/prompts/file', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const relPath = readStr(body, ['path']).replace(/\\/gu, '/');
    if (!relPath.startsWith('prompts/') || !/\.(?:md|txt)$/iu.test(relPath) || relPath.includes('\0')) {
      await httpCore.fail(reply, 400, '仅允许编辑 prompts/ 下的 .md 或 .txt 提示词文件'); return;
    }
    if (typeof body.content !== 'string') { await httpCore.fail(reply, 400, 'content 必须为字符串'); return; }
    let segments: string[];
    try { segments = pathGuard.校验相对路径段({ rawPath: relPath.slice('prompts/'.length), allowRoot: false }); }
    catch { await httpCore.fail(reply, 400, '提示词路径越界'); return; }
    if (segments.some((seg) => pathGuard.RESERVED_DEVICE_RE.test(seg))) {
      await httpCore.fail(reply, 400, '非法的提示词文件名'); return;
    }
    const promptsRoot = httpCore.getRuntimeDir(bus, 'prompts', '解析提示词根目录以保存用户编辑');
    const absTarget = path.resolve(promptsRoot, ...segments);
    try {
      const target = { rootPath: promptsRoot, targetPath: absTarget };
      await pathGuard.校验受控写入祖先(target);
      await fsp.mkdir(path.dirname(absTarget), { recursive: true });
      await pathGuard.校验受控写入祖先(target);
      const stat = pathGuard.安全读取链接状态({ targetPath: absTarget });
      if (stat && !stat.isFile()) { await httpCore.fail(reply, 400, '禁止写入非普通文件'); return; }
      configUtils.原子写入文件({ filePath: absTarget, content: body.content });
    } catch (error) {
      if (httpCore.readErrorStatusCode(error) === 403) await httpCore.fail(reply, 400, '提示词路径越界');
      else await replyConfigWriteError(reply, error);
      return;
    }
    await reply.code(200).send({ ok: true, path: relPath, size: body.content.length });
  });

  app.post('/api/dev/open-prompts-dir', async (req, reply) => {
    if (!httpCore.requestAuth(bus, req).isLocal) { await httpCore.fail(reply, 403, '仅允许本机打开提示词目录'); return; }
    const promptsRoot = httpCore.getRuntimeDir(bus, 'prompts', '在文件管理器中打开 prompts 目录');
    fs.mkdirSync(promptsRoot, { recursive: true });
    try {
      let openCmd = 'xdg-open';
      if (process.platform === 'win32') openCmd = 'explorer.exe';
      else if (process.platform === 'darwin') openCmd = 'open';
      launchDetachedCommand(openCmd, [promptsRoot]);
    } catch { await httpCore.fail(reply, 500, 'open_dir_failed'); return; }
    await reply.code(200).send({ ok: true, opened: 'prompts/' });
  });

  return { notifyConfigReloaded };
}
