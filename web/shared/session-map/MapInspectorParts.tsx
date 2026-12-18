/**
 * 积木 AI 会话地图与工作区共用节点头部与检查面板子部件。
 * 1. 核心组件：提供状态标签查表、`InspectorBotAttribution` 多 Bot 协作轨迹与 `SessionMetaHeader` 元信息头（含行内重命名）。
 * 2. 协作模块：工具配对与归属链解析统一委托 `web/utils/DomainUtils.ts`。
 * 3. 挂载方：`web/plugins/session-map/MapInspector.tsx`、`web/plugins/workspaces/WorkspaceSessionChatPane.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';
import * as thinkingEffortSelect from '../ThinkingEffortSelect.tsx';


// ======================================= 状态标签查表与组件属性契约 =======================================

const INSPECTOR_STATUS_MAP: Readonly<Record<types.SessionState, { readonly color: string; readonly label: string }>> = {
  idle: { color: 'default', label: '空闲' }, running: { color: 'processing', label: '运行中' },
  done: { color: 'success', label: '已完成' }, stopped: { color: 'warning', label: '已停止' },
  failed: { color: 'error', label: '失败' }, archived: { color: 'default', label: '已归档' },
};

interface SessionMetaHeaderProps {
  readonly node: mapTypes.SessionMapNode; readonly effectiveState: types.SessionState;
  readonly steps: number; readonly messageCount: number; readonly displayModel: string;
  readonly displayThinkingEffort?: types.ThinkingEffort; readonly sessionTitle?: string;
  readonly titleRowClassName?: string; readonly titleAction?: react.ReactNode;
  readonly inlineAttributionRow?: boolean; readonly workParentPrefix?: string;
  readonly onSelectNode: (input: { readonly sessionId: string }) => void;
  readonly onRenameTitle?: (input: { readonly sessionId: string; readonly nextTitle: string }) => Promise<void>;
}


// ======================================= 多 Bot 协作归属与会话元信息头部组件 =======================================

function InspectorBotAttribution(props: { readonly node: mapTypes.SessionMapNode }): react.JSX.Element | null {
  const attr = domainUtils.resolveBotAttribution({ node: props.node });
  if (attr.chain.length === 0) return null;
  if (!attr.isMulti) {
    return (
      <div className="jb-smap-inspector__bot-single">
        <span className="jb-smap-inspector__bot-key">归属 Bot</span>
        <antd.Tag className="jb-tag-tight">{attr.origin}</antd.Tag>
      </div>
    );
  }
  return (
    <div className="jb-smap-inspector__bot-trail">
      <div className="jb-smap-inspector__bot-row">
        <span className="jb-smap-inspector__bot-key">来源</span>
        <antd.Tag color="geekblue" className="jb-tag-tight">{attr.origin}</antd.Tag>
        <span className="jb-smap-inspector__bot-arrow">→</span>
        <span className="jb-smap-inspector__bot-key">当前</span>
        <antd.Tag color="cyan" className="jb-tag-tight">{attr.current}</antd.Tag>
      </div>
      <div className="jb-smap-inspector__bot-row">
        <span className="jb-smap-inspector__bot-key">协作轨迹</span>
        <span className="jb-smap-inspector__bot-chain">{attr.chain.join(' → ')}</span>
      </div>
    </div>
  );
}

/** 渲染会话地图检查面板与工作区多轮聊天区共用的节点元信息头部。 */
export function SessionMetaHeader(props: SessionMetaHeaderProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const { node } = props;
  const [editingTitle, setEditingTitle] = react.useState(false);
  const [titleDraft, setTitleDraft] = react.useState('');
  const [savingTitle, setSavingTitle] = react.useState(false);
  const renameLockRef = react.useRef<symbol | undefined>(undefined);

  react.useLayoutEffect(() => {
    setEditingTitle(false);
    setSavingTitle(false);
    setTitleDraft('');
    return () => { renameLockRef.current = undefined; };
  }, [node.id]);

  let shownTitle = props.sessionTitle?.trim() ?? '';
  if (!shownTitle && typeof node.title === 'string') shownTitle = node.title.trim();

  const handleStartEditTitle = (): void => {
    if (!props.onRenameTitle) return;
    setTitleDraft(shownTitle);
    setEditingTitle(true);
  };

  const handleCommitTitle = async (): Promise<void> => {
    if (!props.onRenameTitle || renameLockRef.current || !editingTitle) return;
    const cleanNext = titleDraft.trim();
    if (!cleanNext || cleanNext === shownTitle) { setEditingTitle(false); return; }
    const request = Symbol(node.id);
    renameLockRef.current = request;
    setSavingTitle(true);
    try { await props.onRenameTitle({ sessionId: node.id, nextTitle: cleanNext }); }
    finally {
      if (renameLockRef.current === request) {
        renameLockRef.current = undefined;
        setSavingTitle(false);
        setEditingTitle(false);
      }
    }
  };

  const statusMeta = INSPECTOR_STATUS_MAP[props.effectiveState] ?? INSPECTOR_STATUS_MAP.idle;
  const isWork = node.kind === 'work';
  let parentPrefix = '分叉自父节点';
  if (isWork) parentPrefix = props.workParentPrefix || '派生自父节点';
  const cleanModel = props.displayModel.trim();
  const timeInput = { updatedAt: node.updatedAt, createdAt: node.createdAt };
  const activityLabel = commonUtils.formatSessionActivityLabel(timeInput);
  const activityTooltip = commonUtils.formatSessionTimeTooltip(timeInput);
  const canRename = props.onRenameTitle !== undefined;
  const hasTitleBar = shownTitle.length > 0 || canRename;

  const attrAndParent = (
    <>
      <InspectorBotAttribution node={node} />
      {node.forkFromSessionId !== null && (
        <button type="button" className="jb-smap-inspector__parent-link" onClick={() => {
          if (node.forkFromSessionId !== null) props.onSelectNode({ sessionId: node.forkFromSessionId });
        }}>
          <antdIcons.ForkOutlined /><span>{parentPrefix} #{node.forkFromSessionId.slice(-6)}</span>
        </button>
      )}
    </>
  );

  return (
    <>
      {hasTitleBar && (
        <div className="jb-smap-inspector__session-bar">
          {!editingTitle && (
            <div className="jb-smap-inspector__session-left">
              <span className="jb-smap-inspector__session-title"
                title={canRename ? `${shownTitle}（双击可重命名）` : shownTitle}
                onDoubleClick={handleStartEditTitle}>{shownTitle}</span>
              {canRename && (
                <antd.Tooltip title="重命名会话标题">
                  <button type="button" className="jb-smap-inspector__edit-btn" aria-label="重命名会话标题"
                    onClick={handleStartEditTitle}><antdIcons.EditOutlined /></button>
                </antd.Tooltip>
              )}
            </div>
          )}
          {editingTitle && (
            <div className="jb-smap-inspector__session-left">
              <antd.Input size="small" autoFocus className="jb-smap-inspector__title-input" value={titleDraft}
                disabled={savingTitle} maxLength={120} placeholder="输入会话简短标题…"
                onChange={(ev) => setTitleDraft(ev.target.value)}
                onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) void handleCommitTitle(); }}
                onKeyDown={(ev) => { if (!ev.nativeEvent.isComposing && ev.key === 'Escape') setEditingTitle(false); }}
                onBlur={() => void handleCommitTitle()} />
            </div>
          )}
          {props.titleAction}
        </div>
      )}

      <div className={props.titleRowClassName || 'jb-smap-inspector__title-row'}>
        <div className="jb-smap-inspector__chips">
          <antd.Tag color={isWork ? 'gold' : 'cyan'} className="jb-tag-tight">
            {isWork ? '后台分支' : '前台主干'}
          </antd.Tag>
          <antd.Tag color={statusMeta.color} className="jb-tag-tight">{statusMeta.label}</antd.Tag>
          <button type="button" className="jb-mono-chip jb-mono-chip--btn" title="复制完整 20 位会话编号" onClick={() => {
            void commonUtils.copyTextSafe({ text: node.id }).then((ok) => {
              if (ok) void antdMsg.success('已复制 20 位会话 ID');
              else void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
            });
          }}>
            <span>{node.id}</span><antdIcons.CopyOutlined />
          </button>
        </div>
        {!hasTitleBar && props.titleAction}
      </div>

      <div className="jb-smap-inspector__meta">
        <span title={activityTooltip}>{activityLabel}</span>
        <span>·</span><span>{String(props.steps)} 步</span>
        <span>·</span><span>{String(props.messageCount)} 条消息</span>
        {cleanModel && (
          <>
            <span>·</span>
            <span className="jb-smap-inspector__model" title={`当前会话模型：${cleanModel}`}>{cleanModel}</span>
          </>
        )}
        {props.displayThinkingEffort !== undefined
          && domainUtils.isConcreteThinkingEffort({ effort: props.displayThinkingEffort }) && (
          <><span>·</span><thinkingEffortSelect.ThinkingEffortBadge effort={props.displayThinkingEffort} compact /></>
        )}
      </div>

      {props.inlineAttributionRow === true && <div className="jb-ws-chat-pane__attr-row">{attrAndParent}</div>}
      {props.inlineAttributionRow !== true && attrAndParent}
    </>
  );
}
