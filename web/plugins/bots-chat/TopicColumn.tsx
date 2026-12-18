/**
 * 玄圭 AI 渠道右邻可折叠/可搜索「主题（工作区）」竖栏组件（TopicColumn）：
 * 1. 布局位于左侧「渠道」栏与右侧主对话/画布之间（约 240px 宽），支持一键收起释放画布空间；
 * 2. 顶部展示当前渠道名、主题总数与收起按钮，内嵌实时搜索框与「主题 | 分配对话」简洁双 Tab；
 * 3. 「主题」Tab 展示非 dispatcher 正常主题（<=10 字标题 + 状态圆点 + 时间 + 工作区标签 + 进工作区直跳），
 *    点击可定位对话气泡并同步切换该轮画布快照；「分配对话」Tab 点击直跳该次分配总控审计会话。
 */
import {
  CloseCircleFilled, ExportOutlined, MenuFoldOutlined, ReloadOutlined, SearchOutlined,
} from '@ant-design/icons';
import { App, Button, Spin, Tooltip } from 'antd';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useChatStore } from '../../flow.ts';
import { buildPaneResizerProps, usePaneResize } from '../../shared/PaneResizeHook.ts';
import { useBotStore } from '../../stores/BotStore.ts';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import type { SessionMapNode } from '../../types/DomainTypes.ts';
import {
  formatClockTime, formatRelativeTimeLabel, formatSessionTimeTooltip, getSessionDisplayTitle,
} from '../../utils/CommonUtils.ts';
import { isNodeArchived } from '../workspaces/WorkspaceTreeHelper.ts';
import * as focusHelpers from './FocusStageHelpers.ts';
import { truncateFocusNodeTitle } from './FocusTreeLayout.ts';


// ======================================= 1. 常量、属性契约与纯格式化工具 =======================================

export const TOPIC_COLUMN_OPEN_KEY = 'jb:chat:topicColumnOpen:v1';
const TOPIC_COL_WIDTH_KEY = 'jb:layout:topic-col-width:v1';
const TOPIC_TITLE_MAX_UNITS = 10;
const AUTO_REFRESH_DEBOUNCE_MS = 450;

type TopicTabId = 'topics' | 'dispatchers';

export interface TopicColumnProps {
  readonly open: boolean;
  readonly maxWidth: number;
  readonly onCollapse: () => void;
}

/** 读取本地存储的主题竖栏展开偏好（默认展开）。 */
export function readStoredTopicColumnOpen(): boolean {
  const raw = focusHelpers.readStorageJson(TOPIC_COLUMN_OPEN_KEY);
  return typeof raw === 'boolean' ? raw : true;
}

/** 持久化主题竖栏展开/收起偏好到 localStorage。 */
export function saveStoredTopicColumnOpen(open: boolean): void {
  focusHelpers.writeStorageJson(TOPIC_COLUMN_OPEN_KEY, open);
}

function getNodeActivityMs(node: SessionMapNode): number {
  const updated = Number.isFinite(node.updatedAt) && node.updatedAt > 0 ? node.updatedAt : 0;
  const created = Number.isFinite(node.createdAt) && node.createdAt > 0 ? node.createdAt : 0;
  return Math.max(updated, created);
}

function formatCompactTopicTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const dt = new Date(ts);
  const now = new Date();
  const sameDay = dt.getFullYear() === now.getFullYear()
    && dt.getMonth() === now.getMonth() && dt.getDate() === now.getDate();
  if (sameDay) {
    const clock = formatClockTime({ timestampMs: ts });
    if (clock.length >= 5) return clock.slice(0, 5);
  }
  return formatRelativeTimeLabel({ timestamp: ts });
}

function resolveDispatcherActionMeta(
  rawAction: string | undefined,
): { readonly label: string; readonly tone: 'cyan' | 'ok' | 'warn' | 'neutral' } | null {
  const clean = (rawAction ?? '').trim().toLowerCase();
  if (clean.length === 0) return null;
  if (clean === 'new' || clean === 'create' || clean === 'open' || clean === '新开') {
    return { label: '新开', tone: 'cyan' };
  }
  if (clean === 'continue' || clean === 'resume' || clean === 'follow' || clean === '续接') {
    return { label: '续接', tone: 'ok' };
  }
  if (clean === 'merge' || clean === 'merged' || clean === 'combine' || clean === '并入') {
    return { label: '并入', tone: 'warn' };
  }
  return { label: (rawAction ?? '').trim().slice(0, 6), tone: 'neutral' };
}

function formatDispatcherDisplayTitle(
  node: SessionMapNode, nodeById: ReadonlyMap<string, SessionMapNode>,
): { readonly shortTitle: string; readonly fullTitle: string } {
  const targetId = (node.dispatcherTargetSessionId ?? '').trim();
  const targetNode = targetId.length > 0 ? nodeById.get(targetId) : undefined;
  let targetLabel = '';
  if (targetNode !== undefined) {
    targetLabel = getSessionDisplayTitle({
      title: targetNode.title, promptPreview: targetNode.promptPreview, fallback: '',
    });
  }
  if (targetLabel.length === 0) {
    const raw = getSessionDisplayTitle({
      title: node.title, promptPreview: node.promptPreview, fallback: `#${node.id.slice(-6)}`,
    });
    targetLabel = raw.replace(/^(?:\[分配\]|分配[·:：\s-]+)+/u, '').trim() || `#${node.id.slice(-6)}`;
  }
  const fullTitle = `分配·${targetLabel}`;
  const shortTarget = truncateFocusNodeTitle(targetLabel, 8);
  return { shortTitle: `分配·${shortTarget}`, fullTitle };
}

function getTopicDotState(node: SessionMapNode): 'running' | 'failed' | 'stopped' | 'done' {
  if (node.state === 'running') return 'running';
  if (node.state === 'failed') return 'failed';
  if (node.state === 'stopped') return 'stopped';
  return 'done';
}

function matchesTopicQuery(
  node: SessionMapNode, kw: string, nodeById: ReadonlyMap<string, SessionMapNode>,
): boolean {
  if (kw.length === 0) return true;
  const targetId = (node.dispatcherTargetSessionId ?? '').trim();
  const targetNode = targetId.length > 0 ? nodeById.get(targetId) : undefined;
  const fields = [
    node.title, node.promptPreview, node.replyPreview, node.id, node.dispatcherAction,
    targetId, targetNode?.title, targetNode?.promptPreview,
  ];
  return fields.some((item) => typeof item === 'string' && item.toLowerCase().includes(kw));
}


// ======================================= 2. 渠道右邻独立主题竖栏主组件 =======================================

/** 渲染紧邻左侧渠道栏右侧的可折叠/可搜索「主题（工作区）」竖栏。 */
export function TopicColumn(props: TopicColumnProps): JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const [activeTab, setActiveTab] = useState<TopicTabId>('topics');
  const [searchQuery, setSearchQuery] = useState('');
  const loadedScope = useRef('');
  const topicResize = usePaneResize({
    storageKey: TOPIC_COL_WIDTH_KEY, defaultWidth: 250, minWidth: 200, 
    getMaxWidth: () => Math.max(200, props.maxWidth), edge: 'right',
  });

  const { bots, groups, selectedBotId } = useBotStore();
  const timelineLen = useChatStore((s) => s.timelineEntries.length);
  const runningCount = useChatStore((s) => Object.keys(s.runningTurns).length);
  const highlightedSessionId = useChatStore((s) => s.highlightedSessionId);

  const mapsByWorkspaceId = useWorkspaceStore((s) => s.mapsByWorkspaceId);
  const mapSnapshot = useWorkspaceStore((s) => s.mapSnapshot);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const loadingMap = useWorkspaceStore((s) => s.loadingMap);
  const loadWorkspaceMap = useWorkspaceStore((s) => s.loadWorkspaceMap);
  const loadWorkspaces = useWorkspaceStore((s) => s.loadWorkspaces);

  const selectedBot = useMemo(() => bots.find((b) => b.id === selectedBotId), [bots, selectedBotId]);
  const activeGroup = useMemo(() => groups.find((g) => g.id === selectedBotId), [groups, selectedBotId]);
  const channelName = activeGroup?.name ?? selectedBot?.name ?? '默认助手';
  const workspaceId = (selectedBot?.workspace ?? 'default').trim() || 'default';
  const workspaceLabel = useMemo(() => {
    const found = workspaces.find((w) => w.id === workspaceId);
    const name = found?.name.trim() ?? '';
    return name.length > 0 && name !== workspaceId ? name : workspaceId;
  }, [workspaces, workspaceId]);

  useEffect(() => {
    if (!props.open || !workspaceId) {
      loadedScope.current = '';
      return;
    }
    const scope = JSON.stringify([workspaceId, selectedBotId]);
    if (loadedScope.current !== scope) {
      loadedScope.current = scope;
      const store = useWorkspaceStore.getState();
      if (store.workspaces.length === 0) void loadWorkspaces({ silent: true });
      void loadWorkspaceMap({ workspaceId, silent: store.mapsByWorkspaceId[workspaceId] !== undefined });
      return;
    }
    const timer = window.setTimeout(() => {
      void loadWorkspaceMap({ workspaceId, silent: true });
    }, AUTO_REFRESH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [props.open, workspaceId, selectedBotId, timelineLen, runningCount, loadWorkspaceMap, loadWorkspaces]);

  const activeNodes = useMemo((): readonly SessionMapNode[] => {
    const snap = mapsByWorkspaceId[workspaceId]
      ?? (mapSnapshot?.workspaceId === workspaceId ? mapSnapshot : undefined);
    const raw = snap?.nodes ?? [];
    return raw.filter((n) => !isNodeArchived(n)).sort((a, b) => getNodeActivityMs(b) - getNodeActivityMs(a));
  }, [mapsByWorkspaceId, mapSnapshot, workspaceId]);

  const nodeById = useMemo(() => new Map(activeNodes.map((n) => [n.id, n])), [activeNodes]);

  const { topicNodes, dispatcherNodes } = useMemo(() => {
    const topics: SessionMapNode[] = [];
    const dispatchers: SessionMapNode[] = [];
    for (const node of activeNodes) {
      if (focusHelpers.isDispatcherSessionNode(node)) dispatchers.push(node);
      else topics.push(node);
    }
    return { topicNodes: topics, dispatcherNodes: dispatchers };
  }, [activeNodes]);

  const cleanKw = searchQuery.trim().toLowerCase();
  const visibleItems = useMemo((): readonly SessionMapNode[] => {
    const src = activeTab === 'topics' ? topicNodes : dispatcherNodes;
    if (cleanKw.length === 0) return src;
    return src.filter((node) => matchesTopicQuery(node, cleanKw, nodeById));
  }, [activeTab, topicNodes, dispatcherNodes, cleanKw, nodeById]);

  if (!props.open) return null;

  const handleSelectTopic = (node: SessionMapNode, fullTitle: string): void => {
    useChatStore.getState().locateSessionInStream({ sessionId: node.id });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<focusHelpers.TopicSelectPayload>(focusHelpers.TOPIC_SELECT_EVENT, {
        detail: { sessionId: node.id, title: fullTitle, timestamp: getNodeActivityMs(node) || Date.now() },
      }));
    }
  };

  const handleJumpWorkspace = (node: SessionMapNode, isDispatcher: boolean): void => {
    const missingMessage = isDispatcher ? '该分配对话记录已清理或归档' : '该主题会话记录已清理或归档';
    void focusHelpers.jumpToDispatcherSessionSafe({
      sessionId: node.id,
      fallbackWorkspaceId: workspaceId,
      botId: selectedBotId,
      model: node.model,
      isRunning: node.state === 'running',
      missingMessage,
      onMissing: (msg) => void antdMsg.warning(msg),
    });
  };

  const showInitialSpin = loadingMap && activeNodes.length === 0;
  let emptyText = '当前工作区暂无主题对话';
  if (cleanKw.length > 0) emptyText = '未找到匹配的记录';
  else if (activeTab === 'dispatchers') emptyText = '暂无分配总控审计记录';
  const listAriaLabel = activeTab === 'topics' ? '主题列表' : '分配对话列表';

  const topicAsideCls = topicResize.isResizing ? 'jb-topic-col is-resizing' : 'jb-topic-col';

  return (
    <aside className={topicAsideCls}
      style={{ width: `${String(topicResize.width)}px`, flexBasis: `${String(topicResize.width)}px` }}
      aria-label="渠道主题与分配对话竖栏">
      <header className="jb-topic-col__head">
        <div className="jb-topic-col__title-wrap">
          <span className="jb-topic-col__channel" title={channelName}>{channelName}</span></div>
        <div className="jb-topic-col__head-btns">
          <Tooltip title="刷新当前工作区主题列表">
            <Button type="text" size="small" icon={<ReloadOutlined />} aria-label="刷新主题列表"
              onClick={() => void loadWorkspaceMap({ workspaceId, silent: false })} /></Tooltip>
          <Tooltip title="收起主题竖栏以释放画布空间">
            <Button type="text" size="small" icon={<MenuFoldOutlined />} aria-label="收起主题竖栏"
              onClick={props.onCollapse} /></Tooltip></div>
      </header>

      <div className="jb-topic-col__search">
        <SearchOutlined className="jb-topic-col__search-icon" aria-hidden="true" />
        <input type="text" className="jb-topic-col__input" value={searchQuery}
          placeholder={activeTab === 'topics' ? '搜索主题或摘要…' : '搜索分配对话…'}
          aria-label="搜索主题或分配对话" onChange={(ev) => setSearchQuery(ev.target.value)} />
        {searchQuery.length > 0 && (
          <button type="button" className="jb-topic-col__clear" aria-label="清空搜索"
            onClick={() => setSearchQuery('')}><CloseCircleFilled /></button>)}
      </div>

      <div className="jb-topic-col__tabs" role="tablist" aria-label="主题与分配对话切换">
        <button type="button" role="tab" aria-selected={activeTab === 'topics'}
          className="jb-topic-col__tab" data-active={activeTab === 'topics'}
          onClick={() => setActiveTab('topics')}>
          <span>主题</span>
          <span className="jb-topic-col__tab-num">{String(topicNodes.length)}</span></button>
        <button type="button" role="tab" aria-selected={activeTab === 'dispatchers'}
          className="jb-topic-col__tab" data-active={activeTab === 'dispatchers'}
          onClick={() => setActiveTab('dispatchers')}>
          <span>分配对话</span>
          <span className="jb-topic-col__tab-num">{String(dispatcherNodes.length)}</span></button>
      </div>

      <div className="jb-topic-col__list" role="listbox" aria-label={listAriaLabel}>
        {showInitialSpin && (
          <div className="jb-topic-col__empty"><Spin size="small" /><span>加载主题目录…</span></div>)}
        {!showInitialSpin && visibleItems.length === 0 && (
          <div className="jb-topic-col__empty">{emptyText}</div>)}

        {activeTab === 'topics' && visibleItems.map((node) => {
          const fullTitle = getSessionDisplayTitle({
            title: node.title, promptPreview: node.promptPreview, fallback: `主题 #${node.id.slice(-4)}`,
          });
          const shortTitle = truncateFocusNodeTitle(fullTitle, TOPIC_TITLE_MAX_UNITS);
          const dotState = getTopicDotState(node);
          const timeText = formatCompactTopicTime(getNodeActivityMs(node));
          const fullTime = formatSessionTimeTooltip({ updatedAt: node.updatedAt, createdAt: node.createdAt });
          const summary = (node.promptPreview || node.replyPreview || '').replace(/\s+/gu, ' ').trim().slice(0, 120);
          const tipLines = [fullTitle];
          if (summary.length > 0 && summary !== fullTitle) tipLines.push(summary);
          if (fullTime.length > 0) tipLines.push(fullTime);
          tipLines.push(`会话 ID：${node.id}`);
          const isSelected = highlightedSessionId.length > 0 && highlightedSessionId === node.id;

          return (
            <div key={node.id} className="jb-topic-item" data-active={isSelected}>
              <Tooltip title={<div className="jb-topic-tip">{tipLines.join('\n')}</div>} placement="right"
                mouseEnterDelay={0.35}>
                <button type="button" role="option" aria-selected={isSelected} className="jb-topic-item__main"
                  onClick={() => handleSelectTopic(node, fullTitle)}>
                  <div className="jb-topic-item__top">
                    <span className="jb-topic-item__dot" data-state={dotState} aria-hidden="true" />
                    <span className="jb-topic-item__title">{shortTitle}</span>
                    {timeText.length > 0 && <span className="jb-topic-item__time">{timeText}</span>}</div>
                  <div className="jb-topic-item__meta">
                    <span className="jb-topic-item__ws" title={`所属工作区：${workspaceId}`}>{workspaceLabel}</span>
                    {node.state === 'running' && (
                      <span className="jb-topic-item__live">运行中</span>)}</div></button>
              </Tooltip>
              <Tooltip title="进工作区查看该会话与完整轨迹" placement="right">
                <button type="button" className="jb-topic-item__ws-btn" aria-label={`进工作区查看 ${fullTitle}`}
                  onClick={(ev) => { ev.stopPropagation(); handleJumpWorkspace(node, false); }}>
                  <ExportOutlined /><span>进工作区</span></button></Tooltip>
            </div>
          );
        })}

        {activeTab === 'dispatchers' && visibleItems.map((node) => {
          const { shortTitle, fullTitle } = formatDispatcherDisplayTitle(node, nodeById);
          const actionMeta = resolveDispatcherActionMeta(node.dispatcherAction);
          const timeText = formatCompactTopicTime(getNodeActivityMs(node));
          const fullTime = formatSessionTimeTooltip({ updatedAt: node.updatedAt, createdAt: node.createdAt });
          const summary = (node.replyPreview || node.promptPreview || '').replace(/\s+/gu, ' ').trim().slice(0, 120);
          const tipLines = [fullTitle];
          if (actionMeta !== null) tipLines.push(`分配动作：${actionMeta.label}`);
          if (summary.length > 0) tipLines.push(summary);
          if (fullTime.length > 0) tipLines.push(fullTime);
          tipLines.push(`分配会话 ID：${node.id}`);

          return (
            <div key={node.id} className="jb-topic-item jb-topic-item--dispatcher">
              <Tooltip title={<div className="jb-topic-tip">{tipLines.join('\n')}</div>} placement="right"
                mouseEnterDelay={0.35}>
                <button type="button" role="option" aria-selected={false} className="jb-topic-item__main"
                  onClick={() => handleJumpWorkspace(node, true)}>
                  <div className="jb-topic-item__top">
                    <span className="jb-topic-item__disp-icon" aria-hidden="true">🔀</span>
                    <span className="jb-topic-item__title">{shortTitle}</span>
                    {timeText.length > 0 && <span className="jb-topic-item__time">{timeText}</span>}</div>
                  <div className="jb-topic-item__meta">
                    {actionMeta !== null && (
                      <span className="jb-topic-item__act-pill" data-tone={actionMeta.tone}>
                        {actionMeta.label}</span>)}
                    <span className="jb-topic-item__sid">#{node.id.slice(-8)}</span></div></button>
              </Tooltip>
            </div>
          );
        })}
      </div>
      <div {...buildPaneResizerProps(topicResize, 'right', '拖拽调整主题栏宽度（双击恢复 250px）')} />
    </aside>
  );
}
