/** 飞书渠道插件主入口与全媒体出站引擎（Cordis Service: `feishu`，插件名 `ch_feishu`）。 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import { handleInboundEvent } from '../../flow/D2_Feishu.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  ConfigSnapshot, FeishuReconnectInput, FeishuReconnectResult, FeishuSendCardInput, FeishuSendCardResult,
  FeishuSendFileInput, FeishuSendFileResult, FeishuSendTextInput, FeishuSendTextResult,
  FeishuStatusSnapshot, ModuleManifest,
} from '../../types/Types.ts';
import * as channelPathUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docs from '../../utils/DocTextUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as rt from './ClientRuntime.ts';
import * as dedupeStore from './DedupeStore.ts';


// ======================================= 1. 出站媒体常量、安全校验与多来源加载器 =======================================

export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const REMOTE_FETCH_TIMEOUT_MS = 20_000;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const ALLOWED_CARD_TEMPLATES = new Set([
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange',
  'red', 'carmine', 'violet', 'purple', 'indigo', 'grey', 'default',
]);
const EXT_TO_UPLOAD_TYPE: Record<string, 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt'> = {
  '.opus': 'opus', '.mp4': 'mp4', '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc',
  '.xls': 'xls', '.xlsx': 'xls', '.csv': 'xls', '.ppt': 'ppt', '.pptx': 'ppt',
};
const OUTBOUND_MIME_TO_EXT = new Map<string, string>([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['image/bmp', '.bmp'], ['application/pdf', '.pdf'], ['application/zip', '.zip'], ['audio/ogg', '.opus'],
  ['audio/opus', '.opus'], ['audio/mpeg', '.mp3'], ['video/mp4', '.mp4'], ['text/markdown', '.md'],
  ['text/csv', '.csv'], ['application/json', '.json'], ['text/plain', '.txt'],
]);
const BLOCKED_PATH_RE = new RegExp(
  '(?:^|[\\\\/])(?:'
  + [
    '\\.ssh', '\\.gnupg', '\\.aws', 'id_rsa', 'id_ed25519',
    'config\\.ya?ml', 'jimu\\.db(?:-wal|-shm)?', 'jimubots\\.db(?:-wal|-shm)?',
    'windows[\\\\/]system32', 'etc[\\\\/]shadow',
  ].join('|')
  + ')(?:$|[\\\\/])',
  'iu',
);

type HttpError = Error & { statusCode: number };

/** 构造带 HTTP 状态码的业务错误对象。 */
function createHttpError(statusCode: number, message: string): HttpError {
  const err = new Error(message) as HttpError;
  err.statusCode = statusCode;
  return err;
}

/** 校验待上传缓冲区非空且未超 30 MiB 飞书上限。 */
function assertValidFileBuffer(buffer: Buffer, emptyMsg: string, tooLargeMsg: string): void {
  if (buffer.byteLength === 0) throw createHttpError(400, emptyMsg);
  if (buffer.byteLength > MAX_OUTBOUND_FILE_BYTES) throw createHttpError(413, tooLargeMsg);
}

/** 清洗并规整对外展示文件名。 */
function sanitizeDisplayFileName(rawName: string, fallback: string): string {
  const rawBase = path.basename(rawName.trim()).replace(/[<>:"/\\|?*]+/gu, '_');
  let clean = '';
  for (const ch of rawBase) clean += ch.charCodeAt(0) < 32 ? '_' : ch;
  const base = clean.trim();
  if (base.length === 0 || base === '.' || base === '..') return fallback;
  return base.slice(0, 140);
}

/** 将扩展名映射为飞书 im.v1.file.create 要求的 file_type 枚举。 */
export function resolveFeishuUploadFileType(
  fileName: string,
): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  return EXT_TO_UPLOAD_TYPE[path.extname(fileName).toLowerCase()] ?? 'stream';
}

/** 校验本地真实文件路径不命中敏感凭据、数据库或系统核心目录。 */
function assertSafeLocalReadPath(realPath: string): void {
  const baseName = path.basename(realPath);
  if (pathGuard.是否敏感文件名({ fileName: baseName }) || BLOCKED_PATH_RE.test(realPath)) {
    throw createHttpError(403, `禁止通过飞书外发敏感配置、密钥或系统文件：${baseName}`);
  }
}

/** 校验公网下载 URL 合法性并拦截回环/内网/云元数据 SSRF 地址。 */
function parseSafeRemoteUrl(rawUrl: string): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw createHttpError(400, `非法的远端文件 URL：${rawUrl}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createHttpError(400, '远端文件 URL 仅支持 http:// 或 https:// 协议');
  }
  const host = parsed.hostname.toLowerCase();
  const isPrivate = host === 'localhost' || host.startsWith('127.') || host === '0.0.0.0'
    || /^\[(?:::1?$|::ffff:|f[cd]|fe[89ab])/iu.test(host) || host === '[::]' || host === '[::1]'
    || host.startsWith('169.254.') || host.startsWith('10.') || host.startsWith('192.168.')
    || /^172\.(?:1[6-9]|2\d|3[0-1])\./u.test(host);
  if (isPrivate) throw createHttpError(403, `禁止通过飞书抓取内网或本机地址：${host}`);
  return parsed;
}

/** 解析本地待外发文件路径（绝对路径仅受信任会话，相对路径先查工作区再按需查数据目录）。 */
function resolveLocalFileCandidate(bus: Bus, input: FeishuSendFileInput, rawPath: string): string {
  if (path.isAbsolute(rawPath) || /^[A-Za-z]:/u.test(rawPath)) {
    if (input.allowTrustedLocalPath !== true) throw createHttpError(403, '当前会话无权读取工作区之外的绝对路径');
    return path.resolve(rawPath);
  }
  if (rawPath.split(/[\\/]/u).includes('..')) throw createHttpError(403, `禁止路径穿越段 ..：${rawPath}`);
  let rawWs = 'default';
  if (typeof input.workspace === 'string' && input.workspace.trim().length > 0) rawWs = input.workspace.trim();
  const safeWs = channelPathUtils.sanitizeChannelSegment(rawWs) || 'default';
  const channelsDir = bus.CallFn({
    from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '解析飞书外发文件所在工作区根目录',
  });
  const wsRoot = path.resolve(channelsDir, `ws_${safeWs}`);
  const inWs = path.resolve(wsRoot, rawPath);
  if (pathGuard.严格位于目录内({ rootPath: wsRoot, targetPath: inWs, allowRoot: false }) && fs.existsSync(inWs)) return inWs;
  if (input.allowTrustedLocalPath !== true) return '';
  const dataDir = bus.ReadVal({ from: 'ch_feishu', plugin: 'resources', key: 'root', reason: '解析数据目录下相对文件路径' });
  const inData = path.resolve(dataDir, rawPath);
  if (pathGuard.严格位于目录内({ rootPath: dataDir, targetPath: inData, allowRoot: false }) && fs.existsSync(inData)) {
    return inData;
  }
  return '';
}

async function readRemoteFile(resp: Response): Promise<Buffer> {
  const tooLarge = createHttpError(413, '远端文件超过 30 MiB 飞书上限');
  if (!resp.ok || Number(resp.headers.get('content-length')) > MAX_OUTBOUND_FILE_BYTES) {
    await resp.body?.cancel();
    if (!resp.ok) throw createHttpError(502, '抓取远端文件失败');
    throw tooLarge;
  }
  if (!resp.body) throw createHttpError(400, '远端文件为空');
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = resp.body.getReader();
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return Buffer.concat(chunks, total);
      total += part.value.byteLength;
      if (total > MAX_OUTBOUND_FILE_BYTES) throw tooLarge;
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** 按 5 种来源优先级解析待上传二进制内容与文件名（`base64` > `content` > `attachmentId` > `filePath` > `url`）。 */
async function resolveOutboundPayload(
  bus: Bus, input: FeishuSendFileInput,
): Promise<{ readonly buffer: Buffer; readonly fileName: string }> {
  const explicitName = typeof input.fileName === 'string' ? input.fileName.trim() : '';

  if (typeof input.base64 === 'string' && input.base64.trim().length > 0) {
    let rawB64 = input.base64.trim();
    let inferredExt = '.bin';
    const dataUrlMatch = /^data:([^;,]+);base64,([\s\S]+)$/iu.exec(rawB64);
    if (dataUrlMatch?.[1] && dataUrlMatch[2]) {
      inferredExt = OUTBOUND_MIME_TO_EXT.get(dataUrlMatch[1].trim().toLowerCase()) ?? '.bin';
      rawB64 = dataUrlMatch[2].trim();
    }
    const buffer = Buffer.from(rawB64.replace(/\s+/gu, ''), 'base64');
    assertValidFileBuffer(buffer, 'base64 解码后为空文件', '文件体积超过 30 MiB 飞书上传上限');
    return { buffer, fileName: sanitizeDisplayFileName(explicitName, `file_${String(Date.now())}${inferredExt}`) };
  }

  if (typeof input.content === 'string' && input.content.length > 0) {
    const buffer = Buffer.from(input.content, 'utf8');
    assertValidFileBuffer(buffer, '文本文件为空', '文本文件体积超过 30 MiB 上限');
    return { buffer, fileName: sanitizeDisplayFileName(explicitName, `document_${String(Date.now())}.md`) };
  }

  if (typeof input.attachmentId === 'string' && input.attachmentId.trim().length > 0) {
    const attId = input.attachmentId.trim();
    if (!docs.ATTACHMENT_ID_RE.test(attId)) throw createHttpError(400, '非法附件编号');
    const channelsRoot = bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '查找站内附件实体',
    });
    const cfg = bus.ReadVal({
      from: 'ch_feishu', plugin: 'resources', key: 'config', reason: '确认飞书出站附件归属工作区',
    });
    const bot = cfg.bots.find((item) => item.id === input.botId);
    const workspace = bot?.workspace || 'default';
    if (input.workspace && input.workspace !== workspace) throw createHttpError(403, '禁止跨工作区访问附件');
    const allowedChannelDirs = docs.buildAllowedChannelDirs({ botId: input.botId, workspace });
    const file = docs.locateScopedWebAttachment({ channelsRoot, allowedChannelDirs, attId });
    if (!file) throw createHttpError(404, '找不到站内附件');
    if (file.size > MAX_OUTBOUND_FILE_BYTES) throw createHttpError(413, '附件体积超过 30 MiB 飞书上限');
    const buffer = await pathGuard.读取文件前缀(file.filePath, file.size);
    assertValidFileBuffer(buffer, '目标附件为空文件', '附件体积超过 30 MiB 飞书上限');
    return { buffer, fileName: sanitizeDisplayFileName(explicitName || file.displayName, file.displayName) };
  }

  if (typeof input.filePath === 'string' && input.filePath.trim().length > 0) {
    const rawPath = input.filePath.trim();
    if (rawPath.includes('\0')) throw createHttpError(400, '文件路径不能包含空字节');
    assertSafeLocalReadPath(rawPath);
    const candidatePath = resolveLocalFileCandidate(bus, input, rawPath);
    if (candidatePath.length > 0) assertSafeLocalReadPath(candidatePath);
    if (candidatePath.length === 0 || !fs.existsSync(candidatePath)) {
      throw createHttpError(404, `待发送文件不存在：${path.basename(rawPath)}`);
    }
    if (input.allowTrustedLocalPath !== true) {
      const checked = await pathGuard.解析受控已存在实路径({
        rootPath: path.parse(candidatePath).root, targetPath: candidatePath,
      });
      if (!checked.stat.isFile()) throw createHttpError(400, '目标路径不是普通文件');
    }
    const realPath = fs.realpathSync.native(candidatePath);
    assertSafeLocalReadPath(realPath);
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw createHttpError(400, '目标路径不是普通文件');
    if (stat.size === 0) throw createHttpError(400, '飞书不允许发送 0 字节空文件');
    if (stat.size > MAX_OUTBOUND_FILE_BYTES) {
      throw createHttpError(413, `文件体积 ${String(stat.size)} bytes 超出 30 MiB 飞书上限`);
    }
    const buffer = await pathGuard.读取文件前缀(realPath, stat.size);
    const baseName = path.basename(realPath);
    return { buffer, fileName: sanitizeDisplayFileName(explicitName || baseName, baseName) };
  }

  if (typeof input.url === 'string' && input.url.trim().length > 0) {
    const parsedUrl = parseSafeRemoteUrl(input.url.trim());
    const resp = await fetch(parsedUrl.toString(), {
      signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS), redirect: 'error',
    });
    const buffer = await readRemoteFile(resp);
    assertValidFileBuffer(buffer, '远端文件为空', '远端文件超过 30 MiB 飞书上限');
    const urlBase = decodeURIComponent(path.basename(parsedUrl.pathname || '') || '');
    const ct = ((resp.headers.get('content-type') ?? '').split(';')[0] ?? '').trim().toLowerCase();
    const fallbackExt = OUTBOUND_MIME_TO_EXT.get(ct) ?? '.bin';
    const fallbackName = `remote_${String(Date.now())}${fallbackExt}`;
    return { buffer, fileName: sanitizeDisplayFileName(explicitName || urlBase, fallbackName) };
  }
  throw createHttpError(400, '请至少提供 base64、content、attachmentId、filePath 或 url 之一作为待发送文件来源');
}

/** 决策飞书媒体发送类型。 */
function pickEffectiveMsgType(
  input: FeishuSendFileInput, ext: string, size: number,
): 'image' | 'file' | 'audio' | 'media' | 'post' {
  const isImg = IMAGE_EXTS.has(ext);
  const reqType = input.msgType ?? 'auto';
  if (input.asFile === true || reqType === 'file') return 'file';
  if (reqType === 'post' && isImg) return 'post';
  if (input.asImage === true || reqType === 'image') return 'image';
  if (reqType === 'audio' || (reqType === 'auto' && ext === '.opus')) return 'audio';
  if (reqType === 'media' || (reqType === 'auto' && ext === '.mp4')) return 'media';
  if (reqType === 'auto' && isImg && size <= MAX_INLINE_IMAGE_BYTES) return 'image';
  return 'file';
}

/** 将未知异常转为脱敏 HTTP 错误。 */
function toSanitizedHttpError(err: unknown, secrets: readonly string[]): HttpError {
  const safeMsg = rt.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
  let statusCode = 500;
  if (typeof err === 'object' && err !== null && 'statusCode' in err && typeof err.statusCode === 'number') {
    statusCode = err.statusCode;
  }
  return createHttpError(statusCode, statusCode === 500 ? '飞书发送失败' : safeMsg);
}


// ======================================= 2. 飞书出站消息投递、归档与全媒体/卡片发送引擎 =======================================

/** 将已外发的媒体副本存档至 `channels/ch_feishu_<botId>/YYYY-MM-DD/attachments/` 并按需写入 Web 聊天流留痕。 */
async function archiveAndRecordOutbound(input: {
  readonly bus: Bus;                /** 总线门面 */
  readonly botId: string;           /** 归属机器人 ID */
  readonly sessionId?: string;      /** 可选关联会话 ID */
  readonly fileName: string;        /** 文件名 */
  readonly buffer?: Buffer;         /** 可选二进制内容 */
  readonly summaryLine: string;     /** Web 留痕摘要 */
  readonly recordToWeb: boolean;    /** 是否写入 Web 聊天流 */
}): Promise<string> {
  let savedRelPath = '';
  const safeBot = channelPathUtils.sanitizeChannelSegment(input.botId) || 'default';
  if (input.buffer !== undefined && input.buffer.byteLength > 0) {
    try {
      const relDir = `channels/ch_feishu_${safeBot}/${tracer.FormatDateStamp({ separator: '-' })}/attachments`;
      const absDir = input.bus.CallFn({
        from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir', args: [relDir], reason: '确保飞书出站附件归档目录存在',
      });
      const storedName = `out_${recordUtils.generateId20()}_${input.fileName}`;
      await fsp.writeFile(path.resolve(absDir, storedName), input.buffer);
      savedRelPath = `${relDir}/${storedName}`;
    } catch { savedRelPath = ''; }
  }
  if (!input.recordToWeb) return savedRelPath;
  try {
    const storeOnline = input.bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
      reason: '检查 session-store 是否在线以记录飞书出站留痕',
    });
    if (!storeOnline) return savedRelPath;
    let sid = recordUtils.generateId20();
    if (typeof input.sessionId === 'string' && recordUtils.ID20_RE.test(input.sessionId.trim())) {
      sid = input.sessionId.trim();
    }
    let noteText = input.summaryLine;
    if (savedRelPath.length > 0) noteText = `${input.summaryLine}\n[附件已归档: ${savedRelPath}]`;
    await input.bus.CallFn({
      from: 'ch_feishu', plugin: 'sessionStore', fn: 'recordExternalMessage',
      args: [{
        sessionId: sid, botId: input.botId, workspaceId: 'default', channel: 'feishu',
        model: 'feishu/outbound', role: 'assistant', text: noteText, state: 'done',
      }],
      reason: '同步飞书出站文件/卡片记录至玄圭AI 聊天流供审计',
    });
  } catch { /* Web 留痕失败不影响飞书发送回执 */ }
  return savedRelPath;
}

/** 上传图片缓冲区到飞书并返回 `image_key`。 */
async function uploadFeishuImageKey(client: larkSdk.Client, image: Buffer): Promise<string> {
  const res = await client.im.v1.image.create({ data: { image_type: 'message', image } });
  return recordUtils.readStringField({ record: recordUtils.toPlainObject(res), keys: ['image_key'] });
}

/** 尝试上传视频封面图并返回 `image_key`（失败或超限时静默降级为空串）。 */
async function uploadOptionalVideoCover(client: larkSdk.Client, coverBase64: string | undefined): Promise<string> {
  if (typeof coverBase64 !== 'string' || coverBase64.trim().length === 0) return '';
  try {
    const coverBuf = Buffer.from(coverBase64.replace(/^data:[^;]+;base64,/iu, '').trim(), 'base64');
    if (coverBuf.byteLength === 0 || coverBuf.byteLength > MAX_INLINE_IMAGE_BYTES) return '';
    return await uploadFeishuImageKey(client, coverBuf);
  } catch { return ''; }
}

/** 尝试将本地图片作为 `image` 或 `post` 图文投递飞书；失败返回 `undefined` 以便自动降级为原文件发送。 */
async function tryDeliverImageOrPost(input: {
  readonly client: larkSdk.Client;             /** 飞书客户端 */
  readonly chatId: string;                     /** 目标聊天 ID */
  readonly effectiveType: 'image' | 'post';    /** 发送模式 */
  readonly buffer: Buffer;                     /** 图片二进制内容 */
  readonly fileName: string;                   /** 文件名 */
  readonly title: string;                      /** 富文本标题 */
  readonly caption: string;                    /** 附带说明文本 */
  readonly replyToMessageId?: string;          /** 可选引用消息 ID */
}) {
  try {
    const imageKey = await uploadFeishuImageKey(input.client, input.buffer);
    if (imageKey.length === 0) throw new Error('飞书图片上传未返回 image_key');
    let contentJson = JSON.stringify({ image_key: imageKey });
    if (input.effectiveType === 'post') {
      const captionLines = input.caption.length > 0 ? input.caption.split(/\r?\n/u) : [];
      const paragraphs: Array<Array<Record<string, string>>> = captionLines.map(
        (line) => [{ tag: 'text', text: line }],
      );
      paragraphs.push([{ tag: 'img', image_key: imageKey }]);
      contentJson = JSON.stringify({ zh_cn: { title: input.title || input.fileName, content: paragraphs } });
    }
    const sentMsgId = await rt.deliverFeishuMessage({
      client: input.client, chatId: input.chatId, msgType: input.effectiveType,
      contentJson, replyToMessageId: input.replyToMessageId,
    });
    return { imageKey, sentMsgId, finalMsgType: input.effectiveType };
  } catch { return undefined; }
}

/** 上传并发送飞书图片、文档、语音、视频或图文富文本消息（支持自动降级与出站归档留痕）。 */
export async function sendOutboundFile(params: {
  readonly bus: Bus;                           /** 总线门面 */
  readonly entry: rt.FeishuAppRuntimeEntry;    /** 应用运行条目 */
  readonly resolvedBotId: string;              /** 解析后的机器人 ID */
  readonly secrets: readonly string[];         /** 脱敏密钥列表 */
  readonly input: FeishuSendFileInput;         /** 发送入参 */
}): Promise<FeishuSendFileResult> {
  const { bus, entry, resolvedBotId, secrets, input } = params;
  const client = entry.client;
  if (client === undefined) throw createHttpError(503, '飞书应用客户端未就绪，无法发送文件');
  const chatId = input.chatId.trim();
  if (chatId.length === 0) throw createHttpError(400, 'sendFile 要求非空 chatId');

  try {
    const { buffer, fileName } = await resolveOutboundPayload(bus, { ...input, botId: resolvedBotId });
    const caption = typeof input.caption === 'string' ? input.caption.trim() : '';
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    let effectiveType = pickEffectiveMsgType(input, path.extname(fileName).toLowerCase(), buffer.byteLength);
    let fileKey = '';
    let imageKey = '';
    let sentMsgId = '';
    let finalMsgType: string = effectiveType;

    if (effectiveType === 'image' || effectiveType === 'post') {
      const imgDelivery = await tryDeliverImageOrPost({
        client, chatId, effectiveType, buffer, fileName, title, caption, replyToMessageId: input.replyToMessageId,
      });
      if (imgDelivery !== undefined) {
        imageKey = imgDelivery.imageKey;
        sentMsgId = imgDelivery.sentMsgId;
        finalMsgType = imgDelivery.finalMsgType;
      } else { effectiveType = 'file'; }
    }

    const needFileUpload = effectiveType === 'audio' || effectiveType === 'media' || effectiveType === 'file';
    const deliver = (msgType: string, payload: Record<string, string>): Promise<string> => rt.deliverFeishuMessage({
      client, chatId, msgType, contentJson: JSON.stringify(payload), replyToMessageId: input.replyToMessageId,
    });
    if (needFileUpload) {
      let uploadType = resolveFeishuUploadFileType(fileName);
      if (effectiveType === 'audio') uploadType = 'opus';
      else if (effectiveType === 'media') uploadType = 'mp4';
      let duration: number | undefined;
      if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0) {
        duration = Math.floor(input.durationMs);
      }
      const uploadData: {
        file_type: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';    /** 飞书上传类型 */
        file_name: string;                                                       /** 展示文件名 */
        file: Buffer;                                                            /** 文件二进制内容 */
        duration?: number;                                                       /** 可选时长毫秒 */
      } = { file_type: uploadType, file_name: fileName, file: buffer };
      if (duration !== undefined) uploadData.duration = duration;
      const fileRes = await client.im.v1.file.create({ data: uploadData });
      fileKey = recordUtils.readStringField({ record: recordUtils.toPlainObject(fileRes), keys: ['file_key'] });
      if (fileKey.length === 0) throw new Error('飞书文件上传未返回有效 file_key');
    }

    if (needFileUpload && effectiveType === 'media') {
      imageKey = await uploadOptionalVideoCover(client, input.coverBase64);
      const mediaPayload: Record<string, string> = { file_key: fileKey };
      if (imageKey.length > 0) mediaPayload.image_key = imageKey;
      try {
        sentMsgId = await deliver('media', mediaPayload);
        finalMsgType = 'media';
      } catch {
        sentMsgId = await deliver('file', { file_key: fileKey });
        finalMsgType = 'file';
      }
    } else if (needFileUpload) {
      finalMsgType = effectiveType === 'audio' ? 'audio' : 'file';
      sentMsgId = await deliver(finalMsgType, { file_key: fileKey });
    }

    const messageIds: string[] = sentMsgId.length > 0 ? [sentMsgId] : [];
    if (caption.length > 0 && finalMsgType !== 'post') {
      const capRes = await rt.sendReply({ client, chatId, text: caption });
      messageIds.push(...capRes.messageIds);
    }
    const typeLabel = finalMsgType === 'image' || finalMsgType === 'post' ? '图片' : '文件';
    const summaryBase = `[已向飞书发送${typeLabel}: ${fileName} (${String(buffer.byteLength)} bytes)]`;
    const summaryLine = caption.length > 0 ? `${summaryBase}\n${caption}` : summaryBase;
    const savedRelPath = await archiveAndRecordOutbound({
      bus, botId: resolvedBotId, sessionId: input.sessionId, fileName, buffer,
      summaryLine, recordToWeb: input.recordToWeb !== false,
    });
    return {
      ok: true, appIdPrefix: entry.appIdPrefix, botId: resolvedBotId, chatId,
      msgType: finalMsgType, messageId: sentMsgId, messageIds, fileKey, fileName, sizeBytes: buffer.byteLength,
      ...(imageKey.length > 0 ? { imageKey } : {}),
      ...(savedRelPath.length > 0 ? { savedRelPath } : {}),
    };
  } catch (err) { throw toSanitizedHttpError(err, secrets); }
}

/** 发送飞书交互式 Markdown 卡片消息。 */
export async function sendOutboundCard(params: {
  readonly bus: Bus;                           /** 总线门面 */
  readonly entry: rt.FeishuAppRuntimeEntry;    /** 应用运行条目 */
  readonly resolvedBotId: string;              /** 解析后的机器人 ID */
  readonly secrets: readonly string[];         /** 脱敏密钥列表 */
  readonly input: FeishuSendCardInput;         /** 卡片发送入参 */
}): Promise<FeishuSendCardResult> {
  const { bus, entry, resolvedBotId, secrets, input } = params;
  const client = entry.client;
  if (client === undefined) throw createHttpError(503, '飞书应用客户端未就绪，无法发送卡片');
  const chatId = input.chatId.trim();
  const markdown = input.markdown.trim();
  if (chatId.length === 0 || markdown.length === 0) throw createHttpError(400, 'sendCard 要求非空 chatId 与 markdown');

  try {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const rawTpl = typeof input.template === 'string' ? input.template.trim().toLowerCase() : 'blue';
    const template = ALLOWED_CARD_TEMPLATES.has(rawTpl) ? rawTpl : 'blue';
    const cardPayload: Record<string, unknown> = {
      schema: '2.0', config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: rt.normalizeCjkBoldMarkdown(markdown) }] },
    };
    if (title.length > 0) cardPayload.header = { template, title: { tag: 'plain_text', content: title } };
    const messageId = await rt.deliverFeishuMessage({
      client, chatId, msgType: 'interactive', contentJson: JSON.stringify(cardPayload),
      replyToMessageId: input.replyToMessageId,
    });
    const summaryLine = title.length > 0 ? `[飞书卡片 · ${title}]\n${markdown}` : `[飞书卡片]\n${markdown}`;
    await archiveAndRecordOutbound({
      bus, botId: resolvedBotId, sessionId: input.sessionId, fileName: 'card.md',
      summaryLine, recordToWeb: input.recordToWeb !== false,
    });
    return { ok: true, appIdPrefix: entry.appIdPrefix, botId: resolvedBotId, chatId, messageId };
  } catch (err) { throw toSanitizedHttpError(err, secrets); }
}


// ======================================= 3. Cordis ChFeishu 渠道服务类 =======================================

/** Cordis 飞书多应用渠道服务：负责入站事件调度、去重落盘、主动出站发送与连接状态观测。 */
export class ChFeishu extends cordis.Service {
  static inject = ['resources', 'store', 'bots'];

  static manifest: ModuleManifest = {
    name: 'ch_feishu', serviceKey: 'feishu',
    summary: '飞书多应用 WS 长连接渠道插件（去重、媒体落盘、安全隔离与连发合并）',
    inject: ['resources', 'store', 'bots'], emits: [], listens: [],
    exports: [
      { name: 'status', kind: 'method', description: '查询飞书多应用脱敏运行状态快照' },
      { name: 'reconnect', kind: 'method', description: '触发指定或全部启用飞书应用重连' },
      { name: 'sendText', kind: 'method', description: '向飞书聊天分片发送纯文本消息' },
      { name: 'sendFile', kind: 'method', description: '向飞书聊天上传并发送图片、文档、音视频或富文本图文消息' },
      { name: 'sendCard', kind: 'method', description: '向飞书聊天发送交互式 Markdown 消息卡片' },
    ],
  };

  private readonly bus: Bus;
  private disposed = false;
  private readonly feishuConfig: rt.FeishuConfig;
  private readonly dedupe: dedupeStore.FeishuDedupeStore;
  private readonly runtime: rt.FeishuClientRuntime;
  private readonly pendingReactions = new Map<string, {
    readonly entry: rt.FeishuAppRuntimeEntry;    /** 所属应用 */
    readonly chatId: string;                     /** 聊天编号 */
    readonly reactionId: string;                 /** 待撤回的表情编号 */
    readonly expiresAt: number;                  /** 中继回复的最晚等待时间 */
  }>();

  /** 构造飞书渠道插件：校验 A3 传入的配置、初始化去重表与运行时并在卸载时释放全部长连接。 */
  constructor(
    ctx: cordis.Context,
    config: {
      readonly bus: Bus;                            /** 总线门面 */
      readonly snapshot: ConfigSnapshot;            /** 启动配置快照 */
      readonly sdkFactory?: rt.FeishuSdkFactory;    /** 可选自定义 SDK 工厂 */
    },
  ) {
    super(ctx, 'feishu');
    this.bus = config.bus;
    this.feishuConfig = rt.parseFeishuConfig({ config: config.snapshot });
    this.warnIfWhitelistEmpty();
    this.dedupe = new dedupeStore.FeishuDedupeStore({ bus: this.bus });
    this.dedupe.startAutoCleanup();
    this.runtime = new rt.FeishuClientRuntime({
      feishuConfig: this.feishuConfig, sdkFactory: config.sdkFactory,
      onInboundEvent: async ({ entry, event }) => {
        if (this.disposed) return;
        await handleInboundEvent({
          bus: this.bus, entry, event, config: this.feishuConfig,
          runtime: this.runtime, dedupe: this.dedupe, pending: this.pendingReactions,
        });
      },
    });
    const cleanup = setInterval(() => {
      for (const [id, item] of this.pendingReactions) {
        if (item.expiresAt <= Date.now()) void this.clearPendingReactions(item.chatId, id);
      }
    }, 60_000);
    cleanup.unref();
    this.ctx.effect(() => async () => {
      clearInterval(cleanup);
      this.pendingReactions.clear();
      this.disposed = true;
      this.dedupe.stop();
      await this.runtime.stopAll();
    });
  }

  /** 由 A1 显式启动连接，断线重连和关闭由渠道管理。 */
  async startAll(): Promise<void> {
    if (!this.disposed && this.feishuConfig.enabled) await this.runtime.startAll();
  }

  /** 启动阶段检查各启用应用的白名单配置，全空且未允许全员时输出明确安全警告。 */
  private warnIfWhitelistEmpty(): void {
    if (!this.feishuConfig.enabled) return;
    for (const app of this.feishuConfig.apps) {
      if (
        app.enabled && this.feishuConfig.ownerOpenIds.length === 0
        && app.allowedOpenIds.length === 0 && app.allowAllUsers !== true
      ) {
        const masked = rt.maskAppId({ appId: app.appId });
        console.warn(
          `[ch_feishu] 安全警告：app=${masked} 的 owner_open_ids 与 allowed_open_ids 均为空`
          + '且未开启 allow_all_users，将拒绝全部入站消息',
        );
      }
    }
  }

  /** 返回飞书渠道全部应用的脱敏状态快照。 */
  status(): FeishuStatusSnapshot { return this.runtime.getStatus(); }

  /** 触发指定或全部已启用飞书应用重建长连接。 */
  reconnect(input: FeishuReconnectInput = {}): Promise<FeishuReconnectResult> {
    return this.runtime.reconnect(input);
  }

  /** 撤回指定聊天或被回复消息上仍挂起的 Typing 敲键盘表情。 */
  private async clearPendingReactions(chatId: string, replyToMessageId?: string): Promise<void> {
    const cleanReplyId = (replyToMessageId ?? '').trim();
    const targets: { msgId: string; entry: rt.FeishuAppRuntimeEntry; reactionId: string }[] = [];
    for (const [mId, item] of this.pendingReactions.entries()) {
      if (item.chatId !== chatId || (cleanReplyId && mId !== cleanReplyId)) continue;
      this.pendingReactions.delete(mId);
      targets.push({ msgId: mId, entry: item.entry, reactionId: item.reactionId });
    }
    for (const t of targets) {
      try { await this.runtime.deleteTypingReaction({ entry: t.entry, messageId: t.msgId, reactionId: t.reactionId }); }
      catch { /* 忽略撤回表情偶发异常 */ }
    }
  }

  /** 主动向指定飞书聊天发送自动分片纯文本消息。 */
  async sendText(input: FeishuSendTextInput): Promise<FeishuSendTextResult> {
    if (this.disposed) throw new Error('飞书渠道服务已停机');
    const cleanChatId = input.chatId.trim();
    if (cleanChatId.length === 0) throw new Error('sendText 要求非空 chatId');
    if (input.text.trim().length === 0) throw new Error('sendText 要求非空 text');
    const entry = this.runtime.resolveEntry({ appId: input.appId, botId: input.botId });
    if (entry === undefined || entry.client === undefined) throw new Error('飞书应用客户端未就绪，无法发送消息');
    const sendRes = await rt.sendReply({
      client: entry.client, chatId: cleanChatId, text: input.text, replyToMessageId: input.replyToMessageId,
    });
    void this.clearPendingReactions(cleanChatId, input.replyToMessageId);
    return { ok: true, chunks: sendRes.chunks, messageIds: sendRes.messageIds };
  }

  /** 解析出站文件/卡片归属机器人与就绪飞书客户端条目。 */
  private resolveOutboundTarget(
    chatId: string, appId: string | undefined, botId: string | undefined, errMsg: string,
  ): { readonly entry: rt.FeishuAppRuntimeEntry; readonly resolvedBotId: string; readonly secrets: string[] } {
    if (this.disposed) throw new Error('飞书渠道服务已停机');
    const liveCfg = this.bus.ReadVal({
      from: 'ch_feishu', plugin: 'resources', key: 'config', reason: '解析飞书出站归属机器人',
    });
    const bound = channelPathUtils.resolveBoundFeishuBot({ bots: liveCfg.bots, chatId, senderOpenId: chatId });
    const entry = this.runtime.resolveEntry({ appId, botId: botId || bound?.id });
    if (entry === undefined || entry.client === undefined) throw createHttpError(503, errMsg);
    let resolvedBotId = bound ? bound.id : entry.app.botId;
    if (typeof botId === 'string' && botId.trim().length > 0) resolvedBotId = botId.trim();
    return { entry, resolvedBotId, secrets: this.feishuConfig.apps.map((item) => item.appSecret) };
  }

  /** 主动向飞书聊天上传并发送图片、文档、语音、视频或富文本图文消息。 */
  async sendFile(input: FeishuSendFileInput): Promise<FeishuSendFileResult> {
    const target = this.resolveOutboundTarget(input.chatId, input.appId, input.botId, '飞书应用客户端未就绪，无法发送文件');
    const res = await sendOutboundFile({ bus: this.bus, ...target, input });
    void this.clearPendingReactions(input.chatId.trim(), input.replyToMessageId);
    return res;
  }

  /** 主动向飞书聊天发送交互式 Markdown 消息卡片。 */
  async sendCard(input: FeishuSendCardInput): Promise<FeishuSendCardResult> {
    const target = this.resolveOutboundTarget(input.chatId, input.appId, input.botId, '飞书应用客户端未就绪，无法发送卡片');
    const res = await sendOutboundCard({ bus: this.bus, ...target, input });
    void this.clearPendingReactions(input.chatId.trim(), input.replyToMessageId);
    return res;
  }
}
