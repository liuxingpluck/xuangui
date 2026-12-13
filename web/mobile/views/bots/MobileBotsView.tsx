/**
 * 积木 AI 独立手机端「机器人」全屏对话主视图组件（`MobileBotsView`）。
 * 1. 上下文顶栏：点击 Bot 胶囊唤起切换抽屉，点击模型胶囊切换覆盖模型，齿轮按钮打开全屏管理抽屉。
 * 2. 虚拟聊天流：基于 `react-virtuoso` 展示用户气泡、纯净助手回复、内嵌画布、双向引用跳转与 32px 并发运行胶囊。
 * 3. 触控操作表：支持长按气泡或点击更多唤起底部快捷菜单（引用回复 / 复制全文 / 直达 5 层执行轨迹）。
 * 4. 挂载方：`web/mobile/App.tsx`，协同 `BotStore`、`ChatStore`、`MobileBotAdminDrawer`。
 */
import * as I from '@ant-design/icons';
import { Alert, App as AntdApp, Input, Tag } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { Virtuoso, type Components, type VirtuosoHandle } from 'react-virtuoso';
import {
  buildQuotedMessagePrefix, buildReplyJumpMaps, extractQuotePreview, ReplyOriginQuoteLine, ReplyQuoteBar,
  splitUserQuoteHeader,
} from '../../../plugins/bots-chat/ReplyQuoteHelper.tsx';
import { AssistantTurnCard, RunningStatusTurnCard, UserTurnCard } from '../../../shared/ChatTurnCards.tsx';
import { useBotStore } from '../../../stores/BotStore.ts';
import { switchActiveBot, useChatStore } from '../../../stores/ChatStore.ts';
import type { ChatStreamEntry, QuotedMessageRef } from '../../../types/Types.ts';
import { formatClockTime, formatCompactModelName } from '../../../utils/CommonUtils.ts';
import { buildModelSelectOptions } from '../../../utils/DomainUtils.ts';
import {
  composeMessageWithAttachments, copyWithToast, getAvatarChar, jumpToWorkspaceSessionTrace, mkAction,
  MobileActionSheet, MobileBottomSheet, MobileCenterSpin, MobileComposerInput, MobileIconBtn,
  MobileRunningActions, onEv, useComposerAttachments, type MobileActionSheetItem,
} from '../../shared/MobileSharedParts.tsx';
import { MobileBotAdminDrawer } from './MobileBotAdminDrawer.tsx';

//==========================================================
// 常量配置、选择器行与单条流气泡子组件
//==========================================================

/** 原消息/回复跳转定位闪烁高亮时长、欢迎区示例指令与虚拟列表头尾占位。 */
const JUMP_HIGHLIGHT_MS = 1_800;
const SAMPLE_PROMPTS: readonly string[] = [
  '帮我用思维导图梳理当前工作区目标与关键步骤', '总结我目前未完成的工作清单优先级',
];
const MOBILE_CHAT_PARTS: Components<ChatStreamEntry> = {
  Header: () => <div className="jb-m-messages-head" />, Footer: () => <div className="jb-m-messages-foot" />,
};

/** 消息快捷操作目标载荷（用于弹出底部操作表）。 */
interface MsgActionTarget {
  /** 消息流条目唯一标识 */
  readonly entryId: string;
  /** 发送方展示名称 */
  readonly senderLabel: string;
  /** 引用回复时展示的摘要正文 */
  readonly quoteBody: string;
  /** 复制整条消息时使用的纯文本内容 */
  readonly copyText: string;
  /** 关联的 20 位会话编号 */
  readonly sessionId: string;
  /** 关联会话使用的模型标识 */
  readonly model: string;
  /** 关联会话当前是否处于运行态 */
  readonly isRunning: boolean;
}

/** 渲染底部选择器通用单行触控按钮（供机器人切换与模型切换共用）。 */
function renderPickerRow(p: {
  readonly key: string; readonly active: boolean; readonly title: string; readonly sub: string;
  readonly avatar?: string; readonly badge?: ReactNode; readonly onClick: () => void;
}): JSX.Element {
  const cls = p.active ? 'jb-m-picker-row is-active' : 'jb-m-picker-row';
  return (
    <button key={p.key} type="button" className={cls} onClick={p.onClick}>
      {p.avatar && <span className="jb-m-picker-row__avatar" aria-hidden="true">{p.avatar}</span>}
      <span className="jb-m-picker-row__main">
        <span className="jb-m-picker-row__title-row">
          <span className="jb-m-picker-row__title">{p.title}</span>{p.badge}</span>
        <span className="jb-m-picker-row__sub">{p.sub}</span></span>
      {p.active && <I.CheckOutlined className="jb-m-picker-row__check" />}
    </button>
  );
}

/** 渲染手机端单条虚拟流消息（用户气泡 / 32px 运行胶囊 / 纯净助手回复）。 */
function MobileMessageBubble(p: {
  readonly entry: ChatStreamEntry; readonly botName: string; readonly highlighted: boolean;
  readonly hasOrigin: boolean; readonly replyCount: number; readonly onOrigin: () => void;
  readonly onReply: () => void; readonly onActions: (t: MsgActionTarget) => void;
  readonly onTrace: (sid: string, model?: string, isRunning?: boolean) => void; readonly onStop: (sid: string) => void;
}): JSX.Element {
  // 1. 提取条目运行态、时间文本与公共引用/菜单/跳回复/看轨迹按钮片段
  const { entry: e } = p; const hasSid = e.sessionId.length > 0; const running = e.turnState === 'running';
  const clockStr = formatClockTime({ timestampMs: e.timestamp });
  const mkQuote = (text?: string): JSX.Element => (
    <ReplyOriginQuoteLine text={text} jumpable={p.hasOrigin} onJumpOrigin={p.onOrigin} />);
  const mkMore = (fn: () => void): JSX.Element => (
    <MobileIconBtn cls="jb-turn__foot-btn jb-turn__foot-btn--icon" label="消息操作菜单" icon={<I.MoreOutlined />}
      onClick={(ev) => { ev.stopPropagation(); fn(); }} />);
  const mkOpen = (senderLabel: string, quoteBody: string, model: string) => (): void => p.onActions({
    entryId: e.id, senderLabel, quoteBody, copyText: e.text, sessionId: e.sessionId, model, isRunning: running,
  });
  const jumpLabel = p.replyCount > 1 ? `↳ ${String(p.replyCount)} 条回复` : '↳ 跳到回复';
  const jumpBtn = p.replyCount > 0 && (
    <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--jump"
      onClick={(ev) => { ev.stopPropagation(); p.onReply(); }}><span>{jumpLabel}</span></button>);
  const traceBtn = hasSid && (
    <button type="button" className="jb-turn__foot-btn jb-turn__foot-btn--trace"
      onClick={(ev) => { ev.stopPropagation(); p.onTrace(e.sessionId, e.sessionModel, running); }}>
      <I.ProfileOutlined /><span>查看轨迹</span></button>);


  // 2. 分流渲染运行中迷你胶囊、隐藏工具输出以及用户提问气泡
  if (e.role === 'running-turn') {
    const runModel = e.sessionModel?.trim() ? formatCompactModelName({ model: e.sessionModel }) : '';
    let tip = runModel || `${p.botName} 正在思考`;
    if (e.steps !== undefined && e.steps > 0) tip += ` · 第 ${String(e.steps)} 步`;
    const acts = hasSid && (
      <MobileRunningActions onTrace={() => p.onTrace(e.sessionId, e.sessionModel, true)}
        onStop={() => p.onStop(e.sessionId)} />);
    return <RunningStatusTurnCard ariaLabel="并发运行中回合" model={runModel} fallbackLabel={p.botName}
      modelTitle={tip} quoteLine={mkQuote(e.replyToText)} actions={acts} />;
  }
  if (e.role === 'toolResult') return <></>;
  if (e.role === 'user') {
    const parsed = splitUserQuoteHeader({ text: e.text });
    const openMenu = mkOpen('我', parsed.bodyText, e.sessionModel || '');
    return <UserTurnCard jumpHighlighted={p.highlighted} markdownText={parsed.bodyText} clockStr={clockStr}
      onLongPress={openMenu} quoteLine={mkQuote(parsed.quoteText)}
      footerExtra={<>{jumpBtn}{traceBtn}{mkMore(openMenu)}</>} />;
  }


  // 3. 渲染纯净助手最终回复卡片与状态标签
  if (!e.text.trim()) return <></>;
  const modelFull = e.sessionModel?.trim() ?? '';
  const modelShort = modelFull ? formatCompactModelName({ model: modelFull }) : '';
  let statusTagLabel: string | undefined; let statusTagColor: string | undefined;
  if (e.turnState === 'stopped') { statusTagLabel = '已终止'; statusTagColor = 'warning'; }
  if (e.turnState === 'failed') { statusTagLabel = '失败'; statusTagColor = 'error'; }
  const openMenu = mkOpen(p.botName, e.text, modelFull);
  return <AssistantTurnCard jumpHighlighted={p.highlighted} botName={p.botName} model={modelShort}
    modelTitle={modelFull} statusTagLabel={statusTagLabel} statusTagColor={statusTagColor} onLongPress={openMenu}
    markdownText={e.text} headActions={mkMore(openMenu)} quoteLine={mkQuote(e.replyToText)}
    footerContent={<>{jumpBtn}{traceBtn}{clockStr && <span>{clockStr}</span>}
      {e.steps !== undefined && e.steps > 0 && <span>{String(e.steps)} 步</span>}</>} />;
}

//==========================================================
// 手机端「机器人」全屏对话主视图（MobileBotsView）
//==========================================================

/** 渲染手机端「机器人」全屏对话页面。 */
export function MobileBotsView(): JSX.Element {
  // 1. 初始化输入草稿、引用态、抽屉态与聊天/机器人 Store 订阅
  const { message: antdMsg } = AntdApp.useApp();
  const [draft, setDraft] = useState(''); const [modelKw, setModelKw] = useState('');
  const [quotedMsg, setQuotedMsg] = useState<QuotedMessageRef | null>(null);
  const [drawer, setDrawer] = useState<'none' | 'bot' | 'model' | 'admin'>('none');
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [actionTarget, setActionTarget] = useState<MsgActionTarget | null>(null);
  const [jumpHl, setJumpHl] = useState({ entryId: '', tick: 0 });

  const virtuosoRef = useRef<VirtuosoHandle | null>(null); const pendingBottomRef = useRef(false);
  const jumpTimerRef = useRef<number | undefined>(undefined); const jumpRafRef = useRef<number | undefined>(undefined);
  const replyCursorRef = useRef<Map<string, number>>(new Map());
  const quoteHintRef = useRef<Map<string, string>>(new Map());

  const { bots, models, selectedBotId, selectedModelByBot, selectBotModel } = useBotStore();
  const {
    activeBotId, timelineEntries, runningTurns, loadingMessages, errorMessage, sendMessage, stopSessionById,
  } = useChatStore();
  const composerAtt = useComposerAttachments(selectedBotId.length === 0);


  // 2. 派生当前生效模型、引用跳转映射表并管理高亮定时器与自动滚底副作用
  const selectedBot = useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  const botName = selectedBot?.name ?? '默认助手'; const defaultBotModel = selectedBot?.model ?? '';
  const botWorkspace = selectedBot?.workspace || 'default'; const savedModel = selectedModelByBot[selectedBotId];
  let activeModel = defaultBotModel;
  if (typeof savedModel === 'string' && savedModel.trim()) activeModel = savedModel.trim();
  const runningCount = Object.keys(runningTurns).length; const virtuosoKey = activeBotId || selectedBotId;

  const replyJumpMaps = useMemo(
    () => buildReplyJumpMaps({ entries: timelineEntries, quoteOriginHintByPreview: quoteHintRef.current }),
    [timelineEntries],
  );
  const modelOpts = useMemo(
    () => buildModelSelectOptions({ models, preferredModel: activeModel, defaultModel: defaultBotModel }),
    [models, activeModel, defaultBotModel],
  );
  const cleanKw = modelKw.trim().toLowerCase();
  let filteredModels = modelOpts;
  if (cleanKw) filteredModels = modelOpts.filter((o) => o.label.toLowerCase().includes(cleanKw));

  const clearTimers = useCallback((): void => {
    if (jumpTimerRef.current !== undefined) window.clearTimeout(jumpTimerRef.current);
    if (jumpRafRef.current !== undefined) window.cancelAnimationFrame(jumpRafRef.current);
    jumpTimerRef.current = undefined; jumpRafRef.current = undefined;
  }, []);
  useEffect(() => { if (drawer !== 'model') setModelKw(''); }, [drawer]);
  useEffect(() => () => clearTimers(), [clearTimers]);
  useEffect(() => {
    replyCursorRef.current.clear(); quoteHintRef.current.clear();
    setQuotedMsg(null); setActionTarget(null); clearTimers(); setJumpHl({ entryId: '', tick: 0 });
  }, [virtuosoKey, clearTimers]);
  useEffect(() => {
    if (!pendingBottomRef.current || timelineEntries.length === 0) return undefined;
    pendingBottomRef.current = false;
    const id = window.requestAnimationFrame(() => {
      virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [timelineEntries]);


  // 3. 定义引用双向跳转、消息发送、轨迹直跳与长按快捷操作表选项
  const jumpToEntry = useCallback((targetId: string): void => {
    const idx = replyJumpMaps.indexByEntryId.get(targetId); if (idx === undefined || idx < 0) return;
    virtuosoRef.current?.scrollToIndex({ index: idx, align: 'center', behavior: 'smooth' }); clearTimers();
    setJumpHl((prev) => {
      if (prev.entryId !== targetId) return { entryId: targetId, tick: prev.tick + 1 };
      jumpRafRef.current = window.requestAnimationFrame(() => {
        jumpRafRef.current = undefined; setJumpHl((cur) => ({ entryId: targetId, tick: cur.tick + 1 }));
      });
      return { entryId: '', tick: prev.tick };
    });
    jumpTimerRef.current = window.setTimeout(() => {
      jumpTimerRef.current = undefined; setJumpHl({ entryId: '', tick: 0 });
    }, JUMP_HIGHLIGHT_MS);
  }, [replyJumpMaps, clearTimers]);

  const onJumpOrigin = useCallback((id: string): void => {
    const originId = replyJumpMaps.originIdByReplyId.get(id); if (originId !== undefined) jumpToEntry(originId);
  }, [replyJumpMaps, jumpToEntry]);
  const onJumpReply = useCallback((id: string): void => {
    const ids = replyJumpMaps.replyIdsByTargetId.get(id); if (!ids?.length) return;
    const prev = replyCursorRef.current.get(id);
    const next = prev !== undefined ? (prev + 1) % ids.length : 0;
    replyCursorRef.current.set(id, next); if (ids[next] !== undefined) jumpToEntry(ids[next]);
  }, [replyJumpMaps, jumpToEntry]);

  const handleSubmit = async (overrideText?: string): Promise<void> => {
    if (overrideText === undefined && composerAtt.uploadingCount > 0) return;
    let clean = overrideText !== undefined ? overrideText.trim() : '';
    if (overrideText === undefined) clean = composeMessageWithAttachments(draft, composerAtt.pendingAttachments);
    if (!clean || !selectedBotId) return;
    let text = clean;
    if (overrideText === undefined && quotedMsg !== null) {
      text = `${buildQuotedMessagePrefix({ quote: quotedMsg })}${clean}`; setQuotedMsg(null);
    }
    if (overrideText === undefined) { setDraft(''); composerAtt.clearAttachments(); }
    pendingBottomRef.current = true;
    await sendMessage({ botId: selectedBotId, botName, model: activeModel.trim() || undefined, text });
  };
  const inspectTrace = (sessionId: string, model?: string, isRunning?: boolean): void => jumpToWorkspaceSessionTrace({
    sessionId, workspaceId: botWorkspace, botId: selectedBotId, model, isRunning, openTrace: true,
  });

  const avatarChar = getAvatarChar(botName);
  const canSend = (draft.trim().length > 0 || composerAtt.pendingAttachments.length > 0)
    && selectedBotId.length > 0 && composerAtt.uploadingCount === 0;

  // 组装长按/更多消息快捷操作项
  const actionItems: MobileActionSheetItem[] = [];
  if (actionTarget !== null) {
    const t = actionTarget;
    if (t.quoteBody.trim()) {
      actionItems.push(mkAction('quote', '引用回复', <I.RollbackOutlined />, () => {
        const prev = extractQuotePreview({ rawText: t.quoteBody }); if (prev) quoteHintRef.current.set(prev, t.entryId);
        setQuotedMsg({ id: t.entryId, senderLabel: t.senderLabel, preview: t.quoteBody }); setActionTarget(null);
      }));
    }
    if (t.copyText.trim()) {
      actionItems.push(mkAction('copy', '复制全文', <I.CopyOutlined />, () => {
        copyWithToast(antdMsg, t.copyText, '已复制全文'); setActionTarget(null);
      }));
    }
    if (t.sessionId) {
      actionItems.push(mkAction('trace', '查看轨迹 / 会话（5 层调用树）', <I.BranchesOutlined />, () => {
        setActionTarget(null); inspectTrace(t.sessionId, t.model, t.isRunning);
      }, 'primary'));
    }
  }

  return (
    <section className="jb-m-bots-view" aria-label="机器人对话视图">
      <div className="jb-m-bots-contextbar">
        <button type="button" className="jb-m-bot-pill" aria-label="切换对话机器人" onClick={() => setDrawer('bot')}>
          <span className="jb-m-bot-pill__avatar" aria-hidden="true">{avatarChar}</span>
          <span className="jb-m-bot-pill__name">{botName}</span>
          {runningCount > 0 && <span className="jb-m-bot-pill__run">{String(runningCount)} 并发</span>}
          <I.DownOutlined className="jb-m-bot-pill__caret" /></button>
        <div className="jb-m-bots-contextbar__right">
          <button type="button" className="jb-m-model-pill" aria-label="切换对话模型" onClick={() => setDrawer('model')}>
            <I.ApiOutlined /><span>{formatCompactModelName({ model: activeModel })}</span><I.DownOutlined /></button>
          <MobileIconBtn label="打开机器人管理配置" title="机器人配置与定时任务"
            onClick={() => setDrawer('admin')} icon={<I.SettingOutlined />} /></div>
      </div>
      {errorMessage && <div className="jb-m-alert-wrap"><Alert type="error" showIcon message={errorMessage} /></div>}
      <div className="jb-m-bots-stream-wrap">
        {loadingMessages && timelineEntries.length === 0 && <MobileCenterSpin text="正在加载历史对话记录…" />}
        {!loadingMessages && timelineEntries.length === 0 && (
          <div className="jb-m-welcome">
            <div className="jb-m-welcome__avatar">{avatarChar}</div>
            <h2 className="jb-m-welcome__title">{botName}</h2>
            <p className="jb-m-welcome__desc">
              默认工作区 <code>{botWorkspace}</code> · 支持并发对话与内嵌触控导图画布，点「轨迹」可直达工作区查看完整工具过程。</p>
            <div className="jb-m-welcome__prompts">
              {SAMPLE_PROMPTS.map((pt) => (
                <button key={pt} type="button" className="jb-m-welcome__chip" onClick={() => void handleSubmit(pt)}>
                  <I.ThunderboltOutlined /><span>{pt}</span></button>
              ))}</div></div>
        )}
        {timelineEntries.length > 0 && (
          <Virtuoso<ChatStreamEntry> key={virtuosoKey} ref={virtuosoRef} className="jb-m-virtuoso"
            data={timelineEntries} components={MOBILE_CHAT_PARTS} computeItemKey={(_i, item) => item.id}
            initialTopMostItemIndex={timelineEntries.length - 1} followOutput="smooth" atBottomThreshold={48}
            atBottomStateChange={(atBottom) => setShowScrollBottom(!atBottom)}
            itemContent={(_i, entry) => (
              <MobileMessageBubble entry={entry} botName={botName} highlighted={jumpHl.entryId === entry.id}
                hasOrigin={replyJumpMaps.originIdByReplyId.has(entry.id)}
                replyCount={replyJumpMaps.replyIdsByTargetId.get(entry.id)?.length ?? 0}
                onOrigin={() => onJumpOrigin(entry.id)} onReply={() => onJumpReply(entry.id)}
                onActions={setActionTarget} onTrace={inspectTrace}
                onStop={(sid) => void stopSessionById({ sessionId: sid })} />
            )} />
        )}
        {showScrollBottom && timelineEntries.length > 0 && (
          <MobileIconBtn cls="jb-m-scroll-bottom-btn" label="回到底部最新消息" icon={<I.VerticalAlignBottomOutlined />}
            onClick={() => virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' })} />
        )}
      </div>
      <footer className="jb-m-composer">
        <ReplyQuoteBar quote={quotedMsg} onClear={() => setQuotedMsg(null)} />
        <MobileComposerInput att={composerAtt} value={draft} disabled={selectedBotId.length === 0} canSend={canSend}
          placeholder={`向 ${botName} 发送消息…`} richPlaceholder={`向 ${botName} 编写富文本、传图或挂附件…`}
          sendAriaLabel="发送消息" onChange={setDraft} onSubmit={() => void handleSubmit()} />
      </footer>
      <MobileBottomSheet open={drawer === 'bot'} title="切换机器人" subtitle={`共 ${String(bots.length)} 个`}
        onClose={() => setDrawer('none')}>
        <div className="jb-m-picker-list">
          {bots.length === 0 && <div className="jb-empty-hint">暂无可用机器人配置。</div>}
          {bots.map((b) => renderPickerRow({
            key: b.id, active: b.id === selectedBotId, title: b.name, avatar: getAvatarChar(b.name),
            badge: <span className="jb-mono-chip">{b.id}</span>,
            sub: `模型：${formatCompactModelName({ model: b.model })} · 工作区：${b.workspace || 'default'}`,
            onClick: () => { switchActiveBot({ botId: b.id }); setDrawer('none'); },
          }))}</div>
      </MobileBottomSheet>
      <MobileBottomSheet open={drawer === 'model'} title="切换对话模型" subtitle={`可用 ${String(modelOpts.length)} 项`}
        onClose={() => setDrawer('none')}>
        <div className="jb-m-picker-search">
          <Input allowClear prefix={<I.SearchOutlined />} placeholder="搜索供应商或模型名…" value={modelKw}
            onChange={onEv(setModelKw)} /></div>
        <div className="jb-m-picker-list">
          {filteredModels.length === 0 && <div className="jb-empty-hint">未匹配到符合条件的模型。</div>}
          {filteredModels.map((o) => renderPickerRow({
            key: o.value, active: o.value === activeModel, title: formatCompactModelName({ model: o.value }),
            sub: o.label, badge: o.value === defaultBotModel && <Tag color="cyan" className="jb-tag-tight">默认</Tag>,
            onClick: () => {
              if (selectedBotId) selectBotModel({ botId: selectedBotId, model: o.value }); setDrawer('none');
            },
          }))}</div>
      </MobileBottomSheet>
      <MobileBotAdminDrawer open={drawer === 'admin'} onClose={() => setDrawer('none')} />
      <MobileActionSheet open={actionTarget !== null} title="消息快捷操作" subtitle={actionTarget?.senderLabel}
        items={actionItems} onClose={() => setActionTarget(null)} />
    </section>
  );
}
