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
import { useVoiceInput } from '../../flow.ts';

/** 底部语音输入组件属性契约。 */
export interface ComposerVoiceDockProps {
  readonly draft: string;                                /** 当前聊天输入框草稿内容 */
  readonly onChangeDraft: (nextText: string) => void;    /** 草稿更新回调（只增不删追加转写文本） */
  readonly botId: string;                                /** 当前选中机器人 ID */
  readonly disabled: boolean;                            /** 输入区是否处于禁用态 */
  readonly iconOnly?: boolean;                           /** 是否以极简纯图标形态渲染 */
}


// ======================================= 嵌入式实时语音听写组件 =======================================
/**
 * 渲染固定在聊天框下方的语音输入开关与实时转写状态胶囊。
 * @param props 草稿、变更回调、当前机器人 ID 与禁用状态。
 * @returns 语音开关与状态提示 JSX 元素。
 */
export function ComposerVoiceDock(props: ComposerVoiceDockProps): react.JSX.Element {
  // 临时文字替换本句，最终文字写入基准草稿。用户手动编辑后以输入框内容为准。
  const base = react.useRef(props.draft);
  const lastWritten = react.useRef(props.draft);
  if (props.draft !== lastWritten.current) {
    base.current = props.draft;
    lastWritten.current = props.draft;
  }
  const { listening, connecting, warming, warmingSec, start, stop } = useVoiceInput({
    botId: props.botId,
    onText: ({ text, final }) => {
      const draft = base.current.trimEnd();
      const next = draft ? draft + ' ' + text : text;
      if (final) base.current = next;
      lastWritten.current = next;
      props.onChangeDraft(next);
    },
  });
  const isWaiting = warming || connecting;
  const recording = listening || isWaiting;
  react.useEffect(() => {
    // 发出时停止采集，尾句仍通过原草稿回调落到提交后的输入区。
    if (props.disabled && recording) stop();
  }, [props.disabled, recording, stop]);
  const waitSec = warmingSec > 0 ? warmingSec : 1;
  let statusHint = '语音输入中…（仅您可删除）';
  if (warming) statusHint = `模型加载中，约 ${String(waitSec)}s 后自动亮起…`;
  else if (connecting) statusHint = '检测语音模型…';

  let btnLabel = '语音输入';
  let tooltipText = '开启实时语音输入（文字追加进输入框，绝不自动删除，最高撑高至内容区 30%）';
  if (listening) {
    btnLabel = '暂停语音';
    tooltipText = '点击暂停语音收音（已识别文字全部保留在输入框）';
  } else if (warming) {
    btnLabel = `加载中 ${String(waitSec)}s`;
    tooltipText = `语音模型加载中，约 ${String(waitSec)} 秒后自动亮起（再次点击可取消）`;
  } else if (connecting) {
    btnLabel = '加载中…';
    tooltipText = '正在检测语音模型并建立连接（再次点击可取消）';
  }
  const isCompactIcon = props.iconOnly === true;
  let btnCls = 'jb-composer-tool-btn jb-composer-voice-btn';
  if (isCompactIcon) btnCls = 'jb-composer-icon-btn jb-composer-voice-icon-btn';
  let btnIcon = <antdIcons.AudioOutlined />;
  if (listening) btnIcon = <antdIcons.AudioMutedOutlined />;
  else if (isWaiting) btnIcon = <antdIcons.LoadingOutlined spin />;
  const handleToggle = (): void => {
    if (listening || isWaiting) stop();
    else {
      base.current = props.draft;
      void start();
    }
  };

  return (
    <span className="jb-composer-voice-dock">
      <antd.Tooltip title={tooltipText}>
        <button
          type="button" className={btnCls} data-active={listening} data-warming={isWaiting}
          disabled={props.disabled && !recording}
          aria-label={btnLabel} onClick={handleToggle}
        >
          {btnIcon}
          {!isCompactIcon && <span>{btnLabel}</span>}
        </button>
      </antd.Tooltip>
      {(listening || isWaiting) && !isCompactIcon && (
        <span className="jb-composer-voice-pill" data-warming={isWaiting} role="status">
          <span className="jb-composer-voice-pill__dot" aria-hidden="true" />
          <span>{statusHint}</span>
        </span>
      )}
    </span>
  );
}
