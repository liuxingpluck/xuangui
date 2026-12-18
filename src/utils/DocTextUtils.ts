/** 零脚本执行文档纯文本提取与受控附件解析工具（支持 Office/PDF/纯文本，带 Zip Bomb 防护与作用域隔离）。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as d3RuntimeManager from './D3RuntimeManager.ts';
import * as recordUtils from './RecordUtils.ts';
import * as pathGuard from './PathGuard.ts';


// ======================================= 一、安全预算常量、支持格式集合与结果契约 =======================================

export const MAX_DOC_RAW_BYTES = 50 * 1024 * 1024;
const MAX_UNZIP_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 256;
export const DEFAULT_EXTRACT_MAX_CHARS = 12_000;
const MAX_SCOPED_ATTACHMENTS = 6;

const OFFICE_OR_PDF_EXTS = new Set<string>(['.docx', '.xlsx', '.xls', '.ods', '.pptx',
  '.pdf', '.epub', '.rtf', '.zip']);
const PLAIN_TEXT_EXTS = new Set<string>([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.log', '.ini', '.conf', '.ts', '.tsx', '.js', '.mjs',
  '.py', '.rs', '.go', '.java', '.sql', '.sh',
]);
const XML_ENTITY_MAP: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
const PDF_ESC_BYTES: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 };
const CHANNEL_ATT_REF_RE = new RegExp(
  'channels/((?:ch_feishu_|ch_bot_|ws_)[^\\s\\]"\'>\\\\/]+)/(\\d{4}-\\d{2}-\\d{2})/attachments/([^\\s\\]"\'>\\\\/]+)',
  'gu',
);
export const ATTACHMENT_ID_RE = /^att_(\d{8})(?:_[a-f0-9]{12}|\d{6,}_[a-z0-9]{4,16})$/iu;
export const SAFE_STORAGE_EXT_RE = /^\.[a-z0-9]{1,16}$/u;
export const SAFE_CHANNEL_ATT_DIR_RE = /^(?:ch_feishu_|ch_bot_|ws_)[\p{Script=Han}A-Za-z0-9._-]{1,80}$/u;
const WEB_ATT_REF_RE = /(?:\.\/|\/)?api\/attachments\/(att_\d{8,}_[a-z0-9]{4,16})\b/giu;

/** 提取出的文档逻辑类别。 */
export type DocExtractKind = 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'zip' | 'text';

/** 单份文档纯文本提取结果。 */
export interface DocExtractResult {
  readonly kind: DocExtractKind;    /** 识别出的文档类别 */
  readonly text: string;            /** 清洗并按预算裁剪后的纯文本正文 */
  readonly totalChars: number;      /** 裁剪前的总字符数 */
  readonly truncated: boolean;      /** 是否因超出字符预算而发生截断 */
}


// ======================================= 二、XML / 文本归一化与 PKZIP 安全读取辅助 =======================================

/** 判断文件名是否属于需结构化提取的 Office 或 PDF 文档。 */
export function isOfficeOrPdfFileName(fileName: string): boolean {
  return OFFICE_OR_PDF_EXTS.has(path.extname(fileName.trim()).toLowerCase());
}

/** 判断文件名是否属于支持纯文本提取的文档或文本附件。 */
export function isExtractableDocFileName(fileName: string): boolean {
  const ext = path.extname(fileName.trim()).toLowerCase();
  return OFFICE_OR_PDF_EXTS.has(ext) || PLAIN_TEXT_EXTS.has(ext);
}

/** 校验目标路径是否为受控根目录内的真实普通文件（拒绝符号链接与越界）。 */
function resolveRealFileInsideRoot(rootPath: string, targetPath: string): string | undefined {
  if (!pathGuard.严格位于目录内({ rootPath, targetPath, allowRoot: false })) return undefined;
  const segments = path.relative(rootPath, targetPath).split(path.sep);
  if (segments.some(pathGuard.是否危险路径段)) return undefined;
  let cursor = rootPath;
  if (!pathGuard.安全读取链接状态({ targetPath: cursor })?.isDirectory()) return undefined;
  for (const part of segments) {
    cursor = path.join(cursor, part);
    const node = pathGuard.安全读取链接状态({ targetPath: cursor });
    if (!node || node.isSymbolicLink()) return undefined;
    if (cursor === targetPath && !node.isFile()) return undefined;
  }
  try {
    const realFile = fs.realpathSync.native(targetPath);
    const realRoot = fs.realpathSync.native(rootPath);
    if (pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realFile, allowRoot: false })) return realFile;
  } catch { return undefined; }
  return undefined;
}

/** 解码 XML 命名实体与十进制/十六进制字符引用。 */
function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (full, body: string) => {
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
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
  return cleaned.split('\n').map((line) => line.replace(/[ \t]+$/u, '')).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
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

/** 按压缩方法解压单个 ZIP 条目切片（仅支持 STORED=0 与 DEFLATE=8）。 */
function inflateZipSlice(slice: Buffer, method: number, maxOutputLength: number): Buffer | undefined {
  try {
    if (method === 0) return slice.length <= maxOutputLength ? slice : undefined;
    if (method === 8) return zlib.inflateRawSync(slice, { maxOutputLength });
    return undefined;
  } catch { return undefined; }
}

interface ZipEntry {
  name: string;           /** 解码后的名称 */
  uncompSize: number;     /** 解压字节数 */
  compSize: number;       /** 压缩字节数 */
  method: number;         /** 压缩算法 */
  dataStart: number;      /** 压缩数据偏移 */
}

/** 对照中央目录和本地文件头，拒绝分卷、加密、ZIP64 及越界记录。 */
function readSafeZipCentralDirectory(buffer: Buffer) {
  const minPos = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let pos = buffer.length - 22; pos >= minPos; pos -= 1) {
    if (buffer.readUInt32LE(pos) !== 0x06054b50 || pos + 22 + buffer.readUInt16LE(pos + 20) !== buffer.length) continue;
    eocd = pos;
    break;
  }
  if (eocd < 0 || buffer.readUInt32LE(eocd + 4) !== 0) return undefined;
  const totalCount = buffer.readUInt16LE(eocd + 10);
  if (totalCount === 0xffff || totalCount !== buffer.readUInt16LE(eocd + 8)) return undefined;
  const start = buffer.readUInt32LE(eocd + 16);
  if (start + buffer.readUInt32LE(eocd + 12) !== eocd) return undefined;
  let cursor = start;
  const rows: ZipEntry[] = [];
  for (let i = 0; i < Math.min(totalCount, MAX_ZIP_ENTRIES); i += 1) {
    if (cursor + 46 > eocd || buffer.readUInt32LE(cursor) !== 0x02014b50) return undefined;
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const local = buffer.readUInt32LE(cursor + 42);
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLen);
    if ((flags & 1) !== 0 || uncompSize === 0xffffffff || buffer.readUInt16LE(cursor + 34) !== 0) return undefined;
    if (local + 30 > start || buffer.readUInt32LE(local) !== 0x04034b50) return undefined;
    if (buffer.readUInt16LE(local + 6) !== flags || buffer.readUInt16LE(local + 8) !== method) return undefined;
    if (buffer.readUInt16LE(local + 26) !== nameLen) return undefined;
    if (!nameBytes.equals(buffer.subarray(local + 30, local + 30 + nameLen))) return undefined;
    const dataStart = local + 30 + nameLen + buffer.readUInt16LE(local + 28);
    if (dataStart + compSize > start || (method === 0 && compSize !== uncompSize)) return undefined;
    // bit 3 使用数据描述符时，本地文件头允许两个长度尚未写入。
    const placeholders = (flags & 8) !== 0 && buffer.readBigUInt64LE(local + 18) === 0n;
    const sameSize = buffer.readUInt32LE(local + 18) === compSize && buffer.readUInt32LE(local + 22) === uncompSize;
    if (!placeholders && !sameSize) return undefined;
    cursor += 46 + nameLen + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
    if (cursor > eocd || nameLen === 0) return undefined;
    let name: string | undefined;
    if ((flags & 0x800) === 0) name = decodePlainTextBuffer(nameBytes);
    else {
      try { name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes); } catch { return undefined; }
    }
    if (!name || name.includes('\0')) return undefined;
    rows.push({ name, uncompSize, compSize, method, dataStart });
  }
  if (rows.length === totalCount && cursor !== eocd) return undefined;
  return { rows, totalCount };
}

function inflateZipEntry(buffer: Buffer, row: ZipEntry, remain: number) {
  if (!row.uncompSize || row.uncompSize > remain) return undefined;
  const raw = buffer.subarray(row.dataStart, row.dataStart + row.compSize);
  const data = inflateZipSlice(raw, row.method, row.uncompSize);
  return data?.length === row.uncompSize ? data : undefined;
}

/** 从 PKZIP 缓冲区按中央目录安全解压匹配条目。 */
function readZipEntries(buffer: Buffer, filterFn: (name: string) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let remain = MAX_UNZIP_TOTAL_BYTES;
  for (const row of readSafeZipCentralDirectory(buffer)?.rows ?? []) {
    if (!filterFn(row.name)) continue;
    const data = inflateZipEntry(buffer, row, remain);
    if (data) out.set(row.name, data);
    remain -= row.uncompSize;
    if (remain <= 0) break;
  }
  return out;
}

/** 提取名称末尾数字序号，供工作表与幻灯片自然升序排列。 */
function trailingNumber(name: string): number {
  const m = /(\d+)\.xml$/u.exec(name);
  return m !== null ? Number.parseInt(m[1] ?? '0', 10) : 0;
}


// ===================================== 三、Office（DOCX / XLSX / PPTX）与 PDF 纯文本解析器 =====================================

/** 提取 `.docx` 缓冲区正文（依次包含页眉、主文档与页脚）。 */
function extractDocxText(buffer: Buffer): string {
  const entries = readZipEntries(buffer, (n) => (
    n === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/u.test(n)
  ));
  if (entries.size === 0) return '';
  const keys = [...entries.keys()];
  const ordered = [
    ...keys.filter((k) => k.startsWith('word/header')).sort(),
    ...(entries.has('word/document.xml') ? ['word/document.xml'] : []),
    ...keys.filter((k) => k.startsWith('word/footer')).sort(),
  ];
  const parts: string[] = [];
  for (const key of ordered) {
    const raw = entries.get(key);
    if (raw === undefined) continue;
    const xml = raw.toString('utf8')
      .replace(/<\/w:(?:p|tr)>|<w:(?:br|cr)[^>]*\/>/gu, '\n')
      .replace(/<\/w:tc>|<w:tab[^>]*\/>/gu, '\t')
      .replace(/<[^>]+>/gu, '');
    const text = normalizeExtractedText(decodeXmlEntities(xml));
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

/** 解析单个工作表 XML 为制表符分隔文本。 */
function parseXlsxSheet(xml: string, sharedStrings: readonly string[]): string {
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
  const entries = readZipEntries(buffer, (n) => (
    n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/u.test(n)
  ));
  const sharedStrings: string[] = [];
  const ssBuf = entries.get('xl/sharedStrings.xml');
  if (ssBuf !== undefined) {
    for (const si of ssBuf.toString('utf8').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu)) {
      const tMatches = [...(si[1] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)];
      sharedStrings.push(tMatches.map((m) => decodeXmlEntities(m[1] ?? '')).join(''));
    }
  }
  const sheetNames = [...entries.keys()]
    .filter((k) => k.startsWith('xl/worksheets/sheet'))
    .sort((a, b) => trailingNumber(a) - trailingNumber(b));
  const parts: string[] = [];
  sheetNames.forEach((name, i) => {
    const sheetBuf = entries.get(name);
    const text = sheetBuf ? parseXlsxSheet(sheetBuf.toString('utf8'), sharedStrings) : '';
    if (text.length > 0) parts.push(`[工作表 ${String(i + 1)}]\n${text}`);
  });
  return parts.join('\n\n');
}

/** 提取 `.pptx` 缓冲区全部幻灯片纯文本。 */
function extractPptxText(buffer: Buffer): string {
  const entries = readZipEntries(buffer, (n) => /^ppt\/slides\/slide\d+\.xml$/u.test(n));
  const slideNames = [...entries.keys()].sort((a, b) => trailingNumber(a) - trailingNumber(b));
  const parts: string[] = [];
  slideNames.forEach((name, i) => {
    const buf = entries.get(name);
    if (buf === undefined) return;
    const paragraphs: string[] = [];
    for (const pMatch of buf.toString('utf8').matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gu)) {
      const line = [...(pMatch[1] ?? '').matchAll(/<a:t>([\s\S]*?)<\/a:t>/gu)]
        .map((m) => decodeXmlEntities(m[1] ?? '')).join('').trim();
      if (line.length > 0) paragraphs.push(line);
    }
    if (paragraphs.length > 0) parts.push(`[幻灯片 ${String(i + 1)}]\n${paragraphs.join('\n')}`);
  });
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

const MAX_CMAP_ENTRIES = 65_536;

/** 单段最多展开 2048 项，源与目标编码至多四字节，重复映射也计入全局预算。 */
function applyPdfBfRangeMatch(m: RegExpExecArray, cmap: Map<string, string>, budget: { remain: number }): void {
  const loHex = m[1] ?? '';
  const hiHex = m[2] ?? '';
  if (hiHex.length !== loHex.length || loHex.length > 8 || (m[3]?.length ?? 0) > 8) return;
  const lo = Number.parseInt(loHex, 16);
  const hi = Number.parseInt(hiHex, 16);
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo || hi - lo >= 2048) return;
  const count = Math.min(hi - lo + 1, budget.remain);
  budget.remain -= count;
  if (m[3] !== undefined) {
    const baseDst = Number.parseInt(m[3], 16);
    if (!Number.isSafeInteger(baseDst) || baseDst + count > 16 ** m[3].length) return;
    for (let idx = 0; idx < count; idx += 1) {
      const srcKey = (lo + idx).toString(16).toUpperCase().padStart(loHex.length, '0');
      const dstHex = (baseDst + idx).toString(16).padStart(m[3].length, '0');
      cmap.set(srcKey, decodeHexCodeUnits(dstHex));
    }
    return;
  }
  let idx = 0;
  for (const item of (m[4] ?? '').matchAll(/<([0-9A-Fa-f]{1,8})>/gu)) {
    if (idx >= count) break;
    const srcKey = (lo + idx).toString(16).toUpperCase().padStart(loHex.length, '0');
    cmap.set(srcKey, decodeHexCodeUnits(item[1] ?? ''));
    idx += 1;
  }
}

/** 解析单个 PDF 字形映射流，所有流共享同一上限。 */
function parsePdfToUnicodeCMap(streamText: string, cmap: Map<string, string>, budget: { remain: number }): void {
  const pair = /<([0-9A-Fa-f]{1,8})>\s*<([0-9A-Fa-f]{1,8})>/gu;
  for (const sec of streamText.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
    for (const m of (sec[1] ?? '').matchAll(pair)) {
      if (budget.remain <= 0) return;
      budget.remain -= 1;
      const src = (m[1] ?? '').toUpperCase();
      const dst = decodeHexCodeUnits(m[2] ?? '');
      if (src.length > 0 && dst.length > 0) cmap.set(src, dst);
    }
  }
  const rangeRe = /<([0-9a-f]{1,8})>\s*<([0-9a-f]{1,8})>\s*(?:<([0-9a-f]{1,8})>|\[([^\]]*)\])/giu;
  for (const sec of streamText.matchAll(/beginbfrange([\s\S]*?)endbfrange/gu)) {
    for (const m of (sec[1] ?? '').matchAll(rangeRe)) {
      if (budget.remain <= 0) return;
      applyPdfBfRangeMatch(m, cmap, budget);
    }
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
    const mapped = PDF_ESC_BYTES[next];
    if (mapped !== undefined) { bytes.push(mapped); }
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

/** 解码单个 PDF 对象流（识别 `/FlateDecode` 压缩与普通未压缩文本流）。 */
function decodePdfStreamSlice(rawSlice: Buffer, dictSlice: string, remain: number): Buffer | undefined {
  if (/\/Subtype\s*\/Image\b/u.test(dictSlice)) return undefined;
  if (!/\/FlateDecode\b/u.test(dictSlice)) return rawSlice.length <= remain ? rawSlice : undefined;
  try {
    return zlib.inflateSync(rawSlice, { maxOutputLength: remain });
  } catch {
    try { return zlib.inflateRawSync(rawSlice, { maxOutputLength: remain }); } catch { return undefined; }
  }
}

/** 扫描 PDF 中全部原始与 FlateDecode 对象流文本（受解压总字节上限约束）。 */
function collectPdfStreamTexts(buffer: Buffer): string[] {
  const streamToken = Buffer.from('stream');
  const endToken = Buffer.from('endstream');
  const texts: string[] = [];
  let cursor = 0;
  let usedBytes = 0;
  let streamCount = 0;
  while (cursor < buffer.length && usedBytes < MAX_UNZIP_TOTAL_BYTES && streamCount < 4096) {
    streamCount += 1;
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
  const budget = { remain: MAX_CMAP_ENTRIES };
  for (const st of streams) {
    if (budget.remain <= 0) break;
    if (st.includes('beginbfchar') || st.includes('beginbfrange')) parsePdfToUnicodeCMap(st, cmap, budget);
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

/** 提取 `.zip` 压缩包中央目录结构与关键文本文件预览（零外部命令、受解压字节上限保护）。 */
function extractZipArchiveSummary(buffer: Buffer): string {
  const directory = readSafeZipCentralDirectory(buffer);
  if (!directory) return '';
  const { totalCount, rows } = directory;
  if (rows.length === 0) return '';

  const lines: string[] = [`[ZIP 压缩包结构：共 ${String(totalCount)} 个条目]`];
  for (const row of rows.slice(0, 160)) lines.push(`- ${row.name} (${String(row.uncompSize)} B)`);
  if (rows.length > 160) lines.push(`- … 其余 ${String(rows.length - 160)} 个条目省略`);

  const skipRe = /(?:^|\/)(?:__pycache__|node_modules|\.git|dist|build)\//iu;
  const prioRe =
    /(?:readme|check_|app\.py|main\.|index\.|package\.json|pyproject\.toml|requirements\.txt|\.md$|\.txt$)/iu;
  const textCandidates = rows
    .filter((r) => !r.name.endsWith('/') && !skipRe.test(r.name) && r.uncompSize > 0 && r.uncompSize <= 65_536)
    .filter((r) => PLAIN_TEXT_EXTS.has(path.extname(r.name).toLowerCase()))
    .sort((a, b) => Number(prioRe.test(b.name)) - Number(prioRe.test(a.name)))
    .slice(0, 6);

  let usedBytes = 0;
  for (const cand of textCandidates) {
    const inflated = inflateZipEntry(buffer, cand, MAX_UNZIP_TOTAL_BYTES - usedBytes);
    usedBytes += cand.uncompSize;
    if (!inflated) continue;
    const decoded = decodePlainTextBuffer(inflated);
    if (decoded !== undefined && decoded.trim().length > 0) {
      lines.push(`\n--- [包内文件预览: ${cand.name}] ---\n${decoded.trim().slice(0, 1800)}`);
    }
  }
  return lines.join('\n');
}

/** 解码纯文本缓冲区（优先严格 UTF-8，回退 GB18030，拒绝含 NUL 字节的二进制文件）。 */
function decodePlainTextBuffer(buffer: Buffer): string | undefined {
  if (buffer.length === 0 || buffer.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try { return new TextDecoder('gb18030', { fatal: false }).decode(buffer); } catch { return undefined; }
  }
}


// ======================================= 四、公开文档提取与受控作用域附件扫描 API =======================================

/** 从内存 Buffer 中零脚本提取常见办公文档、PDF 或纯文本正文。 */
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
  if (ext === '.zip') return clipDocResult('zip', extractZipArchiveSummary(buffer), maxChars);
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
  if (k === 'xlsx' || k === 'xls' || k === 'ods' || ext === '.xlsx' || ext === '.xls' || ext === '.ods') return 'xlsx';
  if (k === 'pptx' || ext === '.pptx') return 'pptx';
  if (k === 'pdf' || ext === '.pdf') return 'pdf';
  return 'text';
}

/** 从本地普通文件安全读取并提取纯文本正文（禁止符号链接、限制 ≤50 MiB；三级管线：Rust -> TS -> MinerU）。 */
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
  let d3Root: string | undefined;
  if (typeof input.d3RuntimeRoot === 'string' && input.d3RuntimeRoot.length > 0) d3Root = input.d3RuntimeRoot;

  let rustScannedPdf = false;
  if (d3Root !== undefined && ext !== '.zip' && (OFFICE_OR_PDF_EXTS.has(ext) || ext === '.html' || ext === '.htm')) {
    const rustRes = d3RuntimeManager.tryExtractWithRustDocparse({
      filePath: input.filePath, d3Root, maxChars: input.maxChars,
    });
    if (rustRes !== undefined) {
      rustScannedPdf = rustRes.scannedPdf;
      if (!rustRes.scannedPdf && rustRes.text.length > 0) {
        return clipDocResult(mapRustDocKind(rustRes.kind, ext), rustRes.text, input.maxChars);
      }
    }
  }

  const builtIn = extractDocTextFromBuffer({
    buffer: fs.readFileSync(input.filePath), fileName: displayName, maxChars: input.maxChars,
  });
  const needMinerU = (ext === '.pdf' || ext === '.pptx')
    && (rustScannedPdf || builtIn === undefined || builtIn.text.trim().length < 32);
  if (needMinerU && d3Root !== undefined) {
    const mineruText = d3RuntimeManager.tryExtractWithMinerU({
      filePath: input.filePath, d3Root, maxChars: input.maxChars,
    });
    if (mineruText !== undefined && mineruText.length > 0) {
      return clipDocResult(ext === '.pptx' ? 'pptx' : 'pdf', mineruText, input.maxChars);
    }
  }
  return builtIn;
}

/** 按安全扩展名存储，无法判定时使用二进制后缀。 */
export function resolveStorageExt(cleanFileName: string): string {
  const ext = path.posix.extname(cleanFileName).toLowerCase();
  return SAFE_STORAGE_EXT_RE.test(ext) ? ext : '.bin';
}

/** 附件实体、元文件均须位于已授权的同一个渠道目录，同步模型上下文和异步下载共用。 */
export function locateScopedWebAttachment(input: {
  channelsRoot: string;                       /** 渠道根目录 */
  allowedChannelDirs: ReadonlySet<string>;    /** 允许访问的渠道目录 */
  attId: string;                              /** 附件编号 */
}) {
  const { channelsRoot, allowedChannelDirs, attId } = input;
  const stamp = ATTACHMENT_ID_RE.exec(attId)?.[1];
  if (!stamp) return undefined;
  const day = stamp.slice(0, 4) + '-' + stamp.slice(4, 6) + '-' + stamp.slice(6, 8);
  for (const chDir of allowedChannelDirs) {
    if (!SAFE_CHANNEL_ATT_DIR_RE.test(chDir)) continue;
    const dir = path.resolve(channelsRoot, chDir, day, 'attachments');
    const metaPath = resolveRealFileInsideRoot(channelsRoot, path.resolve(dir, attId + '.meta.json'));
    if (!metaPath) continue;
    try {
      if (fs.statSync(metaPath).size > 64 * 1024) continue;
      const meta = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(metaPath, 'utf8')) as unknown);
      const original = recordUtils.readStringField({ record: meta, keys: ['fileName', 'name'] });
      const ext = meta.ext ?? resolveStorageExt(original);
      if (typeof ext !== 'string' || !SAFE_STORAGE_EXT_RE.test(ext)) continue;
      const filePath = resolveRealFileInsideRoot(channelsRoot, path.resolve(dir, attId + ext));
      if (!filePath) continue;
      const mimeType = recordUtils.readStringField({ record: meta, keys: ['mimeType'] }) || 'application/octet-stream';
      const displayName = original || attId + ext;
      return { filePath, displayName, metaPath, mimeType, size: fs.statSync(filePath).size };
    } catch { continue; }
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
  if (rawWs.length > 0 && pathGuard.SAFE_WORKSPACE_ID_RE.test(rawWs)) allowed.add(`ws_${rawWs}`);
  return allowed;
}

/** 扫描消息文本中引用的本作用域渠道附件与 Web 附件，在严格边界校验下提取并拼装只读正文块。 */
export function resolveScopedAttachmentExtracts(input: {
  readonly channelsRoot: string;                       /** 运行时 channels 根目录 */
  readonly messageTexts: readonly string[];            /** 待扫描的消息文本数组 */
  readonly allowedChannelDirs: ReadonlySet<string>;    /** 当前会话允许读取的渠道子目录名白名单 */
  readonly maxPerFileChars?: number;                   /** 单附件提取字符上限（默认 12000） */
  readonly maxTotalChars?: number;                     /** 总提取字符上限（默认 24000） */
}): string {
  const joined = input.messageTexts.join('\n');
  if (!joined.includes('channels/') && !joined.includes('/api/attachments/att_')) return '';
  if (!fs.existsSync(input.channelsRoot)) return '';
  const realChannelsRoot = path.resolve(input.channelsRoot);
  const perFileCap = input.maxPerFileChars ?? DEFAULT_EXTRACT_MAX_CHARS;
  const totalCap = input.maxTotalChars ?? DEFAULT_EXTRACT_MAX_CHARS * 2;

  const targets: { readonly filePath: string; readonly displayName: string }[] = [];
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
    const realFile = resolveRealFileInsideRoot(realChannelsRoot, fullPath);
    if (realFile === undefined) continue;
    seen.add(key);
    targets.push({ filePath: realFile, displayName: fileName });
  }
  for (const m of joined.matchAll(WEB_ATT_REF_RE)) {
    if (targets.length >= MAX_SCOPED_ATTACHMENTS) break;
    const attId = m[1] ?? '';
    const key = `att:${attId}`;
    if (seen.has(key)) continue;
    const found = locateScopedWebAttachment({
      channelsRoot: realChannelsRoot, allowedChannelDirs: input.allowedChannelDirs, attId,
    });
    if (!found || !isExtractableDocFileName(found.displayName)) continue;
    seen.add(key);
    targets.push(found);
  }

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
