/**
 * 积木 AI HTTP 渠道共享核心基础设施（归属 `ch_web_api` 插件目录）：
 * 1. 鉴权与脱敏：本机回环判定、HTTP Bearer 鉴权与配置对象递归脱敏；
 * 2. 公共路由守卫与参数校验：带状态码路由错误、插件在线 503 守卫、有界 Body/Query 读取与通用 Bus 快捷读；
 * 3. 两级追踪日志：静默高频只读轮询、输出顶层 `[HTTP]` 竖线入口并开启会话调用树根，及前端日志行格式化；
 * 4. 本机伴生微服务 800ms 并发探活与共享 Socket.IO 实时网关。
 */
import proxyAddr from '@fastify/proxy-addr';
import { createReadStream } from 'node:fs';
import { isIP } from 'node:net';
import * as crypto from 'node:crypto';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { BusTraceEntryInput } from '../../types/BusTypes.ts';
import type { ConfigSnapshot } from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

/** 敏感配置字段匹配正则。 */
const SECRET_KEY_RE = /(?:api[-_]?key|encrypt[-_]?key|private[-_]?key|token|secret|password|cookie|credential)/iu;
/** 禁止通过配置接口外泄宿主机绝对路径的键名正则（如 dev.editor_path）。 */
const HOST_PATH_KEY_RE = /^editor[-_]?path$/iu;
/** 匹配 Windows 盘符、UNC 与 POSIX 系统绝对路径的脱敏正则（供工作区与 VGR 路由共享）。 */
export const ABS_PATH_SANITIZE_RE = new RegExp(
  '(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+'
  + '|\\\\\\\\[^\\s\'",;)}\\]]+'
  + '|\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  'gu',
);
/** 默认归属 400 参数错误的业务提示关键词列表。 */
const DEFAULT_BAD_REQUEST_HINTS = ['不能为空', '必须为', '非法'];
/** 并发探活本机伴生微服务的默认超时（800 毫秒）。 */
const COMPANION_PROBE_TIMEOUT_MS = 800;

/** 精确匹配的静默高频只读路径集合（GET 请求）。 */
const SILENT_EXACT_GET_PATHS = new Set([
  '/api/health', '/api/programs', '/api/d3runtime/status', '/api/providers/agy-quota', '/api/model-tree/snapshot',
  '/api/auth/me', '/api/bots', '/api/models', '/api/tools', '/api/sessions', '/api/sessions/map',
  '/api/workspaces', '/api/checklist/meta', '/api/relay/inbox', '/api/approvals', '/favicon.ico',
]);

/** 常见业务路由中文理由映射表（[METHOD, 前缀, 中文理由]）。 */
const ROUTE_REASON_TABLE: readonly (readonly [string, string, string])[] = [
  ['POST', '/api/message/async', '前端提交异步对话消息'], ['PATCH', '/api/bots/', '前端更新机器人配置并写回 config.yaml'],
  ['POST', '/api/relay/inbox', '外部投递待外置程序处理的中继消息'], ['POST', '/api/relay/reply', '外置程序提交动态多渠道中继回复'],
  ['PATCH', '/api/sessions/', '前端更新会话归档隐藏状态或标题'], ['DELETE', '/api/sessions/', '物理删除会话及关联归档与记忆抽屉'],
  ['DELETE', '/api/bots/', '物理删除机器人单条聊天流消息'], ['POST', '/api/sessions/', '前端操作指定会话生命周期'],
  ['POST', '/api/workspaces/', '前端在工作区内新建或分叉会话'], ['POST', '/api/workspaces', '前端新建受控工作区'],
  ['GET', '/api/workspaces/', '前端浏览工作区相对文件清单'], ['GET', '/api/checklist/items', '前端或外部脚本读取工作清单任务'],
  ['POST', '/api/checklist/items', '前端或外部脚本新建工作清单任务或记录块'], ['PATCH', '/api/checklist/items/', '前端更新工作清单任务或记录块'],
  ['DELETE', '/api/checklist/items/', '前端删除工作清单任务或记录块'], ['GET', '/api/scheduler/jobs', '前端或脚本查询后台定时扫描任务列表'],
  ['POST', '/api/scheduler/jobs', '前端或脚本新建或立即试跑后台定时任务'], ['PATCH', '/api/scheduler/jobs/', '前端或脚本更新或启停后台定时任务'],
  ['DELETE', '/api/scheduler/jobs/', '前端或脚本删除后台定时任务'], ['PATCH', '/api/auth/preferences', '前端保存界面或引导偏好'],
  ['GET', '/api/auth/preferences', '前端加载界面与引导偏好'], ['POST', '/api/attachments', '前端上传图片或文件附件'],
  ['GET', '/api/attachments/', '前端读取或下载托管附件'], ['DELETE', '/api/attachments/', '前端删除托管附件'],
  ['GET', '/api/settings/shares', '前端读取局域网开放目录配置'], ['PUT', '/api/settings/shares', '前端保存局域网开放目录配置并热重载'],
  ['GET', '/api/shares', '局域网客户端查询已开放共享目录与文件'], ['POST', '/api/shares/', '局域网客户端搜索或写入共享目录'],
  ['PUT', '/api/shares/', '局域网客户端流式上传文件至共享目录'], ['DELETE', '/api/shares/', '局域网客户端删除共享目录内受控条目'],
  ['GET', '/api/settings', '前端打开系统设置页'], ['POST', '/api/settings/reload', '前端重载磁盘系统设置'],
  ['PATCH', '/api/settings/general', '前端更新通用设置与分配模型并热重载'],
  ['PATCH', '/api/settings/dev', '前端更新本地源码与编辑器配置'], ['POST', '/api/dev/open-in-vscode', '本机在 VSCode 打开轨迹源码位置'],
  ['GET', '/api/ext/overview', '外部持续 AI 查询玄圭全局概览与待办快照'],
  ['GET', '/api/ext/pull', '外部持续 AI 拉取待处理中继消息与画布清单快照'],
  ['POST', '/api/ext/push', '外部持续 AI 统一回写消息、工作清单与聚焦画布'],
  ['GET', '/api/voice/ping', '移动端探测语音与 AI 网关连通状态'],
  ['POST', '/api/voice/transcribe', '移动端公网安全转发语音转写与 CAM++ 声纹识别'],
  ['POST', '/api/voice/chat', '移动端公网安全转发对话总结与 AI 建议生成'],
  ['GET', '/api/app/', '移动端查询或公网下载应用 OTA 安装包'],
  ['GET', '/api/releases/manifest', '查询客户端软件分发中心发布清单'],
  ['GET', '/releases/', '公网流式下载客户端安装包'],
  ['GET', '/api/fs/inspect', '受鉴权查看本地文件或目录预览'],
  ['POST', '/api/fs/open-local', '本机静默唤起系统资源管理器定位文件或目录'],
  ['GET', '/api/ear/', '管理玄圭随听多对接码配置或播放压缩录音'],
  ['PUT', '/api/ear/', '更新玄圭随听多对接码配置与录音配额'],
  ['POST', '/api/ear/', '接收玄圭随听历史文字/压缩录音或触发清单扫描'],
  ['GET', '/api/kb/docs', '检索层次化知识库文档列表与详情'], ['POST', '/api/kb/docs', '保存知识库文档并同步 Obsidian 仓库'],
  ['POST', '/api/kb/import', '批量幂等导入知识库树形文档'], ['POST', '/api/kb/sync-disk', '同步知识库全量节点到磁盘 Markdown 仓库'],
  ['DELETE', '/api/kb/docs/', '级联删除知识库文档与磁盘镜像'], ['POST', '/api/model-tree/nodes', '新建或更新独立模型树因果节点'],
  ['DELETE', '/api/model-tree/nodes/', '级联删除模型树节点或整棵树'], ['POST', '/api/model-tree/clips', '操作模型树中转台碎片或一键提炼入树'],
  ['GET', '/api/model-tree/yucang-opened', '只读探测本机语舱 AI 已打开对话线程'],
  ['POST', '/api/model-tree/import-kb', '从现有知识库只读复制导入模型树'], ['GET', '/vgr/api/health', '查询 VGR 记忆库运行健康状态与统计计数'],
  ['POST', '/vgr/api/ingest', '向 VGR 记忆库写入知识或对话片段'], ['POST', '/vgr/api/search', '检索 VGR 记忆库语义与图谱记忆'],
  ['POST', '/vgr/api/remove', '按来源删除 VGR 记忆库文档片段'], ['POST', '/vgr/api/embed', '调用 VGR 本地模型计算文本嵌入向量'],
  ['GET', '/vgr/api/passages/', '读取 VGR 记忆片段原文与关联三元组'], ['POST', '/vgr/api/graph/retry', '重抽 VGR 记忆库失败的关系图谱任务'],
  ['GET', '/vgr/api/docs', '列出 VGR 记忆库最近入库文档片段摘要'], ['GET', '/vgr/api/graph', '读取 VGR 记忆库知识图谱实体与关系'],
  ['POST', '/api/ui/action', '调试或脚本触发前端实时界面感知与操控'],
];

/** 固定纳管的本机伴生微服务探测清单。 */
const COMPANION_TARGETS = [
  {
    name: 'magpie', title: 'Magpie 模型聚合网关', category: 'model',
    url: 'http://127.0.0.1:3425', healthUrl: 'http://127.0.0.1:3425/v1/models', acceptUnauthorized: true,
  },
  {
    name: 'vgr-memory', title: 'VGR 本地记忆引擎', category: 'memory',
    url: 'http://127.0.0.1:30188', healthUrl: 'http://127.0.0.1:30188/health', acceptUnauthorized: false,
  },
] as const;


// ======================================= 1. 鉴权、配置脱敏与共享 Bus 快捷读取 =======================================

/** 从 resources 插件读取当前配置快照。 */
export function readConfig(bus: Bus, reason = '读取全局配置快照'): ConfigSnapshot {
  return bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason });
}

/** 从 resources 插件获取运行期子目录绝对路径。 */
export function getRuntimeDir(bus: Bus, name: string, reason: string): string {
  return bus.CallFn({ from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: [name], reason });
}

/** 统一发送 `{ ok: false, error, ...extra }` JSON 错误响应。 */
export async function fail(
  reply: FastifyReply, statusCode: number, error: string, extra?: Record<string, unknown>,
): Promise<void> {
  await reply.code(statusCode).send({ ok: false, error, ...extra });
}

/** 从 Fastify 路径参数安全读取指定字符串字段。 */
export function readParam(req: FastifyRequest, key: string): string {
  return recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: [key] });
}

/** 解析查询串或表单中的布尔真值标志（仅 `'1'` 或 `'true'` 返回 true）。 */
export function parseBoolFlag(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const clean = raw.trim().toLowerCase();
  return clean === '1' || clean === 'true';
}

/** 规范化正整数限制参数（非法时返回默认值，超限时钳制在 `[minVal, maxVal]`）。 */
export function parseBoundedPosInt(raw: unknown, fallback: number, maxVal: number, minVal = 1): number {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= minVal) return Math.min(n, maxVal);
  return fallback;
}

/** 递归脱敏配置快照对象中的所有密钥、URL 凭据与宿主机编辑器路径（绝不外泄明文凭证）。 */
export function 脱敏配置对象(input: {
  readonly value: unknown;        /** 原始配置节点值 */
  readonly parentKey?: string;    /** 可选父级键名 */
}): unknown {
  const parentKey = input.parentKey ?? '';
  const value = input.value;
  // 节点绑定可以把令牌作为键名，配置快照不可原样返回键名。
  if (parentKey === 'worker_bindings' && recordUtils.isPlainObject(value)) return '***';
  if (typeof value === 'string') {
    if (parentKey.length > 0 && SECRET_KEY_RE.test(parentKey) && value.length > 0) return '***';
    return recordUtils.scrubSecretText({ text: value });
  }
  if (Array.isArray(value)) return value.map((item) => 脱敏配置对象({ value: item, parentKey }));
  if (!recordUtils.isPlainObject(value)) return value;
  const cloned: Record<string, unknown> = {};
  for (const [key, itemVal] of Object.entries(value)) {
    if (HOST_PATH_KEY_RE.test(key)) {
      cloned.editorConfigured = typeof itemVal === 'string' && itemVal.trim().length > 0;
      continue;
    }
    cloned[key] = 脱敏配置对象({ value: itemVal, parentKey: key });
  }
  return cloned;
}

/** 判定请求源 IP 是否属于本机回环地址。 */
export function 是否本机回环地址(rawIp: string | undefined): boolean {
  if (rawIp === undefined) return false;
  const cleanIp = rawIp.trim();
  return cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp === '::ffff:127.0.0.1';
}

/** 使用 HMAC-SHA256 + timingSafeEqual 执行常数时间令牌比对，杜绝长度与逐字节时序侧信道。 */
export function safeTokenMatch(supplied: string, expected: string): boolean {
  if (supplied.length === 0 || expected.length === 0) return false;
  const left = crypto.createHmac('sha256', 'xgai-auth').update(supplied, 'utf8').digest();
  const right = crypto.createHmac('sha256', 'xgai-auth').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

const FORWARD_HEADERS = [
  'x-forwarded-for', 'x-real-ip', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip',
  'x-xgai-proxy-secret',
];

type ClientRequest = Pick<FastifyRequest, 'ip' | 'headers'>;
type Role = 'boss_admin' | 'worker' | 'invited_user';

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
}

function field(record: Record<string, unknown>, ...keys: string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 可信代理只提供日志来源，永不参与本机授权。 */
export function resolveClientOrigin(req: ClientRequest, config: ConfigSnapshot) {
  const server = recordUtils.toPlainObject(config.raw.server);
  const peer = req.ip;
  const isLocal = 是否本机回环地址(peer) && server.loopback_no_token !== false
    && !FORWARD_HEADERS.some((name) => Object.hasOwn(req.headers, name));
  let clientIp = peer;
  const secret = req.headers['x-xgai-proxy-secret'];
  const cidrs = strings(server.trusted_proxy_cidrs);
  if (cidrs.length && typeof secret === 'string' && safeTokenMatch(secret, field(server, 'proxy_secret'))) {
    const forwarded = req.headers['x-forwarded-for'] ?? req.headers['x-real-ip'] ?? req.headers['cf-connecting-ip'];
    const candidate = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
    try {
      if (isIP(candidate) && proxyAddr.compile(cidrs)(peer, 0)) clientIp = candidate;
    } catch { /* 非法网段不采信转发来源 */ }
  }
  return { isLocal, viaProxy: !isLocal, clientIp };
}

/** 统一提取显式鉴权头，空值同样保留用于拒绝错误凭据。 */
export function headerCredentials(headers: ClientRequest['headers']): string[] {
  const values: string[] = [];
  if (Object.hasOwn(headers, 'authorization')) {
    const auth = headers.authorization ?? '';
    values.push(/^Bearer\s+(.+)$/iu.exec(auth)?.[1].trim() ?? '');
  }
  if (Object.hasOwn(headers, 'x-api-key')) {
    const key = headers['x-api-key'];
    values.push(typeof key === 'string' ? key.trim() : '');
  }
  return values;
}

function resolvePrincipal(server: Record<string, unknown>, token: string, local: boolean) {
  if (local || safeTokenMatch(token, field(server, 'token'))) {
    return {
      role: 'boss_admin' as const, subjectId: 'local-boss', username: 'boss', displayName: '本机老板',
      workerId: '', allowedWorkspaces: ['*'], allowedBots: ['*'],
    };
  }
  const workerToken = field(server, 'worker_token', 'workerToken');
  const raw = server.worker_bindings;
  const bindings = recordUtils.toPlainObject(raw);
  let workers: Record<string, unknown>[];
  if (Array.isArray(raw)) workers = raw.map(recordUtils.toPlainObject);
  else if (field(bindings, 'workerId', 'worker_id')) workers = [bindings];
  else {
    workers = Object.entries(bindings).map(([key, value]) => {
      const item = recordUtils.toPlainObject(value);
      const id = field(item, 'workerId', 'worker_id');
      return { token: id ? key : '', ...item, workerId: id || key };
    });
  }
  const bound = workers.find((item) => safeTokenMatch(token, field(item, 'token', 'worker_token')));
  if (bound || safeTokenMatch(token, workerToken)) {
    const binding = bound ?? workers.find((item) => !field(item, 'token', 'worker_token'));
    const workerId = field(binding ?? {}, 'workerId', 'worker_id', 'id');
    const workspaces = binding?.allowedWorkspaces ?? binding?.allowed_workspaces;
    const bots = binding?.allowedBots ?? binding?.allowed_bots;
    return {
      role: 'worker' as const, subjectId: workerId || 'worker', username: workerId || 'worker',
      displayName: workerId || '外置程序', workerId,
      allowedWorkspaces: workspaces === undefined ? ['*'] : strings(workspaces),
      allowedBots: bots === undefined ? ['*'] : strings(bots),
    };
  }
  if (!Array.isArray(server.invited_users)) return undefined;
  const user = server.invited_users.map(recordUtils.toPlainObject)
    .find((item) => safeTokenMatch(token, field(item, 'token')));
  if (!user || !field(user, 'id') || user.enabled === false) return undefined;
  const subjectId = field(user, 'id');
  const username = field(user, 'username') || subjectId;
  return {
    role: 'invited_user' as const, subjectId, username, displayName: field(user, 'displayName') || username,
    workerId: '', allowedWorkspaces: strings(user.allowedWorkspaces), allowedBots: strings(user.allowedBots),
  };
}

function authenticate(req: ClientRequest, config: ConfigSnapshot, credentials: string[]) {
  const origin = resolveClientOrigin(req, config);
  const server = recordUtils.toPlainObject(config.raw.server);
  const hasCredentials = credentials.length > 0;
  const token = credentials[0] ?? '';
  const consistent = !hasCredentials || credentials.every((v) => safeTokenMatch(v, token));
  const principal = consistent && resolvePrincipal(server, token, !hasCredentials && origin.isLocal);
  const verified = Boolean(principal);
  const identity = principal || {
    role: 'anonymous' as const, subjectId: '', username: '', displayName: '',
    workerId: '', allowedWorkspaces: [] as string[], allowedBots: [] as string[],
  };
  return { ...origin, ...identity, verified, hasCredentials };
}

/** 合并鉴权头和查询串。空值、冲突值和错误凭据一律拒绝。 */
export function resolveHttpAuthContext(req: FastifyRequest, config: ConfigSnapshot) {
  const credentials = headerCredentials(req.headers);
  const query = recordUtils.toPlainObject(req.query);
  if (Object.hasOwn(query, 'token')) {
    credentials.push(typeof query.token === 'string' ? query.token.trim() : '');
  } else if (req.url.includes('?')) {
    const params = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
    credentials.push(...params.getAll('token'));
  }
  return authenticate(req, config, credentials);
}

export type HttpAuthContext = ReturnType<typeof resolveHttpAuthContext>;

/** 兼容原有对象入参并返回完整鉴权主体。 */
export function checkHttpAuth(input: {
  readonly req: FastifyRequest;       /** 请求对象 */
  readonly config: ConfigSnapshot;    /** 配置快照 */
}): HttpAuthContext {
  return resolveHttpAuthContext(input.req, input.config);
}

/** 统一按请求主体核验角色。 */
export function requireRoles(auth: HttpAuthContext, roles: readonly Role[]): void {
  if (!auth.verified || auth.role === 'anonymous') {
    throw createRouteError({ statusCode: 401, message: '未授权的远端请求' });
  }
  if (!roles.includes(auth.role)) throw createRouteError({ statusCode: 403, message: '无权访问该资源' });
}

/** 校验单个资源是否落在授权集合内。 */
export function allows(ids: readonly string[], id: string): boolean {
  return ids.includes('*') || ids.includes(id);
}

/** 受限主体必须同时拥有机器人和所属工作区。 */
export function canUseBot(auth: HttpAuthContext, config: ConfigSnapshot, botId: string): boolean {
  if (auth.role === 'boss_admin') return true;
  if (!allows(auth.allowedBots, botId)) return false;
  const bot = config.bots.find((entry) => entry.id === botId);
  if (!bot && auth.role === 'invited_user') return false;
  if (!bot && !auth.allowedWorkspaces.includes('*')) return false;
  return allows(auth.allowedWorkspaces, bot?.workspace || 'default');
}

/** 明确受邀会话的机器人，防止隐式使用未经授权的默认机器人。 */
export function authorizedBotId(bus: Bus, auth: HttpAuthContext, requested?: string): string | undefined {
  if (auth.role === 'boss_admin') return requested;
  const cfg = readConfig(bus, '核验机器人和工作区授权');
  const botId = requested?.trim() || cfg.bots.find((bot) => canUseBot(auth, cfg, bot.id))?.id;
  if (!botId || !canUseBot(auth, cfg, botId)) {
    throw createRouteError({ statusCode: 403, message: '无权使用目标机器人' });
  }
  return botId;
}

/** 列表和点查共用归属条件，受邀主体只能读取自己的会话。 */
export function canUseSession(auth: HttpAuthContext, subject: unknown, bot: string, workspace: string): boolean {
  if (auth.role === 'boss_admin') return true;
  if (auth.role === 'invited_user' && subject !== auth.subjectId) return false;
  return allows(auth.allowedBots, bot) && allows(auth.allowedWorkspaces, workspace || 'default');
}

/** 优先从活动会话读取归属，冷会话只取归属校验需要的快照。 */
export async function assertSessionScope(bus: Bus, auth: HttpAuthContext, sessionId: string): Promise<void> {
  if (!sessionId || auth.role === 'boss_admin') return;
  const live = bus.CallFn({
    from: 'ch_web_api', plugin: 'sessions', fn: 'peek', args: [sessionId], reason: '核验活跃会话归属',
  });
  if (live) {
    if (canUseSession(auth, live.row.meta.subjectId, live.row.currentBotId, live.getWorkspaceId())) return;
  } else {
    const stored = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'getSessionDetail',
      args: [{ sessionId, limit: 1 }], reason: '核验持久化会话归属',
    });
    if (stored && canUseSession(auth, stored.meta.subjectId, stored.currentBotId, stored.workspace)) return;
  }
  throw createRouteError({ statusCode: 403, message: '无权访问目标会话' });
}

/** 跨路由复用同一次请求的身份快照，避免热重载改变请求中途的权限。 */
export function requestAuth(bus: Bus, req: FastifyRequest): HttpAuthContext {
  const cached = requestIdentities.get(req);
  if (cached) return cached;
  const auth = resolveHttpAuthContext(req, readConfig(bus, '鉴别请求来源和授权范围'));
  requestIdentities.set(req, auth);
  return auth;
}

const requestIdentities = new WeakMap<FastifyRequest, HttpAuthContext>();
const COMMON_READS = ['/api/auth/me', '/api/bots', '/api/models'];
const INVITED_READS = [
  '/api/workspaces', '/api/workspaces/:workspaceId/files', '/api/sessions', '/api/sessions/:id',
  '/api/sessions/:id/messages', '/api/bots/:botId/messages',
];
const INVITED_POSTS = [
  '/api/message/async', '/api/message', '/api/chat', '/api/agent/reply', '/api/sessions/:id/messages',
  '/api/sessions/:id/stop', '/api/workspaces/:workspaceId/sessions', '/api/workspaces/:workspaceId/agent/reply',
];

function allowRestrictedRoute(auth: HttpAuthContext, method: string, route: string): boolean {
  const reading = method === 'GET' || method === 'HEAD';
  if (reading && COMMON_READS.includes(route)) return true;
  if (route.startsWith('/api/attachments')) return true;
  if (auth.role === 'worker') return /^\/api\/(?:relay|ext|app)\//u.test(route);
  if (reading) return INVITED_READS.includes(route);
  return method === 'POST' && INVITED_POSTS.includes(route);
}

/** 按已匹配的路由模板校验，未知管理接口默认只允许主人。 */
export function installRoleGuard(app: FastifyInstance, bus: Bus): void {
  app.setErrorHandler(async (err, _req, reply) => {
    const status = readErrorStatusCode(err);
    if (status === 415) return fail(reply, 415, '不支持的请求内容类型');
    const mapped = mapPluginRouteError({ err, fallbackMessage: '请求处理失败，请稍后重试' });
    await fail(reply, mapped.statusCode, mapped.errorText);
  });
  app.addHook('onRequest', async (req) => {
    const route = req.routeOptions.url ?? '';
    if (!route.startsWith('/api/') || route === '/api/groups/:groupId/member-reply') return;
    const auth = requestAuth(bus, req);
    if (auth.hasCredentials && !auth.verified) requireRoles(auth, []);
    if (route === '/api/health' || route === '/api/releases/manifest') return;
    if (route.startsWith('/api/dev/') && !auth.isLocal) {
      throw createRouteError({ statusCode: 403, message: '仅允许本机操作' });
    }
    // 配对码、短效下载票据与共享目录在各自的路由内继续验证。
    if (!auth.verified && /^\/api\/(?:ear\/(?:ingest|audio\/)|app\/|shares(?:\/|$))/u.test(route)) return;
    if (auth.role === 'boss_admin') return;
    requireRoles(auth, ['worker', 'invited_user']);
    if (!allowRestrictedRoute(auth, req.method, route)) requireRoles(auth, ['boss_admin']);
    const workspace = readParam(req, 'workspaceId');
    const bot = readParam(req, 'botId');
    if (workspace && !allows(auth.allowedWorkspaces, workspace)) requireRoles(auth, ['boss_admin']);
    if (bot && !allows(auth.allowedBots, bot)) requireRoles(auth, ['boss_admin']);
  });
}

/** 核验请求鉴权状态，未授权时抛带 401 状态码的错误。 */
export function assertSessionRequestAuthorized(input: {
  readonly bus: Bus;               /** 强类型总线门面 */
  readonly req: FastifyRequest;    /** Fastify 请求对象 */
}): void {
  if (!requestAuth(input.bus, input.req).verified) {
    throw createRouteError({ statusCode: 401, message: '未授权的远端请求' });
  }
}


// ======================================= 2. 公共路由错误、插件守卫与有界参数解析 =======================================

/** 构造携带指定 HTTP 状态码的路由参数或业务错误。 */
export function createRouteError(input: {
  readonly statusCode: number;    /** HTTP 状态码 */
  readonly message: string;       /** 安全中文错误文案 */
}): Error & { statusCode: number } {
  const err = new Error(input.message) as Error & { statusCode: number };
  err.statusCode = input.statusCode;
  return err;
}

/** 从未知异常对象中提取显式附着的整数 HTTP 状态码（不存在或非整数时返回 0）。 */
export function readErrorStatusCode(err: unknown): number {
  if (typeof err !== 'object' || err === null) return 0;
  const rawStatus: unknown = Reflect.get(err, 'statusCode');
  return typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? rawStatus : 0;
}

/** 统一将插件业务或参数校验异常映射为语义准确的 HTTP 状态码与安全错误文本。 */
export function mapPluginRouteError(input: {
  readonly err: unknown;                                /** 捕获的未知异常 */
  readonly fallbackMessage: string;                     /** 500 兜底文案 */
  readonly extraBadRequestHints?: readonly string[];    /** 可选附加 400 关键词 */
}): { readonly statusCode: number; readonly errorText: string } {
  const message = recordUtils.getErrorMessage(input.err);
  const unsafe = message.search(ABS_PATH_SANITIZE_RE) !== -1
    || /[\r\n]|(?:^|[\s'":：])(?:[a-z]:[\\/]|\\\\|\/)[^\s]+/iu.test(message);
  const rawMsg = unsafe ? '请求处理失败' : recordUtils.scrubSecretText({ text: message });
  const explicitStatus = readErrorStatusCode(input.err);
  if (explicitStatus === 401) return { statusCode: 401, errorText: '未授权的远端请求' };
  if ([400, 403, 404, 409, 413, 416, 429, 502, 503, 504].includes(explicitStatus)) {
    return { statusCode: explicitStatus, errorText: rawMsg };
  }
  if (rawMsg.includes('不存在') || rawMsg.includes('未找到')) return { statusCode: 404, errorText: rawMsg };
  let hints: readonly string[] = DEFAULT_BAD_REQUEST_HINTS;
  if (input.extraBadRequestHints !== undefined && input.extraBadRequestHints.length > 0) {
    hints = [...DEFAULT_BAD_REQUEST_HINTS, ...input.extraBadRequestHints];
  }
  if (hints.some((token) => rawMsg.includes(token))) return { statusCode: 400, errorText: rawMsg };
  return { statusCode: 500, errorText: input.fallbackMessage };
}

/** 统一经 resources.isPluginOnline 查询目标插件当前是否已挂载在线。 */
export function isPluginOnline(input: {
  readonly bus: Bus;              /** 总线门面 */
  readonly pluginName: string;    /** 目标插件名 */
  readonly reason?: string;       /** 可选总线调用理由 */
}): boolean {
  const reason = input.reason?.trim() || `检查 ${input.pluginName} 插件服务当前是否已挂载在线`;
  return input.bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'isPluginOnline', args: [input.pluginName], reason,
  });
}

/** 统一执行 HTTP 请求鉴权与插件在线检查（离线时直接回复 503）。 */
export async function guardPluginRoute(input: {
  readonly bus: Bus;                    /** 总线门面 */
  readonly req: FastifyRequest;         /** 请求对象 */
  readonly reply: FastifyReply;         /** 响应对象 */
  readonly pluginName: string;          /** 目标插件名 */
  readonly unavailableError: string;    /** 503 不可用错误码 */
}): Promise<boolean> {
  assertSessionRequestAuthorized({ bus: input.bus, req: input.req });
  if (!isPluginOnline({ bus: input.bus, pluginName: input.pluginName })) {
    await fail(input.reply, 503, input.unavailableError);
    return false;
  }
  return true;
}

/** 包装受插件在线守卫保护的 Fastify 路由：统一鉴权、在线校验与错误映射。 */
export function wrapGuardedRoute(
  bus: Bus,
  pluginName: string,
  unavailableError: string,
  mapErr: (err: unknown) => { readonly statusCode: number; readonly errorText: string },
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    try {
      if (!(await guardPluginRoute({ bus, req, reply, pluginName, unavailableError }))) return;
      await handler(req, reply);
    } catch (err) {
      const mapped = mapErr(err);
      await fail(reply, mapped.statusCode, mapped.errorText);
    }
  };
}

/** 校验请求体为 JSON 对象；非法时回复 400 并返回 undefined。 */
export async function requireJsonBody(
  req: FastifyRequest, reply: FastifyReply,
): Promise<Record<string, unknown> | undefined> {
  if (recordUtils.isPlainObject(req.body)) return req.body;
  await fail(reply, 400, '请求体必须为 JSON 对象');
  return undefined;
}

/** 缺少 Range 返回 undefined，无解或多段返回 null，合法区间含首尾。 */
export function parseSingleByteRange(rangeHeader: string | undefined, totalSize: number) {
  if (rangeHeader === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
  if (!match || !totalSize || (!match[1] && !match[2])) return null;
  const left = Number(match[1]);
  const right = Number(match[2]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  if (!match[1]) {
    if (right === 0) return null;
    return { start: Math.max(0, totalSize - right), end: totalSize - 1 };
  }
  const end = match[2] ? Math.min(right, totalSize - 1) : totalSize - 1;
  if (left > end) return null;
  return { start: left, end };
}

/** 路由完成授权和实路径验证后，由 Fastify 托管文件流与断连清理。 */
export function sendControlledFileStream(
  req: FastifyRequest, reply: FastifyReply, filePath: string, totalSize: number,
): FastifyReply {
  const range = parseSingleByteRange(req.headers.range, totalSize);
  reply.header('Accept-Ranges', 'bytes').header('X-Content-Type-Options', 'nosniff');
  if (range === null) {
    return reply.code(416).header('Content-Range', 'bytes */' + String(totalSize)).header('Content-Length', 0).send();
  }
  if (range) {
    const contentRange = [range.start, range.end].join('-') + '/' + String(totalSize);
    reply.code(206).header('Content-Range', 'bytes ' + contentRange);
  }
  const length = range ? range.end - range.start + 1 : totalSize;
  reply.header('Content-Length', length);
  if (!length || req.method === 'HEAD') return reply.send();
  const stream = createReadStream(filePath, range ?? { start: 0, end: totalSize - 1 });
  return reply.send(stream);
}

type RouteHandler = (req: FastifyRequest, reply: FastifyReply) => unknown;

/** 构造自动执行会话鉴权的 Fastify 轻量路由注册器，消除各路由重复鉴权样板。 */
export function createRoleAuthRouter(app: FastifyInstance, bus: Bus, roles: readonly Role[]): {
  readonly get: (url: string, handler: RouteHandler) => void;       /** 注册已鉴权 GET 路由 */
  readonly post: (url: string, handler: RouteHandler) => void;      /** 注册已鉴权 POST 路由 */
  readonly put: (url: string, handler: RouteHandler) => void;       /** 注册已鉴权 PUT 路由 */
  readonly patch: (url: string, handler: RouteHandler) => void;     /** 注册已鉴权 PATCH 路由 */
  readonly delete: (url: string, handler: RouteHandler) => void;    /** 注册已鉴权 DELETE 路由 */
} {
  const wrap = (fn: RouteHandler): RouteHandler => (req, reply) => {
    requireRoles(requestAuth(bus, req), roles);
    return fn(req, reply);
  };
  return {
    get: (u, fn) => { app.get(u, wrap(fn)); },
    post: (u, fn) => { app.post(u, wrap(fn)); },
    put: (u, fn) => { app.put(u, wrap(fn)); },
    patch: (u, fn) => { app.patch(u, wrap(fn)); },
    delete: (u, fn) => { app.delete(u, wrap(fn)); },
  };
}

/** 注册已鉴权的路由，具体访问范围由全局守卫进一步限制。 */
export function createAuthRouter(app: FastifyInstance, bus: Bus) {
  return createRoleAuthRouter(app, bus, ['boss_admin', 'worker', 'invited_user']);
}

/** 校验字符串参数长度不超过上限，超限时抛出 400。 */
function assertMaxLen(val: string, maxLength: number | undefined, prefix: string): void {
  if (maxLength !== undefined && val.length > maxLength) {
    throw createRouteError({ statusCode: 400, message: `${prefix}长度超出限制（最大 ${String(maxLength)} 字符）` });
  }
}

/** 从请求体安全读取可选字符串字段（支持多别名、类型拦截、`null` 转空串与可选最大长度上限）。 */
export function readOptionalBodyString(input: {
  readonly body: Record<string, unknown>;    /** 请求体对象 */
  readonly keys: readonly string[];          /** 候选键名列表 */
  readonly label: string;                    /** 中文字段标签 */
  readonly maxLength?: number;               /** 可选最大字符上限 */
  readonly trimNonEmpty?: boolean;           /** 是否裁剪空白并跳过空串 */
  readonly nullAsEmpty?: boolean;            /** null 是否视作清空空串 */
}): string | undefined {
  for (const key of input.keys) {
    const rawVal = input.body[key];
    if (rawVal === undefined) continue;
    if (rawVal === null) { if (input.nullAsEmpty === true) return ''; continue; }
    if (typeof rawVal !== 'string') {
      throw createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为字符串` });
    }
    assertMaxLen(rawVal, input.maxLength, `参数 ${input.label} `);
    if (input.trimNonEmpty !== true) return rawVal;
    const trimmed = rawVal.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/** 从请求体安全读取可选布尔值字段（未传或为 null 返回 undefined，非布尔值抛出 400）。 */
export function readOptionalBoolean(input: {
  readonly body: Record<string, unknown>;    /** 请求体对象 */
  readonly key: string;                      /** 字段键名 */
}): boolean | undefined {
  const rawVal = input.body[input.key];
  if (rawVal === undefined || rawVal === null) return undefined;
  if (typeof rawVal !== 'boolean') {
    throw createRouteError({ statusCode: 400, message: `参数 ${input.key} 必须为布尔值` });
  }
  return rawVal;
}

/** 从 Fastify query 安全读取单个标量字符串（拦截重复多值数组参数与超长输入）。 */
export function readScalarQueryString(input: {
  readonly query: Record<string, unknown>;    /** 查询参数对象 */
  readonly key: string;                       /** 键名 */
  readonly maxLength?: number;                /** 可选最大字符上限 */
}): string | undefined {
  const rawVal = input.query[input.key];
  if (rawVal === undefined) return undefined;
  if (Array.isArray(rawVal) || typeof rawVal !== 'string') {
    throw createRouteError({ statusCode: 400, message: `查询参数 ${input.key} 格式非法，必须为单个字符串` });
  }
  assertMaxLen(rawVal, input.maxLength, `查询参数 ${input.key} `);
  return rawVal;
}


// ======================================= 3. HTTP 两级追踪钩子与前端日志格式化 =======================================

/** 脱敏 HTTP 请求 URL 中的敏感 token 查询参数（将 ?token=... 与 &token=... 替换为 token=***）。 */
export function 脱敏请求网址(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
  return rawUrl.replace(/(\/api\/ear\/audio\/)[^/?]+/gu, '$1***')
    .replace(/[\r\n]+/gu, '').replace(/([?&](?:token|code|ticket)=)[^&#\s]*/giu, '$1***');
}

/** 剥离查询串提取规范请求路径。 */
function parseUrlPath(rawUrl: string): string {
  const qIndex = rawUrl.indexOf('?');
  return qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
}

/** 判断该 HTTP 请求是否属于静态资源或高频只读轮询（应静默总线日志）。 */
export function 是否静默轮询请求(input: {
  readonly method: string;      /** HTTP 方法 */
  readonly pathname: string;    /** 请求纯路径 */
}): boolean {
  const { method, pathname } = input;
  if (pathname.startsWith('/api/socket.io')) return true;
  if (method === 'POST' && pathname === '/api/client-logs') return true;
  if (method !== 'GET') return false;
  if (SILENT_EXACT_GET_PATHS.has(pathname)) return true;
  if (pathname.startsWith('/assets/') || pathname.startsWith('/m/assets/')) return true;
  if (pathname.startsWith('/api/logs/payload/') || pathname.startsWith('/api/sessions/')) return true;
  if (pathname.startsWith('/api/bots/') && pathname.endsWith('/messages')) return true;
  return pathname.startsWith('/api/workspaces/') && (pathname.endsWith('/sessions/map') || pathname.endsWith('/map'));
}

/** 按请求方法与路径提炼简洁中文业务理由。 */
function getHttpReason(method: string, pathname: string): string {
  if (method === 'GET') {
    if (pathname === '/') return '浏览器打开前端对话页面';
    if (pathname === '/m' || pathname === '/m/' || pathname === '/m/index.html') return '浏览器打开手机版前端对话页面';
    if (pathname === '/vgr' || pathname === '/vgr/' || pathname === '/vgr/index.html') return '浏览器打开 VGR 记忆库独立界面';
  }
  if (method === 'OPTIONS' && pathname.startsWith('/vgr/api/')) return '处理 VGR 开放接口跨域预检请求';
  for (const [m, prefix, reason] of ROUTE_REASON_TABLE) {
    if (m === method && pathname.startsWith(prefix)) return reason;
  }
  return '前端发起 HTTP 接口请求';
}

/** 提取请求会话编号（DELETE 请求不归属单会话防删前重生切片日志）。 */
function readHttpSessionId(req: FastifyRequest, pathname: string): string {
  if (req.method === 'DELETE') return '';
  const paramsObj = recordUtils.toPlainObject(req.params);
  if (pathname.startsWith('/api/sessions/')) {
    const fromParam = recordUtils.readStringField({ record: paramsObj, keys: ['id', 'sessionId'] });
    if (recordUtils.SAFE_SESSION_ID_RE.test(fromParam)) return fromParam;
  }
  const explicitParam = recordUtils.readStringField({ record: paramsObj, keys: ['sessionId'] });
  if (recordUtils.SAFE_SESSION_ID_RE.test(explicitParam)) return explicitParam;
  const fromBody = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.body), keys: ['sessionId'] });
  return recordUtils.SAFE_SESSION_ID_RE.test(fromBody) ? fromBody : '';
}

/** 提取会话入站入口请求的结构化参数，供 Bus.RunTraceEntry 开启 depth = 0 根调用树上下文。 */
function extractSessionEntryInfo(
  req: FastifyRequest, pathname: string, location: string, sessionId: string,
): BusTraceEntryInput | undefined {
  if (req.method !== 'POST') return undefined;
  let apiLabel = '';
  if (pathname === '/api/message/async') apiLabel = 'POST /api/message/async';
  else if (/^\/api\/sessions\/[^/]+\/messages$/u.test(pathname)) apiLabel = 'POST /api/sessions/:id/messages';
  else if (/^\/api\/workspaces\/[^/]+\/sessions$/u.test(pathname)) {
    apiLabel = 'POST /api/workspaces/:workspaceId/sessions';
  }
  if (apiLabel.length === 0) return undefined;
  const bodyObj = recordUtils.toPlainObject(req.body);
  const paramWs = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['workspaceId'] });
  const workspaceId = paramWs || recordUtils.readStringField({ record: bodyObj, keys: ['workspaceId'] });
  return {
    api: apiLabel,
    message: recordUtils.readStringField({ record: bodyObj, keys: ['text', 'message'] }),
    botId: recordUtils.readStringField({ record: bodyObj, keys: ['botId', 'bot'] }),
    model: recordUtils.readStringField({ record: bodyObj, keys: ['model'] }),
    workspaceId, location, channel: 'ch_web_api', scopeId: sessionId,
  };
}

/** 在 Fastify 实例上挂载两级请求日志钩子：静默高频轮询、输出顶层 [HTTP] 竖线入口并开启会话树根。 */
export function 挂载请求日志钩子(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  deps.app.addHook('onRequest', (req, _reply, done) => {
    if (是否静默轮询请求({ method: req.method, pathname: parseUrlPath(req.url) })) {
      deps.bus.trace.RunSilent(() => { done(); });
      return;
    }
    done();
  });
  deps.app.addHook('preHandler', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);
    if (是否静默轮询请求({ method: req.method, pathname })) { done(); return; }
    const sid = readHttpSessionId(req, pathname);
    const location = tracer.ResolveEntryLocation('HTTP_TRACE');
    const httpLine = tracer.FormatBusLine({
      kind: 'HTTP',
      info: {
        method: req.method, url: 脱敏请求网址(req.url), module: 'ch_web_api',
        reason: getHttpReason(req.method, pathname), location,
      },
    });
    deps.bus.trace.EmitCustomLine({ line: httpLine, scopeId: sid });
    const entryInfo = extractSessionEntryInfo(req, pathname, location, sid);
    if (entryInfo !== undefined) {
      deps.bus.trace.RunTraceEntry({ entry: entryInfo, fn: () => { done(); } });
      return;
    }
    done();
  });
}

/** 按本地自然日生成前端日志文件名（web-YYYYMMDD.log）。 */
export function 生成前端日志名称(now = new Date()): string {
  return `web-${tracer.FormatDateStamp({ date: now })}.log`;
}

/** 清理单行日志文本片段中的换行符与多余空白。 */
function sanitizeLogSegment(rawValue: unknown): string {
  return typeof rawValue === 'string' ? rawValue.replace(/[\r\n\t]+/gu, ' ').trim() : '';
}

/** 格式化前端回传的单条竖线日志行，并严格限制单行长度上限（默认 500 字符）。 */
export function 格式化前端日志行(input: {
  readonly entry: Record<string, unknown>;    /** 单条前端日志记录 */
  readonly maxLineLength?: number;            /** 单行最大字符数（默认 500） */
}): string {
  const { entry } = input;
  let maxLen = 500;
  if (input.maxLineLength !== undefined && input.maxLineLength > 32) maxLen = input.maxLineLength;
  let clock = tracer.FormatClockMs(new Date());
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts)) {
    clock = tracer.FormatClockMs(new Date(entry.ts));
  } else if (typeof entry.ts === 'string') {
    const cleanTs = entry.ts.trim();
    if (/^\d{2}:\d{2}:\d{2}\.\d{3}$/u.test(cleanTs)) clock = cleanTs;
    else if (Number.isFinite(Date.parse(cleanTs))) clock = tracer.FormatClockMs(new Date(Date.parse(cleanTs)));
  }
  const rawTag = sanitizeLogSegment(entry.tag).replace(/[[\]]/gu, '').toUpperCase() || 'INFO';
  const tagCol = `[${rawTag.slice(0, 10)}]`.padEnd(10, ' ');
  const fromText = sanitizeLogSegment(entry.from);
  const targetText = sanitizeLogSegment(entry.target);
  let rawHead = 'web';
  if (fromText.length > 0 && targetText.length > 0) rawHead = `${fromText} -> ${targetText}`;
  else if (fromText.length > 0) rawHead = fromText;
  else if (targetText.length > 0) rawHead = targetText;
  const head = tracer.PadDisplayWidth({ text: rawHead, minWidth: 40 });
  const cleanReason = sanitizeLogSegment(entry.reason) || '前端操作记录';
  const detailText = sanitizeLogSegment(entry.detail);
  const detailSuffix = detailText.length > 0 ? ` | ${detailText}` : '';
  const line = `│ ${clock} ${tagCol}${head} | ${tracer.FormatReasonColumn(cleanReason)}${detailSuffix}`;
  return line.length > maxLen ? `${line.slice(0, maxLen - 3)}...` : line;
}


// ======================================= 4. 伴生程序探活 =======================================

/** 并发探活本机所有已知伴生程序并返回标准响应载荷（用于 GET /api/programs）。 */
export async function probeCompanionPrograms(input: {
  readonly timeoutMs?: number; /** 可选探测超时毫秒数（默认 800ms） */
} = {}) {
  const rawMs = input.timeoutMs;
  let timeoutMs = COMPANION_PROBE_TIMEOUT_MS;
  if (typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs > 0) timeoutMs = Math.min(2000, Math.floor(rawMs));
  const programs = await Promise.all(COMPANION_TARGETS.map(async (target) => {
    const startedAt = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let online: boolean;
    let statusCode = 0;
    try {
      const resp = await fetch(target.healthUrl, { method: 'GET', signal: controller.signal });
      statusCode = resp.status;
      online = resp.ok || (target.acceptUnauthorized && resp.status === 401);
    } catch { online = false; } finally { clearTimeout(timer); }
    const status: 'online' | 'offline' = online ? 'online' : 'offline';
    return {
      name: target.name, title: target.title, category: target.category,
      url: target.url, healthUrl: target.healthUrl, online,
      status, statusCode, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }));
  return { ok: true as const, count: programs.length, programs };
}


// ======================================= 5. 共享 Socket.IO 实时网关与停机清理 =======================================

/** 共享 Socket.IO 实时网关句柄（统一承载主题订阅、UI 桥接与语音流）。 */
export interface RealtimeGateway {
  readonly io: SocketIOServer;                                                             /** 共享 Socket.IO 实例 */
  readonly registerTopic: (topic: string, init: () => Record<string, unknown>) => void;    /** 登记主题首帧推送 */
}

/** 校验 Socket.IO 握手鉴权：仅允许 Authorization 请求头、握手 auth.token 或本机回环（严禁 URL ?token=）。 */
export function isSocketIoAuthorized(bus: Bus, socket: Socket): boolean {
  const config = readConfig(bus, '读取配置快照校验 Socket.IO 鉴权边界');
  const { headers, address, query } = socket.handshake;
  if (Object.hasOwn(query, 'token')) return false;
  const credentials = headerCredentials(headers);
  const data = recordUtils.toPlainObject(socket.handshake.auth);
  if (Object.hasOwn(data, 'token')) credentials.push(field(data, 'token'));
  const auth = authenticate({ headers, ip: address }, config, credentials);
  if (!auth.verified) return false;
  socket.data = { ...recordUtils.toPlainObject(socket.data), auth, role: auth.role, subjectId: auth.subjectId };
  return true;
}

/** 创建全站唯一共享 Socket.IO 实时网关（`/api/socket.io`），统一鉴权、主题首帧下发与停机快关。 */
export function 创建实时网关(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): RealtimeGateway {
  const { app, bus } = deps;
  const topicInits = new Map<string, () => Record<string, unknown>>();
  const io = new SocketIOServer(app.server, {
    path: '/api/socket.io', serveClient: false, maxHttpBufferSize: 4 * 1024 * 1024,
  });
  io.use((socket, next) => {
    if (isSocketIoAuthorized(bus, socket)) { next(); return; }
    next(new Error('unauthorized'));
  });
  io.on('connection', (socket) => {
    socket.on('sub', (rawTopic: unknown) => {
      if (typeof rawTopic !== 'string' || !rawTopic.trim()) return;
      const topic = rawTopic.trim();
      const init = topicInits.get(topic);
      // 当前三个主题均广播全局快照，受限主体不能订阅。
      if (!init || recordUtils.toPlainObject(socket.data).role !== 'boss_admin') {
        socket.emit('sub:error', { status: 403 });
        return;
      }
      void socket.join(topic);
      for (const [ev, payload] of Object.entries(init())) socket.emit(ev, payload);
    });
    socket.on('unsub', (rawTopic: unknown) => {
      if (typeof rawTopic === 'string' && rawTopic.trim()) void socket.leave(rawTopic.trim());
    });
  });
  app.addHook('preClose', async () => {
    io.disconnectSockets(true);
    io.engine.close();
    if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
  });
  return { io, registerTopic: (topic, init) => { topicInits.set(topic, init); } };
}
