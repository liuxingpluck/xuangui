/**
 * 积木 AI HTTP 渠道共享核心基础设施（归属 `ch_web_api` 插件目录）：
 * 1. 鉴权与脱敏：本机回环判定、HTTP Bearer 鉴权与配置对象递归脱敏；
 * 2. 公共路由守卫与参数校验：带状态码路由错误、插件在线 503 守卫、有界 Body/Query 读取；
 * 3. 两级追踪日志：静默高频只读轮询、输出顶层 `[HTTP]` 竖线入口并开启会话调用树根，及前端日志行格式化；
 * 4. 能力探测：上游 `/models` 思考档位 TTL 缓存探测 + 本机伴生微服务 800ms 并发探活。
 * 上游调用方：`ch_web_api/*Routes.ts`、`ch_web_api/Index.ts`、`builtin-tools/Index.ts`；
 * 下游依赖：`trace/Tracer.ts`、`utils/RecordUtils.ts`。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type { BusTraceEntryInput } from '../../types/BusTypes.ts';
import type { ThinkingEffort } from '../../types/SessionTypes.ts';
import type { ConfigSnapshot, ProviderConfig } from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

/** 敏感配置字段匹配正则。 */
const SECRET_KEY_RE = /(?:api[-_]?key|encrypt[-_]?key|private[-_]?key|token|secret|password|cookie|credential)/iu;

/** 禁止通过配置接口外泄宿主机绝对路径的键名正则（如 dev.editor_path）。 */
const HOST_PATH_KEY_RE = /^editor[-_]?path$/iu;

/** 默认归属 400 参数错误的业务提示关键词列表。 */
const DEFAULT_BAD_REQUEST_HINTS = ['不能为空', '必须为', '非法'];

/** 精确匹配的静默高频只读路径集合（GET 请求）。 */
const SILENT_EXACT_GET_PATHS = new Set([
  '/api/health', '/api/programs', '/api/d3runtime/status', '/api/providers/agy-quota', '/api/model-tree/snapshot',
  '/api/auth/me', '/api/bots', '/api/models', '/api/tools',
  '/api/sessions', '/api/sessions/map', '/api/workspaces', '/api/checklist/meta',
  '/api/relay/inbox', '/api/approvals', '/favicon.ico',
]);

/** 常见业务路由中文理由映射表（按 METHOD + 路径前缀匹配）。 */
const ROUTE_REASON_TABLE: readonly {
  readonly method: string;                                            /** HTTP 方法 */
  readonly prefix: string;                                            /** 路径前缀 */
  readonly reason: string;                                            /** 可读中文路由理由 */
}[] = [
  { method: 'POST', prefix: '/api/message/async', reason: '前端提交异步对话消息' },
  { method: 'PATCH', prefix: '/api/bots/', reason: '前端更新机器人配置并写回 config.yaml' },
  { method: 'POST', prefix: '/api/relay/inbox', reason: '外部投递待外置程序处理的中继消息' },
  { method: 'POST', prefix: '/api/relay/reply', reason: '外置程序提交动态多渠道中继回复' },
  { method: 'PATCH', prefix: '/api/sessions/', reason: '前端更新会话归档隐藏状态或标题' },
  { method: 'DELETE', prefix: '/api/sessions/', reason: '物理删除会话及关联归档与记忆抽屉' },
  { method: 'DELETE', prefix: '/api/bots/', reason: '物理删除机器人单条聊天流消息' },
  { method: 'POST', prefix: '/api/sessions/', reason: '前端操作指定会话生命周期' },
  { method: 'POST', prefix: '/api/workspaces/', reason: '前端在工作区内新建或分叉会话' },
  { method: 'POST', prefix: '/api/workspaces', reason: '前端新建受控工作区' },
  { method: 'GET', prefix: '/api/workspaces/', reason: '前端浏览工作区相对文件清单' },
  { method: 'GET', prefix: '/api/checklist/items', reason: '前端或外部脚本读取工作清单任务' },
  { method: 'POST', prefix: '/api/checklist/items', reason: '前端或外部脚本新建工作清单任务或记录块' },
  { method: 'PATCH', prefix: '/api/checklist/items/', reason: '前端更新工作清单任务或记录块' },
  { method: 'DELETE', prefix: '/api/checklist/items/', reason: '前端删除工作清单任务或记录块' },
  { method: 'GET', prefix: '/api/scheduler/jobs', reason: '前端或脚本查询后台定时扫描任务列表' },
  { method: 'POST', prefix: '/api/scheduler/jobs', reason: '前端或脚本新建或立即试跑后台定时任务' },
  { method: 'PATCH', prefix: '/api/scheduler/jobs/', reason: '前端或脚本更新或启停后台定时任务' },
  { method: 'DELETE', prefix: '/api/scheduler/jobs/', reason: '前端或脚本删除后台定时任务' },
  { method: 'PATCH', prefix: '/api/auth/preferences', reason: '前端保存界面或引导偏好' },
  { method: 'GET', prefix: '/api/auth/preferences', reason: '前端加载界面与引导偏好' },
  { method: 'POST', prefix: '/api/attachments', reason: '前端上传图片或文件附件' },
  { method: 'GET', prefix: '/api/attachments/', reason: '前端读取或下载托管附件' },
  { method: 'DELETE', prefix: '/api/attachments/', reason: '前端删除托管附件' },
  { method: 'GET', prefix: '/api/settings/shares', reason: '前端读取局域网开放目录配置' },
  { method: 'PUT', prefix: '/api/settings/shares', reason: '前端保存局域网开放目录配置并热重载' },
  { method: 'GET', prefix: '/api/shares', reason: '局域网客户端查询已开放共享目录与文件' },
  { method: 'POST', prefix: '/api/shares/', reason: '局域网客户端搜索或写入共享目录' },
  { method: 'PUT', prefix: '/api/shares/', reason: '局域网客户端流式上传文件至共享目录' },
  { method: 'DELETE', prefix: '/api/shares/', reason: '局域网客户端删除共享目录内受控条目' },
  { method: 'GET', prefix: '/api/settings', reason: '前端打开系统设置页' },
  { method: 'POST', prefix: '/api/settings/reload', reason: '前端重载磁盘系统设置' },
  { method: 'PATCH', prefix: '/api/settings/dev', reason: '前端更新本地源码与编辑器配置' },
  { method: 'POST', prefix: '/api/dev/open-in-vscode', reason: '本机在 VSCode 打开轨迹源码位置' },
  { method: 'GET', prefix: '/api/kb/docs', reason: '检索层次化知识库文档列表与详情' },
  { method: 'POST', prefix: '/api/kb/docs', reason: '保存知识库文档并同步 Obsidian 仓库' },
  { method: 'POST', prefix: '/api/kb/import', reason: '批量幂等导入知识库树形文档' },
  { method: 'POST', prefix: '/api/kb/sync-disk', reason: '同步知识库全量节点到磁盘 Markdown 仓库' },
  { method: 'DELETE', prefix: '/api/kb/docs/', reason: '级联删除知识库文档与磁盘镜像' },
  { method: 'POST', prefix: '/api/model-tree/nodes', reason: '新建或更新独立模型树因果节点' },
  { method: 'DELETE', prefix: '/api/model-tree/nodes/', reason: '级联删除模型树节点或整棵树' },
  { method: 'POST', prefix: '/api/model-tree/clips', reason: '操作模型树中转台碎片或一键提炼入树' },
  { method: 'POST', prefix: '/api/model-tree/import-kb', reason: '从现有知识库只读复制导入模型树' },
  { method: 'GET', prefix: '/vgr/api/health', reason: '查询 VGR 记忆库运行健康状态与统计计数' },
  { method: 'POST', prefix: '/vgr/api/ingest', reason: '向 VGR 记忆库写入知识或对话片段' },
  { method: 'POST', prefix: '/vgr/api/search', reason: '检索 VGR 记忆库语义与图谱记忆' },
  { method: 'POST', prefix: '/vgr/api/remove', reason: '按来源删除 VGR 记忆库文档片段' },
  { method: 'POST', prefix: '/vgr/api/embed', reason: '调用 VGR 本地模型计算文本嵌入向量' },
  { method: 'GET', prefix: '/vgr/api/passages/', reason: '读取 VGR 记忆片段原文与关联三元组' },
  { method: 'POST', prefix: '/vgr/api/graph/retry', reason: '重抽 VGR 记忆库失败的关系图谱任务' },
  { method: 'GET', prefix: '/vgr/api/docs', reason: '列出 VGR 记忆库最近入库文档片段摘要' },
  { method: 'GET', prefix: '/vgr/api/graph', reason: '读取 VGR 记忆库知识图谱实体与关系' },
];

/** 固定纳管的本机伴生微服务探测清单。 */
const COMPANION_TARGETS: readonly {
  readonly name: string;                                              /** 伴生程序唯一标识 */
  readonly title: string;                                             /** 中文显示名称 */
  readonly category: string;                                          /** 能力分类 */
  readonly url: string;                                               /** 本机访问基址 */
  readonly healthUrl: string;                                         /** 健康检查地址 */
  readonly acceptUnauthorized?: boolean;                              /** 401 是否视作在线 */
}[] = [
  {
    name: 'magpie', title: 'Magpie 模型聚合网关', category: 'model',
    url: 'http://127.0.0.1:3425', healthUrl: 'http://127.0.0.1:3425/v1/models', acceptUnauthorized: true,
  },
  {
    name: 'vgr-memory', title: 'VGR 本地记忆引擎', category: 'memory',
    url: 'http://127.0.0.1:30188', healthUrl: 'http://127.0.0.1:30188/health',
  },
];

/** 探测上游 `/models` 能力接口的单次请求超时（1.2 秒）。 */
const MODEL_PROBE_TIMEOUT_MS = 1200;
/** 上游能力探测成功后的缓存有效期（60 秒）。 */
const SUCCESS_CACHE_TTL_MS = 60_000;
/** 上游能力探测失败后的短退避缓存有效期（15 秒，避免故障时请求风暴）。 */
const FAILURE_CACHE_TTL_MS = 15_000;
/** 并发探活本机伴生微服务的默认超时（800 毫秒）。 */
const COMPANION_PROBE_TIMEOUT_MS = 800;

/** 除 default 外的可选思考档位类型。 */
type SelectableEffort = Exclude<ThinkingEffort, 'default'>;

/** 单个模型的实时思考能力摘要。 */
interface LiveCapability {
  readonly reasoning: boolean;                                        /** 是否支持思考推理 */
  readonly levels: readonly SelectableEffort[];                       /** 支持的思考档位升序清单 */
}

/** 供应商实时探测缓存项。 */
interface CapabilityCacheEntry {
  readonly expiresAt: number;                                         /** 过期毫秒时间戳 */
  readonly ok: boolean;                                               /** 探测是否成功 */
  readonly models: ReadonlyMap<string, LiveCapability>;               /** 模型名到能力的映射 */
}

/** 脱敏模型目录项结构。 */
export interface CatalogModelItem {
  readonly id: string;                                                /** 完整模型标识（provider/model） */
  readonly provider: string;                                          /** 所属供应商 ID */
  readonly model: string;                                             /** 原始模型名称 */
  readonly api: string;                                               /** 供应商协议标识 */
  readonly reasoningLevels: readonly string[];                        /** 支持的思考档位列表 */
  readonly defaultReasoningLevel: string;                             /** 推荐次高默认思考档位 */
}

/** 按 `providerId::baseUrl` 缓存各供应商实时 `/models` 能力快照。 */
const providerCapabilitiesCache = new Map<string, CapabilityCacheEntry>();
/** 同键并发去重表：避免并发请求重复打向上游 `/models`。 */
const pendingCapabilityProbes = new Map<string, Promise<CapabilityCacheEntry>>();

//==========================================================
//  1. 鉴权与配置递归脱敏
//==========================================================

/** 递归脱敏配置快照对象中的所有密钥、URL 凭据与宿主机编辑器路径（绝不外泄明文凭证）。 */
export function 脱敏配置对象(input: {
  readonly value: unknown;                                            /** 原始配置节点值 */
  readonly parentKey?: string;                                        /** 可选父级键名 */
}): unknown {
  const parentKey = input.parentKey ?? '';
  const value = input.value;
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

/** 核验请求鉴权：未配 server.token 时仅放行本机回环 IP；配置后本机空头放行，远端比对 Bearer 令牌。 */
export function checkHttpAuth(input: {
  readonly req: FastifyRequest;                                       /** Fastify 请求对象 */
  readonly config: ConfigSnapshot;                                    /** 全局配置快照 */
}): { readonly verified: boolean; readonly isLocal: boolean } {
  const isLocal = 是否本机回环地址(input.req.ip);
  const serverObj = recordUtils.toPlainObject(input.config.raw.server);
  const expectedToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  const authHeader = input.req.headers.authorization;
  let suppliedToken = '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    suppliedToken = authHeader.slice(7).trim();
  }
  if (expectedToken.length === 0) return { verified: isLocal, isLocal };
  if (isLocal && suppliedToken.length === 0) return { verified: true, isLocal: true };
  return { verified: suppliedToken === expectedToken, isLocal };
}

/** 核验请求鉴权状态，未授权时抛带 401 状态码的错误。 */
export function assertSessionRequestAuthorized(input: {
  readonly bus: Bus;                                                  /** 强类型总线门面 */
  readonly req: FastifyRequest;                                       /** Fastify 请求对象 */
}): void {
  const config = input.bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照校验请求鉴权边界',
  });
  if (!checkHttpAuth({ req: input.req, config }).verified) {
    throw createRouteError({ statusCode: 401, message: '未授权的远端请求' });
  }
}

//==========================================================
//  2. 公共路由错误、插件守卫与有界参数解析
//==========================================================

/** 构造携带指定 HTTP 状态码的路由参数或业务错误。 */
export function createRouteError(input: {
  readonly statusCode: number;                                        /** HTTP 状态码 */
  readonly message: string;                                           /** 安全中文错误文案 */
}): Error & { statusCode: number } {
  const err = new Error(input.message) as Error & { statusCode: number };
  err.statusCode = input.statusCode;
  return err;
}

/** 从未知异常对象中提取显式附着的整数 HTTP 状态码（不存在或非整数时返回 0）。 */
export function readErrorStatusCode(err: unknown): number {
  if (typeof err !== 'object' || err === null) return 0;
  const rawStatus: unknown = Reflect.get(err, 'statusCode');
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus)) return rawStatus;
  return 0;
}

/** 统一将插件业务或参数校验异常映射为语义准确的 HTTP 状态码与安全错误文本。 */
export function mapPluginRouteError(input: {
  readonly err: unknown;                                              /** 捕获的未知异常 */
  readonly fallbackMessage: string;                                   /** 500 兜底文案 */
  readonly extraBadRequestHints?: readonly string[];                  /** 可选附加 400 关键词 */
}): { readonly statusCode: number; readonly errorText: string } {
  const rawMsg = recordUtils.getErrorMessage(input.err);
  const explicitStatus = readErrorStatusCode(input.err);
  if (explicitStatus === 401) return { statusCode: 401, errorText: '未授权的远端请求' };
  if (explicitStatus === 400 || explicitStatus === 404) return { statusCode: explicitStatus, errorText: rawMsg };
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
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly pluginName: string;                                        /** 目标插件名 */
  readonly reason?: string;                                           /** 可选总线调用理由 */
}): boolean {
  let reason = `检查 ${input.pluginName} 插件服务当前是否已挂载在线`;
  if (input.reason !== undefined && input.reason.trim().length > 0) reason = input.reason.trim();
  return input.bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'isPluginOnline', args: [input.pluginName], reason,
  });
}

/** 统一执行 HTTP 请求鉴权与插件在线检查（离线时直接回复 503）。 */
export async function guardPluginRoute(input: {
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly req: FastifyRequest;                                       /** 请求对象 */
  readonly reply: FastifyReply;                                       /** 响应对象 */
  readonly pluginName: string;                                        /** 目标插件名 */
  readonly unavailableError: string;                                  /** 503 不可用错误码 */
}): Promise<boolean> {
  assertSessionRequestAuthorized({ bus: input.bus, req: input.req });
  if (!isPluginOnline({ bus: input.bus, pluginName: input.pluginName })) {
    await input.reply.code(503).send({ ok: false, error: input.unavailableError });
    return false;
  }
  return true;
}

/**
 * 从请求体安全读取可选字符串字段（支持多别名、类型拦截、`null` 转空串与可选最大长度上限）。
 * 调用方：`WorkspaceRoutes.ts`、`FeatureRoutes.ts`、`VgrRoutes.ts`、`GroupAndAttachmentRoutes.ts`。
 */
export function readOptionalBodyString(input: {
  readonly body: Record<string, unknown>;                             /** 请求体对象 */
  readonly keys: readonly string[];                                   /** 候选键名列表 */
  readonly label: string;                                             /** 中文字段标签 */
  readonly maxLength?: number;                                        /** 可选最大字符上限 */
  readonly trimNonEmpty?: boolean;                                    /** 是否裁剪空白并跳过空串 */
  readonly nullAsEmpty?: boolean;                                     /** null 是否视作清空空串 */
}): string | undefined {
  for (const key of input.keys) {
    const rawVal = input.body[key];
    if (rawVal === undefined) continue;
    if (rawVal === null && input.nullAsEmpty === true) return '';
    if (rawVal === null) continue;
    if (typeof rawVal !== 'string') {
      throw createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为字符串` });
    }
    if (input.maxLength !== undefined && rawVal.length > input.maxLength) {
      throw createRouteError({
        statusCode: 400,
        message: `参数 ${input.label} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
      });
    }
    if (input.trimNonEmpty !== true) return rawVal;
    const trimmed = rawVal.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/** 从请求体安全读取可选布尔值字段（未传或为 null 返回 undefined，非布尔值抛出 400）。 */
export function readOptionalBoolean(input: {
  readonly body: Record<string, unknown>;                             /** 请求体对象 */
  readonly key: string;                                               /** 字段键名 */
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
  readonly query: Record<string, unknown>;                            /** 查询参数对象 */
  readonly key: string;                                               /** 键名 */
  readonly maxLength?: number;                                        /** 可选最大字符上限 */
}): string | undefined {
  const rawVal = input.query[input.key];
  if (rawVal === undefined) return undefined;
  if (Array.isArray(rawVal) || typeof rawVal !== 'string') {
    throw createRouteError({ statusCode: 400, message: `查询参数 ${input.key} 格式非法，必须为单个字符串` });
  }
  if (input.maxLength !== undefined && rawVal.length > input.maxLength) {
    throw createRouteError({
      statusCode: 400,
      message: `查询参数 ${input.key} 长度超出限制（最大 ${String(input.maxLength)} 字符）`,
    });
  }
  return rawVal;
}

//==========================================================
//  3. HTTP 两级追踪钩子与前端日志格式化
//==========================================================

/** 脱敏 HTTP 请求 URL 中的敏感 token 查询参数（将 ?token=... 与 &token=... 替换为 token=***）。 */
export function 脱敏请求网址(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
  return rawUrl.replace(/[\r\n]+/gu, '').replace(/([?&]token=)[^&#\s]*/giu, '$1***');
}

/** 剥离查询串提取规范请求路径。 */
function parseUrlPath(rawUrl: string): string {
  const qIndex = rawUrl.indexOf('?');
  return qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
}

/** 判断该 HTTP 请求是否属于静态资源或高频只读轮询（应静默总线日志）。 */
export function 是否静默轮询请求(input: {
  readonly method: string;                                            /** HTTP 方法 */
  readonly pathname: string;                                          /** 请求纯路径 */
}): boolean {
  if (input.method === 'POST' && input.pathname === '/api/client-logs') return true;
  if (input.method !== 'GET') return false;
  if (SILENT_EXACT_GET_PATHS.has(input.pathname)) return true;
  if (input.pathname.startsWith('/assets/') || input.pathname.startsWith('/m/assets/')) return true;
  if (input.pathname.startsWith('/api/logs/payload/') || input.pathname.startsWith('/api/sessions/')) return true;
  if (input.pathname.startsWith('/api/bots/') && input.pathname.endsWith('/messages')) return true;
  if (input.pathname.startsWith('/api/workspaces/') && input.pathname.endsWith('/sessions/map')) return true;
  return false;
}

/** 按请求方法与路径提炼简洁中文业务理由。 */
function getHttpReason(method: string, pathname: string): string {
  if (method === 'GET') {
    if (pathname === '/') return '浏览器打开前端对话页面';
    if (pathname === '/m' || pathname === '/m/' || pathname === '/m/index.html') return '浏览器打开手机版前端对话页面';
    if (pathname === '/vgr' || pathname === '/vgr/' || pathname === '/vgr/index.html') {
      return '浏览器打开 VGR 记忆库独立界面';
    }
  }
  if (method === 'OPTIONS' && pathname.startsWith('/vgr/api/')) return '处理 VGR 开放接口跨域预检请求';
  for (const item of ROUTE_REASON_TABLE) {
    if (item.method === method && pathname.startsWith(item.prefix)) return item.reason;
  }
  return '前端发起 HTTP 接口请求';
}

/** 提取请求会话编号（仅在会话路由或显式 sessionId 字段中提取合法会话编号；DELETE 请求不归属单会话防删前重生切片日志）。 */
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
  const paramsObj = recordUtils.toPlainObject(req.params);
  let workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
  if (workspaceId.length === 0) workspaceId = recordUtils.readStringField({ record: bodyObj, keys: ['workspaceId'] });
  return {
    api: apiLabel,
    message: recordUtils.readStringField({ record: bodyObj, keys: ['text', 'message'] }),
    botId: recordUtils.readStringField({ record: bodyObj, keys: ['botId', 'bot'] }),
    model: recordUtils.readStringField({ record: bodyObj, keys: ['model'] }),
    workspaceId,
    location,
    channel: 'ch_web_api',
    scopeId: sessionId,
  };
}

/** 在 Fastify 实例上挂载两级请求日志钩子：静默高频轮询、输出顶层 [HTTP] 竖线入口并开启会话树根。 */
export function 挂载请求日志钩子(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): void {
  deps.app.addHook('onRequest', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);
    if (是否静默轮询请求({ method: req.method, pathname })) {
      deps.bus.trace.RunSilent(() => { done(); });
      return;
    }
    done();
  });

  deps.app.addHook('preHandler', (req, _reply, done) => {
    const pathname = parseUrlPath(req.url);
    if (是否静默轮询请求({ method: req.method, pathname })) { done(); return; }
    const safeUrl = 脱敏请求网址(req.url);
    const sid = readHttpSessionId(req, pathname);
    const location = tracer.ResolveEntryLocation('HTTP_TRACE');
    const httpLine = tracer.FormatBusLine({
      kind: 'HTTP',
      info: {
        method: req.method, url: safeUrl, module: 'ch_web_api',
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

/**
 * 格式化前端回传的单条竖线日志行，并严格限制单行长度上限（默认 500 字符）。
 * 调用方：`ApiRoutes.ts` 的 `POST /api/client-logs` 路由。
 */
export function 格式化前端日志行(input: {
  readonly entry: Record<string, unknown>;                            /** 单条前端日志记录 */
  readonly maxLineLength?: number;                                    /** 单行最大字符数（默认 500） */
}): string {
  // 1. 解析单行截断阈值与事件时间戳（兼容毫秒数、HH:mm:ss.SSS 与 ISO 日期串）
  const entry = input.entry;
  let maxLen = 500;
  if (input.maxLineLength !== undefined && input.maxLineLength > 32) {
    maxLen = input.maxLineLength;
  }
  let clock = tracer.FormatClockMs(new Date());
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts)) {
    clock = tracer.FormatClockMs(new Date(entry.ts));
  } else if (typeof entry.ts === 'string') {
    const cleanTs = entry.ts.trim();
    if (/^\d{2}:\d{2}:\d{2}\.\d{3}$/u.test(cleanTs)) clock = cleanTs;
    else if (Number.isFinite(Date.parse(cleanTs))) clock = tracer.FormatClockMs(new Date(Date.parse(cleanTs)));
  }


  // 2. 规范化标签列、调用方向列与原因/明细列并按终端显示宽度对齐输出
  let rawTag = sanitizeLogSegment(entry.tag).replace(/[[\]]/gu, '').toUpperCase();
  if (rawTag.length === 0) rawTag = 'INFO';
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

//==========================================================
//  4. 模型能力探测与伴生程序探活
//==========================================================

/** 构造上游模型列表探测地址与缓存键。 */
function buildEndpointAndKey(providerId: string, baseUrl: string): {
  readonly cacheKey: string;                                          /** 能力缓存键 */
  readonly endpoint: string;                                          /** /models 探测完整地址 */
} {
  const cleanBase = baseUrl.trim().replace(/\/+$/u, '');
  const trimmedPath = cleanBase.replace(/(?:\/chat\/completions|\/models)$/u, '');
  return { cacheKey: `${providerId}::${cleanBase}`, endpoint: `${trimmedPath}/models` };
}

/** 解析上游 GET /models 响应 JSON 载荷为模型能力映射表。 */
function parseUpstreamModelsPayload(parsedJson: unknown): Map<string, LiveCapability> | undefined {
  const root = recordUtils.toPlainObject(parsedJson);
  if (!Array.isArray(root.data)) return undefined;
  const modelMap = new Map<string, LiveCapability>();
  for (const rawItem of root.data) {
    const item = recordUtils.toPlainObject(rawItem);
    const modelId = recordUtils.readStringField({ record: item, keys: ['id'] });
    if (modelId.length === 0) continue;
    if (item.reasoning === false) { modelMap.set(modelId, { reasoning: false, levels: [] }); continue; }
    let levels = recordUtils.normalizeThinkingLevelList(item.reasoning_levels);
    if (levels.length === 0 && Array.isArray(item.supported_reasoning_levels)) {
      levels = recordUtils.normalizeThinkingLevelList(
        item.supported_reasoning_levels.map((e) => recordUtils.toPlainObject(e).effort),
      );
    }
    modelMap.set(modelId, { reasoning: item.reasoning === true || levels.length > 0, levels });
  }
  return modelMap;
}

/** 写入失败态缓存条目（15 秒 TTL）并返回空能力映射快照。 */
function cacheProbeFailure(cacheKey: string): CapabilityCacheEntry {
  const entry: CapabilityCacheEntry = { expiresAt: Date.now() + FAILURE_CACHE_TTL_MS, ok: false, models: new Map() };
  providerCapabilitiesCache.set(cacheKey, entry);
  return entry;
}

/** 探测单个 openai-completions 供应商的 /models 能力列表（60s 成功 / 15s 失败缓存 + 1.2s 超时）。 */
async function probeProviderCapabilities(provider: ProviderConfig): Promise<CapabilityCacheEntry> {
  const { cacheKey, endpoint } = buildEndpointAndKey(provider.id, provider.baseUrl);
  const cached = providerCapabilitiesCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached;
  const inflight = pendingCapabilityProbes.get(cacheKey);
  if (inflight !== undefined) return inflight;

  const task = (async (): Promise<CapabilityCacheEntry> => {
    try {
      const parsedUrl = new URL(endpoint);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return cacheProbeFailure(cacheKey);
      const headers: Record<string, string> = { accept: 'application/json' };
      if (provider.apiKey.trim().length > 0) headers.authorization = `Bearer ${provider.apiKey.trim()}`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
      });
      if (!res.ok) return cacheProbeFailure(cacheKey);
      const rawJson: unknown = await res.json();
      const parsedMap = parseUpstreamModelsPayload(rawJson);
      if (parsedMap === undefined) return cacheProbeFailure(cacheKey);
      const okEntry: CapabilityCacheEntry = {
        expiresAt: Date.now() + SUCCESS_CACHE_TTL_MS,
        ok: true,
        models: parsedMap,
      };
      providerCapabilitiesCache.set(cacheKey, okEntry);
      return okEntry;
    } catch {
      return cacheProbeFailure(cacheKey);
    } finally {
      pendingCapabilityProbes.delete(cacheKey);
    }
  })();
  pendingCapabilityProbes.set(cacheKey, task);
  return task;
}

/** 统一解析单个模型的能力档位（优先 liveMap，未命中回退静态 model_meta）。 */
function resolveLevelsWithFallback(
  config: ConfigSnapshot, providerId: string, providerApi: string, modelName: string,
  liveMap?: ReadonlyMap<string, LiveCapability>,
): {
  readonly hasExplicitSpec: boolean;               /** 是否存在显式能力声明 */
  readonly levels: SelectableEffort[];             /** 可选思考档位 */
  readonly defaultLevel: SelectableEffort | '';    /** 默认次高思考档位 */
} {
  if (providerApi === 'external-relay') return { hasExplicitSpec: true, levels: [], defaultLevel: '' };
  if (liveMap !== undefined) {
    const liveEntry = liveMap.get(modelName);
    if (liveEntry !== undefined) {
      const levels = [...liveEntry.levels];
      return { hasExplicitSpec: true, levels, defaultLevel: recordUtils.computeSecondHighestThinkingLevel({ levels }) };
    }
  }
  const rawProviders = recordUtils.toPlainObject(config.raw.providers);
  const rawMeta = recordUtils.toPlainObject(recordUtils.toPlainObject(rawProviders[providerId]).model_meta);
  const rawEntry = recordUtils.toPlainObject(rawMeta[modelName]);
  if (!Array.isArray(rawEntry.thinking)) return { hasExplicitSpec: false, levels: [], defaultLevel: '' };
  const levels = recordUtils.normalizeThinkingLevelList(rawEntry.thinking);
  return { hasExplicitSpec: true, levels, defaultLevel: recordUtils.computeSecondHighestThinkingLevel({ levels }) };
}

/**
 * 并发探测全部 `openai-completions` 供应商并构建脱敏模型目录（附带实时/静态思考档位与次高默认档）。
 * 调用方：`ApiRoutes.ts` 的 `GET /api/models` 路由。
 */
export async function buildSanitizedModelCatalog(input: {
  readonly config: ConfigSnapshot;                                    /** 全局配置快照 */
}): Promise<CatalogModelItem[]> {
  // 1. 并发探测配置了模型的 openai-completions 供应商能力并按供应商 ID 建表
  const providers = Object.values(input.config.providers);
  const targets = providers.filter(
    (p) => p.api === 'openai-completions' && p.baseUrl.trim().length > 0 && p.models.some((m) => m.trim().length > 0),
  );
  const probeEntries = await Promise.all(targets.map(probeProviderCapabilities));
  const liveByProvider = new Map<string, ReadonlyMap<string, LiveCapability>>();
  targets.forEach((p, idx) => {
    const entry = probeEntries[idx];
    if (entry !== undefined) liveByProvider.set(p.id, entry.models);
  });


  // 2. 去重汇总全量模型目录并叠加实时探测或静态 model_meta 思考能力
  const models: CatalogModelItem[] = [];
  const seen = new Set<string>();
  for (const provider of providers) {
    const liveMap = liveByProvider.get(provider.id);
    for (const modelName of provider.models.map((m) => m.trim()).filter((m) => m.length > 0)) {
      const fullId = `${provider.id}/${modelName}`;
      if (seen.has(fullId)) continue;
      seen.add(fullId);
      const cap = resolveLevelsWithFallback(input.config, provider.id, provider.api, modelName, liveMap);
      models.push({
        id: fullId, provider: provider.id, model: modelName, api: provider.api,
        reasoningLevels: cap.levels, defaultReasoningLevel: cap.defaultLevel,
      });
    }
  }
  return models;
}

/** 同步检查目标模型的缓存能力或静态 model_meta（区分「未命中」与「显式无思考能力」）。 */
export function inspectCachedModelThinking(input: {
  readonly config: ConfigSnapshot;                                    /** 全局配置快照 */
  readonly fullModel: string;                                         /** 完整模型标识（provider/model） */
}): { readonly hasExplicitSpec: boolean; readonly defaultReasoningLevel: SelectableEffort | '' } {
  const empty = { hasExplicitSpec: false, defaultReasoningLevel: '' as const };
  if (!recordUtils.isPlainObject(input) || typeof input.fullModel !== 'string') return empty;
  const slashIndex = input.fullModel.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= input.fullModel.length - 1) return empty;

  const providerId = input.fullModel.slice(0, slashIndex).trim();
  const modelName = input.fullModel.slice(slashIndex + 1).trim();
  const provider = input.config.providers[providerId];
  let liveMap: ReadonlyMap<string, LiveCapability> | undefined;
  if (provider !== undefined && provider.api === 'openai-completions' && provider.baseUrl.trim().length > 0) {
    const { cacheKey } = buildEndpointAndKey(provider.id, provider.baseUrl);
    const cached = providerCapabilitiesCache.get(cacheKey);
    if (cached !== undefined && cached.ok && cached.expiresAt > Date.now()) liveMap = cached.models;
  }
  const { hasExplicitSpec, defaultLevel } = resolveLevelsWithFallback(
    input.config, providerId, provider?.api ?? '', modelName, liveMap,
  );
  return { hasExplicitSpec, defaultReasoningLevel: defaultLevel };
}

/** 轻量同步解析目标模型的默认次高思考档位（优先缓存实时能力，未命中回退静态 model_meta）。 */
export function resolveCachedDefaultThinkingLevel(input: {
  readonly config: ConfigSnapshot;                                    /** 全局配置快照 */
  readonly fullModel: string;                                         /** 完整模型标识 */
}): SelectableEffort | '' {
  return inspectCachedModelThinking(input).defaultReasoningLevel;
}

/** 并发探活本机所有已知伴生程序并返回标准响应载荷（用于 GET /api/programs）。 */
export async function probeCompanionPrograms(input: {
  readonly timeoutMs?: number;                                        /** 可选探测超时毫秒数（默认 800ms） */
} = {}): Promise<{
  readonly ok: true;                                                  /** 成功标识 */
  readonly count: number;                                             /** 伴生程序总数 */
  readonly programs: ReadonlyArray<{
    readonly name: string;                                            /** 程序标识 */
    readonly title: string;                                           /** 中文名称 */
    readonly category: string;                                        /** 分类 */
    readonly url: string;                                             /** 基址 */
    readonly healthUrl: string;                                       /** 健康检查地址 */
    readonly online: boolean;                                         /** 是否在线 */
    readonly status: 'online' | 'offline';                            /** 状态文本 */
    readonly statusCode: number;                                      /** HTTP 状态码 */
    readonly latencyMs: number;                                       /** 延迟毫秒数 */
  }>;                                                                 /** 探活结果清单 */
}> {
  let timeoutMs = COMPANION_PROBE_TIMEOUT_MS;
  if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutMs = Math.min(2000, Math.floor(input.timeoutMs));
  }
  const programs = await Promise.all(COMPANION_TARGETS.map(async (target) => {
    const startedAt = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let online: boolean;
    let statusCode = 0;
    try {
      const resp = await fetch(target.healthUrl, { method: 'GET', signal: controller.signal });
      statusCode = resp.status;
      online = resp.ok || (target.acceptUnauthorized === true && resp.status === 401);
    } catch {
      online = false;
    } finally {
      clearTimeout(timer);
    }
    const status: 'online' | 'offline' = online ? 'online' : 'offline';
    return {
      name: target.name, title: target.title, category: target.category,
      url: target.url, healthUrl: target.healthUrl, online,
      status, statusCode, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }));
  return { ok: true, count: programs.length, programs };
}
