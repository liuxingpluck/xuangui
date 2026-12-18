/**
 * 积木 AI 全屏「系统设置」工作台（SettingsView）：
 * 1. 对标极简双栏设计：左侧 220px 竖栏承载「搜索设置」与「设置」分组下菜单项；
 * 2. 右侧居中舒展排版（max-width 780px），顶部大标题 + 零 CPU config.yaml 实时同步徽章与手动重载按钮；
 * 3. 对接 GET/PATCH ./api/settings 与共享 Socket.IO `settings` 实时主题，组件卸载自动退订；
 * 4. 导出：SettingsView；子组件：SettingsSectionContent（SettingsSections.tsx）。
 * 挂载方：web/App.tsx。
 */
import { CloseCircleFilled, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { App, Button, Tooltip } from 'antd';
import * as react from 'react';
import * as api from '../../core/ApiClient.ts';
import * as i18n from '../../i18n/I18nStore.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as utils from '../../utils/CommonUtils.ts';
import * as focusHelpers from '../bots-chat/FocusStageHelpers.ts';
import { SettingsSectionContent, type SaveBotInput, type SettingsJobAction } from './SettingsSections.tsx';


// ======================================= 1. 模块常量 =======================================

const LOCAL_SAVE_MUTE_MS = 2_800;
const QUOTA_RETRY_MS = 60_000;
const SYNC_META: Record<api.SettingsSyncStatus, readonly [i18n.I18nKey, string]> = {
  connecting: ['settings.sync.connecting', 'warn'],
  synced: ['settings.sync.synced', 'on'],
  reconnecting: ['settings.sync.reconnecting', 'warn'],
};


// ======================================= 2. 系统设置主视图工作台组件 =======================================

/** 渲染独立全屏「系统设置」双栏极简工作台。 */
export function SettingsView(): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { t } = i18n.useI18n();

  const [activeCategory, setActiveCategory] = react.useState<api.SettingsCategoryId>(() => {
    try {
      const pending = window.sessionStorage.getItem('jb:settings:jumpCategory');
      if (pending) {
        window.sessionStorage.removeItem('jb:settings:jumpCategory');
        if (api.SETTINGS_CATEGORIES.some((c) => c.id === pending)) return pending as api.SettingsCategoryId;
      }
    } catch { /* 忽略受限存储 */ }
    return 'general';
  });
  const [searchQuery, setSearchQuery] = react.useState('');
  const [syncStatus, setSyncStatus] = react.useState<api.SettingsSyncStatus>('connecting');
  const [configRevision, setConfigRevision] = react.useState(0);
  const [localSettings, setLocalSettings] = react.useState<Record<string, unknown> | undefined>();
  const [slices, setSlices] = react.useState<{
    readonly programs: readonly types.ProgramStatusItem[];
    readonly feishuStatus: types.FeishuStatusSnapshot | undefined;
    readonly schedulerJobs: readonly types.ScheduledJob[];
    readonly agyQuota: api.AgyQuotaSummaryResponse | undefined;
  }>({ programs: [], feishuStatus: undefined, schedulerJobs: [], agyQuota: undefined });
  const [devForm, setDevForm] = react.useState({ sourceDir: '', editorPath: 'code.cmd', dirty: false });
  const [tokenInput, setTokenInput] = react.useState(() => api.getSavedAuthToken());
  const [tokenRevision, setTokenRevision] = react.useState(0);
  const [busy, setBusy] = react.useState({
    general: false, botId: '', feishu: false, jobs: false, patchingJobId: '', runningJobId: '',
    services: false, dev: false, agyQuota: false,
  });
  const refs = react.useRef({
    lastLocalSaveAt: 0, mounted: true, snapshotSeq: 0, revision: 0, appliedRevision: 0,
    lastAttemptAt: 0, quotaPending: false,
    sliceSeq: { feishu: 0, services: 0, jobs: 0 },
  });

  react.useEffect(() => { refs.current.mounted = true; return () => { refs.current.mounted = false; }; }, []);
  react.useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<focusHelpers.UiControlCommandPayload>).detail;
      const cat = typeof cmd?.settingsCategory === 'string' ? cmd.settingsCategory.trim() : '';
      if (cat && api.SETTINGS_CATEGORIES.some((c) => c.id === cat)) setActiveCategory(cat as api.SettingsCategoryId);
    };
    window.addEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(focusHelpers.UI_COMMAND_EVENT, onUiCmd);
  }, []);

  const ui = uiStoreMod.useUiStore();
  const botStore = botStoreMod.useBotStore();
  const wsStore = workspaceStoreMod.useWorkspaceStore();
  const activeSettings = localSettings ?? ui.settingsSnapshot;
  const { loadHealth, loadBots, loadModels } = botStore;
  const { loadWorkspaces } = wsStore;

  // Socket 事件只提供已知修订号下限，展示的修订号必须和同一次快照一起提交。
  const applySnapshot = react.useCallback((res: Awaited<ReturnType<typeof api.fetchSettingsWithRevision>>) => {
    const r = refs.current;
    if (!r.mounted || !res.ok || res.configRevision < r.revision) return false;
    r.revision = res.configRevision;
    r.appliedRevision = res.configRevision;
    setConfigRevision(res.configRevision);
    setLocalSettings(res.settings);
    return true;
  }, []);

  const refreshSettingsSnapshot = react.useCallback(async (silent: boolean): Promise<boolean> => {
    const seq = ++refs.current.snapshotSeq;
    try {
      const res = await api.fetchSettingsWithRevision({ silent });
      return seq === refs.current.snapshotSeq && applySnapshot(res);
    } catch {
      return false;
    }
  }, [applySnapshot]);

  const refreshSlice = react.useCallback(async (slice: 'services' | 'feishu' | 'jobs', silent: boolean) => {
    const seq = ++refs.current.sliceSeq[slice];
    const current = (): boolean => refs.current.mounted && refs.current.sliceSeq[slice] === seq;
    setBusy((prev) => ({ ...prev, [slice]: true }));
    try {
      let nextPatch: Partial<typeof slices>;
      if (slice === 'services') nextPatch = { programs: await api.fetchPrograms({ silent }) };
      else if (slice === 'feishu') nextPatch = { feishuStatus: await api.fetchFeishuStatus({ silent }) };
      else nextPatch = { schedulerJobs: await api.listSchedulerJobs({ silent }) };
      if (current()) setSlices((p) => ({ ...p, ...nextPatch }));
    } catch { /* 离线时保留上一次有效数据 */ }
    finally { if (current()) setBusy((prev) => ({ ...prev, [slice]: false })); }
  }, []);

  const refreshAgyQuota = react.useCallback(async (opts: { readonly refresh: boolean; readonly silent: boolean }) => {
    const r = refs.current;
    if (r.quotaPending || (opts.silent && Date.now() - r.lastAttemptAt < QUOTA_RETRY_MS)) return;
    r.lastAttemptAt = Date.now();
    r.quotaPending = true;
    setBusy((prev) => ({ ...prev, agyQuota: true }));
    try {
      const agyQuota = await api.fetchAgyQuota(opts);
      if (refs.current.mounted) setSlices((p) => ({ ...p, agyQuota }));
    } catch (err: unknown) {
      r.lastAttemptAt = Date.now();
      if (!opts.silent && r.mounted) void antdMsg.warning(utils.extractErrorMessage({ err, fallback: '读取额度失败' }));
    } finally {
      r.quotaPending = false;
      if (r.mounted) setBusy((prev) => ({ ...prev, agyQuota: false }));
    }
  }, [antdMsg]);

  const refreshAllRuntime = react.useCallback(async (includeAll: boolean): Promise<boolean> => {
    const tasks: Promise<unknown>[] = [
      refreshSettingsSnapshot(true), loadHealth({ silent: true }), loadBots({ silent: true }),
      loadModels({ silent: true }), refreshSlice('feishu', true),
    ];
    if (includeAll) {
      tasks.push(
        refreshSlice('services', true), refreshSlice('jobs', true),
        refreshAgyQuota({ refresh: false, silent: true }),
      );
    }
    const [snapshotApplied] = await Promise.all(tasks);
    return snapshotApplied === true;
  }, [refreshSettingsSnapshot, loadHealth, loadBots, loadModels, refreshSlice, refreshAgyQuota]);

  react.useEffect(() => {
    setTokenInput(api.getSavedAuthToken());
    void loadWorkspaces({ silent: true });
    void refreshAllRuntime(true);
  }, [loadWorkspaces, refreshAllRuntime]);

  const agyFetchedAt = slices.agyQuota?.fetchedAt ?? 0;
  react.useEffect(() => {
    if (activeCategory !== 'providers') return;
    const checkQuota = (): void => {
      if (document.hidden || Date.now() - agyFetchedAt < QUOTA_RETRY_MS) return;
      void refreshAgyQuota({ refresh: agyFetchedAt > 0, silent: true });
    };
    checkQuota();
    const timer = window.setInterval(checkQuota, QUOTA_RETRY_MS);
    return () => window.clearInterval(timer);
  }, [activeCategory, agyFetchedAt, refreshAgyQuota]);

  react.useEffect(() => api.subscribeSettingsEvents({
    onStatusChange: (s) => { if (refs.current.mounted) setSyncStatus(s); },
    onReady: (evt) => {
      if (!refs.current.mounted || evt.revision <= refs.current.appliedRevision) return;
      refs.current.revision = Math.max(refs.current.revision, evt.revision);
      void refreshSettingsSnapshot(true);
    },
    onConfigChanged: (evt) => {
      if (!refs.current.mounted || evt.revision < refs.current.revision) return;
      refs.current.revision = evt.revision;
      void refreshAllRuntime(false);
      if (Date.now() - refs.current.lastLocalSaveAt > LOCAL_SAVE_MUTE_MS) {
        void antdMsg.info(i18n.translate('settings.msg.externalUpdated'));
      }
    },
  }), [refreshAllRuntime, refreshSettingsSnapshot, antdMsg, tokenRevision]);

  const devFields = api.extractDevFields({ settings: activeSettings });
  react.useEffect(() => {
    if (devForm.dirty || activeSettings === undefined) return;
    setDevForm({ sourceDir: devFields.sourceDir, editorPath: devFields.editorPath || 'code.cmd', dirty: false });
  }, [devForm.dirty, activeSettings, devFields.sourceDir, devFields.editorPath]);

  const runConfigWrite = async (
    locked: boolean, setLock: (v: boolean) => void, fallbackErr: string, fn: () => Promise<void>,
  ): Promise<boolean> => {
    if (locked) return false;
    setLock(true);
    refs.current.lastLocalSaveAt = Date.now();
    try { await fn(); refs.current.lastLocalSaveAt = Date.now(); return true; }
    catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: fallbackErr }));
      return false;
    } finally { if (refs.current.mounted) setLock(false); }
  };

  const handleReloadConfig = (): Promise<boolean> => runConfigWrite(
    ui.reloadingSettings, () => {}, t('settings.msg.reloadFailed'), async () => {
      await ui.reloadServerConfig();
      const applied = await refreshAllRuntime(true);
      if (!refs.current.mounted) return;
      if (!applied) throw new Error(t('settings.msg.reloadFailed'));
      setDevForm((prev) => (prev === devForm ? { ...prev, dirty: false } : prev));
      void antdMsg.success(t('settings.msg.reloaded'));
    },
  );

  const handlePatchGeneral = (patch: api.GeneralSettingsPatch): Promise<boolean> => runConfigWrite(
    busy.general, (v) => setBusy((p) => ({ ...p, general: v })), t('settings.msg.generalSaveFailed'), async () => {
      const res = await api.patchGeneralSettings(patch);
      if (!refs.current.mounted) return;
      if (!res.ok) throw new Error(t('settings.msg.generalSaveFailed'));
      if (applySnapshot(res)) refs.current.snapshotSeq += 1;
      if (patch.feishuEnabled !== undefined || patch.feishuPingTimeoutSec !== undefined) {
        await refreshSlice('feishu', true);
      }
      if (patch.defaultModel !== undefined || patch.dispatcherModel !== undefined) {
        await loadBots({ silent: true });
      }
      void antdMsg.success(t('settings.msg.generalSaved'));
    },
  );

  const handleSaveBot = (input: SaveBotInput): Promise<boolean> => runConfigWrite(
    busy.botId.length > 0, (v) => setBusy((p) => ({ ...p, botId: v ? input.botId : '' })),
    t('settings.msg.botSaveFailed'), async () => {
      await api.patchBotConfig(input);
      await Promise.all([loadBots({ silent: true }), refreshSettingsSnapshot(true)]);
      void antdMsg.success(t('settings.msg.botSaved', { name: input.name || input.botId }));
    },
  );

  const handleSaveDev = (): Promise<boolean> => runConfigWrite(
    busy.dev, (v) => setBusy((p) => ({ ...p, dev: v })), t('settings.msg.devSaveFailed'), async () => {
      const res = await api.updateDevSettings({ sourceDir: devForm.sourceDir, editorPath: devForm.editorPath });
      if (!res.ok) throw new Error(t('settings.msg.devSaveFailed'));
      const [, applied] = await Promise.all([loadHealth({ silent: true }), refreshSettingsSnapshot(true)]);
      if (!refs.current.mounted) return;
      if (!applied) throw new Error(t('settings.msg.devSaveFailed'));
      setDevForm((prev) => (prev === devForm ? { ...prev, dirty: false } : prev));
      let msgKey: i18n.I18nKey = 'settings.msg.devSaved';
      if (res.sourceAvailable === true) msgKey = 'settings.msg.devSavedActive';
      void antdMsg.success(t(msgKey));
    },
  );

  const handleJobAction = async (act: SettingsJobAction): Promise<void> => {
    const lockKey = act.kind === 'run' ? 'runningJobId' : 'patchingJobId';
    if (busy[lockKey] === act.jobId) return;
    setBusy((prev) => ({ ...prev, [lockKey]: act.jobId }));
    const errMap = {
      toggle: 'settings.msg.jobToggleFailed', interval: 'settings.msg.jobIntervalFailed',
      run: 'settings.msg.jobRunFailed',
    } as const;
    try {
      let job: types.ScheduledJob;
      let okMsg: string;
      if (act.kind === 'toggle') {
        job = await api.patchSchedulerJob({ id: act.jobId, enabled: act.enabled });
        const state = job.enabled ? t('settings.msg.jobEnabled') : t('settings.msg.jobPaused');
        okMsg = t('settings.msg.jobStateChanged', { name: job.name, state });
      } else if (act.kind === 'interval') {
        job = await api.patchSchedulerJob({ id: act.jobId, intervalMinutes: act.intervalMinutes });
        okMsg = t('settings.msg.jobIntervalUpdated', { name: job.name, minutes: String(job.intervalMinutes) });
      } else {
        const res = await api.runSchedulerJob({ id: act.jobId });
        job = res.job;
        okMsg = t('settings.msg.jobTriggered', { name: job.name, sessionId: res.sessionId.slice(0, 8) });
      }
      if (!refs.current.mounted) return;
      refs.current.sliceSeq.jobs += 1;
      setBusy((prev) => ({ ...prev, jobs: false }));
      setSlices((prev) => ({
        ...prev, schedulerJobs: prev.schedulerJobs.map((i) => (i.id === job.id ? job : i)),
      }));
      void antdMsg.success(okMsg);
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: t(errMap[act.kind]) }));
    } finally { setBusy((prev) => (prev[lockKey] === act.jobId ? { ...prev, [lockKey]: '' } : prev)); }
  };

  const generalCfg = api.extractGeneralConfig({ settings: activeSettings, feishuStatus: slices.feishuStatus });
  const providers = api.extractProviders({ settings: activeSettings });
  const healthDigest = api.extractHealthDigest(botStore.health);
  const serviceCards = api.mergePluginServices({ liveList: slices.programs });
  const workspaceIds = react.useMemo(() => wsStore.workspaces.map((w) => w.id), [wsStore.workspaces]);
  const localizedCategories = react.useMemo(() => api.SETTINGS_CATEGORIES.map((item) => {
    const keys = i18n.SETTINGS_CATEGORY_KEY_MAP[item.id];
    return { id: item.id, label: t(keys.label), subtitle: t(keys.desc), keywords: `${t(keys.kw)} ${item.keywords}` };
  }), [t]);
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredCategories = react.useMemo(() => {
    if (!trimmedQuery) return localizedCategories;
    return localizedCategories.filter((c) => {
      const hay = `${c.label} ${c.subtitle} ${c.keywords}`.toLowerCase();
      return hay.includes(trimmedQuery);
    });
  }, [trimmedQuery, localizedCategories]);
  const currentMeta = localizedCategories.find((c) => c.id === activeCategory)
    ?? localizedCategories[0] ?? api.DEFAULT_SETTINGS_CATEGORY;
  const [syncKey, syncDotState] = SYNC_META[syncStatus];

  const handleSaveToken = (): void => {
    const clean = tokenInput.trim();
    setTokenInput(clean);
    api.saveAuthToken({ token: clean });
    setTokenRevision((prev) => prev + 1);
    void refreshSettingsSnapshot(true);
    void antdMsg.success(t('settings.msg.tokenSaved'));
  };

  const onlineDot = botStore.online ? 'on' : 'off';

  return (
    <main className="jb-settings-page" aria-label={t('settings.pageAria')}>
      <aside className="jb-settings-sidebar" aria-label={t('settings.sidebarAria')}>
        <div className="jb-settings-search">
          <SearchOutlined className="jb-settings-search__icon" aria-hidden="true" />
          <input type="text" className="jb-settings-search__input" value={searchQuery}
            placeholder={t('settings.searchPlaceholder')} aria-label={t('settings.searchPlaceholder')}
            onChange={(ev) => setSearchQuery(ev.target.value)} />
          {searchQuery && (
            <button type="button" className="jb-settings-search__clear" aria-label={t('settings.searchClearAria')}
              onClick={() => setSearchQuery('')}><CloseCircleFilled /></button>
          )}
        </div>
        <div className="jb-settings-nav-group">
          <div className="jb-settings-nav-group__label">{t('settings.navGroupLabel')}</div>
          <nav className="jb-settings-nav" aria-label={t('settings.navAria')}>
            {filteredCategories.length === 0 && (
              <div className="jb-settings-nav__empty">{t('settings.searchEmpty')}</div>
            )}
            {filteredCategories.map((cat) => (
              <button key={cat.id} type="button" className="jb-settings-nav__item"
                data-active={activeCategory === cat.id} onClick={() => setActiveCategory(cat.id)}>{cat.label}</button>
            ))}
          </nav>
        </div>
        <div className="jb-settings-sidebar__foot">
          <span className="jb-status-dot" data-state={onlineDot} aria-hidden="true" />
          <span className="jb-settings-sidebar__meta">:{healthDigest.portText} · {healthDigest.versionText}</span>
        </div>
      </aside>

      <div className="jb-settings-main">
        <div className="jb-settings-content">
          <header className="jb-settings-header">
            <div className="jb-settings-header__heading">
              <h1 className="jb-settings-header__title">{currentMeta.label}</h1>
              <p className="jb-settings-header__desc">{currentMeta.subtitle}</p>
            </div>
            <div className="jb-settings-header__actions">
              <Tooltip title={t('settings.sync.tooltip', { revision: String(configRevision) })}>
                <span className="jb-sync-badge" data-state={syncDotState}>
                  <span className="jb-status-dot" data-state={syncDotState} aria-hidden="true" />
                  <span>{t(syncKey)}</span>
                </span>
              </Tooltip>
              <Tooltip title={t('settings.reloadTooltip')}>
                <Button size="small" type="text" className="jb-reload-icon-btn"
                  aria-label={t('settings.reloadTooltip')} icon={<ReloadOutlined />}
                  loading={ui.reloadingSettings} onClick={() => void handleReloadConfig()} />
              </Tooltip>
            </div>
          </header>

          <SettingsSectionContent
            category={activeCategory} theme={ui.theme} generalCfg={generalCfg} providers={providers}
            agyQuota={slices.agyQuota} models={botStore.models} bots={botStore.bots} workspaceIds={workspaceIds}
            healthDigest={healthDigest} serviceCards={serviceCards} feishuStatus={slices.feishuStatus}
            schedulerJobs={slices.schedulerJobs} online={botStore.online} configRevision={configRevision}
            tokenInput={tokenInput} devForm={devForm} busy={busy}
            onChangeTheme={(nextTheme) => ui.setTheme({ theme: nextTheme })}
            onPatchGeneral={(patch) => void handlePatchGeneral(patch)} onChangeToken={setTokenInput}
            onSaveToken={handleSaveToken} onSaveBot={handleSaveBot}
            onRefreshSlice={(slice) => void refreshSlice(slice, false)}
            onRefreshAgyQuota={() => void refreshAgyQuota({ refresh: true, silent: false })}
            onSelectCategory={setActiveCategory} onJobAction={(act) => void handleJobAction(act)}
            onChangeDev={(patch) => setDevForm((p) => ({ ...p, ...patch, dirty: true }))}
            onSaveDev={() => void handleSaveDev()} />
        </div>
      </div>
    </main>
  );
}
