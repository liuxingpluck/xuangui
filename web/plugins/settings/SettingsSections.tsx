/**
 * 积木 AI 全屏「系统设置」全量分类面板子组件集（SettingsSections）：
 * 涵盖 9 大设置视图（常规 / 供应商 / 模型 / 机器人 / 渠道 / 定时巡检 / 插件服务 / 存储 / 开发）。
 */
import * as I from '@ant-design/icons';
import { App, AutoComplete, Button, Input, InputNumber, Progress, Segmented, Select, Switch } from 'antd';
import { useCallback, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import * as api from '../../core/ApiClient.ts';
import * as i18n from '../../i18n/I18nStore.ts';
import { ModelSearchSelect } from '../../shared/ModelSearchSelect.tsx';
import type * as types from '../../types/Types.ts';
import { PRESET_BOT_AVATARS } from '../bots-chat/FocusStageHelpers.ts';
import { EarPairingsPanel } from './EarPairingsPanel.tsx';
import { SharedDirsPanel } from './SharedDirsPanel.tsx';


// ======================================= 1. 辅助类型、静态常量与格式化纯函数 =======================================

interface BotEditDraft {
  readonly name: string; readonly model: string; readonly workspace: string;
  readonly parentBotId: string; readonly avatar: string;
}
type TranslateFn = ReturnType<typeof i18n.useI18n>['t'];

const CORE_DATA_DIRS: ReadonlyArray<readonly [string, i18n.I18nKey]> = [
  ['channels/', 'settings.storage.dir.channels'], ['memory/', 'settings.storage.dir.memory'],
  ['prompts/', 'settings.storage.dir.prompts'], ['knowledge/', 'settings.storage.dir.knowledge'],
  ['d3runtime/', 'settings.storage.dir.d3runtime'], ['logs/', 'settings.storage.dir.logs'],
  ['cache/', 'settings.storage.dir.cache'],
];
const p2 = (n: number): string => String(n).padStart(2, '0');
const isProactiveInspectionJob = (j: types.ScheduledJob): boolean =>
  /主动陪伴|静默巡检|proactive|companion/iu.test(`${j.name} ${j.prompt}`);

function formatTimestamp(ts: number | null, withDate: boolean, emptyText: string): string {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return emptyText;
  const d = new Date(ts);
  const tPart = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  return withDate ? `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${tPart}` : tPart;
}

function formatQuotaResetTime(rawIso: string | null, percent: number): string {
  if (!rawIso) return percent >= 100 ? '满额（尚未触发计时）' : '待触发重置';
  const ts = Date.parse(rawIso);
  if (!Number.isFinite(ts)) return rawIso;
  const d = new Date(ts);
  const now = new Date();
  const timePart = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const clockLabel = sameDay ? timePart : `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${timePart}`;
  const diffMs = ts - now.getTime();
  if (diffMs <= 0) return `即将刷新重置（${clockLabel}）`;
  const totalMins = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${String(days)}天 ${String(hours)}小时后重置（${clockLabel}）`;
  if (hours > 0) return `${String(hours)}小时 ${String(mins)}分后重置（${clockLabel}）`;
  return `${String(mins)}分钟后重置（${clockLabel}）`;
}

function resolveQuotaStrokeColor(percent: number): string {
  if (percent >= 50) return 'var(--jb-ok)';
  return percent >= 20 ? 'var(--jb-warn)' : '#ef4444';
}

function resolveFeishuAppBadge(app: types.FeishuAppStatus): { readonly dot: string; readonly labelKey: i18n.I18nKey } {
  if (!app.enabled) return { dot: 'off', labelKey: 'settings.channels.badgeDisabled' };
  if (app.connected) return { dot: 'on', labelKey: 'settings.channels.badgeConnected' };
  return { dot: 'warn', labelKey: 'settings.channels.badgeDisconnected' };
}


// ======================================= 2. 通用排版原语与复用控件 =======================================

function SectionBlock(props: {
  readonly title: ReactNode; readonly hint?: ReactNode; readonly extra?: ReactNode;
  readonly refresh?: { readonly loading: boolean; readonly label: string; readonly onClick: () => void };
  readonly bare?: boolean; readonly ariaLabel?: string; readonly children: ReactNode;
}): JSX.Element {
  const aria = props.ariaLabel ?? (typeof props.title === 'string' ? props.title : undefined);
  const rf = props.refresh;
  const extraNode = props.extra ?? (rf && (
    <Button size="small" icon={<I.SyncOutlined />} loading={rf.loading} onClick={rf.onClick}>{rf.label}</Button>
  ));
  return (
    <section className="jb-set-section" aria-label={aria}>
      <div className="jb-set-section__head">
        <div>
          <h2 className="jb-set-section__title">{props.title}</h2>
          {props.hint !== undefined && <p className="jb-set-section__hint">{props.hint}</p>}</div>
        {extraNode !== undefined && <div className="jb-set-section__extra">{extraNode}</div>}</div>
      {props.bare ? props.children : <div className="jb-set-group">{props.children}</div>}</section>
  );
}

function SettingRow(props: {
  readonly title: ReactNode; readonly desc?: ReactNode; readonly control?: ReactNode; readonly children?: ReactNode;
  readonly wrap?: boolean; readonly footer?: boolean; readonly highlight?: boolean;
  readonly inlineControl?: boolean; readonly monoTitle?: boolean;
}): JSX.Element {
  let rowCls = 'jb-set-row';
  if (props.wrap) rowCls += ' jb-set-row--wrap';
  if (props.footer) rowCls += ' jb-set-row--footer';
  let ctrlCls = 'jb-set-row__control';
  if (props.inlineControl) ctrlCls += ' jb-set-row__control--inline';
  const titleCls = props.monoTitle ? 'jb-set-row__title jb-mono-text' : 'jb-set-row__title';
  const rightSlot = props.children ?? props.control;
  return (
    <div className={rowCls} data-highlight={props.highlight === true}>
      <div className="jb-set-row__info">
        <div className={titleCls}>{props.title}</div>
        {props.desc !== undefined && <div className="jb-set-row__desc">{props.desc}</div>}</div>
      {rightSlot !== undefined && <div className={ctrlCls}>{rightSlot}</div>}</div>
  );
}

const MiniPill = (p: { readonly state: string; readonly children: ReactNode }): JSX.Element => (
  <span className="jb-mini-pill" data-state={p.state}>{p.children}</span>
);

const TitleLine = (p: {
  readonly dot?: string; readonly text: ReactNode; readonly monoPill?: string; readonly tail?: ReactNode;
}): JSX.Element => (
  <span className="jb-set-row__title-line">
    {p.dot !== undefined && <span className="jb-status-dot" data-state={p.dot} aria-hidden="true" />}
    <span>{p.text}</span>
    {p.monoPill !== undefined && <code className="jb-mono-pill">{p.monoPill}</code>}
    {p.tail}</span>
);

function DefaultModelSelect(p: {
  readonly models: readonly types.ModelOptionItem[]; readonly value: string;
  readonly placeholder: string; readonly saving: boolean; readonly allowClear?: boolean;
  readonly onChange: (model: string) => void;
}): JSX.Element {
  const options = useMemo(
    () => api.buildModelSelectOptions({ models: p.models, currentValue: p.value }), [p.models, p.value],
  );
  return (
    <ModelSearchSelect className="jb-control-select-lg" placeholder={p.placeholder}
      allowClear={p.allowClear}
      value={p.value.trim() || undefined} options={options} loading={p.saving} disabled={p.saving}
      onChange={p.onChange} />
  );
}

function ClampedIntDraft(p: {
  readonly value: number; readonly draft: number | undefined; readonly min: number; readonly max: number;
  readonly disabled: boolean; readonly unit: string; readonly saveLabel: string;
  readonly onDraftChange: (v: number | undefined) => void; readonly onCommit: () => void;
}): JSX.Element {
  const dirty = p.draft !== undefined && Math.round(p.draft) !== p.value;
  return (
    <>
      <InputNumber size="small" min={p.min} max={p.max} precision={0} className="jb-input-interval"
        value={p.draft ?? p.value} disabled={p.disabled} onBlur={p.onCommit}
        onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) p.onCommit(); }}
        onChange={(val) => {
          if (val === null) p.onDraftChange(undefined);
          else if (typeof val === 'number' && Number.isFinite(val)) p.onDraftChange(val);
        }} />
      <span className="jb-inline-unit">{p.unit}</span>
      {dirty && <Button size="small" type="primary" loading={p.disabled} onClick={p.onCommit}>{p.saveLabel}</Button>}</>
  );
}


// ======================================= 3. 共享属性契约 =======================================

export interface SaveBotInput {
  readonly botId: string; readonly name: string; readonly model: string;
  readonly workspace: string; readonly parentBotId: string; readonly avatar?: string;
}
export type SettingsJobAction =
  | { readonly kind: 'toggle'; readonly jobId: string; readonly enabled: boolean }
  | { readonly kind: 'interval'; readonly jobId: string; readonly intervalMinutes: number }
  | { readonly kind: 'run'; readonly jobId: string };

interface SettingsSectionContentProps {
  readonly category: api.SettingsCategoryId; readonly theme: types.ThemeMode;
  readonly generalCfg: ReturnType<typeof api.extractGeneralConfig>;
  readonly providers: readonly api.ProviderDigest[]; readonly agyQuota: api.AgyQuotaSummaryResponse | undefined;
  readonly models: readonly types.ModelOptionItem[]; readonly bots: readonly types.BotProfile[];
  readonly workspaceIds: readonly string[]; readonly healthDigest: api.HealthDisplayDigest;
  readonly serviceCards: readonly types.ProgramStatusItem[];
  readonly feishuStatus: types.FeishuStatusSnapshot | undefined; readonly schedulerJobs: readonly types.ScheduledJob[];
  readonly online: boolean; readonly configRevision: number; readonly tokenInput: string;
  readonly devForm: { readonly sourceDir: string; readonly editorPath: string; readonly dirty: boolean };
  readonly busy: {
    readonly general: boolean; readonly botId: string; readonly feishu: boolean; readonly jobs: boolean;
    readonly patchingJobId: string; readonly runningJobId: string; readonly services: boolean;
    readonly dev: boolean; readonly agyQuota: boolean;
  };
  readonly onChangeTheme: (theme: types.ThemeMode) => void;
  readonly onPatchGeneral: (patch: api.GeneralSettingsPatch) => void;
  readonly onChangeToken: (val: string) => void; readonly onSaveToken: () => void;
  readonly onSaveBot: (input: SaveBotInput) => Promise<boolean>;
  readonly onRefreshSlice: (slice: 'services' | 'feishu' | 'jobs') => void;
  readonly onRefreshAgyQuota: () => void; readonly onSelectCategory: (cat: api.SettingsCategoryId) => void;
  readonly onJobAction: (act: SettingsJobAction) => void;
  readonly onChangeDev: (patch: Partial<{ sourceDir: string; editorPath: string }>) => void;
  readonly onSaveDev: () => void;
}
type SectionProps = SettingsSectionContentProps & { readonly t: TranslateFn };


// ======================================= 4. 九大单概念设置分类板块 =======================================

function GeneralSection(p: SectionProps): JSX.Element {
  const { locale, setLocale } = i18n.useI18n();
  const { t } = p;
  const localeOptions = useMemo(() => [...i18n.LOCALE_OPTIONS], []);
  const serviceDot = p.online ? 'on' : 'off';
  const serviceLabel = p.online ? t('health.running') : t('health.offline');
  const themeCards: readonly [types.ThemeMode, JSX.Element, i18n.I18nKey, i18n.I18nKey][] = [
    ['dark-tech', <I.MoonOutlined key="d" />, 'settings.general.themeDarkTitle', 'settings.general.themeDarkDesc'],
    ['light', <I.SunOutlined key="l" />, 'settings.general.themeLightTitle', 'settings.general.themeLightDesc'],
  ];
  return (
    <>
      <SectionBlock title={t('settings.general.langSectionTitle')} hint={t('settings.general.langSectionHint')}>
        <SettingRow wrap title={t('settings.general.langLabel')} desc={t('settings.general.langDesc')}>
          <Select className="jb-control-select-lg" aria-label={t('settings.general.langLabel')} value={locale}
            options={localeOptions} onChange={(val) => setLocale(i18n.normalizeAppLocale(val))} /></SettingRow>
      </SectionBlock>
      <SectionBlock bare title={t('settings.general.themeTitle')} hint={t('settings.general.themeHint')}>
        <div className="jb-theme-cards">
          {themeCards.map(([id, icon, tk, dk]) => (
            <button key={id} type="button" className="jb-theme-card" data-active={p.theme === id}
              onClick={() => p.onChangeTheme(id)}>
              <span className="jb-theme-card__icon" aria-hidden="true">{icon}</span>
              <span className="jb-theme-card__title">{t(tk)}</span>
              <span className="jb-theme-card__desc">{t(dk)}</span></button>
          ))}</div>
      </SectionBlock>
      <SectionBlock title={t('settings.general.defaultSecTitle')}>
        <SettingRow wrap title={t('settings.general.defaultModelTitle')} desc={t('settings.general.defaultModelDesc')}>
          <DefaultModelSelect models={p.models} value={p.generalCfg.defaultModel} saving={p.busy.general}
            placeholder={t('settings.general.defaultModelPh')}
            onChange={(defaultModel) => p.onPatchGeneral({ defaultModel })} /></SettingRow>
        <SettingRow wrap title="默认分配总控模型"
          desc="用于对话路由与主题归属判定的轻量总控模型（推荐选定 V100 本地快模型）；留空将自动优先本地快模型">
          <DefaultModelSelect models={p.models} value={p.generalCfg.dispatcherModel} saving={p.busy.general}
            allowClear placeholder="自动优先本地快模型（留空自动选择）"
            onChange={(dispatcherModel) => p.onPatchGeneral({ dispatcherModel })} /></SettingRow>
        <SettingRow wrap title="分配思考档位"
          desc="控制分配总控模型判定路由时的推理深度，推荐「低(low)」兼顾响应速度与归属准确度">
          <Segmented size="small" disabled={p.busy.general} value={p.generalCfg.dispatcherThinkingEffort}
            options={[
              { label: '关闭(none)', value: 'none' },
              { label: '低(low·推荐)', value: 'low' },
              { label: '中(medium)', value: 'medium' },
              { label: '高(high)', value: 'high' },
            ]} onChange={(val) => {
              if (val === 'none' || val === 'low' || val === 'medium' || val === 'high') {
                p.onPatchGeneral({ dispatcherThinkingEffort: val });
              }
            }} /></SettingRow>
        <SettingRow wrap title="语音默认指向机器人"
          desc="开启最左侧全局语音模式时默认对话的机器人；留空将自动跟随置顶第一顺位（默认：萧何）">
          <Select className="jb-control-select-lg" value={p.generalCfg.voiceDefaultBot}
            loading={p.busy.general} disabled={p.busy.general} options={[
              { value: '', label: '自动跟随置顶首位（推荐：萧何）' },
              ...p.bots.map((b) => ({ value: b.id, label: `${b.name} (${b.id})` })),
            ]} onChange={(val) => {
              const next = typeof val === 'string' ? val : '';
              p.onPatchGeneral({ voiceDefaultBot: next });
            }} /></SettingRow>
        <SettingRow wrap inlineControl title={t('settings.general.tokenTitle')} desc={t('settings.general.tokenDesc')}>
          <Input.Password className="jb-control-input-md" value={p.tokenInput} data-sensitive="true"
            autoComplete="current-password" placeholder={t('settings.general.tokenPh')}
            onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) p.onSaveToken(); }}
            onChange={(ev) => p.onChangeToken(ev.target.value)} />
          <Button size="small" type="primary" onClick={p.onSaveToken}>{t('common.save')}</Button></SettingRow>
      </SectionBlock>
      <SectionBlock title={t('settings.general.runtimeTitle')}>
        <SettingRow inlineControl title={t('settings.general.serviceTitle')} desc={t('settings.general.serviceDesc')}>
          <span className="jb-status-dot" data-state={serviceDot} aria-hidden="true" />
          <span className="jb-mono-text">
            {serviceLabel} · :{p.healthDigest.portText} · {p.healthDigest.versionText}</span></SettingRow>
        <SettingRow title={t('settings.general.dataDirRevTitle')} desc={t('settings.general.dataDirRevDesc')}>
          <code className="jb-mono-pill">{p.healthDigest.dataDirText} · rev #{String(p.configRevision)}</code>
        </SettingRow>
      </SectionBlock></>
  );
}

function AgyQuotaMeter(props: {
  readonly label: string; readonly window: api.AgyQuotaWindow | null; readonly emptyNote?: string;
}): JSX.Element {
  const { label, window: win, emptyNote } = props;
  if (!win || win.remainingPercent === null) {
    return (
      <div className="jb-agy-meter jb-agy-meter--empty">
        <div className="jb-agy-meter__head">
          <span className="jb-agy-meter__label">{label}</span>
          <span className="jb-agy-meter__reset">{emptyNote ?? '暂无数据'}</span></div></div>
    );
  }
  const pct = win.remainingPercent;
  const valCls = pct <= 0 ? 'jb-agy-meter__val jb-agy-meter__val--zero' : 'jb-agy-meter__val';
  return (
    <div className="jb-agy-meter">
      <div className="jb-agy-meter__head">
        <span className="jb-agy-meter__label">{label}</span>
        <span className={valCls}>{String(pct)}% 剩余</span></div>
      <Progress percent={pct} showInfo={false} size="small"
        strokeColor={resolveQuotaStrokeColor(pct)} trailColor="var(--jb-border)" />
      <div className="jb-agy-meter__reset">{formatQuotaResetTime(win.resetTime, pct)}</div></div>
  );
}

function AgyPoolBlock(p: {
  readonly name: string; readonly sub: string;
  readonly pool: { readonly weekly: api.AgyQuotaWindow | null; readonly fiveHour: api.AgyQuotaWindow | null };
}): JSX.Element {
  return (
    <div className="jb-agy-pool">
      <div className="jb-agy-pool__head">
        <span className="jb-agy-pool__name">{p.name}</span><span className="jb-agy-pool__sub">{p.sub}</span></div>
      <AgyQuotaMeter label="每周限额（Weekly）" window={p.pool.weekly} emptyNote="暂无周度数据" />
      <AgyQuotaMeter label="5 小时限额（5h）" window={p.pool.fiveHour} /></div>
  );
}

function ProvidersSection(p: SectionProps): JSX.Element {
  const { t, agyQuota: quota } = p;
  const accounts = quota?.accounts ?? [];
  const otherProviders = p.providers.filter((item) => item.api !== 'agy-acp' && item.api !== 'agy-cli');
  const agyTotalAccounts = quota?.totalAccounts ?? 0;
  const agyTotalAcp = quota?.totalAcpProviders ?? p.providers.filter((x) => x.api === 'agy-acp').length;
  const agyTotalCli = quota?.totalCliProviders ?? p.providers.filter((x) => x.api === 'agy-cli').length;
  const fetchedLabel = quota ? formatTimestamp(quota.fetchedAt, false, '—') : '探测中...';
  const cacheLabel = quota?.cached === true ? '60s 缓存' : '实时';
  let agyEmptyText = '当前 config.yaml 尚未配置 agy-acp 或 agy-cli 供应商。';
  if (p.busy.agyQuota) agyEmptyText = '正在通过各账号专属代理查询 Claude 与 Gemini 实时额度...';
  return (
    <>
      <SectionBlock bare title={`Antigravity 多账号与双池实时额度 (${String(agyTotalAccounts)} 个账号)`}
        hint="同一物理账号下的 ACP 常驻通道与 CLI 通道共用同一份 Google Cloud Code 额度，拆分为 Claude 与 Gemini 两块独立池。"
        extra={(
          <Button size="small" icon={<I.SyncOutlined spin={p.busy.agyQuota} />}
            loading={p.busy.agyQuota} onClick={p.onRefreshAgyQuota}>刷新实时额度</Button>)}>
        <div className="jb-agy-summary-bar">
          <span className="jb-agy-stat">物理账号 <strong>{String(agyTotalAccounts)}</strong> 个</span>
          <span className="jb-agy-stat">ACP 常驻通道 <strong>{String(agyTotalAcp)}</strong> 个</span>
          <span className="jb-agy-stat">CLI 通道 <strong>{String(agyTotalCli)}</strong> 个</span>
          <span className="jb-agy-stat jb-agy-stat--muted">更新时间：{fetchedLabel}（{cacheLabel}）</span></div>
        {accounts.length === 0 && (
          <div className="jb-set-group"><div className="jb-set-empty">{agyEmptyText}</div></div>)}
        <div className="jb-agy-card-list">
          {accounts.map((acct, idx) => {
            const dotState = acct.status === 'ok' ? 'on' : 'warn';
            const statusText = acct.status === 'ok' ? '额度在线' : (acct.errorMessage || '状态异常');
            return (
              <div key={acct.accountId} className="jb-agy-card">
                <div className="jb-agy-card__head">
                  <div className="jb-agy-card__ident">
                    <span className="jb-status-dot" data-state={dotState} aria-hidden="true" />
                    <strong className="jb-agy-card__title">账号 #{String(idx + 1)} · {acct.accountId}</strong>
                    {acct.planName && <MiniPill state="on">{acct.planName}</MiniPill>}
                    {acct.maskedEmail && <span className="jb-mono-text jb-table-muted">{acct.maskedEmail}</span>}</div>
                  <div className="jb-agy-card__meta">
                    <MiniPill state={dotState}>{statusText}</MiniPill>
                    <code className="jb-mono-pill">代理 {acct.proxyLabel}</code>
                    <code className="jb-mono-pill">{acct.executableName}</code></div></div>
                <div className="jb-agy-card__channels">
                  {acct.acpProviders.map((pid) => <MiniPill key={`acp-${pid}`} state="accent">ACP · {pid}</MiniPill>)}
                  {acct.cliProviders.map((pid) => <MiniPill key={`cli-${pid}`} state="neutral">CLI · {pid}</MiniPill>)}
                  <span className="jb-table-muted">已配置 {String(acct.models.length)} 个模型</span></div>
                {acct.status !== 'ok' && acct.errorMessage && (
                  <div className="jb-agy-card__err">{acct.errorMessage}</div>)}
                <div className="jb-agy-pools">
                  <AgyPoolBlock name="Gemini Models" sub="Gemini 4 Neon / Carbon / Hydrogen" pool={acct.gemini} />
                  <AgyPoolBlock name="Claude and GPT models" sub="Claude Opus 5.5 / Sonnet 5.5" pool={acct.claude} />
                </div></div>
            );
          })}</div>
      </SectionBlock>
      <SectionBlock title={`其他上游模型供应商 (${String(otherProviders.length)})`}
        hint="包含 Magpie 聚合网关（百炼 Token Plan / ZCode / OpenRouter）、本地模型与中继通道"
        ariaLabel={t('settings.models.providersAria')}>
        {otherProviders.length === 0 && <div className="jb-set-empty">{t('settings.models.providersEmpty')}</div>}
        {otherProviders.map((item) => (
          <SettingRow key={item.id} wrap
            control={<code className="jb-mono-pill" data-sensitive="true">{item.apiKey}</code>}
            title={(
              <TitleLine text={item.id} tail={(
                <span className="jb-chip-list">
                  <MiniPill state="accent">{item.api}</MiniPill>
                  {item.modelCount > 0 && <MiniPill state="neutral">{String(item.modelCount)} 个模型</MiniPill>}
                </span>)} />)}
            desc={(
              <span className="jb-mono-text">
                {item.baseUrl || t('settings.models.defaultBaseUrl')}{item.proxy && ` · 代理 ${item.proxy}`}</span>)} />
        ))}
      </SectionBlock></>
  );
}

function ModelsSection(p: SectionProps): JSX.Element {
  const { t } = p;
  const provDesc = `已登记 ${String(p.providers.length)} 个供应商配置`
    + `（含 ${String(p.agyQuota?.totalAccounts ?? 0)} 个 Antigravity 物理账号，独立拆分 Claude 与 Gemini 额度）`;
  return (
    <>
      <SectionBlock title={t('settings.models.defaultTitle')}>
        <SettingRow wrap title={t('settings.general.defaultModelTitle')} desc={t('settings.models.defaultDesc')}>
          <DefaultModelSelect models={p.models} value={p.generalCfg.defaultModel} saving={p.busy.general}
            placeholder={t('settings.models.defaultPh')}
            onChange={(defaultModel) => p.onPatchGeneral({ defaultModel })} /></SettingRow>
        <SettingRow wrap title="上游供应商与 Antigravity 双池实时额度" desc={provDesc}
          control={<Button size="small" onClick={() => p.onSelectCategory('providers')}>前往「供应商」查看额度</Button>} />
      </SectionBlock>
      <SectionBlock title={t('settings.models.listTitle', { count: String(p.models.length) })}
        hint={t('settings.models.listHint')} ariaLabel={t('settings.models.listAria')}>
        <div className="jb-settings-table-wrap">
          <table className="jb-settings-table">
            <thead><tr>
              <th>{t('settings.models.colModelId')}</th><th>{t('settings.models.colProviderApi')}</th>
              <th>{t('settings.models.colReasoning')}</th><th>{t('settings.models.colDefaultTier')}</th>
            </tr></thead>
            <tbody>
              {p.models.length === 0 && (
                <tr><td colSpan={4} className="jb-table-muted">{t('settings.models.empty')}</td></tr>)}
              {p.models.map((item) => {
                const levels = item.reasoningLevels ?? [];
                const tier = item.defaultReasoningLevel || '—';
                return (
                  <tr key={item.id}>
                    <td className="jb-mono-text">{item.id}</td>
                    <td className="jb-table-muted">{item.provider} · {item.api}</td>
                    <td>
                      {levels.length === 0 && (
                        <span className="jb-table-muted">{t('settings.models.unsupported')}</span>)}
                      {levels.length > 0 && (
                        <span className="jb-chip-list">
                          {levels.map((lv) => <MiniPill key={lv} state="neutral">{lv}</MiniPill>)}</span>)}</td>
                    <td>
                      {tier === '—' && <span className="jb-table-muted">—</span>}
                      {tier !== '—' && <MiniPill state="on">{tier}</MiniPill>}</td>
                  </tr>
                );
              })}</tbody></table></div>
      </SectionBlock></>
  );
}

function BotsSection(p: SectionProps): JSX.Element {
  const { t } = p;
  const [drafts, setDrafts] = useState<Readonly<Record<string, BotEditDraft>>>({});
  const workspaceOptions = useMemo(() => {
    const ids = new Set<string>(['default', ...p.workspaceIds.map((id) => id.trim()).filter(Boolean)]);
    return [...ids].map((value) => ({ value }));
  }, [p.workspaceIds]);
  const getDraft = (b: types.BotProfile): BotEditDraft => drafts[b.id] ?? {
    name: b.name, model: b.model, workspace: b.workspace, parentBotId: b.parentBotId ?? '', avatar: b.avatar ?? '',
  };
  const patchDraft = (b: types.BotProfile, patch: Partial<BotEditDraft>): void =>
    setDrafts((prev) => ({ ...prev, [b.id]: { ...(prev[b.id] ?? getDraft(b)), ...patch } }));
  const resetDraft = (botId: string, submitted?: BotEditDraft): void => {
    setDrafts((prev) => {
      if (submitted && prev[botId] !== submitted) return prev;
      const next = { ...prev };
      delete next[botId];
      return next;
    });
  };
  const handleSave = async (b: types.BotProfile): Promise<void> => {
    const d = getDraft(b);
    const ok = await p.onSaveBot({
      botId: b.id, name: d.name.trim(), model: d.model.trim(),
      workspace: d.workspace.trim(), parentBotId: d.parentBotId.trim(), avatar: d.avatar.trim(),
    });
    if (ok) resetDraft(b.id, d);
  };
  const botById = useMemo(() => new Map(p.bots.map((b) => [b.id, b])), [p.bots]);
  const getDepth = (botId: string): number => {
    let depth = 0; let cur = botById.get(botId);
    while (cur && cur.parentBotId?.trim() && depth < 4) { cur = botById.get(cur.parentBotId.trim()); depth += 1; }
    return depth;
  };
  const isDescendant = (candId: string, ancestorId: string): boolean => {
    let cur = botById.get(candId);
    for (let step = 0; step < 4 && cur; step += 1) {
      const pid = cur.parentBotId?.trim() ?? '';
      if (pid === ancestorId) return true;
      cur = pid ? botById.get(pid) : undefined;
    }
    return false;
  };
  const getSubtreeHeight = (botId: string): number => {
    let maxH = 0;
    for (const child of p.bots) {
      if ((child.parentBotId ?? '').trim() === botId) maxH = Math.max(maxH, 1 + getSubtreeHeight(child.id));
    }
    return maxH;
  };
  return (
    <>
      {p.bots.length === 0 && (
        <div className="jb-set-group"><div className="jb-set-empty">{t('settings.bots.empty')}</div></div>)}
      {p.bots.map((bot) => {
        const draft = getDraft(bot);
        const isSaving = p.busy.botId === bot.id;
        const isDirty = draft.name.trim() !== bot.name.trim() || draft.model.trim() !== bot.model.trim()
          || draft.workspace.trim() !== bot.workspace.trim()
          || draft.parentBotId.trim() !== (bot.parentBotId ?? '').trim()
          || draft.avatar.trim() !== (bot.avatar ?? '').trim();
        const subH = getSubtreeHeight(bot.id);
        const parentOptions = [
          { value: '', label: t('settings.bots.parentNone') },
          ...p.bots
            .filter((c) => c.id !== bot.id && !isDescendant(c.id, bot.id) && getDepth(c.id) + 1 + subH <= 2)
            .map((c) => ({ value: c.id, label: `${c.name} (${c.id})` })),
        ];
        const modelOptions = api.buildModelSelectOptions({ models: p.models, currentValue: draft.model });
        let relayText = t('settings.bots.relayLocal');
        if (bot.relayWorker) relayText = t('settings.bots.relayExternal', { worker: bot.relayWorker });
        let feishuState = 'off';
        let feishuLabel = t('settings.bots.feishuUnbound');
        if (bot.feishu?.appIdMasked) {
          feishuLabel = t('settings.bots.feishuPrefix', { appId: bot.feishu.appIdMasked });
          if (bot.feishu.enabled) feishuState = 'on';
          else { feishuState = 'warn'; feishuLabel += t('settings.bots.feishuDisabled'); }
        }
        return (
          <SectionBlock key={bot.id} ariaLabel={t('settings.bots.aria', { name: bot.name })}
            title={<TitleLine text={bot.name} monoPill={bot.id} />}
            extra={<MiniPill state={feishuState}>{feishuLabel}</MiniPill>}>
            <SettingRow wrap title={t('settings.bots.nameTitle')} desc={t('settings.bots.nameDesc')}>
              <Input className="jb-control-input-md" value={draft.name} disabled={isSaving}
                placeholder={t('settings.bots.namePh')}
                onChange={(ev) => patchDraft(bot, { name: ev.target.value })} /></SettingRow>
            <SettingRow wrap title={t('settings.bots.modelTitle')} desc={t('settings.bots.modelDesc')}>
              <ModelSearchSelect allowClear className="jb-control-select-lg"
                placeholder={t('settings.bots.modelPh')} value={draft.model.trim() || undefined}
                options={modelOptions} disabled={isSaving}
                onChange={(model) => patchDraft(bot, { model })} /></SettingRow>
            <SettingRow wrap title={t('settings.bots.wsTitle')} desc={t('settings.bots.wsDesc')}>
              <AutoComplete className="jb-control-input-md" value={draft.workspace} options={workspaceOptions}
                disabled={isSaving} placeholder="default"
                onChange={(val) => patchDraft(bot, { workspace: val ?? '' })} /></SettingRow>
            <SettingRow wrap title={t('settings.bots.parentTitle')} desc={t('settings.bots.parentDesc')}>
              <Select className="jb-control-select-lg" value={draft.parentBotId}
                disabled={isSaving || subH >= 2} options={parentOptions}
                onChange={(val) => {
                  const next = typeof val === 'string' ? val : '';
                  patchDraft(bot, { parentBotId: next });
                }} /></SettingRow>
            <SettingRow wrap title="Q版动态头像" desc="任选内置可爱动态机器人 GIF，留空则按角色自动匹配">
              <div className="jb-avatar-picker">
                {PRESET_BOT_AVATARS.map((preset) => (
                  <button key={preset.id} type="button" className="jb-avatar-picker__item"
                    data-active={draft.avatar.trim() === preset.url} title={preset.label}
                    aria-label={`选择头像：${preset.label}`} disabled={isSaving}
                    onClick={() => patchDraft(bot, { avatar: preset.url })}>
                    <img className="jb-avatar-gif" src={preset.url} alt={preset.label} /></button>
                ))}
                <Button size="small" type="text" disabled={isSaving}
                  onClick={() => patchDraft(bot, { avatar: '' })}>默认</Button></div></SettingRow>
            <SettingRow footer inlineControl
              title={<span className="jb-set-row__desc">{t('settings.bots.execMode', { mode: relayText })}</span>}>
              {isDirty && (
                <Button size="small" type="text" disabled={isSaving}
                  onClick={() => resetDraft(bot.id)}>{t('settings.bots.reset')}</Button>)}
              <Button size="small" type="primary" icon={<I.SaveOutlined />} loading={isSaving}
                disabled={!isDirty || !draft.name.trim()}
                onClick={() => void handleSave(bot)}>{t('settings.bots.saveChanges')}</Button></SettingRow>
          </SectionBlock>
        );
      })}</>
  );
}

function ChannelsSection(p: SectionProps): JSX.Element {
  const { t } = p;
  const [pingDraft, setPingDraft] = useState<number | undefined>(undefined);
  const botNameMap = useMemo(() => new Map(p.bots.map((b) => [b.id, b.name])), [p.bots]);
  const commitPing = (): void => {
    if (p.busy.general || pingDraft === undefined || !Number.isFinite(pingDraft)) return;
    const clamped = Math.max(3, Math.min(120, Math.round(pingDraft)));
    setPingDraft(undefined);
    if (clamped !== p.generalCfg.feishuPingTimeoutSec) p.onPatchGeneral({ feishuPingTimeoutSec: clamped });
  };
  const apps = p.feishuStatus?.apps ?? [];
  const onlineApps = apps.filter((a) => a.connected).length;
  return (
    <>
      <SectionBlock title={t('settings.channels.feishuTitle')} hint={t('settings.channels.feishuHint')}>
        <SettingRow title={t('settings.channels.enableTitle')} desc={t('settings.channels.enableDesc')}>
          <Switch checked={p.generalCfg.feishuEnabled} loading={p.busy.general}
            onChange={(feishuEnabled) => p.onPatchGeneral({ feishuEnabled })} /></SettingRow>
        <SettingRow wrap inlineControl title={t('settings.channels.pingTitle')} desc={t('settings.channels.pingDesc')}>
          <ClampedIntDraft value={p.generalCfg.feishuPingTimeoutSec} draft={pingDraft} min={3} max={120}
            disabled={p.busy.general} unit={t('settings.channels.secUnit')} saveLabel={t('common.save')}
            onDraftChange={setPingDraft} onCommit={commitPing} /></SettingRow>
      </SectionBlock>
      <SectionBlock title={t('settings.channels.appsTitle', { count: String(apps.length) })}
        hint={t('settings.channels.appsHint', { online: String(onlineApps), total: String(apps.length) })}
        refresh={{
          loading: p.busy.feishu, label: t('settings.channels.refreshStatus'),
          onClick: () => p.onRefreshSlice('feishu'),
        }}>
        {apps.length === 0 && <div className="jb-set-empty">{t('settings.channels.appsEmpty')}</div>}
        {apps.map((app) => {
          const matchedBot = botNameMap.get(app.botId);
          let titleText = app.botId || t('settings.channels.unnamedApp');
          if (matchedBot) titleText = `${matchedBot} (${app.botId})`;
          const badge = resolveFeishuAppBadge(app);
          const lastTime = formatTimestamp(app.lastEventAt, false, t('settings.channels.noEvents'));
          let detailText = t('settings.channels.appStats', {
            processed: String(app.processedCount), reconnect: String(app.reconnectCount), lastTime,
          });
          const errTxt = app.lastError.trim();
          if (errTxt) detailText += t('settings.channels.appErrorSuffix', { error: errTxt });
          return (
            <SettingRow key={`${app.appIdPrefix}-${app.botId}`} wrap desc={detailText}
              title={<TitleLine dot={badge.dot} text={titleText} monoPill={`${app.appIdPrefix}****`} />}
              control={<MiniPill state={badge.dot}>{t(badge.labelKey)}</MiniPill>} />
          );
        })}
      </SectionBlock>
      <EarPairingsPanel configRevision={p.configRevision} /></>
  );
}

function SchedulerSection(p: SectionProps): JSX.Element {
  const { t } = p;
  const [intervalDrafts, setIntervalDrafts] = useState<Readonly<Record<string, number>>>({});
  const sortedJobs = useMemo(() => [...p.schedulerJobs].sort((a, b) => {
    const aHot = isProactiveInspectionJob(a); const bHot = isProactiveInspectionJob(b);
    if (aHot !== bHot) return aHot ? -1 : 1;
    return b.createdAt - a.createdAt;
  }), [p.schedulerJobs]);
  const enabledCount = p.schedulerJobs.filter((j) => j.enabled).length;
  const setDraftFor = (jobId: string, val: number | undefined): void => setIntervalDrafts((prev) => {
    if (val === undefined) { const next = { ...prev }; delete next[jobId]; return next; }
    return { ...prev, [jobId]: val };
  });
  const commitInterval = (job: types.ScheduledJob): void => {
    const draftVal = intervalDrafts[job.id];
    if (p.busy.patchingJobId === job.id || draftVal === undefined || !Number.isFinite(draftVal)) return;
    const cleanInt = Math.max(1, Math.min(10_080, Math.round(draftVal)));
    setDraftFor(job.id, undefined);
    if (cleanInt !== job.intervalMinutes) p.onJobAction({ kind: 'interval', jobId: job.id, intervalMinutes: cleanInt });
  };
  return (
    <SectionBlock title={t('settings.scheduler.title', { count: String(p.schedulerJobs.length) })}
      hint={t('settings.scheduler.hint', { enabled: String(enabledCount) })}
      refresh={{ loading: p.busy.jobs, label: t('common.refresh'), onClick: () => p.onRefreshSlice('jobs') }}>
      {sortedJobs.length === 0 && <div className="jb-set-empty">{t('settings.scheduler.empty')}</div>}
      {sortedJobs.map((job) => {
        const isHot = isProactiveInspectionJob(job);
        const isPatching = p.busy.patchingJobId === job.id;
        const dotState = job.enabled ? 'on' : 'off';
        let statusLabel = t('settings.scheduler.paused');
        if (job.enabled) statusLabel = t('settings.scheduler.running');
        const lastRun = formatTimestamp(job.lastRunAt, true, t('settings.scheduler.neverRun'));
        const jobDesc = t('settings.scheduler.desc', {
          bot: job.botId.trim() || t('settings.scheduler.defaultBot'),
          workspace: job.workspaceId.trim() || t('settings.scheduler.defaultWs'), lastRun,
        });
        const jobTitle = (
          <TitleLine dot={dotState} text={job.name} tail={(
            <><MiniPill state={dotState}>{statusLabel}</MiniPill>
              {isHot && <MiniPill state="accent">{t('settings.scheduler.proactiveBadge')}</MiniPill>}</>)} />
        );
        return (
          <SettingRow key={job.id} wrap inlineControl highlight={isHot} desc={jobDesc} title={jobTitle}>
            <span className="jb-inline-unit">{t('settings.scheduler.everyPrefix')}</span>
            <ClampedIntDraft value={job.intervalMinutes} draft={intervalDrafts[job.id]} min={1} max={10080}
              disabled={isPatching} unit={t('settings.scheduler.minuteUnit')} saveLabel={t('common.save')}
              onDraftChange={(v) => setDraftFor(job.id, v)} onCommit={() => commitInterval(job)} />
            <Button size="small" icon={<I.PlayCircleOutlined />} loading={p.busy.runningJobId === job.id}
              onClick={() => p.onJobAction({ kind: 'run', jobId: job.id })}>{t('settings.scheduler.runNow')}</Button>
            <Switch size="small" checked={job.enabled} loading={isPatching}
              onChange={(enabled) => p.onJobAction({ kind: 'toggle', jobId: job.id, enabled })} /></SettingRow>
        );
      })}
    </SectionBlock>
  );
}

function PluginsSection(p: SectionProps): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { t, serviceCards } = p;
  const [region, setRegion] = useState<types.D3NetworkRegion>('cn');
  const [runtimes, setRuntimes] = useState<readonly types.D3RuntimeItem[]>([]);
  const [rtLoading, setRtLoading] = useState(false);
  const loadRuntimes = useCallback(async (silent: boolean): Promise<void> => {
    if (!silent) setRtLoading(true);
    try {
      const list = await api.fetchD3RuntimeStatus({ silent });
      setRuntimes(list);
    } catch { /* 忽略探测失败 */ }
    finally { if (!silent) setRtLoading(false); }
  }, []);
  useEffect(() => {
    void loadRuntimes(false);
  }, [loadRuntimes]);
  const anyDownloading = runtimes.some((item) => item.state === 'downloading');
  useEffect(() => {
    if (!anyDownloading) return undefined;
    const timer = window.setInterval(() => { void loadRuntimes(true); }, 1_200);
    return () => window.clearInterval(timer);
  }, [anyDownloading, loadRuntimes]);
  const handleInstallRuntime = async (id: types.D3RuntimeId): Promise<void> => {
    try {
      await api.installD3Runtime({ id, region });
      void antdMsg.info(`已启动 ${id}（${region === 'cn' ? '中国大陆加速源' : '国际官方源'}）安装任务`);
      await loadRuntimes(true);
    } catch (err: unknown) {
      void antdMsg.error(err instanceof Error ? err.message : '启动安装失败');
    }
  };
  const handleCancelRuntime = async (id: types.D3RuntimeId): Promise<void> => {
    try { await api.cancelD3Runtime({ id }); await loadRuntimes(true); } catch { /* ignore */ }
  };
  const onlineCount = serviceCards.filter((s) => s.online).length;
  const externalHint = t('settings.plugins.externalHint', {
    online: String(onlineCount), total: String(serviceCards.length),
  });
  const backendPlugins = p.healthDigest.backendPlugins;
  return (
    <>
      <SectionBlock title="离线运行时引擎（d3runtime）"
        hint="100% 离线本地模型与解析运行环境，统一存放在数据目录 d3runtime/，按需勾选安装、绝不强绑云端 API"
        extra={(
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Segmented size="small" value={region} options={[
              { label: '中国大陆加速（魔搭 / 国内镜像）', value: 'cn' }, { label: '国际官方源', value: 'global' },
            ]} onChange={(val) => { if (val === 'cn' || val === 'global') setRegion(val); }} />
            <Button size="small" icon={<I.SyncOutlined />} loading={rtLoading}
              onClick={() => void loadRuntimes(false)}>{t('common.refresh')}</Button></div>)}>
        {runtimes.length === 0 && <div className="jb-set-empty">正在检测 d3runtime 运行时状态…</div>}
        {runtimes.map((item) => {
          let dot = 'off'; let pillText = '未安装';
          if (item.ready) { dot = 'on'; pillText = '已就绪'; }
          else if (item.state === 'downloading') { dot = 'warn'; pillText = `${String(item.progress)}%`; }
          else if (item.state === 'error') { dot = 'warn'; pillText = '失败'; }
          let lead = item.summary;
          if (item.state === 'downloading' || item.state === 'error') lead = item.message;
          return (
            <SettingRow key={item.id} wrap inlineControl desc={`${lead} · 约 ${String(item.approxSizeMb)} MB`}
              title={<TitleLine dot={dot} text={item.title} monoPill={item.relDir} />}>
              {item.state === 'downloading' && (
                <>
                  <div style={{ width: 110 }}>
                    <Progress percent={item.progress} size="small" status="active" showInfo={false} /></div>
                  <Button size="small" danger icon={<I.StopOutlined />}
                    onClick={() => void handleCancelRuntime(item.id)}>取消</Button></>)}
              {item.state !== 'downloading' && (
                <>
                  <MiniPill state={dot}>{pillText}</MiniPill>
                  <Button size="small" type={item.ready ? 'default' : 'primary'}
                    icon={<I.CloudDownloadOutlined />} onClick={() => void handleInstallRuntime(item.id)}>
                    {item.ready ? '重新校验' : '一键安装'}</Button></>)}</SettingRow>
          );
        })}
      </SectionBlock>
      <SectionBlock title={t('settings.plugins.externalTitle')} hint={externalHint} refresh={{
        loading: p.busy.services, label: t('settings.plugins.reprobe'),
        onClick: () => { p.onRefreshSlice('services'); },
      }}>
        {serviceCards.map((svc) => {
          const dotState = svc.online ? 'on' : 'off';
          const statusText = svc.online ? t('health.online') : t('health.offline');
          const base = svc.summary ?? t('settings.plugins.noSummary');
          return (
            <SettingRow key={svc.id} desc={svc.version ? `${base} · v${svc.version}` : base}
              title={<TitleLine dot={dotState} text={svc.name} monoPill={`:${String(svc.port)}`} />}
              control={<MiniPill state={dotState}>{statusText}</MiniPill>} />
          );
        })}
      </SectionBlock>
      <SectionBlock title={t('settings.plugins.kernelTitle', { count: String(backendPlugins.length) })}
        hint={t('settings.plugins.kernelHint')}>
        <div className="jb-set-row">
          {backendPlugins.length === 0 && <span className="jb-set-row__desc">{t('settings.plugins.kernelEmpty')}</span>}
          {backendPlugins.length > 0 && (
            <div className="jb-chip-list">
              {backendPlugins.map((n) => <span key={n} className="jb-plugin-chip">{n}</span>)}</div>)}</div>
      </SectionBlock></>
  );
}

function StorageSection(p: SectionProps): JSX.Element {
  const { t } = p;
  const h = p.healthDigest;
  const dirPrefix = h.dataDirText && h.dataDirText !== '-' ? h.dataDirText : 'jimubotsData';
  const pathRows: readonly [i18n.I18nKey, i18n.I18nKey, string][] = [
    ['settings.storage.sqliteTitle', 'settings.storage.sqliteDesc', h.dbPathText],
    ['settings.storage.logRootTitle', 'settings.storage.logRootDesc', `${h.logDirText}/`],
    ['settings.storage.busLogTitle', 'settings.storage.busLogDesc', h.busLogText],
    ['settings.storage.sessionLogTitle', 'settings.storage.sessionLogDesc', t('settings.storage.sessionLogValue')],
    ['settings.storage.webLogTitle', 'settings.storage.webLogDesc', h.webLogText],
  ];
  const dirsHint = (
    <>{t('settings.storage.dirsHintPrefix')} <code className="jb-inline-code">{dirPrefix}/</code>{' '}
      {t('settings.storage.dirsHintSuffix')}</>
  );
  return (
    <>
      <SharedDirsPanel configRevision={p.configRevision} />
      <SectionBlock title={t('settings.storage.dirsTitle')} hint={dirsHint}>
        {CORE_DATA_DIRS.map(([dir, key]) => (
          <SettingRow key={dir} monoTitle title={dir} desc={t(key)}
            control={<code className="jb-mono-pill">{dirPrefix}/{dir}</code>} />
        ))}
      </SectionBlock>
      <SectionBlock title={t('settings.storage.pathsTitle')} hint={t('settings.storage.pathsHint')}>
        {pathRows.map(([tk, dk, val]) => (
          <SettingRow key={tk} title={t(tk)} desc={t(dk)} control={<code className="jb-mono-pill">{val}</code>} />
        ))}
      </SectionBlock></>
  );
}

function DevSection(p: SectionProps): JSX.Element {
  const { t } = p;
  const mapped = p.healthDigest.sourceAvailable;
  const statusText = mapped ? t('settings.dev.statusMapped') : t('settings.dev.statusUnmapped');
  const handleEnterSave = (ev: React.KeyboardEvent<HTMLInputElement>): void => {
    if (ev.nativeEvent.isComposing) return;
    if (p.devForm.dirty && !p.busy.dev) p.onSaveDev();
  };
  return (
    <SectionBlock title={t('settings.dev.title')} hint={t('settings.dev.hint')}>
      <SettingRow title={t('settings.dev.statusTitle')} desc={t('settings.dev.statusDesc')}
        control={<MiniPill state={mapped ? 'on' : 'warn'}>{statusText}</MiniPill>} />
      <SettingRow wrap title={<label htmlFor="jb-dev-source-dir">{t('settings.dev.sourceDirTitle')}</label>}
        desc={t('settings.dev.sourceDirDesc')}>
        <Input id="jb-dev-source-dir" className="jb-control-input-lg" value={p.devForm.sourceDir}
          placeholder={t('settings.dev.sourceDirPh')} onPressEnter={handleEnterSave}
          onChange={(ev) => p.onChangeDev({ sourceDir: ev.target.value })} /></SettingRow>
      <SettingRow wrap title={<label htmlFor="jb-dev-editor-path">{t('settings.dev.editorPathTitle')}</label>}
        desc={t('settings.dev.editorPathDesc')}>
        <Input id="jb-dev-editor-path" className="jb-control-input-md" value={p.devForm.editorPath}
          placeholder="code.cmd" onPressEnter={handleEnterSave}
          onChange={(ev) => p.onChangeDev({ editorPath: ev.target.value })} /></SettingRow>
      <SettingRow footer title={<span className="jb-set-row__desc">{t('settings.dev.saveHint')}</span>}>
        <Button type="primary" size="small" icon={<I.SaveOutlined />} loading={p.busy.dev}
          disabled={!p.devForm.dirty} onClick={p.onSaveDev}>{t('settings.dev.saveConfig')}</Button></SettingRow>
    </SectionBlock>
  );
}


// ======================================= 5. 分类分发映射与总入口组件 =======================================

const SECTION_RENDERERS: Readonly<Record<api.SettingsCategoryId, (props: SectionProps) => JSX.Element>> = {
  general: GeneralSection, providers: ProvidersSection, models: ModelsSection, bots: BotsSection,
  channels: ChannelsSection, scheduler: SchedulerSection, plugins: PluginsSection, storage: StorageSection,
  dev: DevSection,
};

/** 按当前激活设置分类渲染对应面板内容（供 SettingsView 统一挂载）。 */
export function SettingsSectionContent(props: SettingsSectionContentProps): JSX.Element {
  const { t } = i18n.useI18n();
  const Comp = SECTION_RENDERERS[props.category];
  return <div className="jb-set-stack"><Comp {...props} t={t} /></div>;
}
