/**
 * 积木 AI 离线自检探针共享底座（`scripts/checks/ProbeHarness.ts`）：
 * 1. 统一封装临时目录托管、隔离 `createApp` 启动/停机回收、Fastify `inject` 请求客户端与本地 HTTP/JSON 桩服务；
 * 2. 提供通用断言（`check` / `mkOk` / `assertNoHostPathLeak`）、总线简写（`busCall` / `busRead` / `busOn`）与文件/SQLite/ZIP 夹具；
 * 3. 核心导出：`DEMO_PROV`、`DEFAULT_PROBE_YAML`、`LEGACY_SESSIONS_DDL`、`withTempDir`、`withApp`、`withProbeApp`、
 *    HTTP 服务、鉴权请求、轮询、文件和 SQLite 工具。
 * 上游调用方：`Check_App.ts` 及全部 `*Probes.ts` 探针套件；下游依赖：`src/flow.ts`、`src/utils/RecordUtils.ts`。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { Database } from 'bun:sqlite';
import type * as fastify from 'fastify';
import type { JimuApp } from '../../src/Bus.ts';
import * as mainEntry from '../../src/flow.ts';
import type {
  BusEventMap, BusEventName, BusServiceMap, ChatRequest, CreateAppOptions, ServiceFnKey, ServiceMethod,
  ServiceKey, ServiceValKey, SessionInstance, ToolCall, ToolOutcome, WebApiMountConfig,
} from '../../src/types/Types.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';


// ======================================= 1. 共享配置模板、老库建表夹具与类型契约 =======================================

const HOST_PATH_LEAK_RE = /(?:[A-Za-z]:\\|\\\\|\/(?:Users|home|var|tmp|etc|opt|root)\/)/u;
export const REMOTE_IP = '10.20.30.40';
export const LAN_IP = '192.168.3.106';

export const DEMO_PROV =
  'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }';
export const DEFAULT_PROBE_YAML = [
  DEMO_PROV,
  'bots:\n  - { id: demo-bot, name: 自检助手, model: demo/m1, system_prompt: 你是积木自检助手, workspace: default }',
  '  - { id: bare-bot, name: 素机器人, model: demo/m1, workspace: default }',
].join('\n');

export const LEGACY_SESSIONS_DDL = [
  'CREATE TABLE sessions (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, '
    + 'workspace TEXT NOT NULL, kind TEXT NOT NULL, channel TEXT NOT NULL, model TEXT NOT NULL, '
    + 'state TEXT NOT NULL, steps INTEGER NOT NULL, reply TEXT NOT NULL, meta_json TEXT NOT '
    + 'NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);',
  'CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, '
    + 'role TEXT NOT NULL, text TEXT NOT NULL, tool_calls_json TEXT NOT NULL, tool_call_id TEXT '
    + 'NOT NULL, is_error INTEGER NOT NULL, timestamp INTEGER NOT NULL);',
  "CREATE TABLE bot_messages (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT "
    + "NULL DEFAULT '', sender TEXT NOT NULL DEFAULT 'user', role TEXT NOT NULL, channel TEXT "
    + "NOT NULL DEFAULT 'web', content TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, "
    + "ext_json TEXT NOT NULL DEFAULT '{}');",
].join('\n');

export type FastifyGetter = (ctx: unknown) => fastify.FastifyInstance;
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
export interface ErrInput { readonly errors: string[]; }
export interface ProbeInput extends ErrInput { readonly getFastify: FastifyGetter; }
export interface ProbeAppCtx { readonly app: JimuApp; readonly tempDir: string;
  readonly fastify?: fastify.FastifyInstance; }
export interface InjectJsonRes { readonly status: number; readonly raw: string; readonly body: Record<string,
  unknown>; readonly headers: Record<string, unknown>; }
export interface WithAppInput {
  readonly configYaml?: string; readonly withWeb?: boolean; readonly webApi?: WebApiMountConfig;
  readonly enableStore?: boolean; readonly logDir?: string; readonly getFastify?: FastifyGetter;
  readonly extra?: Partial<CreateAppOptions>;
}
export interface WithProbeAppInput extends WithAppInput { readonly prefix: string; }
export interface JsonServerReq { readonly url: URL; readonly path: string; readonly method: string;
  readonly req: Request; readonly raw: string; readonly body: Record<string, unknown>; }


// ======================================= 2. 临时目录、隔离应用与本地 HTTP 桩生命周期托管 =======================================

export async function withTempDir<T>(prefix: string, fn: (tempDir: string) => Promise<T> | T): Promise<T> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return await fn(tempDir); } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 句柄延迟 */ }
  }
}

export async function withApp<T>(dataDir: string, input: WithAppInput,
  fn: (probe: ProbeAppCtx) => Promise<T>): Promise<T> {
  const defaultWeb = input.withWeb === true ? { enabled: true, port: 0, autoListen: false } : undefined;
  const webApi = input.webApi ?? defaultWeb;
  const app = await mainEntry.createApp({
    dataDir, configYaml: input.configYaml ?? DEFAULT_PROBE_YAML, logDir: input.logDir ?? '',
    consoleLog: false, enableStore: input.enableStore, webApi, ...input.extra,
  });
  try { return await fn({ app, tempDir: dataDir, fastify: input.getFastify?.(app.ctx) }); } finally {
    await app.close(); }
}

export const withProbeApp = <T>(input: WithProbeAppInput, fn: (probe: ProbeAppCtx) => Promise<T>): Promise<T> =>
  withTempDir(input.prefix, (tempDir) => withApp(tempDir, input, fn));

export function parseJsonObj(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try { return recordUtils.toPlainObject(JSON.parse(raw) as unknown); } catch { return {}; }
}

export async function injectJson(fastifyInst: fastify.FastifyInstance,
  reqOpt: fastify.InjectOptions | string): Promise<InjectJsonRes> {
  const res = await fastifyInst.inject(reqOpt);
  return { status: res.statusCode, raw: res.body, body: parseJsonObj(res.body), headers: res.headers };
}

export const req = (
  fastifyInst: fastify.FastifyInstance, method: HttpMethod, url: string,
  payload?: Record<string, unknown>, extra?: Partial<fastify.InjectOptions>,
): Promise<InjectJsonRes> => injectJson(fastifyInst, { method, url, payload, ...extra });

export function mkApi(fastifyInst: fastify.FastifyInstance, defaultToken?: string) {
  type Opt = Partial<fastify.InjectOptions>;
  const call = (method: HttpMethod, url: string, payload?: Record<string, unknown>,
    extra?: Opt) => req(fastifyInst, method, url, payload, extra);
  return {
    get: (url: string, extra?: Opt) => call('GET', url, undefined, extra),
    post: (url: string, payload?: Record<string, unknown>, extra?: Opt) => call('POST', url, payload, extra),
    put: (url: string, payload?: Record<string, unknown>, extra?: Opt) => call('PUT', url, payload, extra),
    patch: (url: string, payload?: Record<string, unknown>, extra?: Opt) => call('PATCH', url, payload, extra),
    del: (url: string, extra?: Opt) => call('DELETE', url, undefined, extra),
    raw: (method: HttpMethod, url: string, extra?: Opt) => fastifyInst.inject({ method, url, ...extra }),
    proxied: (method: HttpMethod, url: string, options: {
      token?: string; forwardedFor?: string; extra?: Opt;
    } = {}) => {
      const { token, forwardedFor, extra } = options;
      const headers = {
        'x-forwarded-for': forwardedFor ?? '203.0.113.9', 'x-forwarded-proto': 'https',
        ...(token === undefined ? {} : { authorization: 'Bearer ' + token }), ...extra?.headers,
      };
      return call(method, url, undefined, { ...extra, remoteAddress: '127.0.0.1', headers });
    },
    remote: (method: HttpMethod, url: string, token?: string | boolean, payload?: Record<string,
      unknown>, extra?: Opt) => {
      let tok;
      if (token === true) {
        tok = defaultToken;
      } else if (typeof token === 'string') {
        tok = token;
      } else {
        tok = undefined;
      }
      let headers;
      if (tok) {
        headers = { authorization: `Bearer ${tok}`, ...(extra?.headers ?? {}) };
      } else {
        headers = extra?.headers;
      }
      return call(method, url, payload, { ...extra, remoteAddress: REMOTE_IP, headers });
    },
    lan: (method: HttpMethod, url: string, payload?: Record<string, unknown>, extra?: Opt) =>
      call(method, url, payload, { ...extra, remoteAddress: LAN_IP }),
  };
}

export async function withLocalServer<T>(handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0,
    '127.0.0.1', () => resolve()); });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  try { return await fn(`http://127.0.0.1:${String(port)}`); } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
}

export async function withJsonServer<T>(
  handler: (ctx: JsonServerReq) => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = globalThis.Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      let raw;
      if (request.method === 'GET' || request.method === 'HEAD') {
        raw = '';
      } else {
        raw = await request.text();
      }
      const out = await handler({ url, path: url.pathname, method: request.method, req: request,
        raw, body: parseJsonObj(raw) });
      return out instanceof Response ? out : Response.json(out);
    },
  });
  try { return await fn(`http://127.0.0.1:${String(server.port)}`); } finally { await server.stop(true); }
}

export function openAiReply(content: string, toolCalls?: unknown[]): Record<string, unknown> {
  const message = { role: 'assistant', content, ...(toolCalls && { tool_calls: toolCalls }) };
  return { choices: [{ message }] };
}

export function writeFiles(rootDir: string, files: Record<string, string | Buffer>): void {
  for (const [rel, data] of Object.entries(files)) {
    const full = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  }
}

export function withSqlite<T>(dbPath: string, fn: (db: Database) => T): T {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try { return fn(db); } finally { db.close(true); }
}

export async function withEnv<T>(patch: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.entries(patch).map(([k, v]) => { const old = process.env[k]; process.env[k] = v; return [k,
    old] as const; });
  try { return await fn(); } finally {
    for (const [k, old] of prev) { if (old === undefined) delete process.env[k]; else process.env[k] = old; }
  }
}

function packLe(len: number, fields: readonly (readonly [number, number, 2 | 4])[]): Buffer {
  const buf = Buffer.alloc(len);
  for (const [off, val, size] of fields) if (size === 2) buf.writeUInt16LE(val, off); else buf.writeUInt32LE(val, off);
  return buf;
}

export function buildMinimalZip(entries: readonly { readonly name: string; readonly data: Buffer }[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const comp = zlib.deflateRawSync(item.data);
    const lh = packLe(30, [[0, 0x04034b50, 4], [4, 20, 2], [8, 8, 2], [18, comp.length, 4],
      [22, item.data.length, 4], [26, nameBuf.length, 2]]);
    const cd = packLe(46, [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [10, 8, 2], [20,
      comp.length, 4], [24, item.data.length, 4], [28, nameBuf.length, 2], [42, offset, 4]]);
    localParts.push(lh, nameBuf, comp);
    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = packLe(22, [[0, 0x06054b50, 4], [8, entries.length, 2], [10, entries.length,
    2], [12, cdBuf.length, 4], [16, offset, 4]]);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export const makeMinimalDocx = (text: string): Buffer =>
  buildMinimalZip([{ name: 'word/document.xml', data: Buffer.from(
    `<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`, 'utf8') }]);

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(checkFn: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkFn()) return true;
    await sleep(20);
  }
  return checkFn();
}

export const waitDone = (app: JimuApp, sids: string | readonly string[], timeoutMs = 3000): Promise<boolean> => {
  const list = typeof sids === 'string' ? [sids] : sids;
  return waitUntil(() => list.every((id) => getProbeSession(app, id)?.row.state === 'done'), timeoutMs);
};

export async function withRunning<T>(sessions: SessionInstance | readonly SessionInstance[],
  fn: () => Promise<T>): Promise<T> {
  const list: readonly SessionInstance[] = Array.isArray(sessions) ? sessions : [sessions];
  for (const s of list) s.row.state = 'running';
  try { return await fn(); } finally { for (const s of list) s.row.state = 'done'; }
}


// ======================================= 3. 断言、数据规整、总线调用与确定性模型探针简写 =======================================

export const check = (errors: string[], ok: boolean, message: string): void => { if (!ok) errors.push(message); };
export const mkOk = (errors: string[]) => (cond: boolean, msg: string): void => { if (!cond) errors.push(msg); };
export const assertNoHostPathLeak = (errors: string[], label: string, payload: string): void => {
  if (HOST_PATH_LEAK_RE.test(payload)) errors.push(`[宿主机路径泄漏] ${label} 包含绝对路径：${payload.slice(0, 180)}`);
};
export const createProbeSession = (app: JimuApp, botId: string, channel: string, model = 'demo/m1'): SessionInstance =>
  busCall(app, 'sessions', 'create', [{ model, meta: { botId, channel } }], '自检：创建探针会话');
export const createWorkSession = (app: JimuApp, botId: string, meta?: Record<string, unknown>,
  model = 'demo/m1'): SessionInstance =>
  busCall(app, 'sessions', 'create', [{ kind: 'work', model, meta: { botId, workspace: 'default',
    ...meta } }], '自检：创建后台会话');
export const getProbeSession = (app: JimuApp, sessionId: string): SessionInstance | undefined =>
  busCall(app, 'sessions', 'get', [sessionId], '自检：读取内存会话');
export const getTestFastify = (ctx: { get(key: 'webApi'): unknown }): fastify.FastifyInstance =>
  (ctx.get('webApi') as { getFastifyForTest(): fastify.FastifyInstance }).getFastifyForTest();
export const toObjList = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map((item) => recordUtils.toPlainObject(item)) : [];
export const str = (value: unknown): string => {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
};
export const obj = (value: unknown): Record<string, unknown> => recordUtils.toPlainObject(value);
export const field = (record: Record<string, unknown>, key: string): string => recordUtils.readStringField({ record,
  keys: [key] });
export const ans = (text: string, toolCalls: ToolCall[] = []): NonNullable<ChatRequest['answer']> => ({ text,
  toolCalls });

export function busCall<P extends ServiceKey, K extends ServiceFnKey<P>>(
  app: JimuApp, plugin: P, fn: K, args: Parameters<ServiceMethod<P, K>>, reason = '自检探针调用',
): ReturnType<ServiceMethod<P, K>> {
  return app.bus.CallFn({ from: 'check', plugin, fn, args, reason });
}
export function busRead<P extends ServiceKey, K extends ServiceValKey<P>>(
  app: JimuApp, plugin: P, key: K, reason = '自检探针读取',
): BusServiceMap[P][K] {
  return app.bus.ReadVal({ from: 'check', plugin, key, reason });
}
export function busOn<E extends BusEventName>(
  app: JimuApp, event: E, handlerName: string,
  handler: (payload: BusEventMap[E]['payload']) => BusEventMap[E]['result'], reason = '自检事件监听',
): () => boolean {
  return app.bus.On({ module: 'check-probe', event, handlerName, reason, handler });
}
export const onModel = (app: JimuApp, handlerName: string,
  handler: (req: ChatRequest) => void | Promise<void>): void => {
  busOn(app, 'session/before-model', handlerName, handler, '自检模型探针');
};
export const onReply = (app: JimuApp, handlerName: string,
  replyFn: (req: ChatRequest) => string | Promise<string>): void => {
  onModel(app, handlerName, async (chatReq) => {
    const reply = await replyFn(chatReq);
    chatReq.answer = ans(reply);
  });
};
export const execTool = (
  app: JimuApp, session: SessionInstance, name: string, args: Record<string, unknown>,
    signal = new AbortController().signal,
): Promise<ToolOutcome> => busCall(app, 'tools', 'execute', [{ call: { id: `tc_${name}`,
  name, arguments: args }, session, signal }]);
