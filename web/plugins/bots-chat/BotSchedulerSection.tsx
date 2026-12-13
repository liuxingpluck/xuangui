/**
 * 积木 AI 机器人专属自动/定时任务管理区块组件（BotSchedulerSection）：
 * 1. 自动拉取并按 botId 过滤归属当前机器人的定时任务列表，支持启停切换、立即运行、编辑与删除；
 * 2. 点击「查看上次会话」一键直跳对应工作区该会话，也可直接展开其执行轨迹；
 * 3. 提供紧凑的「+ 新建定时任务」表单（默认绑定当前 botId 与默认工作区）；
 * 4. 挂载方：web/plugins/bots-chat/BotModals.tsx、web/mobile/views/bots/MobileBotAdminDrawer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as workspaceJumpHelper from '../../stores/WorkspaceStore.ts';
import type * as wsTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';

//==========================================================
// 1. 常量、属性契约与工作区选项辅助函数
//==========================================================

/** 「每日记忆巡检」一键模板的默认后台触发提示词。 */
const DAILY_MEMORY_PROMPT = '静默巡检近 1~2 天沟通记录与 memory/ 记忆文件，提炼新增关注重点、习惯变化与未收口事项'
  + '并写入 focus.md / style.md；无紧急事项保持静默不打扰。';

/** 定时任务新建/编辑表单草稿结构。 */
interface JobDraft {
  /** 定时任务展示名称。 */
  readonly name: string;
  /** 定时触发间隔（单位：分钟）。 */
  readonly minutes: number;
  /** 目标工作区编号（空串表示跟随机器人默认工作区）。 */
  readonly workspaceId: string;
  /** 定时触发时发送给机器人的提示词指令。 */
  readonly prompt: string;
}

/** 机器人定时任务管理区块属性契约。 */
export interface BotSchedulerSectionProps {
  readonly botId: string;                                      /** 当前管理的机器人唯一 ID */
  readonly defaultWorkspace: string;                           /** 当前机器人默认工作区编号（缺省回退 default） */
  readonly workspaces: readonly wsTypes.WorkspaceSummary[];    /** 全站可用工作区列表（用于下拉） */
  readonly onAfterJump?: () => void;                           /** 可选跳转会话前关闭外层抽屉回调（移动端复用） */
}

/** 规范化定时任务执行间隔（非正数或非法数值兜底 30 分钟）。 */
function normalizeMinutes(val: number): number {
  if (Number.isFinite(val) && val >= 1) return Math.trunc(val);
  return 30;
}

/** 组装定时任务目标工作区下拉选项（确保当前机器人默认工作区或已有值始终可选）。 */
function buildJobWsOpts(
  workspaces: readonly wsTypes.WorkspaceSummary[], defaultWs: string, extraWs?: string,
): Array<{ readonly value: string; readonly label: string }> {
  const options = [{ value: '', label: `跟随机器人默认（${defaultWs.trim() || 'default'}）` }];
  const seen = new Set<string>(['']);
  for (const ws of workspaces) {
    if (!seen.has(ws.id)) { seen.add(ws.id); options.push({ value: ws.id, label: `${ws.name} (${ws.id})` }); }
  }
  const cleanExtra = (extraWs ?? '').trim();
  if (cleanExtra.length > 0 && !seen.has(cleanExtra)) options.push({ value: cleanExtra, label: cleanExtra });
  return options;
}

//==========================================================
// 2. 紧凑表单与机器人定时任务管理主区块组件
//==========================================================

/** 复用新建与行内编辑的紧凑定时任务表单组件。 */
function SchedulerJobForm(props: {
  readonly inline?: boolean; readonly draft: JobDraft;
  readonly wsOptions: Array<{ readonly value: string; readonly label: string }>;
  readonly submitting: boolean; readonly okText: string;
  readonly onChange: (next: JobDraft) => void; readonly onCancel: () => void; readonly onSubmit: () => void;
}): react.JSX.Element {
  const { draft, inline } = props;
  const cls = inline ? 'jb-bot-sched-form jb-bot-sched-form--inline' : 'jb-bot-sched-form';
  return (
    <div className={cls}>
      <div className="jb-bot-cfg-field">
        <label className="jb-bot-cfg-label">任务名称</label>
        <antd.Input
          size="small" placeholder={inline ? undefined : '例如：每日仓库健康巡检'} value={draft.name}
          onChange={(ev) => props.onChange({ ...draft, name: ev.target.value })} /></div>
      <div className="jb-bot-sched-form__row">
        <div className="jb-bot-cfg-field jb-bot-sched-form__min">
          <label className="jb-bot-cfg-label">间隔（分钟）</label>
          <antd.InputNumber
            size="small" min={1} max={43200} className="jb-full-width" value={draft.minutes}
            onChange={(v) => {
              if (typeof v === 'number' && Number.isFinite(v)) props.onChange({ ...draft, minutes: v });
            }} /></div>
        <div className="jb-bot-cfg-field jb-bot-sched-form__ws">
          <label className="jb-bot-cfg-label">{inline ? '工作区' : '执行工作区'}</label>
          <antd.Select
            size="small" value={draft.workspaceId} options={props.wsOptions}
            onChange={(v) => { if (typeof v === 'string') props.onChange({ ...draft, workspaceId: v }); }} /></div>
      </div>
      <div className="jb-bot-cfg-field">
        <label className="jb-bot-cfg-label">{inline ? '触发指令' : '定时指令（Prompt）'}</label>
        <antd.Input.TextArea
          size="small" autoSize={{ minRows: 2, maxRows: 4 }} value={draft.prompt}
          placeholder={inline ? undefined : '到点触发时自动发送给该机器人后台会话的指令…'}
          onChange={(ev) => props.onChange({ ...draft, prompt: ev.target.value })} /></div>
      <div className="jb-bot-sched-form__foot">
        <antd.Button size="small" onClick={props.onCancel}>取消</antd.Button>
        <antd.Button size="small" type="primary" loading={props.submitting}
          onClick={props.onSubmit}>{props.okText}</antd.Button></div></div>);
}

/** 渲染当前机器人的定时任务列表（增删改停/立即试跑/跳工作区查看）及新建紧凑表单。 */
export function BotSchedulerSection(props: BotSchedulerSectionProps): react.JSX.Element {
  // 1. 维护任务列表、新建/行内编辑表单状态与防乱序请求序号
  const { message: antdMsg } = antd.App.useApp();
  const [jobs, setJobs] = react.useState<readonly types.ScheduledJob[]>([]);
  const [loading, setLoading] = react.useState<boolean>(false);
  const [loadError, setLoadError] = react.useState<string>('');
  const [busyJobId, setBusyJobId] = react.useState<string>('');
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  const [createSubmitting, setCreateSubmitting] = react.useState<boolean>(false);
  const [newDraft, setNewDraft] = react.useState<JobDraft>({
    name: '', minutes: 30, workspaceId: props.defaultWorkspace, prompt: '',});
  const [editingJobId, setEditingJobId] = react.useState<string>('');
  const [editDraft, setEditDraft] = react.useState<JobDraft>({ name: '', minutes: 30, workspaceId: '', prompt: '' });
  const fetchSeqRef = react.useRef<number>(0);


  // 2. 按 botId 拉取定时任务并在切换机器人时重置本地表单态
  const fetchJobsForBot = react.useCallback(async (silent?: boolean): Promise<void> => {
    if (props.botId.length === 0) return;
    const mySeq = ++fetchSeqRef.current;
    if (silent !== true) setLoading(true);
    try {
      const allJobs = await apiClient.listSchedulerJobs({ silent: true });
      if (mySeq !== fetchSeqRef.current) return;
      setJobs(allJobs.filter((item) => item.botId === props.botId)); setLoadError('');
    } catch (err: unknown) {
      if (mySeq !== fetchSeqRef.current) return;
      const msg = commonUtils.extractErrorMessage({ err, fallback: '加载定时任务失败' });
      setLoadError(msg.includes('scheduler_unavailable') ? '后台定时任务插件当前未启用' : msg);
    } finally { if (mySeq === fetchSeqRef.current) setLoading(false); }
  }, [props.botId]);

  react.useEffect(() => {
    setCreateOpen(false); setEditingJobId(''); setBusyJobId(''); void fetchJobsForBot(false);
  }, [props.botId, fetchJobsForBot]);
  react.useEffect(() => {
    if (!createOpen) setNewDraft((prev) => ({ ...prev, workspaceId: props.defaultWorkspace }));
  }, [props.defaultWorkspace, createOpen]);


  // 3. 任务加锁操作包装器、保存修改与提交新建任务处理器
  const runJobBusy = async (jobId: string, fallback: string, fn: () => Promise<void>): Promise<void> => {
    if (busyJobId.length > 0) return;
    setBusyJobId(jobId);
    try { await fn(); } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback }));
    } finally { setBusyJobId(''); }
  };
  const replaceJob = (updated: types.ScheduledJob): void => {
    setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  };

  const handleSaveEdit = async (jobId: string): Promise<void> => {
    if (editDraft.name.trim().length === 0 || editDraft.prompt.trim().length === 0) {
      void antdMsg.warning('任务名称与指令正文不能为空'); return;
    }
    await runJobBusy(jobId, '更新定时任务失败', async () => {
      const updated = await apiClient.patchSchedulerJob({
        id: jobId, name: editDraft.name.trim(), intervalMinutes: normalizeMinutes(editDraft.minutes),
        workspaceId: editDraft.workspaceId, prompt: editDraft.prompt.trim(),});
      replaceJob(updated); setEditingJobId(''); void antdMsg.success('已更新定时任务');});
  };

  const handleCreateSubmit = async (): Promise<void> => {
    if (createSubmitting) return;
    if (newDraft.name.trim().length === 0 || newDraft.prompt.trim().length === 0) {
      void antdMsg.warning('请填写定时任务名称与触发指令'); return;
    }
    setCreateSubmitting(true);
    try {
      const created = await apiClient.createSchedulerJob({
        name: newDraft.name.trim(), intervalMinutes: normalizeMinutes(newDraft.minutes),
        prompt: newDraft.prompt.trim(), workspaceId: newDraft.workspaceId, botId: props.botId, enabled: true,});
      setJobs((prev) => [created, ...prev]);
      setNewDraft({ name: '', minutes: 30, workspaceId: props.defaultWorkspace, prompt: '' });
      setCreateOpen(false); void antdMsg.success('已创建定时任务');
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '创建定时任务失败' }));
    } finally { setCreateSubmitting(false); }
  };


  // 4. 渲染定时任务工具栏、折叠新建表单与任务卡片列表
  return (
    <section className="jb-bot-cfg-section" aria-label="机器人定时任务管理">
      <div className="jb-bot-cfg-section__head">
        <span className="jb-bot-cfg-section__title">
          <antdIcons.ClockCircleOutlined className="jb-icon-cyan" /><span>自动与定时任务 ({String(jobs.length)})</span>
        </span>
        <span className="jb-bot-cfg-section__actions">
          <antd.Tooltip title="刷新定时任务">
            <antd.Button
              size="small" type="text" icon={<antdIcons.ReloadOutlined />} loading={loading} aria-label="刷新定时任务"
              onClick={() => void fetchJobsForBot(false)} /></antd.Tooltip>
          <antd.Tooltip title="一键预填「每日记忆巡检（15分钟）」静默任务">
            <antd.Button
              size="small" type="default"
              onClick={() => {
                setNewDraft({
                  name: '每日记忆巡检', minutes: 15, workspaceId: props.defaultWorkspace, prompt: DAILY_MEMORY_PROMPT,});
                setCreateOpen(true);
              }}
            >+ 每日记忆巡检</antd.Button></antd.Tooltip>
          <antd.Button
            size="small" type="primary" ghost icon={<antdIcons.PlusOutlined />}
            onClick={() => setCreateOpen((prev) => !prev)}
          >新建任务</antd.Button></span></div>

      {createOpen && (
        <SchedulerJobForm
          draft={newDraft} submitting={createSubmitting} okText="创建定时任务"
          wsOptions={buildJobWsOpts(props.workspaces, props.defaultWorkspace, newDraft.workspaceId)}
          onChange={setNewDraft} onCancel={() => setCreateOpen(false)} onSubmit={() => void handleCreateSubmit()} />)}
      {loadError.length > 0 && <antd.Alert type="warning" showIcon message={loadError} />}
      {!loading && loadError.length === 0 && jobs.length === 0 && !createOpen && (
        <div className="jb-bot-cfg-empty">当前机器人暂无定时任务，可点击右上角「新建任务」添加。</div>)}

      <div className="jb-bot-sched-list">
        {jobs.map((job) => {
          const isBusy = busyJobId === job.id;
          const fallbackWs = props.defaultWorkspace.trim() || 'default';
          const trimmedJobWs = job.workspaceId.trim();
          const wsLabel = trimmedJobWs.length > 0 ? trimmedJobWs : `${fallbackWs}（默认）`;
          const jumpWs = trimmedJobWs || fallbackWs;
          let lastRunText = '尚未执行';
          if (job.lastRunAt !== null && job.lastRunAt > 0) {
            lastRunText = `上次 ${commonUtils.formatRelativeTimeLabel({ timestamp: job.lastRunAt })}`;
          }
          return (
            <div key={job.id} className="jb-bot-sched-card" data-disabled={!job.enabled}>
              {editingJobId === job.id && (
                <SchedulerJobForm
                  inline draft={editDraft} submitting={isBusy} okText="保存"
                  wsOptions={buildJobWsOpts(props.workspaces, props.defaultWorkspace, editDraft.workspaceId)}
                  onChange={setEditDraft} onCancel={() => setEditingJobId('')}
                  onSubmit={() => void handleSaveEdit(job.id)} />)}
              {editingJobId !== job.id && (
                <>
                  <div className="jb-bot-sched-card__top">
                    <span className="jb-bot-sched-card__name" title={job.name}>{job.name}</span>
                    <antd.Switch
                      size="small" checked={job.enabled} loading={isBusy} aria-label={`切换任务 ${job.name} 启停状态`}
                      onChange={(checked) => void runJobBusy(job.id, '切换定时任务状态失败', async () => {
                        const updated = await apiClient.patchSchedulerJob({ id: job.id, enabled: checked });
                        replaceJob(updated); void antdMsg.success(checked ? '已启用定时任务' : '已暂停定时任务');
                      })} /></div>
                  <div className="jb-bot-sched-card__meta">
                    <span className="jb-mono-chip">每 {String(job.intervalMinutes)} 分钟</span>
                    <span className="jb-mono-chip">{wsLabel}</span>
                    <span className="jb-bot-sched-card__last-time">{lastRunText}</span></div>
                  <div className="jb-bot-sched-card__prompt" title={job.prompt}>{job.prompt}</div>
                  <div className="jb-bot-sched-card__foot">
                    <div className="jb-bot-sched-card__btns">
                      <antd.Button
                        size="small" type="primary" ghost icon={<antdIcons.PlayCircleOutlined />} loading={isBusy}
                        onClick={() => void runJobBusy(job.id, '立即执行失败', async () => {
                          const triggered = await apiClient.runSchedulerJob({ id: job.id });
                          replaceJob(triggered.job);
                          void antdMsg.success(`已触发执行（会话 #${triggered.sessionId.slice(-6)}）`);
                        })}
                      >立即运行</antd.Button>
                      <antd.Button
                        size="small" icon={<antdIcons.EditOutlined />} disabled={isBusy}
                        onClick={() => {
                          setEditingJobId(job.id);
                          setEditDraft({
                            name: job.name, minutes: job.intervalMinutes,
                            workspaceId: job.workspaceId, prompt: job.prompt,});
                        }}
                      >编辑</antd.Button>
                      <antd.Popconfirm
                        title="确认删除该定时任务？" okText="删除" cancelText="取消"
                        onConfirm={() => void runJobBusy(job.id, '删除定时任务失败', async () => {
                          await apiClient.deleteSchedulerJob({ id: job.id });
                          setJobs((prev) => prev.filter((item) => item.id !== job.id));
                          if (editingJobId === job.id) setEditingJobId('');
                          void antdMsg.success('已删除定时任务');
                        })}
                      >
                        <antd.Button
                          size="small" danger icon={<antdIcons.DeleteOutlined />} disabled={isBusy}
                          aria-label="删除定时任务" /></antd.Popconfirm></div>
                    {job.lastSessionId.length > 0 && (
                      <antd.Tooltip title={`直跳工作区查看上次执行会话 ${job.lastSessionId}`}>
                        <button
                          type="button" className="jb-bot-sched-card__jump"
                          onClick={() => {
                            props.onAfterJump?.();
                            void workspaceJumpHelper.jumpToWorkspaceSessionTrace({
                              sessionId: job.lastSessionId, workspaceId: jumpWs, botId: props.botId, openTrace: false,
                            });
                          }}
                        ><antdIcons.ExportOutlined /><span>会话 #{job.lastSessionId.slice(-6)}</span></button>
                      </antd.Tooltip>)}</div></>)}</div>);
        })}</div></section>);
}
