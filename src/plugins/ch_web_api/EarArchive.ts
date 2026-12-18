/** 随听的文件读写、知识库格式转换和音频配额。流程由 E3 编排。 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Bus } from '../../Bus.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 常量、类型契约与对接码配置读写 =======================================

export const SAFE_CODE_RE = /^[A-Za-z0-9_-]{3,40}$/u;
export const SAFE_UID_RE = /^[A-Za-z0-9_-]{3,72}$/u;
const MAX_CLIP_BYTES = 2 * 1024 * 1024;
export const DEFAULT_AUDIO_MB = 300;
const EAR_KB_CATEGORY = '随听归档';

/** 单个玄圭随听对接码配置与统计结构。 */
export interface EarPairingRule {
  readonly code: string;                  /** 对接码（3~40位字母/数字/_/-） */
  readonly label: string;                 /** 设备或场景展示名称 */
  readonly enabled: boolean;              /** 是否允许该对接码写入 */
  readonly acceptAudio: boolean;          /** 是否接收并留存压缩录音 .m4a */
  readonly maxAudioMb: number;            /** 该对接码音频滚动配额上限（MB） */
  readonly receivedTextCount: number;     /** 累计已入库去重句子数 */
  readonly lastSyncAt: number | null;     /** 最近同步毫秒时间戳 */
  readonly rootDocId: string;             /** 对应知识库目录根文档 ID */
}

export interface StoredTranscript {
  readonly uid: string;                   /** 客户端稳定去重编号 */
  readonly timestampMs: number;           /** 发言毫秒时间戳 */
  readonly durationMs: number;            /** 语音时长毫秒 */
  readonly speakerLabel: string;          /** 说话人展示名 */
  readonly isOwner: boolean;              /** 是否为主人本人 */
  readonly text: string;                  /** 转写文字正文 */
  readonly audioFile: string;             /** 可选压缩 .m4a 文件名 */
}

export interface StoredSummary {
  readonly uid: string;                       /** 总结唯一去重编号 */
  readonly createdAtMs: number;               /** 生成时间戳 */
  readonly rangeLabel: string;                /** 覆盖时段说明 */
  readonly summary: string;                   /** 阶段文字总结 */
  readonly advice: string;                    /** AI 建议 */
  readonly actionItems: readonly string[];    /** 行动项列表 */
}

export interface DayArchiveBucket {
  readonly transcripts: Record<string, StoredTranscript>;    /** 按 uid 去重的当日对话表 */
  readonly summaries: Record<string, StoredSummary>;         /** 按 uid 去重的当日总结表 */
}

export const SCANNER_PROMPT = [
  '请执行「随听知识库自动提炼工作清单」巡检：',
  '1. 读取知识库中分类为「随听归档」且近期更新的随听记录文档（重点看今日与昨日记录）；',
  '2. 先调用 checklist_list 读取现有未完成与近期已完成工作清单，严禁重复创建同一事项；',
  '3. 仅当随听记录中出现明确的承诺事项、客户跟进、待验证卡点或可执行待办时，调用 checklist_create 新建任务',
  '（标题严格 <= 20 字，标签包含 "随听提炼"，正文引用具体时间点与原话），或调用 checklist_add_block 追加进展；',
  '4. 若无新增可执行待办，直接简短汇报“无新增随听待办”并结束。',
].join('\n');

/** 格式化东八区自然日 YYYY-MM-DD 与时钟 HH:MM:SS。 */
export function formatCnDateTime(ms: number): { readonly day: string; readonly clock: string } {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  const d = new Date(safeMs + 8 * 3_600_000);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const day = `${String(d.getUTCFullYear())}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  const clock = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
  return { day, clock };
}

/** 仅允许缺失的归档初始化，读盘异常必须中止写入。 */
export async function readArchiveFile(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}


/** 原子写入 JSON 文件。 */
export async function writeJsonAtomic(targetPath: string, data: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${recordUtils.generateId20()}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    await fsp.rename(tmp, targetPath);
  } finally {
    await fsp.unlink(tmp).catch(() => undefined);
  }
}

/** 读取并规整对接码清单（尚无配置时禁止配对）。 */
export async function loadPairings(rootDir: string): Promise<EarPairingRule[]> {
  const filePath = path.join(rootDir, 'pairings.json');
  const raw = await readArchiveFile(filePath);
  if (raw === undefined) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error('无效的随听配置');
    const out: EarPairingRule[] = [];
    for (const item of parsed) {
      const rec = recordUtils.toPlainObject(item);
      const code = recordUtils.readStringField({ record: rec, keys: ['code'] });
      if (!SAFE_CODE_RE.test(code)) continue;
      const mb = Number(rec.maxAudioMb ?? DEFAULT_AUDIO_MB);
      let maxAudioMb = DEFAULT_AUDIO_MB;
      if (Number.isFinite(mb)) maxAudioMb = Math.max(10, Math.min(5000, Math.round(mb)));
      out.push({
        code,
        label: recordUtils.readStringField({ record: rec, keys: ['label'] }) || code,
        enabled: rec.enabled !== false,
        acceptAudio: rec.acceptAudio !== false,
        maxAudioMb,
        receivedTextCount: Math.max(0, Math.floor(Number(rec.receivedTextCount ?? 0) || 0)),
        lastSyncAt: typeof rec.lastSyncAt === 'number' && rec.lastSyncAt > 0 ? rec.lastSyncAt : null,
        rootDocId: recordUtils.readStringField({ record: rec, keys: ['rootDocId'] }),
      });
    }
    return out;
  } catch {
    throw new Error('随听配置无法解析，已停止覆盖');
  }
}

interface AudioFileEntry {
  readonly abs: string;        /** 文件绝对路径 */
  readonly size: number;       /** 文件字节大小 */
  readonly mtimeMs: number;    /** 最近修改毫秒时间戳 */
}

/** 递归统计单个对接码目录下的 `.m4a` 文件清单与总字节数。 */
export async function listAudioFiles(dirPath: string): Promise<AudioFileEntry[]> {
  const result: AudioFileEntry[] = [];
  const entries = await fsp.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      const sub = await listAudioFiles(full);
      result.push(...sub);
    } else if (ent.isFile() && ent.name.endsWith('.m4a')) {
      const st = await fsp.stat(full).catch(() => undefined);
      if (st) result.push({ abs: full, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return result;
}

/** 按配额自动滚动淘汰最旧 `.m4a` 文件，确保服务器录音占用绝不超限。 */
export async function pruneAudioOverQuota(
  codeAudioDir: string, maxAudioMb: number, unlink: typeof fsp.unlink = fsp.unlink,
): Promise<number> {
  const files = await listAudioFiles(codeAudioDir);
  let total = files.reduce((acc, f) => acc + f.size, 0);
  const limitBytes = Math.max(10, maxAudioMb) * 1024 * 1024;
  if (total <= limitBytes) return total;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const f of files) {
    if (total <= limitBytes) break;
    try { await unlink(f.abs); } catch { continue; }
    total = Math.max(0, total - f.size);
  }
  return total;
}


// ======================================= 2. 知识库按天归档渲染与定时清单扫描联动 =======================================

/** 将单日随听总结与逐句记录渲染为可读 Markdown（自动附带压缩录音播放链接）。 */
function renderDailyArchiveMarkdown(code: string, label: string, day: string, bucket: DayArchiveBucket): string {
  const sums = Object.values(bucket.summaries).sort((a, b) => a.createdAtMs - b.createdAtMs);
  const trs = Object.values(bucket.transcripts).sort((a, b) => a.timestampMs - b.timestampMs);
  const lines: string[] = [
    `# ${day} 随听记录 · ${label}`,
    '',
    `- **对接码**：\`${code}\` · **累计句数**：${String(trs.length)} 句 · **阶段总结**：${String(sums.length)} 份`,
    '',
  ];
  if (sums.length > 0) {
    lines.push('## AI 阶段总结与建议', '');
    for (const s of sums) {
      const { clock } = formatCnDateTime(s.createdAtMs);
      lines.push(`### ${clock} · ${s.rangeLabel || '阶段复盘'}`);
      if (s.summary) lines.push(`- **总结**：${s.summary}`);
      if (s.advice) lines.push(`- **建议**：${s.advice}`);
      if (s.actionItems.length > 0) lines.push(`- **行动项**：${s.actionItems.join('；')}`);
      lines.push('');
    }
  }
  lines.push(`## 逐句听记与压缩录音（共 ${String(trs.length)} 句）`, '');
  for (const t of trs) {
    const { clock } = formatCnDateTime(t.timestampMs);
    const dur = (Math.max(0, t.durationMs) / 1000).toFixed(1);
    let roleTag = t.speakerLabel || '他人';
    if (t.isOwner) roleTag = `**${t.speakerLabel || '主人'}**`;
    let audioLink = '';
    if (t.audioFile.length > 0) {
      const u = `./api/ear/audio/${encodeURIComponent(code)}/${day}/${encodeURIComponent(t.audioFile)}`
        + `?code=${encodeURIComponent(code)}`;
      audioLink = ` [🔊 录音 ${dur}s](${u})`;
    }
    lines.push(`- \`${clock}\` 【${roleTag}】(${dur}s)：${t.text}${audioLink}`);
  }
  return lines.join('\n');
}

/** 将当日归档幂等写入玄圭知识库（对接码根目录 -> 按天子文档）。 */
export async function syncDayToKnowledgeBase(params: {
  readonly saveRoot: (id: string) => Promise<void>;    /** 根文档建成后立即记下编号 */
  readonly bus: Bus;                                   /** 总线门面 */
  readonly pairing: EarPairingRule;                    /** 目标对接码配置 */
  readonly day: string;                                /** 自然日 YYYY-MM-DD */
  readonly bucket: DayArchiveBucket;                   /** 当日去重数据桶 */
}): Promise<string> {
  const { bus, pairing, day, bucket } = params;
  if (!httpCore.isPluginOnline({ bus, pluginName: 'decision', reason: '同步随听归档至知识库前检查 decision 在线' })) {
    return pairing.rootDocId;
  }
  const cfg = httpCore.readConfig(bus, '同步随听知识库前读取默认机器人');
  const botId = cfg.bots[0]?.id || 'assistant';
  const listed = bus.CallFn({
    from: 'ch_web_api', plugin: 'decision', fn: 'listKnowledgeDocs',
    args: [{ category: EAR_KB_CATEGORY }],
    reason: '查找随听归档知识库目录与当日文档避免重复新建',
  });
  const rootTitle = `随听归档 · ${pairing.label} (${pairing.code})`;
  let rootDocId = pairing.rootDocId;
  if (!rootDocId || !listed.items.some((d) => d.id === rootDocId)) {
    const foundRoot = listed.items.find((d) => d.title === rootTitle && !d.parentId);
    const rootDoc = bus.CallFn({
      from: 'ch_web_api', plugin: 'decision', fn: 'upsertKnowledgeDoc',
      args: [{
        ...(foundRoot ? { id: foundRoot.id } : {}),
        botId, title: rootTitle, parentId: '', category: EAR_KB_CATEGORY,
        summary: `玄圭随听对接码 ${pairing.code}（${pairing.label}）的历史文字与压缩录音按天归档目录。`,
        content: `# ${rootTitle}\n\n所有通过对接码 \`${pairing.code}\` 上传的历史与实时听记记录均按天归档在本目录下，并由 AI 定时扫描提炼至工作清单。`,
        tags: [EAR_KB_CATEGORY, pairing.code], actor: 'ear-sync',
      }],
      reason: '确保随听对接码知识库根文档存在',
    });
    rootDocId = rootDoc.id;
    if (pairing.rootDocId !== rootDocId) await params.saveRoot(rootDocId);
  }

  const dayTitle = `${day} 随听记录 · ${pairing.label}`;
  const foundDay = listed.items.find((d) => d.parentId === rootDocId && d.title === dayTitle);
  const trCount = Object.keys(bucket.transcripts).length;
  const sumCount = Object.keys(bucket.summaries).length;
  bus.CallFn({
    from: 'ch_web_api', plugin: 'decision', fn: 'upsertKnowledgeDoc',
    args: [{
      ...(foundDay ? { id: foundDay.id } : {}),
      botId, title: dayTitle, parentId: rootDocId, category: EAR_KB_CATEGORY,
      summary: `${day} 共记录 ${String(trCount)} 句对话、${String(sumCount)} 份阶段总结（对接码 ${pairing.code}）。`,
      content: renderDailyArchiveMarkdown(pairing.code, pairing.label, day, bucket),
      tags: [EAR_KB_CATEGORY, pairing.code, day], actor: 'ear-sync',
    }],
    reason: '幂等更新随听当日知识库归档文档',
  });
  return rootDocId;
}

/** 从请求头或载荷解析对接码并在已启用清单中执行常数时间匹配。 */
export function matchEnabledPairing(
  pairings: readonly EarPairingRule[], rawCode: string,
): { readonly index: number; readonly rule: EarPairingRule } | undefined {
  const clean = rawCode.trim();
  if (!SAFE_CODE_RE.test(clean)) return undefined;
  for (let i = 0; i < pairings.length; i += 1) {
    const rule = pairings[i];
    if (rule && rule.enabled && httpCore.safeTokenMatch(clean, rule.code)) return { index: i, rule };
  }
  return undefined;
}

/** 安全落盘单条压缩 `.m4a` 录音片段，成功返回文件名。 */
export async function saveOptionalAudioClip(input: {
  readonly rootDir: string;     /** ear_sync 根目录 */
  readonly code: string;        /** 对接码 */
  readonly day: string;         /** 自然日 */
  readonly uid: string;         /** 去重编号 */
  readonly rawB64: string;      /** Base64 编码的 m4a 音频 */
}): Promise<string> {
  if (input.rawB64.length === 0) return '';
  const data = input.rawB64.replace(/^data:[^;,]+;base64,/iu, '').trim();
  const length = data.replace(/={1,2}$/u, '').length;
  if (Math.floor(length * 3 / 4) > MAX_CLIP_BYTES) {
    throw httpCore.createRouteError({ statusCode: 413, message: '随听录音超过 2 MiB' });
  }
  const invalid = httpCore.createRouteError({ statusCode: 400, message: '非法的随听录音容器' });
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(data) || length % 4 === 1) throw invalid;
  const buf = Buffer.from(data, 'base64');
  if (buf.length < 16 || buf.toString('ascii', 4, 8) !== 'ftyp') throw invalid;
  const boxSize = buf.readUInt32BE(0);
  if (boxSize < 16 || boxSize > buf.length) throw invalid;
  const fileName = input.uid + '.m4a';
  const target = path.join(input.rootDir, 'audio', input.code, input.day, fileName);
  const bounds = { rootPath: input.rootDir, targetPath: target };
  await pathGuard.校验受控写入祖先(bounds);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await pathGuard.校验受控写入祖先(bounds);
  const tmp = target + '.' + recordUtils.generateId20() + '.tmp';
  try {
    await fsp.writeFile(tmp, buf, { flag: 'wx', mode: 0o600 });
    await fsp.rename(tmp, target);
  } finally {
    await fsp.unlink(tmp).catch(() => undefined);
  }
  return fileName;
}


/** 将一批上传的文字、录音和摘要合并到同一自然日的存量数据中。 */
export async function 合并随听归档(input: {
  rootDir: string;                  /** 随听目录 */
  rule: EarPairingRule;             /** 当前对接规则 */
  body: Record<string, unknown>;    /** 上传数据 */
}) {
  const { rootDir, rule, body } = input;
  const rawTrs = Array.isArray(body.transcripts) ? body.transcripts.slice(0, 60) : [];
  const rawSums = Array.isArray(body.summaries) ? body.summaries.slice(0, 30) : [];
  const touchedDays = new Map<string, DayArchiveBucket>();

  const getBucket = async (day: string): Promise<DayArchiveBucket> => {
    const cached = touchedDays.get(day);
    if (cached) return cached;
    const p = path.join(rootDir, 'days', rule.code, `${day}.json`);
    let loaded: DayArchiveBucket = { transcripts: {}, summaries: {} };
    await pathGuard.校验受控写入祖先({ rootPath: rootDir, targetPath: p });
    const txt = await readArchiveFile(p);
    if (txt !== undefined) {
      try {
        const obj = recordUtils.toPlainObject(JSON.parse(txt) as unknown);
        loaded = {
          transcripts: recordUtils.toPlainObject(obj.transcripts) as Record<string, StoredTranscript>,
          summaries: recordUtils.toPlainObject(obj.summaries) as Record<string, StoredSummary>,
        };
      } catch { throw new Error('当日随听归档无法解析，已停止覆盖'); }
    }
    touchedDays.set(day, loaded);
    return loaded;
  };

  let acceptedTranscripts = 0;
  let audioSaved = 0;
  for (const raw of rawTrs) {
    const rec = recordUtils.toPlainObject(raw);
    const text = recordUtils.readStringField({ record: rec, keys: ['text'] });
    if (text.length === 0) continue;
    const ts = Number(rec.timestampMs ?? Date.now()) || Date.now();
    const rawUid = recordUtils.readStringField({ record: rec, keys: ['uid', 'recordUid'] });
    const validUid = SAFE_UID_RE.test(rawUid) && !recordUtils.RESERVED_PROTO_KEYS.has(rawUid);
    const uid = validUid ? rawUid : `tr_${String(ts)}`;
    const { day } = formatCnDateTime(ts);
    const bucket = await getBucket(day);
    let audioFile = bucket.transcripts[uid]?.audioFile ?? '';
    const rawB64 = recordUtils.readStringField({ record: rec, keys: ['audioBase64'] });
    if (rule.acceptAudio && audioFile.length === 0 && rawB64.length > 0) {
      audioFile = await saveOptionalAudioClip({ rootDir, code: rule.code, day, uid, rawB64 });
      audioSaved += audioFile.length > 0 ? 1 : 0;
    }
    if (!Object.hasOwn(bucket.transcripts, uid)) acceptedTranscripts += 1;
    bucket.transcripts[uid] = {
      uid, timestampMs: ts, durationMs: Math.max(0, Math.floor(Number(rec.durationMs ?? 0) || 0)),
      speakerLabel: recordUtils.readStringField({ record: rec, keys: ['speakerLabel'] }) || '他人',
      isOwner: rec.isOwner === true, text, audioFile,
    };
  }

  let acceptedSummaries = 0;
  for (const raw of rawSums) {
    const rec = recordUtils.toPlainObject(raw);
    const summary = recordUtils.readStringField({ record: rec, keys: ['summary'] });
    if (summary.length === 0) continue;
    const ts = Number(rec.createdAtMs ?? Date.now()) || Date.now();
    const rawUid = recordUtils.readStringField({ record: rec, keys: ['uid', 'summaryUid'] });
    const validUid = SAFE_UID_RE.test(rawUid) && !recordUtils.RESERVED_PROTO_KEYS.has(rawUid);
    const uid = validUid ? rawUid : `sum_${String(ts)}`;
    const { day } = formatCnDateTime(ts);
    const bucket = await getBucket(day);
    if (!Object.hasOwn(bucket.summaries, uid)) acceptedSummaries += 1;
    bucket.summaries[uid] = {
      uid, createdAtMs: ts,
      rangeLabel: recordUtils.readStringField({ record: rec, keys: ['rangeLabel'] }),
      summary,
      advice: recordUtils.readStringField({ record: rec, keys: ['advice'] }),
      actionItems: Array.isArray(rec.actionItems) ? recordUtils.readStringList(rec.actionItems) : [],
    };
  }

  return { touchedDays, acceptedTranscripts, acceptedSummaries, audioSaved };
}
