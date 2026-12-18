/**
 * 积木 AI 界面全局状态切片（Zustand 5）。
 * 1. 核心职责：管理暗黑科技风/护眼柔绿双主题（含 AntD 令牌与首帧缓存）、主导航页签、新手引导进度、访问鉴权态与配置快照。
 * 2. 联动规则：切离「工作区」页签、退出登录或收到 401 失效广播时自动收起右侧执行轨迹抽屉。
 * 3. 调用方：`App.tsx`、`PcAuthGate.tsx`、系统设置页与新手引导弹窗。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as localPreview from '../shared/LocalFsPreviewModal.tsx';
import * as contentPreview from '../shared/InAppContentModal.tsx';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';


// ======================================= 主题常量、DOM 同步与后端偏好读写辅助 =======================================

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

function normalizeThemeMode(raw: unknown): types.ThemeMode {
  return raw === 'light' || raw === 'pure-white' ? 'light' : 'dark-tech';
}

function applyThemeToDom(theme: types.ThemeMode): void {
  if (typeof document !== 'undefined' && document.documentElement !== null) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme === 'light' ? 'light' : 'dark';
  }
  commonUtils.writeStorageString({ key: THEME_CACHE_KEY, value: theme });
}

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

async function loadNormalizedPrefs(fallbackTheme: types.ThemeMode): Promise<{
  readonly theme: types.ThemeMode; readonly guideCompleted: readonly string[]; readonly guideStepIndex: number;
} | undefined> {
  try {
    const prefs = await apiClient.fetchPreferences({ silent: true });
    const nextTheme = prefs.theme !== undefined ? normalizeThemeMode(prefs.theme) : fallbackTheme;
    let guideCompleted: readonly string[] = [];
    if (Array.isArray(prefs.guideCompleted)) {
      guideCompleted = prefs.guideCompleted.filter((i): i is string => typeof i === 'string');
    }
    let guideStepIndex = 0;
    if (typeof prefs.guideStepIndex === 'number' && Number.isInteger(prefs.guideStepIndex)) {
      guideStepIndex = Math.max(0, prefs.guideStepIndex);
    }
    return { theme: nextTheme, guideCompleted, guideStepIndex };
  } catch { return undefined; }
}


// ======================================= 全局界面状态契约与 Zustand 5 Store 实例 =======================================

interface UiStoreState {
  readonly theme: types.ThemeMode; readonly activeNav: types.ActiveNavTab;
  readonly guideOpen: boolean; readonly guideStepIndex: number; readonly guideCompleted: readonly string[];
  readonly authState: 'checking' | 'authenticated' | 'unauthorized';
  readonly authSubmitting: boolean; readonly authError: string;
  readonly authMe: types.AuthMeResponse | undefined;
  readonly settingsSnapshot: Record<string, unknown> | undefined; readonly reloadingSettings: boolean;
  readonly initThemeFromCache: () => void;
  readonly setActiveNav: (input: { readonly nav: types.ActiveNavTab }) => void;
  readonly setTheme: (input: { readonly theme: types.ThemeMode }) => void;
  readonly toggleTheme: () => void;
  readonly setGuideOpen: (input: { readonly open: boolean }) => void;
  readonly setGuideStep: (input: { readonly stepIndex: number }) => void;
  readonly completeGuideStep: (input: { readonly stepId: string }) => void;
  readonly finishGuide: (input: { readonly allStepIds: readonly string[] }) => void;
  readonly resetGuide: () => void;
  readonly checkAuthAndLoadPrefs: () => Promise<boolean>;
  readonly loginWithToken: (input: { readonly token: string; readonly remember?: boolean }) => Promise<boolean>;
  readonly clearAuthError: () => void;
  readonly logout: () => void; readonly setUnauthorized: () => void;
  readonly reloadServerConfig: () => Promise<void>;
}

const UNAUTH_STATE = {
  authState: 'unauthorized' as const, authMe: undefined, authSubmitting: false,
  settingsSnapshot: undefined, reloadingSettings: false, guideOpen: false,
};
let reloadSeq = 0;


/** 在清除身份时同步失效所有在途预览，避免旧正文随下次登录恢复。 */
function clearIdentity(): void {
  apiClient.saveAuthToken({ token: '' });
  sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
  localPreview.useLocalFsPreviewStore.getState().close();
  contentPreview.useInAppModalStore.getState().close();
}

/** 全局界面状态 Zustand 5 Store 实例。 */
export const useUiStore = zustand.create<UiStoreState>((set, get) => ({
  theme: 'dark-tech', activeNav: 'bots', guideOpen: false, guideStepIndex: 0,
  guideCompleted: [], authState: 'checking', authSubmitting: false, authError: '', authMe: undefined,
  settingsSnapshot: undefined, reloadingSettings: false,

  initThemeFromCache(): void {
    const resolved = normalizeThemeMode(commonUtils.readStorageString({ key: THEME_CACHE_KEY }));
    applyThemeToDom(resolved);
    set({ theme: resolved });
  },

  setActiveNav(input): void {
    if (get().activeNav === input.nav) return;
    set({ activeNav: input.nav });
    logger.logLine({
      tag: 'ACTION', from: 'UiStore', target: 'setActiveNav', reason: '用户切换左侧主导航栏', detail: input.nav,
    });
    if (input.nav !== 'workspace') sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
  },

  setTheme(input): void {
    const nextTheme = normalizeThemeMode(input.theme);
    applyThemeToDom(nextTheme);
    set({ theme: nextTheme });
    logger.logLine({
      tag: 'ACTION', from: 'UiStore', target: 'setTheme', reason: '用户切换界面外观主题', detail: nextTheme,
    });
    if (get().authState === 'authenticated') void syncPrefsPatch({ theme: nextTheme });
  },

  toggleTheme(): void { get().setTheme({ theme: get().theme === 'light' ? 'dark-tech' : 'light' }); },
  setGuideOpen(input): void { if (get().guideOpen !== input.open) set({ guideOpen: input.open }); },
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
  clearAuthError(): void { if (get().authError) set({ authError: '' }); },

  async checkAuthAndLoadPrefs(): Promise<boolean> {
    // 先消费入口导入的凭据，再记录该次请求所属的身份。
    apiClient.getSavedAuthToken();
    const epoch = apiClient.getAuthEpoch();
    try {
      const authMe = await apiClient.fetchAuthMe({ silent: true });
      if (epoch !== apiClient.getAuthEpoch()) return false;
      if (authMe.authenticated !== true) {
        clearIdentity();
        set(UNAUTH_STATE);
        return false;
      }
      set({ authState: 'authenticated', authMe, authError: '', authSubmitting: false });
    } catch {
      if (epoch === apiClient.getAuthEpoch()) set(UNAUTH_STATE);
      return false;
    }
    const loaded = await loadNormalizedPrefs(get().theme);
    if (epoch !== apiClient.getAuthEpoch()) return false;
    if (loaded) {
      applyThemeToDom(loaded.theme);
      set(loaded);
    }
    return true;
  },

  async loginWithToken(input): Promise<boolean> {
    const cleanToken = input.token.trim();
    if (!cleanToken) { set({ authError: '请输入访问令牌' }); return false; }
    set({ authSubmitting: true, authError: '' });
    apiClient.saveAuthToken({ token: cleanToken, remember: input.remember });
    const epoch = apiClient.getAuthEpoch();
    try {
      const authMe = await apiClient.fetchAuthMe({ silent: false });
      if (epoch !== apiClient.getAuthEpoch()) return false;
      if (authMe.authenticated !== true) {
        clearIdentity();
        set({ ...UNAUTH_STATE, authError: '令牌未通过校验，请核对 server.token 后重试' });
        return false;
      }
      set({ authState: 'authenticated', authMe, authSubmitting: false, authError: '' });
      logger.logLine({
        tag: 'ACTION', from: 'UiStore', target: 'loginWithToken', reason: '令牌鉴权登录成功', detail: authMe.role,
      });
      const loaded = await loadNormalizedPrefs(get().theme);
      if (epoch !== apiClient.getAuthEpoch()) return false;
      if (loaded) {
        applyThemeToDom(loaded.theme);
        set(loaded);
      }
      return true;
    } catch (err: unknown) {
      if (epoch !== apiClient.getAuthEpoch()) return false;
      clearIdentity();
      const msg = commonUtils.extractErrorMessage({ err, fallback: '令牌校验失败，请确认访问令牌正确且服务在线' });
      set({ ...UNAUTH_STATE, authError: msg });
      return false;
    }
  },

  logout(): void {
    clearIdentity();
    logger.logLine({ tag: 'ACTION', from: 'UiStore', target: 'logout', reason: '用户主动退出登录', detail: 'clear token' });
    set({ ...UNAUTH_STATE, authError: '' });
  },
  setUnauthorized(): void {
    if (get().authState === 'unauthorized') return;
    clearIdentity();
    set({ ...UNAUTH_STATE, authError: '访问令牌未配置或已失效，请重新验证' });
  },

  async reloadServerConfig(): Promise<void> {
    const epoch = apiClient.getAuthEpoch();
    const seq = ++reloadSeq;
    set({ reloadingSettings: true });
    try {
      const settingsSnapshot = await apiClient.reloadSettings();
      if (epoch !== apiClient.getAuthEpoch()) throw new Error('登录身份已切换');
      if (seq !== reloadSeq) throw new Error('已重新发起配置重载');
      set({ settingsSnapshot });
    } finally {
      // 保存令牌会改变身份版本，即使没有退出登录，当前请求也必须释放重载锁。
      if (seq === reloadSeq) set({ reloadingSettings: false });
    }
  },
}));
