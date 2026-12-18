/** Web C1 · 全局语控、画布和输入框共用 Socket.IO 音频流与麦克风（零 URL token 暴露）。 */
import { App } from 'antd';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import * as httpBase from '../core/HttpBase.ts';

interface VoiceOptions {
  botId: string; hotwords?: readonly string[];
  onText: (result: { text: string; final: boolean }) => void;
}
interface Recording {
  socket: Socket; stream?: MediaStream; audio?: AudioContext;
  processor?: ScriptProcessorNode; closing?: boolean;
  micReady?: boolean; serverReady?: boolean; warmingTimer?: number;
}


// ======================================= 语音连接与当前页面 =======================================

/** 开麦、经 Socket.IO 接收识别结果、停麦。换机器人或退出画面时立即丢弃旧连接的迟到消息。 */
export function useVoiceInput(options: VoiceOptions) {
  const { message } = App.useApp();
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'warming' | 'listening'>('idle');
  const [warmingSec, setWarmingSec] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [missingRuntime, setMissingRuntime] = useState(false);
  const [asrReason, setAsrReason] = useState('');
  const current = useRef<Recording | null>(null);
  const latest = useRef(options);
  latest.current = options;

  useLayoutEffect(() => () => stop({ flush: false }), [options.botId]);
  useEffect(() => {
    const socket = current.current?.socket;
    if (socket?.connected && options.hotwords) {
      socket.emit('context', { botId: options.botId, hotwords: options.hotwords });
    }
  }, [options.botId, options.hotwords]);

  function clearWarmingTimer(recording: Recording): void {
    if (recording.warmingTimer !== undefined) {
      window.clearInterval(recording.warmingTimer);
      recording.warmingTimer = undefined;
    }
  }

  function tryEnterListening(recording: Recording): void {
    if (current.current !== recording || recording.closing) return;
    if (!recording.micReady || !recording.serverReady) return;
    clearWarmingTimer(recording);
    setWarmingSec(0);
    setPhase('listening');
  }

  async function start(): Promise<void> {
    if (current.current && !current.current.closing) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      let msg = '当前环境不支持麦克风采集';
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        msg = '非 HTTPS 局域网地址被浏览器禁用麦克风，请通过 HTTPS 地址或本机 localhost 访问';
      }
      void message.warning(msg);
      return;
    }
    stop({ flush: false });
    setMissingRuntime(false);
    setAsrReason('');
    setWarmingSec(0);
    setPhase('connecting');

    let socket: Socket;
    try { socket = createVoiceSocket(options.botId); }
    catch { setPhase('idle'); void message.warning('无法连接本地语控服务'); return; }

    const recording: Recording = { socket };
    current.current = recording;
    socket.on('connect', () => {
      const { botId, hotwords } = latest.current;
      if (hotwords) socket.emit('context', { botId, hotwords });
    });
    socket.on('disconnect', () => { if (current.current === recording) stop({ flush: false }); });
    socket.on('connect_error', (err: Error) => {
      if (current.current !== recording) return;
      void message.warning(err.message === 'unauthorized' ? '语控鉴权失败，请重新登录' : '语控服务连接中断');
      stop({ flush: false });
    });
    socket.on('warming', (data: Record<string, unknown>) => {
      if (current.current !== recording || recording.closing || recording.serverReady) return;
      let rawSec = 8;
      if (typeof data?.estimatedSec === 'number' && Number.isFinite(data.estimatedSec)) {
        rawSec = Math.max(1, Math.round(data.estimatedSec));
      }
      clearWarmingTimer(recording);
      setWarmingSec(rawSec);
      setPhase('warming');
      recording.warmingTimer = window.setInterval(() => {
        if (current.current !== recording || recording.closing || recording.serverReady) {
          clearWarmingTimer(recording);
          return;
        }
        setWarmingSec((prev) => (prev > 1 ? prev - 1 : 1));
      }, 1_000);
    });
    socket.on('ready', (data: Record<string, unknown>) => {
      if (current.current !== recording || recording.closing) return;
      if (data?.asrAvailable !== true) {
        const reasonText = (typeof data?.asrReason === 'string' && data.asrReason) || '本地语音引擎未就绪';
        setMissingRuntime(true);
        setAsrReason(reasonText);
        void message.warning(reasonText);
        stop({ flush: false });
        return;
      }
      if (data?.modelReady === false) return;
      recording.serverReady = true;
      tryEnterListening(recording);
    });
    socket.on('vad', (data: Record<string, unknown>) => {
      if (current.current === recording && !recording.closing) setSpeaking(data?.speaking === true);
    });
    socket.on('partial', (data: Record<string, unknown>) => {
      if (current.current !== recording || recording.closing) return;
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      if (text) latest.current.onText({ text, final: false });
    });
    socket.on('final', (data: Record<string, unknown>) => {
      if (current.current !== recording) return;
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      if (text) latest.current.onText({ text, final: true });
    });
    socket.on('voice_error', (data: Record<string, unknown>) => {
      if (current.current !== recording) return;
      if (typeof data?.message === 'string' && data.message.trim()) void message.warning(data.message.trim());
    });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current.current !== recording || recording.closing) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      recording.stream = stream;
      const audio = new AudioContext();
      recording.audio = audio;
      const processor = audio.createScriptProcessor(2048, 1, 1);
      recording.processor = processor;
      processor.onaudioprocess = ({ inputBuffer }) => {
        if (!socket.connected || recording.closing || recording.serverReady !== true) return;
        const pcm = resampleTo16k(inputBuffer.getChannelData(0), audio.sampleRate);
        socket.emit('audio', pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
      };
      audio.createMediaStreamSource(stream).connect(processor);
      processor.connect(audio.destination);
      recording.micReady = true;
      tryEnterListening(recording);
    } catch {
      if (current.current !== recording || recording.closing) return;
      stop({ flush: false });
      void message.warning('未能开启麦克风，请检查设备和权限');
    }
  }

  function stop({ flush }: { flush: boolean }): void {
    const recording = current.current;
    if (!recording) return;
    const { socket, processor, stream, audio } = recording;
    const shouldFlush = flush && recording.serverReady === true && socket.connected;
    if (!recording.closing) {
      recording.closing = true;
      clearWarmingTimer(recording);
      if (processor) { processor.onaudioprocess = null; processor.disconnect(); }
      stream?.getTracks().forEach((track) => track.stop());
      void audio?.close();
      setWarmingSec(0);
      setSpeaking(false);
      setPhase('idle');
    }
    if (shouldFlush) {
      socket.emit('flush', () => { if (current.current === recording) stop({ flush: false }); });
      window.setTimeout(() => { if (current.current === recording) stop({ flush: false }); }, 15_000);
    } else {
      current.current = null;
      socket.disconnect();
    }
  }

  return {
    listening: phase === 'listening', connecting: phase === 'connecting',
    warming: phase === 'warming', warmingSec,
    speaking, missingRuntime, asrReason, start, stop: () => stop({ flush: true }),
  };
}


// ======================================= Socket.IO 连接与采样率转换 =======================================

const TARGET_SAMPLE_RATE = 16_000;

function createVoiceSocket(botId: string): Socket {
  const { origin, path } = httpBase.resolveSocketIoEndpoint();
  const token = httpBase.getSavedAuthToken();
  const extraHeaders: Record<string, string> = { 'x-jimubots-ui': '1' };
  if (token) extraHeaders.authorization = `Bearer ${token}`;
  const query: Record<string, string> = { channel: 'voice', mode: 'dictate' };
  if (botId) query.botId = botId;
  return io(origin, {
    path, forceNew: true, transports: ['polling', 'websocket'], reconnection: false,
    extraHeaders, auth: token ? { token } : {}, query,
  });
}

function resampleTo16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === TARGET_SAMPLE_RATE || samples.length === 0) return samples;
  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(low + 1, samples.length - 1);
    const v0 = samples[low] ?? 0;
    const v1 = samples[high] ?? 0;
    out[i] = v0 + (v1 - v0) * (srcIdx - low);
  }
  return out;
}
