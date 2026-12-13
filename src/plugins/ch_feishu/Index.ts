/**
 * 积木 AI 飞书渠道插件主入口与全媒体出站引擎（Cordis Service: `feishu`，插件名 `ch_feishu`）：
 * 1. 承接多应用入站事件：白名单过滤、SQLite 复合主键原子去重、Typing 表情管理、流式媒体落盘与 1 秒连发合帧；
 * 2. 提供全媒体出站发送引擎：支持 5 种来源（`base64` / `content` / `attachmentId` / `filePath` / `url`）与
 *    6 种飞书消息形态（`image` / `file` / `audio` / `media` / `post` / `card`），并内置敏感路径与 SSRF 硬防线；
 * 3. 核心导出：`ChFeishu`、`MAX_OUTBOUND_FILE_BYTES`、`resolveFeishuUploadFileType`、`sendOutboundFile`、`sendOutboundCard`。
 * 上游调用方：`src/plugins/Index.ts`、`builtin-tools/CompanionOps.ts`、`ch_web_api/FeatureRoutes.ts`；
 * 下游依赖：`ClientRuntime.ts`、`DedupeStore.ts`、`utils/BoardAndRoomUtils.ts`、`utils/PathGuard.ts`。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import * as tracer from '../../trace/Tracer.ts';
import type {
  FeishuReconnectInput,
  FeishuReconnectResult,
  FeishuSendCardInput,
  FeishuSendCardResult,
  FeishuSendFileInput,
  FeishuSendFileResult,
  FeishuSendTextInput,
  FeishuSendTextResult,
  FeishuStatusSnapshot,
  ModuleManifest,
} from '../../types/Types.ts';
import * as channelPathUtils from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as rt from './ClientRuntime.ts';
import * as dedupeStore from './DedupeStore.ts';

//==========================================================
//  1. 出站媒体常量、安全校验与多来源加载器
//==========================================================

/** 飞书单文件上传硬上限（30 MiB）。 */
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
/** 飞书内嵌预览图片硬上限（10 MiB，超出自动降级为原文件发送）。 */
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
/** 抓取公网 URL 远端文件的请求超时上限（20 秒）。 */
const REMOTE_FETCH_TIMEOUT_MS = 20_000;
/** 站内附件编号 `att_YYYYMMDD...` 合法性正则。 */
const ATTACHMENT_ID_RE = /^att_(\d{8})\d{6,}_[a-z0-9]{4,16}$/iu;
/** 支持飞书内嵌预览的常见图片扩展名集合。 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
/** 飞书交互卡片标题栏允许的色系模板白名单。 */
const ALLOWED_CARD_TEMPLATES = new Set([
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange',
  'red', 'carmine', 'violet', 'purple', 'indigo', 'grey', 'default',
]);
/** 出站媒体 MIME 类型到默认扩展名的映射表。 */
const OUTBOUND_MIME_TO_EXT = new Map<string, string>([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['image/bmp', '.bmp'], ['application/pdf', '.pdf'], ['application/zip', '.zip'], ['audio/ogg', '.opus'],
  ['audio/opus', '.opus'], ['audio/mpeg', '.mp3'], ['video/mp4', '.mp4'], ['text/markdown', '.md'],
  ['text/csv', '.csv'], ['application/json', '.json'], ['text/plain', '.txt'],
]);
/** 禁止通过飞书外发的本机敏感凭据、配置、数据库与系统目录正则黑名单。 */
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

/** 携带 HTTP 状态码的飞书出站业务错误类型（供 Web API 直接透传状态码）。 */
type HttpError = Error & { statusCode: number };

/** 构造带 HTTP 状态码的业务错误对象。 */
function createHttpError(statusCode: number, message: string): HttpError {
  const err = new Error(message) as HttpError;
  err.statusCode = statusCode;
  return err;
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
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx' || ext === '.csv') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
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
  try { parsed = new URL(rawUrl); }
  catch { throw createHttpError(400, `非法的远端文件 URL：${rawUrl}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createHttpError(400, '远端文件 URL 仅支持 http:// 或 https:// 协议');
  }
  const host = parsed.hostname.toLowerCase();
  const isPrivateHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
    || host.startsWith('169.254.') || host.startsWith('10.') || host.startsWith('192.168.')
    || /^172\.(?:1[6-9]|2\d|3[0-1])\./u.test(host);
  if (isPrivateHost) throw createHttpError(403, `禁止通过飞书抓取内网或本机地址：${host}`);
  return parsed;
}

/**
 * 按 5 种来源优先级解析待上传二进制内容与文件名（`base64` > `content` > `attachmentId` > `filePath` > `url`）。
 * 安全边界：拦截 `..` 路径穿越、非受信任会话读绝对路径、敏感凭据文件与内网 SSRF 地址，严格执行 30 MiB 硬上限。
 */
async function resolveOutboundPayload(
  bus: Bus, input: FeishuSendFileInput,
): Promise<{ readonly buffer: Buffer; readonly fileName: string }> {
  const explicitName = typeof input.fileName === 'string' ? input.fileName.trim() : '';


  // 1. 来源一：Base64 字符串或 data URL
  if (typeof input.base64 === 'string' && input.base64.trim().length > 0) {
    let rawB64 = input.base64.trim();
    let inferredExt = '.bin';
    const dataUrlMatch = /^data:([^;,]+);base64,([\s\S]+)$/iu.exec(rawB64);
    if (dataUrlMatch !== null && dataUrlMatch[1] !== undefined && dataUrlMatch[2] !== undefined) {
      inferredExt = OUTBOUND_MIME_TO_EXT.get(dataUrlMatch[1].trim().toLowerCase()) ?? '.bin';
      rawB64 = dataUrlMatch[2].trim();
    }
    const buffer = Buffer.from(rawB64.replace(/\s+/gu, ''), 'base64');
    if (buffer.byteLength === 0) throw createHttpError(400, 'base64 解码后为空文件');
    if (buffer.byteLength > MAX_OUTBOUND_FILE_BYTES) throw createHttpError(413, '文件体积超过 30 MiB 飞书上传上限');
    return { buffer, fileName: sanitizeDisplayFileName(explicitName, `file_${String(Date.now())}${inferredExt}`) };
  }


  // 2. 来源二：UTF-8 纯文本正文直出文件
  if (typeof input.content === 'string' && input.content.length > 0) {
    const buffer = Buffer.from(input.content, 'utf8');
    if (buffer.byteLength > MAX_OUTBOUND_FILE_BYTES) throw createHttpError(413, '文本文件体积超过 30 MiB 上限');
    return { buffer, fileName: sanitizeDisplayFileName(explicitName, `document_${String(Date.now())}.md`) };
  }


  // 3. 来源三：站内已上传附件 ID（att_YYYYMMDD...）按日期目录定位实体
  if (typeof input.attachmentId === 'string' && input.attachmentId.trim().length > 0) {
    const attId = input.attachmentId.trim();
    const match = ATTACHMENT_ID_RE.exec(attId);
    if (match === null || match[1] === undefined) throw createHttpError(400, `非法附件编号：${attId}`);
    const dp = match[1];
    const dayFolder = `${dp.slice(0, 4)}-${dp.slice(4, 6)}-${dp.slice(6, 8)}`;
    const channelsRoot = bus.CallFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '查找站内附件实体',
    });
    for (const ent of await fsp.readdir(channelsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || (!ent.name.startsWith('ch_bot_') && !ent.name.startsWith('ws_'))) continue;
      const attDir = path.resolve(channelsRoot, ent.name, dayFolder, 'attachments');
      const metaFile = path.resolve(attDir, `${attId}.meta.json`);
      if (!fs.existsSync(metaFile)) continue;
      const metaRawText = await fsp.readFile(metaFile, 'utf8');
      const meta = recordUtils.toPlainObject(JSON.parse(metaRawText) as unknown);
      const storedExt = recordUtils.readStringField({ record: meta, keys: ['ext'] }) || '.bin';
      const entityPath = path.resolve(attDir, `${attId}${storedExt}`);
      if (!pathGuard.严格位于目录内({ rootPath: attDir, targetPath: entityPath, allowRoot: false })) continue;
      const buffer = await fsp.readFile(entityPath);
      if (buffer.byteLength === 0) throw createHttpError(400, '目标附件为空文件');
      if (buffer.byteLength > MAX_OUTBOUND_FILE_BYTES) throw createHttpError(413, '附件体积超过 30 MiB 飞书上限');
      const metaFileName = recordUtils.readStringField({ record: meta, keys: ['fileName', 'name'] });
      const origName = metaFileName || `${attId}${storedExt}`;
      return { buffer, fileName: sanitizeDisplayFileName(explicitName || origName, origName) };
    }
    throw createHttpError(404, `找不到站内附件：${attId}`);
  }


  // 4. 来源四：本地工作区相对路径或受信任主人绝对路径（双重敏感路径与真实路径校验）
  if (typeof input.filePath === 'string' && input.filePath.trim().length > 0) {
    const rawPath = input.filePath.trim();
    if (rawPath.includes('\0')) throw createHttpError(400, '文件路径不能包含空字节');
    assertSafeLocalReadPath(rawPath);
    const isAbs = path.isAbsolute(rawPath) || /^[A-Za-z]:/u.test(rawPath);
    let candidatePath = '';
    if (isAbs) {
      if (input.allowTrustedLocalPath !== true) throw createHttpError(403, '当前会话无权读取工作区之外的绝对路径');
      candidatePath = path.resolve(rawPath);
    }
    if (!isAbs) {
      if (rawPath.split(/[\\/]/u).includes('..')) throw createHttpError(403, `禁止路径穿越段 ..：${rawPath}`);
      let rawWs = 'default';
      if (typeof input.workspace === 'string' && input.workspace.trim().length > 0) rawWs = input.workspace.trim();
      const safeWs = channelPathUtils.sanitizeChannelSegment(rawWs) || 'default';
      const channelsDir = bus.CallFn({
        from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '解析飞书外发文件所在工作区根目录',
      });
      const wsRoot = path.resolve(channelsDir, `ws_${safeWs}`);
      const inWs = path.resolve(wsRoot, rawPath);
      if (pathGuard.严格位于目录内({ rootPath: wsRoot, targetPath: inWs, allowRoot: false }) && fs.existsSync(inWs)) {
        candidatePath = inWs;
      }
    }
    if (!isAbs && candidatePath.length === 0 && input.allowTrustedLocalPath === true) {
      const dataDir = bus.ReadVal({ from: 'ch_feishu', plugin: 'resources', key: 'root', reason: '解析数据目录下相对文件路径' });
      const inData = path.resolve(dataDir, rawPath);
      if (pathGuard.严格位于目录内({ rootPath: dataDir, targetPath: inData, allowRoot: false }) && fs.existsSync(inData)) {
        candidatePath = inData;
      }
    }
    if (candidatePath.length > 0) assertSafeLocalReadPath(candidatePath);
    if (candidatePath.length === 0 || !fs.existsSync(candidatePath)) {
      throw createHttpError(404, `待发送文件不存在：${path.basename(rawPath)}`);
    }
    const realPath = fs.realpathSync.native(candidatePath);
    assertSafeLocalReadPath(realPath);
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw createHttpError(400, '目标路径不是普通文件');
    if (stat.size === 0) throw createHttpError(400, '飞书不允许发送 0 字节空文件');
    if (stat.size > MAX_OUTBOUND_FILE_BYTES) {
      throw createHttpError(413, `文件体积 ${String(stat.size)} bytes 超出 30 MiB 飞书上限`);
    }
    const buffer = await fsp.readFile(realPath);
    const baseName = path.basename(realPath);
    return { buffer, fileName: sanitizeDisplayFileName(explicitName || baseName, baseName) };
  }


  // 5. 来源五：公网 HTTP(S) 直链抓取（已由 parseSafeRemoteUrl 拦截内网 SSRF）
  if (typeof input.url === 'string' && input.url.trim().length > 0) {
    const parsedUrl = parseSafeRemoteUrl(input.url.trim());
    const resp = await fetch(parsedUrl.toString(), { signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS) });
    if (!resp.ok) throw createHttpError(502, `抓取远端文件失败：HTTP ${String(resp.status)}`);
    const rawArrBuf = await resp.arrayBuffer();
    const buffer = Buffer.from(rawArrBuf);
    if (buffer.byteLength === 0) throw createHttpError(400, '远端文件为空');
    if (buffer.byteLength > MAX_OUTBOUND_FILE_BYTES) throw createHttpError(413, '远端文件超过 30 MiB 飞书上限');
    const urlBase = decodeURIComponent(path.basename(parsedUrl.pathname || '') || '');
    const ct = ((resp.headers.get('content-type') ?? '').split(';')[0] ?? '').trim().toLowerCase();
    const fallbackExt = OUTBOUND_MIME_TO_EXT.get(ct) ?? '.bin';
    const fileName = sanitizeDisplayFileName(explicitName || urlBase, `remote_${String(Date.now())}${fallbackExt}`);
    return { buffer, fileName };
  }

  throw createHttpError(400, '请至少提供 base64、content、attachmentId、filePath 或 url 之一作为待发送文件来源');
}

/** 通过 message.reply（优先，失败自动回退 message.create）投递单条飞书消息。 */
async function deliverFeishuMessage(input: {
  readonly client: larkSdk.Client;       /** 飞书客户端 */
  readonly chatId: string;               /** 目标聊天 ID */
  readonly msgType: string;              /** 消息类型 */
  readonly contentJson: string;          /** JSON 正文 */
  readonly replyToMessageId?: string;    /** 可选引用消息 ID */
}): Promise<string> {
  const receiveIdType: 'chat_id' | 'open_id' = input.chatId.startsWith('ou_') ? 'open_id' : 'chat_id';
  const replyTarget = typeof input.replyToMessageId === 'string' ? input.replyToMessageId.trim() : '';
  if (replyTarget.length > 0) {
    try {
      const r = await input.client.im.v1.message.reply({
        path: { message_id: replyTarget }, data: { msg_type: input.msgType, content: input.contentJson },
      });
      if (r.code === undefined || r.code === 0) {
        return recordUtils.readTextWithFallback({
          record: recordUtils.toPlainObject(r.data), keys: ['message_id'], fallback: '',
        });
      }
    } catch { /* 引用回复失败无缝回退直发 */ }
  }
  const c = await input.client.im.v1.message.create({
    params: { receive_id_type: receiveIdType },
    data: { receive_id: input.chatId, msg_type: input.msgType, content: input.contentJson },
  });
  if (typeof c.code === 'number' && c.code !== 0) {
    throw new Error(`飞书消息发送失败: code=${String(c.code)} ${String(c.msg ?? '')}`.trim());
  }
  return recordUtils.readStringField({ record: recordUtils.toPlainObject(c.data), keys: ['message_id'] });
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
  return createHttpError(statusCode, safeMsg);
}

//==========================================================
//  2. 飞书出站消息投递、归档与全媒体/卡片发送引擎
//==========================================================

/** 将已外发的媒体副本存档至 `channels/ch_feishu_<botId>/YYYY-MM-DD/attachments/` 并按需写入 Web 聊天流留痕。 */
async function archiveAndRecordOutbound(input: {
  readonly bus: Bus;                   /** 总线门面 */
  readonly botId: string;              /** 归属机器人 ID */
  readonly sessionId?: string;         /** 可选关联会话 ID */
  readonly fileName: string;           /** 文件名 */
  readonly buffer?: Buffer;            /** 可选二进制内容 */
  readonly summaryLine: string;        /** Web 留痕摘要 */
  readonly recordToWeb: boolean;       /** 是否写入 Web 聊天流 */
}): Promise<string> {
  // 1. 若携带二进制载荷则写入当日渠道附件目录归档
  let savedRelPath = '';
  const safeBot = channelPathUtils.sanitizeChannelSegment(input.botId) || 'default';
  if (input.buffer !== undefined && input.buffer.byteLength > 0) {
    try {
      const dayDir = tracer.FormatDateStamp({ separator: '-' });
      const relDir = `channels/ch_feishu_${safeBot}/${dayDir}/attachments`;
      const absDir = input.bus.CallFn({
        from: 'ch_feishu', plugin: 'resources', fn: 'getRuntimeDir', args: [relDir], reason: '确保飞书出站附件归档目录存在',
      });
      const storedName = `out_${recordUtils.generateId20()}_${input.fileName}`;
      await fsp.writeFile(path.resolve(absDir, storedName), input.buffer);
      savedRelPath = `${relDir}/${storedName}`;
    } catch { savedRelPath = ''; }
  }
  if (!input.recordToWeb) return savedRelPath;


  // 2. 当 session-store 在线时将外发记录镜像写入 Web 聊天流供审计回溯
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

/** 尝试上传视频封面图并返回 `image_key`（失败或超限时静默降级为空串）。 */
async function uploadOptionalVideoCover(client: larkSdk.Client, coverBase64: string | undefined): Promise<string> {
  if (typeof coverBase64 !== 'string' || coverBase64.trim().length === 0) return '';
  try {
    const coverBuf = Buffer.from(coverBase64.replace(/^data:[^;]+;base64,/iu, '').trim(), 'base64');
    if (coverBuf.byteLength === 0 || coverBuf.byteLength > MAX_INLINE_IMAGE_BYTES) return '';
    const covRes = await client.im.v1.image.create({ data: { image_type: 'message', image: coverBuf } });
    return recordUtils.readStringField({ record: recordUtils.toPlainObject(covRes), keys: ['image_key'] });
  } catch {
    return '';
  }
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
}): Promise<{ readonly imageKey: string; readonly sentMsgId: string; readonly finalMsgType: string } | undefined> {
  try {
    const imgRes = await input.client.im.v1.image.create({ data: { image_type: 'message', image: input.buffer } });
    const imageKey = recordUtils.readStringField({ record: recordUtils.toPlainObject(imgRes), keys: ['image_key'] });
    if (imageKey.length === 0) throw new Error('飞书图片上传未返回 image_key');
    if (input.effectiveType === 'post') {
      const captionLines = input.caption.length > 0 ? input.caption.split(/\r?\n/u) : [];
      const paragraphs: Array<Array<Record<string, string>>> = captionLines.map(
        (line) => [{ tag: 'text', text: line }],
      );
      paragraphs.push([{ tag: 'img', image_key: imageKey }]);
      const postContent = JSON.stringify({ zh_cn: { title: input.title || input.fileName, content: paragraphs } });
      const sentMsgId = await deliverFeishuMessage({
        client: input.client, chatId: input.chatId, msgType: 'post',
        contentJson: postContent, replyToMessageId: input.replyToMessageId,
      });
      return { imageKey, sentMsgId, finalMsgType: 'post' };
    }
    const sentMsgId = await deliverFeishuMessage({
      client: input.client, chatId: input.chatId, msgType: 'image',
      contentJson: JSON.stringify({ image_key: imageKey }), replyToMessageId: input.replyToMessageId,
    });
    return { imageKey, sentMsgId, finalMsgType: 'image' };
  } catch {
    return undefined;
  }
}

/**
 * 上传并发送飞书图片、文档、语音、视频或图文富文本消息（支持自动降级与出站归档留痕）。
 * 调用方：`ChFeishu.sendFile`（服务于内建工具 `feishu_send_file` 与 Web API 路由）。
 */
export async function sendOutboundFile(params: {
  readonly bus: Bus;                           /** 总线门面 */
  readonly entry: rt.FeishuAppRuntimeEntry;    /** 应用运行条目 */
  readonly resolvedBotId: string;              /** 解析后的机器人 ID */
  readonly secrets: readonly string[];         /** 脱敏密钥列表 */
  readonly input: FeishuSendFileInput;         /** 发送入参 */
}): Promise<FeishuSendFileResult> {
  // 1. 校验飞书客户端在线状态与目标 chatId
  const { bus, entry, resolvedBotId, secrets, input } = params;
  const client = entry.client;
  if (client === undefined) throw createHttpError(503, '飞书应用客户端未就绪，无法发送文件');
  const chatId = input.chatId.trim();
  if (chatId.length === 0) throw createHttpError(400, 'sendFile 要求非空 chatId');

  try {
    // 2. 加载待发送二进制载荷并决策最佳飞书消息类型
    const { buffer, fileName } = await resolveOutboundPayload(bus, input);
    const ext = path.extname(fileName).toLowerCase();
    const caption = typeof input.caption === 'string' ? input.caption.trim() : '';
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    let effectiveType = pickEffectiveMsgType(input, ext, buffer.byteLength);
    let fileKey = '';
    let imageKey = '';
    let sentMsgId = '';
    let finalMsgType: string = effectiveType;


    // 3. 图片/图文模式先尝试 im.v1.image.create，失败时无缝降级为原文件发送
    if (effectiveType === 'image' || effectiveType === 'post') {
      const imgDelivery = await tryDeliverImageOrPost({
        client, chatId, effectiveType, buffer, fileName, title, caption, replyToMessageId: input.replyToMessageId,
      });
      if (imgDelivery !== undefined) {
        imageKey = imgDelivery.imageKey;
        sentMsgId = imgDelivery.sentMsgId;
        finalMsgType = imgDelivery.finalMsgType;
      } else {
        effectiveType = 'file';
      }
    }


    // 4. 音频/视频/普通文件模式上传文件换取 file_key 并按形态投递（视频失败自动降级 file）
    const needFileUpload = effectiveType === 'audio' || effectiveType === 'media' || effectiveType === 'file';
    if (needFileUpload) {
      let uploadType = resolveFeishuUploadFileType(fileName);
      if (effectiveType === 'audio') uploadType = 'opus';
      else if (effectiveType === 'media') uploadType = 'mp4';
      const uploadData: {
        file_type: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';    /** 飞书上传类型 */
        file_name: string;                                                       /** 展示文件名 */
        file: Buffer;                                                            /** 文件二进制内容 */
        duration?: number;                                                       /** 可选时长毫秒 */
      } = { file_type: uploadType, file_name: fileName, file: buffer };
      if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0) {
        uploadData.duration = Math.floor(input.durationMs);
      }
      const fileRes = await client.im.v1.file.create({ data: uploadData });
      fileKey = recordUtils.readStringField({ record: recordUtils.toPlainObject(fileRes), keys: ['file_key'] });
      if (fileKey.length === 0) throw new Error('飞书文件上传未返回有效 file_key');
    }

    if (needFileUpload && effectiveType === 'media') {
      imageKey = await uploadOptionalVideoCover(client, input.coverBase64);
      const mediaPayload: Record<string, string> = { file_key: fileKey };
      if (imageKey.length > 0) mediaPayload.image_key = imageKey;
      try {
        sentMsgId = await deliverFeishuMessage({
          client, chatId, msgType: 'media', contentJson: JSON.stringify(mediaPayload),
          replyToMessageId: input.replyToMessageId,
        });
        finalMsgType = 'media';
      } catch {
        sentMsgId = await deliverFeishuMessage({
          client, chatId, msgType: 'file', contentJson: JSON.stringify({ file_key: fileKey }),
          replyToMessageId: input.replyToMessageId,
        });
        finalMsgType = 'file';
      }
    } else if (needFileUpload) {
      finalMsgType = effectiveType === 'audio' ? 'audio' : 'file';
      sentMsgId = await deliverFeishuMessage({
        client, chatId, msgType: finalMsgType, contentJson: JSON.stringify({ file_key: fileKey }),
        replyToMessageId: input.replyToMessageId,
      });
    }


    // 5. 补发独立说明文字、归档出站副本并同步 Web 聊天流审计记录
    const messageIds: string[] = [];
    if (sentMsgId.length > 0) messageIds.push(sentMsgId);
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
  } catch (err) {
    throw toSanitizedHttpError(err, secrets);
  }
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
    const cleanMd = rt.normalizeCjkBoldMarkdown(markdown);
    const cardPayload: Record<string, unknown> = {
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: cleanMd }] },
    };
    if (title.length > 0) cardPayload.header = { template, title: { tag: 'plain_text', content: title } };
    const messageId = await deliverFeishuMessage({
      client, chatId, msgType: 'interactive', contentJson: JSON.stringify(cardPayload),
      replyToMessageId: input.replyToMessageId,
    });
    const summaryLine = title.length > 0 ? `[飞书卡片 · ${title}]\n${markdown}` : `[飞书卡片]\n${markdown}`;
    await archiveAndRecordOutbound({
      bus, botId: resolvedBotId, sessionId: input.sessionId, fileName: 'card.md',
      summaryLine, recordToWeb: input.recordToWeb !== false,
    });
    return { ok: true, appIdPrefix: entry.appIdPrefix, botId: resolvedBotId, chatId, messageId };
  } catch (err) {
    throw toSanitizedHttpError(err, secrets);
  }
}

//==========================================================
//  3. Cordis ChFeishu 渠道服务类
//==========================================================

/** Cordis 飞书多应用渠道服务：负责入站事件调度、去重落盘、主动出站发送与连接状态观测。 */
export class ChFeishu extends cordis.Service {
  static inject = ['resources', 'store', 'bots'];

  static manifest: ModuleManifest = {
    name: 'ch_feishu',
    serviceKey: 'feishu',
    summary: '飞书多应用 WS 长连接渠道插件（去重、媒体落盘、安全隔离与连发合并）',
    inject: ['resources', 'store', 'bots'],
    emits: [],
    listens: [
      { event: 'app/ready', handler: 'onAppReady', description: '应用就绪后按配置启动飞书 WS 长连接' },
    ],
    exports: [
      { name: 'status', kind: 'method', description: '查询飞书多应用脱敏运行状态快照' },
      { name: 'reconnect', kind: 'method', description: '触发指定或全部启用飞书应用重连' },
      { name: 'sendText', kind: 'method', description: '向飞书聊天分片发送纯文本消息' },
      { name: 'sendFile', kind: 'method', description: '向飞书聊天上传并发送图片、文档、音视频或富文本图文消息' },
      { name: 'sendCard', kind: 'method', description: '向飞书聊天发送交互式 Markdown 消息卡片' },
    ],
  };

  /** 总线门面，用于与 resources / store / bots 插件受控通信。 */
  private readonly bus: Bus;
  /** 是否在 `app/ready` 时自动建立飞书 WS 长连接（自检/单测可关闭）。 */
  private readonly autoConnect: boolean;
  /** 停机标记：置 `true` 后拒绝入站/出站操作。 */
  private disposed = false;
  /** 解析后的飞书渠道配置快照。 */
  private readonly feishuConfig: rt.FeishuConfig;
  /** SQLite 原子去重存储器。 */
  private readonly dedupe: dedupeStore.FeishuDedupeStore;
  /** 多应用 WS 长连接运行时管理器。 */
  private readonly runtime: rt.FeishuClientRuntime;
  /** 外置中继尚未发出最终回复前暂留的 Typing 敲键盘表情表（按入站 messageId 索引）。 */
  private readonly pendingReactions = new Map<string, {
    readonly entry: rt.FeishuAppRuntimeEntry;
    readonly chatId: string;
    readonly reactionId: string;
  }>();

  /** 构造飞书渠道插件：解析配置、初始化去重表与运行时并在卸载时释放全部长连接。 */
  constructor(
    ctx: cordis.Context,
    config: {
      readonly bus: Bus;                            /** 总线门面 */
      readonly autoConnect?: boolean;               /** 是否自动建立 WS 长连接 */
      readonly sdkFactory?: rt.FeishuSdkFactory;    /** 可选自定义 SDK 工厂 */
    },
  ) {
    super(ctx, 'feishu');
    this.bus = config.bus;
    this.autoConnect = config.autoConnect !== false;

    const appConfig = this.bus.ReadVal({
      from: 'ch_feishu', plugin: 'resources', key: 'config', reason: '初始化：读取 config.yaml 中的 channels.feishu 配置',
    });
    this.feishuConfig = rt.parseFeishuConfig({ config: appConfig });
    this.warnIfWhitelistEmpty();

    this.dedupe = new dedupeStore.FeishuDedupeStore({ bus: this.bus });
    this.dedupe.startAutoCleanup();
    this.runtime = new rt.FeishuClientRuntime({
      feishuConfig: this.feishuConfig,
      sdkFactory: config.sdkFactory,
      onInboundEvent: (payload) => this.handleInboundEvent(payload),
    });

    this.bus.On({
      module: 'ch_feishu', event: 'app/ready', handlerName: 'onAppReady',
      reason: '应用就绪后启动已启用飞书应用长连接',
      handler: () => {
        if (this.autoConnect && this.feishuConfig.enabled && !this.disposed) {
          void this.runtime.startAll().catch((err: unknown) => {
            const secrets = this.feishuConfig.apps.map((item) => item.appSecret);
            const safeMsg = rt.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
            console.error(`[ch_feishu] 启动飞书长连接失败: ${safeMsg}`);
          });
        }
      },
    });
    this.ctx.effect(() => async () => {
      this.disposed = true;
      this.dedupe.stop();
      await this.runtime.stopAll();
    });
  }

  /** 启动阶段检查各启用应用的白名单配置，全空且未允许全员时输出明确安全警告。 */
  private warnIfWhitelistEmpty(): void {
    if (!this.feishuConfig.enabled) return;
    for (const app of this.feishuConfig.apps) {
      const noWhitelist = app.enabled && this.feishuConfig.ownerOpenIds.length === 0
        && app.allowedOpenIds.length === 0 && app.allowAllUsers !== true;
      if (noWhitelist) {
        const masked = rt.maskAppId({ appId: app.appId });
        console.warn(
          `[ch_feishu] 安全警告：app=${masked} 的 owner_open_ids 与 allowed_open_ids 均为空`
          + '且未开启 allow_all_users，将拒绝全部入站消息',
        );
      }
    }
  }

  /** 返回飞书渠道全部应用的脱敏状态快照。 */
  status(): FeishuStatusSnapshot {
    return this.runtime.getStatus();
  }

  /** 触发指定或全部已启用飞书应用重建长连接。 */
  reconnect(input: FeishuReconnectInput = {}): Promise<FeishuReconnectResult> {
    return this.runtime.reconnect(input);
  }

  /** 撤回指定聊天或被回复消息上仍挂起的 Typing 敲键盘表情。 */
  private async clearPendingReactions(chatId: string, replyToMessageId?: string): Promise<void> {
    const targets: Array<{ readonly msgId: string; readonly entry: rt.FeishuAppRuntimeEntry; readonly reactionId: string }> = [];
    const cleanReplyId = (replyToMessageId ?? '').trim();
    if (cleanReplyId.length > 0) {
      const hit = this.pendingReactions.get(cleanReplyId);
      if (hit !== undefined) {
        this.pendingReactions.delete(cleanReplyId);
        targets.push({ msgId: cleanReplyId, entry: hit.entry, reactionId: hit.reactionId });
      }
    }
    for (const [mId, item] of this.pendingReactions.entries()) {
      if (item.chatId !== chatId) continue;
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
    const bound = channelPathUtils.resolveBoundFeishuBot({
      bots: liveCfg.bots, chatId, senderOpenId: chatId,
    });
    const targetBotId = botId || bound?.id;
    const entry = this.runtime.resolveEntry({ appId, botId: targetBotId });
    if (entry === undefined || entry.client === undefined) throw createHttpError(503, errMsg);
    let resolvedBotId = bound !== undefined ? bound.id : entry.app.botId;
    if (typeof botId === 'string' && botId.trim().length > 0) resolvedBotId = botId.trim();
    return { entry, resolvedBotId, secrets: this.feishuConfig.apps.map((item) => item.appSecret) };
  }

  /** 主动向飞书聊天上传并发送图片、文档、语音、视频或富文本图文消息。 */
  async sendFile(input: FeishuSendFileInput): Promise<FeishuSendFileResult> {
    const target = this.resolveOutboundTarget(
      input.chatId, input.appId, input.botId, '飞书应用客户端未就绪，无法发送文件',
    );
    const res = await sendOutboundFile({ bus: this.bus, ...target, input });
    void this.clearPendingReactions(input.chatId.trim());
    return res;
  }

  /** 主动向飞书聊天发送交互式 Markdown 消息卡片。 */
  async sendCard(input: FeishuSendCardInput): Promise<FeishuSendCardResult> {
    const target = this.resolveOutboundTarget(
      input.chatId, input.appId, input.botId, '飞书应用客户端未就绪，无法发送卡片',
    );
    const res = await sendOutboundCard({ bus: this.bus, ...target, input });
    void this.clearPendingReactions(input.chatId.trim());
    return res;
  }

  /**
   * 处理单条飞书入站消息：纳管机器人路由、白名单过滤、SQLite 原子去重、媒体下载、1 秒合帧与尾条分片回复。
   * 异常恢复：若在投递到 `bots.receiveMessage` 前发生瞬时失败，自动释放去重键以允许飞书重推；无论成败均撤回 Typing 表情。
   */
  private async handleInboundEvent(input: {
    readonly entry: rt.FeishuAppRuntimeEntry;    /** 来源应用条目 */
    readonly event: unknown;                     /** 原始事件载荷 */
  }): Promise<void> {
    if (this.disposed) return;
    const entry = input.entry;
    const secrets = this.feishuConfig.apps.map((item) => item.appSecret);
    let claimed = false;
    let delivered = false;
    let reactionId = '';
    let msgId = '';

    try {
      // 1. 按最新配置识别外部绑定机器人并执行入站解析与白名单门禁
      const liveAppCfg = this.bus.ReadVal({
        from: 'ch_feishu', plugin: 'resources', key: 'config', reason: '读取最新机器人配置以按 feishu_open_ids 精准分流入站飞书消息',
      });
      const rawEventObj = recordUtils.toPlainObject(input.event);
      const rawMsgObj = recordUtils.toPlainObject(rawEventObj.message);
      const rawSenderObj = recordUtils.toPlainObject(rawEventObj.sender);
      const rawChatId = recordUtils.readNonEmptyText({ value: rawMsgObj.chat_id });
      const rawSenderIdObj = recordUtils.toPlainObject(rawSenderObj.sender_id);
      const rawSenderOpenId = recordUtils.readNonEmptyText({ value: rawSenderIdObj.open_id });
      const boundBot = channelPathUtils.resolveBoundFeishuBot({
        bots: liveAppCfg.bots, senderOpenId: rawSenderOpenId, chatId: rawChatId,
      });
      const botInfo = this.bus.CallFn({
        from: 'ch_feishu', plugin: 'resources', fn: 'pickBot', args: [entry.app.botId],
        reason: '读取目标机器人展示名称用于群聊 @ 过滤',
      });
      const botName = botInfo !== undefined ? botInfo.name : '';

      const parsed = rt.parseInboundEvent({
        event: input.event, appConfig: entry.app, ownerOpenIds: this.feishuConfig.ownerOpenIds,
        botOpenId: entry.botOpenId, botName, isBoundTarget: boundBot !== undefined,
      });
      msgId = parsed.messageId;
      if (!parsed.accepted) {
        const noListConfigured = this.feishuConfig.ownerOpenIds.length === 0
          && entry.app.allowedOpenIds.length === 0 && entry.app.allowAllUsers !== true;
        if (parsed.reason === 'not_allowed' && noListConfigured) {
          console.warn(
            `[ch_feishu] 拒绝入站消息：owner_open_ids 与 allowed_open_ids 均为空且未开启 allow_all_users `
            + `app=${entry.appIdPrefix} chat=${parsed.chatId}`,
          );
        } else if (parsed.reason === 'not_allowed') {
          console.warn(`[ch_feishu] 拒绝非白名单用户 app=${entry.appIdPrefix} chat=${parsed.chatId}`);
        }
        return;
      }


      // 2. 原子抢占 SQLite 去重键、挂起 Typing 敲键盘表情并下载入站附件/引用父消息
      claimed = this.dedupe.tryClaim({ messageId: parsed.messageId, appId: entry.app.appId, chatId: parsed.chatId });
      if (!claimed) return;
      entry.processedCount += 1;
      reactionId = await this.runtime.addTypingReaction({ entry, messageId: parsed.messageId });

      const targetBotId = boundBot !== undefined ? boundBot.id : entry.app.botId;
      const resolved = await rt.resolveInboundContent({
        client: entry.client, bus: this.bus, botId: targetBotId, parsed,
        botOpenId: entry.botOpenId, botName, secrets,
      });
      if (resolved.text.length === 0) return;


      // 3. 经 bots.receiveMessage 走 1 秒连发合帧通道，并标记已投递
      const senderTag = parsed.senderOpenId.length > 0 ? parsed.senderOpenId : parsed.chatId;
      const metadata = {
        appId: entry.app.appId, appIdPrefix: entry.appIdPrefix, chatId: parsed.chatId, chatType: parsed.chatType,
        messageId: parsed.messageId, parentId: parsed.parentId, senderOpenId: parsed.senderOpenId,
        isOwner: parsed.isOwner, attachments: resolved.attachments,
      };
      const sourceLocation = tracer.ResolveEntryLocation('FEISHU im.message.receive_v1');
      const outcome = await this.bus.CallFn({
        from: 'ch_feishu', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: targetBotId, sender: senderTag, text: resolved.text,
          scopeKey: parsed.scopeKey, mergeKey: parsed.mergeKey, metadata,
          entryTrace: {
            channel: 'feishu', endpoint: 'FEISHU im.message.receive_v1', handler: 'ChFeishu.handleInboundEvent',
            sourceLocation, callChain: ['ch_feishu.handleInboundEvent', 'bots.receiveMessage'],
          },
        }],
        reason: '飞书入站消息经 bots.receiveMessage 1 秒合并后开跑会话',
      });
      delivered = true;


      // 4. 仅由合帧窗口中的最后一条消息等待模型完成并分片回复飞书
      if (outcome.index < outcome.count - 1) return;
      const finalRow = await outcome.turn.runResult;
      if (entry.client === undefined) return;
      let replyText = '';
      if (finalRow.state === 'done' && finalRow.reply.trim().length > 0) replyText = finalRow.reply.trim();
      else if (finalRow.state === 'failed' && parsed.chatType === 'p2p') {
        replyText = '处理消息时遇到服务内部异常，请稍后重试。';
      }
      if (replyText.length === 0) {
        if (finalRow.state === 'done' && reactionId.length > 0 && msgId.length > 0) {
          this.pendingReactions.set(msgId, { entry, chatId: parsed.chatId, reactionId });
          reactionId = '';
        }
        return;
      }
      await rt.sendReply({
        client: entry.client, chatId: parsed.chatId, text: replyText, replyToMessageId: parsed.messageId,
      });
    } catch (err) {
      // 5. 异常脱敏记录；若投递前即失败则释放去重键允许后续重试
      const safeMsg = rt.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
      console.error(`[ch_feishu] 处理入站消息失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeMsg}`);
      if (claimed && !delivered && msgId.length > 0) {
        try { this.dedupe.releaseClaim({ appId: entry.app.appId, messageId: msgId }); }
        catch (releaseErr) {
          const safeRel = rt.sanitizeSecretText({ text: recordUtils.getErrorMessage(releaseErr), secrets });
          console.warn(`[ch_feishu] 释放去重键失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeRel}`);
        }
      }
    } finally {
      if (reactionId.length > 0 && msgId.length > 0) {
        try { await this.runtime.deleteTypingReaction({ entry, messageId: msgId, reactionId }); }
        catch { /* 忽略撤回表情偶发异常 */ }
      }
    }
  }
}
