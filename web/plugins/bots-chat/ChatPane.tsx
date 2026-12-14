/**
 * 积木 AI 右侧主对话区与上下文顶栏组件（ChatPane）：
 * 1. 上下文顶栏（ChatContextBar + ToolsCatalogPopover）：机器人管理入口、工作区标签、工具清单与视图切换；
 * 2. 基于 react-virtuoso 虚拟滚动渲染连续聊天流，支持非阻塞并发连发与「原消息 ↔ 对应回复」双向滚跳闪烁高亮；
 * 3. 对话态叠加 6 卡位翼展画布层，画布态切换至 @xyflow/react 聚焦工作台（FocusStagePane）。
 */
import { AimOutlined, ArrowDownOutlined, MessageOutlined, SlidersOutlined, ToolOutlined } from '@ant-design/icons';
import { Alert, Popover, Segmented, Spin, Tag, Tooltip } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { Virtuoso, type Components, type VirtuosoHandle } from 'react-virtuoso';
import type * as apiClient from '../../core/ApiClient.ts';
import { useChatStore } from '../../flow.ts';
import { useI18n } from '../../i18n/I18nStore.ts';
import {
  ChatComposerPanel, mergeMessageWithAttachments, type MentionCandidateItem,
} from '../../shared/ChatComposerAttachments.tsx';
import { useBotStore } from '../../stores/BotStore.ts';
import { useMapStore } from '../../stores/MapStore.ts';
import { jumpToWorkspaceSessionTrace } from '../../stores/WorkspaceStore.ts';
import type { WorkspaceViewMode } from '../../types/DomainTypes.ts';
import type { ChatStreamEntry, QuotedMessageRef, ToolCatalogEntry, UploadedAttachment } from '../../types/Types.ts';
import { readExecutionMode, writeExecutionMode } from '../../utils/DomainUtils.ts';
import { ComposerVoiceDock } from '../voice/ComposerVoiceDock.tsx';
import { ExecutionModeToggle, MessageBubble, PendingApprovalCardsBar } from './ChatMessageParts.tsx';
import { resolveBotAvatarUrl } from './FocusStageHelpers.ts';
import {
  buildFocusedCardPromptPrefix, ChatWingCanvasLayer, FocusComposerPill, FocusStagePane, type FocusedCardRef,
} from './FocusStagePane.tsx';
import {
  buildQuotedMessagePrefix, extractQuotePreview, ReplyQuoteBar, useReplyJump,
} from './ReplyQuoteHelper.tsx';


// ======================================= 1. 常量、映射表与组件属性契约 =======================================

const OWNER_CN_MAP: Readonly<Record<string, string>> = {
  'builtin-tools': '内置工具', bots: '机器人会话', workspaces: '工作区',
  checklist: '工作清单', scheduler: '定时任务', decision: '思考网与知识库',
};
const SCOPE_CN_MAP: Readonly<Record<string, {
  readonly label: string; readonly tip: string; readonly color: string;
}>> = {
  front: { label: '前台', tip: '前台对话中可直接调用', color: 'cyan' },
  work: { label: '后台', tip: '后台并发工作子会话中可调用', color: 'blue' },
};

const ChatTimelineHead = (): JSX.Element => <div className="jb-messages-head" />;
const ChatTimelineFoot = (): JSX.Element => <div className="jb-messages-foot" />;
const VIRTUOSO_PARTS: Components<ChatStreamEntry> = { Header: ChatTimelineHead, Footer: ChatTimelineFoot };

export interface ChatPaneProps {
  readonly configOpen?: boolean;
  readonly onToggleConfig?: () => void;
}


// ======================================= 2. 上下文顶栏与已注册工具清单浮层子组件 =======================================

function ToolsCatalogPopover(props: { readonly tools: readonly ToolCatalogEntry[] }): JSX.Element {
  const content = useMemo(() => {
    const frontCount = props.tools.filter((i) => i.sessionKinds.includes('front')).length;
    const workCount = props.tools.filter((i) => i.sessionKinds.includes('work')).length;
    return (
      <div className="jb-tools-popover">
        <div className="jb-tools-popover__head">
          <span className="jb-tools-popover__title">已注册工具 ({String(props.tools.length)})</span>
          <span className="jb-tools-popover__stats">前台 {String(frontCount)} · 后台 {String(workCount)}</span>
        </div>
        {props.tools.length === 0 && <div className="jb-empty-hint">暂无已注册工具或尚未加载完成。</div>}
        {props.tools.length > 0 && (
          <div className="jb-tools-popover__list">
            {props.tools.map((tool) => {
              const ownerLabel = OWNER_CN_MAP[tool.owner] ?? tool.owner;
              return (
                <div key={tool.name} className="jb-tools-popover__item">
                  <div className="jb-tools-popover__item-top">
                    <span className="jb-tools-popover__name">{tool.name}</span>
                    <div className="jb-tools-popover__tags">
                      <Tooltip title={`由「${ownerLabel} (${tool.owner})」插件提供`}>
                        <Tag className="jb-tag-tight">{ownerLabel}</Tag>
                      </Tooltip>
                      {tool.sessionKinds.map((kind) => {
                        const s = SCOPE_CN_MAP[kind];
                        return (
                          <Tooltip key={kind} title={s?.tip ?? `作用域：${kind}`}>
                            <Tag color={s?.color ?? 'default'} className="jb-tag-tight">{s?.label ?? kind}</Tag>
                          </Tooltip>
                        );
                      })}
                    </div>
                  </div>
                  <div className="jb-tools-popover__desc">{tool.description}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }, [props.tools]);

  return (
    <Popover trigger="click" placement="bottomLeft" content={content}>
      <Tooltip title="查看当前已注册工具清单（归属插件与前台/后台可用范围）">
        <button type="button" className="jb-mono-chip jb-mono-chip--btn" aria-label="查看工具清单">
          <ToolOutlined /><span>工具 {String(props.tools.length)}</span>
        </button>
      </Tooltip>
    </Popover>
  );
}

function ChatContextBar(props: {
  readonly botId: string; readonly botName: string; readonly botAvatarUrl: string; readonly isGroup: boolean;
  readonly botWorkspace: string; readonly tools: readonly ToolCatalogEntry[];
  readonly runningCount: number; readonly workspaceView: WorkspaceViewMode;
  readonly topRightControls?: ReactNode; readonly configOpen: boolean;
  readonly onToggleConfig?: () => void;
  readonly onChangeView: (input: { readonly view: WorkspaceViewMode }) => void;
}): JSX.Element {
  const { t } = useI18n();
  let stateTagColor = props.botId.length > 0 ? 'success' : 'default';
  let stateTagText = t('common.ready');
  if (props.runningCount > 0) {
    stateTagColor = 'processing';
    stateTagText = `${t('health.running')} ${String(props.runningCount)}`;
  }
  const trimmedWs = props.botWorkspace.trim();
  const triggerTip = props.isGroup ? '点击管理群聊成员、Webhook 与代理设置' : '点击管理机器人配置与定时任务';
  let triggerAria = `管理 ${props.botName} 配置与定时任务`;
  if (props.isGroup) triggerAria = `管理群聊 ${props.botName} 成员与接入配置`;
  const activeSeg: 'chat' | 'focus' = props.workspaceView === 'focus' ? 'focus' : 'chat';

  return (
    <header className="jb-context-bar">
      <div className="jb-context-bar__bot">
        <Tooltip title={triggerTip}>
          <button type="button" className="jb-context-bar__bot-trigger" data-active={props.configOpen}
            disabled={props.botId.length === 0} aria-expanded={props.configOpen} aria-label={triggerAria}
            onClick={() => props.onToggleConfig?.()}>
            <span className="jb-context-bar__avatar" aria-hidden="true">
              <img className="jb-avatar-gif" src={props.botAvatarUrl} alt="" />
            </span>
            <span className="jb-context-bar__bot-name">{props.botName}</span>
            <SlidersOutlined className="jb-context-bar__trigger-icon" />
          </button>
        </Tooltip>
        {trimmedWs.length > 0 && trimmedWs !== 'default' && <span className="jb-mono-chip">{trimmedWs}</span>}
        <ToolsCatalogPopover tools={props.tools} />
      </div>
      <div className="jb-context-bar__switch">
        <Segmented size="small" value={activeSeg}
          options={[
            { label: t('common.chat'), value: 'chat', icon: <MessageOutlined /> },
            { label: t('common.canvas'), value: 'focus', icon: <AimOutlined /> },
          ]}
          onChange={(val) => { if (val === 'chat' || val === 'focus') props.onChangeView({ view: val }); }} />
      </div>
      <div className="jb-context-bar__meta">
        {props.topRightControls}<Tag color={stateTagColor} className="jb-tag-tight">{stateTagText}</Tag>
      </div>
    </header>
  );
}


// ======================================= 3. 主对话舞台组件（虚拟连续流 + 聚焦画布联动） =======================================

/** 渲染主对话舞台、上下文顶栏、Virtuoso 连续流、引用横幅与非阻塞底部输入框。 */
export function ChatPane(props: ChatPaneProps): JSX.Element {
  const [draft, setDraft] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<readonly UploadedAttachment[]>([]);
  const [quotedMsg, setQuotedMsg] = useState<QuotedMessageRef | null>(null);
  const [focusedCard, setFocusedCard] = useState<FocusedCardRef | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [executionMode, setExecutionMode] = useState<apiClient.ExecutionMode>(readExecutionMode);
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  const pendingScrollBottomRef = useRef(false);

  const { bots, groups, tools, selectedBotId } = useBotStore();
  const {
    activeBotId, typingMembersByBotId, timelineEntries, runningTurns,
    loadingMessages, highlightedSessionId, locateTick, errorMessage,
  } = useChatStore();
  const workspaceView = useMapStore((s) => s.workspaceView);

  const selectedBot = useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  const activeGroup = useMemo(() => groups.find((item) => item.id === selectedBotId), [groups, selectedBotId]);
  const botName = activeGroup?.name ?? selectedBot?.name ?? '默认助手';
  const botWorkspace = selectedBot?.workspace ?? 'default';

  const mentionCandidates = useMemo((): readonly MentionCandidateItem[] => {
    if (activeGroup !== undefined) {
      return activeGroup.members.filter((m) => m.enabled).map((m) => ({
        id: m.id, label: m.name, subtitle: m.mode === 'webhook' ? 'Webhook' : m.workerId,
      }));
    }
    return bots.filter((b) => b.id !== selectedBotId).map((b) => ({ id: b.id, label: b.name }));
  }, [activeGroup, bots, selectedBotId]);

  const runningCount = Object.keys(runningTurns).length;

  const visibleEntries = useMemo(() => timelineEntries.filter((item) => {
    if (item.role === 'toolResult') return false;
    if (item.role === 'assistant' && item.text.trim().length === 0
      && item.turnState !== 'failed' && item.turnState !== 'stopped') return false;
    return true;
  }), [timelineEntries]);

  const virtuosoKey = activeBotId || selectedBotId;
  const replyJump = useReplyJump({
    entries: visibleEntries, resetKey: `${virtuosoKey}::${selectedBotId}`,
    scrollToIndex: (index) => virtuosoRef.current?.scrollToIndex({ index, align: 'center', behavior: 'smooth' }),
  });
  const replyJumpMaps = replyJump.maps;
  const jumpHighlight = replyJump.highlight;

  const locateTargetIndex = useMemo(() => {
    if (highlightedSessionId.length === 0) return -1;
    const userIdx = visibleEntries.findIndex((i) => i.sessionId === highlightedSessionId && i.role === 'user');
    if (userIdx >= 0) return userIdx;
    return visibleEntries.findIndex((i) => i.sessionId === highlightedSessionId);
  }, [visibleEntries, highlightedSessionId]);

  useEffect(() => { setFocusedCard(null); }, [virtuosoKey, selectedBotId]);

  useEffect(() => {
    if (workspaceView !== 'chat' || locateTargetIndex < 0) return undefined;
    const id = window.requestAnimationFrame(() =>
      virtuosoRef.current?.scrollToIndex({ index: locateTargetIndex, align: 'center', behavior: 'smooth' }));
    return () => window.cancelAnimationFrame(id);
  }, [workspaceView, locateTick, locateTargetIndex]);

  useEffect(() => {
    if (!pendingScrollBottomRef.current || workspaceView !== 'chat' || visibleEntries.length === 0) return undefined;
    pendingScrollBottomRef.current = false;
    const id = window.requestAnimationFrame(() =>
      virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' }));
    return () => window.cancelAnimationFrame(id);
  }, [workspaceView, visibleEntries]);

  const handleJumpToOrigin = replyJump.jumpToOrigin;
  const handleJumpToReply = replyJump.jumpToReply;

  const handleSubmit = async (overrideText?: string): Promise<void> => {
    let clean: string;
    if (overrideText !== undefined) clean = overrideText.trim();
    else clean = mergeMessageWithAttachments({ text: draft, attachments: pendingAttachments });
    if (clean.length === 0 || selectedBotId.length === 0) return;
    let payload = clean;
    if (overrideText === undefined && quotedMsg !== null) {
      payload = `${buildQuotedMessagePrefix({ quote: quotedMsg })}${clean}`;
      setQuotedMsg(null);
    }
    if (focusedCard !== null) payload = `${buildFocusedCardPromptPrefix({ card: focusedCard })}${payload}`;
    if (overrideText === undefined) { setDraft(''); setPendingAttachments([]); }
    if (workspaceView === 'chat') pendingScrollBottomRef.current = true;
    await useChatStore.getState().sendMessage({
      botId: selectedBotId, botName, model: selectedBot?.model ?? '', executionMode, text: payload,
    });
  };

  const handleQuoteMessage = useCallback((quote: QuotedMessageRef): void => {
    const cleaned = extractQuotePreview({ rawText: quote.preview });
    if (cleaned.length === 0) return;
    replyJump.recordQuoteHint(cleaned, quote.id);
    setQuotedMsg({ id: quote.id, senderLabel: quote.senderLabel, preview: cleaned });
  }, [replyJump.recordQuoteHint]);

  let initialScrollTarget: { readonly index: number | 'LAST'; readonly align: 'center' | 'end' } = {
    index: 'LAST', align: 'end',
  };
  if (locateTargetIndex >= 0) initialScrollTarget = { index: locateTargetIndex, align: 'center' };
  const focusedCardId = focusedCard?.id ?? '';
  const activeTypers = typingMembersByBotId[selectedBotId] ?? [];
  let latestUserEntryId = '';
  for (let i = visibleEntries.length - 1; i >= 0; i -= 1) {
    if (visibleEntries[i]?.role === 'user') { latestUserEntryId = visibleEntries[i]?.id ?? ''; break; }
  }

  const chatMessagesAndComposerEl = (
    <div className="jb-chat-column">
      <div className="jb-messages-shell" aria-label="虚拟滚动消息区">
        {loadingMessages && (
          <div className="jb-messages-loading-pill" role="status">
            <Spin size="small" /><span>正在加载机器人连续对话记录…</span>
          </div>
        )}
        {visibleEntries.length > 0 && (
          <Virtuoso key={virtuosoKey} ref={virtuosoRef} className="jb-virtuoso-list" data={visibleEntries}
            components={VIRTUOSO_PARTS} computeItemKey={(_idx, item) => item.id}
            initialTopMostItemIndex={initialScrollTarget}
            followOutput={(isAtBottom) => (isAtBottom ? 'smooth' : false)}
            atBottomThreshold={48} atBottomStateChange={(isAtBottom) => setShowScrollBottom(!isAtBottom)}
            increaseViewportBy={600}
            itemContent={(_idx, item) => (
              <div className="jb-turn-vrow">
                <div className="jb-turn-vrow__inner">
                  <MessageBubble entry={item} botName={botName} isLogSelected={false}
                    isLocated={highlightedSessionId.length > 0 && item.sessionId === highlightedSessionId}
                    isJumpHighlighted={jumpHighlight.entryId === item.id && jumpHighlight.tick > 0}
                    hasOriginTarget={replyJumpMaps.originIdByReplyId.has(item.id)}
                    replyCount={replyJumpMaps.replyIdsByTargetId.get(item.id)?.length ?? 0}
                    activeTypers={activeTypers} isLatestUser={item.id === latestUserEntryId}
                    onQuote={handleQuoteMessage} onJumpToOrigin={() => handleJumpToOrigin(item.id)}
                    onJumpToReply={() => handleJumpToReply(item.id)}
                    onInspectLog={(args) => void jumpToWorkspaceSessionTrace({
                      sessionId: args.sessionId, fallbackWorkspaceId: botWorkspace, botId: selectedBotId,
                      model: item.sessionModel, viewMode: 'timeline',
                      isRunning: item.sessionId.length > 0 && runningTurns[item.sessionId] !== undefined,
                    })}
                    onStopSession={(args) => void useChatStore.getState().stopSessionById(args)} />
                </div>
              </div>
            )} />
        )}
        {showScrollBottom && timelineEntries.length > 0 && (
          <button type="button" className="jb-scroll-bottom-btn"
            onClick={() => virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' })}>
            <ArrowDownOutlined /><span>回到底部</span>
          </button>
        )}
      </div>

      {errorMessage.length > 0 && (
        <div className="jb-error-banner">
          <Alert type="error" showIcon message="对话执行提示" description={errorMessage} />
        </div>
      )}

      <footer className="jb-composer-wrap">
        <div className="jb-composer-wrap__inner">
          <PendingApprovalCardsBar botId={selectedBotId} runningCount={runningCount}
            onSwitchedToAuto={() => { setExecutionMode('auto'); writeExecutionMode({ mode: 'auto' }); }} />
          <FocusComposerPill card={focusedCard} onClear={() => setFocusedCard(null)} />
          <ChatComposerPanel compactBar botId={selectedBotId} mentionCandidates={mentionCandidates}
            draft={draft} onChangeDraft={setDraft} attachments={pendingAttachments}
            onChangeAttachments={setPendingAttachments} disabled={selectedBotId.length === 0}
            placeholder={`有什么想交给 ${botName}？输入 @ 可点名…`} ariaLabel="聊天消息输入框"
            topControls={<ReplyQuoteBar quote={quotedMsg} onClear={() => setQuotedMsg(null)} />}
            voiceSlot={<ComposerVoiceDock iconOnly draft={draft} onChangeDraft={setDraft}
              botId={selectedBotId} disabled={selectedBotId.length === 0} />}
            onSubmit={() => void handleSubmit()} />
        </div>
      </footer>
    </div>
  );

  return (
    <main className="jb-chat-stage" aria-label="主对话区域">
      <ChatContextBar botId={selectedBotId} botName={botName}
        botAvatarUrl={resolveBotAvatarUrl(selectedBot, activeGroup !== undefined)}
        isGroup={activeGroup !== undefined} botWorkspace={botWorkspace} tools={tools}
        runningCount={runningCount} workspaceView={workspaceView} configOpen={props.configOpen === true}
        onToggleConfig={props.onToggleConfig}
        onChangeView={(args) => useMapStore.getState().setWorkspaceView(args)}
        topRightControls={<ExecutionModeToggle mode={executionMode} disabled={selectedBotId.length === 0}
          onChange={({ mode }) => { setExecutionMode(mode); writeExecutionMode({ mode }); }} />} />
      {workspaceView === 'focus' && (
        <FocusStagePane botId={selectedBotId} botName={botName} focusedCardId={focusedCardId}
          chatPanelSlot={chatMessagesAndComposerEl} onSelectFocusedCard={setFocusedCard}
          onVoiceCommand={(spoken) => void handleSubmit(spoken)} />
      )}
      {workspaceView === 'chat' && (
        <div className="jb-chat-over-canvas">
          <ChatWingCanvasLayer botId={selectedBotId} focusedCardId={focusedCardId}
            onSelectFocusedCard={setFocusedCard} />
          {chatMessagesAndComposerEl}
        </div>
      )}
    </main>
  );
}
