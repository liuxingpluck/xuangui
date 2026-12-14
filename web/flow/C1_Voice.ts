/** Web C1 · 全局语音、画布和输入框共用连接与麦克风。识别结果交回各入口决定用途。 */
import { App } from 'antd';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

interface VoiceOptions {
  botId: string; hotwords?: readonly string[];
  onText: (result: { text: string; final: boolean }) => void;
}
interface Recording {
  socket: WebSocket; stream?: MediaStream; audio?: AudioContext;
  processor?: ScriptProcessorNode; closing?: boolean;
}


// ======================================= 语音连接与当前页面 =======================================

/** 开麦、接收识别结果、停麦。换机器人或退出画面时立即丢弃旧连接的迟到消息。 */
export function useVoiceInput(options: VoiceOptions) {
  const { message } = App.useApp();
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'listening'>('idle');
  const [speaking, setSpeaking] = useState(false);
  const [missingRuntime, setMissingRuntime] = useState(false);
  const current = useRef<Recording | null>(null);
  const latest = useRef(options);
  latest.current = options;

  useLayoutEffect(() => () => stop({ flush: false }), [options.botId]);
  useEffect(() => {
    const socket = current.current?.socket;
    if (socket?.readyState === WebSocket.OPEN && options.hotwords) {
      socket.send(JSON.stringify({ type: 'context', botId: options.botId, hotwords: options.hotwords }));
    }
  }, [options.botId, options.hotwords]);

  async function start(): Promise<void> {
    if (current.current && !current.current.closing) return;
    if (!navigator.mediaDevices?.getUserMedia) { void message.warning('当前环境不支持麦克风采集'); return; }
    stop({ flush: false });
    setMissingRuntime(false);
    setPhase('connecting');
    let socket: WebSocket;
    try { socket = new WebSocket(buildDictateWsUrl(options.botId)); }
    catch { setPhase('idle'); void message.warning('无法连接离线语音服务'); return; }

    const recording: Recording = { socket };
    current.current = recording;
    socket.onopen = () => {
      const { botId, hotwords } = latest.current;
      if (hotwords) socket.send(JSON.stringify({ type: 'context', botId, hotwords }));
    };
    socket.onclose = () => { if (current.current === recording) stop({ flush: false }); };
    socket.onmessage = (event) => {
      if (current.current !== recording || typeof event.data !== 'string') return;
      let data: Record<string, unknown>;
      try { data = JSON.parse(event.data) as Record<string, unknown>; } catch { return; }
      if (!data || (recording.closing && data.type !== 'final')) return;
      if (data.type === 'ready' && data.asrAvailable !== true) {
        setMissingRuntime(true);
        void message.warning((typeof data.asrReason === 'string' && data.asrReason) || '离线语音引擎未就绪');
        stop({ flush: false });
      } else if (data.type === 'vad') {
        setSpeaking(data.speaking === true);
      } else if ((data.type === 'partial' || data.type === 'final') && typeof data.text === 'string') {
        const text = data.text.trim();
        if (text) latest.current.onText({ text, final: data.type === 'final' });
      }
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current.current !== recording || recording.closing) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      recording.stream = stream;
      const audio = new AudioContext();
      recording.audio = audio;
      const processor = audio.createScriptProcessor(4096, 1, 1);
      recording.processor = processor;
      processor.onaudioprocess = ({ inputBuffer }) => {
        if (socket.readyState !== WebSocket.OPEN || recording.closing) return;
        socket.send(resampleTo16k(inputBuffer.getChannelData(0), audio.sampleRate));
      };
      audio.createMediaStreamSource(stream).connect(processor);
      processor.connect(audio.destination);
      setPhase('listening');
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
    if (!recording.closing) {
      recording.closing = true;
      if (processor) { processor.onaudioprocess = null; processor.disconnect(); }
      stream?.getTracks().forEach((track) => track.stop());
      void audio?.close();
      setSpeaking(false);
      setPhase('idle');
    }
    if (flush && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'flush' }));
      window.setTimeout(() => { if (current.current === recording) stop({ flush: false }); }, 220);
    } else {
      current.current = null;
      if (socket.readyState <= WebSocket.OPEN) socket.close();
    }
  }

  return {
    listening: phase === 'listening', connecting: phase === 'connecting',
    speaking, missingRuntime, start, stop: () => stop({ flush: true }),
  };
}


// ======================================= 听写地址与采样率转换 =======================================

const TARGET_SAMPLE_RATE = 16_000;

function buildDictateWsUrl(botId: string): string {
  const customServer: unknown = Reflect.get(window, '__JIMUBOTS_SERVER__');
  let baseOrigin = window.location.origin;
  if (typeof customServer === 'string' && customServer.trim().startsWith('http')) {
    baseOrigin = customServer.trim().replace(/\/+$/u, '');
  }
  const wsOrigin = baseOrigin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:');
  const params = new URLSearchParams({ mode: 'dictate' });
  if (botId) params.set('botId', botId);
  return `${wsOrigin}/api/voice/stream?${params.toString()}`;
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
