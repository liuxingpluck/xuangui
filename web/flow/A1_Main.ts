/** Web A1 · 桌面和手机都在这里校验登录、加载首屏、启动探活并在退出后停掉轮询。 */
import { useEffect } from 'react';
import { onUnauthorized } from '../core/ApiClient.ts';
import { startUiBridge } from '../core/UiBridgeClient.ts';
import type * as types from '../types/Types.ts';
import * as links from '../utils/CommonUtils.ts';
import { useBotStore } from '../stores/BotStore.ts';
import { useChatStore } from './B1_Chat.ts';
import { useChecklistStore } from '../stores/ChecklistStore.ts';
import { useUiStore } from '../stores/UiStore.ts';
import { useWorkspaceStore } from '../stores/WorkspaceStore.ts';


// ======================================= 启动与退出 =======================================
/** 401、主动退出和关闭页面都会停止聊天轮询。 */
export function useAppStartup({ mobile }: { mobile: boolean }): void {
  useEffect(() => {
    const applyDeepLinkNav = (): void => {
      const { nav = 'bots' } = links.readDeepLinkFromSearch();
      useUiStore.getState().setActiveNav({ nav });
    };
    applyDeepLinkNav();
    window.addEventListener('popstate', applyDeepLinkNav);
    window.addEventListener(links.DEEP_LINK_EVENT, applyDeepLinkNav);
    return () => {
      window.removeEventListener('popstate', applyDeepLinkNav);
      window.removeEventListener(links.DEEP_LINK_EVENT, applyDeepLinkNav);
    };
  }, []);

  const authorized = useUiStore((s) => s.authState === 'authenticated');
  useEffect(() => {
    let closed = false;
    const ui = useUiStore.getState();
    ui.initThemeFromCache();
    const unsubscribe = onUnauthorized({ listener: ui.setUnauthorized });
    void ui.checkAuthAndLoadPrefs().then((ok) => {
      if (ok && !closed) void loadInitialAppData();
    });
    return () => { closed = true; unsubscribe(); };
  }, []);


  useEffect(() => {
    if (!authorized) return;
    const stopBridge = startUiBridge({ platform: mobile ? 'mobile' : 'pc' });
    const timer = window.setInterval(() => {
      if (!mobile || !document.hidden) void useBotStore.getState().loadHealth({ silent: true });
    }, 15_000);
    return () => {
      stopBridge();
      window.clearInterval(timer);
      useChatStore.getState().disposePolls();
    };
  }, [authorized, mobile]);
}


// ======================================= 读取目录与首屏数据 =======================================
/** 双端统一按显式能力、旧版导航清单的顺序判断，精简探活不打开可选插件。 */
export function getNavigation(health: types.HealthInfo | undefined) {
  const caps = health?.capabilities;
  const enabled = health?.enabledNavs ?? [];
  return {
    bots: caps?.bots !== false,
    workspace: caps?.workspace ?? enabled.includes('workspace'),
    checklist: caps?.checklist ?? enabled.includes('checklist'),
    'model-tree': caps?.modelTree ?? enabled.includes('model-tree'),
    knowledge: true, settings: caps?.settings !== false, downloads: health?.publicDownloadEnabled !== false,
  };
}


/** 首屏和手动刷新共用健康状态、模型和工具目录。 */
export function loadCatalog({ silent }: { silent: boolean }) {
  const bots = useBotStore.getState();
  return Promise.all([
    bots.loadHealth({ silent }), bots.loadModels({ silent: true }), bots.loadTools({ silent: true }),
  ]);
}


/** 自动登录与令牌登录成功后都从这里进入。 */
export async function loadInitialAppData(): Promise<void> {
  const { authMe } = useUiStore.getState();
  if (!authMe) return;
  await loadCatalog({ silent: true });
  if (authMe !== useUiStore.getState().authMe) return;


  const { health, loadBots } = useBotStore.getState();
  const nav = getNavigation(health);
  const [botId] = await Promise.all([
    loadBots({ silent: true }),
    nav.workspace && useWorkspaceStore.getState().loadWorkspaces({ silent: true }),
    nav.checklist && useChecklistStore.getState().loadItems({ silent: true }),
  ]);
  if (authMe !== useUiStore.getState().authMe || !botId || useBotStore.getState().selectedBotId !== botId) return;
  await useChatStore.getState().loadBotMessages({ botId, silent: true });
}
