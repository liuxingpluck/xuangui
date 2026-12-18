/**
 * 积木 AI VGR 本地记忆库公网开放网关路由、只读 SQLite 查询与独立网页界面（归属 `ch_web_api` 插件目录）：
 * 1. 挂载 `/vgr`、`/vgr/`、`/vgr/index.html` 独立界面与 `/vgr/api/*` 开放接口及 CORS 支持；
 * 2. 安全隔离：独立 `assertVgrAuthorized` 校验 `vgr.api_key` 或 `server.token`，剥离宿主机路径与运行指标；
 * 3. 只读 SQLite 查询支持 `/vgr/api/docs` 与 `/vgr/api/graph`；
 * 4. 核心导出：`assertVgrAuthorized`、`resolveVgrDbPath`、`registerVgrRoutes`。
 */
import * as fs from 'node:fs';
import * as sqlite from 'bun:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import { readUpstreamText } from './UpstreamBody.ts';
import * as httpCore from './HttpCore.ts';
import vgrPageHtml from './vgr-page.html' with { type: 'text' };


// ======================================= 1. 网关常量、配置读取、独立鉴权与上游转发 =======================================

/** VGR 网关超时、批处理上限与分页常量。 */
const DEFAULT_UPSTREAM_URL = 'http://127.0.0.1:30188';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_EMBED_TEXTS = 32;
const MAX_INGEST_DOCS = 200;
const MAX_TEXT_LENGTH = 500_000;
const AUTO_TITLE_MAX_CHARS = 40;
const MAX_DOCS_LIMIT = 200;
const MAX_GRAPH_LIMIT = 300;
const DOC_PREVIEW_MAX_CHARS = 160;

/** 合法枚举集合与正整数校验正则。 */
const VALID_SEARCH_MODES = new Set(['fast', 'hybrid', 'graph']);
const VALID_SEARCH_SCOPES = new Set(['all', 'knowledge', 'history']);
const VALID_INGEST_SCOPES = new Set(['knowledge', 'history']);
const POSITIVE_INT_RE = /^[1-9]\d{0,15}$/u;

/** VGR 网关配置快照。 */
interface VgrGatewayConfig {
  readonly enabled: boolean;              /** 是否启用 VGR 网关 */
  readonly upstreamUrl: string;           /** 上游 Rust VGR 地址 */
  readonly timeoutMs: number;             /** 上游请求超时毫秒 */
  readonly secrets: readonly string[];    /** 需擦除的敏感密钥清单 */
}

/** 抛出带状态码的 VGR 路由错误。 */
function vgrErr(statusCode: number, message: string): never {
  throw httpCore.createRouteError({ statusCode, message });
}

/** 读取并校验 VGR 网关配置。 */
function readVgrGatewayConfig(bus: Bus): VgrGatewayConfig {
  const config = httpCore.readConfig(bus, '读取配置快照解析 VGR 网关参数');
  const vgrObj = recordUtils.toPlainObject(config.raw.vgr);
  const serverObj = recordUtils.toPlainObject(config.raw.server);
  const rawUp = recordUtils.readStringField({ record: vgrObj, keys: ['upstream_url', 'upstreamUrl'] });
  const upstreamUrl = (rawUp || DEFAULT_UPSTREAM_URL).replace(/\/+$/u, '');
  let parsedUrl: URL;
  try { parsedUrl = new URL(upstreamUrl); } catch { vgrErr(500, 'VGR 上游地址配置非法'); }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') vgrErr(500, 'VGR 上游协议仅支持 http 或 https');
  const rawTimeout = vgrObj.timeout_ms ?? vgrObj.timeoutMs;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1000) {
    timeoutMs = Math.min(120_000, Math.floor(rawTimeout));
  }
  const secrets = [
    recordUtils.readStringField({ record: vgrObj, keys: ['api_key', 'apiKey'] }),
    recordUtils.readStringField({ record: serverObj, keys: ['token'] }),
  ].filter(Boolean);
  return { enabled: vgrObj.enabled !== false, upstreamUrl, timeoutMs, secrets };
}

/** 擦除文本中的宿主机绝对路径与配置密钥。 */
function sanitizeVgrText(text: string, secrets: readonly string[]): string {
  return recordUtils.scrubSecretText({ text, extraSecrets: secrets }).replace(httpCore.ABS_PATH_SANITIZE_RE, '<path>');
}

/** 核验 VGR 网关独立访问鉴权：本机回环且未传密钥头放行；否则严格比对 vgr.api_key 或 server.token。 */
export function assertVgrAuthorized(input: {
  readonly bus: Bus;               /** 总线门面 */
  readonly req: FastifyRequest;    /** 请求对象 */
}): void {
  const { req, bus } = input;
  const config = httpCore.readConfig(bus, '校验 VGR 开放网关访问密钥或管理员令牌');
  const origin = httpCore.resolveClientOrigin(req, config);
  const credentials = httpCore.headerCredentials(req.headers);
  const query = recordUtils.toPlainObject(req.query);
  if (Object.hasOwn(query, 'token')) {
    const token = typeof query.token === 'string' ? query.token.trim() : '';
    credentials.push(token);
  }
  if (!credentials.length && origin.isLocal) return;
  const vgrObj = recordUtils.toPlainObject(config.raw.vgr);
  const srvObj = recordUtils.toPlainObject(config.raw.server);
  const vgrKey = recordUtils.readStringField({ record: vgrObj, keys: ['api_key', 'apiKey'] });
  const srvToken = recordUtils.readStringField({ record: srvObj, keys: ['token'] });
  const key = credentials[0] ?? '';
  const valid = httpCore.safeTokenMatch(key, vgrKey) || httpCore.safeTokenMatch(key, srvToken);
  if (!valid || !credentials.every((entry) => httpCore.safeTokenMatch(entry, key))) {
    vgrErr(401, '未授权的 VGR 访问请求');
  }
}


/** 仅精确回显允许的来源，避免携带认证信息的跨站读取。 */
function applyVgrCorsHeaders(bus: Bus, req: FastifyRequest, reply: FastifyReply): void {
  const origin = req.headers.origin;
  if (!origin || origin === 'null' || origin === '*') return;
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return;
  } catch { return; }
  const config = httpCore.readConfig(bus, '校验 VGR 允许的跨域来源');
  const server = recordUtils.toPlainObject(config.raw.server);
  const allowed = recordUtils.readStringList(server.vgr_cors_origins);
  const local = httpCore.resolveClientOrigin(req, config).isLocal;
  const sameOrigin = local && origin === req.protocol + '://' + req.headers.host;
  if (!sameOrigin && !allowed.includes(origin)) return;
  void reply.header('vary', 'Origin');
  void reply.header('access-control-allow-origin', origin);
  void reply.header('access-control-allow-headers', 'authorization, content-type, x-api-key');
  void reply.header('access-control-allow-methods', 'GET, POST, OPTIONS');
}

/** 向本地/受控 VGR 上游引擎发起超时受控 HTTP JSON 请求并对错误信息执行密钥与路径脱敏。 */
async function callVgrUpstream(
  gateway: VgrGatewayConfig, method: 'GET' | 'POST', routePath: string, body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), gateway.timeoutMs);
  timer.unref();
  const headers: Record<string, string> = {};
  if (method === 'POST') headers['content-type'] = 'application/json';
  let res: Response;
  let rawText: string;
  try {
    res = await fetch(`${gateway.upstreamUrl}${routePath}`, {
      method, headers, signal: controller.signal, redirect: 'manual',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    rawText = await readUpstreamText(res, 16 * 1024 * 1024);
  } catch (error) {
    if (controller.signal.aborted) vgrErr(504, '上游 VGR 记忆服务响应超时');
    if (httpCore.readErrorStatusCode(error) === 502) throw error;
    vgrErr(502, '无法连接上游 VGR 记忆服务，请稍后重试');
  } finally { clearTimeout(timer); }

  let parsed: Record<string, unknown> = {};
  if (rawText.trim().length > 0) {
    try { parsed = recordUtils.toPlainObject(JSON.parse(rawText) as unknown); }
    catch { vgrErr(502, '上游 VGR 服务返回了无效响应格式'); }
  }
  if (!res.ok || parsed.ok === false) {
    const rawErr = recordUtils.readStringField({ record: parsed, keys: ['error'] });
    const safeErr = sanitizeVgrText(rawErr, gateway.secrets);
    if (routePath.startsWith('/passages/') && (res.status === 404 || rawErr.includes('no rows'))) {
      vgrErr(404, '记忆片段不存在');
    }
    if (safeErr.includes('必须带 customer') || safeErr.includes('一次最多')) vgrErr(400, safeErr);
    vgrErr(502, safeErr || `上游 VGR 服务请求失败（HTTP ${String(res.status)}）`);
  }
  return parsed;
}

/** 按白名单剥离上游 `/health` 中的宿主机敏感字段（移除 runtime/pid/rssMb 等）。 */
function sanitizeHealthPayload(raw: Record<string, unknown>, secrets: readonly string[]): Record<string, unknown> {
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(recordUtils.toPlainObject(raw.counts))) {
    if (typeof v === 'number' && Number.isFinite(v)) counts[k] = v;
  }
  const embIn = recordUtils.toPlainObject(raw.embedding);
  const embErr = recordUtils.readStringField({ record: embIn, keys: ['error'] });
  const embedding: Record<string, unknown> = {
    ready: embIn.ready === true,
    model: recordUtils.readStringField({ record: embIn, keys: ['model'] }),
    dim: typeof embIn.dim === 'number' && Number.isFinite(embIn.dim) ? embIn.dim : 0,
    ...(embErr.length > 0 ? { error: sanitizeVgrText(embErr, secrets) } : {}),
  };
  return {
    ok: raw.ok !== false,
    service: recordUtils.readStringField({ record: raw, keys: ['service'] }) || 'jmbots-memory',
    version: recordUtils.readStringField({ record: raw, keys: ['version'] }),
    counts, embedding, graph: raw.graph !== false, rerank: raw.rerank === true,
    defaultMode: recordUtils.readStringField({ record: raw, keys: ['defaultMode'] }) || 'hybrid',
    llm: recordUtils.readStringField({ record: raw, keys: ['llm'] }),
    extractModel: recordUtils.readStringField({ record: raw, keys: ['extractModel'] }),
  };
}

/** 解析受控正整数参数（缺省返回 defaultVal，非法抛 400，超上限钳位）。 */
function resolveBoundedPosInt(raw: unknown, label: string, defaultVal: number, maxVal: number): number {
  if (raw === undefined || raw === null) return defaultVal;
  let numVal = NaN;
  if (typeof raw === 'number') numVal = raw;
  else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return defaultVal;
    numVal = Number(trimmed);
  }
  if (!Number.isInteger(numVal) || numVal <= 0) vgrErr(400, `参数 ${label} 必须为正整数`);
  return Math.min(numVal, maxVal);
}

/** 归一化单条入库文档对象。 */
function normalizeSingleIngestDoc(
  rawDoc: Record<string, unknown>, now: number, index: number, total: number,
): Record<string, unknown> {
  const rawText = rawDoc.text;
  if (typeof rawText !== 'string' || rawText.trim().length === 0) vgrErr(400, '参数 text 必须为非空字符串');
  if (rawText.length > MAX_TEXT_LENGTH) vgrErr(400, '参数 text 长度超出上限');
  const scope = recordUtils.readStringField({ record: rawDoc, keys: ['scope'] }) || 'knowledge';
  if (!VALID_INGEST_SCOPES.has(scope)) vgrErr(400, '参数 scope 仅支持 knowledge 或 history');
  const defaultSource = total > 1 ? `api:${String(now)}-${String(index + 1)}` : `api:${String(now)}`;
  const source = recordUtils.readStringField({ record: rawDoc, keys: ['source'] }) || defaultSource;
  const title = recordUtils.readStringField({ record: rawDoc, keys: ['title'] })
    || rawText.trim().replace(/\s+/gu, ' ').slice(0, AUTO_TITLE_MAX_CHARS);
  const nonNeg = (v: unknown, fb: number): number => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
    return fb;
  };
  return {
    source, scope, title, text: rawText,
    bot: recordUtils.readStringField({ record: rawDoc, keys: ['bot'] }),
    customer: recordUtils.readStringField({ record: rawDoc, keys: ['customer'] }),
    session: recordUtils.readStringField({ record: rawDoc, keys: ['session'] }),
    at: nonNeg(rawDoc.at, now), start: nonNeg(rawDoc.start, 0), end: nonNeg(rawDoc.end, rawText.length),
    ...(typeof rawDoc.graph === 'boolean' ? { graph: rawDoc.graph } : {}),
  };
}

/** 解析并归一化 `/vgr/api/ingest` 入参。 */
function normalizeIngestDocs(rawBody: unknown): Record<string, unknown>[] {
  if (!recordUtils.isPlainObject(rawBody)) vgrErr(400, '请求体必须为 JSON 对象');
  const now = Date.now();
  if (rawBody.docs === undefined) return [normalizeSingleIngestDoc(rawBody, now, 0, 1)];
  const docsArr = rawBody.docs;
  if (!Array.isArray(docsArr) || docsArr.length === 0 || docsArr.length > MAX_INGEST_DOCS) {
    vgrErr(400, '参数 docs 必须为 1~200 条非空数组');
  }
  return docsArr.map((item, idx) => {
    if (!recordUtils.isPlainObject(item)) vgrErr(400, '参数 docs 元素必须为对象');
    return normalizeSingleIngestDoc(item, now, idx, docsArr.length);
  });
}

/** 校验并构造 `/vgr/api/search` 请求体。 */
function buildSearchRequestBody(rawBody: unknown): Record<string, unknown> {
  if (!recordUtils.isPlainObject(rawBody)) vgrErr(400, '请求体必须为 JSON 对象');
  const opt = (keys: readonly string[], label: string, maxLength: number) => (
    httpCore.readOptionalBodyString({ body: rawBody, keys, label, trimNonEmpty: true, maxLength })
  );
  const query = opt(['query'], 'query', 4000);
  if (query === undefined) vgrErr(400, '参数 query 不能为空');
  const customer = opt(['customer'], 'customer', 256);
  const scope = opt(['scope'], 'scope', 32) ?? (customer !== undefined ? 'all' : 'knowledge');
  if (!VALID_SEARCH_SCOPES.has(scope)) vgrErr(400, '参数 scope 仅支持 all / knowledge / history');
  const mode = opt(['mode'], 'mode', 32) ?? 'hybrid';
  if (!VALID_SEARCH_MODES.has(mode)) vgrErr(400, '参数 mode 仅支持 fast / hybrid / graph');
  const bot = opt(['bot'], 'bot', 128);
  const rerank = httpCore.readOptionalBoolean({ body: rawBody, key: 'rerank' });
  const asOf = vgrMemorySync.parseAsOfMs(rawBody.asOf ?? rawBody.as_of);
  const includeExpired = httpCore.readOptionalBoolean({ body: rawBody, key: 'includeExpired' });
  const limit = resolveBoundedPosInt(rawBody.limit, 'limit', 8, 50);
  const out: Record<string, unknown> = { query, scope, mode, limit };
  if (customer !== undefined) out.customer = customer;
  if (bot !== undefined) out.bot = bot;
  if (rerank !== undefined) out.rerank = rerank;
  if (asOf !== undefined) out.asOf = asOf;
  if (includeExpired !== undefined) out.includeExpired = includeExpired;
  return out;
}

/** 校验并构造 `/vgr/api/relations/supersede` 或 `/vgr/api/relations/invalidate` 请求体。 */
function buildTemporalRelationBody(rawBody: unknown, requireNewObj: boolean): Record<string, unknown> {
  if (!recordUtils.isPlainObject(rawBody)) vgrErr(400, '请求体必须为 JSON 对象');
  const opt = (keys: readonly string[], label: string, maxLength = 256) => (
    httpCore.readOptionalBodyString({ body: rawBody, keys, label, trimNonEmpty: true, maxLength })
  );
  const subj = opt(['subj', 'subject'], 'subj');
  const pred = opt(['pred', 'predicate'], 'pred');
  if (subj === undefined || pred === undefined) vgrErr(400, '参数 subj 与 pred 均不能为空');
  let space = opt(['space'], 'space');
  if (space === undefined) {
    const scope = opt(['scope'], 'scope', 32);
    const customer = opt(['customer'], 'customer') ?? '';
    const bot = opt(['bot'], 'bot', 128) ?? '';
    space = customer.length > 0 ? `h:${customer}` : '';
    if (scope === 'knowledge') space = `k:${bot}`;
  }
  if (space.length === 0) vgrErr(400, '必须提供 space 或 customer/scope');
  const out: Record<string, unknown> = { space, subj, pred };
  if (requireNewObj) {
    const newObj = opt(['newObj', 'new_obj', 'object'], 'newObj');
    if (newObj === undefined) vgrErr(400, '参数 newObj 不能为空');
    out.newObj = newObj;
    const oldObj = opt(['oldObj', 'old_obj'], 'oldObj');
    if (oldObj !== undefined) out.oldObj = oldObj;
    const at = vgrMemorySync.parseAsOfMs(rawBody.at);
    if (at !== undefined) out.at = at;
    const rawDocId = rawBody.docId ?? rawBody.doc_id;
    if (typeof rawDocId === 'number' && Number.isInteger(rawDocId) && rawDocId > 0) out.docId = rawDocId;
  } else {
    const obj = opt(['obj', 'object'], 'obj');
    if (obj !== undefined) out.obj = obj;
    const endedAt = vgrMemorySync.parseAsOfMs(rawBody.endedAt ?? rawBody.ended_at);
    if (endedAt !== undefined) out.endedAt = endedAt;
  }
  return out;
}


// ======================================= 2. 只读 VGR SQLite（memory.db）查询辅助 =======================================

/** 从配置快照解析 VGR memory.db 磁盘路径（不对外暴露）。 */
export function resolveVgrDbPath(bus: Bus): string {
  return vgrMemorySync.readVgrSyncConfig(bus).dbPath;
}

/** 安全执行只读 SQLite 查询并返回对象数组。 */
function runReadonlyQuery(
  db: sqlite.Database, sql: string, params: readonly sqlite.SQLQueryBindings[],
): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  try { return stmt.all(...params).map((row) => recordUtils.toPlainObject(row)); }
  finally { stmt.finalize(); }
}

/** 读取只读行字符串列。 */
function colText(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  if (typeof v === 'string') return v;
  return typeof v === 'number' || typeof v === 'bigint' ? String(v) : '';
}

/** 读取只读行有限数值列。 */
function colNum(row: Record<string, unknown>, key: string): number {
  const v = row[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return typeof v === 'bigint' ? Number(v) : 0;
}

/** 检查只读 SQLite 库中指定表名列表是否全部存在。 */
function hasAllTables(db: sqlite.Database, tableNames: readonly string[]): boolean {
  const existing = new Set(
    runReadonlyQuery(db, "SELECT name FROM sqlite_master WHERE type = 'table'", []).map((r) => colText(r, 'name')),
  );
  return tableNames.every((name) => existing.has(name));
}

/** 在只读 SQLite 上执行回调并确保表存在、异常安全关闭连接。 */
function withReadonlyVgrDb<T>(
  dbPath: string, requiredTables: readonly string[], fallback: T, run: (db: sqlite.Database) => T,
): T {
  if (dbPath.length === 0 || !fs.existsSync(dbPath)) return fallback;
  const db = new sqlite.Database(dbPath, { readonly: true });
  try { return hasAllTables(db, requiredTables) ? run(db) : fallback; }
  finally { db.close(); }
}

/** 只读查询最近入库的 VGR 文档片段摘要清单。 */
function queryVgrDocs(dbPath: string, limit: number, customer: string, scope: string): Record<string, unknown>[] {
  return withReadonlyVgrDb(dbPath, ['docs'], [], (db) => {
    const conds: string[] = [];
    const params: sqlite.SQLQueryBindings[] = [];
    if (customer.length > 0) { conds.push('customer = ?'); params.push(customer); }
    if (scope === 'knowledge' || scope === 'history') { conds.push('scope = ?'); params.push(scope); }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(limit);
    const sql = 'SELECT id, source, scope, bot, customer, title, substr(text, 1, 240) AS preview_raw, '
      + `at, graph, CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END AS has_vec FROM docs ${whereSql} `
      + 'ORDER BY at DESC, id DESC LIMIT ?';
    return runReadonlyQuery(db, sql, params).map((row) => ({
      id: colNum(row, 'id'), source: colText(row, 'source'), scope: colText(row, 'scope'),
      bot: colText(row, 'bot'), customer: colText(row, 'customer'), title: colText(row, 'title'),
      preview: recordUtils.clipSingleLine({ text: colText(row, 'preview_raw'), maxChars: DOC_PREVIEW_MAX_CHARS }),
      at: colNum(row, 'at'), graph: colNum(row, 'graph'), hasVec: colNum(row, 'has_vec') === 1,
    }));
  });
}

/** 只读读取 VGR 知识图谱实体节点与关系三元组。 */
function queryVgrGraph(dbPath: string, space: string, limit: number, includeExpired = false) {
  const empty = {
    spaces: [] as string[], nodes: [] as Record<string, unknown>[], edges: [] as Record<string, unknown>[],
  };
  return withReadonlyVgrDb(dbPath, ['entities', 'relations'], empty, (db) => {
    const relCols = new Set(runReadonlyQuery(db, 'PRAGMA table_info(relations)', []).map((r) => colText(r, 'name')));
    const hasTemporal = relCols.has('valid_to') && relCols.has('valid_from');
    const spaces = runReadonlyQuery(
      db, 'SELECT space FROM entities UNION SELECT space FROM relations ORDER BY space ASC', [],
    ).map((r) => colText(r, 'space')).filter(Boolean);
    const conds: string[] = [];
    const spaceParams: sqlite.SQLQueryBindings[] = [];
    if (space.length > 0) { conds.push('space = ?'); spaceParams.push(space); }
    if (hasTemporal && !includeExpired) conds.push('valid_to IS NULL');
    const relWhere = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const entWhere = space.length > 0 ? 'WHERE space = ?' : '';
    const temporalCols = hasTemporal ? ', pred, valid_from, valid_to, superseded_by' : '';
    const relRows = runReadonlyQuery(
      db, `SELECT id, space, text, subj, obj${temporalCols} FROM relations ${relWhere} ORDER BY id DESC LIMIT ?`,
      [...spaceParams, limit],
    );
    const entRows = runReadonlyQuery(
      db, `SELECT id, space, name FROM entities ${entWhere} ORDER BY id DESC`, spaceParams,
    );
    const entityById = new Map<number, { readonly id: number; readonly name: string; readonly space: string }>();
    for (const row of entRows) {
      const id = colNum(row, 'id');
      entityById.set(id, { id, name: colText(row, 'name'), space: colText(row, 'space') });
    }
    const edges: Array<Record<string, unknown> & { readonly source: number; readonly target: number }> = [];
    const degreeMap = new Map<number, number>();
    for (const row of relRows) {
      const source = colNum(row, 'subj');
      const target = colNum(row, 'obj');
      if (!entityById.has(source) || !entityById.has(target)) continue;
      const edge: Record<string, unknown> & { readonly source: number; readonly target: number } = {
        id: colNum(row, 'id'), source, target, label: colText(row, 'text'), space: colText(row, 'space'),
      };
      if (hasTemporal) {
        Object.assign(edge, {
          pred: colText(row, 'pred') || undefined, validFrom: colNum(row, 'valid_from'),
          validTo: row.valid_to == null ? undefined : colNum(row, 'valid_to'),
          supersededBy: row.superseded_by == null ? undefined : colNum(row, 'superseded_by'),
        });
      }
      edges.push(edge);
      degreeMap.set(source, (degreeMap.get(source) ?? 0) + 1);
      degreeMap.set(target, (degreeMap.get(target) ?? 0) + 1);
    }
    const pickedIds = new Set<number>();
    for (const edge of edges) { pickedIds.add(edge.source); pickedIds.add(edge.target); }
    for (const entityId of entityById.keys()) { if (pickedIds.size >= limit) break; pickedIds.add(entityId); }
    const nodes = [...pickedIds]
      .map((id) => entityById.get(id)).filter((info): info is NonNullable<typeof info> => info !== undefined)
      .map((info) => ({ id: info.id, name: info.name, space: info.space, degree: degreeMap.get(info.id) ?? 0 }))
      .sort((a, b) => (b.degree !== a.degree ? b.degree - a.degree : b.id - a.id));
    return { spaces, nodes, edges };
  });
}


// ======================================= 3. VGR 独立界面与受鉴权开放 API 路由注册 =======================================

/** 注册 VGR 本地记忆库公网网关全套界面路由、CORS 支持与受鉴权开放 API。 */
export function registerVgrRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const guard = (
    handler: (req: FastifyRequest, gateway: VgrGatewayConfig) => Promise<Record<string, unknown>>,
  ) => async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    let secrets: readonly string[] = [];
    try {
      assertVgrAuthorized({ bus, req });
      const gateway = readVgrGatewayConfig(bus);
      secrets = gateway.secrets;
      if (!gateway.enabled) { await httpCore.fail(reply, 503, 'VGR 记忆库网关已禁用'); return; }
      const data = await handler(req, gateway);
      await reply.code(200).send(data);
    } catch (err) {
      const status = httpCore.readErrorStatusCode(err);
      if (status === 401) { await httpCore.fail(reply, 401, '未授权的 VGR 访问请求'); return; }
      const isKnown = status === 400 || status === 404 || status === 502 || status === 503 || status === 504;
      const errCode = isKnown ? status : 500;
      let msg = 'VGR 网关内部处理失败，请稍后重试';
      if (isKnown) msg = sanitizeVgrText(recordUtils.getErrorMessage(err), secrets);
      await httpCore.fail(reply, errCode, msg);
    }
  };

  app.addHook('onSend', async (req, reply, payload) => {
    const pathname = req.url.split('?')[0] ?? '';
    if (pathname === '/vgr/api' || pathname.startsWith('/vgr/api/')) applyVgrCorsHeaders(bus, req, reply);
    return payload;
  });
  app.options('/vgr/api/*', async (_req, reply) => { await reply.code(204).send(); });
  app.get('/vgr', async (_req, reply) => { await reply.redirect('/vgr/', 302); });
  const serveHtml = async (_req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    void reply.header('content-type', 'text/html; charset=utf-8');
    void reply.header('cache-control', 'no-cache');
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(vgrPageHtml);
  };
  app.get('/vgr/', serveHtml);
  app.get('/vgr/index.html', serveHtml);

  const proxyPost = (upstreamPath: string, buildBody: (req: FastifyRequest) => Record<string, unknown>) => (
    app.post(`/vgr/api${upstreamPath}`, guard(async (req, gw) => {
      const upstream = await callVgrUpstream(gw, 'POST', upstreamPath, buildBody(req));
      return { ...upstream, ok: true };
    }))
  );
  app.get('/vgr/api/health', guard(async (_req, gw) => {
    const rawHealth = await callVgrUpstream(gw, 'GET', '/health');
    return sanitizeHealthPayload(rawHealth, gw.secrets);
  }));
  app.post('/vgr/api/ingest', guard(async (req, gw) => {
    const docs = normalizeIngestDocs(req.body);
    const upstream = await callVgrUpstream(gw, 'POST', '/ingest', { docs });
    let count = docs.length;
    if (typeof upstream.count === 'number' && Number.isFinite(upstream.count)) count = upstream.count;
    return { ok: true, count, source: docs[0]?.source };
  }));
  proxyPost('/search', (req) => buildSearchRequestBody(req.body));
  proxyPost('/remove', (req) => {
    if (!recordUtils.isPlainObject(req.body)) vgrErr(400, '请求体必须为 JSON 对象');
    const source = httpCore.readOptionalBodyString({
      body: req.body, keys: ['source'], label: 'source', trimNonEmpty: true, maxLength: 512,
    });
    if (source === undefined) vgrErr(400, '参数 source 不能为空');
    return { source };
  });
  proxyPost('/embed', (req) => {
    if (!recordUtils.isPlainObject(req.body) || !Array.isArray(req.body.texts)) vgrErr(400, '参数 texts 必须为字符串数组');
    if (req.body.texts.length === 0 || req.body.texts.length > MAX_EMBED_TEXTS) vgrErr(400, '参数 texts 数量需在 1 到 32 条之间');
    return {
      texts: req.body.texts.map((item) => {
        if (typeof item !== 'string') vgrErr(400, '参数 texts 元素必须为字符串');
        return item;
      }),
    };
  });
  app.get('/vgr/api/passages/:id', guard(async (req, gw) => {
    const rawId = httpCore.readParam(req, 'id');
    if (!POSITIVE_INT_RE.test(rawId)) vgrErr(400, '参数 id 必须为正整数');
    const upstream = await callVgrUpstream(gw, 'GET', `/passages/${rawId}`);
    return { ...upstream, ok: true };
  }));
  proxyPost('/graph/retry', () => ({}));
  proxyPost('/relations/supersede', (req) => buildTemporalRelationBody(req.body, true));
  proxyPost('/relations/invalidate', (req) => buildTemporalRelationBody(req.body, false));
  const qStr = (q: Record<string, unknown>, key: string, maxLength: number): string => (
    (httpCore.readScalarQueryString({ query: q, key, maxLength }) ?? '').trim()
  );
  app.get('/vgr/api/docs', guard(async (req) => {
    const q = recordUtils.toPlainObject(req.query);
    const limit = resolveBoundedPosInt(qStr(q, 'limit', 16), 'limit', 50, MAX_DOCS_LIMIT);
    const scope = qStr(q, 'scope', 32);
    if (scope.length > 0 && !VALID_SEARCH_SCOPES.has(scope)) vgrErr(400, '查询参数 scope 仅支持 all / knowledge / history');
    return { ok: true, items: queryVgrDocs(resolveVgrDbPath(bus), limit, qStr(q, 'customer', 256), scope) };
  }));
  app.get('/vgr/api/graph', guard(async (req) => {
    const q = recordUtils.toPlainObject(req.query);
    const limit = resolveBoundedPosInt(qStr(q, 'limit', 16), 'limit', 120, MAX_GRAPH_LIMIT);
    const incExp = httpCore.parseBoolFlag(qStr(q, 'includeExpired', 16));
    const res = queryVgrGraph(resolveVgrDbPath(bus), qStr(q, 'space', 256), limit, incExp);
    return { ok: true, spaces: res.spaces, nodes: res.nodes, edges: res.edges };
  }));
}
