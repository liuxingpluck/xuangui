/**
 * 积木 AI 聊天框底部嵌入式实时语音输入组件（ComposerVoiceDock）：
 * 1. 固定嵌在底部输入框工具条，支持一键开启/暂停本地 sherpa-onnx 流式听写；
 * 2. 严格遵守「只增不删」铁律：识别文本持续流式追加到输入框草稿，绝不自动清空或删除用户说过的话；
 * 3. 导出：ComposerVoiceDock、ComposerVoiceDockProps。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx、web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';

//==========================================================
// 1. 常量与属性契约
//==========================================================

/** 本地流式 ASR 要求的目标采样率（16kHz 单声道）。 */
const TARGET_SAMPLE_RATE = 16_000;
/** ScriptProcessorNode 单次音频帧采集样本数。 */
const AUDIO_BUFFER_SIZE = 4096;
/** 停麦发送 flush 后等待尾句回传的延迟关连毫秒数。 */
const FLUSH_CLOSE_DELAY_MS = 180;

/** 底部语音输入组件属性契约。 */
export interface ComposerVoiceDockProps {
  readonly draft: string;                                /** 当前聊天输入框草稿内容 */
  readonly onChangeDraft: (nextText: string) => void;    /** 草稿更新回调（只增不删追加转写文本） */
  readonly botId: string;                                /** 当前选中机器人 ID */
  readonly disabled: boolean;                            /** 输入区是否处于禁用态 */
  readonly iconOnly?: boolean;                           /** 是否以极简纯图标形态渲染 */
}


//==========================================================
// 2. 听写流地址、重采样与草稿拼接纯函数
//==========================================================

/**
 * 构造纯流式听写模式（mode=dictate）的 WebSocket 地址。
 * @param botId 当前选中机器人 ID。
 * @returns 完整 ws:// 或 wss:// 流地址。
 */
function buildDictateWsUrl(botId: string): string {
  const customServer: unknown = Reflect.get(window, '__JIMUBOTS_SERVER__');
  let baseOrigin = window.location.origin;
  if (typeof customServer === 'string' && customServer.trim().startsWith('http')) {
    baseOrigin = customServer.trim().replace(/\/+$/u, '');
  }
  const wsOrigin = baseOrigin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:');
  const params = new URLSearchParams({ mode: 'dictate' });
  if (botId.length > 0) params.set('botId', botId);
  return `${wsOrigin}/api/voice/stream?${params.toString()}`;
}

/**
 * 将浏览器原始采样率的单声道 Float32 PCM 线性重采样为 16kHz。
 * @param samples 原始 Float32 PCM 帧。
 * @param sourceRate AudioContext 实际采样率。
 * @returns 16kHz 单声道 Float32Array。
 */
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

/**
 * 安全拼接既有草稿正文与新语音段（绝不吞字或覆盖既有内容）。
 * @param base 基础草稿文本。
 * @param addition 新识别片段。
 * @returns 拼合后的草稿全文。
 */
function joinDraftText(base: string, addition: string): string {
  const cleanAdd = addition.trim();
  if (cleanAdd.length === 0) return base;
  const trimmedBase = base.trimEnd();
  return trimmedBase.length === 0 ? cleanAdd : `${trimmedBase} ${cleanAdd}`;
}

//==========================================================
// 3. 嵌入式实时语音听写组件
//==========================================================

/**
 * 渲染固定在聊天框下方的语音输入开关与实时转写状态胶囊。
 * @param props 草稿、变更回调、当前机器人 ID 与禁用状态。
 * @returns 语音开关与状态提示 JSX 元素。
 */
export function ComposerVoiceDock(props: ComposerVoiceDockProps): react.JSX.Element {
  // 1. 听写连接状态、草稿基线快照与音频管线引用
  const { message: antdMsg } = antd.App.useApp();
  const [listening, setListening] = react.useState<boolean>(false);
  const [connecting, setConnecting] = react.useState<boolean>(false);
  const [statusHint, setStatusHint] = react.useState<string>('');

  const draftRef = react.useRef<string>(props.draft);
  const committedDraftRef = react.useRef<string>(props.draft);
  const livePartialRef = react.useRef<string>('');
  const lastWrittenByVoiceRef = react.useRef<string>(props.draft);
  const onChangeDraftRef = react.useRef(props.onChangeDraft);
  const wsRef = react.useRef<WebSocket | null>(null);
  const mediaStreamRef = react.useRef<MediaStream | null>(null);
  const audioCtxRef = react.useRef<AudioContext | null>(null);
  const processorRef = react.useRef<ScriptProcessorNode | null>(null);

  draftRef.current = props.draft;
  onChangeDraftRef.current = props.onChangeDraft;

  // 若用户在语音间隙手动编辑/清空/发送了输入框，同步基准草稿到最新用户文本
  if (props.draft !== lastWrittenByVoiceRef.current) {
    committedDraftRef.current = props.draft;
    livePartialRef.current = '';
    lastWrittenByVoiceRef.current = props.draft;
  }


  // 2. 草稿写入与停麦清理（断开音频节点、锁定未定词句并发送 flush）
  /** 将最新转写文本写入共享输入框草稿并刷新语音写入快照。 */
  const applyVoiceDraft = react.useCallback((nextText: string): void => {
    lastWrittenByVoiceRef.current = nextText;
    draftRef.current = nextText;
    onChangeDraftRef.current(nextText);
  }, []);

  /** 安全停麦并锁定当前已识别词句进草稿（绝不丢弃未定片段）。 */
  const stopDictation = react.useCallback((): void => {
    // 2.1 释放音频采集节点、上下文与麦克风轨道
    if (processorRef.current !== null) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (audioCtxRef.current !== null) {
      void audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current !== null) {
      for (const track of mediaStreamRef.current.getTracks()) track.stop();
      mediaStreamRef.current = null;
    }


    // 2.2 锁定当前未定型 partial 文本，再平滑 flush 并关闭 WebSocket
    if (livePartialRef.current.trim().length > 0) {
      const locked = joinDraftText(committedDraftRef.current, livePartialRef.current);
      committedDraftRef.current = locked;
      livePartialRef.current = '';
      applyVoiceDraft(locked);
    }
    const activeWs = wsRef.current;
    wsRef.current = null;
    if (activeWs !== null) {
      if (activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({ type: 'flush' }));
        window.setTimeout(() => activeWs.close(), FLUSH_CLOSE_DELAY_MS);
      } else {
        activeWs.close();
      }
    }
    setListening(false);
    setConnecting(false);
    setStatusHint('');
  }, [applyVoiceDraft]);

  react.useEffect(() => () => stopDictation(), [stopDictation]);


  // 3. 建立纯听写 WebSocket 通道并启动麦克风 PCM 推流
  /** 建立纯听写模式 WS 连接并将麦克风 PCM 流推至本地 ASR。 */
  const startDictation = async (): Promise<void> => {
    if (props.disabled || listening || connecting) return;
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      void antdMsg.warning('当前环境不支持麦克风采集，请直接打字或使用支持麦克风的浏览器');
      return;
    }
    committedDraftRef.current = draftRef.current;
    livePartialRef.current = '';
    lastWrittenByVoiceRef.current = draftRef.current;
    setConnecting(true);
    setStatusHint('连接语音引擎…');


    // 3.1 连接听写 WebSocket 并处理 ready / partial / final 推送帧
    const ws = new WebSocket(buildDictateWsUrl(props.botId));
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onmessage = (ev) => {
      let data: Record<string, unknown>;
      try { data = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
      const msgType = typeof data.type === 'string' ? data.type : '';
      if (msgType === 'ready' && data.asrAvailable !== true) {
        let reason = '本地语音引擎暂未就绪';
        if (typeof data.asrReason === 'string' && data.asrReason.length > 0) reason = data.asrReason;
        void antdMsg.warning(reason);
        stopDictation();
        return;
      }
      if (msgType === 'partial') {
        const partial = typeof data.text === 'string' ? data.text : '';
        livePartialRef.current = partial;
        applyVoiceDraft(joinDraftText(committedDraftRef.current, partial));
        return;
      }
      const finalSeg = typeof data.text === 'string' ? data.text : '';
      if (msgType === 'final' && finalSeg.trim().length > 0) {
        const nextBase = joinDraftText(committedDraftRef.current, finalSeg);
        committedDraftRef.current = nextBase;
        livePartialRef.current = '';
        applyVoiceDraft(nextBase);
      }
    };
    ws.onclose = () => {
      if (wsRef.current === ws) stopDictation();
    };


    // 3.2 请求麦克风授权并将重采样后的 16kHz PCM 二进制帧持续推送至服务端
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (wsRef.current !== ws) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      mediaStreamRef.current = stream;
      const audioCtx = new window.AudioContext();
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
      processorRef.current = processor;
      processor.onaudioprocess = (audioEvent) => {
        if (wsRef.current?.readyState !== WebSocket.OPEN) return;
        const pcm16k = resampleTo16k(audioEvent.inputBuffer.getChannelData(0), audioCtx.sampleRate);
        const copyBuf = new Float32Array(pcm16k.length);
        copyBuf.set(pcm16k);
        wsRef.current.send(copyBuf.buffer);
      };
      source.connect(processor);
      processor.connect(audioCtx.destination);
      setConnecting(false);
      setListening(true);
      setStatusHint('语音输入中…（仅您可删除）');
    } catch {
      stopDictation();
      void antdMsg.warning('未能开启麦克风权限');
    }
  };


  // 4. 派生按钮文案与样式，渲染语音开关按钮及收音态胶囊

  let btnLabel = connecting ? '连接中…' : '语音输入';
  let tooltipText = '开启实时语音输入（文字追加进输入框，绝不自动删除，最高撑高至内容区 30%）';
  if (listening) {
    btnLabel = '暂停语音';
    tooltipText = '点击暂停语音收音（已识别文字全部保留在输入框）';
  }
  const isCompactIcon = props.iconOnly === true;
  let btnCls = 'jb-composer-tool-btn jb-composer-voice-btn';
  if (isCompactIcon) btnCls = 'jb-composer-icon-btn jb-composer-voice-icon-btn';
  const handleToggle = (): void => {
    if (listening || connecting) stopDictation();
    else void startDictation();
  };

  return (
    <span className="jb-composer-voice-dock">
      <antd.Tooltip title={tooltipText}>
        <button
          type="button" className={btnCls} data-active={listening || connecting} disabled={props.disabled}
          aria-label={btnLabel} onClick={handleToggle}
        >
          {listening ? <antdIcons.AudioMutedOutlined /> : <antdIcons.AudioOutlined />}
          {!isCompactIcon && <span>{btnLabel}</span>}
        </button>
      </antd.Tooltip>
      {(listening || connecting) && statusHint.length > 0 && !isCompactIcon && (
        <span className="jb-composer-voice-pill" role="status">
          <span className="jb-composer-voice-pill__dot" aria-hidden="true" />
          <span>{statusHint}</span>
        </span>
      )}
    </span>
  );
}
