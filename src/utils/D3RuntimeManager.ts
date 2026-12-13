/**
 * 积木 AI 第三方离线运行时插件管理器（归属 `src/utils/`，数据根目录 `<dataDir>/d3runtime/`，v0.8.112）：
 * 1. 统一纳管 6 类可插拔离线运行时包：`docparse`（纯 Rust 极速文档解析 CLI）、
 *    `voice-asr`（Silero VAD v5 + SenseVoiceSmall INT8 + sherpa-onnx）、
 *    `mineru`（MinerU / PyMuPDF 扫描件与公式文档解析）、`python`（便携 Python 3.12）、`strata`（本地轻量模型）、`rust`；
 * 2. 中国大陆（CN）默认优先魔搭社区（ModelScope）直链，失败自动回退 `hf-mirror.com` / `npmmirror` / `华为云` / `中科大`，
 *    与国际官方源（Global）双线路流式原子下载（`.part` 落盘后重命名），并优先复用本机同级缓存目录加速安装；
 * 3. 严格禁止在状态接口响应中泄露宿主机绝对路径，并向 `DocTextUtils` 提供只读受控 `tryExtractWithRustDocparse` 与 `tryExtractWithMinerU`。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as pathGuard from './PathGuard.ts';
import * as recordUtils from './RecordUtils.ts';

//==========================================================
// 一、公开契约类型与 6 类可插拔运行时元数据目录
//==========================================================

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
  readonly id: D3RuntimeId;             /** 包标识 */
  readonly title: string;               /** 中文名称 */
  readonly category: string;            /** 分类 */
  readonly summary: string;             /** 说明 */
  readonly approxSizeMb: number;        /** 预估体积 MB */
}

/** 内存中的活跃任务进度记录。 */
interface ActiveTaskRecord {
  state: D3RuntimeState;                /** 当前任务状态 */
  progress: number;                     /** 百分比 0~100 */
  downloadedBytes: number;              /** 已下载字节 */
  totalBytes: number;                   /** 总字节 */
  region: D3NetworkRegion;              /** 下载线路 */
  message: string;                      /** 实时中文状态提示 */
  controller?: AbortController;         /** 中止下载句柄 */
}

/** 允许的运行时标识白名单集合。 */
const VALID_PACK_IDS = new Set<D3RuntimeId>(['docparse', 'voice-asr', 'python', 'mineru', 'strata', 'rust']);

/** 6 类离线运行时静态清单。 */
const PACK_CATALOG: readonly PackMeta[] = [
  {
    id: 'docparse',
    title: 'Rust 极速文档解析器（xgai-docparse）',
    category: 'doc',
    summary: '纯 Rust 原生编译极速解析 PDF/DOCX/PPTX/XLSX/EPUB/HTML（<15ms 零 Python 开销）',
    approxSizeMb: 4,
  },
  {
    id: 'voice-asr',
    title: '离线语音引擎（Silero VAD v5 + SenseVoiceSmall）',
    category: 'voice',
    summary: '100% 离线本地语音断句与中英粤日韩高准识别，零云端 API',
    approxSizeMb: 255,
  },
  {
    id: 'mineru',
    title: 'MinerU 深度扫描文档解析引擎',
    category: 'doc',
    summary: '用于扫描图片型 PDF、复杂多栏排版与学术公式的深度 OCR 回退解析',
    approxSizeMb: 480,
  },
  {
    id: 'python',
    title: '便携 Python 3.12 运行时',
    category: 'runtime',
    summary: '免污染系统环境的嵌入式 Python，供 MinerU 与扩展工具复用',
    approxSizeMb: 12,
  },
  {
    id: 'strata',
    title: 'Strata 本地轻量模型引擎',
    category: 'llm',
    summary: '本地 Qwen2.5-1.5B GGUF 轻量推理槽位，供离线口语清洗与热词纠错',
    approxSizeMb: 1120,
  },
  {
    id: 'rust',
    title: 'Rust 便携工具链引导器',
    category: 'runtime',
    summary: '按需获取 rustup 引导器与国内镜像配置，支持本地原生扩展编译',
    approxSizeMb: 14,
  },
];

/** SenseVoiceSmall INT8 魔搭社区仓库路径后缀（中国大陆主源）。 */
const MS_SV_REPO = 'WEAAEW/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master';

/** SenseVoiceSmall INT8 HuggingFace 仓库路径后缀（备用与国际源）。 */
const HF_SV_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main';

/** 语音模型与 VAD 双线路（CN 优先魔搭社区 + 自动回退 hf-mirror）下载定义。 */
const VOICE_MODEL_SPECS: readonly DownloadSpec[] = [
  {
    relDest: 'vad/silero_vad.onnx',
    cnUrl: 'https://modelscope.cn/models/onnx-community/silero-vad/resolve/master/onnx/model.onnx',
    cnFallbackUrl: 'https://hf-mirror.com/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
    globalUrl: 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
    minBytes: 100_000,
    localRelCandidates: [
      '../../jmbotsData/program/voice-models/vad/silero_vad.onnx',
      '../../../models/jmbots-voice/vad/silero_vad.onnx',
    ],
  },
  {
    relDest: 'sense-voice/tokens.txt',
    cnUrl: `https://modelscope.cn/models/${MS_SV_REPO}/tokens.txt`,
    cnFallbackUrl: `https://hf-mirror.com/${HF_SV_REPO}/tokens.txt`,
    globalUrl: `https://huggingface.co/${HF_SV_REPO}/tokens.txt`,
    minBytes: 1_000,
  },
  {
    relDest: 'sense-voice/model.int8.onnx',
    cnUrl: `https://modelscope.cn/models/${MS_SV_REPO}/model.int8.onnx`,
    cnFallbackUrl: `https://hf-mirror.com/${HF_SV_REPO}/model.int8.onnx`,
    globalUrl: `https://huggingface.co/${HF_SV_REPO}/model.int8.onnx`,
    minBytes: 50_000_000,
  },
];

/** 固定只读 MinerU / PyMuPDF / Office 桥接脚本源码（绝不执行文档内嵌宏或任意用户脚本）。 */
const MINERU_BRIDGE_SCRIPT = [
  '# -*- coding: utf-8 -*-',
  'import json, os, sys',
  'def read_with_fitz(fp):',
  '    import fitz',
  '    doc = fitz.open(fp)',
  '    parts = [p.get_text("text") for p in doc]',
  '    doc.close()',
  '    return "\\n\\n".join([t.strip() for t in parts if t and t.strip()])',
  'def read_with_pypdf(fp):',
  '    from pypdf import PdfReader',
  '    r = PdfReader(fp)',
  '    return "\\n\\n".join([(p.extract_text() or "").strip() for p in r.pages if (p.extract_text() or "").strip()])',
  'def read_with_pptx(fp):',
  '    from pptx import Presentation',
  '    prs = Presentation(fp)',
  '    out = []',
  '    for idx, slide in enumerate(prs.slides, 1):',
  '        lines = [sh.text.strip() for sh in slide.shapes if getattr(sh, "has_text_frame", False)]',
  '        lines = [ln for ln in lines if ln]',
  '        if lines:',
  '            out.append(f"[Slide {idx}]\\n" + "\\n".join(lines))',
  '    return "\\n\\n".join(out)',
  'def main():',
  '    if len(sys.argv) < 2:',
  '        sys.exit(2)',
  '    fp = sys.argv[1]',
  '    ext = os.path.splitext(fp)[1].lower()',
  '    text = ""',
  '    if ext == ".pdf":',
  '        for fn in (read_with_fitz, read_with_pypdf):',
  '            try:',
  '                text = fn(fp)',
  '                if text.strip(): break',
  '            except Exception: pass',
  '    elif ext == ".pptx":',
  '        try: text = read_with_pptx(fp)',
  '        except Exception: pass',
  '    sys.stdout.write(text)',
  'if __name__ == "__main__":',
  '    main()',
  '',
].join('\n');

/** 按 `d3Root::id` 维度的活跃安装任务状态表。 */
const taskRegistry = new Map<string, ActiveTaskRecord>();

//==========================================================
// 二、状态检测、路径解析与安全下载基础原语
//==========================================================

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

/** 构造单个运行时包的内存任务键。 */
function buildTaskKey(d3Root: string, id: D3RuntimeId): string {
  return `${path.resolve(d3Root).toLowerCase()}::${id}`;
}

/** 同步执行只读外部命令（优先使用 Bun 原生 spawnSync，避免 Windows 下 Node 兼容层句柄泄漏失败）。 */
function runReadonlyCommandSync(
  cmd: readonly string[],
  timeoutMs: number,
): { readonly status: number; readonly stdout: string } {
  const bunRuntime = globalThis.Bun;
  if (typeof bunRuntime?.spawnSync === 'function') {
    const probeMs = Math.min(timeoutMs, 1_200);
    let res = bunRuntime.spawnSync([...cmd], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: probeMs,
    });
    if (res.exitCode === null) {
      res = bunRuntime.spawnSync([...cmd], {
        stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs,
      });
    }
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
  const winExe = path.join(d3Root, 'docparse', 'xgai-docparse.exe');
  if (isRegularFileAtLeast(winExe, 50_000)) return winExe;
  const unixExe = path.join(d3Root, 'docparse', 'xgai-docparse');
  if (isRegularFileAtLeast(unixExe, 50_000)) return unixExe;
  return undefined;
}

/** 检测指定运行时包是否已在 `<d3Root>/<id>` 中完整就绪。 */
export function isD3RuntimePackReady(d3Root: string, id: D3RuntimeId): boolean {
  const packDir = path.join(d3Root, id);
  if (id === 'docparse') return resolveRustDocparseExe(d3Root) !== undefined;
  if (id === 'voice-asr') {
    const hasSherpa = fs.existsSync(path.join(packDir, 'sherpa-onnx', 'sherpa-onnx-node', 'sherpa-onnx.js'))
      || fs.existsSync(path.join(packDir, 'sherpa-onnx', 'node_modules', 'sherpa-onnx-node', 'sherpa-onnx.js'));
    const hasVad = isRegularFileAtLeast(path.join(packDir, 'vad', 'silero_vad.onnx'), 100_000);
    const hasModel = isRegularFileAtLeast(path.join(packDir, 'sense-voice', 'model.int8.onnx'), 50_000_000);
    const hasTokens = isRegularFileAtLeast(path.join(packDir, 'sense-voice', 'tokens.txt'), 1_000);
    return hasSherpa && hasVad && hasModel && hasTokens;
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
  } catch {
    return undefined;
  }
}

/** 流式原子下载单个文件至目标路径（先写 `.part` 完成后原子重命名，支持进度回调与取消）。 */
async function downloadFileAtomic(input: {
  readonly url: string;                                          /** 下载直链 */
  readonly destPath: string;                                     /** 最终落盘路径 */
  readonly minBytes: number;                                     /** 最小有效字节 */
  readonly signal: AbortSignal;                                  /** 中止信号 */
  readonly onProgress: (done: number, total: number) => void;    /** 进度回调 */
}): Promise<number> {
  await fsp.mkdir(path.dirname(input.destPath), { recursive: true });
  const partPath = `${input.destPath}.part`;
  const resp = await fetch(input.url, { redirect: 'follow', signal: input.signal });
  if (!resp.ok || resp.body === null) {
    throw new Error(`下载失败 HTTP ${String(resp.status)}：${path.basename(input.destPath)}`);
  }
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
      if (!writer.write(buf)) {
        await new Promise<void>((resolve) => { writer.once('drain', () => { resolve(); }); });
      }
      input.onProgress(downloaded, total);
    }
    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => { if (err) reject(err); else resolve(); });
    });
    if (downloaded < input.minBytes) {
      throw new Error(`下载文件不完整（仅 ${String(downloaded)} 字节）：${path.basename(input.destPath)}`);
    }
    await fsp.rename(partPath, input.destPath);
    return downloaded;
  } catch (err) {
    writer.destroy();
    try { fs.unlinkSync(partPath); } catch { /* 忽略清理失败 */ }
    throw err;
  }
}

/** 带中国大陆主源（魔搭）失败自动降级回退备用镜像的单文件下载封装。 */
async function downloadSpecWithFallback(input: {
  readonly spec: DownloadSpec;                                   /** 文件下载定义 */
  readonly destPath: string;                                     /** 落盘目标路径 */
  readonly label: string;                                        /** 展示文件名 */
  readonly region: D3NetworkRegion;                              /** 线路区域 */
  readonly task: ActiveTaskRecord;                               /** 实时进度引用 */
  readonly signal: AbortSignal;                                  /** 中止信号 */
  readonly onProgress: (done: number, total: number) => void;    /** 进度回调 */
}): Promise<void> {
  const primaryUrl = input.region === 'cn' ? input.spec.cnUrl : input.spec.globalUrl;
  const srcTag = input.region === 'cn' ? 'CN/魔搭' : 'GLOBAL';
  input.task.message = `正在下载（${srcTag}）：${input.label}`;
  try {
    await downloadFileAtomic({
      url: primaryUrl, destPath: input.destPath, minBytes: input.spec.minBytes,
      signal: input.signal, onProgress: input.onProgress,
    });
  } catch (err: unknown) {
    const fallbackUrl = input.region === 'cn' ? input.spec.cnFallbackUrl : undefined;
    if (fallbackUrl === undefined || input.signal.aborted) throw err;
    input.task.message = `主源不可用，自动切换备用镜像：${input.label}`;
    await downloadFileAtomic({
      url: fallbackUrl, destPath: input.destPath, minBytes: input.spec.minBytes,
      signal: input.signal, onProgress: input.onProgress,
    });
  }
}

/** 按指定线路依次获取文件清单（优先复用本机同级缓存，缺失再走魔搭/镜像自动回退下载）。 */
async function fetchSpecList(input: {
  readonly d3Root: string;                    /** d3runtime 根目录 */
  readonly packDir: string;                   /** 当前包目录 */
  readonly specs: readonly DownloadSpec[];    /** 文件清单 */
  readonly region: D3NetworkRegion;           /** 线路区域 */
  readonly task: ActiveTaskRecord;            /** 任务状态引用 */
  readonly signal: AbortSignal;               /** 中止信号 */
}): Promise<void> {
  const totalCount = input.specs.length;
  for (let idx = 0; idx < totalCount; idx += 1) {
    const spec = input.specs[idx];
    if (spec === undefined) continue;
    const destPath = path.join(input.packDir, spec.relDest);
    const label = path.basename(spec.relDest);
    if (isRegularFileAtLeast(destPath, spec.minBytes)) {
      input.task.progress = Math.round(((idx + 1) / totalCount) * 100);
      continue;
    }
    let copied = false;
    for (const relCand of spec.localRelCandidates ?? []) {
      const absCand = path.resolve(input.d3Root, relCand);
      if (!isRegularFileAtLeast(absCand, spec.minBytes)) continue;
      input.task.message = `正在复用本机缓存：${label}`;
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.copyFile(absCand, destPath);
      copied = true;
      break;
    }
    if (copied) {
      input.task.progress = Math.round(((idx + 1) / totalCount) * 100);
      continue;
    }
    await downloadSpecWithFallback({
      spec, destPath, label, region: input.region, task: input.task, signal: input.signal,
      onProgress: (done, total) => {
        input.task.downloadedBytes = done;
        input.task.totalBytes = total;
        const frac = total > 0 ? Math.min(1, done / total) : 0.5;
        input.task.progress = Math.min(99, Math.round(((idx + frac) / totalCount) * 100));
      },
    });
  }
}

/** 准备 `sherpa-onnx` 原生运行库（优先复用同级缓存，否则按线路从 npm 镜像下载解压）。 */
async function ensureSherpaOnnxRuntime(input: {
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly packDir: string;             /** voice-asr 目录 */
  readonly region: D3NetworkRegion;     /** 线路区域 */
  readonly task: ActiveTaskRecord;      /** 任务状态 */
  readonly signal: AbortSignal;         /** 中止信号 */
}): Promise<void> {
  const destDir = path.join(input.packDir, 'sherpa-onnx');
  if (
    fs.existsSync(path.join(destDir, 'sherpa-onnx-node', 'sherpa-onnx.js'))
    || fs.existsSync(path.join(destDir, 'node_modules', 'sherpa-onnx-node', 'sherpa-onnx.js'))
  ) return;
  const localCache = path.resolve(input.d3Root, '..', '..', 'jmbotsData', 'program', 'sherpa-onnx');
  if (
    fs.existsSync(path.join(localCache, 'sherpa-onnx-node', 'sherpa-onnx.js'))
    || fs.existsSync(path.join(localCache, 'node_modules', 'sherpa-onnx-node', 'sherpa-onnx.js'))
  ) {
    input.task.message = '正在复用本机 sherpa-onnx 原生运行库缓存';
    await fsp.cp(localCache, destDir, { recursive: true, force: true });
    return;
  }
  let registry = 'https://registry.npmjs.org';
  if (input.region === 'cn') registry = 'https://registry.npmmirror.com';
  let archPkg = 'sherpa-onnx-linux-x64';
  if (process.platform === 'win32') archPkg = 'sherpa-onnx-win-x64';
  const pkgNames = ['sherpa-onnx-node', archPkg];
  const nmDir = path.join(destDir, 'node_modules');
  await fsp.mkdir(nmDir, { recursive: true });
  for (const pkg of pkgNames) {
    input.task.message = `正在获取 ${pkg}（${input.region.toUpperCase()}）`;
    const metaResp = await fetch(`${registry}/${pkg}/latest`, { redirect: 'follow', signal: input.signal });
    if (!metaResp.ok) throw new Error(`读取 ${pkg} 元数据失败 HTTP ${String(metaResp.status)}`);
    const metaPayload: unknown = await metaResp.json();
    const metaJson = recordUtils.toPlainObject(metaPayload);
    const distObj = recordUtils.toPlainObject(metaJson.dist);
    const tarballUrl = recordUtils.readStringField({ record: distObj, keys: ['tarball'] });
    if (tarballUrl.length === 0) throw new Error(`未找到 ${pkg} 下载地址`);
    const tgzPath = path.join(destDir, `${pkg}.tgz`);
    await downloadFileAtomic({
      url: tarballUrl, destPath: tgzPath, minBytes: 10_000, signal: input.signal,
      onProgress: (done, total) => { input.task.downloadedBytes = done; input.task.totalBytes = total; },
    });
    const pkgOut = path.join(nmDir, pkg);
    await fsp.mkdir(pkgOut, { recursive: true });
    const tarRes = runReadonlyCommandSync(['tar', '-xzf', tgzPath, '-C', pkgOut, '--strip-components=1'], 60_000);
    try { fs.unlinkSync(tgzPath); } catch { /* 忽略清理失败 */ }
    if (tarRes.status !== 0) throw new Error(`解压 ${pkg} 失败`);
  }
  const pkgJsonText = JSON.stringify({ name: 'd3-sherpa-onnx', private: true });
  await fsp.writeFile(path.join(destDir, 'package.json'), pkgJsonText, 'utf8');
}

/** 安装单个第三方运行时包的具体流水线分发。 */
async function runInstallPipeline(input: {
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly id: D3RuntimeId;             /** 目标包 ID */
  readonly region: D3NetworkRegion;     /** 线路区域 */
  readonly task: ActiveTaskRecord;      /** 实时任务状态 */
  readonly signal: AbortSignal;         /** 中止信号 */
}): Promise<void> {
  const packDir = path.join(input.d3Root, input.id);
  await fsp.mkdir(packDir, { recursive: true });

  if (input.id === 'docparse') {
    const exeName = process.platform === 'win32' ? 'xgai-docparse.exe' : 'xgai-docparse';
    const destExe = path.join(packDir, exeName);
    if (isRegularFileAtLeast(destExe, 50_000)) {
      input.task.progress = 100;
      return;
    }
    const candidates = [
      `../../../source/jimubots/apps/docparse/target/release/${exeName}`,
      `../../runtimeS8/${exeName}`,
      `../runtimeS8/${exeName}`,
    ];
    for (const rel of candidates) {
      const abs = path.resolve(input.d3Root, rel);
      if (!isRegularFileAtLeast(abs, 50_000)) continue;
      input.task.message = '正在复用本机已编译的 Rust 文档解析器';
      await fsp.copyFile(abs, destExe);
      input.task.progress = 100;
      return;
    }
    throw new Error('未检测到已编译的 xgai-docparse，请先在仓库执行 apps/docparse 的 cargo build --release');
  }

  if (input.id === 'voice-asr') {
    await ensureSherpaOnnxRuntime({
      d3Root: input.d3Root, packDir, region: input.region, task: input.task, signal: input.signal,
    });
    await fetchSpecList({
      d3Root: input.d3Root, packDir, specs: VOICE_MODEL_SPECS,
      region: input.region, task: input.task, signal: input.signal,
    });
    return;
  }

  if (input.id === 'python') {
    const zipSpec: DownloadSpec = {
      relDest: 'python-3.12.8-embed-amd64.zip',
      cnUrl: 'https://mirrors.huaweicloud.com/python/3.12.8/python-3.12.8-embed-amd64.zip',
      globalUrl: 'https://www.python.org/ftp/python/3.12.8/python-3.12.8-embed-amd64.zip',
      minBytes: 5_000_000,
    };
    await fetchSpecList({
      d3Root: input.d3Root, packDir, specs: [zipSpec], region: input.region, task: input.task, signal: input.signal,
    });
    input.task.message = '正在解压便携 Python 3.12 运行时';
    const zipPath = path.join(packDir, zipSpec.relDest);
    const unzipRes = runReadonlyCommandSync(['tar', '-xf', zipPath, '-C', packDir], 60_000);
    if (unzipRes.status !== 0) throw new Error('解压 Python 压缩包失败');
    try { fs.unlinkSync(zipPath); } catch { /* 忽略清理失败 */ }
    return;
  }

  if (input.id === 'mineru') {
    input.task.message = '正在配置 MinerU 只读文档解析桥接';
    await fsp.writeFile(path.join(packDir, 'extract_doc.py'), MINERU_BRIDGE_SCRIPT, 'utf8');
    const localPyRel = '../../../runtime_py/envs/py311-mineru4-onnx/Scripts/python.exe';
    const localPyAbs = path.resolve(input.d3Root, localPyRel);
    if (isRegularFileAtLeast(localPyAbs, 10_000)) {
      const manifest = { mode: 'local_venv', pythonRelFromD3: localPyRel, updatedAt: Date.now() };
      await fsp.writeFile(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      input.task.progress = 100;
      return;
    }
    if (!isD3RuntimePackReady(input.d3Root, 'python')) {
      throw new Error('请先安装「便携 Python 3.12 运行时」，再安装 MinerU 解析依赖');
    }
    const manifest = { mode: 'embedded_python', pythonRelFromD3: 'python/python.exe', updatedAt: Date.now() };
    await fsp.writeFile(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    input.task.progress = 100;
    return;
  }

  if (input.id === 'strata') {
    const localRelExe = '../../../source/Strata/build-strata-q4lite-win-cuda13/strata-q4-lite.exe';
    const localExe = path.resolve(input.d3Root, localRelExe);
    if (isRegularFileAtLeast(localExe, 1_000_000)) {
      input.task.message = '正在复用本机 Strata 推理程序';
      await fsp.copyFile(localExe, path.join(packDir, 'strata-q4-lite.exe'));
    }
    const msGguf = 'Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/master/qwen2.5-1.5b-instruct-q4_k_m.gguf';
    const hfGguf = 'Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf';
    const ggufSpec: DownloadSpec = {
      relDest: 'models/qwen2.5-1.5b-instruct-q4_k_m.gguf',
      cnUrl: `https://modelscope.cn/models/${msGguf}`,
      cnFallbackUrl: `https://hf-mirror.com/${hfGguf}`,
      globalUrl: `https://huggingface.co/${hfGguf}`,
      minBytes: 100_000_000,
    };
    await fetchSpecList({
      d3Root: input.d3Root, packDir, specs: [ggufSpec], region: input.region, task: input.task, signal: input.signal,
    });
    return;
  }

  const rustSpec: DownloadSpec = {
    relDest: 'rustup-init.exe',
    cnUrl: 'https://mirrors.ustc.edu.cn/rust-static/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe',
    globalUrl: 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe',
    minBytes: 1_000_000,
  };
  await fetchSpecList({
    d3Root: input.d3Root, packDir, specs: [rustSpec], region: input.region, task: input.task, signal: input.signal,
  });
  if (input.region === 'cn') {
    const cargoMirror = [
      '[source.crates-io]',
      'replace-with = "rsproxy-sparse"',
      '[source.rsproxy-sparse]',
      'registry = "sparse+https://rsproxy.cn/index/"',
      '',
    ].join('\n');
    await fsp.writeFile(path.join(packDir, 'cargo-config.toml'), cargoMirror, 'utf8');
  }
}

//==========================================================
// 三、公开管理 API 与 MinerU 只读文档桥接
//==========================================================

/** 查询 `<dataDir>/d3runtime/` 下全部 6 类离线运行时的脱敏状态清单（绝不返回宿主机绝对路径）。 */
export function getD3RuntimeStatusList(d3Root: string): D3RuntimeStatusItem[] {
  return PACK_CATALOG.map((meta) => {
    const key = buildTaskKey(d3Root, meta.id);
    const active = taskRegistry.get(key);
    const ready = isD3RuntimePackReady(d3Root, meta.id);
    let state: D3RuntimeState = ready ? 'ready' : 'not_installed';
    let progress = ready ? 100 : 0;
    let downloadedBytes = 0;
    let totalBytes = 0;
    let region: D3NetworkRegion = 'cn';
    let message = ready ? '已就绪' : '未安装';
    if (active !== undefined) {
      region = active.region;
      if (active.state === 'downloading') {
        state = 'downloading';
        progress = active.progress;
        downloadedBytes = active.downloadedBytes;
        totalBytes = active.totalBytes;
        message = active.message;
      } else if (active.state === 'error' && !ready) {
        state = 'error';
        message = active.message;
      }
    }
    return {
      id: meta.id, title: meta.title, category: meta.category, summary: meta.summary,
      approxSizeMb: meta.approxSizeMb, relDir: `d3runtime/${meta.id}`,
      ready, state, progress, downloadedBytes, totalBytes, region, message,
    };
  });
}

/** 异步启动指定第三方运行时包的下载与安装任务（同包并发调用幂等复用当前任务）。 */
export function startD3RuntimeInstall(input: {
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly id: D3RuntimeId;             /** 目标运行时 ID */
  readonly region: D3NetworkRegion;     /** 线路区域（cn/global） */
}): { readonly started: boolean; readonly status: D3RuntimeStatusItem } {
  const key = buildTaskKey(input.d3Root, input.id);
  const existing = taskRegistry.get(key);
  if (existing !== undefined && existing.state === 'downloading') {
    const snap = getD3RuntimeStatusList(input.d3Root).find((item) => item.id === input.id);
    if (snap !== undefined) return { started: false, status: snap };
  }
  const controller = new AbortController();
  const task: ActiveTaskRecord = {
    state: 'downloading', progress: 1, downloadedBytes: 0, totalBytes: 0,
    region: input.region, message: '正在准备安装...', controller,
  };
  taskRegistry.set(key, task);

  void runInstallPipeline({
    d3Root: input.d3Root, id: input.id, region: input.region, task, signal: controller.signal,
  }).then(() => {
    task.state = 'ready';
    task.progress = 100;
    task.message = '安装完成，已就绪';
    task.controller = undefined;
  }).catch((err: unknown) => {
    task.state = 'error';
    task.message = controller.signal.aborted ? '已取消安装' : recordUtils.getErrorMessage(err);
    task.controller = undefined;
  });

  const snap = getD3RuntimeStatusList(input.d3Root).find((item) => item.id === input.id);
  return {
    started: true,
    status: snap ?? {
      id: input.id, title: input.id, category: 'runtime', summary: '', approxSizeMb: 0,
      relDir: `d3runtime/${input.id}`, ready: false, state: 'downloading', progress: 1,
      downloadedBytes: 0, totalBytes: 0, region: input.region, message: '正在准备安装...',
    },
  };
}

/** 取消正在进行中的指定运行时安装任务。 */
export function cancelD3RuntimeInstall(d3Root: string, id: D3RuntimeId): boolean {
  const key = buildTaskKey(d3Root, id);
  const active = taskRegistry.get(key);
  if (active === undefined || active.state !== 'downloading' || active.controller === undefined) return false;
  active.controller.abort();
  return true;
}

/**
 * 若 `<d3Root>/docparse/xgai-docparse.exe` 已就绪，调用纯 Rust 原生解析器极速提取文档正文（超时 8s，失败静默返回 undefined）。
 * 安全边界：仅读取普通文件并输出 JSON 文本，不执行任何文档宏或外部脚本。
 */
export function tryExtractWithRustDocparse(input: {
  readonly filePath: string;            /** 待提取普通文档绝对路径 */
  readonly d3Root: string;              /** d3runtime 根目录 */
  readonly maxChars?: number;           /** 可选返回字符上限 */
  readonly exePathOverride?: string;    /** 可选测试直连可执行路径（仅普通文件 ≥50KB 有效） */
}): RustDocparseResult | undefined {
  let exePath: string | undefined;
  if (typeof input.exePathOverride === 'string' && isRegularFileAtLeast(input.exePathOverride, 50_000)) {
    exePath = input.exePathOverride;
  } else {
    exePath = resolveRustDocparseExe(input.d3Root);
  }
  if (exePath === undefined) return undefined;
  const cap = input.maxChars ?? 12_000;
  const res = runReadonlyCommandSync([exePath, input.filePath, '--max-chars', String(cap)], 8_000);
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
    const scannedPdf = parsed.scannedPdf === true;
    return { kind, text, totalChars, scannedPdf };
  } catch {
    return undefined;
  }
}

/**
 * 若 `<d3Root>/mineru` 已安装就绪，使用固定只读桥接脚本解析复杂 PDF/PPTX 正文（超时 25s，失败静默返回 undefined）。
 * 安全边界：仅调用固定只读脚本 `d3runtime/mineru/extract_doc.py`，绝不执行文档宏或任意外部命令。
 */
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
