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
import * as logger from './core/Logger.ts';
import * as flow from './flow.ts';
import * as i18nStoreMod from './i18n/I18nStore.ts';
import * as botsChatView from './plugins/bots-chat/BotsChatView.tsx';
import * as focusHelpers from './plugins/bots-chat/FocusStageHelpers.ts';
import * as guideModal from './plugins/guide/InteractiveGuideModal.tsx';
import * as floatingGuideLayer from './shared/FloatingGuideLayer.tsx';
import * as inAppModal from './shared/InAppContentModal.tsx';
import * as localFsPreview from './shared/LocalFsPreviewModal.tsx';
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
const LazyDownloadsView = lv(async () => (await import('./plugins/downloads/DownloadsView.tsx')).DownloadsView);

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

const AUTO_SEND_PAUSE_MS = 1_500;
const VOICE_TOGGLE_EVENT = 'jb:voice-toggle';
const VOICE_STATE_EVENT = 'jb:voice-state';
const VOICE_STATE_REQUEST_EVENT = 'jb:voice-state-request';
const VOICE_AUTO_SEND_KEY = 'jb:voice:autoSend:v1';
const VOICE_SEND_CMD_RE = /(?:立即发送|发送消息|发出去吧)[。！!？?]*$/u;
const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(lo, hi), Math.max(lo, v));

function readVoiceAutoSendPref(): boolean {
  if (typeof window === 'undefined') return false;
  try { return window.localStorage.getItem(VOICE_AUTO_SEND_KEY) === 'true'; } catch { return false; }
}

function appendVoiceChunk(prev: string, chunk: string): string {
  const clean = chunk.trim();
  if (!clean) return prev;
  if (!prev.trim()) return clean;
  if (prev.endsWith('\n') || prev.endsWith(' ')) return `${prev}${clean}`;
  return `${prev} ${clean}`;
}

function clampVoicePosition(pos: { x: number; y: number }, box?: HTMLDivElement | null) {
  return {
    x: clamp(pos.x, 8, window.innerWidth - (box?.offsetWidth ?? 332) - 8),
    y: clamp(pos.y, 8, window.innerHeight - (box?.offsetHeight ?? 308) - 8),
  };
}


function GlobalRailVoiceControl(): react.JSX.Element {
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  const settingsSnapshot = uiStoreMod.useUiStore((s) => s.settingsSnapshot);
  const [draftText, setDraftText] = react.useState('');
  const [livePartial, setLivePartial] = react.useState('');
  const [statusHint, setStatusHint] = react.useState('');
  const [autoSend, setAutoSend] = react.useState<boolean>(readVoiceAutoSendPref);
  const [pos, setPos] = react.useState(() => clampVoicePosition({ x: 68, y: window.innerHeight - 380 }));
  const boxRef = react.useRef<HTMLDivElement>(null);
  const sticky = react.useRef(true);
  const drafts = react.useRef(new Map<string, { text: string; busy: boolean; rerun: boolean }>());
  const autoSendRef = react.useRef(autoSend);
  autoSendRef.current = autoSend;
  const autoSendTimerRef = react.useRef<number | null>(null);
  const editorRef = react.useRef<HTMLTextAreaElement | null>(null);
  const dragRef = react.useRef<{ dx: number; dy: number; id: number } | null>(null);

  const clearAutoSendTimer = (): void => {
    if (autoSendTimerRef.current !== null) {
      window.clearTimeout(autoSendTimerRef.current);
      autoSendTimerRef.current = null;
    }
  };

  react.useEffect(() => {
    if (bots[0] && !selectedBotId) botStoreMod.useBotStore.getState().selectBot({ botId: bots[0].id });
  }, [bots, selectedBotId]);
  react.useEffect(() => {
    const editor = editorRef.current;
    if (editor && sticky.current && editor !== document.activeElement) editor.scrollTop = editor.scrollHeight;
  }, [draftText]);

  const voiceDefaultBot = apiClient.extractGeneralConfig({
    settings: settingsSnapshot, feishuStatus: undefined,
  }).voiceDefaultBot;
  const targetBot = react.useMemo(() => {
    const active = bots.find((b) => b.id === selectedBotId);
    if (active) return active;
    if (voiceDefaultBot) { const hit = bots.find((b) => b.id === voiceDefaultBot); if (hit) return hit; }
    return bots[0];
  }, [bots, selectedBotId, voiceDefaultBot]);
  // 终稿、倒计时和回执都绑定录入时的目标。切走后只允许更新原草稿，不能跳回机器人。
  const sourceId = targetBot?.id ?? '';
  const draft = react.useMemo(() => {
    const existing = drafts.current.get(sourceId);
    if (existing) return existing;
    const blank = { text: '', busy: false, rerun: false };
    drafts.current.set(sourceId, blank);
    return blank;
  }, [sourceId]);
  const currentDraft = react.useRef<typeof draft | null>(draft);
  const isCurrent = (): boolean => currentDraft.current === draft
    && botStoreMod.useBotStore.getState().selectedBotId === selectedBotId;
  const setDraftSync = (next: string): void => {
    draft.text = next;
    if (isCurrent()) setDraftText(next);
  };

  react.useLayoutEffect(() => {
    currentDraft.current = draft;
    setDraftText(draft.text);
    setLivePartial('');
    setStatusHint('');
    sticky.current = true;
    return () => {
      clearAutoSendTimer();
      currentDraft.current = null;
      draft.rerun = false;
    };
  }, [draft, selectedBotId]);

  const dispatchVerbatim = async (): Promise<void> => {
    if (!isCurrent()) return;
    const m = draft;
    if (m.busy) { m.rerun = true; return; }
    const bot = targetBot;
    const sendingText = draft.text.trim();
    if (!bot || !sendingText) return;
    m.busy = true; m.rerun = false; setStatusHint('正在原话发出…');
    try {
      const accepted = await flow.useChatStore.getState().sendMessage({
        botId: bot.id, botName: bot.name, model: bot.model, source: 'voice', text: sendingText,
      });
      if (!accepted) {
        m.rerun = false;
        if (isCurrent()) setStatusHint('发送失败，草稿已保留');
        return;
      }
      const currentRaw = draft.text.trim();
      let remaining = currentRaw === sendingText ? '' : currentRaw;
      if (currentRaw !== sendingText && currentRaw.startsWith(sendingText)) {
        remaining = currentRaw.slice(sendingText.length).trimStart();
      }
      setDraftSync(remaining);
      if (isCurrent()) setStatusHint('已原话送入聊天区');
    } catch {
      if (isCurrent()) setStatusHint('发送失败，可点立即发送重试');
    } finally {
      m.busy = false;
      if (m.rerun && draft.text.trim().length > 0) { m.rerun = false; void dispatchVerbatim(); }
    }
  };

  const scheduleAutoSend = (): void => {
    clearAutoSendTimer();
    autoSendTimerRef.current = window.setTimeout(() => {
      autoSendTimerRef.current = null;
      if (autoSendRef.current && isCurrent()) void dispatchVerbatim();
    }, AUTO_SEND_PAUSE_MS);
  };

  const { listening, connecting, warming, warmingSec, speaking, start, stop } = flow.useVoiceInput({
    botId: sourceId,
    onText: ({ text, final }) => {
      if (!isCurrent()) return;
      if (!final) {
        clearAutoSendTimer();
        setLivePartial(text);
        setStatusHint('实时出字中…');
        return;
      }
      setLivePartial('');
      const clean = text.trim();
      if (!clean) return;
      if (VOICE_SEND_CMD_RE.test(clean)) {
        const stripped = clean.replace(VOICE_SEND_CMD_RE, '').trim();
        if (stripped) setDraftSync(appendVoiceChunk(draft.text, stripped));
        clearAutoSendTimer();
        void dispatchVerbatim();
        return;
      }
      setDraftSync(appendVoiceChunk(draft.text, clean));
      if (autoSendRef.current) {
        setStatusHint('停顿 1.5s 自动原话发出…');
        scheduleAutoSend();
      } else {
        setStatusHint('已累加至草稿，可改字、说「立即发送」或点击发送');
      }
    },
  });

  react.useEffect(() => {
    if (speaking) clearAutoSendTimer();
  }, [speaking]);

  const voiceStateRef = react.useRef({ listening, connecting, warming, warmingSec, speaking });
  voiceStateRef.current = { listening, connecting, warming, warmingSec, speaking };

  react.useEffect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(VOICE_STATE_EVENT, {
      detail: { listening, connecting, warming, warmingSec, speaking },
    }));
  }, [listening, connecting, warming, warmingSec, speaking]);

  const handleClear = (): void => {
    clearAutoSendTimer();
    setDraftSync(''); setLivePartial(''); setStatusHint('');
  };
  const handleStop = (): void => { clearAutoSendTimer(); stop(); };
  const handleToggle = (): void => {
    if (listening || connecting || warming) { handleStop(); return; }
    if (!targetBot) return;
    setLivePartial('');
    setStatusHint('');
    void start();
  };
  const handleToggleRef = react.useRef(handleToggle);
  handleToggleRef.current = handleToggle;

  react.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onToggle = (): void => handleToggleRef.current();
    const onStateReq = (): void => {
      window.dispatchEvent(new CustomEvent(VOICE_STATE_EVENT, { detail: voiceStateRef.current }));
    };
    window.addEventListener(VOICE_TOGGLE_EVENT, onToggle);
    window.addEventListener(VOICE_STATE_REQUEST_EVENT, onStateReq);
    return () => {
      window.removeEventListener(VOICE_TOGGLE_EVENT, onToggle);
      window.removeEventListener(VOICE_STATE_REQUEST_EVENT, onStateReq);
    };
  }, []);

  const handleToggleAutoSend = (): void => {
    setAutoSend((prev) => {
      const next = !prev;
      autoSendRef.current = next;
      try { window.localStorage.setItem(VOICE_AUTO_SEND_KEY, String(next)); } catch { /* 忽略受限存储 */ }
      if (!next) clearAutoSendTimer();
      setStatusHint(next ? '已开启自动发送（停顿 1.5s 发出）' : '已切换手动发送（说「立即发送」或点击按钮发出）');
      return next;
    });
  };
  const handleForceSend = (): void => {
    clearAutoSendTimer();
    if (livePartial.trim()) {
      setDraftSync(appendVoiceChunk(draft.text, livePartial));
      setLivePartial('');
    }
    void dispatchVerbatim();
  };
  react.useLayoutEffect(() => {
    if (!listening) return;
    const resize = (): void => setPos((prev) => clampVoicePosition(prev, boxRef.current));
    resize();
    window.addEventListener('resize', resize);
    return () => {
      dragRef.current = null;
      window.removeEventListener('resize', resize);
    };
  }, [listening]);

  const onHeadDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0 || dragRef.current || (ev.target instanceof Element && ev.target.closest('button'))) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    dragRef.current = { id: ev.pointerId, dx: ev.clientX - pos.x, dy: ev.clientY - pos.y };
  };
  const onHeadMove = (ev: react.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag?.id !== ev.pointerId) return;
    setPos(clampVoicePosition({ x: ev.clientX - drag.dx, y: ev.clientY - drag.dy }, boxRef.current));
  };
  const stopDrag = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.pointerId === dragRef.current?.id) dragRef.current = null;
  };

  const botLabel = targetBot?.name ?? '玄圭助手';
  const isWaiting = warming || connecting;
  const waitSec = warmingSec > 0 ? warmingSec : 1;
  const hasText = draftText.trim().length > 0 || livePartial.trim().length > 0;
  let tip = `开启全局语控工作模式（默认指向：${botLabel}，可在「设置 → 常规」修改）`;
  if (listening) tip = `全局语控收音中（指向：${botLabel}），点击结束`;
  else if (warming) tip = `语音模型加载中，约 ${String(waitSec)} 秒后自动亮起（再次点击可取消）`;
  else if (connecting) tip = '正在检测语音模型并建立连接（再次点击可取消）';
  let railLabel = '语控';
  if (listening) railLabel = '语控中';
  else if (warming) railLabel = `${String(waitSec)}s`;
  else if (connecting) railLabel = '加载中';
  let railIcon = <antdIcons.AudioOutlined />;
  if (listening) railIcon = <antdIcons.AudioMutedOutlined />;
  else if (isWaiting) railIcon = <antdIcons.LoadingOutlined spin />;
  const defaultHint = '实时倾听中（支持改字 / 说「立即发送」）';
  const footHint = statusHint || defaultHint;
  const autoSendLabel = autoSend ? '自动发送: 开' : '自动发送: 关';
  let autoSendTip = '当前为手动发送：停顿不抢发，点击「立即发送」或句尾说「立即发送/发送消息/发出去吧」发出';
  if (autoSend) autoSendTip = '当前为自动发送：说话停顿 1.5s 自动把草稿原话发出';

  let floatPortal: react.ReactPortal | null = null;
  if (listening && typeof document !== 'undefined') {
    floatPortal = reactDom.createPortal(
      <div ref={boxRef} className="jb-voice-float-box" style={{ left: pos.x, top: pos.y }}
        role="status" aria-label="全局语控浮窗">
        <div className="jb-voice-float-box__head" onPointerDown={onHeadDown} onPointerMove={onHeadMove}
          onPointerUp={stopDrag} onPointerCancel={stopDrag} onLostPointerCapture={stopDrag}>
          <span className="jb-voice-float-box__dot" aria-hidden="true" />
          <img className="jb-voice-float-box__avatar" src={focusHelpers.resolveBotAvatarUrl(targetBot)} alt="" />
          <span className="jb-voice-float-box__title" title={`语控 → ${botLabel}`}>语控 → {botLabel}</span>
          <button type="button" className="jb-voice-float-box__stop" onClick={handleStop}>结束</button></div>
        <div className="jb-voice-float-box__body">
          <textarea ref={editorRef} className="jb-voice-float-box__editor" value={draftText}
            aria-label="语控可编辑草稿框"
            onScroll={({ currentTarget: el }) => {
              sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < 12;
            }}
            placeholder="请直接说话，文字将持续累加至此处，随时可手动改字…"
            onChange={(ev) => { clearAutoSendTimer(); setDraftSync(ev.target.value); }} />
          {livePartial.trim().length > 0 && (
            <div className="jb-voice-float-box__live-row" aria-live="polite">
              <span className="jb-voice-float-box__live">{livePartial}</span>
              <span className="jb-voice-float-box__caret" aria-hidden="true" /></div>)}</div>
        <div className="jb-voice-float-box__foot">
          <span className="jb-voice-float-box__hint" title={footHint}>{footHint}</span>
          <div className="jb-voice-float-box__actions">
            <button type="button" className="jb-voice-float-box__autosend" data-active={autoSend}
              title={autoSendTip} onClick={handleToggleAutoSend}>{autoSendLabel}</button>
            <button type="button" className="jb-voice-float-box__send" disabled={!hasText}
              onClick={handleForceSend}>立即发送</button>
            <button type="button" className="jb-voice-float-box__clear" disabled={!hasText}
              onClick={handleClear}>清空</button></div></div></div>, document.body,
    );
  } else if (isWaiting && typeof document !== 'undefined') {
    let waitText = '正在检测语音模型就绪状态…';
    if (warming) waitText = `语音模型加载中，约 ${String(waitSec)} 秒后自动亮起…`;
    floatPortal = reactDom.createPortal(
      <div className="jb-voice-warming-toast" role="status" aria-live="polite" aria-label="语音模型加载等待提示">
        <antdIcons.LoadingOutlined spin className="jb-voice-warming-toast__icon" />
        <span className="jb-voice-warming-toast__text">{waitText}</span>
        <button type="button" className="jb-voice-warming-toast__cancel" onClick={handleStop}>取消</button></div>,
      document.body,
    );
  }

  return (
    <><antd.Tooltip title={tip} placement="right">
      <button type="button" className="jb-icon-rail__item jb-icon-rail__item--voice"
        data-listening={listening} data-warming={isWaiting} disabled={!targetBot} aria-label={tip}
        onClick={handleToggle}>
        <span className="jb-icon-rail__icon" aria-hidden="true">{railIcon}</span>
        <span className="jb-icon-rail__label">{railLabel}</span></button>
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
    if (health?.port && health.port > 0) healthText = t('health.onlinePort', { port: String(health.port) });
  }
  const brandTitle = t('brand.titlePattern', { brand: t('brand.name'), version: versionLabel, health: healthText });
  const nav = flow.getNavigation(health);
  let currentNav = ui.activeNav;
  if (!nav[currentNav]) currentNav = nav.bots ? 'bots' : 'knowledge';

  type NavItem = {
    readonly value: types.ActiveNavTab; readonly label: string; readonly shortLabel: string;
    readonly tooltip: string; readonly icon: react.JSX.Element;
  };
  const navItems: NavItem[] = [];
  if (nav.bots) navItems.push({
    value: 'bots', label: t('nav.bots'), shortLabel: t('nav.bots'),
    tooltip: t('nav.botsTooltip'), icon: <antdIcons.RobotOutlined />,
  });
  if (nav.workspace) {
    navItems.push({
      value: 'workspace', label: t('nav.workspace'), shortLabel: t('nav.workspace'),
      tooltip: t('nav.workspaceTooltip'), icon: <antdIcons.FolderOpenOutlined />,
    });
  }
  if (nav.checklist) {
    navItems.push({
      value: 'checklist', label: t('nav.checklist'), shortLabel: t('nav.checklistShort'),
      tooltip: t('nav.checklistTooltip'), icon: <antdIcons.CheckSquareOutlined />,
    });
  }
  navItems.push({
    value: 'knowledge', label: t('nav.knowledge'), shortLabel: t('nav.knowledge'),
    tooltip: t('nav.knowledgeTooltip'), icon: <antdIcons.ReadOutlined />,
  });
  if (nav['model-tree']) {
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
          {currentNav !== 'settings' && currentNav !== 'downloads' && (
            <antd.Button type="text" size="small" className="jb-mobile-topbar__trigger"
              icon={<antdIcons.MenuOutlined />} aria-label={t('nav.mobileMenuAria')}
              onClick={() => setMobileSidebarOpen(true)} />
          )}
          <span className="jb-mobile-topbar__logo" aria-hidden="true">
            <img src={logger.resolveApiRequestPath('avatars/brand-icon.png')} alt="" className="jb-brand-icon-img" />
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
              <img src={logger.resolveApiRequestPath('avatars/brand-icon.png')} alt="" className="jb-brand-icon-img" />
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
            {nav.downloads && <RailItemBtn tooltip={t('nav.downloadsTooltip')} ariaLabel={t('nav.downloadsAria')}
              label={t('nav.downloads')} icon={<antdIcons.CloudDownloadOutlined />}
              active={currentNav === 'downloads'} onClick={() => handleSelectNav('downloads')} />}
            {nav.settings && <RailItemBtn tooltip={t('nav.settingsTooltip')} ariaLabel={t('nav.settingsAria')}
              label={t('nav.settings')}
              icon={<antdIcons.SettingOutlined />} active={currentNav === 'settings'}
              onClick={() => handleSelectNav('settings')} />}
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
              {currentNav === 'downloads' && <LazyDownloadsView />}
            </react.Suspense>
          </LazyViewErrorBoundary>
        </div>
      </div>

      {ui.guideOpen && <guideModal.InteractiveGuideModal />}
      <inAppModal.InAppContentModal renderMarkdown={renderModalMarkdown} />
      <localFsPreview.LocalFsPreviewModal renderMarkdown={renderModalMarkdown} />
      <floatingGuideLayer.FloatingGuideLayer />
    </div>
  );
}


// ======================================= 桌面入口和登录 =======================================

/** 顶层根组件：同步绑定 Ant Design 6 主题算法与消息上下文。 */
export function App(): react.JSX.Element {
  const theme = uiStoreMod.useUiStore((s) => s.theme);
  const activeNav = uiStoreMod.useUiStore((s) => s.activeNav);
  const authorized = uiStoreMod.useUiStore((s) => s.authState === 'authenticated');
  const { locale } = i18nStoreMod.useI18n();

  flow.useAppStartup({ mobile: false });

  const algorithm = theme === 'light' ? antd.theme.defaultAlgorithm : antd.theme.darkAlgorithm;
  let shell = <AppShell />;
  if (!authorized && activeNav === 'downloads') {
    shell = (
      <LazyViewErrorBoundary>
        <react.Suspense fallback={<div className="jb-view-loading"><antd.Spin /></div>}>
          <LazyDownloadsView standalonePublic onEnterConsole={() => {
            deepLinkUtils.syncDeepLinkToUrl({ nav: 'bots' });
            uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'bots' });
          }} />
        </react.Suspense>
      </LazyViewErrorBoundary>
    );
  } else if (!authorized) {
    shell = <pcAuthGate.PcAuthGate onAuthenticated={() => void flow.loadInitialAppData()} />;
  }
  return (
    <antd.ConfigProvider theme={{ algorithm, token: uiStoreMod.ANTD_TOKENS_BY_THEME[theme] }}
      locale={ANTD_LOCALE_MAP[locale]}>
      <antd.App>{shell}</antd.App>
    </antd.ConfigProvider>
  );
}
