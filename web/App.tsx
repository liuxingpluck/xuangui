/**
 * 积木 AI 桌面/响应式前端主应用外壳与最左侧竖排图标导航栏装配入口。
 * 1. 核心职责：管理全局登录鉴权门禁、15 秒服务健康探活、URL 深链同步与全局 AntD 主题/多语言上下文。
 * 2. 布局结构：桌面端采用 56px 左侧图标栏（品牌状态、业务导航、统一刷新/主题/引导/设置）；窄屏（<= 768px）展示极简顶栏。
 * 3. 懒加载策略：非首屏视图（工作区、工作清单、知识库、设置、新手引导）全部通过 React.lazy 按需拆包加载。
 * 4. 导出与协作：导出根组件 App；由 web/Main.tsx 挂载，协同 UiStore/BotStore/ChatStore/WorkspaceStore/ChecklistStore。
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
import * as i18nStoreMod from './i18n/I18nStore.ts';
import * as botsChatView from './plugins/bots-chat/BotsChatView.tsx';
import * as focusHelpers from './plugins/bots-chat/FocusStageHelpers.ts';
import * as guideModal from './plugins/guide/InteractiveGuideModal.tsx';
import * as inAppModal from './shared/InAppContentModal.tsx';
import * as markdownBody from './shared/MarkdownBody.tsx';
import * as pcAuthGate from './shared/PcAuthGate.tsx';
import * as botStoreMod from './stores/BotStore.ts';
import * as chatStoreMod from './stores/ChatStore.ts';
import * as checklistStoreMod from './stores/ChecklistStore.ts';
import * as uiStoreMod from './stores/UiStore.ts';
import * as workspaceStoreMod from './stores/WorkspaceStore.ts';
import type * as types from './types/Types.ts';
import * as deepLinkUtils from './utils/CommonUtils.ts';

//==========================================================
// 全局常量、懒加载视图与类型定义
//==========================================================

/** 交互式新手引导总步骤数。 */
const GUIDE_STEP_COUNT = 4;

/** 后端健康探活轮询间隔（毫秒）。 */
const HEALTH_POLL_MS = 15_000;

/** 懒加载非首屏重型业务视图，按导航切入时按需拉取独立代码块。 */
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

/** 前端分块加载失败自动重载防抖窗口（毫秒）与会话存储键。 */
const CHUNK_RELOAD_GUARD_MS = 15_000;
const CHUNK_RELOAD_KEY = 'jb:chunk-reload-at';

/** 判断异常是否属于前端热更新后的动态分块（chunk）拉取失败。 */
function isChunkLoadError(err: unknown): boolean {
  const msg = deepLinkUtils.extractErrorMessage({ err, fallback: '' });
  return /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/iu.test(msg);
}

/** 懒加载视图错误边界属性契约。 */
interface LazyViewBoundaryProps {
  readonly children: react.ReactNode; /** 被保护的子视图子树 */
}

/** 懒加载视图错误边界内部状态契约。 */
interface LazyViewBoundaryState {
  readonly errorText: string; /** 捕获到的错误摘要（空串表示正常） */
}

/** 懒加载业务视图错误边界：捕获热更新 chunk 失效或子视图异常，绝不让整页变空白。 */
class LazyViewErrorBoundary extends react.Component<LazyViewBoundaryProps, LazyViewBoundaryState> {
  /** 构造错误边界初始正常态。 */
  constructor(props: LazyViewBoundaryProps) {
    super(props);
    this.state = { errorText: '' };
  }

  /** 子树抛错时派生降级展示文案。 */
  static getDerivedStateFromError(err: unknown): LazyViewBoundaryState {
    const msg = deepLinkUtils.extractErrorMessage({ err, fallback: '视图加载失败' });
    return { errorText: msg };
  }

  /** 记录错误日志；若命中热更新分块失效则按 15 秒防抖自动刷新一次同步最新前端资源。 */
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
    } catch { /* 受限存储环境交由下方手动刷新按钮兜底 */ }
  }

  /** 渲染正常子树或热更新恢复提示卡片。 */
  override render(): react.ReactNode {
    if (!this.state.errorText) return this.props.children;
    return (
      <div className="jb-chunk-fallback" role="alert">
        <div className="jb-chunk-fallback__card">
          <h3 className="jb-chunk-fallback__title">界面资源已更新或加载中断</h3>
          <p className="jb-chunk-fallback__desc">
            检测到前端模块未同步（{this.state.errorText.slice(0, 120)}），点击下方按钮刷新即可恢复。
          </p>
          <antd.Button
            type="primary" icon={<antdIcons.ReloadOutlined />}
            onClick={() => window.location.reload()}
          >
            立即刷新界面
          </antd.Button>
        </div>
      </div>
    );
  }
}

/** Ant Design 6 区域语言包映射表。 */
const ANTD_LOCALE_MAP: Readonly<Record<i18nStoreMod.AppLocale, antdLocaleTypes.Locale>> = {
  'zh-CN': zhCN, 'zh-TW': zhTW, 'en-US': enUS, 'ja-JP': jaJP,
};

/** 左侧竖排图标导航栏单条入口配置结构。 */
interface IconRailNavItem {
  readonly value: types.ActiveNavTab; /** 导航页签唯一标识 */
  readonly label: string;             /** 无障碍朗读完整名称 */
  readonly shortLabel: string;        /** 图标下方短标签 */
  readonly tooltip: string;           /** 右侧悬浮提示文案 */
  readonly icon: react.JSX.Element;   /** 导航图标元素 */
}

//==========================================================
// 启动引导数据拉取与公共弹窗 Markdown 渲染委托
//==========================================================

/**
 * 鉴权通过后并行拉取服务健康摘要、模型/工具目录、机器人连续流、工作区列表与工作清单。
 * 由 AppShell 首屏引导与 PcAuthGate 登录成功回调调用。
 * @returns 初始化完成承诺。
 */
async function loadInitialAppData(): Promise<void> {
  // 1. 并行加载基础元数据（健康探活、模型列表、工具目录）
  const botStore = botStoreMod.useBotStore.getState();
  await Promise.all([
    botStore.loadHealth({ silent: true }),
    botStore.loadModels({ silent: true }),
    botStore.loadTools({ silent: true }),
  ]);


  // 2. 按服务端能力开关决定是否并发拉取工作区与工作清单数据
  const h = botStoreMod.useBotStore.getState().health;
  const wsEnabled = h !== undefined && (h.enabledNavs.includes('workspace') || h.capabilities.workspace);
  const clEnabled = h !== undefined && (h.enabledNavs.includes('checklist') || h.capabilities.checklist === true);
  let wsPromise: Promise<string> = Promise.resolve('');
  if (wsEnabled) wsPromise = workspaceStoreMod.useWorkspaceStore.getState().loadWorkspaces({ silent: true });
  let clPromise: Promise<void> = Promise.resolve();
  if (clEnabled) clPromise = checklistStoreMod.useChecklistStore.getState().loadItems({ silent: true });


  // 3. 拉取机器人列表并在命中默认激活机器人时预热首屏对话记录
  const activeBotId = await botStore.loadBots({ silent: true });
  await Promise.all([wsPromise, clPromise]);
  if (activeBotId.length > 0) {
    await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId, silent: true });
  }
}

/** 将浏览器采集的 Float32 PCM 线性重采样为 16kHz 供离线 VAD/SenseVoice 消费。 */
function resampleRailPcm16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === 16_000 || samples.length === 0) return samples;
  const ratio = sourceRate / 16_000;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(low + 1, samples.length - 1);
    const v0 = samples[low] ?? 0;
    const v1 = samples[high] ?? 0;
    out[i] = v0 + (v1 - v0) * (srcIdx - low);
  }
  return out;
}

/** 构造全局口喷离线语音 WebSocket 地址（100% 本地 /api/voice/stream，零云端 API）。 */
function buildGlobalVoiceWsUrl(botId: string): string {
  const customServer: unknown = Reflect.get(window, '__JIMUBOTS_SERVER__');
  let baseOrigin = window.location.origin;
  if (typeof customServer === 'string' && customServer.trim().startsWith('http')) {
    baseOrigin = customServer.trim().replace(/\/+$/u, '');
  }
  const wsOrigin = baseOrigin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:');
  const params = new URLSearchParams({ mode: 'dictate' });
  if (botId.length > 0) params.set('botId', botId);
  return `${wsOrigin}/api/voice/stream?${params.toString()}`;
}

/** 最左侧全局离线语音模式按钮与左下角悬浮收音 HUD（默认指向配置语音机器人或置顶首位萧何）。 */
function GlobalRailVoiceControl(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const settingsSnapshot = uiStoreMod.useUiStore((s) => s.settingsSnapshot);
  const [pinnedIds, setPinnedIds] = react.useState<readonly string[]>(() => focusHelpers.readPinnedBotIds());
  const [listening, setListening] = react.useState<boolean>(false);
  const [connecting, setConnecting] = react.useState<boolean>(false);
  const [caption, setCaption] = react.useState<string>('');
  const wsRef = react.useRef<WebSocket | null>(null);
  const streamRef = react.useRef<MediaStream | null>(null);
  const audioCtxRef = react.useRef<AudioContext | null>(null);
  const procRef = react.useRef<ScriptProcessorNode | null>(null);

  react.useEffect(() => {
    const onPinChanged = (): void => setPinnedIds(focusHelpers.readPinnedBotIds());
    window.addEventListener(focusHelpers.PINNED_CHANGED_EVENT, onPinChanged);
    return () => window.removeEventListener(focusHelpers.PINNED_CHANGED_EVENT, onPinChanged);
  }, []);

  const voiceDefaultBot = apiClient.extractGeneralConfig({
    settings: settingsSnapshot, feishuStatus: undefined,
  }).voiceDefaultBot;
  const targetBot = react.useMemo(() => {
    if (voiceDefaultBot.length > 0) {
      const hit = bots.find((b) => b.id === voiceDefaultBot);
      if (hit !== undefined) return hit;
    }
    for (const pid of pinnedIds) {
      const hit = bots.find((b) => b.id === pid);
      if (hit !== undefined) return hit;
    }
    return bots.find((b) => b.id === 'xiaohe') ?? bots[0];
  }, [bots, pinnedIds, voiceDefaultBot]);
  const targetBotRef = react.useRef(targetBot);
  targetBotRef.current = targetBot;

  const stopVoice = react.useCallback((): void => {
    if (procRef.current !== null) {
      procRef.current.disconnect(); procRef.current.onaudioprocess = null; procRef.current = null;
    }
    if (audioCtxRef.current !== null) { void audioCtxRef.current.close(); audioCtxRef.current = null; }
    if (streamRef.current !== null) {
      streamRef.current.getTracks().forEach((tr) => tr.stop()); streamRef.current = null;
    }
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws !== null) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'flush' }));
        window.setTimeout(() => ws.close(), 160);
      } else {
        ws.close();
      }
    }
    setListening(false); setConnecting(false); setCaption('');
  }, []);

  react.useEffect(() => () => stopVoice(), [stopVoice]);

  const startVoice = async (): Promise<void> => {
    const curTarget = targetBotRef.current;
    if (curTarget === undefined || listening || connecting) return;
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      void antdMsg.warning('当前环境不支持麦克风采集'); return;
    }
    setConnecting(true); setCaption('连接离线语音引擎…');
    const ws = new WebSocket(buildGlobalVoiceWsUrl(curTarget.id));
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onmessage = (ev) => {
      let data: Record<string, unknown>;
      try { data = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
      const msgType = typeof data.type === 'string' ? data.type : '';
      if (msgType === 'ready' && data.asrAvailable !== true) {
        void antdMsg.warning(typeof data.asrReason === 'string' ? data.asrReason : '离线语音引擎未就绪');
        stopVoice(); return;
      }
      if (msgType === 'partial' && typeof data.text === 'string') { setCaption(data.text); return; }
      if (msgType === 'final' && typeof data.text === 'string' && data.text.trim().length > 0) {
        const spoken = data.text.trim();
        setCaption(`已发出：${spoken}`);
        const botNow = targetBotRef.current;
        if (botNow !== undefined) {
          void chatStoreMod.useChatStore.getState().sendMessage({
            botId: botNow.id, botName: botNow.name, model: botNow.model, executionMode: 'auto', text: spoken,
          });
        }
      }
    };
    ws.onclose = () => { if (wsRef.current === ws) stopVoice(); };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (wsRef.current !== ws) { stream.getTracks().forEach((tr) => tr.stop()); return; }
      streamRef.current = stream;
      const audioCtx = new window.AudioContext();
      audioCtxRef.current = audioCtx;
      const src = audioCtx.createMediaStreamSource(stream);
      const proc = audioCtx.createScriptProcessor(4096, 1, 1);
      procRef.current = proc;
      proc.onaudioprocess = (ae) => {
        if (wsRef.current?.readyState !== WebSocket.OPEN) return;
        const pcm16 = resampleRailPcm16k(ae.inputBuffer.getChannelData(0), audioCtx.sampleRate);
        const copy = new Float32Array(pcm16.length); copy.set(pcm16);
        wsRef.current.send(copy.buffer);
      };
      src.connect(proc); proc.connect(audioCtx.destination);
      setConnecting(false); setListening(true); setCaption('离线收音中…直接开口指挥');
    } catch {
      stopVoice(); void antdMsg.warning('未能开启麦克风权限');
    }
  };

  const botLabel = targetBot?.name ?? '萧何';
  let tip = `开启全局离线语音模式（默认指向：${botLabel}，可在「设置 → 常规」修改）`;
  if (listening) tip = `全局语音收音中（指向：${botLabel}），点击结束`;
  const handleToggle = (): void => {
    if (listening || connecting) stopVoice();
    else void startVoice();
  };

  return (
    <>
      <antd.Tooltip title={tip} placement="right">
        <button
          type="button" className="jb-icon-rail__item jb-icon-rail__item--voice"
          data-listening={listening || connecting} disabled={targetBot === undefined}
          aria-label={tip} onClick={handleToggle}
        >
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
          <button
            type="button" className="jb-global-voice-hud__btn"
            onClick={() => {
              if (targetBot) chatStoreMod.switchActiveBot({ botId: targetBot.id });
              uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'bots' });
            }}
          >看对话</button>
          <button type="button" className="jb-global-voice-hud__stop" onClick={stopVoice}>结束</button>
        </div>
      )}
    </>
  );
}

/**
 * 渲染全站应用内弹窗委托的 Markdown 正文内容（通过回调注入避免组件循环导入）。
 * @param input 待渲染的 Markdown 正文与可选 20 位会话编号。
 * @returns MarkdownBody 组件元素。
 */
function renderModalMarkdown(input: {
  readonly markdownText: string; /** Markdown 文本 */
  readonly sessionId?: string;   /** 可选 20 位会话编号 */
}): react.JSX.Element {
  return <markdownBody.MarkdownBody markdownText={input.markdownText} sessionId={input.sessionId} />;
}

//==========================================================
// 主应用外壳与顶层根组件
//==========================================================

/**
 * 主应用外壳：负责鉴权守卫、左侧竖排图标栏、移动端极简顶栏、主业务工作区与全局弹窗编排。
 * 挂载方：App 组件内部（受 ConfigProvider 与 antd.App 包裹）。
 * @returns 应用主体 JSX 元素。
 */
function AppShell(): react.JSX.Element {
  // 1. 订阅多语言、移动端抽屉、刷新态及核心 Store 状态
  const { t } = i18nStoreMod.useI18n();
  const [mobileSidebarOpen, setMobileSidebarOpen] = react.useState<boolean>(false);
  const [refreshing, setRefreshing] = react.useState<boolean>(false);
  const ui = uiStoreMod.useUiStore();
  const health = botStoreMod.useBotStore((s) => s.health);
  const online = botStoreMod.useBotStore((s) => s.online);
  const loadBots = botStoreMod.useBotStore((s) => s.loadBots);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  // 全局常驻聊天/AI 界面控制 SSE 连接，确保切到工作区/清单/知识库/设置页仍可被 AI `ui_control` 实时调度
  focusHelpers.useChatLiveAndUnread(loadBots, selectedBotId);


  // 2. 挂载深链同步、全局 401 鉴权监听、首屏数据引导与 15 秒健康探活
  react.useEffect(() => {
    const applyDeepLinkNav = (): void => {
      const link = deepLinkUtils.readDeepLinkFromSearch();
      if (link.nav !== undefined) uiStoreMod.useUiStore.getState().setActiveNav({ nav: link.nav });
    };
    applyDeepLinkNav();
    const unsubUnauth = apiClient.onUnauthorized({
      listener: () => uiStoreMod.useUiStore.getState().setUnauthorized(),
    });
    void (async () => {
      const verified = await uiStoreMod.useUiStore.getState().checkAuthAndLoadPrefs();
      if (verified) await loadInitialAppData();
    })();
    const timerId = window.setInterval(() => {
      if (uiStoreMod.useUiStore.getState().authState === 'authenticated') {
        void botStoreMod.useBotStore.getState().loadHealth({ silent: true });
      }
    }, HEALTH_POLL_MS);
    window.addEventListener('popstate', applyDeepLinkNav);
    window.addEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLinkNav);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('popstate', applyDeepLinkNav);
      window.removeEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLinkNav);
      chatStoreMod.useChatStore.getState().disposePolls();
      unsubUnauth();
    };
  }, []);


  // 3. 未通过鉴权时直接渲染 PC 登录门禁页
  if (ui.authState !== 'authenticated') {
    return <pcAuthGate.PcAuthGate onAuthenticated={() => void loadInitialAppData()} />;
  }


  // 4. 计算健康状态提示、功能开关、当前有效导航与图标栏条目列表
  const versionLabel = health && health.version.length > 0 ? ` V${health.version}` : '';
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

  let currentNav = ui.activeNav;
  if (health !== undefined && !wsNavEnabled && currentNav === 'workspace') currentNav = 'bots';
  if (health !== undefined && !clNavEnabled && currentNav === 'checklist') currentNav = 'bots';

  const navItems: IconRailNavItem[] = [
    {
      value: 'bots', label: t('nav.bots'), shortLabel: t('nav.bots'),
      tooltip: t('nav.botsTooltip'), icon: <antdIcons.RobotOutlined />,
    },
  ];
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
  const modelTreeNavEnabled = health === undefined
    || health.enabledNavs.includes('model-tree')
    || health.capabilities.modelTree === true;
  if (modelTreeNavEnabled) {
    navItems.push({
      value: 'model-tree', label: t('nav.modelTree'), shortLabel: t('nav.modelTree'),
      tooltip: t('nav.modelTreeTooltip'), icon: <antdIcons.ApartmentOutlined />,
    });
  }

  const isLight = ui.theme === 'light';
  const themeTooltip = isLight ? t('nav.themeDarkTooltip') : t('nav.themeLightTooltip');
  const doneGuideCount = Array.isArray(ui.guideCompleted) ? ui.guideCompleted.length : 0;


  // 5. 定义统一刷新与一级导航切换回调
  /** 合并后的唯一刷新动作：重读配置 -> 探活 -> 整页重载。 */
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

  /** 切换一级导航页签并同步 URL 深链参数。 */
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

  const isSettings = currentNav === 'settings';


  // 6. 渲染整体外壳：窄屏顶栏、左侧图标导航栏、主视图区与全局弹窗
  return (
    <div className="jb-app-frame">
      <header className="jb-mobile-topbar" aria-label={t('nav.mobileTopbarAria')}>
        <div className="jb-mobile-topbar__left">
          {currentNav !== 'settings' && (
            <antd.Button
              type="text" size="small" className="jb-mobile-topbar__trigger" icon={<antdIcons.MenuOutlined />}
              aria-label={t('nav.mobileMenuAria')} onClick={() => setMobileSidebarOpen(true)}
            />
          )}
          <span className="jb-mobile-topbar__logo" aria-hidden="true">
            <img src="./avatars/brand-icon.png" alt="" className="jb-brand-icon-img" />
          </span>
          <span className="jb-mobile-topbar__title">{t('brand.name')}</span>
        </div>
        <span className="jb-mobile-topbar__health" aria-label={t('health.statusAria')}>
          <span className={healthDotClass} aria-hidden="true" />
          <span>{healthText}</span>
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
            {navItems.map((item) => {
              const isActive = currentNav === item.value;
              return (
                <antd.Tooltip key={item.value} title={item.tooltip} placement="right">
                  <button
                    type="button" className="jb-icon-rail__item" data-active={isActive}
                    aria-current={isActive ? 'page' : undefined} aria-label={item.label}
                    onClick={() => handleSelectNav(item.value)}
                  >
                    <span className="jb-icon-rail__icon" aria-hidden="true">{item.icon}</span>
                    <span className="jb-icon-rail__label">{item.shortLabel}</span>
                  </button>
                </antd.Tooltip>
              );
            })}
          </div>

          <div className="jb-icon-rail__footer">
            <GlobalRailVoiceControl />
            <antd.Tooltip title={t('nav.refreshTooltip')} placement="right">
              <button
                type="button" className="jb-icon-rail__item jb-icon-rail__item--action" disabled={refreshing}
                aria-label={t('nav.refreshAria')} onClick={() => void handleUnifiedRefresh()}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true">
                  <antdIcons.ReloadOutlined spin={refreshing} />
                </span>
                <span className="jb-icon-rail__label">{t('nav.refresh')}</span>
              </button>
            </antd.Tooltip>

            <antd.Tooltip title={themeTooltip} placement="right">
              <button
                type="button" className="jb-icon-rail__item jb-icon-rail__item--action"
                aria-label={themeTooltip} onClick={ui.toggleTheme}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true">
                  {isLight ? <antdIcons.MoonOutlined /> : <antdIcons.SunOutlined />}
                </span>
                <span className="jb-icon-rail__label">
                  {isLight ? t('nav.themeDarkShort') : t('nav.themeLightShort')}
                </span>
              </button>
            </antd.Tooltip>

            <antd.Tooltip
              title={t('nav.guideTooltip', { done: String(doneGuideCount), total: String(GUIDE_STEP_COUNT) })}
              placement="right"
            >
              <button
                type="button" className="jb-icon-rail__item jb-icon-rail__item--action"
                aria-label={t('nav.guideAria')} onClick={() => ui.setGuideOpen({ open: true })}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true"><antdIcons.CompassOutlined /></span>
                <span className="jb-icon-rail__label">{t('nav.guide')}</span>
                {doneGuideCount < GUIDE_STEP_COUNT && (
                  <span className="jb-icon-rail__badge">{String(doneGuideCount)}/{String(GUIDE_STEP_COUNT)}</span>
                )}
              </button>
            </antd.Tooltip>

            <antd.Tooltip title={t('nav.settingsTooltip')} placement="right">
              <button
                type="button" className="jb-icon-rail__item" data-active={isSettings}
                aria-current={isSettings ? 'page' : undefined} aria-label={t('nav.settingsAria')}
                onClick={() => handleSelectNav('settings')}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true"><antdIcons.SettingOutlined /></span>
                <span className="jb-icon-rail__label">{t('nav.settings')}</span>
              </button>
            </antd.Tooltip>
          </div>
        </nav>

        <div className="jb-main-content">
          {currentNav === 'bots' && (
            <botsChatView.BotsChatView
              mobileSidebarOpen={mobileSidebarOpen} onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
            />
          )}
          <LazyViewErrorBoundary>
            <react.Suspense fallback={<div className="jb-view-loading"><antd.Spin /></div>}>
              {currentNav === 'workspace' && (
                <LazyWorkspacesView
                  mobileSidebarOpen={mobileSidebarOpen} onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
                />
              )}
              {currentNav === 'checklist' && (
                <LazyChecklistView
                  mobileSidebarOpen={mobileSidebarOpen} onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
                />
              )}
              {currentNav === 'knowledge' && (
                <LazyKnowledgeView
                  mobileSidebarOpen={mobileSidebarOpen} onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
                />
              )}
              {currentNav === 'model-tree' && (
                <LazyModelTreeView
                  mobileSidebarOpen={mobileSidebarOpen} onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
                />
              )}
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

/**
 * 顶层根组件：同步绑定 Ant Design 6 主题算法与消息上下文。
 * 挂载方：web/Main.tsx。
 * @returns 根应用 JSX 元素。
 */
export function App(): react.JSX.Element {
  const theme = uiStoreMod.useUiStore((s) => s.theme);
  const initThemeFromCache = uiStoreMod.useUiStore((s) => s.initThemeFromCache);
  const { locale } = i18nStoreMod.useI18n();

  react.useEffect(() => initThemeFromCache(), [initThemeFromCache]);

  const algorithm = theme === 'light' ? antd.theme.defaultAlgorithm : antd.theme.darkAlgorithm;
  return (
    <antd.ConfigProvider
      theme={{ algorithm, token: uiStoreMod.ANTD_TOKENS_BY_THEME[theme] }} locale={ANTD_LOCALE_MAP[locale]}
    >
      <antd.App><AppShell /></antd.App>
    </antd.ConfigProvider>
  );
}
