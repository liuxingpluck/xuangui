/** 独立可插拔本地语音识别插件（Cordis Service: `voiceAsr`，插件名 `voice-asr`，零模型下载）。 */
import * as fs from 'node:fs';
import * as moduleMod from 'node:module';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import type {
  ModuleManifest, VoiceAsrApi, VoiceAsrModelLoadedSnapshot,
  VoiceAsrModelReadyResult, VoiceAsrStatusSnapshot, VoiceAsrStreamHandle,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 一、常量、配置解析与原生句柄契约 =======================================

const SAMPLE_RATE_HZ = 16_000;
const STREAMING_MODEL_FILES = [
  'encoder-epoch-99-avg-1.int8.onnx', 'decoder-epoch-99-avg-1.onnx',
  'joiner-epoch-99-avg-1.int8.onnx', 'tokens.txt',
] as const;
const STATUS_PROBE_TIMEOUT_MS = 1_500;
const WARMUP_TIMEOUT_MS = 45_000;
const DEFAULT_COLD_ESTIMATE_SEC = 8;
const SERVICE_TIMEOUT_MS = 25_000;
const SILENCE_END_SAMPLES = 8_800;
const STEADY_ESCAPE_SAMPLES = 13_600;
const EARLY_SPEC_SAMPLES = 4_000;
const COLD_START_PREVIEW_RACE_MS = 2_500;

interface VoiceAsrConfig {
  readonly enabled: boolean;                                    /** 是否启用语音识别插件 */
  readonly engine: 'auto' | 'sherpa-node' | 'local-service';    /** 本地语音后端引擎类型 */
  readonly modelDir: string;                                    /** 显式本地离线模型目录 */
  readonly streamingModelDir: string;                           /** 可选流式识别模型目录 */
  readonly vadModel: string;                                    /** 显式 VAD 模型路径 */
  readonly sherpaDir: string;                                   /** 显式 sherpa-onnx-node 目录 */
  readonly serviceUrl: string;                                  /** 本机语音推理服务地址 */
  readonly serviceModel: string;                                /** 本机语音推理服务模型名 */
}
interface ServiceAsrResult {
  readonly status: number;                   /** HTTP 状态码 */
  readonly text: string;                     /** 转写文本内容 */
  readonly embedding?: readonly number[];    /** 可选 CAM++ 声纹特征向量 */
  readonly multiSpeaker?: boolean;           /** 服务端是否已完成多说话人标注 */
}
interface SherpaOnlineStream {
  readonly acceptWaveform: (input: { readonly sampleRate: number; readonly samples: Float32Array }) => void;  /** 送帧 */
  readonly free?: () => void;                                                                                 /** 释放 */
}
interface SherpaOnlineRecognizer {
  readonly createStream: () => SherpaOnlineStream;                                   /** 建流 */
  readonly isReady: (stream: SherpaOnlineStream) => boolean;                         /** 就绪 */
  readonly decode: (stream: SherpaOnlineStream) => void;                             /** 解码 */
  readonly getResult: (stream: SherpaOnlineStream) => { readonly text?: string };    /** 读文 */
  readonly isEndpoint: (stream: SherpaOnlineStream) => boolean;                      /** 断点 */
  readonly reset: (stream: SherpaOnlineStream) => void;                              /** 重置 */
}
interface SherpaOfflineStream {
  readonly acceptWaveform: (input: { readonly sampleRate: number; readonly samples: Float32Array }) => void;  /** 送段 */
}
interface SherpaOfflineRecognizer {
  readonly createStream: () => SherpaOfflineStream;                                              /** 建流 */
  readonly decodeAsync: (stream: SherpaOfflineStream) => Promise<{ readonly text?: string }>;    /** 解码 */
}
interface SherpaVadInstance {
  readonly acceptWaveform: (samples: Float32Array) => void;                                  /** 送窗 */
  readonly isEmpty: () => boolean;                                                           /** 队空 */
  readonly isDetected: () => boolean;                                                        /** 人声 */
  readonly front: (enableExternalBuffer?: boolean) => { readonly samples: Float32Array };    /** 队首 */
  readonly pop: () => void;                                                                  /** 出队 */
  readonly flush: () => void;                                                                /** 冲刷 */
  readonly reset: () => void;                                                                /** 重置 */
}

let cachedSherpaMod: Record<string, unknown> | undefined;
let cachedSherpaEntry = '';
let cachedOfflineRecognizer: SherpaOfflineRecognizer | undefined;
let cachedOfflineKey = '';
let cachedRecognizer: SherpaOnlineRecognizer | undefined;
let cachedOnlineKey = '';
let cachedInitError = '';
const warmupInflightByUrl = new Map<string, Promise<VoiceAsrModelReadyResult>>();

function readVoiceAsrConfig(rawRoot?: Record<string, unknown>): VoiceAsrConfig {
  const rec = recordUtils.toPlainObject(rawRoot?.voice_asr);
  const s = (keys: readonly string[]): string => recordUtils.readStringField({ record: rec, keys });
  const rawEngine = s(['engine']).toLowerCase();
  let engine: VoiceAsrConfig['engine'] = 'auto';
  if (rawEngine === 'sherpa-node' || rawEngine === 'local-service') engine = rawEngine;
  return {
    enabled: rec.enabled !== false, engine,
    modelDir: s(['model_dir', 'modelDir']), streamingModelDir: s(['streaming_model_dir', 'streamingModelDir']),
    vadModel: s(['vad_model', 'vadModel']), sherpaDir: s(['sherpa_dir', 'sherpaDir']),
    serviceUrl: s(['service_url', 'serviceUrl']),
    serviceModel: s(['service_model', 'serviceModel']) || 'qwen3-asr-1.7b',
  };
}

function makeUnavailableVoiceHandle(reason: string): VoiceAsrStreamHandle {
  return {
    available: false, engine: 'none', reason,
    feedPcmFloat32: () => '', isSpeaking: () => false, popSpeechSegments: () => [],
    decodeSegmentAsync: async () => '', getText: () => '', isEndpoint: () => false,
    reset: () => {}, free: () => {},
  };
}


// ======================================= 二、本地 sherpa-onnx 资产解析与原生识别流 =======================================

function resolveVoiceAssetPaths(resourcesRoot: string, cfg?: VoiceAsrConfig) {
  const d3Voice = path.join(resourcesRoot, 'd3runtime', 'voice-asr');
  const envSherpa = process.env.JIMUBOTS_SHERPA_DIR?.trim() ?? '';
  const sherpaCandidates = [
    ...(cfg?.sherpaDir ? [path.join(cfg.sherpaDir, 'sherpa-onnx.js'), cfg.sherpaDir] : []),
    ...(envSherpa ? [path.join(envSherpa, 'sherpa-onnx.js')] : []),
    path.join(d3Voice, 'sherpa-onnx', 'sherpa-onnx-node', 'sherpa-onnx.js'),
    path.join(d3Voice, 'sherpa-onnx', 'node_modules', 'sherpa-onnx-node', 'sherpa-onnx.js'),
    path.resolve(resourcesRoot, '..', 'jmbotsData', 'program', 'sherpa-onnx', 'sherpa-onnx-node', 'sherpa-onnx.js'),
  ];
  const vadCandidates = [
    ...(cfg?.vadModel ? [cfg.vadModel] : []), path.join(d3Voice, 'vad', 'silero_vad.onnx'),
    path.resolve(resourcesRoot, '..', 'jmbotsData', 'program', 'voice-models', 'vad', 'silero_vad.onnx'),
    path.resolve(resourcesRoot, '..', '..', 'models', 'jmbots-voice', 'vad', 'silero_vad.onnx'),
  ];
  const senseDirs = [...(cfg?.modelDir ? [cfg.modelDir] : []), path.join(d3Voice, 'sense-voice')];
  const senseDir = senseDirs.find((d) => fs.existsSync(path.join(d, 'model.int8.onnx'))) ?? senseDirs[0] ?? '';
  const envModel = process.env.JIMUBOTS_ASR_MODEL_DIR?.trim() ?? '';
  const streamingCandidates = [
    ...(cfg?.streamingModelDir ? [cfg.streamingModelDir] : []), ...(envModel ? [envModel] : []),
    path.join(d3Voice, 'streaming-zipformer'),
    path.resolve(resourcesRoot, '..', '..', 'models', 'jmbots-voice', 'asr', 'streaming-zipformer-bilingual-zh-en'),
  ];
  return {
    sherpaModulePath: sherpaCandidates.find((p) => fs.existsSync(p) && p.endsWith('.js')) ?? sherpaCandidates[0] ?? '',
    vadModelPath: vadCandidates.find((p) => fs.existsSync(p)) ?? vadCandidates[0] ?? '',
    senseVoiceModelPath: path.join(senseDir, 'model.int8.onnx'),
    senseVoiceTokensPath: path.join(senseDir, 'tokens.txt'),
    streamingModelDir: streamingCandidates.find((p) => fs.existsSync(path.join(p, 'tokens.txt')))
      ?? streamingCandidates[0] ?? '',
  };
}

function checkSherpaAssets(paths: ReturnType<typeof resolveVoiceAssetPaths>): VoiceAsrStatusSnapshot {
  if (!paths.sherpaModulePath || !fs.existsSync(paths.sherpaModulePath)) {
    return { available: false, engine: 'none', reason: '本地语音引擎未就绪，请检查 config.yaml 的 voice_asr 目录配置' };
  }
  const hasSense = fs.existsSync(paths.vadModelPath)
    && fs.existsSync(paths.senseVoiceModelPath) && fs.existsSync(paths.senseVoiceTokensPath);
  if (hasSense) return { available: true, engine: 'sense-voice-vad', reason: '' };
  if (STREAMING_MODEL_FILES.every((name) => fs.existsSync(path.join(paths.streamingModelDir, name)))) {
    return { available: true, engine: 'streaming-zipformer', reason: '' };
  }
  return { available: false, engine: 'none', reason: '本地语音模型目录未就绪，请检查 config.yaml 的 voice_asr 配置' };
}

function checkLocalServiceConfig(cfg: VoiceAsrConfig): VoiceAsrStatusSnapshot {
  if (!cfg.serviceUrl) return { available: false, engine: 'none', reason: 'voice_asr 未配置本机语音服务 service_url' };
  if (cfg.modelDir && !fs.existsSync(cfg.modelDir)) {
    return { available: false, engine: 'none', reason: 'voice_asr 指定的本地语音模型目录不存在' };
  }
  return { available: true, engine: 'local-service', reason: '' };
}

function loadSherpaModule(sherpaModulePath: string): Record<string, unknown> | undefined {
  if (cachedSherpaMod !== undefined && cachedSherpaEntry === sherpaModulePath) return cachedSherpaMod;
  try {
    const hostRequire = moduleMod.createRequire(sherpaModulePath);
    cachedSherpaMod = recordUtils.toPlainObject(hostRequire('./sherpa-onnx.js'));
    cachedSherpaEntry = sherpaModulePath;
    return cachedSherpaMod;
  } catch (err) {
    cachedInitError = `本地语音引擎加载失败：${recordUtils.getErrorMessage(err)}`;
    return undefined;
  }
}

function getOfflineSenseVoiceRecognizer(
  paths: ReturnType<typeof resolveVoiceAssetPaths>, sherpa: Record<string, unknown>,
): SherpaOfflineRecognizer | undefined {
  const key = `${paths.senseVoiceModelPath}|${paths.senseVoiceTokensPath}`;
  if (cachedOfflineRecognizer !== undefined && cachedOfflineKey === key) return cachedOfflineRecognizer;
  if (typeof sherpa.OfflineRecognizer !== 'function') {
    cachedInitError = 'sherpa-onnx 缺少 OfflineRecognizer 导出';
    return undefined;
  }
  try {
    const OfflineCtor = sherpa.OfflineRecognizer as new (cfg: Record<string, unknown>) => SherpaOfflineRecognizer;
    cachedOfflineRecognizer = new OfflineCtor({
      featConfig: { sampleRate: SAMPLE_RATE_HZ, featureDim: 80 },
      modelConfig: {
        senseVoice: { model: paths.senseVoiceModelPath, language: 'auto', useInverseTextNormalization: 1 },
        tokens: paths.senseVoiceTokensPath, numThreads: 2, provider: 'cpu', debug: 0,
      },
    });
    cachedOfflineKey = key; cachedInitError = '';
    return cachedOfflineRecognizer;
  } catch (err) {
    cachedInitError = `SenseVoiceSmall 初始化失败：${recordUtils.getErrorMessage(err)}`;
    return undefined;
  }
}

function getOnlineRecognizer(
  paths: ReturnType<typeof resolveVoiceAssetPaths>, sherpa: Record<string, unknown>,
): SherpaOnlineRecognizer | undefined {
  if (cachedRecognizer !== undefined && cachedOnlineKey === paths.streamingModelDir) return cachedRecognizer;
  if (!STREAMING_MODEL_FILES.every((name) => fs.existsSync(path.join(paths.streamingModelDir, name)))) return undefined;
  if (typeof sherpa.OnlineRecognizer !== 'function') return undefined;
  try {
    const RecognizerCtor = sherpa.OnlineRecognizer as new (cfg: Record<string, unknown>) => SherpaOnlineRecognizer;
    cachedRecognizer = new RecognizerCtor({
      featConfig: { sampleRate: SAMPLE_RATE_HZ, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: path.join(paths.streamingModelDir, STREAMING_MODEL_FILES[0]),
          decoder: path.join(paths.streamingModelDir, STREAMING_MODEL_FILES[1]),
          joiner: path.join(paths.streamingModelDir, STREAMING_MODEL_FILES[2]),
        },
        tokens: path.join(paths.streamingModelDir, STREAMING_MODEL_FILES[3]),
        numThreads: 2, provider: 'cpu', debug: 0,
      },
      decodingMethod: 'greedy_search', enableEndpoint: 1,
      rule1MinTrailingSilence: 2.0, rule2MinTrailingSilence: 1.2, rule3MinUtteranceLength: 20,
    });
    cachedOnlineKey = paths.streamingModelDir; cachedInitError = '';
    return cachedRecognizer;
  } catch (err) {
    cachedInitError = `流式语音识别器初始化失败：${recordUtils.getErrorMessage(err)}`;
    return undefined;
  }
}

function readOnlineStreamText(rec: SherpaOnlineRecognizer | undefined, stream: SherpaOnlineStream | undefined): string {
  if (rec === undefined || stream === undefined) return '';
  try { const res = rec.getResult(stream); return typeof res.text === 'string' ? res.text.trim() : ''; }
  catch { return ''; }
}

function buildSenseVoiceVadHandle(
  paths: ReturnType<typeof resolveVoiceAssetPaths>, sherpa: Record<string, unknown>,
  offlineRec: SherpaOfflineRecognizer,
): VoiceAsrStreamHandle {
  const VadCtor = sherpa.Vad as new (cfg: Record<string, unknown>, bufferSec: number) => SherpaVadInstance;
  const vad = new VadCtor({
    sileroVad: {
      model: paths.vadModelPath, threshold: 0.5, minSilenceDuration: 0.65,
      minSpeechDuration: 0.25, maxSpeechDuration: 20, windowSize: 512,
    },
    sampleRate: SAMPLE_RATE_HZ, debug: 0, numThreads: 1,
  }, 30);
  const onlineRec = getOnlineRecognizer(paths, sherpa);
  let onlineStream: SherpaOnlineStream | undefined = onlineRec?.createStream();
  let vadResidual = new Float32Array(0);
  let freed = false;
  const readPreviewText = (): string => (freed ? '' : readOnlineStreamText(onlineRec, onlineStream));
  const feedVadWindows = (incoming: Float32Array): void => {
    const merged = new Float32Array(vadResidual.length + incoming.length);
    merged.set(vadResidual, 0); merged.set(incoming, vadResidual.length);
    let offset = 0;
    while (offset + 512 <= merged.length) { vad.acceptWaveform(merged.subarray(offset, offset + 512)); offset += 512; }
    vadResidual = merged.slice(offset);
  };
  return {
    available: true, engine: 'sense-voice-vad', reason: '',
    feedPcmFloat32: (input) => {
      if (freed || input.samples.length === 0) return '';
      feedVadWindows(input.samples);
      if (onlineRec !== undefined && onlineStream !== undefined) {
        onlineStream.acceptWaveform({ sampleRate: SAMPLE_RATE_HZ, samples: input.samples });
        while (onlineRec.isReady(onlineStream)) onlineRec.decode(onlineStream);
      }
      return readPreviewText();
    },
    isSpeaking: () => !freed && vad.isDetected() === true,
    popSpeechSegments: (flush = false) => {
      if (freed) return [];
      if (flush) vad.flush();
      const segs: Float32Array[] = [];
      while (!vad.isEmpty()) {
        const item = vad.front(false); vad.pop();
        if (item !== undefined && item.samples.length > 0) segs.push(new Float32Array(item.samples));
      }
      if (segs.length > 0 && onlineRec !== undefined && onlineStream !== undefined) onlineRec.reset(onlineStream);
      return segs;
    },
    decodeSegmentAsync: async (samples) => {
      if (freed || samples.length === 0) return '';
      const offStream = offlineRec.createStream();
      offStream.acceptWaveform({ sampleRate: SAMPLE_RATE_HZ, samples });
      const res = await offlineRec.decodeAsync(offStream);
      return typeof res.text === 'string' ? res.text.trim() : '';
    },
    getText: readPreviewText, isEndpoint: () => false,
    reset: () => {
      if (freed) return;
      vad.reset(); vadResidual = new Float32Array(0);
      if (onlineRec !== undefined && onlineStream !== undefined) onlineRec.reset(onlineStream);
    },
    free: () => {
      if (freed) return;
      freed = true; vadResidual = new Float32Array(0);
      try { onlineStream?.free?.(); } catch { /* 忽略 */ }
      onlineStream = undefined;
    },
  };
}


// ======================================= 三、本机语音推理服务（WAV 编码、能量断句与按需唤醒） =======================================

function encodePcm16Wav(samples: Float32Array, sampleRate = SAMPLE_RATE_HZ): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeTag = (off: number, tag: string): void => {
    for (let i = 0; i < tag.length; i += 1) view.setUint8(off + i, tag.charCodeAt(i));
  };
  writeTag(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); writeTag(8, 'WAVE'); writeTag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); writeTag(36, 'data'); view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return buf;
}

function readEmbeddingArray(raw: unknown): readonly number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.every((x): x is number => typeof x === 'number' && Number.isFinite(x)) ? raw : undefined;
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0; const vb = b[i] ?? 0;
    dot += va * vb; na += va * va; nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function normalizeVec(vec: readonly number[]): number[] {
  let normSq = 0;
  for (const v of vec) normSq += v * v;
  const norm = Math.sqrt(normSq);
  return norm > 0 ? vec.map((v) => v / norm) : [...vec];
}

function createSpeakerRegistry() {
  const centroids: number[][] = [];
  return {
    count: (): number => centroids.length,
    identify: (emb: readonly number[], sampleCount: number): number => {
      const normEmb = normalizeVec(emb);
      let bestIdx = -1; let bestSim = -2;
      for (let i = 0; i < centroids.length; i += 1) {
        const sim = cosineSim(centroids[i], normEmb);
        if (sim > bestSim) { bestSim = sim; bestIdx = i; }
      }
      if (bestIdx >= 0 && bestSim >= 0.42) {
        centroids[bestIdx] = normalizeVec(centroids[bestIdx].map((v, idx) => 0.82 * v + 0.18 * (normEmb[idx] ?? 0)));
        return bestIdx + 1;
      }
      if (centroids.length >= 1 && sampleCount < 25_600) return bestSim >= 0.22 ? bestIdx + 1 : 0;
      if (centroids.length < 8) { centroids.push(normEmb); return centroids.length; }
      return bestIdx + 1;
    },
    reset: (): void => { centroids.length = 0; },
  };
}

function boostQuietSamples(samples: Float32Array): Float32Array {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i] ?? 0);
    if (abs > peak) peak = abs;
  }
  if (peak <= 0.006 || peak >= 0.30) return samples;
  const gain = Math.min(3.8, 0.42 / peak);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = Math.max(-1, Math.min(1, (samples[i] ?? 0) * gain));
  }
  return out;
}

async function postStreamChunk(
  url: string, samples: Float32Array,
): Promise<{ readonly status: number; readonly text: string }> {
  try {
    let body: Uint8Array<ArrayBuffer>;
    if (samples.buffer instanceof ArrayBuffer) {
      body = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    } else {
      body = new Uint8Array(new Float32Array(samples).buffer);
    }
    const resp = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' },
      body, signal: AbortSignal.timeout(1_500),
    });
    if (!resp.ok) return { status: resp.status, text: '' };
    const rawBody: unknown = await resp.json().catch(() => ({}));
    const text = recordUtils.readStringField({ record: recordUtils.toPlainObject(rawBody), keys: ['text'] });
    return { status: resp.status, text };
  } catch { return { status: 0, text: '' }; }
}

async function postAudioPreview(previewUrl: string, wav: ArrayBuffer): Promise<string> {
  try {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'preview.wav');
    const resp = await fetch(previewUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(2_500) });
    if (!resp.ok) return '';
    const rawBody: unknown = await resp.json().catch(() => ({}));
    return recordUtils.readStringField({ record: recordUtils.toPlainObject(rawBody), keys: ['text'] });
  } catch { return ''; }
}

async function postAudioTranscription(
  serviceUrl: string, model: string, wav: ArrayBuffer, prompt?: string,
): Promise<ServiceAsrResult> {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', model);
  form.append('language', 'zh');
  if (prompt && prompt.trim().length > 0) form.append('prompt', prompt.trim());
  const resp = await fetch(serviceUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS) });
  if (!resp.ok) return { status: resp.status, text: '' };
  const rawBody: unknown = await resp.json().catch(() => ({}));
  const payload = recordUtils.toPlainObject(rawBody);
  return {
    status: resp.status,
    text: recordUtils.readStringField({ record: payload, keys: ['text'] }),
    embedding: readEmbeddingArray(payload.speaker_embedding),
    multiSpeaker: payload.multi_speaker === true,
  };
}

async function transcribeViaLocalService(
  serviceUrl: string, model: string, samples: Float32Array, prompt?: string,
): Promise<ServiceAsrResult> {
  const inflight = warmupInflightByUrl.get(serviceUrl);
  if (inflight) await inflight;
  const wav = encodePcm16Wav(boostQuietSamples(samples), SAMPLE_RATE_HZ);
  try {
    const first = await postAudioTranscription(serviceUrl, model, wav, prompt);
    if (first.status >= 200 && first.status < 300) return first;
    if (first.status >= 500 && model !== 'sherpa-zipformer') {
      const fb = await postAudioTranscription(serviceUrl, 'sherpa-zipformer', wav, prompt);
      if (fb.status >= 200 && fb.status < 300) return fb;
    }
    throw new Error(`本地语音推理服务响应异常（HTTP ${String(first.status)}）`);
  } catch (err) {
    if (model !== 'sherpa-zipformer') {
      const fb = await postAudioTranscription(serviceUrl, 'sherpa-zipformer', wav, prompt);
      if (fb.status >= 200 && fb.status < 300) return fb;
    }
    throw err;
  }
}

function resolveServiceEndpoint(serviceUrl: string, pathname: string): string {
  return new URL(pathname, serviceUrl).toString();
}

async function checkLocalServiceModelLoaded(
  serviceUrl: string, serviceModel: string,
): Promise<VoiceAsrModelLoadedSnapshot> {
  try {
    const statusUrl = new URL('/v1/models/status', serviceUrl);
    statusUrl.searchParams.set('model', serviceModel);
    const resp = await fetch(statusUrl, { method: 'GET', signal: AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS) });
    if (resp.ok) {
      const rawJson: unknown = await resp.json().catch(() => ({}));
      const payload = recordUtils.toPlainObject(rawJson);
      const loaded = payload.loaded === true;
      let estimatedSec = DEFAULT_COLD_ESTIMATE_SEC;
      if (loaded) estimatedSec = 0;
      return { loaded, estimatedSec, model: serviceModel };
    }
    if (resp.status !== 404) {
      return { loaded: false, estimatedSec: DEFAULT_COLD_ESTIMATE_SEC, model: serviceModel };
    }
    const modelsUrl = resolveServiceEndpoint(serviceUrl, '/v1/models');
    const listResp = await fetch(modelsUrl, { method: 'GET', signal: AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS) });
    if (!listResp.ok) return { loaded: false, estimatedSec: DEFAULT_COLD_ESTIMATE_SEC, model: serviceModel };
    const rawList: unknown = await listResp.json().catch(() => ({}));
    const listPayload = recordUtils.toPlainObject(rawList);
    const items = Array.isArray(listPayload.data) ? listPayload.data : [];
    const matched = items.some((entry) => {
      const rec = recordUtils.toPlainObject(entry);
      return recordUtils.readStringField({ record: rec, keys: ['id'] }) === serviceModel && rec.loaded === true;
    });
    let estimatedSec = DEFAULT_COLD_ESTIMATE_SEC;
    if (matched) estimatedSec = 0;
    return { loaded: matched, estimatedSec, model: serviceModel };
  } catch { /* 探测超时或网络波动时按未加载处理，交由 ensureModelReady 正式校验 */ }
  return { loaded: false, estimatedSec: DEFAULT_COLD_ESTIMATE_SEC, model: serviceModel };
}

async function runLocalServiceWarmup(
  serviceUrl: string, serviceModel: string,
): Promise<VoiceAsrModelReadyResult> {
  const startedAt = Date.now();
  try {
    const warmupUrl = resolveServiceEndpoint(serviceUrl, '/v1/warmup');
    const resp = await fetch(warmupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: serviceModel }),
      signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS),
    });
    if (resp.ok) {
      const rawWarm: unknown = await resp.json().catch(() => ({}));
      const payload = recordUtils.toPlainObject(rawWarm);
      const ok = payload.ok === true || payload.status === 'ok' || payload.loaded === true;
      if (ok) {
        return {
          ready: true,
          coldLoaded: payload.already_loaded !== true,
          elapsedMs: Date.now() - startedAt,
        };
      }
    }
    if (resp.status !== 404) {
      const rawErr: unknown = await resp.json().catch(() => ({}));
      const errBody = recordUtils.toPlainObject(rawErr);
      const detail = recordUtils.readStringField({ record: errBody, keys: ['detail', 'error', 'message'] });
      return {
        ready: false,
        coldLoaded: false,
        elapsedMs: Date.now() - startedAt,
        reason: detail || `语音模型预热失败（HTTP ${String(resp.status)}）`,
      };
    }
    const silentWav = encodePcm16Wav(new Float32Array(2_400), SAMPLE_RATE_HZ);
    const fallbackRes = await postAudioTranscription(serviceUrl, serviceModel, silentWav);
    if (fallbackRes.status >= 200 && fallbackRes.status < 300) {
      return { ready: true, coldLoaded: true, elapsedMs: Date.now() - startedAt };
    }
    return {
      ready: false,
      coldLoaded: false,
      elapsedMs: Date.now() - startedAt,
      reason: `语音模型预热失败（HTTP ${String(fallbackRes.status)}）`,
    };
  } catch (err) {
    return {
      ready: false,
      coldLoaded: false,
      elapsedMs: Date.now() - startedAt,
      reason: `语音模型加载失败：${recordUtils.getErrorMessage(err)}`,
    };
  }
}

async function ensureLocalServiceModelReady(
  serviceUrl: string, serviceModel: string,
): Promise<VoiceAsrModelReadyResult> {
  const inflight = warmupInflightByUrl.get(serviceUrl);
  if (inflight) return inflight;
  const startedAt = Date.now();
  const snap = await checkLocalServiceModelLoaded(serviceUrl, serviceModel);
  if (snap.loaded) return { ready: true, coldLoaded: false, elapsedMs: Date.now() - startedAt };
  const task = runLocalServiceWarmup(serviceUrl, serviceModel).finally(() => {
    if (warmupInflightByUrl.get(serviceUrl) === task) warmupInflightByUrl.delete(serviceUrl);
  });
  warmupInflightByUrl.set(serviceUrl, task);
  return task;
}

function concatFloatChunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) { const v = samples[i] ?? 0; sum += v * v; }
  return Math.sqrt(sum / samples.length);
}

function buildLocalServiceHandle(serviceUrl: string, serviceModel: string): VoiceAsrStreamHandle {
  const MIN_SEG = 2560;
  const streamId = `vs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let previewUrl = serviceUrl.replace(/\/transcriptions(?=\?|$)/u, '/preview');
  if (previewUrl === serviceUrl) previewUrl = `${serviceUrl.replace(/\/+$/u, '')}/preview`;
  let streamChunkUrl = serviceUrl.replace(/\/transcriptions(?=\?|$)/u, '/stream_chunk');
  if (streamChunkUrl === serviceUrl) streamChunkUrl = `${serviceUrl.replace(/\/+$/u, '')}/stream_chunk`;
  let preRoll: Float32Array[] = [];
  let preRollLen = 0;
  let speechChunks: Float32Array[] = [];
  let speechLen = 0;
  let pendingPreviewChunks: Float32Array[] = [];
  let pendingPreviewLen = 0;
  let needsStreamReset = true;
  let onsetLen = 0;
  let silenceLen = 0;
  let speaking = false;
  let noiseFloorRms = 0.0025;
  let peakVoiceRms = 0;
  let steadyLowLen = 0;
  let earlyTask: Promise<ServiceAsrResult> | undefined;
  let earlyValid = false;
  let readySegments: Float32Array[] = [];
  let readyPreviewQueue: string[] = [];
  const previewBySegment = new WeakMap<Float32Array, string>();
  const earlyBySegment = new WeakMap<Float32Array, Promise<ServiceAsrResult>>();
  let latestPreviewText = '';
  let hotwordsPrompt = '';
  const speakerRegistry = createSpeakerRegistry();
  let freed = false;
  const pushReadySegment = (samples: Float32Array, previewSnapshot: string): void => {
    readySegments.push(samples);
    readyPreviewQueue.push(previewSnapshot);
    previewBySegment.set(samples, previewSnapshot);
  };
  const commitSpeech = (): void => {
    if (speechLen >= MIN_SEG) {
      const finalSamples = concatFloatChunks(speechChunks);
      if (earlyTask !== undefined && earlyValid) earlyBySegment.set(finalSamples, earlyTask);
      pushReadySegment(finalSamples, latestPreviewText);
    }
    speechChunks = []; speechLen = 0; onsetLen = 0; silenceLen = 0; speaking = false;
    peakVoiceRms = 0; steadyLowLen = 0; earlyTask = undefined; earlyValid = false;
    pendingPreviewChunks = []; pendingPreviewLen = 0; needsStreamReset = true; latestPreviewText = '';
  };
  const feedIdleFrame = (copy: Float32Array, rms: number): void => {
    preRoll.push(copy); preRollLen += copy.length;
    while (preRollLen > 3200 && preRoll.length > 1) preRollLen -= preRoll.shift()?.length ?? 0;
    const onsetThresh = Math.max(0.0055, noiseFloorRms * 2.4);
    if (rms < onsetThresh) {
      onsetLen = 0;
      noiseFloorRms = Math.min(0.025, Math.max(0.0012, noiseFloorRms * 0.95 + rms * 0.05));
      return;
    }
    onsetLen += copy.length;
    if (onsetLen < 640) return;
    speaking = true; speechChunks = [...preRoll]; speechLen = preRollLen;
    pendingPreviewChunks = [...speechChunks]; pendingPreviewLen = speechLen; needsStreamReset = true;
    preRoll = []; preRollLen = 0; silenceLen = 0; peakVoiceRms = rms;
    steadyLowLen = 0; earlyTask = undefined; earlyValid = false;
  };
  const feedSpeakingFrame = (copy: Float32Array, rms: number): void => {
    speechChunks.push(copy); speechLen += copy.length;
    pendingPreviewChunks.push(copy); pendingPreviewLen += copy.length;
    if (rms > peakVoiceRms) peakVoiceRms = rms;
    const quietThresh = Math.max(0.0045, noiseFloorRms * 1.45);
    const resumeThresh = Math.max(0.0052, noiseFloorRms * 1.7);
    if (rms < quietThresh) silenceLen += copy.length; else silenceLen = 0;
    if (earlyValid && rms >= resumeThresh) { earlyValid = false; earlyTask = undefined; }
    if (peakVoiceRms >= 0.012 && rms < peakVoiceRms * 0.32) steadyLowLen += copy.length; else steadyLowLen = 0;
    if (speechLen >= MIN_SEG && silenceLen >= EARLY_SPEC_SAMPLES && earlyTask === undefined) {
      const snap = concatFloatChunks(speechChunks);
      const task = transcribeViaLocalService(serviceUrl, serviceModel, snap, hotwordsPrompt);
      void task.catch(() => undefined);
      earlyTask = task;
      earlyValid = true;
    }
    if (silenceLen >= SILENCE_END_SAMPLES || steadyLowLen >= STEADY_ESCAPE_SAMPLES || speechLen >= 288_000) {
      commitSpeech();
    }
  };
  return {
    available: true, engine: 'local-service', reason: '',
    feedPcmFloat32: (input) => {
      if (freed || input.samples.length === 0) return '';
      const copy = new Float32Array(input.samples);
      const rms = computeRms(copy);
      if (!speaking) feedIdleFrame(copy, rms); else feedSpeakingFrame(copy, rms);
      return '';
    },
    isSpeaking: () => !freed && speaking,
    popSpeechSegments: (flush = false) => {
      if (freed) return [];
      if (flush) {
        if (speechLen >= MIN_SEG) commitSpeech();
        else if (onsetLen > 0 && preRollLen >= MIN_SEG) {
          pushReadySegment(concatFloatChunks(preRoll), latestPreviewText);
          preRoll = []; preRollLen = 0; onsetLen = 0; latestPreviewText = '';
        }
      }
      const out = readySegments; readySegments = [];
      return out;
    },
    previewSegmentAsync: async () => {
      if (freed || pendingPreviewLen < 1_600) return '';
      const delta = concatFloatChunks(pendingPreviewChunks);
      pendingPreviewChunks = []; pendingPreviewLen = 0;
      const resetFlag = needsStreamReset ? '1' : '0';
      needsStreamReset = false;
      const chunkUrl = `${streamChunkUrl}?sid=${encodeURIComponent(streamId)}&reset=${resetFlag}`;
      const res = await postStreamChunk(chunkUrl, delta);
      if (res.status === 404) {
        const all = concatFloatChunks(speechChunks);
        if (all.length === 0) return '';
        const tail = all.length > 96_000 ? all.subarray(all.length - 96_000) : all;
        const previewText = (await postAudioPreview(previewUrl, encodePcm16Wav(tail, SAMPLE_RATE_HZ))).trim();
        if (previewText.length > 0) latestPreviewText = previewText;
        return previewText;
      }
      const previewText = res.text.trim();
      if (previewText.length > 0) latestPreviewText = previewText;
      return res.text;
    },
    decodeSegmentAsync: async (samples) => {
      const mappedPreview = previewBySegment.get(samples);
      if (mappedPreview !== undefined) {
        previewBySegment.delete(samples);
        if (readyPreviewQueue.length > 0) readyPreviewQueue.shift();
      }
      const fallbackPreview = (mappedPreview ?? readyPreviewQueue.shift() ?? '').trim();
      if (freed || samples.length < MIN_SEG) return '';
      const preflight = earlyBySegment.get(samples);
      if (preflight !== undefined) earlyBySegment.delete(samples);
      const transcribeTask = preflight ?? transcribeViaLocalService(serviceUrl, serviceModel, samples, hotwordsPrompt);
      let res: ServiceAsrResult;
      if (fallbackPreview.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const raced = await Promise.race([
          transcribeTask.then(
            (result) => ({ kind: 'result' as const, result }),
            () => ({ kind: 'error' as const }),
          ),
          new Promise<{ readonly kind: 'timeout' }>((resolve) => {
            timer = setTimeout(() => { resolve({ kind: 'timeout' }); }, COLD_START_PREVIEW_RACE_MS);
            timer.unref?.();
          }),
        ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
        if (raced.kind !== 'result') return fallbackPreview;
        res = raced.result;
      } else {
        res = await transcribeTask;
      }
      const text = res.text.trim();
      if (!text) return fallbackPreview;
      if (!res.multiSpeaker && res.embedding !== undefined) {
        const spkId = speakerRegistry.identify(res.embedding, samples.length);
        if (spkId > 0 && speakerRegistry.count() >= 2 && !/^\[说话人\d+\]/u.test(text)) {
          return `[说话人${String(spkId)}] ${text}`;
        }
      }
      return text;
    },
    getText: () => '', isEndpoint: () => false,
    setHotwords: (words) => {
      hotwordsPrompt = [...new Set(words.map((w) => w.trim()).filter(Boolean))].slice(0, 40).join('，');
    },
    reset: () => {
      preRoll = []; preRollLen = 0; speechChunks = []; speechLen = 0;
      pendingPreviewChunks = []; pendingPreviewLen = 0; needsStreamReset = true;
      onsetLen = 0; silenceLen = 0; speaking = false;
      peakVoiceRms = 0; steadyLowLen = 0; earlyTask = undefined; earlyValid = false;
      readySegments = []; readyPreviewQueue = []; latestPreviewText = '';
    },
    free: () => {
      if (freed) return;
      freed = true; preRoll = []; preRollLen = 0; speechChunks = []; speechLen = 0;
      pendingPreviewChunks = []; pendingPreviewLen = 0;
      peakVoiceRms = 0; steadyLowLen = 0; earlyTask = undefined; earlyValid = false;
      readySegments = []; readyPreviewQueue = []; latestPreviewText = ''; speakerRegistry.reset();
      const closeUrl = `${streamChunkUrl}?sid=${encodeURIComponent(streamId)}&close=1`;
      void fetch(closeUrl, { method: 'POST' }).catch(() => undefined);
    },
  };
}


// ======================================= 四、0ms 文本规整与独立 Cordis VoiceAsr 插件 =======================================

/** 0ms 极速文本规整（仅清理 `<|...|>` 控制标签与多余连续空白，100% 原字保留用户口语字面）。 */
export function cleanOralAndAlignHotwords(rawText: string, hotwords: readonly string[] = []): string {
  void hotwords;
  return rawText.replace(/<\|[^|>]{1,24}\|>/gu, '').replace(/\s+/gu, ' ').trim();
}

/** 查询当前本机本地语音识别就绪状态（绝不泄露宿主机绝对路径）。 */
export function getVoiceAsrCapabilityStatus(
  resourcesRoot: string, rawConfig?: Record<string, unknown>,
): VoiceAsrStatusSnapshot {
  const cfg = readVoiceAsrConfig(rawConfig);
  if (!cfg.enabled) return { available: false, engine: 'none', reason: 'voice-asr 插件已在配置中关闭' };
  if (cfg.engine === 'local-service') return checkLocalServiceConfig(cfg);
  const sherpaStatus = checkSherpaAssets(resolveVoiceAssetPaths(resourcesRoot, cfg));
  if (sherpaStatus.available || cfg.engine === 'sherpa-node') return sherpaStatus;
  if (cfg.serviceUrl) return checkLocalServiceConfig(cfg);
  return sherpaStatus;
}

/** 为单条 WebSocket 语音连接创建独立的本机语音解码流（支持 sherpa-node 与本机推理服务，零下载）。 */
export function createVoiceAsrStream(
  resourcesRoot: string, rawConfig?: Record<string, unknown>,
): VoiceAsrStreamHandle {
  const cfg = readVoiceAsrConfig(rawConfig);
  const status = getVoiceAsrCapabilityStatus(resourcesRoot, rawConfig);
  if (!status.available) return makeUnavailableVoiceHandle(status.reason);
  if (status.engine === 'local-service') return buildLocalServiceHandle(cfg.serviceUrl, cfg.serviceModel);
  const paths = resolveVoiceAssetPaths(resourcesRoot, cfg);
  const sherpa = loadSherpaModule(paths.sherpaModulePath);
  if (sherpa === undefined) return makeUnavailableVoiceHandle(cachedInitError || '本地语音引擎加载失败');
  if (status.engine === 'sense-voice-vad' && typeof sherpa.Vad === 'function') {
    const offlineRec = getOfflineSenseVoiceRecognizer(paths, sherpa);
    if (offlineRec !== undefined) return buildSenseVoiceVadHandle(paths, sherpa, offlineRec);
  }
  const recognizer = getOnlineRecognizer(paths, sherpa);
  if (recognizer === undefined) return makeUnavailableVoiceHandle(cachedInitError || '本地语音识别器初始化失败');
  let stream: SherpaOnlineStream | undefined = recognizer.createStream();
  let freed = false;
  const readCurrentText = (): string => (freed ? '' : readOnlineStreamText(recognizer, stream));
  return {
    available: true, engine: 'streaming-zipformer', reason: '',
    feedPcmFloat32: (input) => {
      if (freed || stream === undefined || input.samples.length === 0) return '';
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE_HZ, samples: input.samples });
      while (recognizer.isReady(stream)) recognizer.decode(stream);
      return readCurrentText();
    },
    isSpeaking: () => readCurrentText().length > 0, popSpeechSegments: () => [],
    decodeSegmentAsync: async () => '', getText: readCurrentText,
    isEndpoint: () => !freed && stream !== undefined && recognizer.isEndpoint(stream) === true,
    reset: () => { if (!freed && stream !== undefined) recognizer.reset(stream); },
    free: () => {
      if (freed) return;
      freed = true;
      try { stream?.free?.(); } catch { /* 忽略 */ }
      stream = undefined;
    },
  };
}

/** 独立可插拔本地语音识别 Cordis 服务（按 config.yaml `voice_asr` 指向本机既有模型，零下载）。 */
export class VoiceAsr extends cordis.Service implements VoiceAsrApi {
  static inject = ['resources'];

  static manifest: ModuleManifest = {
    name: 'voice-asr', serviceKey: 'voiceAsr',
    summary: '提供可插拔的本机离线与本机推理服务语音识别能力（严格使用本地模型目录、零自动下载）',
    inject: ['resources'], emits: [], listens: [],
    exports: [
      { name: 'getStatus', kind: 'method', description: '查询本机语音识别引擎就绪状态（脱敏零路径）' },
      { name: 'createStream', kind: 'method', description: '创建单条 WebSocket 实时语音识别解码流' },
      { name: 'cleanText', kind: 'method', description: '执行 0ms 本地口语清洗与画布热词纠偏' },
      { name: 'checkModelLoaded', kind: 'method', description: '轻量探测语音模型当前是否已载入显存' },
      { name: 'ensureModelReady', kind: 'method', description: '按需预热语音模型并等待显存加载就绪' },
    ],
  };

  private readonly bus: Bus;

  /** 构造本地语音识别插件服务并绑定总线。 */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus }) {
    super(ctx, 'voiceAsr');
    this.bus = config.bus;
  }

  private readRuntime() {
    const root = this.bus.ReadVal({
      from: 'voice-asr', plugin: 'resources', key: 'root', reason: '读取运行根目录定位本地语音资产',
    });
    const cfg = this.bus.ReadVal({
      from: 'voice-asr', plugin: 'resources', key: 'config', reason: '读取 voice_asr 本地模型与引擎配置',
    });
    return { root, raw: cfg.raw };
  }

  /** 查询当前本地语音引擎就绪状态（脱敏零路径）。 */
  getStatus(): VoiceAsrStatusSnapshot {
    const { root, raw } = this.readRuntime();
    return getVoiceAsrCapabilityStatus(root, raw);
  }

  /** 为单条语音连接创建流式识别解码句柄。 */
  createStream(): VoiceAsrStreamHandle {
    const { root, raw } = this.readRuntime();
    return createVoiceAsrStream(root, raw);
  }

  /** 执行 0ms 口语清洗与热词纠偏。 */
  cleanText(rawText: string, hotwords: readonly string[] = []): string {
    return cleanOralAndAlignHotwords(rawText, hotwords);
  }

  /** 轻量探测目标语音模型当前是否已载入显存或内存。 */
  async checkModelLoaded(): Promise<VoiceAsrModelLoadedSnapshot> {
    const { root, raw } = this.readRuntime();
    const status = getVoiceAsrCapabilityStatus(root, raw);
    if (!status.available) return { loaded: false, estimatedSec: 0, model: 'none' };
    if (status.engine === 'local-service') {
      const cfg = readVoiceAsrConfig(raw);
      return checkLocalServiceModelLoaded(cfg.serviceUrl, cfg.serviceModel);
    }
    return { loaded: true, estimatedSec: 0, model: status.engine };
  }

  /** 按需预热语音模型并等待其真正就绪（并发请求自动复用同一预热任务）。 */
  async ensureModelReady(): Promise<VoiceAsrModelReadyResult> {
    const { root, raw } = this.readRuntime();
    const status = getVoiceAsrCapabilityStatus(root, raw);
    if (!status.available) {
      return { ready: false, coldLoaded: false, elapsedMs: 0, reason: status.reason || '本地语音识别未就绪' };
    }
    if (status.engine === 'local-service') {
      const cfg = readVoiceAsrConfig(raw);
      return ensureLocalServiceModelReady(cfg.serviceUrl, cfg.serviceModel);
    }
    return { ready: true, coldLoaded: false, elapsedMs: 0 };
  }
}
