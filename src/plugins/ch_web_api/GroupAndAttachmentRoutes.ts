/**
 * 积木 AI HTTP 渠道多 AI 群聊广播路由与全站附件托管路由（归属 `ch_web_api` 插件目录）：
 * 1. 多 AI 群聊（`/api/groups*` 与 `chat` Socket.IO 主题）：群聊 CRUD、双轨扇出（本机模型 / 长轮询 / Webhook）与多轮互聊；
 * 2. 全站附件托管（`/api/attachments*`）：100 MiB Base64 原子落盘、SVG/HTML 强制下载、PathGuard 边界与 `?token=` 鉴权；
 * 3. 核心导出：`registerGroupAndAttachmentRoutes`（返回 `handleRelayGroupReply` 供中继路由联动回写）。
 */
import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Server as SocketIOServer } from 'socket.io';
import type { Bus } from '../../Bus.ts';
import { createGroupFlow } from '../../flow/C3_Group.ts';
import * as tracer from '../../trace/Tracer.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docTextUtils from '../../utils/DocTextUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';
import * as relayRoutes from './RelayDelivery.ts';


// ======================================= 1. 群聊上下文常量与附件安全辅助函数 =======================================

/** 附件上传大小、文件名、编号与 MIME 校验常量。 */
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_FILE_NAME_LENGTH = 120;
const ATTACHMENT_ID_RE = /^att_(\d{8})_([a-f0-9]{12})$/u;
const SAFE_STORAGE_EXT_RE = /^\.[a-z0-9]{1,16}$/u;
const SAFE_CHANNEL_ATT_DIR_RE = /^(?:ch_feishu_|ch_bot_|ws_)[\p{Script=Han}A-Za-z0-9._-]{1,80}$/u;
const SAFE_CHANNEL_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const SAFE_MIME_RE = new RegExp(
  '^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:;\\s*charset=[a-z0-9_-]+)?$', 'iu',
);

/** 允许默认 inline 预览的安全非脚本 MIME 集合（显式排除 SVG 与 HTML）。 */
const INLINE_SAFE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
  'image/x-icon', 'image/tiff', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json',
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

/** 将非负整数解析为有效跳数（非法时返回 0）。 */
function parseNonNegInt(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  return 0;
}

/** 复核目标文件真实路径严格位于受控根目录之内，越界或不可解析时返回空串。 */
async function resolveRealPathInside(rootPath: string, targetPath: string): Promise<string> {
  try {
    const realRoot = await fsp.realpath(rootPath);
    const realTarget = await fsp.realpath(targetPath);
    if (pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realTarget, allowRoot: false })) return realTarget;
  } catch { /* 忽略不可解析路径 */ }
  return '';
}

/** 抛出携带 HTTP 状态码的附件路由错误。 */
function attErr(statusCode: number, message: string): never {
  throw httpCore.createRouteError({ statusCode, message });
}

/** 清洗上传附件文件名并限制最大长度。 */
function sanitizeAttachmentFileName(rawName: string): string {
  let noCtrl = '';
  for (const ch of rawName) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) noCtrl += ch;
  }
  const segments = noCtrl.trim().split(/[/\\]+/u).filter((p) => p.length > 0 && p !== '.' && p !== '..');
  const baseName = segments[segments.length - 1] ?? '';
  const normalized = baseName
    .replace(/\s+/gu, '_').replace(/[^\p{Script=Han}A-Za-z0-9._-]/gu, '')
    .replace(/\.{2,}/gu, '.').replace(/^\.+/u, '');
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
) {
  let mimeType = '';
  if (explicitMime !== undefined) {
    const clean = explicitMime.replace(/[\r\n]+/gu, '').trim().toLowerCase();
    if (clean.length > 0 && clean !== 'application/octet-stream' && SAFE_MIME_RE.test(clean)) mimeType = clean;
  }
  const validDataMime = dataUrlMime.length > 0 && dataUrlMime !== 'application/octet-stream'
    && SAFE_MIME_RE.test(dataUrlMime);
  if (mimeType.length === 0 && validDataMime) mimeType = dataUrlMime;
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
function parseBase64AttachmentPayload(rawDataBase64: unknown) {
  if (typeof rawDataBase64 !== 'string') attErr(400, '参数 dataBase64 必须为非空字符串');
  let dataUrlMime = '';
  let base64Body = rawDataBase64.trim();
  if (base64Body.toLowerCase().startsWith('data:')) {
    const dataMatch = /^data:([^;,]*)(?:;[^,]*)*;base64,([\s\S]*)$/iu.exec(base64Body);
    if (dataMatch === null) attErr(400, 'dataBase64 前缀格式非法，仅支持 base64 编码');
    dataUrlMime = (dataMatch[1] ?? '').trim().toLowerCase();
    base64Body = dataMatch[2] ?? '';
  }
  const compact = base64Body.replace(/\s+/gu, '');
  if (compact.length === 0) attErr(400, '附件数据不能为空');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(compact) || compact.length % 4 === 1) {
    attErr(400, '参数 dataBase64 不是有效的 Base64 编码');
  }
  if (compact.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4) attErr(413, '附件大小超过 100 MiB 上限');
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length === 0) attErr(400, '附件数据不能为空');
  if (buffer.length > MAX_ATTACHMENT_BYTES) attErr(413, '附件大小超过 100 MiB 上限');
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
    await fsp.unlink(tempPath).catch(() => undefined);
    throw err;
  }
}

/** 校验附件 ID 格式并解析其在 channels/<ch_bot_*|ws_*>/YYYY-MM-DD/attachments/ 的安全边界路径。 */
function resolveAttachmentPathBounds(bus: Bus, rawId: string, botId?: string, workspaceId?: string) {
  const match = ATTACHMENT_ID_RE.exec(rawId);
  if (match === null || match[1] === undefined) attErr(400, '非法的附件编号');
  const dp = match[1];
  const dayFolder = `${dp.slice(0, 4)}-${dp.slice(4, 6)}-${dp.slice(6, 8)}`;
  const safeWs = workspaceId ? boardUtils.sanitizeChannelSegment(workspaceId) : '';
  const safeBot = boardUtils.sanitizeChannelSegment(botId || 'default') || 'default';
  const chFolder = safeWs.length > 0 ? `ws_${safeWs}` : `ch_bot_${safeBot}`;
  const attachmentsRoot = httpCore.getRuntimeDir(bus, 'channels', '定位 channels 统一附件托管根目录');
  const dayDir = path.resolve(attachmentsRoot, chFolder, dayFolder, 'attachments');
  const metaPath = path.resolve(dayDir, `${rawId}.meta.json`);
  if (!pathGuard.严格位于目录内({ rootPath: attachmentsRoot, targetPath: metaPath, allowRoot: false })) {
    attErr(400, '非法的附件编号');
  }
  return { id: rawId, dayFolder, dayDir, metaPath, attachmentsRoot };
}

/** 在 `channels/ch_bot_*` 或 `ws_*` 当日目录中查找附件元数据与实体文件，并经 `realpath` 复核未越界。 */
async function findStoredAttachment(paths: ReturnType<typeof resolveAttachmentPathBounds>) {
  let activeDayDir = paths.dayDir;
  let rawMetaText = await fsp.readFile(paths.metaPath, 'utf8').catch(() => '');
  if (rawMetaText.length === 0) {
    const entries = await fsp.readdir(paths.attachmentsRoot, { withFileTypes: true }).catch(() => []);
    for (const ch of entries) {
      if (!ch.isDirectory() || (!ch.name.startsWith('ch_bot_') && !ch.name.startsWith('ws_'))) continue;
      const candDir = path.resolve(paths.attachmentsRoot, ch.name, paths.dayFolder, 'attachments');
      const loaded = await fsp.readFile(path.resolve(candDir, `${paths.id}.meta.json`), 'utf8').catch(() => '');
      if (loaded.length === 0) continue;
      rawMetaText = loaded;
      activeDayDir = candDir;
      break;
    }
  }
  if (rawMetaText.length === 0) return undefined;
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
    const hit = dayEntries.find((e) => e.isFile() && e.name.startsWith(prefix) && e.name !== metaBase);
    if (hit !== undefined) entityPath = path.resolve(activeDayDir, hit.name);
  }
  if (entityPath.length === 0) return undefined;
  const realEntity = await resolveRealPathInside(paths.attachmentsRoot, entityPath);
  if (realEntity.length === 0) return undefined;
  return { fileName, mimeType, entityPath: realEntity, metaPath: path.resolve(activeDayDir, `${paths.id}.meta.json`) };
}

/** 核验附件读取鉴权：优先 checkHttpAuth，远端无 Authorization 头时按 ?token= 严格比对。 */
function verifyAttachmentReadAuth(bus: Bus, req: FastifyRequest): void {
  const config = httpCore.readConfig(bus, '读取配置快照核验附件访问鉴权边界');
  const auth = httpCore.checkHttpAuth({ req, config });
  if (auth.verified) return;
  const hasAuthHeader = typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
  const expectedToken = recordUtils.readStringField({
    record: recordUtils.toPlainObject(config.raw.server), keys: ['token'],
  });
  const rawQueryToken = recordUtils.toPlainObject(req.query).token;
  if (!auth.isLocal && !hasAuthHeader && expectedToken.length > 0 && rawQueryToken === expectedToken) return;
  attErr(401, '未授权的远端请求');
}

/** 校验并解析 `GET /api/attachments/channel` 的受控相对路径。 */
async function resolveSafeChannelAttachment(bus: Bus, rawPath: string) {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) attErr(400, '参数 path 不能为空');
  let segments: string[];
  try { segments = pathGuard.校验相对路径段({ rawPath: trimmed, allowRoot: false }); }
  catch { attErr(400, '非法的渠道附件路径参数'); }
  const normalized = segments[0] === 'channels' ? segments : ['channels', ...segments];
  const chDir = normalized[1] ?? '';
  const dayDir = normalized[2] ?? '';
  const fileName = normalized[4] ?? '';
  const invalid = normalized.length !== 5
    || !SAFE_CHANNEL_ATT_DIR_RE.test(chDir) || !SAFE_CHANNEL_DAY_RE.test(dayDir)
    || normalized[3] !== 'attachments' || fileName.length === 0
    || normalized.some((s) => pathGuard.是否敏感文件名({ fileName: s }) || s.startsWith(pathGuard.TEMP_FILE_PREFIX));
  if (invalid) attErr(400, '非法的渠道附件路径参数');
  const channelsRoot = httpCore.getRuntimeDir(bus, 'channels', '定位 channels 根目录以安全读取渠道附件');
  const candidate = path.resolve(channelsRoot, chDir, dayDir, 'attachments', fileName);
  if (!pathGuard.严格位于目录内({ rootPath: channelsRoot, targetPath: candidate, allowRoot: false })) {
    attErr(400, '非法的渠道附件路径参数');
  }
  const stat = pathGuard.安全读取链接状态({ targetPath: candidate });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) attErr(404, 'attachment_not_found');
  const realEntity = await resolveRealPathInside(channelsRoot, candidate);
  if (realEntity.length === 0) attErr(400, '非法的渠道附件路径参数');
  return { relPath: normalized.join('/'), fileName, realEntity, size: stat.size };
}

/** 统一输出附件二进制响应（强制 SVG/HTML 走 attachment 下载，附带 RFC5987 文件名与 nosniff 头）。 */
async function sendAttachmentBytes(
  reply: FastifyReply, fileName: string, mimeType: string, bytes: Buffer, forceDownload: boolean,
): Promise<void> {
  const baseMime = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const isSvg = fileName.toLowerCase().endsWith('.svg') || baseMime.includes('svg');
  let disposition = 'attachment';
  if (!forceDownload && !isSvg && INLINE_SAFE_MIMES.has(baseMime)) disposition = 'inline';
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_');
  const utf8Encoded = encodeURIComponent(fileName).replace(
    /[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  void reply.header('content-type', mimeType);
  const dispVal = `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
  void reply.header('content-disposition', dispVal);
  void reply.header('x-content-type-options', 'nosniff');
  void reply.header('cache-control', 'private, max-age=86400');
  await reply.code(200).send(bytes);
}


// ======================================= 2. 多 AI 群聊、全站聊天实时推送与附件托管路由注册 =======================================

/** 注册多 AI 群聊路由、全站聊天 Socket.IO 主题及全站附件托管路由。 */
export function registerGroupAndAttachmentRoutes(deps: {
  readonly app: FastifyInstance;                                                           /** Fastify 实例 */
  readonly bus: Bus;                                                                       /** 强类型总线门面 */
  readonly io: SocketIOServer;                                                             /** 共享 Socket.IO 实例 */
  readonly registerTopic: (topic: string, init: () => Record<string, unknown>) => void;    /** 登记主题首帧推送 */
  readonly notifyRelayWaiters: (input: { readonly workerId: string }) => void;             /** 唤醒中继等待器 */
}): { readonly handleRelayGroupReply: relayRoutes.GroupReplyHandler } {
  const { app, bus, io, notifyRelayWaiters } = deps;
  const auth = httpCore.createAuthRouter(app, bus);
  const attRoute = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) => (
    async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      try { await fn(req, reply); }
      catch (err) {
        const status = httpCore.readErrorStatusCode(err);
        if (status === 401) await httpCore.fail(reply, 401, '未授权的远端请求');
        else if (status === 400 || status === 404 || status === 413) {
          await httpCore.fail(reply, status, recordUtils.getErrorMessage(err));
        } else await httpCore.fail(reply, 500, '附件服务内部处理失败，请稍后重试');
      }
    }
  );

  // 1. 全站聊天 Socket.IO 实时主题与群聊流控
  deps.registerTopic('chat', () => ({ 'chat:typing_snapshot': boardUtils.readAllActiveTypersSnapshot() }));
  const unsubChat = boardUtils.subscribeChatMessageEvents((p) => { io.to('chat').emit('chat:message_created', p); });
  const unsubTyping = boardUtils.subscribeChatTypingEvents((p) => { io.to('chat').emit('chat:typing_changed', p); });
  const unsubUi = boardUtils.subscribeUiControlCommands((p) => { io.to('chat').emit('chat:ui_command', p); });
  app.addHook('onClose', async () => { unsubChat(); unsubTyping(); unsubUi(); });
  const { fanOutGroupMessage, acceptMemberReply } = createGroupFlow({ bus, notifyRelayWaiters });

  const readRooms = () => boardUtils.readGroupRooms({ bus, from: 'ch_web_api' });
  const findRoom = (id: string) => readRooms().find((r) => r.id === id);

  // 2. 多 AI 群聊 CRUD、群发与异步回调路由
  auth.get('/api/groups', () => {
    const activityMap = boardUtils.readLastActivityByBotId({ bus, from: 'ch_web_api' });
    return {
      ok: true,
      groups: readRooms().map((r) => {
        const act = activityMap.get(r.id);
        return {
          ...boardUtils.maskGroupRoomForClient(r),
          lastMessageAt: act?.lastMessageAt ?? 0, lastMessagePreview: act?.lastMessagePreview ?? '',
        };
      }),
    };
  });

  auth.post('/api/groups', async (req, reply) => {
    const room = boardUtils.normalizeGroupRoom(req.body);
    if (room === undefined) {
      await httpCore.fail(reply, 400, '群聊名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字'); return;
    }
    const rooms = readRooms();
    if (rooms.some((r) => r.id === room.id)) { await httpCore.fail(reply, 409, `群聊 ID 已存在：${room.id}`); return; }
    boardUtils.writeGroupRooms({ bus, from: 'ch_web_api', rooms: [room, ...rooms] });
    await reply.code(200).send({ ok: true, group: boardUtils.maskGroupRoomForClient(room) });
  });

  auth.patch('/api/groups/:groupId', async (req, reply) => {
    const patchObj = await httpCore.requireJsonBody(req, reply);
    if (!patchObj) return;
    const groupId = httpCore.readParam(req, 'groupId');
    const rooms = readRooms();
    const existing = rooms.find((r) => r.id === groupId);
    if (existing === undefined) { await httpCore.fail(reply, 404, `找不到群聊：${groupId}`); return; }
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
    const updated = boardUtils.normalizeGroupRoom({
      ...existing, ...patchObj, id: existing.id, members: mergedMembers,
      createdAt: existing.createdAt, updatedAt: Date.now(),
    });
    if (updated === undefined) {
      await httpCore.fail(reply, 400, '群聊名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字'); return;
    }
    const nextRooms = rooms.map((r) => (r.id === existing.id ? updated : r));
    boardUtils.writeGroupRooms({ bus, from: 'ch_web_api', rooms: nextRooms });
    await reply.code(200).send({ ok: true, group: boardUtils.maskGroupRoomForClient(updated) });
  });

  auth.delete('/api/groups/:groupId', async (req, reply) => {
    const groupId = httpCore.readParam(req, 'groupId');
    const rooms = readRooms();
    const nextRooms = rooms.filter((r) => r.id !== groupId);
    const deleted = nextRooms.length !== rooms.length;
    if (deleted) boardUtils.writeGroupRooms({ bus, from: 'ch_web_api', rooms: nextRooms });
    await reply.code(200).send({ ok: true, deleted });
  });

  auth.post('/api/groups/:groupId/send', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (!body) return;
    const groupId = httpCore.readParam(req, 'groupId');
    const room = findRoom(groupId);
    if (room === undefined) { await httpCore.fail(reply, 404, `找不到群聊：${groupId}`); return; }
    const text = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (text.length === 0) { await httpCore.fail(reply, 400, '消息正文不能为空'); return; }
    const webRes = await relayRoutes.appendWebSessionMessage({
      bus, sessionId: '', botId: room.id, sourceChannel: 'web', role: 'user', text,
    });
    const deliveredCount = await fanOutGroupMessage({
      room, senderName: '老板', text, hop: 0, sessionId: webRes.sessionId,
    });
    await reply.code(200).send({ ok: true, sessionId: webRes.sessionId, deliveredCount });
  });

  app.post('/api/groups/:groupId/member-reply', async (req, reply) => {
    const authRes = httpCore.checkHttpAuth({ req, config: httpCore.readConfig(bus, '校验群成员异步回调请求鉴权') });
    let rawAuth = '';
    if (typeof req.headers.authorization === 'string') rawAuth = req.headers.authorization.trim();
    const hookHeader = req.headers['x-webhook-token'];
    let suppliedTok = '';
    if (typeof hookHeader === 'string') suppliedTok = hookHeader.trim();
    if (rawAuth.toLowerCase().startsWith('bearer ')) suppliedTok = rawAuth.slice(7).trim();
    if (!authRes.verified && suppliedTok.length === 0) { await httpCore.fail(reply, 401, '未授权的群成员回调请求'); return; }
    const groupId = httpCore.readParam(req, 'groupId');
    const room = findRoom(groupId);
    if (!recordUtils.isPlainObject(req.body)) {
      const code = authRes.verified ? 400 : 401;
      const errMsg = authRes.verified ? '请求体必须为 JSON 对象' : '未授权的群成员回调请求';
      await httpCore.fail(reply, code, errMsg);
      return;
    }
    const body = req.body;
    const memberId = recordUtils.readStringField({ record: body, keys: ['memberId', 'member_id'] });
    const matched = room?.members.find((m) => m.id === memberId || m.workerId === memberId || m.name === memberId);
    const tokenOk = matched !== undefined && matched.webhookToken.length > 0 && suppliedTok === matched.webhookToken;
    if (!authRes.verified && !tokenOk) { await httpCore.fail(reply, 401, '未授权的群成员回调请求'); return; }
    if (room === undefined) { await httpCore.fail(reply, 404, `找不到群聊：${groupId}`); return; }
    const memberName = recordUtils.readStringField({ record: body, keys: ['memberName', 'member_name', 'sender'] })
      || matched?.name || memberId || 'AI成员';
    const outcome = await acceptMemberReply({
      room, memberId: matched?.id || memberId, memberName, hop: parseNonNegInt(body.hop),
      text: recordUtils.readStringField({ record: body, keys: ['text', 'reply', 'message'] }),
      sessionId: recordUtils.readStringField({ record: body, keys: ['sessionId', 'session_id'] }),
      focusCards: body.focusCards,
    });
    await reply.code(200).send({ ok: true, ...outcome });
  });

  // 3. 全站图片与通用文件附件托管路由（/api/attachments*）
  app.post('/api/attachments', attRoute(async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) attErr(400, '请求体必须为 JSON 对象');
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
    const id = `att_${tracer.FormatDateStamp({ date: new Date(createdAt) })}_${crypto.randomBytes(6).toString('hex')}`;
    const paths = resolveAttachmentPathBounds(
      bus, id,
      httpCore.readOptionalBodyString({ body, keys: ['botId'], label: 'botId' }),
      httpCore.readOptionalBodyString({ body, keys: ['workspaceId'], label: 'workspaceId' }),
    );
    const entityPath = path.resolve(paths.dayDir, `${id}${storageExt}`);
    if (!pathGuard.严格位于目录内({ rootPath: paths.attachmentsRoot, targetPath: entityPath, allowRoot: false })) {
      attErr(400, '非法的附件存储路径');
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
  }));

  app.get('/api/attachments/channel', attRoute(async (req, reply) => {
    verifyAttachmentReadAuth(bus, req);
    const q = recordUtils.toPlainObject(req.query);
    const rawPath = recordUtils.readStringField({ record: q, keys: ['path'] });
    const format = recordUtils.readStringField({ record: q, keys: ['format'] }).toLowerCase();
    const target = await resolveSafeChannelAttachment(bus, rawPath);
    if (format === 'text') {
      const maxChars = httpCore.parseBoundedPosInt(q.maxChars, 60_000, 200_000, 100);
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
    const mimeInfo = resolveAttachmentMime(undefined, '', resolveStorageExt(target.fileName), fileBytes);
    await sendAttachmentBytes(reply, target.fileName, mimeInfo.mimeType, fileBytes, httpCore.parseBoolFlag(q.download));
  }));

  const handleGetAttachment = attRoute(async (req, reply) => {
    verifyAttachmentReadAuth(bus, req);
    const stored = await findStoredAttachment(resolveAttachmentPathBounds(bus, httpCore.readParam(req, 'id')));
    if (stored === undefined) { await httpCore.fail(reply, 404, 'attachment_not_found'); return; }
    const rawDownload = httpCore.readScalarQueryString({
      query: recordUtils.toPlainObject(req.query), key: 'download', maxLength: 16,
    });
    const fileBytes = await fsp.readFile(stored.entityPath);
    await sendAttachmentBytes(reply, stored.fileName, stored.mimeType, fileBytes, httpCore.parseBoolFlag(rawDownload));
  });
  app.get('/api/attachments/:id', handleGetAttachment);
  app.get('/api/attachments/:id/:fileName', handleGetAttachment);

  app.delete('/api/attachments/:id', attRoute(async (req, reply) => {
    httpCore.assertSessionRequestAuthorized({ bus, req });
    const paths = resolveAttachmentPathBounds(bus, httpCore.readParam(req, 'id'));
    const found = await findStoredAttachment(paths);
    if (found === undefined) { await httpCore.fail(reply, 404, 'attachment_not_found'); return; }
    const targetDayDir = path.dirname(found.metaPath);
    const dirEntries = await fsp.readdir(targetDayDir, { withFileTypes: true }).catch(() => undefined);
    if (dirEntries === undefined) { await httpCore.fail(reply, 404, 'attachment_not_found'); return; }
    const targets = dirEntries
      .filter((e) => e.isFile() && e.name.startsWith(`${paths.id}.`))
      .map((e) => path.resolve(targetDayDir, e.name))
      .filter((f) => pathGuard.严格位于目录内({ rootPath: paths.attachmentsRoot, targetPath: f, allowRoot: false }));
    if (targets.length === 0) { await httpCore.fail(reply, 404, 'attachment_not_found'); return; }
    for (const filePath of targets) await fsp.unlink(filePath);
    await reply.code(200).send({ ok: true, id: paths.id });
  }));

  return {
    async handleRelayGroupReply(input) {
      const groupId = recordUtils.readStringField({ record: input.groupMeta, keys: ['groupId'] });
      const room = findRoom(groupId);
      if (room === undefined) return { skipped: false, deliveredCount: 0 };
      const memberId = recordUtils.readStringField({ record: input.groupMeta, keys: ['memberId'] });
      const memberName = recordUtils.readStringField({ record: input.groupMeta, keys: ['memberName'] })
        || memberId || 'AI成员';
      const res = await acceptMemberReply({
        room, memberId, memberName, text: input.text, hop: parseNonNegInt(input.groupMeta.hop),
      });
      return { skipped: res.skipped, deliveredCount: res.deliveredCount };
    },
  };
}
