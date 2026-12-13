/**
 * 积木 AI 独立手机端根应用组件（390×844 触控优先 + 暗黑科技/护眼浅色双主题）。
 * 1. 鉴权与探活：托管首屏令牌门禁（`PcAuthGate`）、全局 401 监听、15 秒服务健康探活与按底部页签精准刷新。
 * 2. 视图与懒加载：首屏直出机器人流（`MobileBotsView`），工作区、工作清单与全屏轨迹弹层全部通过 `React.lazy` 按需拆包加载。
 * 3. 挂载方：`web/mobile/Main.tsx`，协同全站共享 Zustand Store 与 `MobileSharedParts.tsx`。
 */
import * as I from '@ant-design/icons';
import { App as AntdApp, ConfigProvider, Popconfirm, Spin, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { lazy, Suspense, useEffect, useState, type JSX } from 'react';
import { getSavedAuthToken, onUnauthorized } from '../core/ApiClient.ts';
import { logLine } from '../core/Logger.ts';
import { PcAuthGate } from '../shared/PcAuthGate.tsx';
import { useBotStore } from '../stores/BotStore.ts';
import { useChatStore } from '../stores/ChatStore.ts';
import { useChecklistStore } from '../stores/ChecklistStore.ts';
import { useSessionLogStore } from '../stores/SessionLogStore.ts';
import { ANTD_TOKENS_BY_THEME, useUiStore } from '../stores/UiStore.ts';
import { useWorkspaceStore } from '../stores/WorkspaceStore.ts';
import type { ActiveNavTab, MobileNavId } from '../types/Types.ts';
import { MobileIconBtn, useVisiblePoll } from './shared/MobileSharedParts.tsx';
import { MobileBotsView } from './views/bots/MobileBotsView.tsx';

//==========================================================
// 懒加载视图、导航常量与数据初始化/精准刷新逻辑
//==========================================================

/** 懒加载移动端非首屏视图与轨迹弹层，保持首屏机器人流秒开。 */
const LazyWs = lazy(() => import('./views/workspaces/MobileWorkspacesView.tsx'));
const LazyChk = lazy(() => import('./views/checklist/MobileChecklistView.tsx'));
const LazyKb = lazy(() => import('./views/knowledge/MobileKnowledgeView.tsx'));
const LazyMt = lazy(() => import('./views/model-tree/MobileModelTreeView.tsx'));
const LazyTrace = lazy(() => import('./shared/MobileTraceOverlay.tsx'));

/** 后端健康探活间隔（15 秒）、顶栏中文标题与底部五栏主导航配置。 */
const HEALTH_POLL_MS = 15_000;
const NAV_TITLE: Readonly<Partial<Record<ActiveNavTab, string>>> = {
  bots: '机器人', workspace: '工作区', checklist: '工作清单', knowledge: '知识库', 'model-tree': '模型树',
};
const NAV_ITEMS: readonly { readonly id: MobileNavId; readonly label: string; readonly icon: JSX.Element }[] = [
  { id: 'bots', label: '机器人', icon: <I.RobotOutlined /> },
  { id: 'workspace', label: '工作区', icon: <I.AppstoreOutlined /> },
  { id: 'checklist', label: '清单', icon: <I.CheckSquareOutlined /> },
  { id: 'knowledge', label: '知识库', icon: <I.ReadOutlined /> },
  { id: 'model-tree', label: '模型树', icon: <I.ApartmentOutlined /> },
];

/** 拉取服务健康摘要与全局模型/工具目录的并发任务组。 */
const buildCatalogTasks = (silent: boolean): Array<Promise<unknown>> => {
  const bs = useBotStore.getState();
  return [bs.loadHealth({ silent }), bs.loadModels({ silent: true }), bs.loadTools({ silent: true })];
};

/** 鉴权通过后并行拉取服务健康摘要、模型/工具目录、机器人连续聊天流、工作区与工作清单。 */
async function loadInitialMobileData(): Promise<void> {
  await Promise.all(buildCatalogTasks(true));
  const h = useBotStore.getState().health; const tasks: Array<Promise<unknown>> = [];
  if (h && (h.enabledNavs.includes('workspace') || h.capabilities.workspace !== false)) {
    tasks.push(useWorkspaceStore.getState().loadWorkspaces({ silent: true }));
  }
  if (h && (h.enabledNavs.includes('checklist') || h.capabilities.checklist !== false)) {
    tasks.push(useChecklistStore.getState().loadItems({ silent: true }));
  }
  const activeBotId = await useBotStore.getState().loadBots({ silent: true });
  await Promise.all(tasks);
  if (activeBotId) await useChatStore.getState().loadBotMessages({ botId: activeBotId, silent: true });
}

/** 顶栏全局「刷新」按钮唯一收口：按当前激活底部页签精准刷新对应 Store。 */
async function refreshActiveMobileView(): Promise<void> {
  // 1. 记录交互日志并启动服务健康、模型与工具目录刷新
  const nav = useUiStore.getState().activeNav;
  logLine({
    tag: 'ACTION', from: 'MobileApp', target: 'refreshActiveMobileView',
    reason: '用户在手机端点击顶栏刷新当前视图', detail: `nav=${nav}`,
  });
  const tasks = buildCatalogTasks(false);


  // 2. 依据当前激活底部页签追加对应业务数据刷新任务（含打开中的执行轨迹）
  if (nav === 'bots') {
    tasks.push(useBotStore.getState().loadBots().then((id) => (
      id ? useChatStore.getState().loadBotMessages({ botId: id }) : undefined
    )));
  } else if (nav === 'workspace') {
    const ws = useWorkspaceStore.getState();
    tasks.push(ws.loadWorkspaces({ silent: false }).then((id) => {
      if (!id) return undefined;
      const subs: Array<Promise<unknown>> = [ws.loadWorkspaceMap({ workspaceId: id, silent: false })];
      if (ws.filesDrawerOpen) {
        subs.push(ws.loadWorkspaceFiles({ workspaceId: id, subPath: ws.filesPath, silent: true }));
      }
      return Promise.all(subs);
    }));
  } else if (nav === 'checklist') { tasks.push(useChecklistStore.getState().loadItems({ silent: false })); }
  const log = useSessionLogStore.getState();
  if (log.open) tasks.push(log.refreshSessionLog({ silent: true }));
  await Promise.all(tasks);
}

//==========================================================
// 手机端主应用外壳与顶层根组件
//==========================================================

/** 手机端应用主壳体：处理鉴权门禁、顶栏/底栏、15 秒探活与三栏业务视图装配。 */
function MobileAppShell(): JSX.Element {
  // 1. 订阅界面导航/鉴权/在线态并绑定 401 监听、启动鉴权探测与 15 秒可见态探活
  const [refreshing, setRefreshing] = useState(false);
  const [extraRefreshTick, setExtraRefreshTick] = useState(0);
  const { activeNav, authState, theme, authMe, setActiveNav, toggleTheme, logout } = useUiStore();
  const online = useBotStore((s) => s.online); const caps = useBotStore((s) => s.health?.capabilities);
  const traceOpen = useSessionLogStore((s) => s.open);

  useEffect(() => {
    const unsub = onUnauthorized({
      listener: () => { useChatStore.getState().disposePolls(); useUiStore.getState().setUnauthorized(); },
    });
    void useUiStore.getState().checkAuthAndLoadPrefs().then((ok) => {
      if (ok) return loadInitialMobileData();
      return undefined;
    });
    return () => { useChatStore.getState().disposePolls(); unsub(); };
  }, []);
  useVisiblePoll(authState === 'authenticated', HEALTH_POLL_MS, () => {
    void useBotStore.getState().loadHealth({ silent: true });
  });


  // 2. 未鉴权时渲染令牌门禁；已鉴权时裁剪可见底栏并渲染顶栏、主视图与懒加载轨迹弹层
  if (authState !== 'authenticated') return <PcAuthGate onAuthenticated={() => void loadInitialMobileData()} />;
  let currentNav = activeNav;
  if (caps?.workspace === false && currentNav === 'workspace') currentNav = 'bots';
  if (caps?.checklist === false && currentNav === 'checklist') currentNav = 'bots';

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return; setRefreshing(true);
    try {
      await refreshActiveMobileView();
      setExtraRefreshTick((n) => n + 1);
    } finally { setRefreshing(false); }
  };
  const statusText = online ? '在线' : '离线';
  const themeLabel = theme === 'light' ? '切换暗黑科技主题' : '切换浅色主题';
  const showLogout = (authMe !== undefined && !authMe.isLocal) || getSavedAuthToken().length > 0;
  const visibleNavs = NAV_ITEMS.filter((it) => {
    if (caps === undefined) return true;
    if (it.id === 'bots') return caps.bots !== false;
    if (it.id === 'workspace') return caps.workspace !== false;
    if (it.id === 'checklist') return caps.checklist !== false;
    if (it.id === 'model-tree') return caps.modelTree !== false;
    return true;
  });

  return (
    <div className="jb-m-app-shell">
      <header className="jb-m-topbar">
        <div className="jb-m-topbar__left">
          <span className="jb-m-topbar__brand" aria-hidden="true">
            <img
              src="./avatars/brand-icon.png"
              alt=""
              style={{ width: 24, height: 24, borderRadius: 6, display: 'block' }}
            />
          </span>
          <span className="jb-m-topbar__title">{NAV_TITLE[activeNav] ?? '机器人'}</span>
          <span className={online ? 'jb-m-topbar__dot is-online' : 'jb-m-topbar__dot is-offline'}
            title={`服务状态：${statusText}`} aria-label={statusText} /></div>
        <div className="jb-m-topbar__actions">
          <MobileIconBtn label={themeLabel} title={themeLabel} onClick={toggleTheme}
            icon={theme === 'light' ? <I.MoonOutlined /> : <I.SunOutlined />} />
          <MobileIconBtn label="刷新当前视图" title="刷新当前视图" onClick={() => void handleRefresh()}
            icon={<I.ReloadOutlined spin={refreshing} />} />
          {showLogout && (
            <Popconfirm title="退出远端登录？" description="将清除本地保存的访问令牌并返回验证页。"
              okText="退出" cancelText="取消" onConfirm={logout}>
              <button type="button" className="jb-m-icon-btn jb-m-icon-btn--danger" aria-label="退出登录"
                title="退出登录"><I.LogoutOutlined /></button></Popconfirm>
          )}</div>
      </header>
      <main className="jb-m-main">
        {currentNav === 'bots' && <MobileBotsView />}
        <Suspense fallback={<div className="jb-m-center-state"><Spin /></div>}>
          {currentNav === 'workspace' && <LazyWs />}
          {currentNav === 'checklist' && <LazyChk />}
          {currentNav === 'knowledge' && <LazyKb refreshTick={extraRefreshTick} />}
          {currentNav === 'model-tree' && <LazyMt refreshTick={extraRefreshTick} />}
        </Suspense>
      </main>
      <nav className="jb-m-bottom-nav" aria-label="手机端主导航">
        {visibleNavs.map((it) => {
          const active = activeNav === it.id;
          return (
            <button key={it.id} type="button" aria-current={active ? 'page' : undefined}
              className={active ? 'jb-m-bottom-nav__item is-active' : 'jb-m-bottom-nav__item'}
              onClick={() => setActiveNav({ nav: it.id })}>
              <span className="jb-m-bottom-nav__icon" aria-hidden="true">{it.icon}</span>
              <span className="jb-m-bottom-nav__label">{it.label}</span></button>
          );
        })}
      </nav>
      {traceOpen && <Suspense fallback={null}><LazyTrace /></Suspense>}
    </div>
  );
}

/** 独立手机端顶层根组件：同步绑定 Ant Design 6 中文语言包、双主题算法与消息上下文。 */
export function App(): JSX.Element {
  const theme = useUiStore((s) => s.theme); const initTheme = useUiStore((s) => s.initThemeFromCache);
  useEffect(() => { initTheme(); }, [initTheme]);
  const algorithm = theme === 'light' ? antdTheme.defaultAlgorithm : antdTheme.darkAlgorithm;
  return (
    <ConfigProvider locale={zhCN} theme={{ algorithm, token: ANTD_TOKENS_BY_THEME[theme] }}>
      <AntdApp><MobileAppShell /></AntdApp>
    </ConfigProvider>
  );
}
