/**
 * 积木 AI 对话插件主视图与左侧统一会话列表组件（BotsChatView）：
 * 1. 左侧混合消息列表平等混排机器人与多 AI 群聊（置顶优先 → 最近活跃时间倒序，支持搜索与右键菜单）；
 * 2. 订阅 FocusStageHelpers.useChatLiveAndUnread 实时维护未读红点与任务栏闪烁；
 * 3. 右侧呈现连续聊天流并按需滑出专属管理面板 BotConfigDrawer 或群聊配置弹窗 GroupRoomModal；
 * 4. 挂载方：web/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as apiClient from '../../core/ApiClient.ts';
import * as i18nStore from '../../i18n/I18nStore.ts';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as botModals from './BotModals.tsx';
import * as chatPane from './ChatPane.tsx';
import * as focusHelpers from './FocusStageHelpers.ts';

//==========================================================
// 1. 常量、属性契约与时间/置顶持久化工具
//==========================================================

/** 左侧对话列表折叠的父级机器人 ID 列表本地持久化键名。 */
const COLLAPSED_PARENTS_STORAGE_KEY = 'jb:chat:collapsedParents:v1';

/** 对话视图组件属性。 */
export interface BotsChatViewProps {
  readonly mobileSidebarOpen: boolean;          /** 窄屏模式下侧边栏抽屉开关 */
  readonly onCloseMobileSidebar: () => void;    /** 关闭窄屏侧边栏抽屉回调 */
}

/** 左侧单聊机器人与多 AI 群聊混排列表的统一渲染条目（支持 1~3 层树与共享群快捷链接）。 */
interface UnifiedChatEntry {
  readonly id: string;                               /** 会话唯一标识（机器人 ID 或群聊 ID） */
  readonly rowKey: string;                           /** React 渲染唯一键（区分共享快捷引用行） */
  readonly name: string;                             /** 列表展示名称 */
  readonly isGroup: boolean;                         /** 是否为多 AI 群聊条目 */
  readonly isLinked?: boolean;                       /** 是否为共享群成员快捷引用行（点击跳转原群） */
  readonly avatarUrl: string;                        /** 动态 Q 版机器人 GIF 或自定义头像路径 */
  readonly pinned: boolean;                          /** 是否已被用户置顶 */
  readonly lastMessageAt: number;                    /** 最近一条消息的毫秒时间戳 */
  readonly preview: string;                          /** 列表副标题摘要预览文本 */
  readonly badgeText: string;                        /** 名称旁展示的工作区或成员数角标文案 */
  readonly sortFallbackIdx: number;                  /** 时间相同时保持原始顺序的兜底索引 */
  readonly groupRef?: apiClient.GroupRoomItem;       /** 群聊条目对应的完整群聊配置引用 */
  readonly children?: readonly UnifiedChatEntry[];   /** 可选直属下级子会话条目（支持三层树） */
}

/** 从 localStorage 安全读取字符串 ID 数组。 */
function readStoredIdList(storageKey: string): readonly string[] {
  const parsed = focusHelpers.readStorageJson(storageKey);
  if (!Array.isArray(parsed)) return [];
  const list: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim().length > 0 && !list.includes(item.trim())) list.push(item.trim());
  }
  return list;
}

/** 格式化消息列表右侧简短时间文本（当天 HH:mm，昨天「昨天」，更早 MM-DD）。 */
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

//==========================================================
// 2. 左侧统一单聊/群聊会话列表子组件
//==========================================================

/** 渲染左侧统一消息会话列表（单聊与群聊混排、置顶优先、最近活跃自动顶前）。 */
function BotSidebar(props: { readonly onAfterSelect?: () => void }): react.JSX.Element {
  // 1. 订阅机器人、群聊与实时聊天流 Store，接入未读红点与任务栏闪烁 Hook
  const { t } = i18nStore.useI18n();
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const groups = botStoreMod.useBotStore((s) => s.groups);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  const loadingBots = botStoreMod.useBotStore((s) => s.loadingBots);
  const loadBots = botStoreMod.useBotStore((s) => s.loadBots);
  const loadGroups = botStoreMod.useBotStore((s) => s.loadGroups);
  const activeChatBotId = chatStoreMod.useChatStore((s) => s.activeBotId);
  const timelineEntries = chatStoreMod.useChatStore((s) => s.timelineEntries);

  const [searchText, setSearchText] = react.useState<string>('');
  const [pinnedIds, setPinnedIds] = react.useState<readonly string[]>(() => focusHelpers.readPinnedBotIds());
  const [collapsedParentIds, setCollapsedParentIds] = react.useState<readonly string[]>(
    () => readStoredIdList(COLLAPSED_PARENTS_STORAGE_KEY),
  );
  const [liveActivity, setLiveActivity] = react.useState<Record<string, { ts: number; preview: string }>>({});
  const [modalOpen, setModalOpen] = react.useState<boolean>(false);
  const [createBotOpen, setCreateBotOpen] = react.useState<boolean>(false);
  const [editingGroup, setEditingGroup] = react.useState<apiClient.GroupRoomItem | null>(null);
  const { unreadByBotId, markRead } = focusHelpers.useChatLiveAndUnread(loadBots, selectedBotId);


  // 2. 监听当前流尾部消息刷新实时摘要，并混排过滤/排序单聊与群聊条目
  react.useEffect(() => {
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
          return { ...prev, [activeChatBotId]: { ts: entry.timestamp, preview: cleaned } };});
      }
      break;
    }
  }, [activeChatBotId, timelineEntries]);

  const togglePin = (chatId: string): void => {
    setPinnedIds((prev) => {
      const next = prev.includes(chatId) ? prev.filter((item) => item !== chatId) : [chatId, ...prev];
      focusHelpers.savePinnedBotIds(next);
      return next;
    });
  };
  const toggleParentCollapse = (parentId: string): void => {
    setCollapsedParentIds((prev) => {
      let next: readonly string[];
      if (prev.includes(parentId)) next = prev.filter((item) => item !== parentId);
      else next = [...prev, parentId];
      focusHelpers.writeStorageJson(COLLAPSED_PARENTS_STORAGE_KEY, next);
      return next;
    });
  };

  const unifiedItems = react.useMemo((): readonly UnifiedChatEntry[] => {
    const mergeLive = (id: string, rawAt: unknown, rawPrev: unknown, fallbackPrev: string) => {
      let ts = typeof rawAt === 'number' && rawAt > 0 ? rawAt : 0;
      let preview = typeof rawPrev === 'string' && rawPrev.length > 0 ? rawPrev : fallbackPrev;
      const live = liveActivity[id];
      if (live !== undefined && live.ts >= ts) { ts = live.ts; if (live.preview.length > 0) preview = live.preview; }
      return { ts, preview };
    };
    const sortEntries = (list: UnifiedChatEntry[]): UnifiedChatEntry[] => list.sort((a, b) => {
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
      const entry: UnifiedChatEntry = {
        id: bot.id, rowKey: bot.id, name: bot.name, isGroup: false,
        avatarUrl: focusHelpers.resolveBotAvatarUrl(bot, false),
        pinned: pinnedIds.includes(bot.id), lastMessageAt: ts, preview,
        badgeText: ws.length > 0 && ws !== 'default' ? ws : '', sortFallbackIdx: idx++,
      };
      entryById.set(bot.id, entry);
      const parentId = (bot.parentBotId ?? '').trim();
      if (parentId.length > 0 && parentId !== bot.id && botById.has(parentId)) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push(entry);
        childrenByParent.set(parentId, list);
      } else {
        roots.push(entry);
      }
    }
    // 共同参与群聊（sharedMemberBotIds）在对应好友下追加快捷引用行，点击直达原群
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
  }, [bots, groups, liveActivity, pinnedIds, searchText]);

  const openGroup = (g: apiClient.GroupRoomItem | null): void => { setEditingGroup(g); setModalOpen(true); };


  // 3. 渲染搜索头、混排会话行（含未读红点与右键菜单）及新建/群聊配置弹窗
  return (
    <section className="jb-sidebar__bots" aria-label="消息会话列表">
      <div className="jb-chatlist-head">
        <div className="jb-chatlist-head__search">
          <antdIcons.SearchOutlined className="jb-chatlist-head__search-icon" />
          <input
            type="text" className="jb-chatlist-head__input" value={searchText} placeholder={t('common.search')}
            aria-label={t('common.search')} onChange={(ev) => setSearchText(ev.target.value)} /></div>
        <antd.Dropdown
          trigger={['click']}
          menu={{
            items: [
              { key: 'new-bot', icon: <antdIcons.RobotOutlined />, label: '新建机器人 / 接入外部 Agent' },
              { key: 'new-group', icon: <antdIcons.TeamOutlined />, label: '发起多 AI 群聊' },],
            onClick: ({ key }) => {
              if (key === 'new-bot') setCreateBotOpen(true);
              else if (key === 'new-group') openGroup(null);},
          }}>
          <antd.Tooltip title="新建机器人 / 发起多 AI 群聊">
            <antd.Button type="text" size="small" icon={<antdIcons.PlusOutlined />} aria-label="新建机器人或发起多 AI 群聊" />
          </antd.Tooltip></antd.Dropdown>
        <antd.Tooltip title="刷新消息列表与当前会话">
          <antd.Button
            type="text" size="small" loading={loadingBots} icon={<antdIcons.ReloadOutlined />}
            aria-label="刷新消息列表与当前会话"
            onClick={() => {
              void loadBots();
              if (selectedBotId.length > 0) {
                void chatStoreMod.useChatStore.getState().loadBotMessages({ botId: selectedBotId, silent: false });
              }}} /></antd.Tooltip></div>

      <div className="jb-scroll-list jb-chatlist-scroll" role="listbox" aria-label="会话列表">
        {unifiedItems.length === 0 && (
          <div className="jb-empty-hint">{loadingBots ? '正在加载消息列表…' : '暂无匹配的会话'}</div>)}
        {(() => {
          const sumNestedUnread = (nodes: readonly UnifiedChatEntry[]): number => {
            let total = 0;
            for (const n of nodes) {
              if (!n.isLinked) total += unreadByBotId[n.id] ?? 0;
              if (n.children && n.children.length > 0) total += sumNestedUnread(n.children);
            }
            return total;
          };
          const renderNode = (entry: UnifiedChatEntry, depth: number): react.JSX.Element => {
            const children = entry.children ?? [];
            const hasChildren = children.length > 0;
            const isCollapsed = hasChildren && searchText.trim().length === 0
              && collapsedParentIds.includes(entry.id);
            const isActive = entry.id === selectedBotId;
            let unreadCount = 0;
            if (!entry.isLinked) unreadCount = unreadByBotId[entry.id] ?? 0;
            if (isCollapsed) unreadCount += sumNestedUnread(children);
            let unreadBadge = '';
            if (unreadCount > 99) unreadBadge = '99+';
            else if (unreadCount > 0) unreadBadge = String(unreadCount);
            const timeText = formatShortChatTime(entry.lastMessageAt);
            const pinLabel = entry.pinned ? '取消置顶' : '置顶';
            const menuItems = entry.isLinked ? [] : [{ key: 'pin', label: pinLabel }];
            if (entry.isGroup && entry.groupRef) menuItems.push({ key: 'edit-group', label: '群聊成员与代理设置' });
            let rowCls = 'jb-chatrow';
            if (depth === 1) rowCls = 'jb-chatrow jb-chatrow--child';
            else if (depth >= 2) rowCls = 'jb-chatrow jb-chatrow--child jb-chatrow--l3';
            if (entry.isLinked) rowCls += ' jb-chatrow--linked';
            let treeBtnText = `▾ ${String(children.length)}`;
            let treeBtnTip = '收起下级会话';
            let treeBtnAria = '收起子会话';
            if (isCollapsed) {
              treeBtnText = `▸ ${String(children.length)}`;
              treeBtnTip = '展开下级会话';
              treeBtnAria = '展开子会话';
            }
            const pinIcon = entry.pinned ? <antdIcons.PushpinFilled /> : <antdIcons.PushpinOutlined />;
            let childWrapCls = 'jb-chatrow-children';
            if (depth >= 1) childWrapCls = 'jb-chatrow-children jb-chatrow-children--l3';
            return (
              <react.Fragment key={entry.rowKey}>
                <antd.Dropdown
                  trigger={menuItems.length > 0 ? ['contextMenu'] : []}
                  menu={{
                    items: menuItems,
                    onClick: ({ key }) => {
                      if (key === 'pin') togglePin(entry.id);
                      else if (key === 'edit-group' && entry.groupRef) openGroup(entry.groupRef);
                    },
                  }}>
                  <div className={rowCls} data-active={isActive} data-pinned={entry.pinned}>
                    <button
                      type="button" role="option" aria-selected={isActive} className="jb-chatrow__main"
                      onClick={() => {
                        markRead(entry.id); chatStoreMod.switchActiveBot({ botId: entry.id });
                        props.onAfterSelect?.();
                      }}>
                      <span className="jb-chatrow__avatar" data-group={entry.isGroup} aria-hidden="true">
                        <img className="jb-avatar-gif" src={entry.avatarUrl} alt="" />
                        {unreadBadge.length > 0 && <span className="jb-chatrow__unread">{unreadBadge}</span>}
                      </span>
                      <span className="jb-chatrow__body">
                        <span className="jb-chatrow__top">
                          <span className="jb-chatrow__name" title={entry.name}>
                            {entry.pinned && (
                              <antdIcons.PushpinFilled className="jb-chatrow__pin-mark" aria-hidden="true" />
                            )}
                            {entry.isLinked && <span aria-hidden="true">🔗</span>}
                            <span className="jb-chatrow__label">{entry.name}</span>
                            {entry.badgeText.length > 0 && (
                              <span className="jb-chatrow__badge">{entry.badgeText}</span>
                            )}
                          </span>
                          {timeText.length > 0 && <span className="jb-chatrow__time">{timeText}</span>}
                        </span>
                        {entry.preview.length > 0 && (
                          <span className="jb-chatrow__preview" title={entry.preview}>{entry.preview}</span>
                        )}
                      </span>
                    </button>
                    <span className="jb-chatrow__actions">
                      {hasChildren && (
                        <antd.Tooltip title={treeBtnTip}>
                          <button
                            type="button" className="jb-chatrow__tree-btn" aria-label={treeBtnAria}
                            onClick={(ev) => { ev.stopPropagation(); toggleParentCollapse(entry.id); }}
                          >{treeBtnText}</button>
                        </antd.Tooltip>
                      )}
                      {!entry.isLinked && (
                        <antd.Tooltip title={pinLabel}>
                          <button
                            type="button" className="jb-chatrow__act-btn" data-pinned={entry.pinned}
                            aria-label={pinLabel}
                            onClick={(ev) => { ev.stopPropagation(); togglePin(entry.id); }}
                          >{pinIcon}</button>
                        </antd.Tooltip>
                      )}
                      {entry.isGroup && entry.groupRef && (
                        <antd.Tooltip title="群聊成员与代理设置">
                          <button
                            type="button" className="jb-chatrow__act-btn" aria-label={`配置群聊 ${entry.name}`}
                            onClick={(ev) => { ev.stopPropagation(); if (entry.groupRef) openGroup(entry.groupRef); }}
                          ><antdIcons.SettingOutlined /></button>
                        </antd.Tooltip>
                      )}
                    </span>
                  </div>
                </antd.Dropdown>
                {hasChildren && !isCollapsed && (
                  <div className={childWrapCls} role="group" aria-label={`${entry.name} 的下级会话`}>
                    {children.map((ch) => renderNode(ch, depth + 1))}
                  </div>
                )}
              </react.Fragment>
            );
          };
          return unifiedItems.map((item) => renderNode(item, 0));
        })()}
      </div>

      <botModals.GroupRoomModal
        open={modalOpen} editingGroup={editingGroup} onClose={() => setModalOpen(false)}
        onRequestCreateBot={() => setCreateBotOpen(true)}
        onSaved={({ group, isNew }) => void loadGroups({ silent: true }).then(() => {
          if (!isNew) return;
          chatStoreMod.switchActiveBot({ botId: group.id }); props.onAfterSelect?.();
        })}
        onDeleted={({ groupId }) => void loadGroups({ silent: true }).then(() => {
          const st = botStoreMod.useBotStore.getState();
          const fb = st.bots[0] ?? st.groups[0];
          if (st.selectedBotId === groupId && fb) chatStoreMod.switchActiveBot({ botId: fb.id });
        })} />
      <botModals.CreateBotModal
        open={createBotOpen} onClose={() => setCreateBotOpen(false)}
        onCreated={({ bot }) => void loadBots({ silent: true }).then(() => {
          chatStoreMod.switchActiveBot({ botId: bot.id }); props.onAfterSelect?.();
        })} /></section>);
}

//==========================================================
// 3. 对话工作区主视图容器组件
//==========================================================

/** 组装 bots-chat 插件完整工作区界面。挂载方：web/App.tsx。 */
export function BotsChatView(props: BotsChatViewProps): react.JSX.Element {
  // 1. 维护配置抽屉/群聊弹窗开关、侧栏收起态（支持 AI `ui_control` 远程折叠）与可拖宽侧栏尺寸
  const [configOpen, setConfigOpen] = react.useState<boolean>(false);
  const [groupModalOpen, setGroupModalOpen] = react.useState<boolean>(false);
  const [sidebarCollapsed, setSidebarCollapsed] = react.useState<boolean>(false);
  const groups = botStoreMod.useBotStore((s) => s.groups);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  const loadGroups = botStoreMod.useBotStore((s) => s.loadGroups);
  const activeGroup = react.useMemo(() => groups.find((item) => item.id === selectedBotId), [groups, selectedBotId]);

  react.useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      if (cmd !== undefined && typeof cmd.sidebarCollapsed === 'boolean') {
        setSidebarCollapsed(cmd.sidebarCollapsed);
      }
    };
    window.addEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
  }, []);

  const handleToggleTopConfig = (): void => {
    if (activeGroup !== undefined) { setConfigOpen(false); setGroupModalOpen(true); return; }
    setGroupModalOpen(false); setConfigOpen((prev) => !prev);
  };

  const sidebarResize = paneResize.usePaneResize({
    storageKey: paneResize.SIDEBAR_WIDTH_STORAGE_KEY, defaultWidth: paneResize.DEFAULT_SIDEBAR_WIDTH,
    minWidth: paneResize.MIN_SIDEBAR_WIDTH, getMaxWidth: () => paneResize.MAX_SIDEBAR_WIDTH, edge: 'right',});
  const sidebarClass = sidebarResize.isResizing ? 'jb-sidebar is-resizing' : 'jb-sidebar';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--right';
  if (sidebarResize.isResizing) resizerClass += ' is-active';


  // 2. 渲染左侧消息列表、中间连续聊天流与右侧管理抽屉/群聊配置弹窗
  return (
    <div className="jb-workspace">
      {!sidebarCollapsed && (
        <aside
          className={sidebarClass} style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }}
          aria-label="机器人侧边栏">
          <BotSidebar />
          <div
            className={resizerClass} role="separator" aria-orientation="vertical"
            aria-label="拖动调整左侧栏宽度（双击恢复默认）" title="拖动调整左侧栏宽度，双击恢复默认"
            onPointerDown={sidebarResize.handlePointerDown} onDoubleClick={sidebarResize.handleResetWidth} />
        </aside>
      )}
      {sidebarCollapsed && (
        <antd.Tooltip title="展开左侧机器人列表" placement="right">
          <button
            type="button" className="jb-sidebar-expand-tab" aria-label="展开左侧机器人列表"
            onClick={() => setSidebarCollapsed(false)}
          ><antdIcons.MenuUnfoldOutlined /></button>
        </antd.Tooltip>
      )}
      <antd.Drawer
        title="机器人列表" placement="left" size={288} open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}>
        <BotSidebar onAfterSelect={props.onCloseMobileSidebar} /></antd.Drawer>
      <chatPane.ChatPane configOpen={configOpen || groupModalOpen} onToggleConfig={handleToggleTopConfig} />
      <botModals.BotConfigDrawer open={configOpen && activeGroup === undefined} onClose={() => setConfigOpen(false)} />
      <botModals.GroupRoomModal
        open={groupModalOpen && activeGroup !== undefined} editingGroup={activeGroup ?? null}
        onClose={() => setGroupModalOpen(false)} onSaved={() => void loadGroups({ silent: true })}
        onDeleted={({ groupId }) => void loadGroups({ silent: true }).then(() => {
          const st = botStoreMod.useBotStore.getState();
          if (st.selectedBotId === groupId && st.bots[0]) chatStoreMod.switchActiveBot({ botId: st.bots[0].id });
        })} /></div>);
}
