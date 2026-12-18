/**
 * 积木 AI 独立手机端根应用组件（390×844 触控优先 + 暗黑科技/护眼浅色双主题）。
 * 1. 鉴权与探活：托管首屏令牌门禁（`PcAuthGate`）、全局 401 监听、15 秒服务健康探活与按底部页签精准刷新。
 * 2. 视图与懒加载：首屏直出机器人流（`MobileBotsView`），工作区、工作清单与全屏轨迹弹层全部通过 `React.lazy` 按需拆包加载。
 * 3. 挂载方：`web/mobile/Main.tsx`，协同全站共享 Zustand Store 与 `MobileSharedParts.tsx`。
 */
import * as I from '@ant-design/icons';
import { App as AntdApp, ConfigProvider, Popconfirm, Spin, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { lazy, Suspense, useState, type JSX } from 'react';
import { getSavedAuthToken } from '../core/ApiClient.ts';
import { logLine, resolveApiRequestPath } from '../core/Logger.ts';
import { getNavigation, loadCatalog, loadInitialAppData, useAppStartup, useChatStore } from '../flow.ts';
import * as live from '../plugins/bots-chat/FocusStageHelpers.ts';
import * as guides from '../shared/FloatingGuideLayer.tsx';
import * as inApp from '../shared/InAppContentModal.tsx';
import * as localPreview from '../shared/LocalFsPreviewModal.tsx';
import * as markdown from '../shared/MarkdownBody.tsx';
import * as links from '../utils/CommonUtils.ts';
import { PcAuthGate } from '../shared/PcAuthGate.tsx';
import { useBotStore } from '../stores/BotStore.ts';
import { useChecklistStore } from '../stores/ChecklistStore.ts';
import { useSessionLogStore } from '../stores/SessionLogStore.ts';
import { ANTD_TOKENS_BY_THEME, useUiStore } from '../stores/UiStore.ts';
import { useWorkspaceStore } from '../stores/WorkspaceStore.ts';
import type { ActiveNavTab, MobileNavId } from '../types/Types.ts';
import { MobileIconBtn } from './shared/MobileSharedParts.tsx';
import { MobileBotsView } from './views/bots/MobileBotsView.tsx';


// ======================================= 懒加载视图、导航常量与数据初始化/精准刷新逻辑 =======================================

const LazyDownloadsView = lazy(async () => {
  const module = await import('../plugins/downloads/DownloadsView.tsx');
  return { default: module.DownloadsView };
});


function renderMarkdown(input: { markdownText: string; sessionId?: string }): JSX.Element {
  return <markdown.MarkdownBody {...input} />;
}


const LazyWs = lazy(() => import('./views/workspaces/MobileWorkspacesView.tsx'));
const LazyChk = lazy(() => import('./views/checklist/MobileChecklistView.tsx'));
const LazyKb = lazy(() => import('./views/knowledge/MobileKnowledgeView.tsx'));
const LazyMt = lazy(() => import('./views/model-tree/MobileModelTreeView.tsx'));
const LazyTrace = lazy(() => import('./shared/MobileTraceOverlay.tsx'));

const NAV_TITLE: Readonly<Partial<Record<ActiveNavTab, string>>> = {
  bots: '渠道', workspace: '工作区', checklist: '工作清单', knowledge: '知识库', 'model-tree': '模型树',
};
const NAV_ITEMS: readonly { readonly id: MobileNavId; readonly label: string; readonly icon: JSX.Element }[] = [
  { id: 'bots', label: '渠道', icon: <I.RobotOutlined /> },
  { id: 'workspace', label: '工作区', icon: <I.AppstoreOutlined /> },
  { id: 'checklist', label: '清单', icon: <I.CheckSquareOutlined /> },
  { id: 'knowledge', label: '知识库', icon: <I.ReadOutlined /> },
  { id: 'model-tree', label: '模型树', icon: <I.ApartmentOutlined /> },
];

async function refreshActiveMobileView(nav: ActiveNavTab): Promise<void> {
  logLine({
    tag: 'ACTION', from: 'MobileApp', target: 'refreshActiveMobileView',
    reason: '用户在手机端点击顶栏刷新当前视图', detail: `nav=${nav}`,
  });
  const tasks: Promise<unknown>[] = [loadCatalog({ silent: false })];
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


// ======================================= 手机端主应用外壳与顶层根组件 =======================================

function navigate(nav: ActiveNavTab): void {
  links.syncDeepLinkToUrl({ nav });
  useUiStore.getState().setActiveNav({ nav });
}


function MobileAppShell(): JSX.Element {
  const [refreshing, setRefreshing] = useState(false);
  const [extraRefreshTick, setExtraRefreshTick] = useState(0);
  const { activeNav, theme, authMe, toggleTheme, logout } = useUiStore();
  const online = useBotStore((s) => s.online);
  const caps = getNavigation(useBotStore((s) => s.health));
  const selectedBotId = useBotStore((s) => s.selectedBotId);
  const loadBots = useBotStore((s) => s.loadBots);
  live.useChatLiveAndUnread(loadBots, selectedBotId);
  const traceOpen = useSessionLogStore((s) => s.open);
  const visibleNavs = NAV_ITEMS.filter((it) => caps[it.id]);
  const currentNav = visibleNavs.find((it) => it.id === activeNav)?.id ?? visibleNavs[0]?.id ?? 'knowledge';

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    try { await refreshActiveMobileView(currentNav); setExtraRefreshTick((n) => n + 1); }
    finally { setRefreshing(false); }
  };
  const statusText = online ? '在线' : '离线';
  const themeLabel = theme === 'light' ? '切换暗黑科技主题' : '切换浅色主题';
  const showLogout = (authMe !== undefined && !authMe.isLocal) || getSavedAuthToken().length > 0;

  return (
    <div className="jb-m-app-shell">
      <header className="jb-m-topbar">
        <div className="jb-m-topbar__left">
          <span className="jb-m-topbar__brand" aria-hidden="true">
            <img src={resolveApiRequestPath('avatars/brand-icon.png')} alt=""
              style={{ width: 24, height: 24, borderRadius: 6, display: 'block' }} />
          </span>
          <span className="jb-m-topbar__title">{NAV_TITLE[currentNav] ?? '渠道'}</span>
          <span className={online ? 'jb-m-topbar__dot is-online' : 'jb-m-topbar__dot is-offline'}
            title={`服务状态：${statusText}`} aria-label={statusText} />
        </div>
        <div className="jb-m-topbar__actions">
          <MobileIconBtn label={themeLabel} title={themeLabel} onClick={toggleTheme}
            icon={theme === 'light' ? <I.MoonOutlined /> : <I.SunOutlined />} />
          <MobileIconBtn label="刷新当前视图" title="刷新当前视图" onClick={() => void handleRefresh()}
            icon={<I.ReloadOutlined spin={refreshing} />} />
          {showLogout && (
            <Popconfirm title="退出远端登录？" description="将清除本地保存的访问令牌并返回验证页。"
              okText="退出" cancelText="取消" onConfirm={logout}>
              <button type="button" className="jb-m-icon-btn jb-m-icon-btn--danger" aria-label="退出登录"
                title="退出登录"><I.LogoutOutlined /></button>
            </Popconfirm>
          )}
        </div>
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
          const active = currentNav === it.id;
          return (
            <button key={it.id} type="button" aria-current={active ? 'page' : undefined}
              className={active ? 'jb-m-bottom-nav__item is-active' : 'jb-m-bottom-nav__item'}
              onClick={() => navigate(it.id)}>
              <span className="jb-m-bottom-nav__icon" aria-hidden="true">{it.icon}</span>
              <span className="jb-m-bottom-nav__label">{it.label}</span>
            </button>
          );
        })}
      </nav>
      <inApp.InAppContentModal renderMarkdown={renderMarkdown} />
      <localPreview.LocalFsPreviewModal renderMarkdown={renderMarkdown} />
      <guides.FloatingGuideLayer />
      {traceOpen && <Suspense fallback={null}><LazyTrace /></Suspense>}
    </div>
  );
}

/** 独立手机端顶层根组件：同步绑定 Ant Design 6 中文语言包、双主题算法与消息上下文。 */
export function App(): JSX.Element {
  const theme = useUiStore((s) => s.theme);
  const activeNav = useUiStore((s) => s.activeNav);
  const authorized = useUiStore((s) => s.authState === 'authenticated');
  useAppStartup({ mobile: true });
  let shell = <MobileAppShell />;
  if (activeNav === 'downloads') {
    shell = (
      <Suspense fallback={<div className="jb-m-center-state"><Spin /></div>}>
        <LazyDownloadsView standalonePublic onEnterConsole={() => navigate('bots')} />
      </Suspense>
    );
  } else if (!authorized) {
    shell = <PcAuthGate onAuthenticated={() => void loadInitialAppData()} />;
  }
  const algorithm = theme === 'light' ? antdTheme.defaultAlgorithm : antdTheme.darkAlgorithm;
  return (
    <ConfigProvider locale={zhCN} theme={{ algorithm, token: ANTD_TOKENS_BY_THEME[theme] }}>
      <AntdApp>{shell}</AntdApp>
    </ConfigProvider>
  );
}
