/**
 * 积木 AI 会话地图与工作区共用节点头部与检查面板子部件。
 * 1. 核心组件：提供状态标签查表、`InspectorBotAttribution` 多 Bot 协作轨迹、`SessionMetaHeader` 元信息头（含行内重命名）与只读问答正文 `InspectorReadView`。
 * 2. 协作模块：工具配对与归属链解析统一委托 `web/utils/DomainUtils.ts`，正文渲染复用 `MarkdownBody.tsx`。
 * 3. 挂载方：`web/plugins/session-map/MapInspector.tsx`、`web/plugins/workspaces/WorkspaceSessionChatPane.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';
import * as chatTurnCards from '../ChatTurnCards.tsx';
import * as markdownBody from '../MarkdownBody.tsx';
import * as thinkingEffortSelect from '../ThinkingEffortSelect.tsx';

//==========================================================
// 状态标签查表与组件属性契约
//==========================================================

/** 状态对应的 Ant Design Tag 颜色与中文标签查表。 */
export const INSPECTOR_STATUS_MAP: Readonly<Record<types.SessionState, {
  readonly color: string; /** Tag 主题色彩名称 */
  readonly label: string; /** 状态中文标签文案 */
}>> = {
  idle: { color: 'default', label: '空闲' },
  running: { color: 'processing', label: '运行中' },
  done: { color: 'success', label: '已完成' },
  stopped: { color: 'warning', label: '已停止' },
  failed: { color: 'error', label: '失败' },
  archived: { color: 'default', label: '已归档' },
};

/** 多 Bot 归属展示组件属性。 */
export interface InspectorBotAttributionProps {
  readonly node: mapTypes.SessionMapNode; /** 当前选中的会话地图节点摘要 */
}

/** 共用会话节点元信息头部组件属性。 */
export interface SessionMetaHeaderProps {
  readonly node: mapTypes.SessionMapNode;          /** 当前选中的会话地图节点摘要 */
  readonly effectiveState: types.SessionState;     /** 当前实时生效的会话状态 */
  readonly steps: number;                          /** 展示步数计数 */
  readonly messageCount: number;                   /** 展示消息条数计数 */
  readonly displayModel: string;                   /** 展示的执行模型标识 */
  readonly displayThinkingEffort?: types.ThinkingEffort; /** 可选当前会话思考强度档位 */
  readonly sessionTitle?: string;                  /** 可选展示的会话简短标题 */
  readonly titleRowClassName?: string;             /** 可选标题行外层自定义类名 */
  readonly titleAction?: react.ReactNode;          /** 可选标题行右侧动作区 */
  readonly inlineAttributionRow?: boolean;         /** 是否将多 Bot 归属与父节点链接同排包裹 */
  readonly workParentPrefix?: string;              /** 后台工作分支父节点链接文案前缀 */
  readonly onSelectNode: (input: {
    readonly sessionId: string; /** 目标 20 位父会话编号 */
  }) => void;                                      /** 切换选中指定父节点会话回调 */
  readonly onRenameTitle?: (input: {
    readonly sessionId: string; /** 目标 20 位会话编号 */
    readonly nextTitle: string; /** 修改后的简短标题文本 */
  }) => Promise<void>;                             /** 可选行内标题重命名保存回调 */
}

/** 检查面板正文滚动区域组件属性。 */
export interface InspectorReadViewProps {
  readonly node: mapTypes.SessionMapNode;         /** 当前选中节点摘要 */
  readonly detail: types.SessionDetail | undefined; /** 懒加载完整详情 */
  readonly loadingDetail: boolean;                /** 是否正在懒加载正文 */
}

//==========================================================
// 多 Bot 协作归属与会话元信息头部组件
//==========================================================

/**
 * 渲染选中会话的多 Bot 归属与协作轨迹（单 Bot 时简洁，多 Bot 时展示来源、当前与历史链条）。
 * @param props 选中节点摘要。
 * @returns 多 Bot 归属区域 JSX 元素或空。
 */
export function InspectorBotAttribution(props: InspectorBotAttributionProps): react.JSX.Element | null {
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

/**
 * 渲染会话地图检查面板与工作区多轮聊天区共用的节点元信息头部。
 * @param props 节点元数据、实时状态计数与父节点跳转回调属性。
 * @returns 节点元信息头部内容片段 JSX 元素。
 */
export function SessionMetaHeader(props: SessionMetaHeaderProps): react.JSX.Element {
  // 1. 维护行内标题编辑草稿、保存锁定状态及切换会话时的自动重置
  const { message: antdMsg } = antd.App.useApp();
  const { node } = props;
  const [editingTitle, setEditingTitle] = react.useState<boolean>(false);
  const [titleDraft, setTitleDraft] = react.useState<string>('');
  const [savingTitle, setSavingTitle] = react.useState<boolean>(false);
  const renameLockRef = react.useRef<boolean>(false);

  react.useEffect(() => {
    setEditingTitle(false);
    setTitleDraft('');
    renameLockRef.current = false;
  }, [node.id]);

  let shownTitle = props.sessionTitle?.trim() ?? '';
  if (shownTitle.length === 0 && typeof node.title === 'string') shownTitle = node.title.trim();

  /** 启动行内标题编辑。 */
  const handleStartEditTitle = (): void => {
    if (props.onRenameTitle === undefined) return;
    setTitleDraft(shownTitle);
    setEditingTitle(true);
  };

  /** 提交行内标题保存并退出编辑态。 */
  const handleCommitTitle = async (): Promise<void> => {
    if (props.onRenameTitle === undefined || renameLockRef.current || !editingTitle) return;
    const cleanNext = titleDraft.trim();
    if (cleanNext.length === 0 || cleanNext === shownTitle) {
      setEditingTitle(false);
      return;
    }
    renameLockRef.current = true;
    setSavingTitle(true);
    try {
      await props.onRenameTitle({ sessionId: node.id, nextTitle: cleanNext });
    } finally {
      renameLockRef.current = false;
      setSavingTitle(false);
      setEditingTitle(false);
    }
  };


  // 2. 派生状态标签、活跃时间文案与多 Bot 归属 + 父节点分叉跳转块
  const statusMeta = INSPECTOR_STATUS_MAP[props.effectiveState] ?? INSPECTOR_STATUS_MAP.idle;
  const isWork = node.kind === 'work';
  const parentPrefix = isWork ? (props.workParentPrefix || '派生自父节点') : '分叉自父节点';
  const titleRowClass = props.titleRowClassName || 'jb-smap-inspector__title-row';
  const cleanModel = props.displayModel.trim();
  const activityLabel = commonUtils.formatSessionActivityLabel({
    updatedAt: node.updatedAt, createdAt: node.createdAt,
  });
  const activityTooltip = commonUtils.formatSessionTimeTooltip({
    updatedAt: node.updatedAt, createdAt: node.createdAt,
  });
  const canRename = props.onRenameTitle !== undefined;
  const hasTitleBar = shownTitle.length > 0 || canRename;

  const attrAndParent = (
    <>
      <InspectorBotAttribution node={node} />
      {node.forkFromSessionId !== null && (
        <button
          type="button" className="jb-smap-inspector__parent-link"
          onClick={() => {
            if (node.forkFromSessionId !== null) props.onSelectNode({ sessionId: node.forkFromSessionId });
          }}
        >
          <antdIcons.ForkOutlined />
          <span>{parentPrefix} #{node.forkFromSessionId.slice(-6)}</span>
        </button>
      )}
    </>
  );


  // 3. 渲染标题行、状态徽章/ID 复制条、统计元信息行与归属协作行
  return (
    <>
      {hasTitleBar && (
        <div className="jb-smap-inspector__session-bar">
          {!editingTitle && (
            <div className="jb-smap-inspector__session-left">
              <span
                className="jb-smap-inspector__session-title"
                title={canRename ? `${shownTitle}（双击可重命名）` : shownTitle}
                onDoubleClick={handleStartEditTitle}
              >
                {shownTitle}
              </span>
              {canRename && (
                <antd.Tooltip title="重命名会话标题">
                  <button
                    type="button" className="jb-smap-inspector__edit-btn" aria-label="重命名会话标题"
                    onClick={handleStartEditTitle}
                  >
                    <antdIcons.EditOutlined />
                  </button>
                </antd.Tooltip>
              )}
            </div>
          )}
          {editingTitle && (
            <div className="jb-smap-inspector__session-left">
              <antd.Input
                size="small" autoFocus className="jb-smap-inspector__title-input" value={titleDraft}
                disabled={savingTitle} maxLength={120} placeholder="输入会话简短标题…"
                onChange={(ev) => setTitleDraft(ev.target.value)} onPressEnter={() => void handleCommitTitle()}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape') setEditingTitle(false);
                }}
                onBlur={() => void handleCommitTitle()}
              />
            </div>
          )}
          {props.titleAction}
        </div>
      )}

      <div className={titleRowClass}>
        <div className="jb-smap-inspector__chips">
          <antd.Tag color={isWork ? 'gold' : 'cyan'} className="jb-tag-tight">
            {isWork ? '后台分支' : '前台主干'}
          </antd.Tag>
          <antd.Tag color={statusMeta.color} className="jb-tag-tight">{statusMeta.label}</antd.Tag>
          <button
            type="button" className="jb-mono-chip jb-mono-chip--btn" title="复制完整 20 位会话编号"
            onClick={() => {
              void commonUtils.copyTextSafe({ text: node.id }).then((copied) => {
                if (copied) void antdMsg.success('已复制 20 位会话 ID');
                else void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
              });
            }}
          >
            <span>{node.id}</span>
            <antdIcons.CopyOutlined />
          </button>
        </div>
        {!hasTitleBar && props.titleAction}
      </div>

      <div className="jb-smap-inspector__meta">
        <span title={activityTooltip}>{activityLabel}</span>
        <span>·</span>
        <span>{String(props.steps)} 步</span>
        <span>·</span>
        <span>{String(props.messageCount)} 条消息</span>
        {cleanModel.length > 0 && (
          <>
            <span>·</span>
            <span className="jb-smap-inspector__model" title={`当前会话模型：${cleanModel}`}>{cleanModel}</span>
          </>
        )}
        {props.displayThinkingEffort !== undefined
          && domainUtils.isConcreteThinkingEffort({ effort: props.displayThinkingEffort }) && (
          <>
            <span>·</span>
            <thinkingEffortSelect.ThinkingEffortBadge effort={props.displayThinkingEffort} compact />
          </>
        )}
      </div>

      {props.inlineAttributionRow === true && <div className="jb-ws-chat-pane__attr-row">{attrAndParent}</div>}
      {props.inlineAttributionRow !== true && attrAndParent}
    </>
  );
}

//==========================================================
// 只读问答正文与配对工具展示组件（InspectorReadView）
//==========================================================

/**
 * 渲染机器人会话地图检查面板中的用户指令、助手 Markdown 回复与可展开工具执行列表。
 * @param props 正文展示所需属性。
 * @returns 正文区域 JSX 元素。
 */
export function InspectorReadView(props: InspectorReadViewProps): react.JSX.Element {
  // 1. 从懒加载 transcript 提取首条用户指令、末条助手回复及配对工具执行清单，并回退节点预览摘要
  const { detail, node } = props;
  const transcript = detail?.transcript ?? [];
  let promptText = '';
  let replyText = '';
  for (const msg of transcript) {
    if (msg.role === 'user' && promptText.length === 0 && msg.text.trim().length > 0) promptText = msg.text;
    if (msg.role === 'assistant' && msg.text.trim().length > 0) replyText = msg.text;
  }
  if (replyText.length === 0 && detail !== undefined && detail.reply.trim().length > 0) replyText = detail.reply;
  const toolItems = detail !== undefined ? domainUtils.collectTranscriptPairedTools({ transcript }) : [];
  if (promptText.length === 0) promptText = node.promptPreview;
  if (replyText.length === 0) replyText = node.replyPreview;


  // 2. 分区渲染用户指令、助手回复与可折叠工具调用列表
  return (
    <div className="jb-smap-inspector__body">
      <section className="jb-smap-inspector__block">
        <div className="jb-smap-inspector__label">用户指令</div>
        <div className="jb-smap-inspector__prompt">
          {promptText.length > 0 && <markdownBody.MarkdownBody markdownText={promptText} />}
          {promptText.length === 0 && <span className="jb-smap-inspector__muted">（无用户提问文本）</span>}
        </div>
      </section>

      <section className="jb-smap-inspector__block">
        <div className="jb-smap-inspector__label">
          <span>助手回复</span>
          {props.loadingDetail && <antd.Spin size="small" />}
        </div>
        <div className="jb-smap-inspector__reply">
          {replyText.length > 0 && <markdownBody.MarkdownBody markdownText={replyText} />}
          {replyText.length === 0 && (
            <span className="jb-smap-inspector__muted">
              {node.state === 'running' ? '模型正在并发推理中…' : '暂无文本回复'}
            </span>
          )}
        </div>
      </section>

      {toolItems.length > 0 && (
        <section className="jb-smap-inspector__block">
          <div className="jb-smap-inspector__label">工具调用（{String(toolItems.length)} · 点击展开入参与结果）</div>
          <div className="jb-smap-inspector__tools">
            <chatTurnCards.ToolExecutionList tools={toolItems} compact />
          </div>
        </section>
      )}
    </div>
  );
}
