/**
 * 积木 AI 零脚本执行文档纯文本提取与受控附件解析工具（归属 `src/utils/`，零总线与零插件耦合，v0.8.109）：
 * 1. 纯内存与 `node:zlib` 结构化解析 `.docx` / `.xlsx` / `.pptx` / `.pdf` 及纯文本（UTF-8 / GB18030）；
 * 2. 严格限制原始文件 ≤20 MiB、解压总字节 ≤16 MiB、ZIP 条目 ≤256，免疫 Zip Bomb 且绝不执行宏或外部脚本；
 * 3. 提供按 Bot / 工作区白名单严格隔离的入站附件引用扫描与文本提取拼装，供中继队列、内置模型与 HTTP 接口复用；
 * 4. 核心导出：`isOfficeOrPdfFileName`、`isExtractableDocFileName`、`extractDocTextFromBuffer`、
 *    `extractDocTextFromFile`、`resolveScopedAttachmentExtracts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as d3RuntimeManager from './D3RuntimeManager.ts';
import * as pathGuard from './PathGuard.ts';

//==========================================================
// 一、安全预算常量、支持格式集合与结果契约
//==========================================================

/** 支持文档提取的单个原始文件最大体积（20 MiB，兼容含图片的 Word/PDF）。 */
export const MAX_DOC_RAW_BYTES = 20 * 1024 * 1024;
/** 单份 ZIP / PDF 解压累计输出字节预算上限（16 MiB，防 Zip Bomb / 压缩炸弹）。 */
const MAX_UNZIP_TOTAL_BYTES = 16 * 1024 * 1024;
/** 单份 ZIP 中央目录最多扫描条目数上限。 */
const MAX_ZIP_ENTRIES = 256;
/** 单份附件自动注入提示词时的默认最大字符数。 */
export const DEFAULT_EXTRACT_MAX_CHARS = 12_000;
/** 单轮消息自动扫描并提取的最大附件数量。 */
const MAX_SCOPED_ATTACHMENTS = 6;

/** 需要结构化解压提取的办公文档、电子书与 PDF 后缀集合。 */
const OFFICE_OR_PDF_EXTS = new Set<string>([
  '.docx', '.xlsx', '.xls', '.ods', '.pptx', '.pdf', '.epub', '.rtf',
]);

/** 支持直接按纯文本读取的常见文本与代码文件后缀集合。 */
const PLAIN_TEXT_EXTS = new Set<string>([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.log', '.ini', '.conf', '.ts', '.tsx', '.js', '.mjs',
  '.py', '.rs', '.go', '.java', '.sql', '.sh',
]);

/** 常见 XML 命名实体映射表。 */
const XML_ENTITY_MAP: Record<string, string> = {
  lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ',
};

/** 匹配消息文本中飞书或本地渠道保存的相对附件路径正则。 */
const CHANNEL_ATT_REF_RE = new RegExp(
  'channels/((?:ch_feishu_|ch_bot_|ws_)[^\\s\\]"\'>\\\\/]+)/(\\d{4}-\\d{2}-\\d{2})/attachments/([^\\s\\]"\'>\\\\/]+)',
  'gu',
);

/** 匹配消息文本中 Web 端上传的站内附件编号正则。 */
const WEB_ATT_REF_RE = /(?:\.\/|\/)?api\/attachments\/(att_(\d{8})_[a-f0-9]{12})\b/gu;

/** 提取出的文档逻辑类别。 */
export type DocExtractKind = 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'text';

/** 单份文档纯文本提取结果。 */
export interface DocExtractResult {
  readonly kind: DocExtractKind;    /** 识别出的文档类别 */
  readonly text: string;            /** 清洗并按预算裁剪后的纯文本正文 */
  readonly totalChars: number;      /** 裁剪前的总字符数 */
  readonly truncated: boolean;      /** 是否因超出字符预算而发生截断 */
}

//==========================================================
// 二、XML / 文本归一化与 PKZIP 安全读取辅助
//==========================================================

/** 判断文件名是否属于需结构化提取的 Office 或 PDF 文档。 */
export function isOfficeOrPdfFileName(fileName: string): boolean {
  return OFFICE_OR_PDF_EXTS.has(path.extname(fileName.trim()).toLowerCase());
}

/** 判断文件名是否属于支持纯文本提取的文档或文本附件。 */
export function isExtractableDocFileName(fileName: string): boolean {
  const ext = path.extname(fileName.trim()).toLowerCase();
  return OFFICE_OR_PDF_EXTS.has(ext) || PLAIN_TEXT_EXTS.has(ext);
}

/** 解码 XML 命名实体与十进制/十六进制字符引用。 */
function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return full;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return full;
    }
    return XML_ENTITY_MAP[body] ?? full;
  });
}

/** 规整提取出的纯文本空白与空行，移除控制字符但保留换行与制表符。 */
function normalizeExtractedText(raw: string): string {
  const unified = raw.replace(/\r\n?/gu, '\n');
  let cleaned = '';
  for (let i = 0; i < unified.length; i += 1) {
    const code = unified.charCodeAt(i);
    if (code >= 32 || code === 9 || code === 10) cleaned += unified[i] ?? '';
  }
  const lines = cleaned.split('\n').map((line) => line.replace(/[ \t]+$/u, ''));
  return lines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

/** 将提取文本按可选字符上限封口为标准 `DocExtractResult`。 */
function clipDocResult(kind: DocExtractKind, rawText: string, maxChars?: number): DocExtractResult | undefined {
  const normalized = normalizeExtractedText(rawText);
  if (normalized.length === 0) return undefined;
  const totalChars = normalized.length;
  if (typeof maxChars === 'number' && maxChars > 0 && totalChars > maxChars) {
    return { kind, text: `${normalized.slice(0, maxChars)}\n…（正文已按上限截断）`, totalChars, truncated: true };
  }
  return { kind, text: normalized, totalChars, truncated: false };
}

/** 从 PKZIP 缓冲区按中央目录安全解压匹配条目（严格受总解压字节与条目数上限保护）。 */
function readZipEntries(buffer: Buffer, filterFn: (name: string) => boolean): Map<string, Buffer> {
  // 1. 从文件尾部定位 EOCD 签名（0x06054b50），兼容最长 64KB 注释区
  const out = new Map<string, Buffer>();
  if (buffer.length < 22) return out;
  const minPos = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let pos = buffer.length - 22; pos >= minPos; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) { eocd = pos; break; }
  }
  if (eocd < 0) return out;

  // 2. 遍历中央目录并在解压总预算内提取命中条目
  const cdCount = Math.min(buffer.readUInt16LE(eocd + 10), MAX_ZIP_ENTRIES);
  let cursor = buffer.readUInt32LE(eocd + 16);
  let usedBytes = 0;
  for (let i = 0; i < cdCount && cursor + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(cursor + 10);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const lhOff = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;
    if (!filterFn(name) || lhOff + 30 > buffer.length || buffer.readUInt32LE(lhOff) !== 0x04034b50) continue;
    const dataStart = lhOff + 30 + buffer.readUInt16LE(lhOff + 26) + buffer.readUInt16LE(lhOff + 28);
    if (dataStart + compSize > buffer.length || usedBytes >= MAX_UNZIP_TOTAL_BYTES) continue;
    const rawSlice = buffer.subarray(dataStart, dataStart + compSize);
    const remain = MAX_UNZIP_TOTAL_BYTES - usedBytes;
    const inflated = inflateZipSlice(rawSlice, method, remain);
    if (inflated === undefined) continue;
    usedBytes += inflated.length;
    out.set(name, inflated);
  }
  return out;
}

/** 按压缩方法解压单个 ZIP 条目切片（仅支持 STORED=0 与 DEFLATE=8）。 */
function inflateZipSlice(slice: Buffer, method: number, maxOutputLength: number): Buffer | undefined {
  try {
    if (method === 0) return slice.length <= maxOutputLength ? slice : undefined;
    if (method === 8) return zlib.inflateRawSync(slice, { maxOutputLength });
    return undefined;
  } catch {
    return undefined;
  }
}

/** 提取名称末尾数字序号，供工作表与幻灯片自然升序排列。 */
function trailingNumber(name: string): number {
  const m = /(\d+)\.xml$/u.exec(name);
  return m !== null ? Number.parseInt(m[1] ?? '0', 10) : 0;
}

//==========================================================
// 三、Office（DOCX / XLSX / PPTX）与 PDF 纯文本解析器
//==========================================================

/** 将 WordprocessingML XML 转换为按段落与表格保留换行的纯文本。 */
function wordXmlToText(xml: string): string {
  const withBreaks = xml
    .replace(/<\/w:(?:p|tr)>|<w:(?:br|cr)[^>]*\/>/gu, '\n')
    .replace(/<\/w:tc>|<w:tab[^>]*\/>/gu, '\t')
    .replace(/<[^>]+>/gu, '');
  return decodeXmlEntities(withBreaks);
}

/** 提取 `.docx` 缓冲区正文（依次包含页眉、主文档与页脚）。 */
function extractDocxText(buffer: Buffer): string {
  const entries = readZipEntries(buffer, (name) => (
    name === 'word/document.xml'
    || /^word\/(?:header|footer)\d*\.xml$/u.test(name)
  ));
  if (entries.size === 0) return '';
  const headers = [...entries.keys()].filter((k) => k.startsWith('word/header')).sort();
  const footers = [...entries.keys()].filter((k) => k.startsWith('word/footer')).sort();
  const ordered = [...headers];
  if (entries.has('word/document.xml')) ordered.push('word/document.xml');
  ordered.push(...footers);
  const parts: string[] = [];
  for (const key of ordered) {
    const raw = entries.get(key);
    if (raw === undefined) continue;
    const text = normalizeExtractedText(wordXmlToText(raw.toString('utf8')));
    if (text.length > 0) parts.push(text);
  }
  return parts.join('\n\n');
}

/** 解析 `.xlsx` 单个单元格 `<c>` 的可读文本值。 */
function extractXlsxCellValue(attrs: string, body: string, sharedStrings: readonly string[]): string {
  const cellType = /\bt="([^"]+)"/u.exec(attrs)?.[1] ?? '';
  if (cellType === 'inlineStr') return decodeXmlEntities(body.replace(/<[^>]+>/gu, '')).trim();
  const vMatch = /<v>([\s\S]*?)<\/v>/u.exec(body);
  const rawV = vMatch !== null ? decodeXmlEntities(vMatch[1] ?? '') : '';
  const idx = Number.parseInt(rawV, 10);
  if (cellType === 's' && Number.isInteger(idx)) return (sharedStrings[idx] ?? '').trim();
  return rawV.trim();
}

/** 解析 `.xlsx` 单个工作表 XML 中的单元格行文本。 */
function parseXlsxSheetText(xml: string, sharedStrings: readonly string[]): string {
  const rows: string[] = [];
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)) {
    const cells: string[] = [];
    for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gu)) {
      const val = extractXlsxCellValue(cellMatch[1] ?? '', cellMatch[2] ?? '', sharedStrings);
      if (val.length > 0) cells.push(val);
    }
    if (cells.length > 0) rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

/** 提取 `.xlsx` 缓冲区全部工作表纯文本。 */
function extractXlsxText(buffer: Buffer): string {
  const entries = readZipEntries(buffer, (name) => (
    name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/u.test(name)
  ));
  const sharedStrings: string[] = [];
  const ssBuf = entries.get('xl/sharedStrings.xml');
  if (ssBuf !== undefined) {
    for (const si of ssBuf.toString('utf8').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu)) {
      const joined = [...(si[1] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)]
        .map((m) => decodeXmlEntities(m[1] ?? ''))
        .join('');
      sharedStrings.push(joined);
    }
  }
  const sheetNames = [...entries.keys()]
    .filter((k) => k.startsWith('xl/worksheets/sheet'))
    .sort((a, b) => trailingNumber(a) - trailingNumber(b));
  const parts: string[] = [];
  for (let i = 0; i < sheetNames.length; i += 1) {
    const key = sheetNames[i];
    const sheetBuf = key !== undefined ? entries.get(key) : undefined;
    if (sheetBuf === undefined) continue;
    const text = parseXlsxSheetText(sheetBuf.toString('utf8'), sharedStrings);
    if (text.length > 0) parts.push(`[工作表 ${String(i + 1)}]\n${text}`);
  }
  return parts.join('\n\n');
}

/** 提取 `.pptx` 缓冲区全部幻灯片纯文本。 */
function extractPptxText(buffer: Buffer): string {
  const entries = readZipEntries(buffer, (name) => /^ppt\/slides\/slide\d+\.xml$/u.test(name));
  const slideNames = [...entries.keys()].sort((a, b) => trailingNumber(a) - trailingNumber(b));
  const parts: string[] = [];
  for (let i = 0; i < slideNames.length; i += 1) {
    const key = slideNames[i];
    const buf = key !== undefined ? entries.get(key) : undefined;
    if (buf === undefined) continue;
    const paragraphs: string[] = [];
    for (const pMatch of buf.toString('utf8').matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gu)) {
      const line = [...(pMatch[1] ?? '').matchAll(/<a:t>([\s\S]*?)<\/a:t>/gu)]
        .map((m) => decodeXmlEntities(m[1] ?? ''))
        .join('')
        .trim();
      if (line.length > 0) paragraphs.push(line);
    }
    if (paragraphs.length > 0) parts.push(`[幻灯片 ${String(i + 1)}]\n${paragraphs.join('\n')}`);
  }
  return parts.join('\n\n');
}

/** 将偶数长度十六进制串按 UTF-16BE（或单字节 ASCII）解码为字符串。 */
function decodeHexCodeUnits(hex: string): string {
  const clean = hex.replace(/\s+/gu, '');
  if (clean.length === 2) {
    const code = Number.parseInt(clean, 16);
    return Number.isFinite(code) ? String.fromCharCode(code) : '';
  }
  let out = '';
  for (let i = 0; i + 4 <= clean.length; i += 4) {
    const code = Number.parseInt(clean.slice(i, i + 4), 16);
    if (Number.isFinite(code)) out += String.fromCharCode(code);
  }
  return out;
}

/** 展开单条 PDF `bfrange` 映射记录并写入 CMap（单段上限 2048 项防滥用）。 */
function applyPdfBfRangeMatch(m: RegExpExecArray, cmap: Map<string, string>): void {
  const loHex = m[1] ?? '';
  const lo = Number.parseInt(loHex, 16);
  const hi = Number.parseInt(m[2] ?? '', 16);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 2048) return;
  if (m[3] !== undefined) {
    const baseDst = Number.parseInt(m[3], 16);
    const dstWidth = m[3].length;
    for (let k = lo; k <= hi; k += 1) {
      const srcKey = k.toString(16).toUpperCase().padStart(loHex.length, '0');
      const dstHex = (baseDst + (k - lo)).toString(16).padStart(dstWidth, '0');
      cmap.set(srcKey, decodeHexCodeUnits(dstHex));
    }
    return;
  }
  if (m[4] === undefined) return;
  const items = [...m[4].matchAll(/<([0-9A-Fa-f]+)>/gu)].map((x) => x[1] ?? '');
  for (let idx = 0; idx < items.length && lo + idx <= hi; idx += 1) {
    const srcKey = (lo + idx).toString(16).toUpperCase().padStart(loHex.length, '0');
    cmap.set(srcKey, decodeHexCodeUnits(items[idx] ?? ''));
  }
}

/** 解析单个 PDF `/ToUnicode` CMap 流，填充字形十六进制编码到 Unicode 字符的映射表。 */
function parsePdfToUnicodeCMap(streamText: string, cmap: Map<string, string>): void {
  for (const sec of streamText.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
    for (const m of (sec[1] ?? '').matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/gu)) {
      const src = (m[1] ?? '').toUpperCase();
      const dst = decodeHexCodeUnits(m[2] ?? '');
      if (src.length > 0 && dst.length > 0) cmap.set(src, dst);
    }
  }
  const rangeRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/gu;
  for (const sec of streamText.matchAll(/beginbfrange([\s\S]*?)endbfrange/gu)) {
    for (const m of (sec[1] ?? '').matchAll(rangeRe)) applyPdfBfRangeMatch(m, cmap);
  }
}

/** 解码 PDF 括号字面量字符串（支持反斜杠转义、八进制编码与 UTF-16BE BOM）。 */
function decodePdfLiteralString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? '';
    if (ch !== '\\') { bytes.push(ch.charCodeAt(0) & 0xff); continue; }
    i += 1;
    const next = raw[i] ?? '';
    if (next === 'n') bytes.push(10);
    else if (next === 'r') bytes.push(13);
    else if (next === 't') bytes.push(9);
    else if (next === 'b') bytes.push(8);
    else if (next === 'f') bytes.push(12);
    else if (next === '\r' || next === '\n') { /* 续行转义忽略 */ }
    else if (next >= '0' && next <= '7') {
      const oct = raw.slice(i, i + 3).match(/^[0-7]{1,3}/u)?.[0] ?? next;
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += oct.length - 1;
    } else {
      bytes.push(next.charCodeAt(0) & 0xff);
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let u16 = '';
    for (let j = 2; j + 1 < bytes.length; j += 2) {
      u16 += String.fromCharCode(((bytes[j] ?? 0) << 8) | (bytes[j + 1] ?? 0));
    }
    return u16;
  }
  return Buffer.from(bytes).toString('latin1');
}

/** 按 CMap 优先解码 PDF 尖括号十六进制字符串（回退 UTF-16BE / Latin1）。 */
function decodePdfHexString(hexRaw: string, cmap: ReadonlyMap<string, string>): string {
  const hex = hexRaw.replace(/\s+/gu, '').toUpperCase();
  if (hex.length === 0) return '';
  if (cmap.size > 0) {
    let out = '';
    let matched = false;
    let cursor = 0;
    while (cursor < hex.length) {
      const k4 = hex.slice(cursor, cursor + 4);
      const k2 = hex.slice(cursor, cursor + 2);
      if (k4.length === 4 && cmap.has(k4)) { out += cmap.get(k4) ?? ''; cursor += 4; matched = true; }
      else if (k2.length === 2 && cmap.has(k2)) { out += cmap.get(k2) ?? ''; cursor += 2; matched = true; }
      else { cursor += 2; }
    }
    if (matched) return out;
  }
  if (hex.startsWith('FEFF')) return decodeHexCodeUnits(hex.slice(4));
  return Buffer.from(hex, 'hex').toString('latin1');
}

/** 扫描 PDF 中全部原始与 FlateDecode 对象流文本（受解压总字节上限约束）。 */
function collectPdfStreamTexts(buffer: Buffer): string[] {
  const streamToken = Buffer.from('stream');
  const endToken = Buffer.from('endstream');
  const texts: string[] = [];
  let cursor = 0;
  let usedBytes = 0;
  while (cursor < buffer.length && usedBytes < MAX_UNZIP_TOTAL_BYTES) {
    const sIdx = buffer.indexOf(streamToken, cursor);
    if (sIdx < 0) break;
    const prevByte = sIdx > 0 ? buffer[sIdx - 1] : 10;
    const afterStart = sIdx + 6;
    const isLineStart = prevByte === 10 || prevByte === 13 || prevByte === 32 || prevByte === 62;
    if (!isLineStart || afterStart >= buffer.length) { cursor = afterStart; continue; }
    let dataStart = afterStart;
    if (buffer[dataStart] === 13 && buffer[dataStart + 1] === 10) dataStart += 2;
    else if (buffer[dataStart] === 10 || buffer[dataStart] === 13) dataStart += 1;
    else { cursor = afterStart; continue; }
    const eIdx = buffer.indexOf(endToken, dataStart);
    if (eIdx < 0) break;
    cursor = eIdx + 9;
    const dictSlice = buffer.subarray(Math.max(0, sIdx - 512), sIdx).toString('latin1');
    const rawSlice = buffer.subarray(dataStart, eIdx);
    const decoded = decodePdfStreamSlice(rawSlice, dictSlice, MAX_UNZIP_TOTAL_BYTES - usedBytes);
    if (decoded === undefined) continue;
    usedBytes += decoded.length;
    texts.push(decoded.toString('latin1'));
  }
  return texts;
}

/** 解码单个 PDF 对象流（识别 `/FlateDecode` 压缩与普通未压缩文本流）。 */
function decodePdfStreamSlice(rawSlice: Buffer, dictSlice: string, remain: number): Buffer | undefined {
  const isFlate = /\/FlateDecode\b/u.test(dictSlice);
  const isImage = /\/Subtype\s*\/Image\b/u.test(dictSlice);
  if (isImage) return undefined;
  if (!isFlate) return rawSlice.length <= remain ? rawSlice : undefined;
  try {
    return zlib.inflateSync(rawSlice, { maxOutputLength: remain });
  } catch {
    try { return zlib.inflateRawSync(rawSlice, { maxOutputLength: remain }); } catch { return undefined; }
  }
}

/** 解码单个 PDF 文本字面量或十六进制 token。 */
function decodePdfToken(tok: string, cmap: ReadonlyMap<string, string>): string {
  if (tok.startsWith('(')) return decodePdfLiteralString(tok.slice(1, -1));
  return decodePdfHexString(tok.slice(1, -1), cmap);
}

/** 从单个 PDF 内容流文本解析 `Tj` / `TJ` / `'` 文本绘制指令。 */
function extractPdfOperatorsText(streamText: string, cmap: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  const opRe = /(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)\s*(Tj|')|\[([\s\S]*?)\]\s*TJ|\b(T\*|TD|Td)\b/gu;
  for (const m of streamText.matchAll(opRe)) {
    if (m[4] !== undefined) { parts.push('\n'); continue; }
    if (m[1] !== undefined) {
      const text = decodePdfToken(m[1], cmap);
      if (text.length > 0) parts.push(text);
      if (m[2] === "'") parts.push('\n');
      continue;
    }
    if (m[3] === undefined) continue;
    for (const item of m[3].matchAll(/\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>/gu)) {
      const piece = decodePdfToken(item[0], cmap);
      if (piece.length > 0) parts.push(piece);
    }
  }
  return parts.join('');
}

/** 提取 `.pdf` 缓冲区纯文本（两遍扫描：先聚全量 ToUnicode CMap，再解码内容流）。 */
function extractPdfText(buffer: Buffer): string {
  const streams = collectPdfStreamTexts(buffer);
  const cmap = new Map<string, string>();
  for (const st of streams) {
    if (st.includes('beginbfchar') || st.includes('beginbfrange')) parsePdfToUnicodeCMap(st, cmap);
  }
  const chunks: string[] = [];
  for (const st of streams) {
    if (st.includes('beginbfchar') || st.includes('beginbfrange')) continue;
    if (!st.includes('Tj') && !st.includes('TJ')) continue;
    const text = normalizeExtractedText(extractPdfOperatorsText(st, cmap));
    if (text.length > 0) chunks.push(text);
  }
  return chunks.join('\n\n');
}

/** 解码纯文本缓冲区（优先严格 UTF-8，回退 GB18030，拒绝含 NUL 字节的二进制文件）。 */
function decodePlainTextBuffer(buffer: Buffer): string | undefined {
  if (buffer.length === 0) return undefined;
  if (buffer.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try { return new TextDecoder('gb18030', { fatal: false }).decode(buffer); } catch { return undefined; }
  }
}

//==========================================================
// 四、公开文档提取与受控作用域附件扫描 API
//==========================================================

/**
 * 从内存 Buffer 中零脚本提取常见办公文档、PDF 或纯文本正文。
 * 调用方：`extractDocTextFromFile`、单元测试探针与 HTTP 附件文本视图接口。
 */
export function extractDocTextFromBuffer(input: {
  readonly buffer: Buffer;        /** 原始文件字节缓冲区 */
  readonly fileName: string;      /** 文件名（用于判定文档后缀） */
  readonly maxChars?: number;     /** 可选最大返回字符数 */
}): DocExtractResult | undefined {
  const { buffer, maxChars } = input;
  if (buffer.length === 0 || buffer.length > MAX_DOC_RAW_BYTES) return undefined;
  const ext = path.extname(input.fileName.trim()).toLowerCase();
  const isPdfMagic = buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  const isZipMagic = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;

  if (ext === '.docx' || (isZipMagic && ext === '')) {
    const docx = extractDocxText(buffer);
    if (docx.length > 0) return clipDocResult('docx', docx, maxChars);
  }
  if (ext === '.xlsx') return clipDocResult('xlsx', extractXlsxText(buffer), maxChars);
  if (ext === '.pptx') return clipDocResult('pptx', extractPptxText(buffer), maxChars);
  if (ext === '.pdf' || isPdfMagic) return clipDocResult('pdf', extractPdfText(buffer), maxChars);
  if (PLAIN_TEXT_EXTS.has(ext)) {
    const plain = decodePlainTextBuffer(buffer);
    return plain !== undefined ? clipDocResult('text', plain, maxChars) : undefined;
  }
  return undefined;
}

/** 将 Rust 文档解析器返回的格式标识映射到标准 `DocExtractKind`。 */
function mapRustDocKind(rawKind: string, ext: string): DocExtractKind {
  const k = rawKind.trim().toLowerCase();
  if (k === 'docx' || ext === '.docx') return 'docx';
  if (k === 'xlsx' || k === 'xls' || k === 'ods' || ext === '.xlsx' || ext === '.xls' || ext === '.ods') {
    return 'xlsx';
  }
  if (k === 'pptx' || ext === '.pptx') return 'pptx';
  if (k === 'pdf' || ext === '.pdf') return 'pdf';
  return 'text';
}

/**
 * 从本地普通文件安全读取并提取纯文本正文（禁止符号链接、限制 ≤20 MiB）。
 * 三级解析管线：1）优先纯 Rust `xgai-docparse`（<15ms）；2）回退内置零依赖 TS 提取器；3）扫描件 PDF/PPTX 回退 MinerU。
 * 调用方：`read_file` 工具、`GET /api/attachments/channel` 与 `resolveScopedAttachmentExtracts`。
 */
export function extractDocTextFromFile(input: {
  readonly filePath: string;           /** 目标磁盘绝对路径 */
  readonly fileName?: string;          /** 可选展示文件名（缺省取路径 basename） */
  readonly maxChars?: number;          /** 可选最大返回字符数 */
  readonly d3RuntimeRoot?: string;     /** 可选 d3runtime 根目录（供 Rust docparse 提速及 MinerU 扫描件回退） */
}): DocExtractResult | undefined {
  const stat = pathGuard.安全读取链接状态({ targetPath: input.filePath });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  if (stat.size <= 0 || stat.size > MAX_DOC_RAW_BYTES) return undefined;
  const displayName = input.fileName ?? path.basename(input.filePath);
  const ext = path.extname(displayName.trim()).toLowerCase();
  const hasD3Root = typeof input.d3RuntimeRoot === 'string' && input.d3RuntimeRoot.length > 0;

  // 第一级：纯 Rust 极速文档解析器（非扫描件且正文非空直接短路返回）
  let rustScannedPdf = false;
  const isRustTarget = OFFICE_OR_PDF_EXTS.has(ext) || ext === '.html' || ext === '.htm';
  if (hasD3Root && input.d3RuntimeRoot !== undefined && isRustTarget) {
    const rustRes = d3RuntimeManager.tryExtractWithRustDocparse({
      filePath: input.filePath, d3Root: input.d3RuntimeRoot, maxChars: input.maxChars,
    });
    if (rustRes !== undefined) {
      rustScannedPdf = rustRes.scannedPdf;
      if (!rustRes.scannedPdf && rustRes.text.length > 0) {
        return clipDocResult(mapRustDocKind(rustRes.kind, ext), rustRes.text, input.maxChars);
      }
    }
  }

  // 第二级：内置零依赖 TS 结构化解析器
  const buffer = fs.readFileSync(input.filePath);
  const builtIn = extractDocTextFromBuffer({ buffer, fileName: displayName, maxChars: input.maxChars });

  // 第三级：扫描图片型 PDF 或正文过短的复杂 PDF/PPTX 回退 MinerU OCR
  const needMinerU = (ext === '.pdf' || ext === '.pptx')
    && (rustScannedPdf || builtIn === undefined || builtIn.text.trim().length < 32);
  if (needMinerU && hasD3Root && input.d3RuntimeRoot !== undefined) {
    const mineruText = d3RuntimeManager.tryExtractWithMinerU({
      filePath: input.filePath, d3Root: input.d3RuntimeRoot, maxChars: input.maxChars,
    });
    if (mineruText !== undefined && mineruText.length > 0) {
      const kind: DocExtractKind = ext === '.pptx' ? 'pptx' : 'pdf';
      return clipDocResult(kind, mineruText, input.maxChars);
    }
  }
  return builtIn;
}

/** 在受控渠道目录集合内解析单个 Web 站内附件（`att_YYYYMMDD_...`）实体路径与展示名。 */
function locateScopedWebAttachment(
  realChannelsRoot: string,
  allowedChannelDirs: ReadonlySet<string>,
  attId: string,
  dayStamp: string,
): { readonly filePath: string; readonly displayName: string } | undefined {
  const dayFolder = `${dayStamp.slice(0, 4)}-${dayStamp.slice(4, 6)}-${dayStamp.slice(6, 8)}`;
  for (const chDir of allowedChannelDirs) {
    const attDir = path.resolve(realChannelsRoot, chDir, dayFolder, 'attachments');
    const metaPath = path.resolve(attDir, `${attId}.meta.json`);
    if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: metaPath, allowRoot: false })) continue;
    const metaStat = pathGuard.安全读取链接状态({ targetPath: metaPath });
    if (metaStat === undefined || metaStat.isSymbolicLink() || !metaStat.isFile()) continue;
    let fileName = '';
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { readonly fileName?: unknown };
      if (typeof parsed.fileName === 'string') fileName = parsed.fileName.trim();
    } catch { continue; }
    if (fileName.length === 0 || !isExtractableDocFileName(fileName)) continue;
    const ext = path.extname(fileName).toLowerCase();
    const candidate = path.resolve(attDir, `${attId}${ext}`);
    const fileStat = pathGuard.安全读取链接状态({ targetPath: candidate });
    if (fileStat === undefined || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
    const realFile = fs.realpathSync.native(candidate);
    if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: realFile, allowRoot: false })) continue;
    return { filePath: realFile, displayName: fileName };
  }
  return undefined;
}

/** 按机器人 ID、工作区名及可选主人直属下级子 Bot 构造当前会话合法可读的渠道子目录白名单。 */
export function buildAllowedChannelDirs(input: {
  readonly botId?: string;                          /** 当前会话归属机器人编号 */
  readonly workspace?: string;                      /** 当前会话绑定工作区名称 */
  readonly extraChildBotIds?: readonly string[];    /** 仅主人会话允许追加的直属下级子 Bot ID 列表 */
}): Set<string> {
  const allowed = new Set<string>();
  const addBotId = (rawId: string): void => {
    const trimmed = rawId.trim();
    const clean = trimmed.replace(/[^\p{Script=Han}A-Za-z0-9._-]/gu, '_').slice(0, 64);
    for (const id of [trimmed, clean]) {
      if (id.length === 0 || id.includes('/') || id.includes('\\') || id.includes('..')) continue;
      allowed.add(`ch_feishu_${id}`);
      allowed.add(`ch_bot_${id}`);
    }
  };
  addBotId(input.botId ?? '');
  for (const childId of input.extraChildBotIds ?? []) addBotId(childId);
  const rawWs = (input.workspace ?? '').trim();
  if (rawWs.length > 0 && pathGuard.SAFE_WORKSPACE_ID_RE.test(rawWs)) {
    allowed.add(`ws_${rawWs}`);
  }
  return allowed;
}

/**
 * 扫描消息文本中引用的本作用域渠道附件与 Web 附件，在严格边界校验下提取并拼装只读正文块。
 * 安全边界：仅放行 `allowedChannelDirs` 白名单目录内的普通非敏感文件，杜绝跨 Bot / 越界读取。
 */
export function resolveScopedAttachmentExtracts(input: {
  readonly channelsRoot: string;                       /** 运行时 channels 根目录 */
  readonly messageTexts: readonly string[];            /** 待扫描的消息文本数组 */
  readonly allowedChannelDirs: ReadonlySet<string>;    /** 当前会话允许读取的渠道子目录名白名单 */
  readonly maxPerFileChars?: number;                   /** 单附件提取字符上限（默认 12000） */
  readonly maxTotalChars?: number;                     /** 总提取字符上限（默认 24000） */
}): string {
  // 1. 快速短路：消息无附件路径或站内附件链接时零磁盘 I/O 返回
  const joined = input.messageTexts.join('\n');
  if (!joined.includes('channels/') && !joined.includes('/api/attachments/att_')) return '';
  if (!fs.existsSync(input.channelsRoot)) return '';
  const realChannelsRoot = fs.realpathSync.native(input.channelsRoot);
  const perFileCap = input.maxPerFileChars ?? DEFAULT_EXTRACT_MAX_CHARS;
  const totalCap = input.maxTotalChars ?? DEFAULT_EXTRACT_MAX_CHARS * 2;

  // 2. 收集本作用域内合法且可提取的附件文件目标（去重，最多 6 个）
  const targets: { readonly key: string; readonly filePath: string; readonly displayName: string }[] = [];
  const seen = new Set<string>();
  for (const m of joined.matchAll(CHANNEL_ATT_REF_RE)) {
    if (targets.length >= MAX_SCOPED_ATTACHMENTS) break;
    const chDir = m[1] ?? '';
    const dayDir = m[2] ?? '';
    const fileName = m[3] ?? '';
    const key = `ch:${chDir}/${dayDir}/${fileName}`;
    if (seen.has(key) || !input.allowedChannelDirs.has(chDir)) continue;
    if (pathGuard.是否敏感文件名({ fileName }) || !isExtractableDocFileName(fileName)) continue;
    const fullPath = path.resolve(realChannelsRoot, chDir, dayDir, 'attachments', fileName);
    if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: fullPath, allowRoot: false })) continue;
    const stat = pathGuard.安全读取链接状态({ targetPath: fullPath });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
    const realFile = fs.realpathSync.native(fullPath);
    if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: realFile, allowRoot: false })) continue;
    seen.add(key);
    targets.push({ key, filePath: realFile, displayName: fileName });
  }
  for (const m of joined.matchAll(WEB_ATT_REF_RE)) {
    if (targets.length >= MAX_SCOPED_ATTACHMENTS) break;
    const attId = m[1] ?? '';
    const dayStamp = m[2] ?? '';
    const key = `att:${attId}`;
    if (seen.has(key)) continue;
    const found = locateScopedWebAttachment(realChannelsRoot, input.allowedChannelDirs, attId, dayStamp);
    if (found === undefined) continue;
    seen.add(key);
    targets.push({ key, filePath: found.filePath, displayName: found.displayName });
  }

  // 3. 在总字符预算内逐个提取正文并格式化输出（若 d3runtime/mineru 已就绪则自动增强复杂 PDF/PPTX）
  const d3RuntimeRoot = path.resolve(realChannelsRoot, '..', 'd3runtime');
  const blocks: string[] = [];
  let usedChars = 0;
  for (const item of targets) {
    const budget = Math.min(perFileCap, totalCap - usedChars);
    if (budget < 120) break;
    const res = extractDocTextFromFile({
      filePath: item.filePath, fileName: item.displayName, maxChars: budget, d3RuntimeRoot,
    });
    if (res === undefined) continue;
    const note = res.truncated ? '，已截断预览' : '';
    blocks.push(
      `【附件文档正文：${item.displayName}（格式=${res.kind}，共 ${String(res.totalChars)} 字${note}）】\n${res.text}`,
    );
    usedChars += res.text.length;
  }
  return blocks.join('\n\n');
}
