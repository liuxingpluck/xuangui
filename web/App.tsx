/**
 * 积木 AI 桌面/响应式前端主应用外壳与最左侧竖排图标导航栏装配入口。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import type * as antdLocaleTypes from 'antd/es/locale';
import enUS from 'antd/locale/en_US';
import jaJP from 'antd/locale/ja_JP';
import zhCN from 'antd/locale/zh_CN';
import zhTW from 'antd/locale/zh_TW';
import * as react from 'react';
import * as apiClient from './core/ApiClient.ts';
import * as logger from './core/Logger.ts';
import * as flow from './flow.ts';
import * as i18nStoreMod from './i18n/I18nStore.ts';
import * as botsChatView from './plugins/bots-chat/BotsChatView.tsx';
import * as focusHelpers from './plugins/bots-chat/FocusStageHelpers.ts';
import * as guideModal from './plugins/guide/InteractiveGuideModal.tsx';
import * as inAppModal from './shared/InAppContentModal.tsx';
import * as markdownBody from './shared/MarkdownBody.tsx';
import * as pcAuthGate from './shared/PcAuthGate.tsx';
import * as botStoreMod from './stores/BotStore.ts';
import * as checklistStoreMod from './stores/ChecklistStore.ts';
import * as uiStoreMod from './stores/UiStore.ts';
import type * as types from './types/Types.ts';
import * as deepLinkUtils from './utils/CommonUtils.ts';


// ======================================= 全局常量、懒加载视图与类型定义 =======================================

const GUIDE_STEP_COUNT = 4;
const CHUNK_RELOAD_GUARD_MS = 15_000;
const CHUNK_RELOAD_KEY = 'jb:chunk-reload-at';
const ANTD_LOCALE_MAP: Readonly<Record<i18nStoreMod.AppLocale, antdLocaleTypes.Locale>> = {
  'zh-CN': zhCN, 'zh-TW': zhTW, 'en-US': enUS, 'ja-JP': jaJP,
};

const LazyWorkspacesView = react.lazy(async () => ({
  default: (await import('./plugins/workspaces/WorkspacesView.tsx')).WorkspacesView,
}));
const LazyChecklistView = react.lazy(async () => ({
  default: (await import('./plugins/checklist/ChecklistView.tsx')).ChecklistView,
}));
const LazyKnowledgeView = react.lazy(async () => ({
  default: (await import('./plugins/knowledge/KnowledgeView.tsx')).KnowledgeView,
}));
const LazyModelTreeView = react.lazy(async () => ({
  default: (await import('./plugins/model-tree/ModelTreeView.tsx')).ModelTreeView,
}));
const LazySettingsView = react.lazy(async () => ({
  default: (await import('./plugins/settings/SettingsView.tsx')).SettingsView,
}));

function isChunkLoadError(err: unknown): boolean {
  const msg = deepLinkUtils.extractErrorMessage({ err, fallback: '' });
  return /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/iu.test(msg);
}

/** 懒加载业务视图错误边界：捕获热更新 chunk 失效或子视图异常。 */
class LazyViewErrorBoundary extends react.Component<
  { readonly children: react.ReactNode }, { readonly errorText: string }
> {
  constructor(props: { readonly children: react.ReactNode }) {
    super(props);
    this.state = { errorText: '' };
  }
  static getDerivedStateFromError(err: unknown): { readonly errorText: string } {
    return { errorText: deepLinkUtils.extractErrorMessage({ err, fallback: '视图加载失败' }) };
  }
  override componentDidCatch(err: unknown): void {
    const msg = deepLinkUtils.extractErrorMessage({ err, fallback: '未知视图异常' });
    logger.logLine({
      tag: 'ERROR', from: 'App', target: 'LazyViewErrorBoundary',
      reason: '捕获懒加载子视图渲染或分块加载异常', detail: msg.slice(0, 200),
    });
    if (!isChunkLoadError(err) || typeof window === 'undefined') return;
    try {
      const lastTs = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? '0');
      if (!Number.isFinite(lastTs) || Date.now() - lastTs > CHUNK_RELOAD_GUARD_MS) {
        window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
        window.location.reload();
      }
    } catch { /* 受限存储由手动按钮兜底 */ }
  }
  override render(): react.ReactNode {
    if (!this.state.errorText) return this.props.children;
    return (
      <div className="jb-chunk-fallback" role="alert">
        <div className="jb-chunk-fallback__card">
          <h3 className="jb-chunk-fallback__title">界面资源已更新或加载中断</h3>
          <p className="jb-chunk-fallback__desc">
            检测到前端模块未同步（{this.state.errorText.slice(0, 120)}），点击下方按钮刷新即可恢复。
          </p>
          <antd.Button type="primary" icon={<antdIcons.ReloadOutlined />}
            onClick={() => window.location.reload()}>立即刷新界面</antd.Button>
        </div>
      </div>
    );
  }
}

function RailItemBtn(props: {
  readonly tooltip: string; readonly ariaLabel: string; readonly label: string;
  readonly icon: react.JSX.Element; readonly active?: boolean; readonly action?: boolean;
  readonly disabled?: boolean; readonly badge?: string; readonly onClick: () => void;
}): react.JSX.Element {
  const cls = props.action ? 'jb-icon-rail__item jb-icon-rail__item--action' : 'jb-icon-rail__item';
  return (
    <antd.Tooltip title={props.tooltip} placement="right">
      <button type="button" className={cls} data-active={props.active}
        aria-current={props.active ? 'page' : undefined} aria-label={props.ariaLabel}
        disabled={props.disabled} onClick={props.onClick}>
        <span className="jb-icon-rail__icon" aria-hidden="true">{props.icon}</span>
        <span className="jb-icon-rail__label">{props.label}</span>
        {props.badge && <span className="jb-icon-rail__badge">{props.badge}</span>}
      </button>
    </antd.Tooltip>
  );
}


// ======================================= 全局语音指令 =======================================

function GlobalRailVoiceControl(): react.JSX.Element {
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const settingsSnapshot = uiStoreMod.useUiStore((s) => s.settingsSnapshot);
  const [pinnedIds, setPinnedIds] = react.useState<readonly string[]>(() => focusHelpers.readPinnedBotIds());
  const [caption, setCaption] = react.useState('');
  react.useEffect(() => {
    const onPinChanged = (): void => setPinnedIds(focusHelpers.readPinnedBotIds());
    window.addEventListener(focusHelpers.PINNED_CHANGED_EVENT, onPinChanged);
    return () => window.removeEventListener(focusHelpers.PINNED_CHANGED_EVENT, onPinChanged);
  }, []);

  const voiceDefaultBot = apiClient.extractGeneralConfig({
    settings: settingsSnapshot, feishuStatus: undefined,
  }).voiceDefaultBot;
  const targetBot = react.useMemo(() => {
    if (voiceDefaultBot) { const hit = bots.find((b) => b.id === voiceDefaultBot); if (hit) return hit; }
    for (const pid of pinnedIds) { const hit = bots.find((b) => b.id === pid); if (hit) return hit; }
    return bots.find((b) => b.id === 'xiaohe') ?? bots[0];
  }, [bots, pinnedIds, voiceDefaultBot]);

  const { listening, connecting, start, stop } = flow.useVoiceInput({
    botId: targetBot?.id ?? '',
    onText: ({ text, final }) => {
      setCaption(final ? `已发出：${text}` : text);
      if (final && targetBot) {
        void flow.useChatStore.getState().sendMessage({
          botId: targetBot.id, botName: targetBot.name, model: targetBot.model, executionMode: 'auto', text,
        });
      }
    },
  });

  const botLabel = targetBot?.name ?? '萧何';
  let tip = `开启全局离线语音模式（默认指向：${botLabel}，可在「设置 → 常规」修改）`;
  if (listening) tip = `全局语音收音中（指向：${botLabel}），点击结束`;
  const handleToggle = (): void => {
    if (listening || connecting) stop();
    else { setCaption(''); void start(); }
  };

  return (
    <>
      <antd.Tooltip title={tip} placement="right">
        <button type="button" className="jb-icon-rail__item jb-icon-rail__item--voice"
          data-listening={listening || connecting} disabled={!targetBot} aria-label={tip} onClick={handleToggle}>
          <span className="jb-icon-rail__icon" aria-hidden="true">
            {listening ? <antdIcons.AudioMutedOutlined /> : <antdIcons.AudioOutlined />}
          </span>
          <span className="jb-icon-rail__label">{listening ? '收音中' : '口喷'}</span>
        </button>
      </antd.Tooltip>
      {(listening || connecting) && (
        <div className="jb-global-voice-hud" role="status" aria-label="全局离线语音实时状态">
          <img className="jb-global-voice-hud__avatar" src={focusHelpers.resolveBotAvatarUrl(targetBot)} alt="" />
          <span className="jb-global-voice-hud__dot" aria-hidden="true" />
          <span className="jb-global-voice-hud__target">→ {botLabel}</span>
          <span className="jb-global-voice-hud__caption" title={caption}>{caption || '离线倾听中…'}</span>
          <button type="button" className="jb-global-voice-hud__btn" onClick={() => {
            if (targetBot) flow.switchActiveBot({ botId: targetBot.id });
            uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'bots' });
          }}>看对话</button>
          <button type="button" className="jb-global-voice-hud__stop" onClick={stop}>结束</button>
        </div>
      )}
    </>
  );
}

const renderModalMarkdown = (
  input: { readonly markdownText: string; readonly sessionId?: string },
): react.JSX.Element => (
  <markdownBody.MarkdownBody markdownText={input.markdownText} sessionId={input.sessionId} />
);


// ======================================= 主应用外壳与顶层根组件 =======================================

function AppShell(): react.JSX.Element {
  const { t } = i18nStoreMod.useI18n();
  const [mobileSidebarOpen, setMobileSidebarOpen] = react.useState(false);
  const [refreshing, setRefreshing] = react.useState(false);
  const ui = uiStoreMod.useUiStore();
  const health = botStoreMod.useBotStore((s) => s.health);
  const online = botStoreMod.useBotStore((s) => s.online);
  const loadBots = botStoreMod.useBotStore((s) => s.loadBots);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  focusHelpers.useChatLiveAndUnread(loadBots, selectedBotId);

  const versionLabel = health?.version ? ` V${health.version}` : '';
  const healthDotClass = online ? 'jb-status-dot jb-status-dot--ok' : 'jb-status-dot jb-status-dot--err';
  let healthText = t('health.offline');
  if (online) {
    healthText = t('health.online');
    if (health && health.port > 0) healthText = t('health.onlinePort', { port: String(health.port) });
  }
  const brandTitle = t('brand.titlePattern', { brand: t('brand.name'), version: versionLabel, health: healthText });
  const wsNavEnabled = health !== undefined
    && (health.enabledNavs.includes('workspace') || health.capabilities.workspace);
  const clNavEnabled = health !== undefined
    && (health.enabledNavs.includes('checklist') || health.capabilities.checklist !== false);
  const modelTreeNavEnabled = !health
    || health.enabledNavs.includes('model-tree') || health.capabilities.modelTree === true;

  let currentNav = ui.activeNav;
  if (health && !wsNavEnabled && currentNav === 'workspace') currentNav = 'bots';
  if (health && !clNavEnabled && currentNav === 'checklist') currentNav = 'bots';

  type NavItem = {
    readonly value: types.ActiveNavTab; readonly label: string; readonly shortLabel: string;
    readonly tooltip: string; readonly icon: react.JSX.Element;
  };
  const navItems: NavItem[] = [{
    value: 'bots', label: t('nav.bots'), shortLabel: t('nav.bots'),
    tooltip: t('nav.botsTooltip'), icon: <antdIcons.RobotOutlined />,
  }];
  if (wsNavEnabled) {
    navItems.push({
      value: 'workspace', label: t('nav.workspace'), shortLabel: t('nav.workspace'),
      tooltip: t('nav.workspaceTooltip'), icon: <antdIcons.FolderOpenOutlined />,
    });
  }
  if (clNavEnabled) {
    navItems.push({
      value: 'checklist', label: t('nav.checklist'), shortLabel: t('nav.checklistShort'),
      tooltip: t('nav.checklistTooltip'), icon: <antdIcons.CheckSquareOutlined />,
    });
  }
  navItems.push({
    value: 'knowledge', label: t('nav.knowledge'), shortLabel: t('nav.knowledge'),
    tooltip: t('nav.knowledgeTooltip'), icon: <antdIcons.ReadOutlined />,
  });
  if (modelTreeNavEnabled) {
    navItems.push({
      value: 'model-tree', label: t('nav.modelTree'), shortLabel: t('nav.modelTree'),
      tooltip: t('nav.modelTreeTooltip'), icon: <antdIcons.ApartmentOutlined />,
    });
  }

  const isLight = ui.theme === 'light';
  const themeTooltip = isLight ? t('nav.themeDarkTooltip') : t('nav.themeLightTooltip');
  const doneGuideCount = Array.isArray(ui.guideCompleted) ? ui.guideCompleted.length : 0;

  const handleUnifiedRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    logger.logLine({
      tag: 'ACTION', from: 'App', target: 'handleUnifiedRefresh',
      reason: '用户点击左下角统一刷新，重读配置并重载页面', detail: `nav=${currentNav}`,
    });
    try { await apiClient.reloadSettings(); } catch { /* 离线忽略 */ }
    try { await botStoreMod.useBotStore.getState().loadHealth({ silent: true }); } catch { /* 忽略探活异常 */ }
    setRefreshing(false);
    window.location.reload();
  };

  const handleSelectNav = (nav: types.ActiveNavTab): void => {
    if (nav === 'checklist' && currentNav !== 'checklist') {
      deepLinkUtils.syncDeepLinkToUrl({
        nav: 'checklist', item: checklistStoreMod.useChecklistStore.getState().selectedItemId,
      });
    } else if (nav === 'knowledge' && currentNav !== 'knowledge') {
      deepLinkUtils.syncDeepLinkToUrl({ nav: 'knowledge' });
    } else if (nav !== 'checklist' && nav !== 'knowledge') {
      deepLinkUtils.syncDeepLinkToUrl({ nav });
    }
    ui.setActiveNav({ nav });
    setMobileSidebarOpen(false);
  };

  const sidebarProps = { mobileSidebarOpen, onCloseMobileSidebar: () => setMobileSidebarOpen(false) };
  let guideBadge: string | undefined;
  if (doneGuideCount < GUIDE_STEP_COUNT) guideBadge = `${String(doneGuideCount)}/${String(GUIDE_STEP_COUNT)}`;
  const themeIcon = isLight ? <antdIcons.MoonOutlined /> : <antdIcons.SunOutlined />;

  return (
    <div className="jb-app-frame">
      <header className="jb-mobile-topbar" aria-label={t('nav.mobileTopbarAria')}>
        <div className="jb-mobile-topbar__left">
          {currentNav !== 'settings' && (
            <antd.Button type="text" size="small" className="jb-mobile-topbar__trigger"
              icon={<antdIcons.MenuOutlined />} aria-label={t('nav.mobileMenuAria')}
              onClick={() => setMobileSidebarOpen(true)} />
          )}
          <span className="jb-mobile-topbar__logo" aria-hidden="true">
            <img src="./avatars/brand-icon.png" alt="" className="jb-brand-icon-img" />
          </span>
          <span className="jb-mobile-topbar__title">{t('brand.name')}</span>
        </div>
        <span className="jb-mobile-topbar__health" aria-label={t('health.statusAria')}>
          <span className={healthDotClass} aria-hidden="true" /><span>{healthText}</span>
        </span>
      </header>

      <div className="jb-main-shell">
        <nav className="jb-icon-rail" aria-label={t('nav.mainRailAria')}>
          <div className="jb-icon-rail__brand" title={brandTitle} aria-label={brandTitle}>
            <span className="jb-icon-rail__logo" aria-hidden="true">
              <img src="./avatars/brand-icon.png" alt="" className="jb-brand-icon-img" />
            </span>
            <span className={`jb-icon-rail__status ${healthDotClass}`} aria-hidden="true" />
          </div>
          <div className="jb-icon-rail__list">
            {navItems.map((item) => (
              <RailItemBtn key={item.value} tooltip={item.tooltip} ariaLabel={item.label} label={item.shortLabel}
                icon={item.icon} active={currentNav === item.value} onClick={() => handleSelectNav(item.value)} />
            ))}
          </div>
          <div className="jb-icon-rail__footer">
            <GlobalRailVoiceControl />
            <RailItemBtn action disabled={refreshing} tooltip={t('nav.refreshTooltip')} ariaLabel={t('nav.refreshAria')}
              label={t('nav.refresh')} icon={<antdIcons.ReloadOutlined spin={refreshing} />}
              onClick={() => void handleUnifiedRefresh()} />
            <RailItemBtn action tooltip={themeTooltip} ariaLabel={themeTooltip}
              label={isLight ? t('nav.themeDarkShort') : t('nav.themeLightShort')}
              icon={themeIcon} onClick={ui.toggleTheme} />
            <RailItemBtn action
              tooltip={t('nav.guideTooltip', { done: String(doneGuideCount), total: String(GUIDE_STEP_COUNT) })}
              ariaLabel={t('nav.guideAria')} label={t('nav.guide')} icon={<antdIcons.CompassOutlined />}
              badge={guideBadge} onClick={() => ui.setGuideOpen({ open: true })} />
            <RailItemBtn tooltip={t('nav.settingsTooltip')} ariaLabel={t('nav.settingsAria')} label={t('nav.settings')}
              icon={<antdIcons.SettingOutlined />} active={currentNav === 'settings'}
              onClick={() => handleSelectNav('settings')} />
          </div>
        </nav>

        <div className="jb-main-content">
          {currentNav === 'bots' && <botsChatView.BotsChatView {...sidebarProps} />}
          <LazyViewErrorBoundary>
            <react.Suspense fallback={<div className="jb-view-loading"><antd.Spin /></div>}>
              {currentNav === 'workspace' && <LazyWorkspacesView {...sidebarProps} />}
              {currentNav === 'checklist' && <LazyChecklistView {...sidebarProps} />}
              {currentNav === 'knowledge' && <LazyKnowledgeView {...sidebarProps} />}
              {currentNav === 'model-tree' && <LazyModelTreeView {...sidebarProps} />}
              {currentNav === 'settings' && <LazySettingsView />}
            </react.Suspense>
          </LazyViewErrorBoundary>
        </div>
      </div>

      {ui.guideOpen && <guideModal.InteractiveGuideModal />}
      <inAppModal.InAppContentModal renderMarkdown={renderModalMarkdown} />
    </div>
  );
}


// ======================================= 桌面入口和登录 =======================================

/** 顶层根组件：同步绑定 Ant Design 6 主题算法与消息上下文。 */
export function App(): react.JSX.Element {
  const theme = uiStoreMod.useUiStore((s) => s.theme);
  const authorized = uiStoreMod.useUiStore((s) => s.authState === 'authenticated');
  const { locale } = i18nStoreMod.useI18n();

  react.useEffect(() => {
    const applyDeepLinkNav = (): void => {
      const link = deepLinkUtils.readDeepLinkFromSearch();
      if (link.nav !== undefined) uiStoreMod.useUiStore.getState().setActiveNav({ nav: link.nav });
    };
    applyDeepLinkNav();
    window.addEventListener('popstate', applyDeepLinkNav);
    window.addEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLinkNav);
    return () => {
      window.removeEventListener('popstate', applyDeepLinkNav);
      window.removeEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLinkNav);
    };
  }, []);
  flow.useAppStartup({ mobile: false });

  const algorithm = theme === 'light' ? antd.theme.defaultAlgorithm : antd.theme.darkAlgorithm;
  let shell = <AppShell />;
  if (!authorized) shell = <pcAuthGate.PcAuthGate onAuthenticated={() => void flow.loadInitialAppData()} />;
  return (
    <antd.ConfigProvider theme={{ algorithm, token: uiStoreMod.ANTD_TOKENS_BY_THEME[theme] }}
      locale={ANTD_LOCALE_MAP[locale]}>
      <antd.App>{shell}</antd.App>
    </antd.ConfigProvider>
  );
}
