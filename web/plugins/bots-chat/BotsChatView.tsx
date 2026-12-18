/**
 * 积木 AI 对话插件主视图与左侧统一会话列表组件（BotsChatView）：
 * 1. 左侧混合消息列表平等混排机器人与多 AI 群聊（置顶优先 → 最近活跃时间倒序，支持搜索与右键菜单）；
 * 2. 订阅 FocusStageHelpers.useChatLiveAndUnread 实时维护未读红点与任务栏闪烁；
 * 3. 右侧呈现连续聊天流并按需打开居中可拖动管理弹框 BotConfigDrawer 或群聊配置弹窗 GroupRoomModal。
 */
import {
  MenuUnfoldOutlined, PlusOutlined, PushpinFilled, PushpinOutlined,
  ReloadOutlined, RobotOutlined, SearchOutlined, SettingOutlined, TeamOutlined, UnorderedListOutlined,
} from '@ant-design/icons';
import { Button, Drawer, Dropdown, Tooltip } from 'antd';
import { Fragment, useEffect, useMemo, useState, type JSX } from 'react';
import type * as apiClient from '../../core/ApiClient.ts';
import { switchActiveBot, useChatStore } from '../../flow.ts';
import { useI18n } from '../../i18n/I18nStore.ts';
import {
  buildPaneResizerProps, useCompactSidebar,
  DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY, usePaneResize,
} from '../../shared/PaneResizeHook.ts';
import { useBotStore } from '../../stores/BotStore.ts';
import type { BotProfile } from '../../types/Types.ts';
import { BotConfigDrawer, CreateBotModal, GroupRoomModal } from './BotModals.tsx';
import { ChatPane } from './ChatPane.tsx';
import * as focusHelpers from './FocusStageHelpers.ts';
import {
  readStoredTopicColumnOpen, saveStoredTopicColumnOpen, TopicColumn,
} from './TopicColumn.tsx';


// ======================================= 1. 常量、属性契约与时间/置顶持久化工具 =======================================

const COLLAPSED_PARENTS_KEY = 'jb:chat:collapsedParents:v1';

export interface BotsChatViewProps {
  readonly mobileSidebarOpen: boolean;
  readonly onCloseMobileSidebar: () => void;
}

interface UnifiedChatEntry {
  readonly id: string; readonly rowKey: string; readonly name: string; readonly isGroup: boolean;
  readonly isDefaultDriver?: boolean; readonly workspaceId?: string;
  readonly isLinked?: boolean; readonly avatarUrl: string; readonly pinned: boolean;
  readonly lastMessageAt: number; readonly preview: string; readonly badgeText: string;
  readonly sortFallbackIdx: number; readonly groupRef?: apiClient.GroupRoomItem;
  readonly children?: readonly UnifiedChatEntry[];
}

function resolvePrimaryDriverId(bots: readonly BotProfile[]): string {
  const explicit = bots.find((b) => b.isDefaultDriver === true);
  if (explicit !== undefined) return explicit.id;
  const byId = bots.find((b) => b.id === 'assistant' || b.id === 'default');
  if (byId !== undefined) return byId.id;
  return bots[0]?.id ?? '';
}

function readStoredIdList(storageKey: string): readonly string[] {
  const parsed = focusHelpers.readStorageJson(storageKey);
  if (!Array.isArray(parsed)) return [];
  const list: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim().length > 0 && !list.includes(item.trim())) list.push(item.trim());
  }
  return list;
}

function formatShortChatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const dt = new Date(ts);
  const now = new Date();
  const same = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(dt, now)) return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  if (same(dt, new Date(now.getTime() - 86_400_000))) return '昨天';
  return `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}


// ======================================= 2. 左侧统一单聊/群聊会话列表子组件 =======================================

function BotSidebar(props: {
  readonly topicColumnOpen: boolean;
  readonly onToggleTopicColumn: () => void;
  readonly onOpenBotConfig: (botId: string) => void;
  readonly onAfterSelect?: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { bots, groups, selectedBotId, loadingBots, loadBots, loadGroups } = useBotStore();
  const activeChatBotId = useChatStore((s) => s.activeBotId);
  const timelineEntries = useChatStore((s) => s.timelineEntries);

  const [searchText, setSearchText] = useState('');
  const [pinnedIds, setPinnedIds] = useState<readonly string[]>(focusHelpers.readPinnedBotIds);
  const [collapsedParentIds, setCollapsedParentIds] = useState<readonly string[]>(
    () => readStoredIdList(COLLAPSED_PARENTS_KEY),
  );
  const [liveActivity, setLiveActivity] = useState<Record<string, { ts: number; preview: string }>>({});
  const [modalOpen, setModalOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<apiClient.GroupRoomItem | null>(null);
  const { unreadByBotId } = focusHelpers.useChatLiveAndUnread(loadBots, selectedBotId);

  const primaryDriverId = useMemo(() => resolvePrimaryDriverId(bots), [bots]);

  useEffect(() => {
    if (activeChatBotId.length === 0 || timelineEntries.length === 0) return;
    for (let idx = timelineEntries.length - 1; idx >= 0; idx -= 1) {
      const entry = timelineEntries[idx];
      if (entry === undefined || entry.role === 'running-turn' || entry.role === 'toolResult') continue;
      const cleaned = entry.text.replace(/[#*`>\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 60);
      if (cleaned.length === 0) continue;
      if (entry.timestamp > 0) {
        setLiveActivity((prev) => {
          const old = prev[activeChatBotId];
          if (old !== undefined && old.ts >= entry.timestamp && old.preview === cleaned) return prev;
          return { ...prev, [activeChatBotId]: { ts: entry.timestamp, preview: cleaned } };
        });
      }
      break;
    }
  }, [activeChatBotId, timelineEntries]);

  const togglePin = (chatId: string): void => {
    if (chatId === primaryDriverId) return;
    setPinnedIds((prev) => {
      const next = prev.includes(chatId) ? prev.filter((item) => item !== chatId) : [chatId, ...prev];
      focusHelpers.savePinnedBotIds(next);
      return next;
    });
  };
  const toggleParentCollapse = (parentId: string): void => setCollapsedParentIds((prev) => {
    let next: readonly string[];
    if (prev.includes(parentId)) next = prev.filter((item) => item !== parentId);
    else next = [...prev, parentId];
    focusHelpers.writeStorageJson(COLLAPSED_PARENTS_KEY, next);
    return next;
  });

  const unifiedItems = useMemo((): readonly UnifiedChatEntry[] => {
    const mergeLive = (id: string, rawAt: unknown, rawPrev: unknown, fallbackPrev: string) => {
      let ts = typeof rawAt === 'number' && rawAt > 0 ? rawAt : 0;
      let preview = typeof rawPrev === 'string' && rawPrev.length > 0 ? rawPrev : fallbackPrev;
      const live = liveActivity[id];
      if (live !== undefined && live.ts >= ts) { ts = live.ts; if (live.preview.length > 0) preview = live.preview; }
      return { ts, preview };
    };
    const sortEntries = (list: UnifiedChatEntry[]): UnifiedChatEntry[] => list.sort((a, b) => {
      if (Boolean(a.isDefaultDriver) !== Boolean(b.isDefaultDriver)) return a.isDefaultDriver ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.pinned && b.pinned) { const d = pinnedIds.indexOf(a.id) - pinnedIds.indexOf(b.id); if (d !== 0) return d; }
      if (a.lastMessageAt !== b.lastMessageAt) return b.lastMessageAt - a.lastMessageAt;
      return a.sortFallbackIdx - b.sortFallbackIdx;
    });
    const botById = new Map(bots.map((b) => [b.id, b]));
    const childrenByParent = new Map<string, UnifiedChatEntry[]>();
    const entryById = new Map<string, UnifiedChatEntry>();
    const roots: UnifiedChatEntry[] = [];
    let idx = 0;
    for (const bot of bots) {
      const { ts, preview } = mergeLive(bot.id, bot.lastMessageAt, bot.lastMessagePreview, '');
      const ws = bot.workspace.trim();
      const isDriver = bot.isDefaultDriver === true || bot.id === primaryDriverId;
      const entry: UnifiedChatEntry = {
        id: bot.id, rowKey: bot.id, name: bot.name, isGroup: false,
        isDefaultDriver: isDriver, workspaceId: ws || 'default',
        avatarUrl: focusHelpers.resolveBotAvatarUrl(bot, false),
        pinned: isDriver || pinnedIds.includes(bot.id), lastMessageAt: ts, preview,
        badgeText: ws.length > 0 && ws !== 'default' ? ws : '', sortFallbackIdx: idx++,
      };
      entryById.set(bot.id, entry);
      const parentId = (bot.parentBotId ?? '').trim();
      if (!isDriver && parentId.length > 0 && parentId !== bot.id && botById.has(parentId)) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push(entry);
        childrenByParent.set(parentId, list);
      } else roots.push(entry);
    }
    for (const bot of bots) {
      const srcEntry = entryById.get(bot.id);
      if (srcEntry === undefined) continue;
      for (const sharedId of bot.sharedMemberBotIds ?? []) {
        const cleanShared = sharedId.trim();
        if (cleanShared.length === 0 || cleanShared === bot.parentBotId || !botById.has(cleanShared)) continue;
        const list = childrenByParent.get(cleanShared) ?? [];
        if (list.some((item) => item.id === bot.id)) continue;
        list.push({
          ...srcEntry, rowKey: `${cleanShared}::link::${bot.id}`, isLinked: true, pinned: false, badgeText: '共群',
        });
        childrenByParent.set(cleanShared, list);
      }
    }
    for (const group of groups) {
      const names = group.members.filter((m) => m.enabled && m.name.trim().length > 0).map((m) => m.name.trim());
      let defaultSub = '成员已暂停';
      if (group.members.length === 0) defaultSub = '暂未邀请成员';
      else if (names.length > 0) defaultSub = names.join(' · ');
      const { ts, preview } = mergeLive(group.id, group.lastMessageAt, group.lastMessagePreview, defaultSub);
      roots.push({
        id: group.id, rowKey: group.id, name: group.name, isGroup: true,
        avatarUrl: focusHelpers.resolveBotAvatarUrl({ id: group.id, name: group.name }, true),
        pinned: pinnedIds.includes(group.id), lastMessageAt: ts, preview,
        badgeText: `${String(group.members.filter((m) => m.enabled).length)}人`,
        sortFallbackIdx: idx++, groupRef: group,
      });
    }
    const q = searchText.trim().toLowerCase();
    const matchesQuery = (i: UnifiedChatEntry): boolean =>
      q.length === 0 || i.name.toLowerCase().includes(q) || i.preview.toLowerCase().includes(q);
    const buildTree = (items: UnifiedChatEntry[], depth: number): UnifiedChatEntry[] => {
      const out: UnifiedChatEntry[] = [];
      for (const item of sortEntries([...items])) {
        let rawChildren: UnifiedChatEntry[] = [];
        if (depth < 2 && !item.isLinked) rawChildren = childrenByParent.get(item.id) ?? [];
        const nested = buildTree(rawChildren, depth + 1);
        if (q.length > 0 && !matchesQuery(item) && nested.length === 0) continue;
        out.push(nested.length > 0 ? { ...item, children: nested } : item);
      }
      return out;
    };
    return buildTree(roots, 0);
  }, [bots, groups, liveActivity, pinnedIds, primaryDriverId, searchText]);

  const openGroup = (g: apiClient.GroupRoomItem | null): void => { setEditingGroup(g); setModalOpen(true); };
  const sumNestedUnread = (nodes: readonly UnifiedChatEntry[]): number => {
    let total = 0;
    for (const n of nodes) {
      if (!n.isLinked) total += unreadByBotId[n.id] ?? 0;
      if (n.children && n.children.length > 0) total += sumNestedUnread(n.children);
    }
    return total;
  };

  const renderNode = (entry: UnifiedChatEntry, depth: number): JSX.Element => {
    const children = entry.children ?? [];
    const hasChildren = children.length > 0;
    const isCollapsed = hasChildren && searchText.trim().length === 0 && collapsedParentIds.includes(entry.id);
    const isActive = entry.id === selectedBotId;
    let unreadCount = entry.isLinked ? 0 : (unreadByBotId[entry.id] ?? 0);
    if (isCollapsed) unreadCount += sumNestedUnread(children);
    let unreadBadge = '';
    if (unreadCount > 99) unreadBadge = '99+';
    else if (unreadCount > 0) unreadBadge = String(unreadCount);
    const timeText = formatShortChatTime(entry.lastMessageAt);
    const isDriver = entry.isDefaultDriver === true;
    const canTogglePin = !entry.isLinked && !isDriver;
    const pinLabel = entry.pinned ? '取消置顶' : '置顶';
    const menuItems = canTogglePin ? [{ key: 'pin', label: pinLabel }] : [];
    if (entry.isGroup && entry.groupRef) menuItems.push({ key: 'edit-group', label: '群聊成员与代理设置' });
    else if (!entry.isGroup) menuItems.push({ key: 'edit-bot', label: '配置、定时任务与渠道管理' });
    let rowCls = 'jb-chatrow';
    if (depth === 1) rowCls = 'jb-chatrow jb-chatrow--child';
    else if (depth >= 2) rowCls = 'jb-chatrow jb-chatrow--child jb-chatrow--l3';
    if (entry.isLinked) rowCls += ' jb-chatrow--linked';
    if (isDriver) rowCls += ' jb-chatrow--driver';
    let childWrapCls = 'jb-chatrow-children';
    if (depth >= 1) childWrapCls += ' jb-chatrow-children--l3';
    return (
      <Fragment key={entry.rowKey}>
        <Dropdown trigger={menuItems.length > 0 ? ['contextMenu'] : []} menu={{
          items: menuItems,
          onClick: ({ key }) => {
            if (key === 'pin') togglePin(entry.id);
            else if (key === 'edit-group' && entry.groupRef) openGroup(entry.groupRef);
            else if (key === 'edit-bot') { props.onOpenBotConfig(entry.id); props.onAfterSelect?.(); }
          },
        }}>
          <div className={rowCls} data-active={isActive} data-pinned={entry.pinned}>
            <button type="button" role="option" aria-selected={isActive} className="jb-chatrow__main"
              onClick={() => { switchActiveBot({ botId: entry.id }); props.onAfterSelect?.(); }}>
              <span className="jb-chatrow__avatar" data-group={entry.isGroup} aria-hidden="true">
                <img className="jb-avatar-gif" src={entry.avatarUrl} alt="" />
                {unreadBadge.length > 0 && <span className="jb-chatrow__unread">{unreadBadge}</span>}</span>
              <span className="jb-chatrow__body">
                <span className="jb-chatrow__top">
                  <span className="jb-chatrow__name" title={entry.name}>
                    {entry.pinned && <PushpinFilled className="jb-chatrow__pin-mark" aria-hidden="true" />}
                    {entry.isLinked && <span aria-hidden="true">🔗</span>}
                    <span className="jb-chatrow__label">{entry.name}</span>
                    {entry.badgeText.length > 0 && <span className="jb-chatrow__badge">{entry.badgeText}</span>}</span>
                  {timeText.length > 0 && <span className="jb-chatrow__time">{timeText}</span>}</span>
                {entry.preview.length > 0 && (
                  <span className="jb-chatrow__preview" title={entry.preview}>{entry.preview}</span>)}</span></button>
            <span className="jb-chatrow__actions">
              {hasChildren && (
                <Tooltip title={isCollapsed ? '展开下级会话' : '收起下级会话'}>
                  <button type="button" className="jb-chatrow__tree-btn"
                    aria-label={isCollapsed ? '展开子会话' : '收起子会话'}
                    onClick={(ev) => { ev.stopPropagation(); toggleParentCollapse(entry.id); }}>
                    {`${isCollapsed ? '▸' : '▾'} ${String(children.length)}`}</button></Tooltip>)}
              {canTogglePin && (
                <Tooltip title={pinLabel}>
                  <button type="button" className="jb-chatrow__act-btn" data-pinned={entry.pinned}
                    aria-label={pinLabel} onClick={(ev) => { ev.stopPropagation(); togglePin(entry.id); }}>
                    {entry.pinned ? <PushpinFilled /> : <PushpinOutlined />}</button></Tooltip>)}
              {entry.isGroup && entry.groupRef && (
                <Tooltip title="群聊成员与代理设置">
                  <button type="button" className="jb-chatrow__act-btn" aria-label={`配置群聊 ${entry.name}`}
                    onClick={(ev) => { ev.stopPropagation(); if (entry.groupRef) openGroup(entry.groupRef); }}>
                    <SettingOutlined /></button></Tooltip>)}
              {!entry.isGroup && (
                <Tooltip title="配置、定时任务与渠道管理">
                  <button type="button" className="jb-chatrow__act-btn" aria-label={`配置 ${entry.name}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      props.onOpenBotConfig(entry.id);
                      props.onAfterSelect?.();
                    }}>
                    <SettingOutlined /></button></Tooltip>)}</span></div>
        </Dropdown>
        {hasChildren && !isCollapsed && (
          <div className={childWrapCls} role="group" aria-label={`${entry.name} 的下级会话`}>
            {children.map((ch) => renderNode(ch, depth + 1))}</div>)}
      </Fragment>
    );
  };

  let topicBtnCls = 'jb-chatlist-head__topic-btn';
  if (props.topicColumnOpen) topicBtnCls += ' is-active';
  const topicToggleLabel = props.topicColumnOpen ? '收起主题竖栏' : '展开主题竖栏';

  return (
    <section className="jb-sidebar__bots" aria-label="消息会话列表">
      <div className="jb-chatlist-head">
        <div className="jb-chatlist-head__search">
          <SearchOutlined className="jb-chatlist-head__search-icon" />
          <input type="text" className="jb-chatlist-head__input" value={searchText} placeholder={t('common.search')}
            aria-label={t('common.search')} onChange={(ev) => setSearchText(ev.target.value)} /></div>
        <Tooltip title={topicToggleLabel}>
          <Button type="text" size="small" className={topicBtnCls}
            icon={<UnorderedListOutlined />} aria-label={topicToggleLabel}
            aria-pressed={props.topicColumnOpen}
            onClick={props.onToggleTopicColumn} /></Tooltip>
        <Dropdown trigger={['click']} menu={{
          items: [
            { key: 'new-bot', icon: <RobotOutlined />, label: '新建机器人 / 接入外部 Agent' },
            { key: 'new-group', icon: <TeamOutlined />, label: '发起多 AI 群聊' },
          ],
          onClick: ({ key }) => {
            if (key === 'new-bot') setCreateBotOpen(true);
            else if (key === 'new-group') openGroup(null);
          },
        }}>
          <Tooltip title="新建机器人 / 发起多 AI 群聊">
            <Button type="text" size="small" icon={<PlusOutlined />} aria-label="新建机器人或发起多 AI 群聊" /></Tooltip>
        </Dropdown>
        <Tooltip title="刷新消息列表与当前会话">
          <Button type="text" size="small" loading={loadingBots} icon={<ReloadOutlined />}
            aria-label="刷新消息列表与当前会话" onClick={() => {
              void loadBots();
              if (selectedBotId.length > 0) {
                void useChatStore.getState().loadBotMessages({ botId: selectedBotId, silent: false });
              }
            }} /></Tooltip></div>
      <div className="jb-scroll-list jb-chatlist-scroll" role="listbox" aria-label="会话列表">
        {unifiedItems.length === 0 && (
          <div className="jb-empty-hint">{loadingBots ? '正在加载消息列表…' : '暂无匹配的会话'}</div>)}
        {unifiedItems.map((item) => renderNode(item, 0))}</div>
      <GroupRoomModal open={modalOpen} editingGroup={editingGroup} onClose={() => setModalOpen(false)}
        onRequestCreateBot={() => setCreateBotOpen(true)}
        onSaved={({ group, isNew }) => void loadGroups({ silent: true }).then(() => {
          if (!isNew) return;
          switchActiveBot({ botId: group.id }); props.onAfterSelect?.();
        })}
        onDeleted={({ groupId }) => void loadGroups({ silent: true }).then(() => {
          const st = useBotStore.getState();
          const fb = st.bots[0] ?? st.groups[0];
          if (st.selectedBotId === groupId && fb) switchActiveBot({ botId: fb.id });
        })} />
      <CreateBotModal open={createBotOpen} onClose={() => setCreateBotOpen(false)}
        onCreated={({ bot }) => void loadBots({ silent: true }).then(() => {
          switchActiveBot({ botId: bot.id }); props.onAfterSelect?.();
        })} /></section>
  );
}


// ======================================= 3. 对话工作区主视图容器组件 =======================================

/** 组装 bots-chat 插件完整工作区界面。挂载方：web/App.tsx。 */
export function BotsChatView(props: BotsChatViewProps): JSX.Element {
  const [configOpen, setConfigOpen] = useState(false);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [topicColumnOpen, setTopicColumnOpen] = useState<boolean>(readStoredTopicColumnOpen);
  const { groups, selectedBotId, loadGroups } = useBotStore();
  const activeGroup = useMemo(() => groups.find((item) => item.id === selectedBotId), [groups, selectedBotId]);

  const setTopicOpen = (next: boolean): void => {
    setTopicColumnOpen(next);
    saveStoredTopicColumnOpen(next);
  };
  const toggleTopicColumn = (): void => {
    setTopicColumnOpen((prev) => {
      const next = !prev;
      saveStoredTopicColumnOpen(next);
      return next;
    });
  };

  useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      if (cmd === undefined) return;
      if (typeof cmd.sidebarCollapsed === 'boolean') setSidebarCollapsed(cmd.sidebarCollapsed);
      if (typeof cmd.topicColumnOpen === 'boolean') setTopicOpen(cmd.topicColumnOpen);
    };
    window.addEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
  }, []);

  const handleToggleTopConfig = (): void => {
    if (activeGroup !== undefined) { setConfigOpen(false); setGroupModalOpen(true); return; }
    setGroupModalOpen(false); setConfigOpen((prev) => !prev);
  };
  const handleOpenBotConfig = (botId: string): void => {
    const cleanId = botId.trim();
    if (cleanId.length === 0) return;
    if (useBotStore.getState().selectedBotId !== cleanId) switchActiveBot({ botId: cleanId });
    setGroupModalOpen(false);
    setConfigOpen(true);
  };

  // 桌面导航占 56px，主题栏至少 200px，给主对话保留 360px。
  const chatBudget = Math.max(0, window.innerWidth - 56 - 360);
  const availableSidebarWidth = chatBudget - (topicColumnOpen ? 200 : 0);
  const sidebarResize = usePaneResize({
    storageKey: SIDEBAR_WIDTH_STORAGE_KEY, defaultWidth: DEFAULT_SIDEBAR_WIDTH,
    minWidth: MIN_SIDEBAR_WIDTH, edge: 'right',
    getMaxWidth: () => Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, availableSidebarWidth)),
  });
  const sidebarClass = sidebarResize.isResizing ? 'jb-sidebar is-resizing' : 'jb-sidebar';
  const compactSidebar = useCompactSidebar();
  const resizer = buildPaneResizerProps(sidebarResize, 'right', '拖动调整左侧栏宽度，双击恢复默认');
  const sidebarWidth = sidebarCollapsed ? 24 : sidebarResize.width;
  const maxTopicWidth = Math.min(500, chatBudget - sidebarWidth);

  return (
    <div className="jb-workspace jb-chat-workspace">
      {!compactSidebar && !sidebarCollapsed && (
        <aside className={sidebarClass} style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }}
          aria-label="机器人侧边栏">
          <BotSidebar topicColumnOpen={topicColumnOpen} onToggleTopicColumn={toggleTopicColumn}
            onOpenBotConfig={handleOpenBotConfig} />
          <div {...resizer} /></aside>)}
      {!compactSidebar && sidebarCollapsed && (
        <Tooltip title="展开左侧机器人列表" placement="right">
          <button type="button" className="jb-sidebar-expand-tab" aria-label="展开左侧机器人列表"
            onClick={() => setSidebarCollapsed(false)}><MenuUnfoldOutlined /></button></Tooltip>)}
      <TopicColumn open={topicColumnOpen && !compactSidebar} maxWidth={maxTopicWidth}
        onCollapse={() => setTopicOpen(false)} />
      {compactSidebar && <Drawer title="机器人列表" placement="left" size={280} open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}>
        <BotSidebar topicColumnOpen={topicColumnOpen} onToggleTopicColumn={toggleTopicColumn}
          onOpenBotConfig={handleOpenBotConfig} onAfterSelect={props.onCloseMobileSidebar} /></Drawer>}
      <ChatPane configOpen={configOpen || groupModalOpen} onToggleConfig={handleToggleTopConfig} />
      <BotConfigDrawer key={selectedBotId} open={configOpen && activeGroup === undefined}
        onClose={() => setConfigOpen(false)} />
      <GroupRoomModal open={groupModalOpen && activeGroup !== undefined} editingGroup={activeGroup ?? null}
        onClose={() => setGroupModalOpen(false)} onSaved={() => void loadGroups({ silent: true })}
        onDeleted={({ groupId }) => void loadGroups({ silent: true }).then(() => {
          const st = useBotStore.getState();
          if (st.selectedBotId === groupId && st.bots[0]) switchActiveBot({ botId: st.bots[0].id });
        })} /></div>
  );
}
