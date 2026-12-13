/**
 * 积木 AI 离线自检探针共享底座（`scripts/checks/ProbeHarness.ts`）：
 * 1. 统一封装临时目录托管、隔离 `createApp` 启动/停机回收、Fastify `inject` JSON 请求与本地临时 HTTP 桩服务；
 * 2. 提供通用断言（`check` / `mkOk` / `assertNoHostPathLeak`）、总线简写（`busCall` / `busRead`）与确定性模型钩子（`onModel` / `onReply`）；
 * 3. 核心导出：`DEMO_PROV`、`DEFAULT_PROBE_YAML`、`LEGACY_SESSIONS_DDL`、`withTempDir`、`withProbeApp`、
 *    `withLocalServer`、`injectJson`、`req`、`waitUntil`。
 * 上游调用方：`Check_App.ts` 及全部 5 个 `*Probes.ts` 探针套件；下游依赖：`src/Flow_A1_Main.ts`、`src/utils/RecordUtils.ts`。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as fastify from 'fastify';
import type { JimuApp } from '../../src/Bus.ts';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
import type {
  BusServiceMap, ChatRequest, CreateAppOptions, ServiceFnKey, ServiceMethod,
  ServiceKey, ServiceValKey, SessionInstance, ToolCall, ToolOutcome, WebApiMountConfig,
} from '../../src/types/Types.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';

//==========================================================
//  1. 共享配置模板、老库建表夹具与类型契约
//==========================================================

/** 宿主机绝对路径泄漏检测正则（禁止响应体暴露 Windows 盘符、UNC 或常见 Unix 系统路径）。 */
const HOST_PATH_LEAK_RE = /(?:[A-Za-z]:\\|\\\\|\/(?:Users|home|var|tmp|etc|opt|root)\/)/u;

/** 单行默认 demo 供应商配置片段（供多探针 YAML 复用）。 */
export const DEMO_PROV =
  'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }';

/** 默认多机器人离线探针配置（demo-bot 含自定义提示词，bare-bot 不含）。 */
export const DEFAULT_PROBE_YAML = [
  DEMO_PROV,
  'bots:\n  - { id: demo-bot, name: 自检助手, model: demo/m1, system_prompt: 你是积木自检助手, workspace: default }',
  '  - { id: bare-bot, name: 素机器人, model: demo/m1, workspace: default }',
].join('\n');

/** 老版本不含 workspace_id / 多 Bot 列的 SQLite 建表脚本（供迁移兼容自检共用）。 */
export const LEGACY_SESSIONS_DDL = [
  'CREATE TABLE sessions (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, workspace TEXT NOT ' +
    'NULL,',
  ' kind TEXT NOT NULL, channel TEXT NOT NULL, model TEXT NOT NULL, state TEXT NOT NULL, steps INTEGER NOT NULL,',
  ' reply TEXT NOT NULL, meta_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);',
  'CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,',
  ' text TEXT NOT NULL, tool_calls_json TEXT NOT NULL, tool_call_id TEXT NOT NULL,',
  ' is_error INTEGER NOT NULL, timestamp INTEGER NOT NULL);',
  "CREATE TABLE bot_messages (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',",
  " sender TEXT NOT NULL DEFAULT 'user', role TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'web',",
  " content TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, ext_json TEXT NOT NULL DEFAULT '{}');",
].join('\n');

/** 探针运行上下文句柄（托管临时目录、应用实例与可选 Fastify 测试实例）。 */
export interface ProbeAppCtx {
  readonly app: JimuApp; /** 已启动的积木 AI 应用实例 */
  readonly tempDir: string; /** 独立隔离的临时数据目录 */
  readonly fastify?: fastify.FastifyInstance; /** 可选提取出的 Fastify 实例 */
}

/** Fastify inject 规整响应快照。 */
export interface InjectJsonRes {
  readonly status: number; /** HTTP 状态码 */
  readonly raw: string; /** 原始文本响应体 */
  readonly body: Record<string, unknown>; /** 解析后的普通键值对象（非 JSON 返回空对象） */
  readonly headers: Record<string, unknown>; /** 响应头映射 */
}

/** 创建探针应用的可选参数。 */
export interface WithProbeAppInput {
  readonly prefix: string; /** 临时目录前缀 */
  readonly configYaml?: string; /** 可选内联 YAML 配置（默认 DEFAULT_PROBE_YAML） */
  readonly withWeb?: boolean; /** 是否启用无端口 Fastify HTTP 渠道 */
  readonly webApi?: WebApiMountConfig; /** 可选显式 WebApi 挂载配置 */
  readonly enableStore?: boolean; /** 是否启用 SQLite 存储 */
  readonly logDir?: string; /** 日志目录（默认空串不写盘） */
  readonly getFastify?: (ctx: unknown) => fastify.FastifyInstance; /** 可选 Fastify 提取器 */
  readonly extra?: Partial<CreateAppOptions>; /** 可选其他 CreateAppOptions 透传项 */
}

//==========================================================
//  2. 临时目录、隔离应用与本地 HTTP 桩生命周期托管
//==========================================================

/** 在独立临时目录中执行回调并在结束后强制清理。 */
export async function withTempDir<T>(prefix: string, fn: (tempDir: string) => Promise<T> | T): Promise<T> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tempDir);
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 句柄延迟 */ }
  }
}

/** 启动独立隔离的探针应用并保证退出时优雅停机与目录回收。 */
export async function withProbeApp<T>(input: WithProbeAppInput, fn: (probe: ProbeAppCtx) => Promise<T>): Promise<T> {
  return withTempDir(input.prefix, async (tempDir) => {
    let webApi = input.webApi;
    if (webApi === undefined && input.withWeb === true) webApi = { enabled: true, port: 0, autoListen: false };
    const app = await mainEntry.createApp({
      dataDir: tempDir, configYaml: input.configYaml ?? DEFAULT_PROBE_YAML, logDir: input.logDir ?? '',
      consoleLog: false, enableStore: input.enableStore, webApi, ...input.extra,
    });
    try {
      const fastifyInst = input.getFastify !== undefined ? input.getFastify(app.ctx) : undefined;
      return await fn({ app, tempDir, fastify: fastifyInst });
    } finally {
      await app.close();
    }
  });
}

/** 解析原始 JSON 文本为普通对象，失败返回空对象。 */
export function parseJsonObj(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try { return recordUtils.toPlainObject(JSON.parse(raw) as unknown); } catch { return {}; }
}

/** 调用 Fastify inject 并自动解析 JSON 响应体。 */
export async function injectJson(
  fastifyInst: fastify.FastifyInstance,
  reqOpt: fastify.InjectOptions | string,
): Promise<InjectJsonRes> {
  const res = await fastifyInst.inject(reqOpt);
  return {
    status: res.statusCode, raw: res.body, body: parseJsonObj(res.body),
    headers: res.headers as unknown as Record<string, unknown>,
  };
}

/** 在 127.0.0.1 临时随机端口启动本地 HTTP 服务，回调结束后自动关闭。 */
export async function withLocalServer<T>(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  try {
    return await fn(`http://127.0.0.1:${String(port)}`);
  } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
}

/** 轮询等待条件成立（每 20ms 检查一次，默认超时 3000ms）。 */
export async function waitUntil(checkFn: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkFn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return checkFn();
}

//==========================================================
//  3. 断言、数据规整、总线调用与确定性模型探针简写
//==========================================================

/** 轻量断言：条件为假时向错误数组追加违例信息。 */
export function check(errors: string[], ok: boolean, message: string): void {
  if (!ok) errors.push(message);
}

/** 构造绑定到 errors 数组的轻量断言函数，减少探针重复传参。 */
export function mkOk(errors: string[]): (cond: boolean, msg: string) => void {
  return (cond, msg) => { if (!cond) errors.push(msg); };
}

/** 校验响应文本未泄漏任何宿主机绝对路径。 */
export function assertNoHostPathLeak(errors: string[], label: string, payload: string): void {
  if (HOST_PATH_LEAK_RE.test(payload)) {
    errors.push(`[宿主机路径泄漏] ${label} 包含绝对路径：${payload.slice(0, 180)}`);
  }
}

/** 通过 Bus 创建标准探针内存会话。 */
export function createProbeSession(app: JimuApp, botId: string, channel: string, model = 'demo/m1'): SessionInstance {
  return busCall(app, 'sessions', 'create', [{ model, meta: { botId, channel } }], '自检：创建探针会话');
}

/** 通过 Bus 按 ID 读取内存会话实例。 */
export function getProbeSession(app: JimuApp, sessionId: string): SessionInstance | undefined {
  return busCall(app, 'sessions', 'get', [sessionId], '自检：读取内存会话');
}

/** 从 Cordis 上下文中提取 ch_web_api 测试用 Fastify 实例。 */
export function getTestFastify(ctx: { get(key: 'webApi'): unknown }): fastify.FastifyInstance {
  return (ctx.get('webApi') as { getFastifyForTest(): fastify.FastifyInstance }).getFastifyForTest();
}

/** 安全将未知字段转换为普通对象数组（非数组返回空数组）。 */
export function toObjList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map((item) => recordUtils.toPlainObject(item)) : [];
}

/** 安全提取标量字符串（非字符串/数字返回空串）。 */
export function str(value: unknown): string {
  if (typeof value === 'string') return value;
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}

/** 规整未知值为普通键值对象（简化探针属性访问）。 */
export function obj(value: unknown): Record<string, unknown> {
  return recordUtils.toPlainObject(value);
}

/** 安全读取对象中的字符串字段值。 */
export function field(record: Record<string, unknown>, key: string): string {
  return recordUtils.readStringField({ record, keys: [key] });
}

/** 快捷发起 Fastify inject JSON 请求并自动解析响应体。 */
export function req(
  fastifyInst: fastify.FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
  url: string,
  payload?: Record<string, unknown>,
  extra?: Partial<fastify.InjectOptions>,
): Promise<InjectJsonRes> {
  return injectJson(fastifyInst, { method, url, payload, ...extra });
}

/** 经 Bus 以 check 身份调用服务方法（消除探针重复的 from/reason 样板）。 */
export function busCall<P extends ServiceKey, K extends ServiceFnKey<P>>(
  app: JimuApp, plugin: P, fn: K, args: Parameters<ServiceMethod<P, K>>, reason = '自检探针调用',
): ReturnType<ServiceMethod<P, K>> {
  return app.bus.CallFn({ from: 'check', plugin, fn, args, reason });
}

/** 经 Bus 以 check 身份读取服务只读属性。 */
export function busRead<P extends ServiceKey, K extends ServiceValKey<P>>(
  app: JimuApp, plugin: P, key: K, reason = '自检探针读取',
): BusServiceMap[P][K] {
  return app.bus.ReadVal({ from: 'check', plugin, key, reason });
}

/** 构造标准确定性模型应答对象（默认空工具调用）。 */
export function ans(text: string, toolCalls: ToolCall[] = []): NonNullable<ChatRequest['answer']> {
  return { text, toolCalls };
}

/** 挂载确定性 session/before-model 探针监听。 */
export function onModel(
  app: JimuApp, handlerName: string, handler: (req: ChatRequest) => void | Promise<void>,
): void {
  app.bus.On({ module: 'check-probe', event: 'session/before-model', handlerName, reason: '自检模型探针', handler });
}

/** 挂载直接返回文本回复的 session/before-model 探针监听。 */
export function onReply(
  app: JimuApp, handlerName: string, replyFn: (req: ChatRequest) => string | Promise<string>,
): void {
  onModel(app, handlerName, async (chatReq) => {
    const text = await replyFn(chatReq);
    chatReq.answer = ans(text);
  });
}

/** 快捷经 Bus 调用 tools.execute 执行单个工具。 */
export function execTool(
  app: JimuApp, session: SessionInstance, name: string, args: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal,
): Promise<ToolOutcome> {
  return busCall(app, 'tools', 'execute', [{ call: { id: `tc_${name}`, name, arguments: args }, session, signal }]);
}
