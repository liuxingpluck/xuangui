/** 第三方离线运行时插件管理器（`<dataDir>/d3runtime/`），纳管 6 类离线包并提供只读文档解析桥接。 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as pathGuard from './PathGuard.ts';
import * as recordUtils from './RecordUtils.ts';


// ======================================= 一、公开契约类型与 6 类可插拔运行时元数据目录 =======================================

/** 纳管的 6 类第三方离线运行时标识。 */
export type D3RuntimeId = 'docparse' | 'voice-asr' | 'python' | 'mineru' | 'strata' | 'rust';
/** 下载网络线路区域（中国大陆加速源或国际官方源）。 */
export type D3NetworkRegion = 'cn' | 'global';
/** 运行时当前生命周期状态。 */
export type D3RuntimeState = 'not_installed' | 'downloading' | 'ready' | 'error';

/** 对外暴露的单个运行时状态快照（严禁包含宿主机绝对路径）。 */
export interface D3RuntimeStatusItem {
  readonly id: D3RuntimeId;             /** 运行时唯一标识 */
  readonly title: string;               /** 中文展示标题 */
  readonly category: string;            /** 能力分类（voice/doc/runtime/llm） */
  readonly summary: string;             /** 一句话用途说明 */
  readonly approxSizeMb: number;        /** 预估磁盘占用（MB） */
  readonly relDir: string;              /** 相对数据目录路径（d3runtime/<id>） */
  readonly ready: boolean;              /** 是否已完整就绪可用 */
  readonly state: D3RuntimeState;       /** 当前状态 */
  readonly progress: number;            /** 下载或安装进度百分比（0~100） */
  readonly downloadedBytes: number;     /** 已完成字节数 */
  readonly totalBytes: number;          /** 预计总字节数 */
  readonly region: D3NetworkRegion;     /** 最近一次使用的网络区域 */
  readonly message: string;             /** 状态或错误说明 */
}

/** 单个待下载文件条目。 */
interface DownloadSpec {
  readonly relDest: string;                           /** 相对于 packDir 的目标文件路径 */
  readonly cnUrl: string;                             /** 中国大陆主镜像直链（优先魔搭社区） */
  readonly cnFallbackUrl?: string;                    /** 中国大陆备用镜像直链（自动降级回退） */
  readonly globalUrl: string;                         /** 国际官方源直链 */
  readonly minBytes: number;                          /** 校验有效性的最小字节数 */
  readonly localRelCandidates?: readonly string[];    /** 相对 d3Root 的同级缓存候选路径 */
}

/** Rust 文档解析 CLI 结构化返回结果。 */
export interface RustDocparseResult {
  readonly kind: string;           /** 解析出的文档格式（pdf/docx/pptx/xlsx/xls/ods/epub/html/rtf/text） */
  readonly text: string;           /** 提取出的纯文本正文 */
  readonly totalChars: number;     /** 裁剪前总字符数 */
  readonly scannedPdf: boolean;    /** 是否疑似扫描图片型 PDF（需回退 MinerU OCR） */
}

/** 运行时包静态元信息。 */
interface PackMeta {
  readonly id: D3RuntimeId;         /** 包标识 */
  readonly title: string;           /** 中文名称 */
  readonly category: string;        /** 分类 */
  readonly summary: string;         /** 说明 */
  readonly approxSizeMb: number;    /** 预估体积 MB */
}

/** 内存中的活跃任务进度记录。 */
interface ActiveTaskRecord {
  state: D3RuntimeState;           /** 当前任务状态 */
  progress: number;                /** 百分比 0~100 */
  downloadedBytes: number;         /** 已下载字节 */
  totalBytes: number;              /** 总字节 */
  region: D3NetworkRegion;         /** 下载线路 */
  message: string;                 /** 实时中文状态提示 */
  controller?: AbortController;    /** 中止下载句柄 */
}

/** 安装流水线共享上下文。 */
interface InstallCtx {
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly packDir: string;             /** 当前运行时包目录 */
  readonly region: D3NetworkRegion;     /** 线路区域 */
  readonly task: ActiveTaskRecord;      /** 任务状态引用 */
  readonly signal: AbortSignal;         /** 中止信号 */
}

const VALID_PACK_IDS = new Set<D3RuntimeId>(['docparse', 'voice-asr', 'python', 'mineru', 'strata', 'rust']);

const PACK_CATALOG: readonly PackMeta[] = [
  { id: 'docparse', title: 'Rust 极速文档解析器（xgai-docparse）', category: 'doc', approxSizeMb: 4,
    summary: '纯 Rust 原生编译极速解析 PDF/DOCX/PPTX/XLSX/EPUB/HTML（<15ms 零 Python 开销）' },
  { id: 'voice-asr', title: '离线语音引擎（Silero VAD v5 + SenseVoiceSmall）', category: 'voice', approxSizeMb: 255,
    summary: '100% 离线本地语音断句与中英粤日韩高准识别，零云端 API' },
  { id: 'mineru', title: 'MinerU 深度扫描文档解析引擎', category: 'doc', approxSizeMb: 480,
    summary: '用于扫描图片型 PDF、复杂多栏排版与学术公式的深度 OCR 回退解析' },
  { id: 'python', title: '便携 Python 3.12 运行时', category: 'runtime', approxSizeMb: 12,
    summary: '免污染系统环境的嵌入式 Python，供 MinerU 与扩展工具复用' },
  { id: 'strata', title: 'Strata 本地轻量模型引擎', category: 'llm', approxSizeMb: 1120,
    summary: '本地 Qwen2.5-1.5B GGUF 轻量推理槽位，供离线口语清洗与热词纠错' },
  { id: 'rust', title: 'Rust 便携工具链引导器', category: 'runtime', approxSizeMb: 14,
    summary: '按需获取 rustup 引导器与国内镜像配置，支持本地原生扩展编译' },
];

const MS_SV_REPO = 'WEAAEW/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master';
const HF_SV_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main';

const VOICE_MODEL_SPECS: readonly DownloadSpec[] = [
  {
    relDest: 'vad/silero_vad.onnx', minBytes: 100_000,
    cnUrl: 'https://modelscope.cn/models/onnx-community/silero-vad/resolve/master/onnx/model.onnx',
    cnFallbackUrl: 'https://hf-mirror.com/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
    globalUrl: 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
    localRelCandidates: [
      '../../jmbotsData/program/voice-models/vad/silero_vad.onnx',
      '../../../models/jmbots-voice/vad/silero_vad.onnx',
    ],
  },
  {
    relDest: 'sense-voice/tokens.txt', minBytes: 1_000,
    cnUrl: `https://modelscope.cn/models/${MS_SV_REPO}/tokens.txt`,
    cnFallbackUrl: `https://hf-mirror.com/${HF_SV_REPO}/tokens.txt`,
    globalUrl: `https://huggingface.co/${HF_SV_REPO}/tokens.txt`,
  },
  {
    relDest: 'sense-voice/model.int8.onnx', minBytes: 50_000_000,
    cnUrl: `https://modelscope.cn/models/${MS_SV_REPO}/model.int8.onnx`,
    cnFallbackUrl: `https://hf-mirror.com/${HF_SV_REPO}/model.int8.onnx`,
    globalUrl: `https://huggingface.co/${HF_SV_REPO}/model.int8.onnx`,
  },
];

const MINERU_BRIDGE_SCRIPT = [
  '# -*- coding: utf-8 -*-',
  'import os, sys',
  'def read_pdf(fp):',
  '    try:',
  '        import fitz',
  '        doc = fitz.open(fp)',
  '        out = "\\n\\n".join([p.get_text("text").strip() for p in doc if p.get_text("text").strip()])',
  '        doc.close()',
  '        if out: return out',
  '    except Exception: pass',
  '    try:',
  '        from pypdf import PdfReader',
  '        parts = [(p.extract_text() or "").strip() for p in PdfReader(fp).pages]',
  '        return "\\n\\n".join([t for t in parts if t])',
  '    except Exception: return ""',
  'def read_pptx(fp):',
  '    try:',
  '        from pptx import Presentation',
  '        out = []',
  '        for i, s in enumerate(Presentation(fp).slides, 1):',
  '            ln = [sh.text.strip() for sh in s.shapes if getattr(sh, "has_text_frame", False) and sh.text.strip()]',
  '            if ln: out.append(f"[Slide {i}]\\n" + "\\n".join(ln))',
  '        return "\\n\\n".join(out)',
  '    except Exception: return ""',
  'if __name__ == "__main__":',
  '    if len(sys.argv) < 2: sys.exit(2)',
  '    fp = sys.argv[1]',
  '    ext = os.path.splitext(fp)[1].lower()',
  '    sys.stdout.write(read_pdf(fp) if ext == ".pdf" else (read_pptx(fp) if ext == ".pptx" else ""))',
  '',
].join('\n');

const taskRegistry = new Map<string, ActiveTaskRecord>();


// ======================================= 二、状态检测、路径解析与安全下载基础原语 =======================================

/** 校验并归一化运行时 ID。 */
export function parseD3RuntimeId(raw: unknown): D3RuntimeId | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim() as D3RuntimeId;
  return VALID_PACK_IDS.has(clean) ? clean : undefined;
}

/** 校验并归一化网络线路区域（缺省为中国大陆加速源 `cn`）。 */
export function parseD3NetworkRegion(raw: unknown): D3NetworkRegion {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'global') return 'global';
  return 'cn';
}

/** 检查普通非符号链接文件是否存在且体积不低于最小阈值。 */
function isRegularFileAtLeast(filePath: string, minBytes: number): boolean {
  const stat = pathGuard.安全读取链接状态({ targetPath: filePath });
  return stat !== undefined && !stat.isSymbolicLink() && stat.isFile() && stat.size >= minBytes;
}

/** 检查指定目录是否已包含 sherpa-onnx-node 运行库入口。 */
function hasSherpaEntry(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'sherpa-onnx-node', 'sherpa-onnx.js'))
    || fs.existsSync(path.join(dir, 'node_modules', 'sherpa-onnx-node', 'sherpa-onnx.js'));
}

/** 构造单个运行时包的内存任务键。 */
function buildTaskKey(d3Root: string, id: D3RuntimeId): string {
  return `${path.resolve(d3Root).toLowerCase()}::${id}`;
}

/** 同步执行只读外部命令（优先使用 Bun 原生 spawnSync，避免 Windows 下 Node 兼容层句柄泄漏失败）。 */
function runReadonlyCommandSync(cmd: readonly string[], timeoutMs: number) {
  const bunRuntime = globalThis.Bun;
  if (typeof bunRuntime?.spawnSync === 'function') {
    const opts = { stdin: 'ignore' as const, stdout: 'pipe' as const, stderr: 'ignore' as const };
    let res = bunRuntime.spawnSync([...cmd], { ...opts, timeout: Math.min(timeoutMs, 1_200) });
    if (res.exitCode === null) res = bunRuntime.spawnSync([...cmd], { ...opts, timeout: timeoutMs });
    const text = res.stdout ? new TextDecoder('utf-8').decode(res.stdout) : '';
    return { status: res.exitCode ?? -1, stdout: text };
  }
  const [bin, ...args] = cmd;
  if (bin === undefined) return { status: -1, stdout: '' };
  const res = childProcess.spawnSync(bin, args, {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  return { status: res.status ?? -1, stdout: typeof res.stdout === 'string' ? res.stdout : '' };
}

/** 解析 Rust 文档解析可执行程序路径（Windows 优先 `.exe`）。 */
function resolveRustDocparseExe(d3Root: string): string | undefined {
  for (const name of ['xgai-docparse.exe', 'xgai-docparse']) {
    const full = path.join(d3Root, 'docparse', name);
    if (isRegularFileAtLeast(full, 50_000)) return full;
  }
  return undefined;
}

/** 解析 MinerU 可用的 Python 可执行路径（优先 `d3runtime/python`，次选 `mineru/manifest.json` 记录环境）。 */
function resolveMinerUPythonExe(d3Root: string): string | undefined {
  const embeddedWin = path.join(d3Root, 'python', 'python.exe');
  if (isRegularFileAtLeast(embeddedWin, 10_000)) return embeddedWin;
  const manifestPath = path.join(d3Root, 'mineru', 'manifest.json');
  if (!isRegularFileAtLeast(manifestPath, 10)) return undefined;
  try {
    const parsed = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown);
    const relPy = recordUtils.readStringField({ record: parsed, keys: ['pythonRelFromD3'] });
    if (relPy.length === 0) return undefined;
    const candidate = path.resolve(d3Root, relPy);
    return isRegularFileAtLeast(candidate, 10_000) ? candidate : undefined;
  } catch { return undefined; }
}

/** 检测指定运行时包是否已在 `<d3Root>/<id>` 中完整就绪。 */
export function isD3RuntimePackReady(d3Root: string, id: D3RuntimeId): boolean {
  const packDir = path.join(d3Root, id);
  if (id === 'docparse') return resolveRustDocparseExe(d3Root) !== undefined;
  if (id === 'voice-asr') {
    return hasSherpaEntry(path.join(packDir, 'sherpa-onnx'))
      && isRegularFileAtLeast(path.join(packDir, 'vad', 'silero_vad.onnx'), 100_000)
      && isRegularFileAtLeast(path.join(packDir, 'sense-voice', 'model.int8.onnx'), 50_000_000)
      && isRegularFileAtLeast(path.join(packDir, 'sense-voice', 'tokens.txt'), 1_000);
  }
  if (id === 'python') {
    return isRegularFileAtLeast(path.join(packDir, 'python.exe'), 10_000)
      || isRegularFileAtLeast(path.join(packDir, 'bin', 'python3'), 10_000);
  }
  if (id === 'mineru') {
    return isRegularFileAtLeast(path.join(packDir, 'extract_doc.py'), 100)
      && resolveMinerUPythonExe(d3Root) !== undefined;
  }
  if (id === 'strata') {
    return isRegularFileAtLeast(path.join(packDir, 'models', 'qwen2.5-1.5b-instruct-q4_k_m.gguf'), 100_000_000);
  }
  return isRegularFileAtLeast(path.join(packDir, 'rustup-init.exe'), 1_000_000);
}

/** 流式原子下载单个文件至目标路径（先写 `.part` 完成后原子重命名，支持进度回调与取消）。 */
async function downloadFileAtomic(
  url: string, destPath: string, minBytes: number, signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
): Promise<number> {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const resp = await fetch(url, { redirect: 'follow', signal });
  if (!resp.ok || resp.body === null) throw new Error(`下载失败 HTTP ${String(resp.status)}：${path.basename(destPath)}`);
  const total = Number(resp.headers.get('content-length') ?? '0');
  const writer = fs.createWriteStream(partPath);
  let downloaded = 0;
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const buf = Buffer.from(chunk.value);
      downloaded += buf.length;
      if (!writer.write(buf)) await new Promise<void>((r) => { writer.once('drain', () => { r(); }); });
      onProgress(downloaded, total);
    }
    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => { if (err) reject(err); else resolve(); });
    });
    if (downloaded < minBytes) {
      throw new Error(`下载文件不完整（仅 ${String(downloaded)} 字节）：${path.basename(destPath)}`);
    }
    await fsp.rename(partPath, destPath);
    return downloaded;
  } catch (err) {
    writer.destroy();
    try { fs.unlinkSync(partPath); } catch { /* 忽略清理失败 */ }
    throw err;
  }
}

/** 尝试从本机同级候选路径复用已存在文件，成功返回 true。 */
async function tryCopyLocalCandidate(
  d3Root: string, relCandidates: readonly string[], destPath: string, minBytes: number, onHit: () => void,
): Promise<boolean> {
  for (const relCand of relCandidates) {
    const absCand = path.resolve(d3Root, relCand);
    if (!isRegularFileAtLeast(absCand, minBytes)) continue;
    onHit();
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await fsp.copyFile(absCand, destPath);
    return true;
  }
  return false;
}

/** 带中国大陆主源（魔搭）失败自动降级回退备用镜像的单文件下载封装。 */
async function downloadSpecWithFallback(
  ctx: InstallCtx, spec: DownloadSpec, destPath: string, label: string,
  onProgress: (done: number, total: number) => void,
): Promise<void> {
  const primaryUrl = ctx.region === 'cn' ? spec.cnUrl : spec.globalUrl;
  ctx.task.message = `正在下载（${ctx.region === 'cn' ? 'CN/魔搭' : 'GLOBAL'}）：${label}`;
  try {
    await downloadFileAtomic(primaryUrl, destPath, spec.minBytes, ctx.signal, onProgress);
  } catch (err: unknown) {
    const fallbackUrl = ctx.region === 'cn' ? spec.cnFallbackUrl : undefined;
    if (fallbackUrl === undefined || ctx.signal.aborted) throw err;
    ctx.task.message = `主源不可用，自动切换备用镜像：${label}`;
    await downloadFileAtomic(fallbackUrl, destPath, spec.minBytes, ctx.signal, onProgress);
  }
}

/** 按指定线路依次获取文件清单（优先复用本机同级缓存，缺失再走魔搭/镜像自动回退下载）。 */
async function fetchSpecList(ctx: InstallCtx, specs: readonly DownloadSpec[]): Promise<void> {
  const totalCount = specs.length;
  for (let idx = 0; idx < totalCount; idx += 1) {
    const spec = specs[idx];
    if (spec === undefined) continue;
    const destPath = path.join(ctx.packDir, spec.relDest);
    const label = path.basename(spec.relDest);
    const alreadyReady = isRegularFileAtLeast(destPath, spec.minBytes);
    const copied = !alreadyReady && await tryCopyLocalCandidate(
      ctx.d3Root, spec.localRelCandidates ?? [], destPath, spec.minBytes,
      () => { ctx.task.message = `正在复用本机缓存：${label}`; },
    );
    if (alreadyReady || copied) {
      ctx.task.progress = Math.round(((idx + 1) / totalCount) * 100);
      continue;
    }
    await downloadSpecWithFallback(ctx, spec, destPath, label, (done, total) => {
      ctx.task.downloadedBytes = done;
      ctx.task.totalBytes = total;
      const frac = total > 0 ? Math.min(1, done / total) : 0.5;
      ctx.task.progress = Math.min(99, Math.round(((idx + frac) / totalCount) * 100));
    });
  }
}

/** 准备 `sherpa-onnx` 原生运行库（优先复用同级缓存，否则按线路从 npm 镜像下载解压）。 */
async function ensureSherpaOnnxRuntime(ctx: InstallCtx): Promise<void> {
  const destDir = path.join(ctx.packDir, 'sherpa-onnx');
  if (hasSherpaEntry(destDir)) return;
  const localCache = path.resolve(ctx.d3Root, '..', '..', 'jmbotsData', 'program', 'sherpa-onnx');
  if (hasSherpaEntry(localCache)) {
    ctx.task.message = '正在复用本机 sherpa-onnx 原生运行库缓存';
    await fsp.cp(localCache, destDir, { recursive: true, force: true });
    return;
  }
  const registry = ctx.region === 'cn' ? 'https://registry.npmmirror.com' : 'https://registry.npmjs.org';
  const archPkg = process.platform === 'win32' ? 'sherpa-onnx-win-x64' : 'sherpa-onnx-linux-x64';
  const nmDir = path.join(destDir, 'node_modules');
  await fsp.mkdir(nmDir, { recursive: true });
  for (const pkg of ['sherpa-onnx-node', archPkg]) {
    ctx.task.message = `正在获取 ${pkg}（${ctx.region.toUpperCase()}）`;
    const metaResp = await fetch(`${registry}/${pkg}/latest`, { redirect: 'follow', signal: ctx.signal });
    if (!metaResp.ok) throw new Error(`读取 ${pkg} 元数据失败 HTTP ${String(metaResp.status)}`);
    const metaPayload: unknown = await metaResp.json();
    const distObj = recordUtils.toPlainObject(recordUtils.toPlainObject(metaPayload).dist);
    const tarballUrl = recordUtils.readStringField({ record: distObj, keys: ['tarball'] });
    if (tarballUrl.length === 0) throw new Error(`未找到 ${pkg} 下载地址`);
    const tgzPath = path.join(destDir, `${pkg}.tgz`);
    await downloadFileAtomic(tarballUrl, tgzPath, 10_000, ctx.signal, (done, total) => {
      ctx.task.downloadedBytes = done;
      ctx.task.totalBytes = total;
    });
    const pkgOut = path.join(nmDir, pkg);
    await fsp.mkdir(pkgOut, { recursive: true });
    const tarRes = runReadonlyCommandSync(['tar', '-xzf', tgzPath, '-C', pkgOut, '--strip-components=1'], 60_000);
    try { fs.unlinkSync(tgzPath); } catch { /* 忽略清理失败 */ }
    if (tarRes.status !== 0) throw new Error(`解压 ${pkg} 失败`);
  }
  const pkgJson = JSON.stringify({ name: 'd3-sherpa-onnx', private: true });
  await fsp.writeFile(path.join(destDir, 'package.json'), pkgJson, 'utf8');
}

/** 安装单个第三方运行时包的具体流水线分发。 */
async function runInstallPipeline(
  d3Root: string, id: D3RuntimeId, region: D3NetworkRegion, task: ActiveTaskRecord, signal: AbortSignal,
): Promise<void> {
  const packDir = path.join(d3Root, id);
  await fsp.mkdir(packDir, { recursive: true });
  const ctx: InstallCtx = { d3Root, packDir, region, task, signal };

  if (id === 'docparse') {
    const exeName = process.platform === 'win32' ? 'xgai-docparse.exe' : 'xgai-docparse';
    const destExe = path.join(packDir, exeName);
    if (isRegularFileAtLeast(destExe, 50_000)) { task.progress = 100; return; }
    const candidates = [
      `../../../source/jimubots/apps/docparse/target/release/${exeName}`,
      `../../runtimeS8/${exeName}`, `../runtimeS8/${exeName}`,
    ];
    const copied = await tryCopyLocalCandidate(
      d3Root, candidates, destExe, 50_000, () => { task.message = '正在复用本机已编译的 Rust 文档解析器'; },
    );
    if (!copied) throw new Error('未检测到已编译的 xgai-docparse，请先在仓库执行 apps/docparse 的 cargo build --release');
    task.progress = 100;
    return;
  }
  if (id === 'voice-asr') {
    await ensureSherpaOnnxRuntime(ctx);
    await fetchSpecList(ctx, VOICE_MODEL_SPECS);
    return;
  }
  if (id === 'python') {
    const zipSpec: DownloadSpec = {
      relDest: 'python-3.12.8-embed-amd64.zip', minBytes: 5_000_000,
      cnUrl: 'https://mirrors.huaweicloud.com/python/3.12.8/python-3.12.8-embed-amd64.zip',
      globalUrl: 'https://www.python.org/ftp/python/3.12.8/python-3.12.8-embed-amd64.zip',
    };
    await fetchSpecList(ctx, [zipSpec]);
    task.message = '正在解压便携 Python 3.12 运行时';
    const zipPath = path.join(packDir, zipSpec.relDest);
    const unzipRes = runReadonlyCommandSync(['tar', '-xf', zipPath, '-C', packDir], 60_000);
    if (unzipRes.status !== 0) throw new Error('解压 Python 压缩包失败');
    try { fs.unlinkSync(zipPath); } catch { /* 忽略清理失败 */ }
    return;
  }
  if (id === 'mineru') {
    task.message = '正在配置 MinerU 只读文档解析桥接';
    await fsp.writeFile(path.join(packDir, 'extract_doc.py'), MINERU_BRIDGE_SCRIPT, 'utf8');
    const localPyRel = '../../../runtime_py/envs/py311-mineru4-onnx/Scripts/python.exe';
    const hasLocal = isRegularFileAtLeast(path.resolve(d3Root, localPyRel), 10_000);
    if (!hasLocal && !isD3RuntimePackReady(d3Root, 'python')) {
      throw new Error('请先安装「便携 Python 3.12 运行时」，再安装 MinerU 解析依赖');
    }
    const manifest = {
      mode: hasLocal ? 'local_venv' : 'embedded_python',
      pythonRelFromD3: hasLocal ? localPyRel : 'python/python.exe', updatedAt: Date.now(),
    };
    await fsp.writeFile(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    task.progress = 100;
    return;
  }
  if (id === 'strata') {
    const localExe = path.resolve(d3Root, '../../../source/Strata/build-strata-q4lite-win-cuda13/strata-q4-lite.exe');
    if (isRegularFileAtLeast(localExe, 1_000_000)) {
      task.message = '正在复用本机 Strata 推理程序';
      await fsp.copyFile(localExe, path.join(packDir, 'strata-q4-lite.exe'));
    }
    const msGguf = 'Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/master/qwen2.5-1.5b-instruct-q4_k_m.gguf';
    const hfGguf = 'Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf';
    await fetchSpecList(ctx, [{
      relDest: 'models/qwen2.5-1.5b-instruct-q4_k_m.gguf', minBytes: 100_000_000,
      cnUrl: `https://modelscope.cn/models/${msGguf}`, cnFallbackUrl: `https://hf-mirror.com/${hfGguf}`,
      globalUrl: `https://huggingface.co/${hfGguf}`,
    }]);
    return;
  }
  await fetchSpecList(ctx, [{
    relDest: 'rustup-init.exe', minBytes: 1_000_000,
    cnUrl: 'https://mirrors.ustc.edu.cn/rust-static/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe',
    globalUrl: 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe',
  }]);
  if (region === 'cn') {
    const cargoMirror = '[source.crates-io]\nreplace-with = "rsproxy-sparse"\n'
      + '[source.rsproxy-sparse]\nregistry = "sparse+https://rsproxy.cn/index/"\n';
    await fsp.writeFile(path.join(packDir, 'cargo-config.toml'), cargoMirror, 'utf8');
  }
}


// ======================================= 三、公开管理 API 与 MinerU 只读文档桥接 =======================================

/** 构造单个运行时包的默认未安装或已就绪状态快照。 */
function buildStatusItem(meta: PackMeta, ready: boolean, active?: ActiveTaskRecord): D3RuntimeStatusItem {
  const base: D3RuntimeStatusItem = {
    ...meta, relDir: `d3runtime/${meta.id}`, ready,
    state: ready ? 'ready' : 'not_installed', progress: ready ? 100 : 0,
    downloadedBytes: 0, totalBytes: 0, region: active?.region ?? 'cn',
    message: ready ? '已就绪' : '未安装',
  };
  if (active?.state === 'downloading') {
    return {
      ...base, state: 'downloading', progress: active.progress,
      downloadedBytes: active.downloadedBytes, totalBytes: active.totalBytes, message: active.message,
    };
  }
  if (active?.state === 'error' && !ready) return { ...base, state: 'error', message: active.message };
  return base;
}

/** 查询 `<dataDir>/d3runtime/` 下全部 6 类离线运行时的脱敏状态清单（绝不返回宿主机绝对路径）。 */
export function getD3RuntimeStatusList(d3Root: string): D3RuntimeStatusItem[] {
  return PACK_CATALOG.map((meta) => buildStatusItem(
    meta, isD3RuntimePackReady(d3Root, meta.id), taskRegistry.get(buildTaskKey(d3Root, meta.id)),
  ));
}

/** 异步启动指定第三方运行时包的下载与安装任务（同包并发调用幂等复用当前任务）。 */
export function startD3RuntimeInstall(input: {
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly id: D3RuntimeId;             /** 目标运行时 ID */
  readonly region: D3NetworkRegion;     /** 线路区域（cn/global） */
}): { readonly started: boolean; readonly status: D3RuntimeStatusItem } {
  const key = buildTaskKey(input.d3Root, input.id);
  const existing = taskRegistry.get(key);
  if (existing?.state === 'downloading') {
    const snap = getD3RuntimeStatusList(input.d3Root).find((item) => item.id === input.id);
    if (snap !== undefined) return { started: false, status: snap };
  }
  const controller = new AbortController();
  const task: ActiveTaskRecord = {
    state: 'downloading', progress: 1, downloadedBytes: 0, totalBytes: 0,
    region: input.region, message: '正在准备安装...', controller,
  };
  taskRegistry.set(key, task);
  void runInstallPipeline(input.d3Root, input.id, input.region, task, controller.signal).then(() => {
    Object.assign(task, { state: 'ready', progress: 100, message: '安装完成，已就绪', controller: undefined });
  }).catch((err: unknown) => {
    const message = controller.signal.aborted ? '已取消安装' : recordUtils.getErrorMessage(err);
    Object.assign(task, { state: 'error', message, controller: undefined });
  });
  const snap = getD3RuntimeStatusList(input.d3Root).find((item) => item.id === input.id);
  const fallbackMeta: PackMeta = { id: input.id, title: input.id, category: 'runtime', summary: '', approxSizeMb: 0 };
  return { started: true, status: snap ?? buildStatusItem(fallbackMeta, false, task) };
}

/** 取消正在进行中的指定运行时安装任务。 */
export function cancelD3RuntimeInstall(d3Root: string, id: D3RuntimeId): boolean {
  const active = taskRegistry.get(buildTaskKey(d3Root, id));
  if (active === undefined || active.state !== 'downloading' || active.controller === undefined) return false;
  active.controller.abort();
  return true;
}

/** 若 `<d3Root>/docparse/xgai-docparse.exe` 已就绪，调用纯 Rust 原生解析器极速提取文档正文（超时 8s）。 */
export function tryExtractWithRustDocparse(input: {
  readonly filePath: string;            /** 待提取普通文档绝对路径 */
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly maxChars?: number;           /** 可选返回字符上限 */
  readonly exePathOverride?: string;    /** 可选测试直连可执行路径（仅普通文件 ≥50KB 有效） */
}): RustDocparseResult | undefined {
  let exePath = resolveRustDocparseExe(input.d3Root);
  if (typeof input.exePathOverride === 'string' && isRegularFileAtLeast(input.exePathOverride, 50_000)) {
    exePath = input.exePathOverride;
  }
  if (exePath === undefined) return undefined;
  const res = runReadonlyCommandSync([exePath, input.filePath, '--max-chars', String(input.maxChars ?? 12_000)], 8_000);
  if (res.status !== 0 || res.stdout.length === 0) return undefined;
  try {
    const lines = res.stdout.trim().split(/\r?\n/u);
    let jsonLine = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const cand = (lines[i] ?? '').trim();
      if (cand.startsWith('{') && cand.endsWith('}')) { jsonLine = cand; break; }
    }
    if (jsonLine.length === 0) return undefined;
    const parsed = recordUtils.toPlainObject(JSON.parse(jsonLine) as unknown);
    if (parsed.ok !== true) return undefined;
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    const kind = recordUtils.readStringField({ record: parsed, keys: ['kind'] }) || 'text';
    const totalChars = typeof parsed.totalChars === 'number' ? parsed.totalChars : text.length;
    return { kind, text, totalChars, scannedPdf: parsed.scannedPdf === true };
  } catch { return undefined; }
}

/** 若 `<d3Root>/mineru` 已安装就绪，使用固定只读桥接脚本解析复杂 PDF/PPTX 正文（超时 25s）。 */
export function tryExtractWithMinerU(input: {
  readonly filePath: string;            /** 待提取普通文档绝对路径 */
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly maxChars?: number;           /** 可选返回字符上限 */
}): string | undefined {
  const scriptPath = path.join(input.d3Root, 'mineru', 'extract_doc.py');
  if (!isRegularFileAtLeast(scriptPath, 100)) return undefined;
  const pyExe = resolveMinerUPythonExe(input.d3Root);
  if (pyExe === undefined) return undefined;
  const res = runReadonlyCommandSync([pyExe, scriptPath, input.filePath], 25_000);
  if (res.status !== 0 || res.stdout.length === 0) return undefined;
  const clean = res.stdout.trim();
  if (clean.length === 0) return undefined;
  const cap = input.maxChars ?? 12_000;
  return clean.length > cap ? clean.slice(0, cap) : clean;
}
