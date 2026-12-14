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
import * as reactDom from 'react-dom';
import * as apiClient from './core/ApiClient.ts';
import * as httpBase from './core/HttpBase.ts';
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

const lv = <P extends object>(f: () => Promise<react.ComponentType<P>>) => (
  react.lazy(async () => ({ default: await f() }))
);
const LazyWorkspacesView = lv(async () => (await import('./plugins/workspaces/WorkspacesView.tsx')).WorkspacesView);
const LazyChecklistView = lv(async () => (await import('./plugins/checklist/ChecklistView.tsx')).ChecklistView);
const LazyKnowledgeView = lv(async () => (await import('./plugins/knowledge/KnowledgeView.tsx')).KnowledgeView);
const LazyModelTreeView = lv(async () => (await import('./plugins/model-tree/ModelTreeView.tsx')).ModelTreeView);
const LazySettingsView = lv(async () => (await import('./plugins/settings/SettingsView.tsx')).SettingsView);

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

interface VoiceSeg { readonly id: number; readonly text: string }
interface VoiceDecisionResp { readonly ok?: boolean; readonly action?: string; readonly mutated?: boolean; }
const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(lo, hi), Math.max(lo, v));

function GlobalRailVoiceControl(): react.JSX.Element {
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  const settingsSnapshot = uiStoreMod.useUiStore((s) => s.settingsSnapshot);
  const [segments, setSegments] = react.useState<readonly VoiceSeg[]>([]);
  const [livePartial, setLivePartial] = react.useState('');
  const [statusHint, setStatusHint] = react.useState('');
  const [pos, setPos] = react.useState(() => ({
    x: 68, y: Math.max(24, (typeof window === 'undefined' ? 800 : window.innerHeight) - 360),
  }));
  const segmentsRef = react.useRef<VoiceSeg[]>([]);
  const metaRef = react.useRef({ seq: 0, busy: false, rerun: false, force: false });
  const bodyRef = react.useRef<HTMLDivElement | null>(null);
  const dragRef = react.useRef<{ readonly dx: number; readonly dy: number } | null>(null);

  react.useEffect(() => {
    if (bots[0] && !selectedBotId) botStoreMod.useBotStore.getState().selectBot({ botId: bots[0].id });
  }, [bots, selectedBotId]);
  react.useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [segments, livePartial]);

  const voiceDefaultBot = apiClient.extractGeneralConfig({
    settings: settingsSnapshot, feishuStatus: undefined,
  }).voiceDefaultBot;
  const targetBot = react.useMemo(() => {
    const active = bots.find((b) => b.id === selectedBotId);
    if (active) return active;
    if (voiceDefaultBot) { const hit = bots.find((b) => b.id === voiceDefaultBot); if (hit) return hit; }
    return bots[0];
  }, [bots, selectedBotId, voiceDefaultBot]);
  const botRef = react.useRef(targetBot);
  botRef.current = targetBot;

  const pumpDecision = async (forceSend: boolean): Promise<void> => {
    const m = metaRef.current;
    if (m.busy) { m.rerun = true; if (forceSend) m.force = true; return; }
    const bot = botRef.current;
    const batch = [...segmentsRef.current];
    const batchText = batch.map((s) => s.text).join(' ').trim();
    if (!bot || !batchText) return;
    const subtractBatch = (): void => {
      const ids = new Set(batch.map((s) => s.id));
      segmentsRef.current = segmentsRef.current.filter((s) => !ids.has(s.id));
      setSegments([...segmentsRef.current]);
    };
    const sendDirect = async (hint: string): Promise<void> => {
      await flow.useChatStore.getState().sendMessage({
        botId: bot.id, botName: bot.name, model: bot.model, executionMode: 'auto', text: batchText,
      });
      subtractBatch(); setStatusHint(hint);
      if (botStoreMod.useBotStore.getState().selectedBotId !== bot.id) flow.switchActiveBot({ botId: bot.id });
    };
    m.busy = true; m.rerun = false; setStatusHint(forceSend ? '正在发送…' : 'AI 判定中…');
    try {
      if (forceSend) { await sendDirect('已发送到聊天区'); return; }
      const res = await httpBase.requestJson<VoiceDecisionResp>({
        path: './api/decision/evaluate', method: 'POST', body: { botId: bot.id, transcript: batchText },
        reason: '全局语控由 AI 判定意图并自动投递到聊天区', silent: true,
      });
      if (res.action === 'hold') { setStatusHint('AI 判断话未说完，继续说…'); return; }
      subtractBatch(); setStatusHint('已自动送入聊天区');
      if (botStoreMod.useBotStore.getState().selectedBotId !== bot.id) flow.switchActiveBot({ botId: bot.id });
      else void flow.useChatStore.getState().loadBotMessages({ botId: bot.id, silent: true });
    } catch { await sendDirect('已直发到聊天区'); }
    finally {
      m.busy = false; const nextForce = m.force; m.force = false;
      if ((m.rerun || nextForce) && segmentsRef.current.length > 0) { m.rerun = false; void pumpDecision(nextForce); }
    }
  };

  const pushSeg = (raw: string): void => {
    const clean = raw.trim();
    if (!clean) return;
    segmentsRef.current = [...segmentsRef.current, { id: ++metaRef.current.seq, text: clean }];
    setSegments([...segmentsRef.current]);
  };
  const { listening, connecting, start, stop } = flow.useVoiceInput({
    botId: targetBot?.id ?? '',
    onText: ({ text, final }) => {
      if (!final) { setLivePartial(text); return; }
      setLivePartial(''); pushSeg(text); void pumpDecision(false);
    },
  });

  const handleClear = (): void => { segmentsRef.current = []; setSegments([]); setLivePartial(''); setStatusHint(''); };
  const handleToggle = (): void => { if (listening || connecting) { stop(); return; } handleClear(); void start(); };
  const handleForceSend = (): void => {
    if (livePartial.trim()) { pushSeg(livePartial); setLivePartial(''); }
    void pumpDecision(true);
  };
  const onHeadDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.target instanceof HTMLElement && ev.target.closest('button')) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    dragRef.current = { dx: ev.clientX - pos.x, dy: ev.clientY - pos.y };
  };
  const onHeadMove = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return;
    setPos({
      x: clamp(ev.clientX - dragRef.current.dx, 8, window.innerWidth - 300),
      y: clamp(ev.clientY - dragRef.current.dy, 8, window.innerHeight - 284),
    });
  };

  const botLabel = targetBot?.name ?? '玄圭助手';
  const hasText = segments.length > 0 || livePartial.trim().length > 0;
  const committedText = segments.map((s) => s.text).join(' ');
  const liveText = committedText && livePartial ? ` ${livePartial}` : livePartial;
  let tip = `开启全局语控工作模式（默认指向：${botLabel}，可在「设置 → 常规」修改）`;
  if (listening) tip = `全局语控收音中（指向：${botLabel}），点击结束`;
  const footHint = statusHint || (connecting ? '连接语控中…' : '实时倾听中…');

  let floatPortal: react.ReactPortal | null = null;
  if ((listening || connecting) && typeof document !== 'undefined') {
    floatPortal = reactDom.createPortal(
      <div className="jb-voice-float-box" style={{ left: pos.x, top: pos.y }} role="status" aria-label="全局语控浮窗">
        <div className="jb-voice-float-box__head" onPointerDown={onHeadDown} onPointerMove={onHeadMove}
          onPointerUp={() => { dragRef.current = null; }} onPointerCancel={() => { dragRef.current = null; }}>
          <span className="jb-voice-float-box__dot" aria-hidden="true" />
          <img className="jb-voice-float-box__avatar" src={focusHelpers.resolveBotAvatarUrl(targetBot)} alt="" />
          <span className="jb-voice-float-box__title" title={`语控 → ${botLabel}`}>语控 → {botLabel}</span>
          <button type="button" className="jb-voice-float-box__stop" onClick={stop}>结束</button></div>
        <div ref={bodyRef} className="jb-voice-float-box__body">
          {!hasText && <span className="jb-voice-float-box__placeholder">
            请直接说话，文字将实时出现在这里，由 AI 自动判断发往聊天区…</span>}
          {hasText && (<>{committedText && <span className="jb-voice-float-box__committed">{committedText}</span>}
            {liveText && <span className="jb-voice-float-box__live">{liveText}</span>}
            <span className="jb-voice-float-box__caret" aria-hidden="true" /></>)}</div>
        <div className="jb-voice-float-box__foot">
          <span className="jb-voice-float-box__hint" title={footHint}>{footHint}</span>
          <div className="jb-voice-float-box__actions">
            <button type="button" className="jb-voice-float-box__send" disabled={!hasText}
              onClick={handleForceSend}>立即发送</button>
            <button type="button" className="jb-voice-float-box__clear" disabled={!hasText}
              onClick={handleClear}>清空</button></div></div></div>, document.body,
    );
  }

  return (
    <><antd.Tooltip title={tip} placement="right">
      <button type="button" className="jb-icon-rail__item jb-icon-rail__item--voice"
        data-listening={listening || connecting} disabled={!targetBot} aria-label={tip} onClick={handleToggle}>
        <span className="jb-icon-rail__icon" aria-hidden="true">
          {listening ? <antdIcons.AudioMutedOutlined /> : <antdIcons.AudioOutlined />}</span>
        <span className="jb-icon-rail__label">{listening ? '语控中' : '语控'}</span></button>
    </antd.Tooltip>{floatPortal}</>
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
