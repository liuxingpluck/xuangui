/**
 * 积木 AI 全屏「系统设置」全量分类面板子组件集（SettingsSections）：
 * 1. 导出 SectionBlock、SettingRow 通用排版原语与统一分发入口 SettingsSectionContent；
 * 2. 涵盖 8 大单概念设置视图（常规 / 模型 / 机器人 / 渠道 / 定时巡检 / 插件服务 / 存储 / 开发）；
 * 3. 通过 TitleLine、MiniPill、RefreshBtn、DefaultModelSelect、ClampedIntDraft 消除重复排版样板；
 * 4. 挂载方：web/plugins/settings/SettingsView.tsx。
 */
import {
  CloudDownloadOutlined, MoonOutlined, PlayCircleOutlined, SaveOutlined, StopOutlined, SunOutlined, SyncOutlined,
} from '@ant-design/icons';
import { App, AutoComplete, Button, Input, InputNumber, Progress, Segmented, Select, Switch } from 'antd';
import * as react from 'react';
import * as api from '../../core/ApiClient.ts';
import * as i18n from '../../i18n/I18nStore.ts';
import * as modelSearchSelect from '../../shared/ModelSearchSelect.tsx';
import type * as types from '../../types/Types.ts';
import * as focusHelpers from '../bots-chat/FocusStageHelpers.ts';
import { SharedDirsPanel } from './SharedDirsPanel.tsx';

//==========================================================
// 1. 辅助类型、静态常量与格式化纯函数
//==========================================================

/** 单个机器人内联编辑表单草稿。 */
interface BotEditDraft {
  /** 机器人展示名称草稿。 */
  readonly name: string;
  /** 绑定默认模型 ID 草稿。 */
  readonly model: string;
  /** 绑定默认工作区编号草稿。 */
  readonly workspace: string;
  /** 直属父级机器人 ID 草稿（支持最多三层层级）。 */
  readonly parentBotId: string;
  /** 可选 Q 版动态头像地址草稿。 */
  readonly avatar: string;
}
/** 国际化翻译函数类型别名。 */
type TranslateFn = ReturnType<typeof i18n.useI18n>['t'];

/** 核心实例数据目录静态说明表（供「存储」板块渲染）。 */
const CORE_DATA_DIRS: ReadonlyArray<readonly [string, i18n.I18nKey]> = [
  ['channels/', 'settings.storage.dir.channels'], ['memory/', 'settings.storage.dir.memory'],
  ['prompts/', 'settings.storage.dir.prompts'], ['knowledge/', 'settings.storage.dir.knowledge'],
  ['d3runtime/', 'settings.storage.dir.d3runtime'],
  ['logs/', 'settings.storage.dir.logs'], ['cache/', 'settings.storage.dir.cache'],
];

/** 格式化时间戳（含月日或仅时分秒）。 */
function formatTimestamp(ts: number | null, withDate: boolean, emptyText: string): string {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return emptyText;
  const d = new Date(ts);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const tPart = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  return withDate ? `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${tPart}` : tPart;
}

/** 判断定时任务是否属于「主动陪伴静默巡检」核心巡检项（用于置顶高亮）。 */
const isProactiveInspectionJob = (j: types.ScheduledJob): boolean => (
  /主动陪伴|静默巡检|proactive|companion/iu.test(`${j.name} ${j.prompt}`)
);

/** 将 ISO 重置时间格式化为「剩余倒计时 + 本地时钟」（与 Antigravity 原生 View Usage 一致）。 */
function formatQuotaResetTime(rawIso: string | null, percent: number): string {
  if (!rawIso) {
    if (percent >= 100) return '满额（尚未触发计时）';
    return '待触发重置';
  }
  const ts = Date.parse(rawIso);
  if (!Number.isFinite(ts)) return rawIso;
  const d = new Date(ts);
  const now = new Date();
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const timePart = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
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

/** 按剩余百分比返回进度条语义颜色（高余额翠绿、中余额琥珀、低余额警戒红）。 */
function resolveQuotaStrokeColor(percent: number): string {
  if (percent >= 50) return 'var(--jb-ok)';
  if (percent >= 20) return 'var(--jb-warn)';
  return '#ef4444';
}

/** 解析单个飞书应用运行态对应的状态圆点与展示标签键名。 */
function resolveFeishuAppBadge(app: types.FeishuAppStatus): { readonly dot: string; readonly labelKey: i18n.I18nKey } {
  if (!app.enabled) return { dot: 'off', labelKey: 'settings.channels.badgeDisabled' };
  if (app.connected) return { dot: 'on', labelKey: 'settings.channels.badgeConnected' };
  return { dot: 'warn', labelKey: 'settings.channels.badgeDisconnected' };
}


//==========================================================
// 2. 通用排版原语与复用控件
//==========================================================

/** 渲染参考图风格的小节容器（小节标题 + 可选 1 行灰字说明 + 右侧操作/刷新按钮 + 圆角列表底框）。 */
export function SectionBlock(props: {
  readonly title: react.ReactNode; readonly hint?: react.ReactNode; readonly extra?: react.ReactNode;
  readonly refresh?: { readonly loading: boolean; readonly label: string; readonly onClick: () => void };
  readonly bare?: boolean; readonly ariaLabel?: string; readonly children: react.ReactNode;
}): react.JSX.Element {
  const aria = props.ariaLabel ?? (typeof props.title === 'string' ? props.title : undefined);
  const rf = props.refresh;
  const extraNode = props.extra ?? (rf && (
    <Button size="small" icon={<SyncOutlined />} loading={rf.loading} onClick={rf.onClick}>{rf.label}</Button>
  ));
  return (
    <section className="jb-set-section" aria-label={aria}>
      <div className="jb-set-section__head">
        <div>
          <h2 className="jb-set-section__title">{props.title}</h2>
          {props.hint !== undefined && <p className="jb-set-section__hint">{props.hint}</p>}
        </div>
        {extraNode !== undefined && <div className="jb-set-section__extra">{extraNode}</div>}
      </div>
      {props.bare ? props.children : <div className="jb-set-group">{props.children}</div>}
    </section>
  );
}

/** 渲染极简分组单行（左标题 + 1 行灰字说明，右侧内联控件通过 children 或 control 传入）。 */
export function SettingRow(props: {
  readonly title: react.ReactNode; readonly desc?: react.ReactNode;
  readonly control?: react.ReactNode; readonly children?: react.ReactNode;
  readonly wrap?: boolean; readonly footer?: boolean; readonly highlight?: boolean;
  readonly inlineControl?: boolean; readonly monoTitle?: boolean;
}): react.JSX.Element {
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
        {props.desc !== undefined && <div className="jb-set-row__desc">{props.desc}</div>}
      </div>
      {rightSlot !== undefined && <div className={ctrlCls}>{rightSlot}</div>}
    </div>
  );
}

/** 紧凑状态胶囊徽章（统一 data-state 语义着色）。 */
const MiniPill = (p: { readonly state: string; readonly children: react.ReactNode }): react.JSX.Element => (
  <span className="jb-mini-pill" data-state={p.state}>{p.children}</span>
);

/** 带可选状态圆点与等宽标识胶囊的单行标题排版原语。 */
const TitleLine = (p: {
  readonly dot?: string; readonly text: react.ReactNode; readonly monoPill?: string; readonly tail?: react.ReactNode;
}): react.JSX.Element => (
  <span className="jb-set-row__title-line">
    {p.dot !== undefined && <span className="jb-status-dot" data-state={p.dot} aria-hidden="true" />}
    <span>{p.text}</span>
    {p.monoPill !== undefined && <code className="jb-mono-pill">{p.monoPill}</code>}
    {p.tail}
  </span>
);

/** 共用全局默认模型下拉选择器（供「常规」与「模型」两板块复用）。 */
function DefaultModelSelect(p: {
  readonly models: readonly types.ModelOptionItem[]; readonly value: string;
  readonly placeholder: string; readonly saving: boolean; readonly onChange: (model: string) => void;
}): react.JSX.Element {
  const options = react.useMemo(
    () => api.buildModelSelectOptions({ models: p.models, currentValue: p.value }), [p.models, p.value],
  );
  const trimmed = p.value.trim();
  return (
    <modelSearchSelect.ModelSearchSelect
      className="jb-control-select-lg" placeholder={p.placeholder}
      value={trimmed.length > 0 ? trimmed : undefined} options={options}
      loading={p.saving} disabled={p.saving} onChange={(val) => p.onChange(val)}
    />
  );
}

/** 共用带范围钳制与失焦/回车提交的整数草稿输入组件（供飞书心跳超时与定时任务间隔复用）。 */
function ClampedIntDraft(p: {
  readonly value: number; readonly draft: number | undefined; readonly min: number; readonly max: number;
  readonly disabled: boolean; readonly unit: string; readonly saveLabel: string;
  readonly onDraftChange: (v: number | undefined) => void; readonly onCommit: () => void;
}): react.JSX.Element {
  const dirty = p.draft !== undefined && Math.round(p.draft) !== p.value;
  return (
    <>
      <InputNumber size="small" min={p.min} max={p.max} precision={0} className="jb-input-interval"
        value={p.draft ?? p.value} disabled={p.disabled} onBlur={p.onCommit} onPressEnter={p.onCommit}
        onChange={(val) => {
          if (val === null) { p.onDraftChange(undefined); return; }
          if (typeof val === 'number' && Number.isFinite(val)) p.onDraftChange(val);
        }} />
      <span className="jb-inline-unit">{p.unit}</span>
      {dirty && <Button size="small" type="primary" loading={p.disabled} onClick={p.onCommit}>{p.saveLabel}</Button>}
    </>
  );
}

//==========================================================
// 3. 共享属性契约
//==========================================================

/** 单个机器人配置保存载荷契约。 */
export interface SaveBotInput {
  /** 目标机器人唯一标识。 */
  readonly botId: string;
  /** 待保存的机器人展示名称。 */
  readonly name: string;
  /** 待保存的默认模型 ID。 */
  readonly model: string;
  /** 待保存的默认工作区编号。 */
  readonly workspace: string;
  /** 待保存的直属父级机器人 ID（空串表示顶级）。 */
  readonly parentBotId: string;
  /** 可选自定义头像路径（空串恢复默认 Q 版动态头像）。 */
  readonly avatar?: string;
}

/** 定时巡检任务操作联合类型（启停 / 修改间隔 / 立即试跑）。 */
export type SettingsJobAction =
  | { readonly kind: 'toggle'; readonly jobId: string; readonly enabled: boolean }
  | { readonly kind: 'interval'; readonly jobId: string; readonly intervalMinutes: number }
  | { readonly kind: 'run'; readonly jobId: string };

/** 设置页 8 大分类内容统一共享属性契约。 */
export interface SettingsSectionContentProps {
  /** 当前激活的设置分类标识。 */
  readonly category: api.SettingsCategoryId;
  /** 当前全局界面外观主题模式。 */
  readonly theme: types.ThemeMode;
  /** 提取后的常规与飞书全局配置快照。 */
  readonly generalCfg: ReturnType<typeof api.extractGeneralConfig>;
  /** 脱敏后的模型供应商摘要列表。 */
  readonly providers: readonly api.ProviderDigest[];
  /** Antigravity 多账号双池实时额度汇总快照。 */
  readonly agyQuota: api.AgyQuotaSummaryResponse | undefined;
  /** 全站可用模型及思考档位目录。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 全站机器人配置档案列表。 */
  readonly bots: readonly types.BotProfile[];
  /** 全站可用工作区编号候选列表。 */
  readonly workspaceIds: readonly string[];
  /** 格式化后的服务运行健康摘要。 */
  readonly healthDigest: api.HealthDisplayDigest;
  /** 本地插件与后台托管服务状态卡片列表。 */
  readonly serviceCards: readonly types.ProgramStatusItem[];
  /** 飞书多应用实时连接状态快照。 */
  readonly feishuStatus: types.FeishuStatusSnapshot | undefined;
  /** 全站定时巡检与自动化任务列表。 */
  readonly schedulerJobs: readonly types.ScheduledJob[];
  /** 后端主服务当前是否在线。 */
  readonly online: boolean;
  /** 当前配置文件版本号。 */
  readonly configRevision: number;
  /** 远端访问令牌输入框受控值。 */
  readonly tokenInput: string;
  /** 开发者源码目录与外部编辑器路径表单草稿。 */
  readonly devForm: { readonly sourceDir: string; readonly editorPath: string; readonly dirty: boolean };
  /** 各设置分片与单项操作的保存/刷新忙碌状态表。 */
  readonly busy: {
    readonly general: boolean; readonly botId: string; readonly feishu: boolean; readonly jobs: boolean;
    readonly patchingJobId: string; readonly runningJobId: string; readonly services: boolean; readonly dev: boolean;
    readonly agyQuota: boolean;
  };
  /** 切换全局外观主题回调。 */
  readonly onChangeTheme: (theme: types.ThemeMode) => void;
  /** 局部更新常规或飞书配置并写回服务端回调。 */
  readonly onPatchGeneral: (patch: api.GeneralSettingsPatch) => void;
  /** 变更远端访问令牌输入框内容回调。 */
  readonly onChangeToken: (val: string) => void;
  /** 保存远端访问令牌回调。 */
  readonly onSaveToken: () => void;
  /** 提交单个机器人内联配置修改回调。 */
  readonly onSaveBot: (input: SaveBotInput) => Promise<boolean>;
  /** 手动刷新服务、飞书或定时任务分片数据回调。 */
  readonly onRefreshSlice: (slice: 'services' | 'feishu' | 'jobs') => void;
  /** 手动强制刷新 Antigravity 多账号双池实时额度回调。 */
  readonly onRefreshAgyQuota: () => void;
  /** 切换到指定设置分类板块回调。 */
  readonly onSelectCategory: (cat: api.SettingsCategoryId) => void;
  /** 执行定时巡检任务启停、改间隔或立即试跑操作回调。 */
  readonly onJobAction: (act: SettingsJobAction) => void;
  /** 变更开发者目录/编辑器表单字段回调。 */
  readonly onChangeDev: (patch: Partial<{ sourceDir: string; editorPath: string }>) => void;
  /** 提交保存开发者配置回调。 */
  readonly onSaveDev: () => void;
}

/** 内部各分类板块共享属性（在外部属性上注入翻译函数 t）。 */
type SectionProps = SettingsSectionContentProps & { readonly t: TranslateFn };


//==========================================================
// 4. 八大单概念设置分类板块
//==========================================================

/** 渲染「常规」板块：界面语言、外观主题双卡、全局默认模型、运行态摘要与远端令牌。 */
function GeneralSection(p: SectionProps): react.JSX.Element {
  // 1. 读取语言切换器并构建主题卡片与服务状态元数据
  const { locale, setLocale } = i18n.useI18n();
  const { t } = p;
  const localeOptions = react.useMemo(() => [...i18n.LOCALE_OPTIONS], []);
  const serviceDot = p.online ? 'on' : 'off';
  const serviceLabel = p.online ? t('health.running') : t('health.offline');
  const themeCards: readonly [types.ThemeMode, react.JSX.Element, i18n.I18nKey, i18n.I18nKey][] = [
    ['dark-tech', <MoonOutlined key="d" />, 'settings.general.themeDarkTitle', 'settings.general.themeDarkDesc'],
    ['light', <SunOutlined key="l" />, 'settings.general.themeLightTitle', 'settings.general.themeLightDesc'],
  ];


  // 2. 渲染语言、主题双卡、默认模型/令牌及运行态摘要分区
  return (
    <>
      <SectionBlock title={t('settings.general.langSectionTitle')} hint={t('settings.general.langSectionHint')}>
        <SettingRow wrap title={t('settings.general.langLabel')} desc={t('settings.general.langDesc')}>
          <Select className="jb-control-select-lg" aria-label={t('settings.general.langLabel')} value={locale}
            options={localeOptions} onChange={(val) => setLocale(i18n.normalizeAppLocale(val))} />
        </SettingRow>
      </SectionBlock>

      <SectionBlock bare title={t('settings.general.themeTitle')} hint={t('settings.general.themeHint')}>
        <div className="jb-theme-cards">
          {themeCards.map(([id, icon, tk, dk]) => (
            <button key={id} type="button" className="jb-theme-card" data-active={p.theme === id}
              onClick={() => p.onChangeTheme(id)}>
              <span className="jb-theme-card__icon" aria-hidden="true">{icon}</span>
              <span className="jb-theme-card__title">{t(tk)}</span>
              <span className="jb-theme-card__desc">{t(dk)}</span>
            </button>
          ))}
        </div>
      </SectionBlock>

      <SectionBlock title={t('settings.general.defaultSecTitle')}>
        <SettingRow wrap title={t('settings.general.defaultModelTitle')} desc={t('settings.general.defaultModelDesc')}>
          <DefaultModelSelect models={p.models} value={p.generalCfg.defaultModel} saving={p.busy.general}
            placeholder={t('settings.general.defaultModelPh')}
            onChange={(defaultModel) => p.onPatchGeneral({ defaultModel })} />
        </SettingRow>
        <SettingRow
          wrap title="语音默认指向机器人"
          desc="开启最左侧全局语音模式时默认对话的机器人；留空将自动跟随置顶第一顺位（默认：萧何）"
        >
          <Select
            className="jb-control-select-lg" value={p.generalCfg.voiceDefaultBot}
            loading={p.busy.general} disabled={p.busy.general}
            options={[
              { value: '', label: '自动跟随置顶首位（推荐：萧何）' },
              ...p.bots.map((b) => ({ value: b.id, label: `${b.name} (${b.id})` })),
            ]}
            onChange={(val) => p.onPatchGeneral({ voiceDefaultBot: typeof val === 'string' ? val : '' })}
          />
        </SettingRow>
        <SettingRow wrap inlineControl title={t('settings.general.tokenTitle')} desc={t('settings.general.tokenDesc')}>
          <Input.Password className="jb-control-input-md" value={p.tokenInput}
            placeholder={t('settings.general.tokenPh')} onPressEnter={p.onSaveToken}
            onChange={(ev) => p.onChangeToken(ev.target.value)} />
          <Button size="small" type="primary" onClick={p.onSaveToken}>{t('common.save')}</Button>
        </SettingRow>
      </SectionBlock>

      <SectionBlock title={t('settings.general.runtimeTitle')}>
        <SettingRow inlineControl title={t('settings.general.serviceTitle')} desc={t('settings.general.serviceDesc')}>
          <span className="jb-status-dot" data-state={serviceDot} aria-hidden="true" />
          <span className="jb-mono-text">
            {serviceLabel} · :{p.healthDigest.portText} · {p.healthDigest.versionText}
          </span>
        </SettingRow>
        <SettingRow title={t('settings.general.dataDirRevTitle')} desc={t('settings.general.dataDirRevDesc')}>
          <code className="jb-mono-pill">{p.healthDigest.dataDirText} · rev #{String(p.configRevision)}</code>
        </SettingRow>
      </SectionBlock>
    </>
  );
}

/** 渲染单条额度窗口进度条（如 5 小时窗口或 7 天周度窗口）。 */
function AgyQuotaMeter(props: {
  /** 窗口标签文本。 */
  readonly label: string;
  /** 窗口额度数据。 */
  readonly window: api.AgyQuotaWindow | null;
  /** 无数据时的说明文案。 */
  readonly emptyNote?: string;
}): react.JSX.Element {
  const { label, window: win, emptyNote } = props;
  if (win === null || win.remainingPercent === null) {
    return (
      <div className="jb-agy-meter jb-agy-meter--empty">
        <div className="jb-agy-meter__head">
          <span className="jb-agy-meter__label">{label}</span>
          <span className="jb-agy-meter__reset">{emptyNote ?? '暂无数据'}</span>
        </div>
      </div>
    );
  }
  const pct = win.remainingPercent;
  const valCls = pct <= 0 ? 'jb-agy-meter__val jb-agy-meter__val--zero' : 'jb-agy-meter__val';
  return (
    <div className="jb-agy-meter">
      <div className="jb-agy-meter__head">
        <span className="jb-agy-meter__label">{label}</span>
        <span className={valCls}>{String(pct)}% 剩余</span>
      </div>
      <Progress
        percent={pct} showInfo={false} size="small"
        strokeColor={resolveQuotaStrokeColor(pct)} trailColor="var(--jb-border)"
      />
      <div className="jb-agy-meter__reset">{formatQuotaResetTime(win.resetTime, pct)}</div>
    </div>
  );
}

/** 渲染「供应商」专页：Antigravity 多账号双池（Claude / Gemini）实时额度看板 + 其余上游供应商清单。 */
function ProvidersSection(p: SectionProps): react.JSX.Element {
  // 1. 汇总 Antigravity 物理账号与其余上游模型供应商
  const { t } = p;
  const quota = p.agyQuota;
  const accounts = quota?.accounts ?? [];
  const otherProviders = p.providers.filter((item) => item.api !== 'agy-acp' && item.api !== 'agy-cli');
  const agyTotalAccounts = quota?.totalAccounts ?? 0;
  const agyTotalAcp = quota?.totalAcpProviders ?? p.providers.filter((x) => x.api === 'agy-acp').length;
  const agyTotalCli = quota?.totalCliProviders ?? p.providers.filter((x) => x.api === 'agy-cli').length;
  const fetchedLabel = quota ? formatTimestamp(quota.fetchedAt, false, '—') : '探测中...';
  const cacheLabel = quota?.cached === true ? '60s 缓存' : '实时';
  let agyEmptyText = '当前 config.yaml 尚未配置 agy-acp 或 agy-cli 供应商。';
  if (p.busy.agyQuota) agyEmptyText = '正在通过各账号专属代理查询 Claude 与 Gemini 实时额度...';


  // 2. 渲染 Antigravity 多账号双池实时额度卡片与其他上游供应商列表
  return (
    <>
      <SectionBlock
        bare
        title={`Antigravity 多账号与双池实时额度 (${String(agyTotalAccounts)} 个账号)`}
        hint="同一物理账号下的 ACP 常驻通道与 CLI 通道共用同一份 Google Cloud Code 额度，拆分为 Claude 与 Gemini 两块独立池。"
        extra={
          <Button
            size="small" icon={<SyncOutlined spin={p.busy.agyQuota} />}
            loading={p.busy.agyQuota} onClick={p.onRefreshAgyQuota}
          >
            刷新实时额度
          </Button>
        }
      >
        <div className="jb-agy-summary-bar">
          <span className="jb-agy-stat">
            物理账号 <strong>{String(agyTotalAccounts)}</strong> 个
          </span>
          <span className="jb-agy-stat">
            ACP 常驻通道 <strong>{String(agyTotalAcp)}</strong> 个
          </span>
          <span className="jb-agy-stat">
            CLI 通道 <strong>{String(agyTotalCli)}</strong> 个
          </span>
          <span className="jb-agy-stat jb-agy-stat--muted">
            更新时间：{fetchedLabel}（{cacheLabel}）
          </span>
        </div>

        {accounts.length === 0 && (
          <div className="jb-set-group">
            <div className="jb-set-empty">{agyEmptyText}</div>
          </div>
        )}

        <div className="jb-agy-card-list">
          {accounts.map((acct, idx) => {
            const dotState = acct.status === 'ok' ? 'on' : 'warn';
            const statusText = acct.status === 'ok' ? '额度在线' : (acct.errorMessage || '状态异常');
            return (
              <div key={acct.accountId} className="jb-agy-card">
                <div className="jb-agy-card__head">
                  <div className="jb-agy-card__ident">
                    <span className="jb-status-dot" data-state={dotState} aria-hidden="true" />
                    <strong className="jb-agy-card__title">
                      账号 #{String(idx + 1)} · {acct.accountId}
                    </strong>
                    {acct.planName.length > 0 && <MiniPill state="on">{acct.planName}</MiniPill>}
                    {acct.maskedEmail.length > 0 && (
                      <span className="jb-mono-text jb-table-muted">{acct.maskedEmail}</span>
                    )}
                  </div>
                  <div className="jb-agy-card__meta">
                    <MiniPill state={dotState}>{statusText}</MiniPill>
                    <code className="jb-mono-pill">代理 {acct.proxyLabel}</code>
                    <code className="jb-mono-pill">{acct.executableName}</code>
                  </div>
                </div>

                <div className="jb-agy-card__channels">
                  {acct.acpProviders.map((pid) => (
                    <MiniPill key={`acp-${pid}`} state="accent">ACP · {pid}</MiniPill>
                  ))}
                  {acct.cliProviders.map((pid) => (
                    <MiniPill key={`cli-${pid}`} state="neutral">CLI · {pid}</MiniPill>
                  ))}
                  <span className="jb-table-muted">已配置 {String(acct.models.length)} 个模型</span>
                </div>

                {acct.status !== 'ok' && acct.errorMessage.length > 0 && (
                  <div className="jb-agy-card__err">{acct.errorMessage}</div>
                )}

                <div className="jb-agy-pools">
                  <div className="jb-agy-pool">
                    <div className="jb-agy-pool__head">
                      <span className="jb-agy-pool__name">Gemini Models</span>
                      <span className="jb-agy-pool__sub">Gemini 4 Neon / Carbon / Hydrogen</span>
                    </div>
                    <AgyQuotaMeter label="每周限额（Weekly）" window={acct.gemini.weekly} emptyNote="暂无周度数据" />
                    <AgyQuotaMeter label="5 小时限额（5h）" window={acct.gemini.fiveHour} />
                  </div>

                  <div className="jb-agy-pool">
                    <div className="jb-agy-pool__head">
                      <span className="jb-agy-pool__name">Claude and GPT models</span>
                      <span className="jb-agy-pool__sub">Claude Opus 5.5 / Sonnet 5.5</span>
                    </div>
                    <AgyQuotaMeter label="每周限额（Weekly）" window={acct.claude.weekly} emptyNote="暂无周度数据" />
                    <AgyQuotaMeter label="5 小时限额（5h）" window={acct.claude.fiveHour} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SectionBlock>

      <SectionBlock
        title={`其他上游模型供应商 (${String(otherProviders.length)})`}
        hint="包含 Magpie 聚合网关（百炼 Token Plan / ZCode / OpenRouter）、本地模型与中继通道"
        ariaLabel={t('settings.models.providersAria')}
      >
        {otherProviders.length === 0 && <div className="jb-set-empty">{t('settings.models.providersEmpty')}</div>}
        {otherProviders.map((item) => (
          <SettingRow
            key={item.id} wrap
            title={
              <TitleLine
                text={item.id}
                tail={
                  <span className="jb-chip-list">
                    <MiniPill state="accent">{item.api}</MiniPill>
                    {item.modelCount > 0 && <MiniPill state="neutral">{String(item.modelCount)} 个模型</MiniPill>}
                  </span>
                }
              />
            }
            desc={
              <span className="jb-mono-text">
                {item.baseUrl || t('settings.models.defaultBaseUrl')}
                {item.proxy ? ` · 代理 ${item.proxy}` : ''}
              </span>
            }
            control={<code className="jb-mono-pill">{item.apiKey}</code>}
          />
        ))}
      </SectionBlock>
    </>
  );
}

/** 渲染「模型」板块：全局默认模型快捷选择、供应商快捷入口与可用模型思考档位表。 */
function ModelsSection(p: SectionProps): react.JSX.Element {
  // 1. 提取国际化翻译函数并渲染默认模型及供应商专页跳转入口
  const { t } = p;
  const agyCount = p.agyQuota?.totalAccounts ?? 0;
  const provDesc = `已登记 ${String(p.providers.length)} 个供应商配置`
    + `（含 ${String(agyCount)} 个 Antigravity 物理账号，独立拆分 Claude 与 Gemini 额度）`;
  return (
    <>
      <SectionBlock title={t('settings.models.defaultTitle')}>
        <SettingRow wrap title={t('settings.general.defaultModelTitle')} desc={t('settings.models.defaultDesc')}>
          <DefaultModelSelect models={p.models} value={p.generalCfg.defaultModel} saving={p.busy.general}
            placeholder={t('settings.models.defaultPh')}
            onChange={(defaultModel) => p.onPatchGeneral({ defaultModel })} />
        </SettingRow>
        <SettingRow
          wrap title="上游供应商与 Antigravity 双池实时额度" desc={provDesc}
          control={
            <Button size="small" onClick={() => p.onSelectCategory('providers')}>
              前往「供应商」查看额度
            </Button>
          }
        />
      </SectionBlock>


      {/* 2. 渲染可用模型清单及对应思考强度档位对照表 */}
      <SectionBlock title={t('settings.models.listTitle', { count: String(p.models.length) })}
        hint={t('settings.models.listHint')} ariaLabel={t('settings.models.listAria')}>
        <div className="jb-settings-table-wrap">
          <table className="jb-settings-table">
            <thead>
              <tr>
                <th>{t('settings.models.colModelId')}</th><th>{t('settings.models.colProviderApi')}</th>
                <th>{t('settings.models.colReasoning')}</th><th>{t('settings.models.colDefaultTier')}</th>
              </tr>
            </thead>
            <tbody>
              {p.models.length === 0 && (
                <tr><td colSpan={4} className="jb-table-muted">{t('settings.models.empty')}</td></tr>
              )}
              {p.models.map((item) => {
                const levels = item.reasoningLevels ?? [];
                const tier = item.defaultReasoningLevel || '—';
                const unsup = t('settings.models.unsupported');
                const pills = levels.map((lv) => <MiniPill key={lv} state="neutral">{lv}</MiniPill>);
                return (
                  <tr key={item.id}>
                    <td className="jb-mono-text">{item.id}</td>
                    <td className="jb-table-muted">{item.provider} · {item.api}</td>
                    <td>
                      {levels.length === 0 && <span className="jb-table-muted">{unsup}</span>}
                      {levels.length > 0 && <span className="jb-chip-list">{pills}</span>}
                    </td>
                    <td>
                      {tier === '—' && <span className="jb-table-muted">—</span>}
                      {tier !== '—' && <MiniPill state="on">{tier}</MiniPill>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </SectionBlock>
    </>
  );
}

/** 渲染「机器人」板块：每个机器人支持直接编辑名称、模型与工作区并写回 config.yaml。 */
function BotsSection(p: SectionProps): react.JSX.Element {
  // 1. 维护每个机器人的行内编辑草稿与工作区候选列表
  const { t } = p;
  const [drafts, setDrafts] = react.useState<Readonly<Record<string, BotEditDraft>>>({});
  const workspaceOptions = react.useMemo(() => {
    const ids = new Set<string>(['default', ...p.workspaceIds.map((id) => id.trim()).filter(Boolean)]);
    return [...ids].map((value) => ({ value }));
  }, [p.workspaceIds]);


  // 2. 定义草稿读写、重置与保存提交处理函数
  const getDraft = (b: types.BotProfile): BotEditDraft => drafts[b.id] ?? {
    name: b.name, model: b.model, workspace: b.workspace,
    parentBotId: b.parentBotId ?? '', avatar: b.avatar ?? '',
  };
  const patchDraft = (b: types.BotProfile, patch: Partial<BotEditDraft>): void => setDrafts((prev) => ({
    ...prev, [b.id]: { ...getDraft(b), ...patch },
  }));
  const resetDraft = (botId: string): void => setDrafts((prev) => {
    const next = { ...prev }; delete next[botId]; return next;
  });
  const handleSave = async (b: types.BotProfile): Promise<void> => {
    const d = getDraft(b);
    const payload: SaveBotInput = {
      botId: b.id, name: d.name.trim(), model: d.model.trim(),
      workspace: d.workspace.trim(), parentBotId: d.parentBotId.trim(), avatar: d.avatar.trim(),
    };
    if (await p.onSaveBot(payload)) resetDraft(b.id);
  };
  const botById = react.useMemo(() => new Map(p.bots.map((b) => [b.id, b])), [p.bots]);
  const getDepth = (botId: string): number => {
    let depth = 0;
    let cur = botById.get(botId);
    while (cur !== undefined && (cur.parentBotId ?? '').trim().length > 0 && depth < 4) {
      cur = botById.get((cur.parentBotId ?? '').trim());
      depth += 1;
    }
    return depth;
  };
  const isDescendant = (candId: string, ancestorId: string): boolean => {
    let cur = botById.get(candId);
    for (let step = 0; step < 4 && cur !== undefined; step += 1) {
      const pid = (cur.parentBotId ?? '').trim();
      if (pid === ancestorId) return true;
      cur = pid.length > 0 ? botById.get(pid) : undefined;
    }
    return false;
  };
  const getSubtreeHeight = (botId: string): number => {
    let maxH = 0;
    for (const child of p.bots) {
      if ((child.parentBotId ?? '').trim() !== botId) continue;
      maxH = Math.max(maxH, 1 + getSubtreeHeight(child.id));
    }
    return maxH;
  };


  // 3. 逐个渲染机器人可编辑配置卡片
  return (
    <>
      {p.bots.length === 0 && (
        <div className="jb-set-group"><div className="jb-set-empty">{t('settings.bots.empty')}</div></div>
      )}
      {p.bots.map((bot) => {
        // 比较去空格草稿与远端字段以判定脏改，并解析中继/飞书绑定角标
        const draft = getDraft(bot);
        const isSaving = p.busy.botId === bot.id;
        const isDirty = draft.name.trim() !== bot.name.trim()
          || draft.model.trim() !== bot.model.trim() || draft.workspace.trim() !== bot.workspace.trim()
          || draft.parentBotId.trim() !== (bot.parentBotId ?? '').trim()
          || draft.avatar.trim() !== (bot.avatar ?? '').trim();
        const subH = getSubtreeHeight(bot.id);
        const parentOptions = [
          { value: '', label: t('settings.bots.parentNone') },
          ...p.bots
            .filter((cand) => cand.id !== bot.id && !isDescendant(cand.id, bot.id)
              && getDepth(cand.id) + 1 + subH <= 2)
            .map((cand) => ({ value: cand.id, label: `${cand.name} (${cand.id})` })),
        ];
        const modelOptions = api.buildModelSelectOptions({ models: p.models, currentValue: draft.model });
        const modelVal = draft.model.trim().length > 0 ? draft.model.trim() : undefined;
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
                placeholder={t('settings.bots.namePh')} onChange={(ev) => patchDraft(bot, { name: ev.target.value })} />
            </SettingRow>
            <SettingRow wrap title={t('settings.bots.modelTitle')} desc={t('settings.bots.modelDesc')}>
              <modelSearchSelect.ModelSearchSelect
                allowClear className="jb-control-select-lg" placeholder={t('settings.bots.modelPh')}
                value={modelVal} options={modelOptions} disabled={isSaving}
                onChange={(val) => patchDraft(bot, { model: val })}
              />
            </SettingRow>
            <SettingRow wrap title={t('settings.bots.wsTitle')} desc={t('settings.bots.wsDesc')}>
              <AutoComplete className="jb-control-input-md" value={draft.workspace} options={workspaceOptions}
                disabled={isSaving} placeholder="default"
                onChange={(val) => patchDraft(bot, { workspace: val ?? '' })} />
            </SettingRow>
            <SettingRow wrap title={t('settings.bots.parentTitle')} desc={t('settings.bots.parentDesc')}>
              <Select className="jb-control-select-lg" value={draft.parentBotId}
                disabled={isSaving || subH >= 2} options={parentOptions}
                onChange={(val) => {
                  const nextParent = typeof val === 'string' ? val : '';
                  patchDraft(bot, { parentBotId: nextParent });
                }} />
            </SettingRow>
            <SettingRow wrap title="Q版动态头像" desc="任选内置可爱动态机器人 GIF，留空则按角色自动匹配">
              <div className="jb-avatar-picker">
                {focusHelpers.PRESET_BOT_AVATARS.map((preset) => (
                  <button
                    key={preset.id} type="button" className="jb-avatar-picker__item"
                    data-active={draft.avatar.trim() === preset.url}
                    title={preset.label} aria-label={`选择头像：${preset.label}`} disabled={isSaving}
                    onClick={() => patchDraft(bot, { avatar: preset.url })}
                  >
                    <img className="jb-avatar-gif" src={preset.url} alt={preset.label} />
                  </button>
                ))}
                <Button size="small" type="text" disabled={isSaving} onClick={() => patchDraft(bot, { avatar: '' })}>
                  默认
                </Button>
              </div>
            </SettingRow>
            <SettingRow footer inlineControl
              title={<span className="jb-set-row__desc">{t('settings.bots.execMode', { mode: relayText })}</span>}>
              {isDirty && (
                <Button size="small" type="text" disabled={isSaving}
                  onClick={() => resetDraft(bot.id)}>{t('settings.bots.reset')}</Button>
              )}
              <Button size="small" type="primary" icon={<SaveOutlined />} loading={isSaving}
                disabled={!isDirty || draft.name.trim().length === 0}
                onClick={() => void handleSave(bot)}>{t('settings.bots.saveChanges')}</Button>
            </SettingRow>
          </SectionBlock>
        );
      })}
    </>
  );
}

/** 渲染「渠道」板块：飞书总开关与心跳超时（立即写回 config.yaml）及多应用实时在线状态。 */
function ChannelsSection(p: SectionProps): react.JSX.Element {
  // 1. 维护飞书心跳超时草稿、机器人名称索引与钳制提交逻辑
  const { t } = p;
  const [pingDraft, setPingDraft] = react.useState<number | undefined>(undefined);
  const botNameMap = react.useMemo(() => new Map(p.bots.map((b) => [b.id, b.name])), [p.bots]);

  /** 将心跳超时草稿钳制在 3~120 秒后提交写回 config.yaml（防保存期重入）。 */
  const commitPing = (): void => {
    if (p.busy.general || pingDraft === undefined || !Number.isFinite(pingDraft)) return;
    const clamped = Math.max(3, Math.min(120, Math.round(pingDraft)));
    setPingDraft(undefined);
    if (clamped !== p.generalCfg.feishuPingTimeoutSec) p.onPatchGeneral({ feishuPingTimeoutSec: clamped });
  };

  const apps = p.feishuStatus?.apps ?? [];
  const onlineApps = apps.filter((a) => a.connected).length;


  // 2. 渲染飞书全局开关/心跳配置分节与多应用实时在线状态列表
  return (
    <>
      <SectionBlock title={t('settings.channels.feishuTitle')} hint={t('settings.channels.feishuHint')}>
        <SettingRow title={t('settings.channels.enableTitle')} desc={t('settings.channels.enableDesc')}>
          <Switch checked={p.generalCfg.feishuEnabled} loading={p.busy.general}
            onChange={(feishuEnabled) => p.onPatchGeneral({ feishuEnabled })} />
        </SettingRow>
        <SettingRow wrap inlineControl title={t('settings.channels.pingTitle')} desc={t('settings.channels.pingDesc')}>
          <ClampedIntDraft value={p.generalCfg.feishuPingTimeoutSec} draft={pingDraft} min={3} max={120}
            disabled={p.busy.general} unit={t('settings.channels.secUnit')} saveLabel={t('common.save')}
            onDraftChange={setPingDraft} onCommit={commitPing} />
        </SettingRow>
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
    </>
  );
}

/** 渲染「定时巡检」板块：展示全部定时任务、主动陪伴静默巡检状态、间隔修改、一键启停与立即运行。 */
function SchedulerSection(p: SectionProps): react.JSX.Element {
  // 1. 维护间隔草稿并置顶「主动陪伴/静默巡检」核心巡检任务
  const { t } = p;
  const [intervalDrafts, setIntervalDrafts] = react.useState<Readonly<Record<string, number>>>({});
  const sortedJobs = react.useMemo(() => [...p.schedulerJobs].sort((a, b) => {
    const aHot = isProactiveInspectionJob(a); const bHot = isProactiveInspectionJob(b);
    if (aHot !== bHot) return aHot ? -1 : 1;
    return b.createdAt - a.createdAt;
  }), [p.schedulerJobs]);
  const enabledCount = p.schedulerJobs.filter((j) => j.enabled).length;


  // 2. 草稿更新与区间钳制提交（1~10080 分钟）
  const setDraftFor = (jobId: string, val: number | undefined): void => setIntervalDrafts((prev) => {
    if (val === undefined) { const next = { ...prev }; delete next[jobId]; return next; }
    return { ...prev, [jobId]: val };
  });
  /** 将定时任务间隔草稿钳制为 1~10080 分钟并提交服务端生效。 */
  const commitInterval = (job: types.ScheduledJob): void => {
    const draftVal = intervalDrafts[job.id];
    if (p.busy.patchingJobId === job.id || draftVal === undefined || !Number.isFinite(draftVal)) return;
    const cleanInt = Math.max(1, Math.min(10_080, Math.round(draftVal)));
    setDraftFor(job.id, undefined);
    if (cleanInt !== job.intervalMinutes) p.onJobAction({ kind: 'interval', jobId: job.id, intervalMinutes: cleanInt });
  };


  // 3. 渲染定时巡检任务行（间隔输入 + 立即试跑 + 启停开关）
  return (
    <SectionBlock title={t('settings.scheduler.title', { count: String(p.schedulerJobs.length) })}
      hint={t('settings.scheduler.hint', { enabled: String(enabledCount) })}
      refresh={{ loading: p.busy.jobs, label: t('common.refresh'), onClick: () => p.onRefreshSlice('jobs') }}>
      {sortedJobs.length === 0 && <div className="jb-set-empty">{t('settings.scheduler.empty')}</div>}
      {sortedJobs.map((job) => {
        const isHot = isProactiveInspectionJob(job); const isPatching = p.busy.patchingJobId === job.id;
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
            <>
              <MiniPill state={dotState}>{statusLabel}</MiniPill>
              {isHot && <MiniPill state="accent">{t('settings.scheduler.proactiveBadge')}</MiniPill>}
            </>
          )} />
        );
        return (
          <SettingRow key={job.id} wrap inlineControl highlight={isHot} desc={jobDesc} title={jobTitle}>
            <span className="jb-inline-unit">{t('settings.scheduler.everyPrefix')}</span>
            <ClampedIntDraft value={job.intervalMinutes} draft={intervalDrafts[job.id]} min={1} max={10080}
              disabled={isPatching} unit={t('settings.scheduler.minuteUnit')} saveLabel={t('common.save')}
              onDraftChange={(v) => setDraftFor(job.id, v)} onCommit={() => commitInterval(job)} />
            <Button size="small" icon={<PlayCircleOutlined />} loading={p.busy.runningJobId === job.id}
              onClick={() => p.onJobAction({ kind: 'run', jobId: job.id })}>{t('settings.scheduler.runNow')}</Button>
            <Switch size="small" checked={job.enabled} loading={isPatching}
              onChange={(enabled) => p.onJobAction({ kind: 'toggle', jobId: job.id, enabled })} />
          </SettingRow>
        );
      })}
    </SectionBlock>
  );
}

/** 渲染「插件服务」板块：离线运行时引擎（d3runtime 双线路下载）、外部伴生服务探活与在线内核插件。 */
function PluginsSection(p: SectionProps): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { t, serviceCards } = p;
  const [region, setRegion] = react.useState<types.D3NetworkRegion>('cn');
  const [runtimes, setRuntimes] = react.useState<readonly types.D3RuntimeItem[]>([]);
  const [rtLoading, setRtLoading] = react.useState<boolean>(false);

  const loadRuntimes = react.useCallback(async (silent: boolean): Promise<void> => {
    if (!silent) setRtLoading(true);
    try {
      const list = await api.fetchD3RuntimeStatus({ silent });
      setRuntimes(list);
    } catch { /* 忽略离线探测失败 */ }
    finally { if (!silent) setRtLoading(false); }
  }, []);

  react.useEffect(() => { void loadRuntimes(false); }, [loadRuntimes]);
  const anyDownloading = runtimes.some((item) => item.state === 'downloading');
  react.useEffect(() => {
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
    try { await api.cancelD3Runtime({ id }); await loadRuntimes(true); } catch { /* 忽略取消异常 */ }
  };

  const onlineCount = serviceCards.filter((s) => s.online).length;
  const externalHint = t('settings.plugins.externalHint', {
    online: String(onlineCount), total: String(serviceCards.length),
  });
  const backendPlugins = p.healthDigest.backendPlugins;
  return (
    <>
      <SectionBlock
        title="离线运行时引擎（d3runtime）"
        hint="100% 离线本地模型与解析运行环境，统一存放在数据目录 d3runtime/，按需勾选安装、绝不强绑云端 API"
        extra={(
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Segmented size="small" value={region}
              options={[
                { label: '中国大陆加速（魔搭 / 国内镜像）', value: 'cn' },
                { label: '国际官方源', value: 'global' },
              ]}
              onChange={(val) => { if (val === 'cn' || val === 'global') setRegion(val); }} />
            <Button size="small" icon={<SyncOutlined />} loading={rtLoading}
              onClick={() => void loadRuntimes(false)}>{t('common.refresh')}</Button>
          </div>
        )}>
        {runtimes.length === 0 && <div className="jb-set-empty">正在检测 d3runtime 运行时状态…</div>}
        {runtimes.map((item) => {
          let dot = 'off';
          let pillText = '未安装';
          if (item.ready) { dot = 'on'; pillText = '已就绪'; }
          else if (item.state === 'downloading') { dot = 'warn'; pillText = `${String(item.progress)}%`; }
          else if (item.state === 'error') { dot = 'warn'; pillText = '失败'; }
          let descText = `${item.summary} · 约 ${String(item.approxSizeMb)} MB`;
          if (item.state === 'downloading' || item.state === 'error') {
            descText = `${item.message} · 约 ${String(item.approxSizeMb)} MB`;
          }
          const actionBtnType = item.ready ? 'default' : 'primary';
          const actionBtnLabel = item.ready ? '重新校验' : '一键安装';
          return (
            <SettingRow key={item.id} wrap inlineControl desc={descText}
              title={<TitleLine dot={dot} text={item.title} monoPill={item.relDir} />}>
              {item.state === 'downloading' && (
                <>
                  <div style={{ width: 110 }}>
                    <Progress percent={item.progress} size="small" status="active" showInfo={false} />
                  </div>
                  <Button size="small" danger icon={<StopOutlined />}
                    onClick={() => void handleCancelRuntime(item.id)}>取消</Button>
                </>
              )}
              {item.state !== 'downloading' && (
                <>
                  <MiniPill state={dot}>{pillText}</MiniPill>
                  <Button size="small" type={actionBtnType} icon={<CloudDownloadOutlined />}
                    onClick={() => void handleInstallRuntime(item.id)}>
                    {actionBtnLabel}
                  </Button>
                </>
              )}
            </SettingRow>
          );
        })}
      </SectionBlock>

      <SectionBlock title={t('settings.plugins.externalTitle')} hint={externalHint} refresh={{
        loading: p.busy.services, label: t('settings.plugins.reprobe'),
        onClick: () => p.onRefreshSlice('services'),
      }}>
        {serviceCards.map((svc) => {
          const dotState = svc.online ? 'on' : 'off';
          const statusText = svc.online ? t('health.online') : t('health.offline');
          let metaText = svc.summary ?? t('settings.plugins.noSummary');
          if (svc.version) metaText = `${metaText} · v${svc.version}`;
          return (
            <SettingRow key={svc.id} desc={metaText}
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
              {backendPlugins.map((n) => <span key={n} className="jb-plugin-chip">{n}</span>)}
            </div>
          )}
        </div>
      </SectionBlock>
    </>
  );
}

/** 渲染「存储」板块：展示精简后的 6 大核心目录及 SQLite / 三轨日志路径。 */
function StorageSection(p: SectionProps): react.JSX.Element {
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
      </SectionBlock>
    </>
  );
}

/** 渲染「开发」板块：源码根目录与编辑器命令配置，保存后立即写回 config.yaml。 */
function DevSection(p: SectionProps): react.JSX.Element {
  const { t } = p;
  const mapped = p.healthDigest.sourceAvailable;
  const statusText = mapped ? t('settings.dev.statusMapped') : t('settings.dev.statusUnmapped');
  const handleEnterSave = (): void => { if (p.devForm.dirty && !p.busy.dev) p.onSaveDev(); };
  return (
    <SectionBlock title={t('settings.dev.title')} hint={t('settings.dev.hint')}>
      <SettingRow title={t('settings.dev.statusTitle')} desc={t('settings.dev.statusDesc')}
        control={<MiniPill state={mapped ? 'on' : 'warn'}>{statusText}</MiniPill>} />
      <SettingRow wrap title={<label htmlFor="jb-dev-source-dir">{t('settings.dev.sourceDirTitle')}</label>}
        desc={t('settings.dev.sourceDirDesc')}>
        <Input id="jb-dev-source-dir" className="jb-control-input-lg" value={p.devForm.sourceDir}
          placeholder={t('settings.dev.sourceDirPh')} onPressEnter={handleEnterSave}
          onChange={(ev) => p.onChangeDev({ sourceDir: ev.target.value })} />
      </SettingRow>
      <SettingRow wrap title={<label htmlFor="jb-dev-editor-path">{t('settings.dev.editorPathTitle')}</label>}
        desc={t('settings.dev.editorPathDesc')}>
        <Input id="jb-dev-editor-path" className="jb-control-input-md" value={p.devForm.editorPath}
          placeholder="code.cmd" onPressEnter={handleEnterSave}
          onChange={(ev) => p.onChangeDev({ editorPath: ev.target.value })} />
      </SettingRow>
      <SettingRow footer title={<span className="jb-set-row__desc">{t('settings.dev.saveHint')}</span>}>
        <Button type="primary" size="small" icon={<SaveOutlined />} loading={p.busy.dev}
          disabled={!p.devForm.dirty} onClick={p.onSaveDev}>{t('settings.dev.saveConfig')}</Button>
      </SettingRow>
    </SectionBlock>
  );
}

//==========================================================
// 5. 分类分发映射与总入口组件
//==========================================================

/** 9 大设置分类组件查表分发映射。 */
const SECTION_RENDERERS: Readonly<Record<api.SettingsCategoryId, (props: SectionProps) => react.JSX.Element>> = {
  general: GeneralSection, providers: ProvidersSection, models: ModelsSection, bots: BotsSection,
  channels: ChannelsSection, scheduler: SchedulerSection, plugins: PluginsSection, storage: StorageSection,
  dev: DevSection,
};

/** 按当前激活设置分类渲染对应面板内容（供 SettingsView 统一挂载）。 */
export function SettingsSectionContent(props: SettingsSectionContentProps): react.JSX.Element {
  const { t } = i18n.useI18n();
  const Comp = SECTION_RENDERERS[props.category];
  return <div className="jb-set-stack"><Comp {...props} t={t} /></div>;
}
