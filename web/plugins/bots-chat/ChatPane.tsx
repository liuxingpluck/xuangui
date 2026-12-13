/**
 * 积木 AI 右侧主对话区与上下文顶栏组件（ChatPane）：
 * 1. 上下文顶栏（ChatContextBar + ToolsCatalogPopover）：机器人管理入口、工作区标签、工具清单与视图切换；
 * 2. 基于 react-virtuoso 虚拟滚动渲染连续聊天流，支持非阻塞并发连发与「原消息 ↔ 对应回复」双向滚跳闪烁高亮；
 * 3. 对话态叠加 6 卡位翼展画布层，画布态切换至 @xyflow/react 聚焦工作台（FocusStagePane）；
 * 4. 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as virtuoso from 'react-virtuoso';
import type * as apiClient from '../../core/ApiClient.ts';
import * as i18nStore from '../../i18n/I18nStore.ts';
import * as chatComposerAttachments from '../../shared/ChatComposerAttachments.tsx';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as workspaceJumpHelper from '../../stores/WorkspaceStore.ts';
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';
import * as composerVoiceDock from '../voice/ComposerVoiceDock.tsx';
import * as chatMsgParts from './ChatMessageParts.tsx';
import * as focusHelpers from './FocusStageHelpers.ts';
import * as focusStagePane from './FocusStagePane.tsx';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

//==========================================================
// 1. 常量、映射表与组件属性契约
//==========================================================

/** 滚跳定位到目标消息后闪烁高亮的持续时长（毫秒）。 */
const JUMP_HIGHLIGHT_DURATION_MS = 1_800;

/** 工具归属插件 ID 中文名映射表。 */
const OWNER_CN_MAP: Readonly<Record<string, string>> = {
  'builtin-tools': '内置工具', bots: '机器人会话', workspaces: '工作区', checklist: '工作清单',
  scheduler: '定时任务', decision: '思考网与知识库',
};
/** 工具会话作用域（前台/后台）中文标签、悬停提示与颜色映射表。 */
const SCOPE_CN_MAP: Readonly<Record<string, {
  readonly label: string; readonly tip: string; readonly color: string;
}>> = {
  front: { label: '前台', tip: '前台对话中可直接调用', color: 'cyan' },
  work: { label: '后台', tip: '后台并发工作子会话中可调用', color: 'blue' },
};

/** 虚拟列表顶部留白占位组件。 */
function ChatTimelineHead(): react.JSX.Element { return <div className="jb-messages-head" />; }
/** 虚拟列表底部留白占位组件。 */
function ChatTimelineFoot(): react.JSX.Element { return <div className="jb-messages-foot" />; }
/** react-virtuoso 复用插槽配置常量（模块级固定引用防止列表重挂）。 */
const CHAT_VIRTUOSO_PARTS: virtuoso.Components<types.ChatStreamEntry> = {
  Header: ChatTimelineHead, Footer: ChatTimelineFoot,
};

/** 主对话区组件属性契约。 */
export interface ChatPaneProps {
  readonly configOpen?: boolean;           /** 右侧机器人配置管理抽屉当前是否展开 */
  readonly onToggleConfig?: () => void;    /** 点击顶部机器人头像/名称切换配置抽屉显隐回调 */
}


//==========================================================
// 2. 上下文顶栏与已注册工具清单浮层子组件
//==========================================================

/** 渲染已注册工具统计按钮与展开清单卡片。 */
function ToolsCatalogPopover(props: { readonly tools: readonly types.ToolCatalogEntry[] }): react.JSX.Element {
  const content = react.useMemo(() => {
    const frontCount = props.tools.filter((i) => i.sessionKinds.includes('front')).length;
    const workCount = props.tools.filter((i) => i.sessionKinds.includes('work')).length;
    return (
      <div className="jb-tools-popover">
        <div className="jb-tools-popover__head">
          <span className="jb-tools-popover__title">已注册工具 ({String(props.tools.length)})</span>
          <span className="jb-tools-popover__stats">前台 {String(frontCount)} · 后台 {String(workCount)}</span></div>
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
                      <antd.Tooltip title={`由「${ownerLabel} (${tool.owner})」插件提供`}>
                        <antd.Tag className="jb-tag-tight">{ownerLabel}</antd.Tag></antd.Tooltip>
                      {tool.sessionKinds.map((kind) => {
                        const s = SCOPE_CN_MAP[kind];
                        return (
                          <antd.Tooltip key={kind} title={s?.tip ?? `作用域：${kind}`}>
                            <antd.Tag color={s?.color ?? 'default'} className="jb-tag-tight">
                              {s?.label ?? kind}
                            </antd.Tag></antd.Tooltip>);
                      })}</div></div>
                  <div className="jb-tools-popover__desc">{tool.description}</div></div>);
            })}</div>)}</div>);
  }, [props.tools]);

  return (
    <antd.Popover trigger="click" placement="bottomLeft" content={content}>
      <antd.Tooltip title="查看当前已注册工具清单（归属插件与前台/后台可用范围）">
        <button type="button" className="jb-mono-chip jb-mono-chip--btn" aria-label="查看工具清单">
          <antdIcons.ToolOutlined /><span>工具 {String(props.tools.length)}</span></button></antd.Tooltip>
    </antd.Popover>);
}

/** 渲染机器人上下文信息（工具清单 + 视图切换 + 简洁运行态徽章）顶栏。 */
function ChatContextBar(props: {
  readonly botId: string; readonly botName: string; readonly botAvatarUrl: string; readonly isGroup: boolean;
  readonly botWorkspace: string; readonly tools: readonly types.ToolCatalogEntry[];
  readonly runningCount: number; readonly workspaceView: mapTypes.WorkspaceViewMode;
  readonly topRightControls?: react.ReactNode; readonly configOpen: boolean;
  readonly onToggleConfig?: () => void;
  readonly onChangeView: (input: { readonly view: mapTypes.WorkspaceViewMode }) => void;
}): react.JSX.Element {
  const { t } = i18nStore.useI18n();
  let stateTagColor = props.botId.length > 0 ? 'success' : 'default';
  let stateTagText = t('common.ready');
  if (props.runningCount > 0) {
    stateTagColor = 'processing'; stateTagText = `${t('health.running')} ${String(props.runningCount)}`;
  }
  const trimmedWs = props.botWorkspace.trim();
  const triggerTip = props.isGroup ? '点击管理群聊成员、Webhook 与代理设置' : '点击管理机器人配置与定时任务';
  let triggerAria = `管理 ${props.botName} 配置与定时任务`;
  if (props.isGroup) triggerAria = `管理群聊 ${props.botName} 成员与接入配置`;
  let activeSeg: 'chat' | 'focus' = 'chat';
  if (props.workspaceView === 'focus' || props.workspaceView === 'map') activeSeg = 'focus';

  return (
    <header className="jb-context-bar">
      <div className="jb-context-bar__bot">
        <antd.Tooltip title={triggerTip}>
          <button
            type="button" className="jb-context-bar__bot-trigger" data-active={props.configOpen}
            disabled={props.botId.length === 0} aria-expanded={props.configOpen} aria-label={triggerAria}
            onClick={() => props.onToggleConfig?.()}
          >
            <span className="jb-context-bar__avatar" aria-hidden="true">
              <img className="jb-avatar-gif" src={props.botAvatarUrl} alt="" />
            </span>
            <span className="jb-context-bar__bot-name">{props.botName}</span>
            <antdIcons.SlidersOutlined className="jb-context-bar__trigger-icon" /></button></antd.Tooltip>
        {trimmedWs.length > 0 && trimmedWs !== 'default' && <span className="jb-mono-chip">{trimmedWs}</span>}
        <ToolsCatalogPopover tools={props.tools} /></div>
      <div className="jb-context-bar__switch">
        <antd.Segmented
          size="small" value={activeSeg}
          options={[
            { label: t('common.chat'), value: 'chat', icon: <antdIcons.MessageOutlined /> },
            { label: t('common.canvas'), value: 'focus', icon: <antdIcons.AimOutlined /> },
          ]}
          onChange={(val) => { if (val === 'chat' || val === 'focus') props.onChangeView({ view: val }); }} /></div>
      <div className="jb-context-bar__meta">
        {props.topRightControls}<antd.Tag color={stateTagColor} className="jb-tag-tight">{stateTagText}</antd.Tag>
      </div></header>);
}

//==========================================================
// 3. 主对话舞台组件（虚拟连续流 + 聚焦画布联动）
//==========================================================

/** 渲染主对话舞台、上下文顶栏、Virtuoso 连续流、引用横幅与非阻塞底部输入框。 */
export function ChatPane(props: ChatPaneProps): react.JSX.Element {
  // 1. 本地草稿、附件、引用、聚焦卡锁定与跳转定时器引用
  const [draft, setDraft] = react.useState<string>('');
  const [pendingAttachments, setPendingAttachments] = react.useState<readonly types.UploadedAttachment[]>([]);
  const [quotedMsg, setQuotedMsg] = react.useState<types.QuotedMessageRef | null>(null);
  const [focusedCard, setFocusedCard] = react.useState<focusStagePane.FocusedCardRef | null>(null);
  const [showScrollBottom, setShowScrollBottom] = react.useState<boolean>(false);
  const [executionMode, setExecutionMode] = react.useState<apiClient.ExecutionMode>(domainUtils.readExecutionMode);
  const [jumpHighlight, setJumpHighlight] = react.useState({ entryId: '', tick: 0 });
  const virtuosoRef = react.useRef<virtuoso.VirtuosoHandle | null>(null);
  const pendingScrollBottomRef = react.useRef<boolean>(false);
  const jumpHandlesRef = react.useRef<{ timer?: number; raf?: number }>({});
  const replyCycleCursorRef = react.useRef<Map<string, number>>(new Map());
  const quoteOriginHintRef = react.useRef<Map<string, string>>(new Map());


  // 2. 订阅机器人、聊天流与视图 Store，并派生提及候选、纯净消息流与双向跳转索引
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const groups = botStoreMod.useBotStore((s) => s.groups);
  const tools = botStoreMod.useBotStore((s) => s.tools);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  const activeBotId = chatStoreMod.useChatStore((s) => s.activeBotId);
  const typingMembersByBotId = chatStoreMod.useChatStore((s) => s.typingMembersByBotId);
  const timelineEntries = chatStoreMod.useChatStore((s) => s.timelineEntries);
  const runningTurns = chatStoreMod.useChatStore((s) => s.runningTurns);
  const loadingMessages = chatStoreMod.useChatStore((s) => s.loadingMessages);
  const highlightedSessionId = chatStoreMod.useChatStore((s) => s.highlightedSessionId);
  const locateTick = chatStoreMod.useChatStore((s) => s.locateTick);
  const errorMessage = chatStoreMod.useChatStore((s) => s.errorMessage);
  const workspaceView = mapStoreMod.useMapStore((s) => s.workspaceView);

  const selectedBot = react.useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  const activeGroup = react.useMemo(() => groups.find((item) => item.id === selectedBotId), [groups, selectedBotId]);
  const botName = activeGroup?.name ?? selectedBot?.name ?? '默认助手';
  const botWorkspace = selectedBot?.workspace ?? 'default';

  const mentionCandidates = react.useMemo((): readonly chatComposerAttachments.MentionCandidateItem[] => {
    if (activeGroup !== undefined) {
      return activeGroup.members.filter((m) => m.enabled).map((m) => ({
        id: m.id, label: m.name, subtitle: m.mode === 'webhook' ? 'Webhook' : m.workerId,
      }));
    }
    return bots.filter((b) => b.id !== selectedBotId).map((b) => ({ id: b.id, label: b.name }));
  }, [activeGroup, bots, selectedBotId]);

  const runningCount = Object.keys(runningTurns).length;

  // 机器人聊天模式极致纯净：过滤工具返回与纯工具调用中间气泡，仅保留用户消息、运行胶囊与 AI 正文结果
  const visibleEntries = react.useMemo(() => timelineEntries.filter((item) => {
    if (item.role === 'toolResult') return false;
    if (item.role === 'assistant' && item.text.trim().length === 0
      && item.turnState !== 'failed' && item.turnState !== 'stopped') return false;
    return true;
  }), [timelineEntries]);

  const replyJumpMaps = react.useMemo(() => quoteHelper.buildReplyJumpMaps({
    entries: visibleEntries, quoteOriginHintByPreview: quoteOriginHintRef.current,
  }), [visibleEntries]);

  const locateTargetIndex = react.useMemo(() => {
    if (highlightedSessionId.length === 0) return -1;
    const userIdx = visibleEntries.findIndex((i) => i.sessionId === highlightedSessionId && i.role === 'user');
    if (userIdx >= 0) return userIdx;
    return visibleEntries.findIndex((i) => i.sessionId === highlightedSessionId);
  }, [visibleEntries, highlightedSessionId]);


  // 3. 切 Bot 重置、会话定位滚动、双向滚跳高亮与非阻塞提交处理器

  const virtuosoKey = activeBotId || selectedBotId;
  const clearJumpTimers = (): void => {
    if (jumpHandlesRef.current.timer !== undefined) window.clearTimeout(jumpHandlesRef.current.timer);
    if (jumpHandlesRef.current.raf !== undefined) window.cancelAnimationFrame(jumpHandlesRef.current.raf);
    jumpHandlesRef.current = {};
  };
  react.useEffect(() => clearJumpTimers, []);

  react.useEffect(() => {
    replyCycleCursorRef.current.clear(); quoteOriginHintRef.current.clear(); clearJumpTimers();
    setJumpHighlight({ entryId: '', tick: 0 }); setFocusedCard(null);
  }, [virtuosoKey, selectedBotId]);

  react.useEffect(() => {
    if (workspaceView !== 'chat' || locateTargetIndex < 0) return undefined;
    const id = window.requestAnimationFrame(() =>
      virtuosoRef.current?.scrollToIndex({ index: locateTargetIndex, align: 'center', behavior: 'smooth' }));
    return () => window.cancelAnimationFrame(id);
  }, [workspaceView, locateTick, locateTargetIndex]);

  // 监听新发用户消息进入时间线后即刻触发平滑滚底（无需等待服务端返回）
  react.useEffect(() => {
    if (!pendingScrollBottomRef.current || workspaceView !== 'chat' || visibleEntries.length === 0) return undefined;
    pendingScrollBottomRef.current = false;
    const id = window.requestAnimationFrame(() =>
      virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' }));
    return () => window.cancelAnimationFrame(id);
  }, [workspaceView, visibleEntries]);

  /** 立即滚跳至指定流条目并触发 ~1.8 秒闪烁高亮。 */
  const triggerJumpToEntry = react.useCallback((targetEntryId: string): void => {
    const targetIdx = replyJumpMaps.indexByEntryId.get(targetEntryId);
    if (targetIdx === undefined || targetIdx < 0) return;
    virtuosoRef.current?.scrollToIndex({ index: targetIdx, align: 'center', behavior: 'smooth' });
    clearJumpTimers();
    setJumpHighlight((prev) => {
      if (prev.entryId !== targetEntryId) return { entryId: targetEntryId, tick: prev.tick + 1 };
      jumpHandlesRef.current.raf = window.requestAnimationFrame(() => {
        jumpHandlesRef.current.raf = undefined;
        setJumpHighlight((latest) => ({ entryId: targetEntryId, tick: latest.tick + 1 }));});
      return { entryId: '', tick: prev.tick };});
    jumpHandlesRef.current.timer = window.setTimeout(() => {
      jumpHandlesRef.current.timer = undefined; setJumpHighlight({ entryId: '', tick: 0 });
    }, JUMP_HIGHLIGHT_DURATION_MS);
  }, [replyJumpMaps]);

  const handleJumpToOrigin = react.useCallback((replyEntryId: string): void => {
    const originId = replyJumpMaps.originIdByReplyId.get(replyEntryId);
    if (originId !== undefined) triggerJumpToEntry(originId);
  }, [replyJumpMaps, triggerJumpToEntry]);

  const handleJumpToReply = react.useCallback((targetEntryId: string): void => {
    const replyIds = replyJumpMaps.replyIdsByTargetId.get(targetEntryId);
    if (replyIds === undefined || replyIds.length === 0) return;
    const prevCursor = replyCycleCursorRef.current.get(targetEntryId);
    const nextCursor = prevCursor !== undefined ? (prevCursor + 1) % replyIds.length : 0;
    replyCycleCursorRef.current.set(targetEntryId, nextCursor);
    if (replyIds[nextCursor] !== undefined) triggerJumpToEntry(replyIds[nextCursor]);
  }, [replyJumpMaps, triggerJumpToEntry]);

  /** 非阻塞提交输入消息（自动拼合附件 Markdown、合并引用前缀、立即清框并触发即时滚底）。 */
  const handleSubmit = async (overrideText?: string): Promise<void> => {
    let clean: string;
    if (overrideText !== undefined) clean = overrideText.trim();
    else clean = chatComposerAttachments.mergeMessageWithAttachments({ text: draft, attachments: pendingAttachments });
    if (clean.length === 0 || selectedBotId.length === 0) return;
    let payload = clean;
    if (overrideText === undefined && quotedMsg !== null) {
      payload = `${quoteHelper.buildQuotedMessagePrefix({ quote: quotedMsg })}${clean}`; setQuotedMsg(null);
    }
    if (focusedCard !== null) {
      payload = `${focusStagePane.buildFocusedCardPromptPrefix({ card: focusedCard })}${payload}`;
    }
    if (overrideText === undefined) { setDraft(''); setPendingAttachments([]); }
    if (workspaceView === 'chat') pendingScrollBottomRef.current = true;
    const createdId = await chatStoreMod.useChatStore.getState().sendMessage({
      botId: selectedBotId, botName, model: selectedBot?.model ?? '', executionMode, text: payload,
    });
    if (workspaceView === 'map') {
      const mapState = mapStoreMod.useMapStore.getState();
      if (createdId) mapState.selectNode({ sessionId: createdId });
      void mapState.loadMapSnapshot({ botId: selectedBotId, silent: true });
    }
  };

  /** 右键引用某条历史或刚发出的消息，并记录精确原消息 ID 提示。 */
  const handleQuoteMessage = react.useCallback((quote: types.QuotedMessageRef): void => {
    const cleaned = quoteHelper.extractQuotePreview({ rawText: quote.preview });
    if (cleaned.length === 0) return;
    quoteOriginHintRef.current.set(cleaned, quote.id);
    setQuotedMsg({ id: quote.id, senderLabel: quote.senderLabel, preview: cleaned });
  }, []);


  // 4. 组装虚拟消息列与底部输入栏，并按当前视图形态渲染对话态或聚焦画布态

  let initialScrollTarget: { readonly index: number | 'LAST'; readonly align: 'center' | 'end' } = {
    index: 'LAST', align: 'end', };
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
            <antd.Spin size="small" /><span>正在加载机器人连续对话记录…</span></div>)}
        {visibleEntries.length > 0 && (
          <virtuoso.Virtuoso
            key={virtuosoKey} ref={virtuosoRef} className="jb-virtuoso-list" data={visibleEntries}
            components={CHAT_VIRTUOSO_PARTS} computeItemKey={(_idx, item) => item.id}
            initialTopMostItemIndex={initialScrollTarget}
            followOutput={(isAtBottom) => (isAtBottom ? 'smooth' : false)}
            atBottomThreshold={48} atBottomStateChange={(isAtBottom) => setShowScrollBottom(!isAtBottom)}
            increaseViewportBy={600}
            itemContent={(_idx, item) => (
              <div className="jb-turn-vrow">
                <div className="jb-turn-vrow__inner">
                  <chatMsgParts.MessageBubble
                    entry={item} botName={botName} isLogSelected={false}
                    isLocated={highlightedSessionId.length > 0 && item.sessionId === highlightedSessionId}
                    isJumpHighlighted={jumpHighlight.entryId === item.id && jumpHighlight.tick > 0}
                    hasOriginTarget={replyJumpMaps.originIdByReplyId.has(item.id)}
                    replyCount={replyJumpMaps.replyIdsByTargetId.get(item.id)?.length ?? 0}
                    activeTypers={activeTypers} isLatestUser={item.id === latestUserEntryId}
                    onQuote={handleQuoteMessage} onJumpToOrigin={() => handleJumpToOrigin(item.id)}
                    onJumpToReply={() => handleJumpToReply(item.id)}
                    onInspectLog={(args) => void workspaceJumpHelper.jumpToWorkspaceSessionTrace({
                      sessionId: args.sessionId, fallbackWorkspaceId: botWorkspace, botId: selectedBotId,
                      model: item.sessionModel, viewMode: 'timeline',
                      isRunning: item.sessionId.length > 0 && runningTurns[item.sessionId] !== undefined, })}
                    onStopSession={(args) => void chatStoreMod.useChatStore.getState().stopSessionById(args)} />
                </div></div>)} />)}
        {showScrollBottom && timelineEntries.length > 0 && (
          <button
            type="button" className="jb-scroll-bottom-btn"
            onClick={() => virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' })}
          ><antdIcons.ArrowDownOutlined /><span>回到底部</span></button>)}</div>

      {errorMessage.length > 0 && (
        <div className="jb-error-banner">
          <antd.Alert type="error" showIcon message="对话执行提示" description={errorMessage} /></div>)}

      <footer className="jb-composer-wrap">
        <div className="jb-composer-wrap__inner">
          <chatMsgParts.PendingApprovalCardsBar
            botId={selectedBotId} runningCount={runningCount}
            onSwitchedToAuto={() => { setExecutionMode('auto'); domainUtils.writeExecutionMode({ mode: 'auto' }); }} />
          <focusStagePane.FocusComposerPill card={focusedCard} onClear={() => setFocusedCard(null)} />
          <chatComposerAttachments.ChatComposerPanel
            compactBar botId={selectedBotId} mentionCandidates={mentionCandidates}
            draft={draft} onChangeDraft={setDraft} attachments={pendingAttachments}
            onChangeAttachments={setPendingAttachments} disabled={selectedBotId.length === 0}
            placeholder={`有什么想交给 ${botName}？输入 @ 可点名…`} ariaLabel="聊天消息输入框"
            topControls={<quoteHelper.ReplyQuoteBar quote={quotedMsg} onClear={() => setQuotedMsg(null)} />}
            voiceSlot={<composerVoiceDock.ComposerVoiceDock
              iconOnly draft={draft} onChangeDraft={setDraft} botId={selectedBotId}
              disabled={selectedBotId.length === 0} />}
            onSubmit={() => void handleSubmit()} /></div></footer></div>);

  return (
    <main className="jb-chat-stage" aria-label="主对话区域">
      <ChatContextBar
        botId={selectedBotId} botName={botName}
        botAvatarUrl={focusHelpers.resolveBotAvatarUrl(selectedBot, activeGroup !== undefined)}
        isGroup={activeGroup !== undefined}
        botWorkspace={botWorkspace} tools={tools} runningCount={runningCount}
        workspaceView={workspaceView} configOpen={props.configOpen === true}
        onToggleConfig={props.onToggleConfig}
        onChangeView={(args) => mapStoreMod.useMapStore.getState().setWorkspaceView(args)}
        topRightControls={<chatMsgParts.ExecutionModeToggle
          mode={executionMode} disabled={selectedBotId.length === 0}
          onChange={({ mode }) => { setExecutionMode(mode); domainUtils.writeExecutionMode({ mode }); }} />} />
      {(workspaceView === 'focus' || workspaceView === 'map') && (
        <focusStagePane.FocusStagePane
          botId={selectedBotId} botName={botName} focusedCardId={focusedCardId}
          chatPanelSlot={chatMessagesAndComposerEl} onSelectFocusedCard={setFocusedCard}
          onVoiceCommand={(spoken) => void handleSubmit(spoken)} />)}
      {workspaceView === 'chat' && (
        <div className="jb-chat-over-canvas">
          <focusStagePane.ChatWingCanvasLayer
            botId={selectedBotId} focusedCardId={focusedCardId} onSelectFocusedCard={setFocusedCard} />
          {chatMessagesAndComposerEl}</div>)}</main>);
}
