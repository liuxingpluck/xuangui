/**
 * 积木 AI VGR 本地记忆库公网开放网关路由、只读 SQLite 查询与独立网页界面（归属 `ch_web_api` 插件目录）：
 * 1. 挂载 `/vgr`、`/vgr/`、`/vgr/index.html` 独立界面与 9 条 `/vgr/api/*` 开放接口及 CORS 支持；
 * 2. 安全隔离：独立 `assertVgrAuthorized` 校验 `vgr.api_key` 或 `server.token`，彻底剥离 `runtime`/`pid`/`rssMb` 与宿主机路径；
 * 3. 只读 SQLite 查询支持 `/vgr/api/docs` 与 `/vgr/api/graph`，库缺失或未初始化时返回空数组不报错；
 * 4. 核心导出：`assertVgrAuthorized`、`registerVgrRoutes`。
 * 上游调用方：`ch_web_api/Index.ts`、`srcChecks/WebVgrAndExtProbes.ts`；
 * 下游依赖：`HttpCore.ts`、`vgr-page.html`、`bun:sqlite`、`utils/RecordUtils.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import * as httpCore from './HttpCore.ts';
import vgrPageHtml from './vgr-page.html' with { type: 'text' };

//==========================================================
//  1. 网关常量、配置读取、独立鉴权与上游转发
//==========================================================

/** 上游 Rust VGR 本地记忆服务的默认监听基址。 */
const DEFAULT_UPSTREAM_URL = 'http://127.0.0.1:30188';
/** 转发上游 VGR 请求的默认超时毫秒数（30 秒）。 */
const DEFAULT_TIMEOUT_MS = 30_000;
/** 单次 `/vgr/api/embed` 允许计算的文本条数上限。 */
const MAX_EMBED_TEXTS = 32;
/** 单次 `/vgr/api/ingest` 允许批量入库的文档条数上限。 */
const MAX_INGEST_DOCS = 200;
/** 单条入库文档正文最大字符数（500K）。 */
const MAX_TEXT_LENGTH = 500_000;
/** 未提供标题时自动从正文截取摘要标题的最大长度。 */
const AUTO_TITLE_MAX_CHARS = 40;
/** `/vgr/api/docs` 查询最多返回的文档条数。 */
const MAX_DOCS_LIMIT = 200;
/** `/vgr/api/graph` 查询最多返回的实体节点与关系条数。 */
const MAX_GRAPH_LIMIT = 300;
/** 文档列表预览单行截断字符数。 */
const DOC_PREVIEW_MAX_CHARS = 160;

/** 合法枚举集合与正则。 */
const VALID_SEARCH_MODES = new Set(['fast', 'hybrid', 'graph']);
const VALID_SEARCH_SCOPES = new Set(['all', 'knowledge', 'history']);
const VALID_INGEST_SCOPES = new Set(['knowledge', 'history']);
const POSITIVE_INT_RE = /^[1-9]\d{0,15}$/u;
const ABS_PATH_SANITIZE_RE = new RegExp(
  [
    '(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);

/** VGR 网关配置快照。 */
interface VgrGatewayConfig {
  readonly enabled: boolean;                                          /** 是否启用 VGR 网关 */
  readonly upstreamUrl: string;                                       /** 上游 Rust VGR 地址 */
  readonly timeoutMs: number;                                         /** 上游请求超时毫秒 */
  readonly secrets: readonly string[];                                /** 需擦除的敏感密钥清单 */
}

/** 读取并校验 VGR 网关配置。 */
function readVgrGatewayConfig(bus: Bus): VgrGatewayConfig {
  const config = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照解析 VGR 网关参数' });
  const vgrObj = recordUtils.toPlainObject(config.raw.vgr);
  const serverObj = recordUtils.toPlainObject(config.raw.server);
  const rawUp = recordUtils.readStringField({ record: vgrObj, keys: ['upstream_url', 'upstreamUrl'] });
  const upstreamUrl = (rawUp || DEFAULT_UPSTREAM_URL).replace(/\/+$/u, '');
  let parsedUrl: URL;
  try { parsedUrl = new URL(upstreamUrl); }
  catch { throw httpCore.createRouteError({ statusCode: 500, message: 'VGR 上游地址配置非法' }); }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw httpCore.createRouteError({ statusCode: 500, message: 'VGR 上游协议仅支持 http 或 https' });
  }
  const rawTimeout = vgrObj.timeout_ms ?? vgrObj.timeoutMs;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1000) {
    timeoutMs = Math.min(120_000, Math.floor(rawTimeout));
  }
  const secrets: string[] = [];
  const vgrKey = recordUtils.readStringField({ record: vgrObj, keys: ['api_key', 'apiKey'] });
  const srvToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  if (vgrKey.length > 0) secrets.push(vgrKey);
  if (srvToken.length > 0) secrets.push(srvToken);
  return { enabled: vgrObj.enabled !== false, upstreamUrl, timeoutMs, secrets };
}

/** 擦除文本中的宿主机绝对路径与配置密钥。 */
function sanitizeVgrText(text: string, secrets: readonly string[]): string {
  return recordUtils.scrubSecretText({ text, extraSecrets: secrets }).replace(ABS_PATH_SANITIZE_RE, '<path>');
}

/** 核验 VGR 网关独立访问鉴权：本机回环且未传密钥头放行；否则严格比对 vgr.api_key 或 server.token。 */
export function assertVgrAuthorized(input: {
  readonly bus: Bus;                                                  /** 总线门面 */
  readonly req: FastifyRequest;                                       /** 请求对象 */
}): void {
  const isLocal = httpCore.是否本机回环地址(input.req.ip);
  let authHeader = '';
  if (typeof input.req.headers.authorization === 'string') authHeader = input.req.headers.authorization.trim();
  let xApiKey = '';
  if (typeof input.req.headers['x-api-key'] === 'string') xApiKey = input.req.headers['x-api-key'].trim();
  if (isLocal && authHeader.length === 0 && xApiKey.length === 0) return;

  let suppliedKey = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) suppliedKey = authHeader.slice(7).trim();
  else if (authHeader.length === 0 && xApiKey.length > 0) suppliedKey = xApiKey;

  const config = input.bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '校验 VGR 开放网关访问密钥或管理员令牌',
  });
  const vgrRec = recordUtils.toPlainObject(config.raw.vgr);
  const srvRec = recordUtils.toPlainObject(config.raw.server);
  const vgrKey = recordUtils.readStringField({ record: vgrRec, keys: ['api_key', 'apiKey'] });
  const serverToken = recordUtils.readStringField({ record: srvRec, keys: ['token'] });
  const matchVgr = vgrKey.length > 0 && suppliedKey === vgrKey;
  const matchSrv = serverToken.length > 0 && suppliedKey === serverToken;
  if (suppliedKey.length === 0 || (!matchVgr && !matchSrv)) {
    throw httpCore.createRouteError({ statusCode: 401, message: '未授权的 VGR 访问请求' });
  }
}

/** 为 Fastify 响应统一附加 `/vgr/api/*` 跨域 CORS 头。 */
function applyVgrCorsHeaders(reply: FastifyReply): void {
  void reply.header('access-control-allow-origin', '*');
  void reply.header('access-control-allow-headers', 'authorization, content-type, x-api-key');
  void reply.header('access-control-allow-methods', 'GET, POST, OPTIONS');
}

/**
 * 向本地/受控 VGR 上游引擎发起超时受控 HTTP JSON 请求并对错误信息执行密钥与路径脱敏。
 * 安全边界：强制 `redirect: 'manual'` 避免上游重定向劫持，统一将底层故障收敛为 400/404/502。
 */
async function callVgrUpstream(
  gateway: VgrGatewayConfig, method: 'GET' | 'POST', routePath: string, body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // 1. 发起带超时 AbortSignal 的上游 HTTP 请求
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), gateway.timeoutMs);
  timer.unref();
  const headers: Record<string, string> = {};
  if (method === 'POST') headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${gateway.upstreamUrl}${routePath}`, {
      method, headers, signal: controller.signal, redirect: 'manual',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw httpCore.createRouteError({ statusCode: 502, message: '无法连接上游 VGR 记忆服务，请稍后重试' });
  } finally {
    clearTimeout(timer);
  }


  // 2. 解析上游响应 JSON 并在失败时脱敏映射为 404 / 400 / 502 错误
  const rawText = await res.text();
  let parsed: Record<string, unknown> = {};
  if (rawText.trim().length > 0) {
    try { parsed = recordUtils.toPlainObject(JSON.parse(rawText) as unknown); }
    catch { throw httpCore.createRouteError({ statusCode: 502, message: '上游 VGR 服务返回了无效响应格式' }); }
  }
  if (!res.ok || parsed.ok === false) {
    const rawErr = recordUtils.readStringField({ record: parsed, keys: ['error'] });
    const safeErr = sanitizeVgrText(rawErr, gateway.secrets);
    if (routePath.startsWith('/passages/') && (res.status === 404 || rawErr.includes('no rows'))) {
      throw httpCore.createRouteError({ statusCode: 404, message: '记忆片段不存在' });
    }
    if (safeErr.includes('必须带 customer') || safeErr.includes('一次最多')) {
      throw httpCore.createRouteError({ statusCode: 400, message: safeErr });
    }
    throw httpCore.createRouteError({
      statusCode: 502,
      message: safeErr.length > 0 ? safeErr : `上游 VGR 服务请求失败（HTTP ${String(res.status)}）`,
    });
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
  let embDim = 0;
  if (typeof embIn.dim === 'number' && Number.isFinite(embIn.dim)) embDim = embIn.dim;
  const embedding: Record<string, unknown> = {
    ready: embIn.ready === true,
    model: recordUtils.readStringField({ record: embIn, keys: ['model'] }),
    dim: embDim,
  };
  const embErr = recordUtils.readStringField({ record: embIn, keys: ['error'] });
  if (embErr.length > 0) embedding.error = sanitizeVgrText(embErr, secrets);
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
  if (!Number.isInteger(numVal) || numVal <= 0) {
    throw httpCore.createRouteError({ statusCode: 400, message: `参数 ${label} 必须为正整数` });
  }
  return Math.min(numVal, maxVal);
}

/** 归一化单条入库文档对象。 */
function normalizeSingleIngestDoc(
  rawDoc: Record<string, unknown>, now: number, index: number, total: number,
): Record<string, unknown> {
  const rawText = rawDoc.text;
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 text 必须为非空字符串' });
  }
  if (rawText.length > MAX_TEXT_LENGTH) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 text 长度超出上限' });
  }
  const scope = recordUtils.readStringField({ record: rawDoc, keys: ['scope'] }) || 'knowledge';
  if (!VALID_INGEST_SCOPES.has(scope)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 scope 仅支持 knowledge 或 history' });
  }
  let source = recordUtils.readStringField({ record: rawDoc, keys: ['source'] });
  if (source.length === 0) {
    if (total > 1) source = `api:${String(now)}-${String(index + 1)}`;
    else source = `api:${String(now)}`;
  }
  const title = recordUtils.readStringField({ record: rawDoc, keys: ['title'] })
    || rawText.trim().replace(/\s+/gu, ' ').slice(0, AUTO_TITLE_MAX_CHARS);
  const nonNeg = (v: unknown, fb: number): number => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
    return fb;
  };
  const doc: Record<string, unknown> = {
    source, scope, title, text: rawText,
    bot: recordUtils.readStringField({ record: rawDoc, keys: ['bot'] }),
    customer: recordUtils.readStringField({ record: rawDoc, keys: ['customer'] }),
    session: recordUtils.readStringField({ record: rawDoc, keys: ['session'] }),
    at: nonNeg(rawDoc.at, now), start: nonNeg(rawDoc.start, 0), end: nonNeg(rawDoc.end, rawText.length),
  };
  if (typeof rawDoc.graph === 'boolean') doc.graph = rawDoc.graph;
  return doc;
}

/** 解析并归一化 `/vgr/api/ingest` 入参。 */
function normalizeIngestDocs(rawBody: unknown): Record<string, unknown>[] {
  if (!recordUtils.isPlainObject(rawBody)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
  }
  const now = Date.now();
  if (rawBody.docs === undefined) return [normalizeSingleIngestDoc(rawBody, now, 0, 1)];
  const docsArr = rawBody.docs;
  if (!Array.isArray(docsArr) || docsArr.length === 0 || docsArr.length > MAX_INGEST_DOCS) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 docs 必须为 1~200 条非空数组' });
  }
  return docsArr.map((item, idx) => {
    if (!recordUtils.isPlainObject(item)) {
      throw httpCore.createRouteError({ statusCode: 400, message: '参数 docs 元素必须为对象' });
    }
    return normalizeSingleIngestDoc(item, now, idx, docsArr.length);
  });
}

/** 校验并构造 `/vgr/api/search` 请求体。 */
function buildSearchRequestBody(rawBody: unknown): Record<string, unknown> {
  if (!recordUtils.isPlainObject(rawBody)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
  }
  const query = httpCore.readOptionalBodyString({
    body: rawBody, keys: ['query'], label: 'query', trimNonEmpty: true, maxLength: 4000,
  });
  if (query === undefined) throw httpCore.createRouteError({ statusCode: 400, message: '参数 query 不能为空' });
  const customer = httpCore.readOptionalBodyString({
    body: rawBody, keys: ['customer'], label: 'customer', trimNonEmpty: true, maxLength: 256,
  });
  let scope = httpCore.readOptionalBodyString({
    body: rawBody, keys: ['scope'], label: 'scope', trimNonEmpty: true, maxLength: 32,
  });
  if (scope === undefined) scope = customer !== undefined ? 'all' : 'knowledge';
  if (!VALID_SEARCH_SCOPES.has(scope)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 scope 仅支持 all / knowledge / history' });
  }
  const mode = httpCore.readOptionalBodyString({
    body: rawBody, keys: ['mode'], label: 'mode', trimNonEmpty: true, maxLength: 32,
  }) ?? 'hybrid';
  if (!VALID_SEARCH_MODES.has(mode)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 mode 仅支持 fast / hybrid / graph' });
  }
  const out: Record<string, unknown> = {
    query, scope, mode, limit: resolveBoundedPosInt(rawBody.limit, 'limit', 8, 50),
  };
  if (customer !== undefined) out.customer = customer;
  const bot = httpCore.readOptionalBodyString({
    body: rawBody, keys: ['bot'], label: 'bot', trimNonEmpty: true, maxLength: 128,
  });
  if (bot !== undefined) out.bot = bot;
  const rerank = httpCore.readOptionalBoolean({ body: rawBody, key: 'rerank' });
  if (rerank !== undefined) out.rerank = rerank;
  const asOf = vgrMemorySync.parseAsOfMs(rawBody.asOf ?? rawBody.as_of);
  if (asOf !== undefined) out.asOf = asOf;
  const includeExpired = httpCore.readOptionalBoolean({ body: rawBody, key: 'includeExpired' });
  if (includeExpired !== undefined) out.includeExpired = includeExpired;
  return out;
}

/** 校验并构造 `/vgr/api/relations/supersede` 或 `/vgr/api/relations/invalidate` 请求体。 */
function buildTemporalRelationBody(rawBody: unknown, requireNewObj: boolean): Record<string, unknown> {
  if (!recordUtils.isPlainObject(rawBody)) {
    throw httpCore.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
  }
  const subj = httpCore.readOptionalBodyString({ body: rawBody, keys: ['subj', 'subject'], label: 'subj', trimNonEmpty: true, maxLength: 256 });
  const pred = httpCore.readOptionalBodyString({ body: rawBody, keys: ['pred', 'predicate'], label: 'pred', trimNonEmpty: true, maxLength: 256 });
  if (subj === undefined || pred === undefined) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 subj 与 pred 均不能为空' });
  }
  let space = httpCore.readOptionalBodyString({ body: rawBody, keys: ['space'], label: 'space', trimNonEmpty: true, maxLength: 256 });
  if (space === undefined) {
    const scope = httpCore.readOptionalBodyString({ body: rawBody, keys: ['scope'], label: 'scope', trimNonEmpty: true, maxLength: 32 }) ?? 'history';
    const customer = httpCore.readOptionalBodyString({ body: rawBody, keys: ['customer'], label: 'customer', trimNonEmpty: true, maxLength: 256 }) ?? '';
    const bot = httpCore.readOptionalBodyString({ body: rawBody, keys: ['bot'], label: 'bot', trimNonEmpty: true, maxLength: 128 }) ?? '';
    space = scope === 'knowledge' ? `k:${bot}` : (customer.length > 0 ? `h:${customer}` : '');
  }
  if (space.length === 0) throw httpCore.createRouteError({ statusCode: 400, message: '必须提供 space 或 customer/scope' });

  const out: Record<string, unknown> = { space, subj, pred };
  if (requireNewObj) {
    const newObj = httpCore.readOptionalBodyString({ body: rawBody, keys: ['newObj', 'new_obj', 'object'], label: 'newObj', trimNonEmpty: true, maxLength: 256 });
    if (newObj === undefined) throw httpCore.createRouteError({ statusCode: 400, message: '参数 newObj 不能为空' });
    out.newObj = newObj;
    const oldObj = httpCore.readOptionalBodyString({ body: rawBody, keys: ['oldObj', 'old_obj'], label: 'oldObj', trimNonEmpty: true, maxLength: 256 });
    if (oldObj !== undefined) out.oldObj = oldObj;
    const at = vgrMemorySync.parseAsOfMs(rawBody.at);
    if (at !== undefined) out.at = at;
    const rawDocId = rawBody.docId ?? rawBody.doc_id;
    if (typeof rawDocId === 'number' && Number.isInteger(rawDocId) && rawDocId > 0) out.docId = rawDocId;
  } else {
    const obj = httpCore.readOptionalBodyString({ body: rawBody, keys: ['obj', 'object'], label: 'obj', trimNonEmpty: true, maxLength: 256 });
    if (obj !== undefined) out.obj = obj;
    const endedAt = vgrMemorySync.parseAsOfMs(rawBody.endedAt ?? rawBody.ended_at);
    if (endedAt !== undefined) out.endedAt = endedAt;
  }
  return out;
}

//==========================================================
//  2. 只读 VGR SQLite（memory.db）查询辅助
//==========================================================

/** 从配置快照解析 VGR memory.db 磁盘路径（不对外暴露）。 */
export function resolveVgrDbPath(bus: Bus): string {
  const config = bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照解析 VGR 数据目录位置',
  });
  const vgrRec = recordUtils.toPlainObject(config.raw.vgr);
  const rawDataDir = recordUtils.readStringField({ record: vgrRec, keys: ['data_dir', 'dataDir'] });
  if (rawDataDir.length === 0) return '';
  let baseDir = rawDataDir;
  if (!path.isAbsolute(rawDataDir)) {
    const dataRoot = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'root', reason: '解析相对 VGR 数据目录路径' });
    baseDir = path.resolve(dataRoot, rawDataDir);
  }
  for (const cand of [path.join(baseDir, 'data', 'memory', 'memory.db'), path.join(baseDir, 'memory.db')]) {
    try { if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand; } catch { continue; }
  }
  return '';
}

/** 安全执行只读 SQLite 查询并返回对象数组。 */
function runReadonlyQuery(
  db: sqlite.Database, sql: string, params: readonly sqlite.SQLQueryBindings[],
): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  try { return stmt.all(...params).map((row) => recordUtils.toPlainObject(row)); }
  finally { stmt.finalize(); }
}

/** 读取只读行字符串/数值列。 */
function colText(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  return '';
}

/** 读取只读行有限数值列。 */
function colNum(row: Record<string, unknown>, key: string): number {
  const v = row[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  return 0;
}

/** 检查只读 SQLite 库中指定表名列表是否全部存在。 */
function hasAllTables(db: sqlite.Database, tableNames: readonly string[]): boolean {
  const existing = new Set(
    runReadonlyQuery(db, "SELECT name FROM sqlite_master WHERE type = 'table'", []).map((r) => colText(r, 'name')),
  );
  return tableNames.every((name) => existing.has(name));
}

/** 只读查询最近入库的 VGR 文档片段摘要清单。 */
function queryVgrDocs(dbPath: string, limit: number, customer: string, scope: string): Record<string, unknown>[] {
  if (dbPath.length === 0 || !fs.existsSync(dbPath)) return [];
  const db = new sqlite.Database(dbPath, { readonly: true });
  try {
    if (!hasAllTables(db, ['docs'])) return [];
    const conds: string[] = [];
    const params: sqlite.SQLQueryBindings[] = [];
    if (customer.length > 0) { conds.push('customer = ?'); params.push(customer); }
    if (scope === 'knowledge' || scope === 'history') { conds.push('scope = ?'); params.push(scope); }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(limit);
    const sql = [
      'SELECT id, source, scope, bot, customer, title, substr(text, 1, 240) AS preview_raw,',
      `at, graph, CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END AS has_vec FROM docs ${whereSql}`,
      'ORDER BY at DESC, id DESC LIMIT ?',
    ].join(' ');
    return runReadonlyQuery(db, sql, params).map((row) => ({
      id: colNum(row, 'id'), source: colText(row, 'source'), scope: colText(row, 'scope'),
      bot: colText(row, 'bot'), customer: colText(row, 'customer'), title: colText(row, 'title'),
      preview: recordUtils.clipSingleLine({ text: colText(row, 'preview_raw'), maxChars: DOC_PREVIEW_MAX_CHARS }),
      at: colNum(row, 'at'), graph: colNum(row, 'graph'), hasVec: colNum(row, 'has_vec') === 1,
    }));
  } finally {
    db.close();
  }
}

/** 只读读取 VGR 知识图谱实体节点与关系三元组（默认过滤已过期关系，传 includeExpired=true 返回全量）。 */
function queryVgrGraph(dbPath: string, space: string, limit: number, includeExpired = false): {
  readonly spaces: string[];                                          /** 空间清单 */
  readonly nodes: Record<string, unknown>[];                          /** 实体节点数组 */
  readonly edges: Record<string, unknown>[];                          /** 关系边数组 */
} {
  if (dbPath.length === 0 || !fs.existsSync(dbPath)) return { spaces: [], nodes: [], edges: [] };
  const db = new sqlite.Database(dbPath, { readonly: true });
  try {
    // 1. 校验核心表存在并探测是否含时序有效期列，查询空间列表、关系与实体
    if (!hasAllTables(db, ['entities', 'relations'])) return { spaces: [], nodes: [], edges: [] };
    const relCols = new Set(runReadonlyQuery(db, 'PRAGMA table_info(relations)', []).map((r) => colText(r, 'name')));
    const hasTemporal = relCols.has('valid_to') && relCols.has('valid_from');
    const spaces = runReadonlyQuery(
      db, 'SELECT space FROM entities UNION SELECT space FROM relations ORDER BY space ASC', [],
    ).map((r) => colText(r, 'space')).filter((s) => s.length > 0);
    const conds: string[] = [];
    const spaceParams: sqlite.SQLQueryBindings[] = [];
    if (space.length > 0) { conds.push('space = ?'); spaceParams.push(space); }
    if (hasTemporal && !includeExpired) conds.push('valid_to IS NULL');
    const relWhere = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const entWhere = space.length > 0 ? 'WHERE space = ?' : '';
    const temporalCols = hasTemporal ? ', pred, valid_from, valid_to, superseded_by' : '';
    const relSql = `SELECT id, space, text, subj, obj${temporalCols} FROM relations ${relWhere} ORDER BY id DESC LIMIT ?`;
    const entSql = `SELECT id, space, name FROM entities ${entWhere} ORDER BY id DESC`;
    const relRows = runReadonlyQuery(db, relSql, [...spaceParams, limit]);
    const entRows = runReadonlyQuery(db, entSql, spaceParams);


    // 2. 构建实体索引、过滤有效关系边并统计每个节点的连接度数
    const entityById = new Map<number, {
      readonly id: number;       /** 实体 ID */
      readonly name: string;     /** 实体名称 */
      readonly space: string;    /** 所属空间 */
    }>();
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
        const pred = colText(row, 'pred');
        if (pred.length > 0) edge.pred = pred;
        edge.validFrom = colNum(row, 'valid_from');
        if (row.valid_to !== null && row.valid_to !== undefined) edge.validTo = colNum(row, 'valid_to');
        if (row.superseded_by !== null && row.superseded_by !== undefined) edge.supersededBy = colNum(row, 'superseded_by');
      }
      edges.push(edge);
      degreeMap.set(source, (degreeMap.get(source) ?? 0) + 1);
      degreeMap.set(target, (degreeMap.get(target) ?? 0) + 1);
    }


    // 3. 合并关系端点与孤立实体（受 limit 上限约束）并按度数降序输出
    const pickedIds = new Set<number>();
    for (const edge of edges) { pickedIds.add(edge.source); pickedIds.add(edge.target); }
    for (const entityId of entityById.keys()) { if (pickedIds.size >= limit) break; pickedIds.add(entityId); }
    const nodes = [...pickedIds]
      .map((id) => entityById.get(id))
      .filter((info): info is NonNullable<typeof info> => info !== undefined)
      .map((info) => ({ id: info.id, name: info.name, space: info.space, degree: degreeMap.get(info.id) ?? 0 }))
      .sort((a, b) => (b.degree !== a.degree ? b.degree - a.degree : b.id - a.id));
    return { spaces, nodes, edges };
  } finally {
    db.close();
  }
}

//==========================================================
//  3. VGR 独立界面与 9 条受鉴权开放 API 路由注册
//==========================================================

/** 注册 VGR 本地记忆库公网网关全套界面路由、CORS 支持与 9 条受鉴权开放 API。 */
export function registerVgrRoutes(deps: {
  readonly app: FastifyInstance;                                      /** Fastify 实例 */
  readonly bus: Bus;                                                  /** 强类型总线门面 */
}): void {
  // 1. 构造统一鉴权与脱敏错误处理包装器 guard
  const { app, bus } = deps;
  const guard = (
    handler: (req: FastifyRequest, gateway: VgrGatewayConfig) => Promise<Record<string, unknown>>,
  ) => async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    let secrets: readonly string[] = [];
    try {
      assertVgrAuthorized({ bus, req });
      const gateway = readVgrGatewayConfig(bus);
      secrets = gateway.secrets;
      if (!gateway.enabled) { await reply.code(503).send({ ok: false, error: 'VGR 记忆库网关已禁用' }); return; }
      const body = await handler(req, gateway);
      await reply.code(200).send(body);
    } catch (err) {
      const status = httpCore.readErrorStatusCode(err);
      if (status === 401) { await reply.code(401).send({ ok: false, error: '未授权的 VGR 访问请求' }); return; }
      const safeMsg = sanitizeVgrText(recordUtils.getErrorMessage(err), secrets);
      const isKnown = status === 400 || status === 404 || status === 502 || status === 503;
      const errCode = isKnown ? status : 500;
      const errText = isKnown ? safeMsg : 'VGR 网关内部处理失败，请稍后重试';
      await reply.code(errCode).send({ ok: false, error: errText });
    }
  };


  // 2. 挂载 VGR API CORS 响应头、预检请求与静态前端页面路由
  app.addHook('onSend', async (req, reply, payload) => {
    const pathname = (req.url.split('?')[0] ?? '');
    if (pathname === '/vgr/api' || pathname.startsWith('/vgr/api/')) applyVgrCorsHeaders(reply);
    return payload;
  });
  app.options('/vgr/api/*', async (_req, reply) => { applyVgrCorsHeaders(reply); await reply.code(204).send(); });
  app.get('/vgr', async (_req, reply) => { await reply.redirect('/vgr/', 302); });
  const serveHtml = async (reply: FastifyReply): Promise<void> => {
    void reply.header('content-type', 'text/html; charset=utf-8');
    void reply.header('cache-control', 'no-cache');
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(vgrPageHtml);
  };
  app.get('/vgr/', async (_req, reply) => serveHtml(reply));
  app.get('/vgr/index.html', async (_req, reply) => serveHtml(reply));


  // 3. 注册 9 条受鉴权的 VGR 记忆库代理与本地只读查询 API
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
  app.post('/vgr/api/search', guard(async (req, gw) => {
    const upstream = await callVgrUpstream(gw, 'POST', '/search', buildSearchRequestBody(req.body));
    return { ...upstream, ok: true };
  }));
  app.post('/vgr/api/remove', guard(async (req, gw) => {
    if (!recordUtils.isPlainObject(req.body)) {
      throw httpCore.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
    }
    const source = httpCore.readOptionalBodyString({
      body: req.body, keys: ['source'], label: 'source', trimNonEmpty: true, maxLength: 512,
    });
    if (source === undefined) throw httpCore.createRouteError({ statusCode: 400, message: '参数 source 不能为空' });
    const upstream = await callVgrUpstream(gw, 'POST', '/remove', { source });
    return { ...upstream, ok: true };
  }));
  app.post('/vgr/api/embed', guard(async (req, gw) => {
    if (!recordUtils.isPlainObject(req.body) || !Array.isArray(req.body.texts)) {
      throw httpCore.createRouteError({ statusCode: 400, message: '参数 texts 必须为字符串数组' });
    }
    if (req.body.texts.length === 0 || req.body.texts.length > MAX_EMBED_TEXTS) {
      throw httpCore.createRouteError({ statusCode: 400, message: '参数 texts 数量需在 1 到 32 条之间' });
    }
    const texts: string[] = [];
    for (const item of req.body.texts) {
      if (typeof item !== 'string') {
        throw httpCore.createRouteError({ statusCode: 400, message: '参数 texts 元素必须为字符串' });
      }
      texts.push(item);
    }
    const upstream = await callVgrUpstream(gw, 'POST', '/embed', { texts });
    return { ...upstream, ok: true };
  }));
  app.get('/vgr/api/passages/:id', guard(async (req, gw) => {
    const rawId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (!POSITIVE_INT_RE.test(rawId)) {
      throw httpCore.createRouteError({ statusCode: 400, message: '参数 id 必须为正整数' });
    }
    const upstream = await callVgrUpstream(gw, 'GET', `/passages/${rawId}`);
    return { ...upstream, ok: true };
  }));
  app.post('/vgr/api/graph/retry', guard(async (_req, gw) => {
    const upstream = await callVgrUpstream(gw, 'POST', '/graph/retry', {});
    return { ...upstream, ok: true };
  }));
  app.post('/vgr/api/relations/supersede', guard(async (req, gw) => {
    const upstream = await callVgrUpstream(gw, 'POST', '/relations/supersede', buildTemporalRelationBody(req.body, true));
    return { ...upstream, ok: true };
  }));
  app.post('/vgr/api/relations/invalidate', guard(async (req, gw) => {
    const upstream = await callVgrUpstream(gw, 'POST', '/relations/invalidate', buildTemporalRelationBody(req.body, false));
    return { ...upstream, ok: true };
  }));
  app.get('/vgr/api/docs', guard(async (req) => {
    const q = recordUtils.toPlainObject(req.query);
    const rawLimit = httpCore.readScalarQueryString({ query: q, key: 'limit', maxLength: 16 });
    const limit = resolveBoundedPosInt(rawLimit, 'limit', 50, MAX_DOCS_LIMIT);
    const customer = (httpCore.readScalarQueryString({ query: q, key: 'customer', maxLength: 256 }) ?? '').trim();
    const scope = (httpCore.readScalarQueryString({ query: q, key: 'scope', maxLength: 32 }) ?? '').trim();
    if (scope.length > 0 && !VALID_SEARCH_SCOPES.has(scope)) {
      throw httpCore.createRouteError({ statusCode: 400, message: '查询参数 scope 仅支持 all / knowledge / history' });
    }
    return { ok: true, items: queryVgrDocs(resolveVgrDbPath(bus), limit, customer, scope) };
  }));
  app.get('/vgr/api/graph', guard(async (req) => {
    const q = recordUtils.toPlainObject(req.query);
    const rawLimit = httpCore.readScalarQueryString({ query: q, key: 'limit', maxLength: 16 });
    const limit = resolveBoundedPosInt(rawLimit, 'limit', 120, MAX_GRAPH_LIMIT);
    const space = (httpCore.readScalarQueryString({ query: q, key: 'space', maxLength: 256 }) ?? '').trim();
    const rawExpired = (httpCore.readScalarQueryString({ query: q, key: 'includeExpired', maxLength: 16 }) ?? '').trim().toLowerCase();
    const includeExpired = rawExpired === 'true' || rawExpired === '1';
    const res = queryVgrGraph(resolveVgrDbPath(bus), space, limit, includeExpired);
    return { ok: true, spaces: res.spaces, nodes: res.nodes, edges: res.edges };
  }));
}
