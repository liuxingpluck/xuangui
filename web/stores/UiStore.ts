/**
 * 积木 AI 界面全局状态切片（Zustand 5）。
 * 1. 核心职责：管理暗黑科技风/护眼柔绿双主题（含 AntD 令牌与首帧缓存）、主导航页签、新手引导进度、访问鉴权态与配置快照。
 * 2. 联动规则：切离「工作区」页签、退出登录或收到 401 失效广播时自动收起右侧执行轨迹抽屉。
 * 3. 调用方：`App.tsx`、`PcAuthGate.tsx`、系统设置页与新手引导弹窗。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';

//==========================================================
// 主题常量、DOM 同步与后端偏好读写辅助
//==========================================================

/** 首帧防白闪主题缓存的 localStorage 键名。 */
const THEME_CACHE_KEY = 'jb.theme';

/** 暗黑科技风与极简护眼柔绿两套 Ant Design 6 主题令牌配置表。 */
export const ANTD_TOKENS_BY_THEME: Readonly<Record<types.ThemeMode, Record<string, string | number>>> = {
  'dark-tech': {
    colorPrimary: '#4c8dff', colorBgBase: '#0a0c10', colorBgContainer: '#12161d', colorBgElevated: '#151a24',
    colorBgLayout: '#0a0c10', colorBorder: '#262e3d', colorBorderSecondary: '#1d2432', colorText: '#e6ebf2',
    colorTextSecondary: '#b2bdd0', borderRadius: 8, borderRadiusLG: 12,
  },
  light: {
    colorPrimary: '#2d6a4f', colorBgBase: '#dde8df', colorBgContainer: '#e6efe8', colorBgElevated: '#e0ebe3',
    colorBgLayout: '#d3e0d6', colorBorder: '#b8ccb9', colorBorderSecondary: '#c7d8ca', colorText: '#1e2e24',
    colorTextSecondary: '#3e5647', borderRadius: 8, borderRadiusLG: 12,
  },
};

/** 规整未知主题字符串为合法 ThemeMode。 */
export function normalizeThemeMode(raw: unknown): types.ThemeMode {
  return raw === 'light' || raw === 'pure-white' ? 'light' : 'dark-tech';
}

/** 将最新主题应用到 HTML 根元素与浏览器本地缓存，确保 AntD 与 Sass 变量零延迟同步。 */
export function applyThemeToDom(input: { readonly theme: types.ThemeMode }): void {
  if (typeof document !== 'undefined' && document.documentElement !== null) {
    document.documentElement.dataset.theme = input.theme;
    document.documentElement.style.colorScheme = input.theme === 'light' ? 'light' : 'dark';
  }
  commonUtils.writeStorageString({ key: THEME_CACHE_KEY, value: input.theme });
}

/** 静默持久化前端偏好补丁至后端 SQLite。 */
async function syncPrefsPatch(patch: types.WebPreferences): Promise<void> {
  try {
    await apiClient.patchPreferences({ preferences: patch });
  } catch (err: unknown) {
    logger.logLine({
      tag: 'WARN', from: 'UiStore', target: 'PATCH /api/auth/preferences',
      reason: '持久化前端偏好失败（已保持本地状态）', detail: commonUtils.extractErrorMessage({ err }),
    });
  }
}

/** 拉取并规整后端持久化的界面主题与交互式引导进度。 */
async function loadNormalizedPrefs(fallbackTheme: types.ThemeMode): Promise<{
  readonly theme: types.ThemeMode; readonly guideCompleted: readonly string[]; readonly guideStepIndex: number;
} | undefined> {
  try {
    const prefs = await apiClient.fetchPreferences({ silent: true });
    const nextTheme = prefs.theme !== undefined ? normalizeThemeMode(prefs.theme) : fallbackTheme;
    applyThemeToDom({ theme: nextTheme });
    let guideCompleted: readonly string[] = [];
    if (Array.isArray(prefs.guideCompleted)) {
      guideCompleted = prefs.guideCompleted.filter((i): i is string => typeof i === 'string');
    }
    let guideStepIndex = 0;
    if (typeof prefs.guideStepIndex === 'number' && Number.isInteger(prefs.guideStepIndex)) {
      guideStepIndex = Math.max(0, prefs.guideStepIndex);
    }
    return { theme: nextTheme, guideCompleted, guideStepIndex };
  } catch {
    return undefined;
  }
}

//==========================================================
// 全局界面状态契约与 Zustand 5 Store 实例
//==========================================================

/** 全局界面状态字段与动作契约。 */
export interface UiStoreState {
  readonly theme: types.ThemeMode;                                 /** 当前激活界面主题 */
  readonly activeNav: types.ActiveNavTab;                          /** 当前主导航页签 */
  readonly settingsOpen: boolean;                                  /** 兼容设置打开标志 */
  readonly guideOpen: boolean;                                     /** 交互式新手引导弹窗开关 */
  readonly guideStepIndex: number;                                 /** 当前新手引导停留步骤下标 */
  readonly guideCompleted: readonly string[];                      /** 已掌握的新手引导步骤 ID */
  readonly authState: 'checking' | 'authenticated' | 'unauthorized'; /** 当前浏览器访问鉴权状态 */
  readonly authSubmitting: boolean;                                /** 是否正在提交远端令牌校验 */
  readonly authError: string;                                      /** 鉴权门禁错误提示文案 */
  readonly authMe: types.AuthMeResponse | undefined;               /** 当前登录用户与鉴权摘要 */
  readonly settingsSnapshot: Record<string, unknown> | undefined;  /** 脱敏服务端配置快照缓存 */
  readonly loadingSettings: boolean;                               /** 是否正在拉取设置快照 */
  readonly reloadingSettings: boolean;                             /** 是否正在热重载 config.yaml */
  /** 从本地缓存快速恢复首帧主题样式 */
  readonly initThemeFromCache: () => void;
  /** 切换全站主导航激活页签 */
  readonly setActiveNav: (input: { readonly nav: types.ActiveNavTab }) => void;
  /** 切换并持久化指定界面主题模式 */
  readonly setTheme: (input: { readonly theme: types.ThemeMode }) => void;
  /** 在预设界面主题之间轮换切换 */
  readonly toggleTheme: () => void;
  /** 控制兼容设置面板展开或收起 */
  readonly setSettingsOpen: (input: { readonly open: boolean }) => void;
  /** 控制交互式新手引导弹窗开关 */
  readonly setGuideOpen: (input: { readonly open: boolean }) => void;
  /** 切换新手引导当前停留步骤下标 */
  readonly setGuideStep: (input: { readonly stepIndex: number }) => void;
  /** 标记指定新手引导步骤为已完成并持久化 */
  readonly completeGuideStep: (input: { readonly stepId: string }) => void;
  /** 一键标记全部新手引导步骤完成并关闭弹窗 */
  readonly finishGuide: (input: { readonly allStepIds: readonly string[] }) => void;
  /** 清空已完成进度并重新打开新手引导 */
  readonly resetGuide: () => void;
  /** 探测当前鉴权身份并加载持久化界面偏好 */
  readonly checkAuthAndLoadPrefs: () => Promise<boolean>;
  /** 使用远端访问令牌提交登录校验 */
  readonly loginWithToken: (input: { readonly token: string; readonly remember?: boolean }) => Promise<boolean>;
  /** 清空鉴权门禁错误提示文案 */
  readonly clearAuthError: () => void;
  /** 注销本地登录令牌并切回未鉴权状态 */
  readonly logout: () => void;
  /** 响应 401 事件将界面置为未鉴权门禁态 */
  readonly setUnauthorized: () => void;
  /** 拉取服务端脱敏系统配置快照 */
  readonly loadSettingsSnapshot: (input?: { readonly silent?: boolean }) => Promise<void>;
  /** 触发服务端热重载 config.yaml 并刷新快照 */
  readonly reloadServerConfig: () => Promise<void>;
}

/** 全局界面状态 Zustand 5 Store 实例。 */
export const useUiStore = zustand.create<UiStoreState>((set, get) => ({
  theme: 'dark-tech', activeNav: 'bots', settingsOpen: false, guideOpen: false, guideStepIndex: 0,
  guideCompleted: [], authState: 'checking', authSubmitting: false, authError: '', authMe: undefined,
  settingsSnapshot: undefined, loadingSettings: false, reloadingSettings: false,

  /** 从 localStorage 快速恢复首帧主题，避免刷新白闪。 */
  initThemeFromCache(): void {
    const resolved = normalizeThemeMode(commonUtils.readStorageString({ key: THEME_CACHE_KEY }));
    applyThemeToDom({ theme: resolved });
    set({ theme: resolved });
  },

  /** 切换主导航页签并在离开工作区时自动收起执行轨迹抽屉。 */
  setActiveNav(input): void {
    const nextSettingsOpen = input.nav === 'settings';
    if (get().activeNav === input.nav && get().settingsOpen === nextSettingsOpen) return;
    set({ activeNav: input.nav, settingsOpen: nextSettingsOpen });
    logger.logLine({
      tag: 'ACTION', from: 'UiStore', target: 'setActiveNav', reason: '用户切换左侧主导航栏', detail: input.nav,
    });
    if (input.nav !== 'workspace') sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
  },

  /** 切换当前界面主题并同步 DOM、日志与后端偏好库。 */
  setTheme(input): void {
    const nextTheme = normalizeThemeMode(input.theme);
    applyThemeToDom({ theme: nextTheme });
    set({ theme: nextTheme });
    logger.logLine({
      tag: 'ACTION', from: 'UiStore', target: 'setTheme', reason: '用户切换界面外观主题', detail: nextTheme,
    });
    void syncPrefsPatch({ theme: nextTheme });
  },

  /** 在暗黑科技风与极简护眼柔绿模式间一键切换。 */
  toggleTheme(): void {
    get().setTheme({ theme: get().theme === 'light' ? 'dark-tech' : 'light' });
  },

  /** 兼容调用：打开时跳转系统设置页签，关闭时回到机器人主视图。 */
  setSettingsOpen(input): void {
    if (input.open) { get().setActiveNav({ nav: 'settings' }); return; }
    if (get().activeNav === 'settings') { get().setActiveNav({ nav: 'bots' }); return; }
    if (get().settingsOpen) set({ settingsOpen: false });
  },

  /** 新手引导弹窗开关与步骤进度持久化动作。 */
  setGuideOpen(input): void {
    if (get().guideOpen !== input.open) set({ guideOpen: input.open });
  },
  setGuideStep(input): void {
    const bounded = Math.max(0, input.stepIndex);
    set({ guideStepIndex: bounded });
    void syncPrefsPatch({ guideStepIndex: bounded });
  },
  completeGuideStep(input): void {
    const cur = get().guideCompleted;
    if (cur.includes(input.stepId)) return;
    const nextList = [...cur, input.stepId];
    set({ guideCompleted: nextList });
    void syncPrefsPatch({ guideCompleted: nextList });
  },
  finishGuide(input): void {
    const nextCompleted = [...new Set([...get().guideCompleted, ...input.allStepIds])];
    set({ guideCompleted: nextCompleted, guideOpen: false });
    void syncPrefsPatch({ guideCompleted: nextCompleted, guideStepIndex: 0 });
  },
  resetGuide(): void {
    set({ guideCompleted: [], guideStepIndex: 0, guideOpen: true });
    void syncPrefsPatch({ guideCompleted: [], guideStepIndex: 0 });
  },
  clearAuthError(): void {
    if (get().authError) set({ authError: '' });
  },

  /** 探测当前浏览器鉴权身份，通过后同步拉取持久化界面偏好。 */
  async checkAuthAndLoadPrefs(): Promise<boolean> {
    try {
      const authMe = await apiClient.fetchAuthMe({ silent: true });
      if (authMe.authenticated !== true) {
        apiClient.saveAuthToken({ token: '' });
        set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false });
        return false;
      }
      set({ authState: 'authenticated', authMe, authError: '', authSubmitting: false });
    } catch {
      set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false });
      return false;
    }
    const loaded = await loadNormalizedPrefs(get().theme);
    if (loaded) set(loaded);
    return true;
  },

  /** 提交远端 Bearer 令牌校验登录，通过后立即同步云端偏好设置。 */
  async loginWithToken(input): Promise<boolean> {
    // 1. 校验非空令牌并先写入本地存储供后续请求携带
    const cleanToken = input.token.trim();
    if (!cleanToken) { set({ authError: '请输入访问令牌' }); return false; }
    set({ authSubmitting: true, authError: '' });
    apiClient.saveAuthToken({ token: cleanToken, remember: input.remember });


    // 2. 调用 /api/auth/me 核验身份并在通过后拉取用户界面偏好
    try {
      const authMe = await apiClient.fetchAuthMe({ silent: false });
      if (authMe.authenticated !== true) {
        apiClient.saveAuthToken({ token: '' });
        set({
          authState: 'unauthorized', authMe: undefined, authSubmitting: false,
          authError: '令牌未通过校验，请核对 server.token 后重试',
        });
        return false;
      }
      set({ authState: 'authenticated', authMe, authSubmitting: false, authError: '' });
      logger.logLine({
        tag: 'ACTION', from: 'UiStore', target: 'loginWithToken', reason: '令牌鉴权登录成功', detail: authMe.role,
      });
      const loaded = await loadNormalizedPrefs(get().theme);
      if (loaded) set(loaded);
      return true;
    } catch (err: unknown) {
      apiClient.saveAuthToken({ token: '' });
      const msg = commonUtils.extractErrorMessage({ err, fallback: '令牌校验失败，请确认访问令牌正确且服务在线' });
      set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false, authError: msg });
      return false;
    }
  },

  /** 退出登录或收到 401 响应时清理令牌并切回门禁。 */
  logout(): void {
    apiClient.saveAuthToken({ token: '' });
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    logger.logLine({ tag: 'ACTION', from: 'UiStore', target: 'logout', reason: '用户主动退出登录', detail: 'clear token' });
    set({ authState: 'unauthorized', authMe: undefined, authError: '', authSubmitting: false });
  },
  setUnauthorized(): void {
    if (get().authState === 'unauthorized') return;
    apiClient.saveAuthToken({ token: '' });
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({
      authState: 'unauthorized', authMe: undefined, authSubmitting: false, authError: '访问令牌未配置或已失效，请重新验证',
    });
  },

  /** 拉取或热重载脱敏服务端配置快照。 */
  async loadSettingsSnapshot(input): Promise<void> {
    set({ loadingSettings: true });
    try {
      const settingsSnapshot = await apiClient.fetchSettings({ silent: input?.silent === true });
      set({ settingsSnapshot, loadingSettings: false });
    } catch {
      set({ loadingSettings: false });
    }
  },
  async reloadServerConfig(): Promise<void> {
    set({ reloadingSettings: true });
    try {
      const settingsSnapshot = await apiClient.reloadSettings();
      set({ settingsSnapshot, reloadingSettings: false });
    } catch {
      set({ reloadingSettings: false });
    }
  },
}));
