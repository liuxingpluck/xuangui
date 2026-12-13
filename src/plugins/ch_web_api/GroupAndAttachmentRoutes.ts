/**
 * 积木 AI HTTP 渠道多 AI 群聊广播路由与全站附件托管路由（归属 `ch_web_api` 插件目录）：
 * 1. 多 AI 群聊（`/api/groups*` 与 `/api/chat/events` SSE）：群聊 CRUD、双轨扇出（本机模型 / 长轮询 / Webhook）与多轮互聊；
 * 2. 全站附件托管（`/api/attachments*`）：100 MiB Base64 原子落盘、SVG/HTML 强制下载、PathGuard 边界与 `?token=` 鉴权；
 * 3. 核心导出：`registerGroupAndAttachmentRoutes`（返回 `handleRelayGroupReply` 供中继路由联动回写）。
 * 上游调用方：`ch_web_api/Index.ts`、`ch_web_api/RelayRoutes.ts`；
 * 下游依赖：`HttpCore.ts`、`RelayRoutes.ts`、`utils/BoardAndRoomUtils.ts`、`utils/PathGuard.ts`。
 */
import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import type * as http from 'node:http';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import * as channelPathUtils from '../../utils/BoardAndRoomUtils.ts';
import * as focusBoardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as groupRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docTextUtils from '../../utils/DocTextUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import * as relayRoutes from './RelayRoutes.ts';

//==========================================================
//  1. 群聊上下文常量与附件安全辅助函数
//==========================================================

/** 群消息广播时携带的最近历史发言条数上限。 */
const RECENT_CONTEXT_LIMIT = 8;
/** 全站附件上传单文件字节硬上限（100 MiB）。 */
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** 清洗后展示与存储文件名的最大字符长度。 */
const MAX_FILE_NAME_LENGTH = 120;
/** 站内附件编号 `att_YYYYMMDD_<12位hex>` 校验正则。 */
const ATTACHMENT_ID_RE = /^att_(\d{8})_([a-f0-9]{12})$/u;
/** 允许作为磁盘扩展名的安全格式正则。 */
const SAFE_STORAGE_EXT_RE = /^\.[a-z0-9]{1,16}$/u;
/** 安全 MIME 类型头正则（拦截换行注入与畸形头）。 */
const SAFE_MIME_RE = new RegExp(
  '^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:;\\s*charset=[a-z0-9_-]+)?$', 'iu',
);

/** 允许默认 inline 预览的安全非脚本 MIME 集合（显式排除 SVG 与 HTML）。 */
const INLINE_SAFE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
  'image/x-icon', 'image/tiff', 'application/pdf', 'text/plain', 'text/markdown',
  'text/csv', 'application/json',
]);

/** 常见图片 MIME 类型集合与扩展名到 MIME 映射表。 */
const IMAGE_MIME_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
  'image/bmp', 'image/avif', 'image/x-icon', 'image/tiff',
]);
const EXT_TO_MIME_MAP = new Map<string, string>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.svg', 'image/svg+xml'], ['.bmp', 'image/bmp'], ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'], ['.tif', 'image/tiff'], ['.tiff', 'image/tiff'], ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain'], ['.log', 'text/plain'], ['.md', 'text/markdown'], ['.csv', 'text/csv'],
  ['.json', 'application/json'], ['.xml', 'application/xml'], ['.yaml', 'application/yaml'],
  ['.yml', 'application/yaml'], ['.zip', 'application/zip'], ['.gz', 'application/gzip'],
  ['.tar', 'application/x-tar'], ['.7z', 'application/x-7z-compressed'], ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'], ['.m4a', 'audio/mp4'], ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'], ['.mov', 'video/quicktime'], ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]);

/** 读取指定群聊最近若干条历史发言作为上下文摘要。 */
function readRecentGroupMessages(
  bus: Bus, groupId: string,
): readonly { readonly role: string; readonly sender: string; readonly text: string }[] {
  try {
    const rows = bus.CallFn({
      from: 'ch_web_api', plugin: 'store', fn: 'queryAll',
      args: [{
        sql: 'SELECT role, sender, content FROM bot_messages WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?',
        params: [groupId, RECENT_CONTEXT_LIMIT],
      }],
      reason: '读取多 AI 群聊最近几条发言作为广播上下文',
    });
    return [...rows].reverse().map((r) => ({
      role: typeof r.role === 'string' && r.role.length > 0 ? r.role : 'assistant',
      sender: typeof r.sender === 'string' && r.sender.length > 0 ? r.sender : 'user',
      text: (typeof r.content === 'string' ? r.content : '').slice(0, 600),
    }));
  } catch {
    return [];
  }
}

/** 清洗上传附件文件名并限制最大长度。 */
function sanitizeAttachmentFileName(rawName: string): string {
  let noCtrl = '';
  for (const ch of rawName) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) noCtrl += ch;
  }
  const segments = noCtrl.trim().split(/[/\\]+/u).filter((p) => p.length > 0 && p !== '.' && p !== '..');
  const baseName = segments.length > 0 ? (segments[segments.length - 1] ?? '') : '';
  const normalized = baseName
    .replace(/\s+/gu, '_')
    .replace(/[^\p{Script=Han}A-Za-z0-9._-]/gu, '')
    .replace(/\.{2,}/gu, '.')
    .replace(/^\.+/u, '');
  if (normalized.length === 0) return 'attachment.bin';
  if (normalized.length <= MAX_FILE_NAME_LENGTH) return normalized;
  const dotIdx = normalized.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = normalized.slice(dotIdx);
    if (SAFE_STORAGE_EXT_RE.test(ext) && ext.length < MAX_FILE_NAME_LENGTH) {
      return `${normalized.slice(0, MAX_FILE_NAME_LENGTH - ext.length)}${ext}`;
    }
  }
  return normalized.slice(0, MAX_FILE_NAME_LENGTH);
}

/** 从清洗后的安全文件名提取磁盘存储扩展名（无合法扩展名时回退 .bin）。 */
function resolveStorageExt(cleanFileName: string): string {
  const ext = path.posix.extname(cleanFileName).toLowerCase();
  return SAFE_STORAGE_EXT_RE.test(ext) ? ext : '.bin';
}

/** 综合显式 mimeType、DataURL 头部类型、扩展名与魔数，推断最终安全 MIME 类型与 isImage 标记。 */
function resolveAttachmentMime(
  explicitMime: string | undefined, dataUrlMime: string, storageExt: string, buffer: Buffer,
): { readonly mimeType: string; readonly isImage: boolean } {
  let mimeType = '';
  if (explicitMime !== undefined) {
    const clean = explicitMime.replace(/[\r\n]+/gu, '').trim().toLowerCase();
    if (clean.length > 0 && clean !== 'application/octet-stream' && SAFE_MIME_RE.test(clean)) mimeType = clean;
  }
  const validDataUrlMime = dataUrlMime.length > 0
    && dataUrlMime !== 'application/octet-stream' && SAFE_MIME_RE.test(dataUrlMime);
  if (mimeType.length === 0 && validDataUrlMime) {
    mimeType = dataUrlMime;
  }
  if (mimeType.length === 0) mimeType = EXT_TO_MIME_MAP.get(storageExt) ?? '';
  if (mimeType.length === 0) {
    const headHex = buffer.subarray(0, 12).toString('hex');
    const headAscii = buffer.subarray(0, 12).toString('ascii');
    if (headHex.startsWith('89504e470d0a1a0a')) mimeType = 'image/png';
    else if (headHex.startsWith('ffd8ff')) mimeType = 'image/jpeg';
    else if (headAscii.startsWith('GIF87a') || headAscii.startsWith('GIF89a')) mimeType = 'image/gif';
    else if (headAscii.startsWith('RIFF') && headAscii.slice(8, 12) === 'WEBP') mimeType = 'image/webp';
    else if (headAscii.startsWith('%PDF-')) mimeType = 'application/pdf';
  }
  if (mimeType.length === 0) mimeType = 'application/octet-stream';
  const baseMime = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  return { mimeType, isImage: IMAGE_MIME_TYPES.has(baseMime) || baseMime.startsWith('image/') };
}

/** 解析并校验 Base64 上传载荷（自动剥离 DataURL 前缀并拦截空数据或超 100 MiB 载荷）。 */
function parseBase64AttachmentPayload(
  rawDataBase64: unknown,
): { readonly buffer: Buffer; readonly dataUrlMime: string } {
  if (typeof rawDataBase64 !== 'string') {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 dataBase64 必须为非空字符串' });
  }
  let dataUrlMime = '';
  let base64Body = rawDataBase64.trim();
  if (base64Body.toLowerCase().startsWith('data:')) {
    const dataMatch = /^data:([^;,]*)(?:;[^,]*)*;base64,([\s\S]*)$/iu.exec(base64Body);
    if (dataMatch === null) {
      throw httpCore.createRouteError({ statusCode: 400, message: 'dataBase64 前缀格式非法，仅支持 base64 编码' });
    }
    dataUrlMime = (dataMatch[1] ?? '').trim().toLowerCase();
    base64Body = dataMatch[2] ?? '';
  }
  const compact = base64Body.replace(/\s+/gu, '');
  if (compact.length === 0) throw httpCore.createRouteError({ statusCode: 400, message: '附件数据不能为空' });
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(compact) || compact.length % 4 === 1) {
    throw httpCore.createRouteError({ statusCode: 400, message: '参数 dataBase64 不是有效的 Base64 编码' });
  }
  if (compact.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4) {
    throw httpCore.createRouteError({ statusCode: 413, message: '附件大小超过 100 MiB 上限' });
  }
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length === 0) throw httpCore.createRouteError({ statusCode: 400, message: '附件数据不能为空' });
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw httpCore.createRouteError({ statusCode: 413, message: '附件大小超过 100 MiB 上限' });
  }
  return { buffer, dataUrlMime };
}

/** 同目录临时文件原子写入附件内容。 */
async function writeAttachmentAtomic(targetPath: string, content: Buffer | string): Promise<void> {
  const dirPath = path.dirname(targetPath);
  await fsp.mkdir(dirPath, { recursive: true });
  const tempPath = path.join(dirPath, `.tmp-jimu-${String(process.pid)}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fsp.writeFile(tempPath, content);
    await fsp.rename(tempPath, targetPath);
  } catch (err) {
    try { await fsp.unlink(tempPath); } catch { /* 忽略清理临时文件失败 */ }
    throw err;
  }
}

/** 校验附件 ID 格式并解析其在 channels/<ch_bot_*|ws_*>/YYYY-MM-DD/attachments/ 的安全边界路径。 */
function resolveAttachmentPathBounds(bus: Bus, rawId: string, botId?: string, workspaceId?: string) {
  const match = ATTACHMENT_ID_RE.exec(rawId);
  if (match === null || match[1] === undefined) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的附件编号' });
  }
  const dp = match[1];
  const dayFolder = `${dp.slice(0, 4)}-${dp.slice(4, 6)}-${dp.slice(6, 8)}`;
  const safeWs = workspaceId ? channelPathUtils.sanitizeChannelSegment(workspaceId) : '';
  const safeBot = channelPathUtils.sanitizeChannelSegment(botId || 'default') || 'default';
  const chFolder = safeWs.length > 0 ? `ws_${safeWs}` : `ch_bot_${safeBot}`;
  const attachmentsRoot = bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '定位 channels 统一附件托管根目录',
  });
  const dayDir = path.resolve(attachmentsRoot, chFolder, dayFolder, 'attachments');
  const metaPath = path.resolve(dayDir, `${rawId}.meta.json`);
  if (!pathGuard.严格位于目录内({ rootPath: attachmentsRoot, targetPath: metaPath, allowRoot: false })) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的附件编号' });
  }
  return { id: rawId, dayFolder, dayDir, metaPath, attachmentsRoot };
}

/**
 * 在 `channels/ch_bot_*` 或 `ws_*` 当日目录中查找附件元数据与实体文件，并经 `realpath` 复核未越界。
 * 调用方：`GET /api/attachments/:id`、`DELETE /api/attachments/:id`。
 */
async function findStoredAttachment(paths: ReturnType<typeof resolveAttachmentPathBounds>): Promise<{
  readonly fileName: string;                                          /** 展示文件名 */
  readonly mimeType: string;                                          /** MIME 类型 */
  readonly entityPath: string;                                        /** 实体真实路径 */
  readonly metaPath: string;                                          /** 元数据真实路径 */
} | undefined> {
  // 1. 优先直接读取推定元数据路径；未命中时按当日目录回溯各渠道/工作区文件夹
  let activeDayDir = paths.dayDir;
  let rawMetaText = await fsp.readFile(paths.metaPath, 'utf8').catch(() => '');
  if (rawMetaText.length === 0) {
    const entries = await fsp.readdir(paths.attachmentsRoot, { withFileTypes: true }).catch(() => []);
    const chDirs = entries.filter((ch) => (
      ch.isDirectory() && (ch.name.startsWith('ch_bot_') || ch.name.startsWith('ws_'))
    ));
    for (const ch of chDirs) {
      const candDir = path.resolve(paths.attachmentsRoot, ch.name, paths.dayFolder, 'attachments');
      const loaded = await fsp.readFile(path.resolve(candDir, `${paths.id}.meta.json`), 'utf8').catch(() => '');
      if (loaded.length === 0) continue;
      rawMetaText = loaded;
      activeDayDir = candDir;
      break;
    }
  }
  if (rawMetaText.length === 0) return undefined;


  // 2. 解析元数据并定位对应实体文件（优先按扩展名直达，缺省回退前缀扫描）
  const metaObj = recordUtils.toPlainObject(JSON.parse(rawMetaText) as unknown);
  const fileName = recordUtils.readStringField({ record: metaObj, keys: ['fileName'] }) || 'attachment.bin';
  const mimeType = recordUtils.readStringField({ record: metaObj, keys: ['mimeType'] }) || 'application/octet-stream';
  const preferredPath = path.resolve(activeDayDir, `${paths.id}${resolveStorageExt(fileName)}`);
  let entityPath = '';
  try { if ((await fsp.stat(preferredPath)).isFile()) entityPath = preferredPath; } catch { /* 回退目录扫描 */ }
  if (entityPath.length === 0) {
    const metaBase = `${paths.id}.meta.json`;
    const prefix = `${paths.id}.`;
    const dayEntries = await fsp.readdir(activeDayDir, { withFileTypes: true }).catch(() => []);
    const hit = dayEntries.find((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name !== metaBase);
    if (hit !== undefined) entityPath = path.resolve(activeDayDir, hit.name);
  }
  if (entityPath.length === 0) return undefined;


  // 3. 通过 realpath 二次核验实体未通过符号链接逃逸 attachmentsRoot
  try {
    const realRoot = await fsp.realpath(paths.attachmentsRoot);
    const realEntity = await fsp.realpath(entityPath);
    if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realEntity, allowRoot: false })) return undefined;
    return {
      fileName, mimeType, entityPath: realEntity,
      metaPath: path.resolve(activeDayDir, `${paths.id}.meta.json`),
    };
  } catch {
    return undefined;
  }
}

/** 核验附件读取鉴权：优先 checkHttpAuth，远端无 Authorization 头时按 ?token= 严格比对。 */
function verifyAttachmentReadAuth(bus: Bus, req: FastifyRequest): void {
  const config = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照核验附件访问鉴权边界' });
  const auth = httpCore.checkHttpAuth({ req, config });
  if (auth.verified) return;
  const hasAuthHeader = typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
  const serverCfg = recordUtils.toPlainObject(config.raw.server);
  const expectedToken = recordUtils.readStringField({ record: serverCfg, keys: ['token'] });
  const rawQueryToken = recordUtils.toPlainObject(req.query).token;
  if (
    !auth.isLocal && !hasAuthHeader && expectedToken.length > 0
    && typeof rawQueryToken === 'string' && rawQueryToken === expectedToken
  ) return;
  throw httpCore.createRouteError({ statusCode: 401, message: '未授权的远端请求' });
}

/** 渠道附件目录合法首段正则（仅允许 ch_feishu_* / ch_bot_* / ws_*）。 */
const SAFE_CHANNEL_ATT_DIR_RE = /^(?:ch_feishu_|ch_bot_|ws_)[\p{Script=Han}A-Za-z0-9._-]{1,80}$/u;
/** 渠道附件日期目录正则（YYYY-MM-DD）。 */
const SAFE_CHANNEL_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;

/** 校验并解析 `GET /api/attachments/channel` 的受控相对路径（严格隔离在 `channels/<ch>/<day>/attachments/<file>`）。 */
async function resolveSafeChannelAttachment(bus: Bus, rawPath: string): Promise<{
  readonly relPath: string;       /** 归一化相对路径 */
  readonly fileName: string;      /** 文件名 */
  readonly realEntity: string;    /** 真实磁盘绝对路径 */
  readonly size: number;          /** 文件字节数 */
}> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) throw httpCore.createRouteError({ statusCode: 400, message: '参数 path 不能为空' });
  let segments: string[];
  try {
    segments = pathGuard.校验相对路径段({ rawPath: trimmed, allowRoot: false });
  } catch {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的渠道附件路径参数' });
  }
  const normalized = segments[0] === 'channels' ? segments : ['channels', ...segments];
  const chDir = normalized[1] ?? '';
  const dayDir = normalized[2] ?? '';
  const fileName = normalized[4] ?? '';
  if (
    normalized.length !== 5
    || !SAFE_CHANNEL_ATT_DIR_RE.test(chDir)
    || !SAFE_CHANNEL_DAY_RE.test(dayDir)
    || normalized[3] !== 'attachments'
    || fileName.length === 0
    || normalized.some((s) => pathGuard.是否敏感文件名({ fileName: s }) || s.startsWith(pathGuard.TEMP_FILE_PREFIX))
  ) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的渠道附件路径参数' });
  }
  const channelsRoot = bus.CallFn({
    from: 'ch_web_api', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
    reason: '定位 channels 根目录以安全读取渠道附件',
  });
  const candidate = path.resolve(channelsRoot, chDir, dayDir, 'attachments', fileName);
  if (!pathGuard.严格位于目录内({ rootPath: channelsRoot, targetPath: candidate, allowRoot: false })) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的渠道附件路径参数' });
  }
  const stat = pathGuard.安全读取链接状态({ targetPath: candidate });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw httpCore.createRouteError({ statusCode: 404, message: 'attachment_not_found' });
  }
  const realRoot = await fsp.realpath(channelsRoot);
  const realEntity = await fsp.realpath(candidate);
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realEntity, allowRoot: false })) {
    throw httpCore.createRouteError({ statusCode: 400, message: '非法的渠道附件路径参数' });
  }
  return { relPath: normalized.join('/'), fileName, realEntity, size: stat.size };
}

/** 映射附件路由错误（零宿主机路径泄漏）。 */
function mapAttachmentError(err: unknown): { readonly statusCode: number; readonly errorText: string } {
  const status = httpCore.readErrorStatusCode(err);
  if (status === 401) return { statusCode: 401, errorText: '未授权的远端请求' };
  if (status === 400 || status === 404 || status === 413) {
    return { statusCode: status, errorText: recordUtils.getErrorMessage(err) };
  }
  return { statusCode: 500, errorText: '附件服务内部处理失败，请稍后重试' };
}

//==========================================================
//  2. 多 AI 群聊、全站聊天 SSE 与附件托管路由注册
//==========================================================

/** 注册多 AI 群聊路由、全站聊天 SSE 流及全站附件托管路由。 */
export function registerGroupAndAttachmentRoutes(deps: {
  readonly app: FastifyInstance;                                                  /** Fastify 实例 */
  readonly bus: Bus;                                                              /** 强类型总线门面 */
  readonly notifyRelayWaiters: (input: { readonly workerId: string }) => void;    /** 唤醒中继等待器 */
}): { readonly handleRelayGroupReply: relayRoutes.GroupReplyHandler } {
  const { app, bus, notifyRelayWaiters } = deps;
  const chatSseClients = new Set<http.ServerResponse>();

  const broadcastChatSse = (eventName: string, payload: unknown): void => {
    if (chatSseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...chatSseClients]) {
      if (res.writableEnded || res.destroyed) { chatSseClients.delete(res); continue; }
      try { res.write(frame); } catch { chatSseClients.delete(res); }
    }
  };
  const setMemberTyping = (
    botId: string, memberId: string, memberName: string, active: boolean, sessionId?: string,
  ): void => {
    if (active) groupRoomUtils.markChatTypingStarted({ botId, memberId, memberName, sessionId });
    else groupRoomUtils.markChatTypingCleared({ botId, memberId, memberName });
  };
  const unsubChat = groupRoomUtils.subscribeChatMessageEvents((p) => { broadcastChatSse('message_created', p); });
  const unsubTyping = groupRoomUtils.subscribeChatTypingEvents((p) => { broadcastChatSse('typing_changed', p); });
  const unsubUi = groupRoomUtils.subscribeUiControlCommands((p) => { broadcastChatSse('ui_command', p); });
  app.addHook('onClose', async () => {
    unsubChat(); unsubTyping(); unsubUi();
    for (const res of [...chatSseClients]) { try { res.end(); } catch { /* 忽略关闭异常 */ } }
    chatSseClients.clear();
  });

  // 1. 全站聊天与正在输入态零 CPU SSE 流
  app.get('/api/chat/events', (req, reply) => {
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
    try {
      rawRes.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      rawRes.write(`event: typing_snapshot\ndata: ${JSON.stringify(groupRoomUtils.readAllActiveTypersSnapshot())}\n\n`);
    } catch { return; }
    const cleanup = () => {
      chatSseClients.delete(rawRes);
      req.raw.removeListener('close', cleanup);
      rawRes.removeListener('close', cleanup);
      rawRes.removeListener('error', cleanup);
    };
    chatSseClients.add(rawRes);
    req.raw.once('close', cleanup);
    rawRes.once('close', cleanup);
    rawRes.once('error', cleanup);
  });

  type GroupRoom = NonNullable<ReturnType<typeof groupRoomUtils.normalizeGroupRoom>>;

  /** 将单条群消息向命中的各成员分派（本机模型 / 长轮询 / Webhook）。 */
  const fanOutGroupMessage = async (input: {
    readonly room: GroupRoom;             /** 目标群聊配置 */
    readonly senderName: string;          /** 当前发言人名 */
    readonly excludeMemberId?: string;    /** 需跳过的发言成员 ID */
    readonly text: string;                /** 发言正文 */
    readonly hop: number;                 /** 当前互聊轮次 */
    readonly sessionId: string;           /** 关联会话编号 */
  }): Promise<number> => {
    const targets = groupRoomUtils.resolveTargetMembers({
      room: input.room, text: input.text, excludeMemberId: input.excludeMemberId,
    });
    if (targets.length === 0) return 0;

    const recentMessages = readRecentGroupMessages(bus, input.room.id);
    const recentText = recentMessages.map((m) => `[${m.sender}]: ${m.text}`).join('\n');
    const headerLine = `【多AI群聊 · ${input.room.name} | 第 ${String(input.hop)}/${String(input.room.maxAiHops)} 轮`
      + ` | 发言人：${input.senderName}】`;
    const relayPrompt = [
      headerLine,
      input.text, '',
      recentText.length > 0 ? `--- 近期群聊记录 ---\n${recentText}` : '',
      '--- 群协作规则 ---',
      '1. 如你有新观点、执行结果或对其他 AI 的补充指导，请直接回复；',
      '2. 若无新补充请只回复 [PASS] 保持安静，避免群内刷屏；',
      '3. 如需把讨论收敛到聚焦画布，可调用 focus_set 点亮本群 1~5 张工作卡。',
    ].filter((line) => line.length > 0).join('\n');

    const configSnap = bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '群消息派发时读取最新机器人配置以统一支持本地模型/agy_cli/中继/Webhook',
    });
    let dispatched = 0;
    for (const member of targets) {
      const linkedBot = configSnap.bots.find((b) => (
        (member.botId.length > 0 && b.id === member.botId) || b.id === member.id || b.name === member.name
      ));
      let effectiveMode = member.mode;
      let effectiveWorkerId = member.workerId;
      let effectiveWebhookUrl = member.webhookUrl;
      let effectiveWebhookProxy = member.webhookProxy;
      let effectiveWebhookToken = member.webhookToken;
      if (linkedBot !== undefined) {
        const botRelay = typeof linkedBot.relayWorker === 'string' ? linkedBot.relayWorker.trim() : '';
        let extRelay = '';
        if (linkedBot.model.startsWith('external/')) {
          extRelay = linkedBot.model.slice('external/'.length).trim();
        }
        const enabledHook = (linkedBot.webhooks ?? []).find((h) => h.enabled && h.url.trim().length > 0);
        if (enabledHook !== undefined) {
          effectiveMode = 'webhook';
          effectiveWebhookUrl = enabledHook.url.trim();
          effectiveWebhookProxy = enabledHook.proxy || effectiveWebhookProxy;
          effectiveWebhookToken = enabledHook.token || effectiveWebhookToken;
        } else if (botRelay.length > 0 || extRelay.length > 0) {
          effectiveMode = 'relay';
          effectiveWorkerId = botRelay || extRelay;
        }
      }

      if (effectiveMode === 'bot' && linkedBot !== undefined) {
        dispatched += 1;
        setMemberTyping(input.room.id, member.id, member.name, true, input.sessionId);
        void (async () => {
          try {
            const outcome = await bus.CallFn({
              from: 'ch_web_api', plugin: 'bots', fn: 'receiveMessage',
              args: [{
                botId: linkedBot.id, channel: 'group', sender: input.senderName,
                scopeKey: `group:${input.room.id}`, text: relayPrompt, sessionKind: 'work',
              }],
              reason: `多AI群聊(${input.room.name})静默直连调用本机机器人 ${linkedBot.name}（不污染其单聊）`,
            });
            let finalRes;
            if (outcome?.turn !== undefined) finalRes = await outcome.turn.runResult;
            const isFailed = finalRes !== undefined && (finalRes.state === 'failed' || finalRes.state === 'stopped');
            let replyText = '';
            if (!isFailed && typeof finalRes?.reply === 'string') replyText = finalRes.reply.trim();
            if (replyText.length > 0 && !replyText.startsWith('Unable to connect')) {
              await acceptMemberReply({
                room: input.room, memberId: member.id, memberName: member.name,
                text: replyText, hop: input.hop, sessionId: input.sessionId,
              });
            } else {
              setMemberTyping(input.room.id, member.id, member.name, false);
            }
          } catch (err) {
            setMemberTyping(input.room.id, member.id, member.name, false);
            console.warn(`[groups] 本机机器人 ${member.name} 回复失败：${recordUtils.getErrorMessage(err)}`);
          }
        })();
      } else if (effectiveMode === 'relay') {
        const wid = effectiveWorkerId || member.name;
        const groupMeta = {
          groupId: input.room.id, groupName: input.room.name, memberId: member.id,
          memberName: member.name, hop: input.hop, maxAiHops: input.room.maxAiHops,
        };
        relayRoutes.execRelaySql(
          bus, relayRoutes.SQL_INS_RELAY,
          [
            wid, input.room.id, 'group', input.sessionId, relayPrompt,
            JSON.stringify(groupMeta), JSON.stringify(['web']), 'pending', '', Date.now(), 0,
          ],
          `多AI群聊(${input.room.name})向长轮询成员 ${wid} 投递消息`,
        );
        notifyRelayWaiters({ workerId: wid });
        setMemberTyping(input.room.id, member.id, member.name, true, input.sessionId);
        dispatched += 1;
      } else if (effectiveMode === 'webhook' && effectiveWebhookUrl.length > 0) {
        dispatched += 1;
        setMemberTyping(input.room.id, member.id, member.name, true, input.sessionId);
        const payload = {
          event: 'group.message', groupId: input.room.id, groupName: input.room.name, memberId: member.id,
          memberName: member.name, sender: input.senderName, text: input.text, hop: input.hop,
          maxAiHops: input.room.maxAiHops, recentMessages,
          replyEndpoint: `/api/groups/${encodeURIComponent(input.room.id)}/member-reply`,
        };
        void groupRoomUtils
          .dispatchWebhookWithProxy({
            url: effectiveWebhookUrl, proxy: effectiveWebhookProxy, token: effectiveWebhookToken, payload,
          })
          .then(async (whRes) => {
            if (!whRes.ok) {
              setMemberTyping(input.room.id, member.id, member.name, false);
              console.warn(`[groups] Webhook 推送 ${member.name} 失败：${whRes.error}`);
              return;
            }
            if (whRes.replyText.length > 0 && !groupRoomUtils.isPassReply(whRes.replyText)) {
              await acceptMemberReply({
                room: input.room, memberId: member.id, memberName: member.name,
                text: whRes.replyText, hop: input.hop, sessionId: input.sessionId,
              });
            } else if (whRes.replyText.length > 0) {
              setMemberTyping(input.room.id, member.id, member.name, false);
            }
          })
          .catch((err: unknown) => {
            setMemberTyping(input.room.id, member.id, member.name, false);
            console.warn(`[groups] Webhook 处理 ${member.name} 异常：${recordUtils.getErrorMessage(err)}`);
          });
      }
    }
    return dispatched;
  };

  /** 接纳群成员回复：落盘 bot_messages、同步聚焦卡并在未超 maxAiHops 时继续互聊。 */
  const acceptMemberReply = async (input: {
    readonly room: GroupRoom;          /** 所属群聊对象 */
    readonly memberId: string;         /** 成员编号 */
    readonly memberName: string;       /** 成员名称 */
    readonly text: string;             /** 回复正文 */
    readonly hop: number;              /** 当前跳数 */
    readonly sessionId?: string;       /** 可选会话编号 */
    readonly focusCards?: unknown;     /** 可选附带聚焦卡片 */
  }): Promise<{ readonly skipped: boolean; readonly deliveredCount: number; readonly sessionId: string }> => {
    setMemberTyping(input.room.id, input.memberId, input.memberName, false);
    if (groupRoomUtils.isPassReply(input.text)) {
      return { skipped: true, deliveredCount: 0, sessionId: input.sessionId ?? '' };
    }
    const webRes = await relayRoutes.appendWebSessionMessage({
      bus, sessionId: input.sessionId ?? '', botId: input.room.id, sourceChannel: 'group',
      role: 'assistant', text: `**【${input.memberName}】**\n\n${input.text.trim()}`,
    });
    if (Array.isArray(input.focusCards) && input.focusCards.length > 0) {
      const normalized = input.focusCards
        .map((c) => focusBoardUtils.normalizeSingleFocusCard(c, 'ai'))
        .filter((c) => c !== undefined);
      if (normalized.length > 0) {
        focusBoardUtils.applyNextTurnFocus({
          bus, from: 'ch_web_api', botId: input.room.id, nextCards: normalized, turnSessionId: webRes.sessionId,
        });
      }
    }
    let deliveredCount = 0;
    if (input.hop < input.room.maxAiHops) {
      deliveredCount = await fanOutGroupMessage({
        room: input.room, senderName: input.memberName, excludeMemberId: input.memberId,
        text: input.text.trim(), hop: input.hop + 1, sessionId: webRes.sessionId,
      });
    }
    return { skipped: false, deliveredCount, sessionId: webRes.sessionId };
  };

  // 2. 多 AI 群聊 CRUD、群发与异步回调路由
  app.get('/api/groups', async (req) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const rooms = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' });
    const activityMap = groupRoomUtils.readLastActivityByBotId({ bus, from: 'ch_web_api' });
    return {
      ok: true,
      groups: rooms.map((r) => {
        const act = activityMap.get(r.id);
        return {
          ...groupRoomUtils.maskGroupRoomForClient(r),
          lastMessageAt: act !== undefined ? act.lastMessageAt : 0,
          lastMessagePreview: act !== undefined ? act.lastMessagePreview : '',
        };
      }),
    };
  });

  app.post('/api/groups', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const room = groupRoomUtils.normalizeGroupRoom(req.body);
    if (room === undefined) {
      await reply.code(400).send({ ok: false, error: '群聊名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字' });
      return;
    }
    const rooms = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' });
    if (rooms.some((r) => r.id === room.id)) {
      await reply.code(409).send({ ok: false, error: `群聊 ID 已存在：${room.id}` }); return;
    }
    groupRoomUtils.writeGroupRooms({ bus, from: 'ch_web_api', rooms: [room, ...rooms] });
    await reply.code(200).send({ ok: true, group: groupRoomUtils.maskGroupRoomForClient(room) });
  });

  app.patch('/api/groups/:groupId', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const groupId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['groupId'] });
    const rooms = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' });
    const existing = rooms.find((r) => r.id === groupId);
    if (existing === undefined) { await reply.code(404).send({ ok: false, error: `找不到群聊：${groupId}` }); return; }

    const patchObj = recordUtils.toPlainObject(req.body);
    const rawMembers = Array.isArray(patchObj.members) ? patchObj.members : existing.members;
    const mergedMembers = rawMembers.map((rawM) => {
      const mObj = recordUtils.toPlainObject(rawM);
      const oldM = existing.members.find((om) => om.id === mObj.id);
      const rawTok = recordUtils.readStringField({ record: mObj, keys: ['webhookToken', 'webhook_token', 'token'] });
      if (rawTok === '******' && oldM !== undefined) {
        return { ...mObj, webhookToken: oldM.webhookToken, webhook_token: undefined, token: undefined };
      }
      return mObj;
    });
    const updated = groupRoomUtils.normalizeGroupRoom({
      ...existing, ...patchObj, id: existing.id, members: mergedMembers,
      createdAt: existing.createdAt, updatedAt: Date.now(),
    });
    if (updated === undefined) {
      await reply.code(400).send({ ok: false, error: '群聊名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字' });
      return;
    }
    const nextRooms = rooms.map((r) => (r.id === existing.id ? updated : r));
    groupRoomUtils.writeGroupRooms({ bus, from: 'ch_web_api', rooms: nextRooms });
    await reply.code(200).send({ ok: true, group: groupRoomUtils.maskGroupRoomForClient(updated) });
  });

  app.delete('/api/groups/:groupId', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const groupId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['groupId'] });
    const rooms = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' });
    const nextRooms = rooms.filter((r) => r.id !== groupId);
    const deleted = nextRooms.length !== rooms.length;
    if (deleted) groupRoomUtils.writeGroupRooms({ bus, from: 'ch_web_api', rooms: nextRooms });
    await reply.code(200).send({ ok: true, deleted });
  });

  app.post('/api/groups/:groupId/send', async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' }); return;
    }
    const groupId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['groupId'] });
    const room = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' }).find((r) => r.id === groupId);
    if (room === undefined) { await reply.code(404).send({ ok: false, error: `找不到群聊：${groupId}` }); return; }
    const bodyRec = recordUtils.toPlainObject(req.body);
    const text = recordUtils.readStringField({ record: bodyRec, keys: ['text', 'message'] });
    if (text.length === 0) { await reply.code(400).send({ ok: false, error: '消息正文不能为空' }); return; }
    const webRes = await relayRoutes.appendWebSessionMessage({
      bus, sessionId: '', botId: room.id, sourceChannel: 'web', role: 'user', text,
    });
    const deliveredCount = await fanOutGroupMessage({
      room, senderName: '老板', text, hop: 0, sessionId: webRes.sessionId,
    });
    await reply.code(200).send({ ok: true, sessionId: webRes.sessionId, deliveredCount });
  });

  app.post('/api/groups/:groupId/member-reply', async (req, reply) => {
    const cfg = bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '校验群成员异步回调请求鉴权' });
    const auth = httpCore.checkHttpAuth({ req, config: cfg });
    let rawAuth = '';
    if (typeof req.headers.authorization === 'string') rawAuth = req.headers.authorization.trim();
    const hookHeader = req.headers['x-webhook-token'];
    let suppliedTok = typeof hookHeader === 'string' ? hookHeader.trim() : '';
    if (rawAuth.toLowerCase().startsWith('bearer ')) suppliedTok = rawAuth.slice(7).trim();
    if (!auth.verified && suppliedTok.length === 0) {
      await reply.code(401).send({ ok: false, error: '未授权的群成员回调请求' }); return;
    }
    const groupId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['groupId'] });
    const room = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' }).find((r) => r.id === groupId);
    if (!recordUtils.isPlainObject(req.body)) {
      const code = auth.verified ? 400 : 401;
      const errMsg = auth.verified ? '请求体必须为 JSON 对象' : '未授权的群成员回调请求';
      await reply.code(code).send({ ok: false, error: errMsg });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const memberId = recordUtils.readStringField({ record: body, keys: ['memberId', 'member_id'] });
    const matched = room?.members.find((m) => m.id === memberId || m.workerId === memberId || m.name === memberId);
    const tokenOk = matched !== undefined && matched.webhookToken.length > 0 && suppliedTok === matched.webhookToken;
    if (!auth.verified && !tokenOk) {
      await reply.code(401).send({ ok: false, error: '未授权的群成员回调请求' }); return;
    }
    if (room === undefined) { await reply.code(404).send({ ok: false, error: `找不到群聊：${groupId}` }); return; }
    const memberName = recordUtils.readStringField({ record: body, keys: ['memberName', 'member_name', 'sender'] })
      || matched?.name || memberId || 'AI成员';
    let hop = 0;
    if (typeof body.hop === 'number' && Number.isInteger(body.hop) && body.hop >= 0) hop = body.hop;
    const outcome = await acceptMemberReply({
      room, memberId: matched?.id || memberId, memberName, hop,
      text: recordUtils.readStringField({ record: body, keys: ['text', 'reply', 'message'] }),
      sessionId: recordUtils.readStringField({ record: body, keys: ['sessionId', 'session_id'] }),
      focusCards: body.focusCards,
    });
    await reply.code(200).send({ ok: true, ...outcome });
  });

  // 3. 全站图片与通用文件附件托管路由（/api/attachments*）
  app.post('/api/attachments', async (req, reply) => {
    try {
      httpCore.assertSessionRequestAuthorized({ bus, req });
      if (!recordUtils.isPlainObject(req.body)) {
        throw httpCore.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
      }
      const body = req.body;
      const cleanFileName = sanitizeAttachmentFileName(
        httpCore.readOptionalBodyString({ body, keys: ['fileName'], label: 'fileName' }) ?? '',
      );
      const explicitMime = httpCore.readOptionalBodyString({
        body, keys: ['mimeType'], label: 'mimeType', maxLength: 160,
      });
      const parsedPayload = parseBase64AttachmentPayload(body.dataBase64);
      const storageExt = resolveStorageExt(cleanFileName);
      const mimeInfo = resolveAttachmentMime(explicitMime, parsedPayload.dataUrlMime, storageExt, parsedPayload.buffer);

      const createdAt = Date.now();
      const stamp = tracer.FormatDateStamp({ date: new Date(createdAt) });
      const id = `att_${stamp}_${crypto.randomBytes(6).toString('hex')}`;
      const paths = resolveAttachmentPathBounds(
        bus, id,
        httpCore.readOptionalBodyString({ body, keys: ['botId'], label: 'botId' }),
        httpCore.readOptionalBodyString({ body, keys: ['workspaceId'], label: 'workspaceId' }),
      );
      const entityPath = path.resolve(paths.dayDir, `${id}${storageExt}`);
      if (!pathGuard.严格位于目录内({ rootPath: paths.attachmentsRoot, targetPath: entityPath, allowRoot: false })) {
        throw httpCore.createRouteError({ statusCode: 400, message: '非法的附件存储路径' });
      }
      const metaRecord = {
        id, fileName: cleanFileName, mimeType: mimeInfo.mimeType,
        size: parsedPayload.buffer.length, isImage: mimeInfo.isImage, createdAt,
      };
      await writeAttachmentAtomic(entityPath, parsedPayload.buffer);
      await writeAttachmentAtomic(paths.metaPath, JSON.stringify(metaRecord, null, 2));
      await reply.code(201).send({
        ok: true, attachment: { ...metaRecord, url: `./api/attachments/${id}`, apiPath: `/api/attachments/${id}` },
      });
    } catch (err) {
      const mapped = mapAttachmentError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  const handleGetAttachment = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      verifyAttachmentReadAuth(bus, req);
      const rawId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const stored = await findStoredAttachment(resolveAttachmentPathBounds(bus, rawId));
      if (stored === undefined) { await reply.code(404).send({ ok: false, error: 'attachment_not_found' }); return; }

      const rawDownload = httpCore.readScalarQueryString({
        query: recordUtils.toPlainObject(req.query), key: 'download', maxLength: 16,
      });
      const forceDownload = rawDownload === '1' || rawDownload === 'true';
      const baseMime = (stored.mimeType.split(';')[0] ?? '').trim().toLowerCase();
      const isSvg = stored.fileName.toLowerCase().endsWith('.svg') || baseMime.includes('svg');
      let disposition = 'attachment';
      if (!forceDownload && !isSvg && INLINE_SAFE_MIMES.has(baseMime)) disposition = 'inline';
      const asciiFallback = stored.fileName.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_');
      const utf8Encoded = encodeURIComponent(stored.fileName).replace(
        /[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      void reply.header('content-type', stored.mimeType);
      const dispValue = `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
      void reply.header('content-disposition', dispValue);
      void reply.header('x-content-type-options', 'nosniff');
      void reply.header('cache-control', 'private, max-age=86400');
      const fileBytes = await fsp.readFile(stored.entityPath);
      await reply.code(200).send(fileBytes);
    } catch (err) {
      const mapped = mapAttachmentError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  };
  // 渠道附件只读读取路由（必须在 /api/attachments/:id 之前注册以优先匹配静态路径 /channel）
  app.get('/api/attachments/channel', async (req, reply) => {
    try {
      verifyAttachmentReadAuth(bus, req);
      const queryObj = recordUtils.toPlainObject(req.query);
      const rawPath = recordUtils.readStringField({ record: queryObj, keys: ['path'] });
      const format = recordUtils.readStringField({ record: queryObj, keys: ['format'] }).toLowerCase();
      const target = await resolveSafeChannelAttachment(bus, rawPath);
      if (format === 'text') {
        const parsedCap = Number(queryObj.maxChars);
        let maxChars = 60_000;
        if (Number.isInteger(parsedCap) && parsedCap >= 100) maxChars = Math.min(parsedCap, 200_000);
        const extracted = docTextUtils.extractDocTextFromFile({
          filePath: target.realEntity, fileName: target.fileName, maxChars,
        });
        await reply.code(200).send({
          ok: true, relPath: target.relPath, fileName: target.fileName, size: target.size,
          extractable: extracted !== undefined, kind: extracted?.kind ?? 'binary',
          totalChars: extracted?.totalChars ?? 0, truncated: extracted?.truncated ?? false,
          text: extracted?.text ?? '',
        });
        return;
      }
      const fileBytes = await fsp.readFile(target.realEntity);
      const ext = resolveStorageExt(target.fileName);
      const mimeInfo = resolveAttachmentMime(undefined, '', ext, fileBytes);
      const baseMime = (mimeInfo.mimeType.split(';')[0] ?? '').trim().toLowerCase();
      const isSvg = target.fileName.toLowerCase().endsWith('.svg') || baseMime.includes('svg');
      const forceDownload = queryObj.download === '1' || queryObj.download === 'true';
      let disposition = 'attachment';
      if (!forceDownload && !isSvg && INLINE_SAFE_MIMES.has(baseMime)) disposition = 'inline';
      const asciiFallback = target.fileName.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_');
      const utf8Encoded = encodeURIComponent(target.fileName).replace(
        /[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      const dispValue = `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
      void reply.header('content-type', mimeInfo.mimeType);
      void reply.header('content-disposition', dispValue);
      void reply.header('x-content-type-options', 'nosniff');
      void reply.header('cache-control', 'private, max-age=86400');
      await reply.code(200).send(fileBytes);
    } catch (err) {
      const mapped = mapAttachmentError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.get('/api/attachments/:id', handleGetAttachment);
  app.get('/api/attachments/:id/:fileName', handleGetAttachment);

  app.delete('/api/attachments/:id', async (req, reply) => {
    try {
      // 1. 鉴权并定位目标附件所在的当日目录
      httpCore.assertSessionRequestAuthorized({ bus, req });
      const rawId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
      const paths = resolveAttachmentPathBounds(bus, rawId);
      const found = await findStoredAttachment(paths);
      if (found === undefined) { await reply.code(404).send({ ok: false, error: 'attachment_not_found' }); return; }


      // 2. 筛选安全目录内与附件 ID 匹配的实体及元数据文件并批量删除
      const targetDayDir = path.dirname(found.metaPath);
      const dirEntries = await fsp.readdir(targetDayDir, { withFileTypes: true }).catch(() => undefined);
      if (dirEntries === undefined) {
        await reply.code(404).send({ ok: false, error: 'attachment_not_found' });
        return;
      }
      const targetsToDelete = dirEntries
        .filter((entry) => entry.isFile() && entry.name.startsWith(`${paths.id}.`))
        .map((entry) => path.resolve(targetDayDir, entry.name))
        .filter((fullFile) => (
          pathGuard.严格位于目录内({ rootPath: paths.attachmentsRoot, targetPath: fullFile, allowRoot: false })
        ));
      if (targetsToDelete.length === 0) {
        await reply.code(404).send({ ok: false, error: 'attachment_not_found' });
        return;
      }
      for (const filePath of targetsToDelete) await fsp.unlink(filePath);
      await reply.code(200).send({ ok: true, id: paths.id });
    } catch (err) {
      const mapped = mapAttachmentError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  return {
    async handleRelayGroupReply(input) {
      const groupId = recordUtils.readStringField({ record: input.groupMeta, keys: ['groupId'] });
      const room = groupRoomUtils.readGroupRooms({ bus, from: 'ch_web_api' }).find((r) => r.id === groupId);
      if (room === undefined) return { skipped: false, deliveredCount: 0 };
      const memberId = recordUtils.readStringField({ record: input.groupMeta, keys: ['memberId'] });
      const memberName = recordUtils.readStringField({
        record: input.groupMeta, keys: ['memberName'],
      }) || memberId || 'AI成员';
      const rawHop = input.groupMeta.hop;
      let hop = 0;
      if (typeof rawHop === 'number' && Number.isInteger(rawHop) && rawHop >= 0) hop = rawHop;
      const res = await acceptMemberReply({ room, memberId, memberName, text: input.text, hop });
      return { skipped: res.skipped, deliveredCount: res.deliveredCount };
    },
  };
}
