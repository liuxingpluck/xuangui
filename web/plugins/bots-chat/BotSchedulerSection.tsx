/**
 * 积木 AI 机器人专属自动/定时任务管理区块组件（BotSchedulerSection）：
 * 1. 自动拉取并按 botId 过滤归属当前机器人的定时任务列表，支持启停切换、立即运行、编辑与删除；
 * 2. 点击「查看上次会话」一键直跳对应工作区该会话，也可直接展开其执行轨迹；
 * 3. 提供紧凑的「+ 新建定时任务」表单（默认绑定当前 botId 与默认工作区）。
 */
import {
  ClockCircleOutlined, DeleteOutlined, EditOutlined, ExportOutlined,
  PlayCircleOutlined, PlusOutlined, ReloadOutlined,
} from '@ant-design/icons';
import { Alert, App, Button, Input, InputNumber, Popconfirm, Select, Switch, Tooltip } from 'antd';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import { jumpToWorkspaceSessionTrace } from '../../stores/WorkspaceStore.ts';
import type { WorkspaceSummary } from '../../types/DomainTypes.ts';
import type { ScheduledJob } from '../../types/Types.ts';
import { extractErrorMessage, formatRelativeTimeLabel } from '../../utils/CommonUtils.ts';


// ======================================= 1. 常量、属性契约与工作区选项辅助函数 =======================================

const DAILY_MEMORY_PROMPT = '静默巡检近 1~2 天沟通记录与 memory/ 记忆文件，提炼新增关注重点、习惯变化与未收口事项'
  + '并写入 focus.md / style.md；无紧急事项保持静默不打扰。';

interface JobDraft {
  readonly name: string; readonly minutes: number; readonly workspaceId: string; readonly prompt: string;
}

export interface BotSchedulerSectionProps {
  readonly botId: string; readonly defaultWorkspace: string;
  readonly workspaces: readonly WorkspaceSummary[]; readonly onAfterJump?: () => void;
}

function normalizeMinutes(val: number): number {
  return Number.isFinite(val) && val >= 1 ? Math.trunc(val) : 30;
}

function buildJobWsOpts(
  workspaces: readonly WorkspaceSummary[], defaultWs: string, extraWs?: string,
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


// ======================================= 2. 紧凑表单与机器人定时任务管理主区块组件 =======================================

function SchedulerJobForm(props: {
  readonly inline?: boolean; readonly draft: JobDraft;
  readonly wsOptions: Array<{ readonly value: string; readonly label: string }>;
  readonly submitting: boolean; readonly okText: string;
  readonly onChange: (next: JobDraft) => void; readonly onCancel: () => void; readonly onSubmit: () => void;
}): JSX.Element {
  const { draft, inline } = props;
  const cls = inline ? 'jb-bot-sched-form jb-bot-sched-form--inline' : 'jb-bot-sched-form';
  return (
    <div className={cls}>
      <div className="jb-bot-cfg-field"><label className="jb-bot-cfg-label">任务名称</label>
        <Input size="small" disabled={props.submitting}
          placeholder={inline ? undefined : '例如：每日仓库健康巡检'} value={draft.name}
          onChange={(ev) => props.onChange({ ...draft, name: ev.target.value })} /></div>
      <div className="jb-bot-sched-form__row">
        <div className="jb-bot-cfg-field jb-bot-sched-form__min">
          <label className="jb-bot-cfg-label">间隔（分钟）</label>
          <InputNumber size="small" disabled={props.submitting} min={1} max={43200}
            className="jb-full-width" value={draft.minutes}
            onChange={(v) => {
              if (typeof v === 'number' && Number.isFinite(v)) props.onChange({ ...draft, minutes: v });
            }} /></div>
        <div className="jb-bot-cfg-field jb-bot-sched-form__ws">
          <label className="jb-bot-cfg-label">{inline ? '工作区' : '执行工作区'}</label>
          <Select size="small" disabled={props.submitting} value={draft.workspaceId} options={props.wsOptions}
            onChange={(v) => { if (typeof v === 'string') props.onChange({ ...draft, workspaceId: v }); }} />
        </div></div>
      <div className="jb-bot-cfg-field">
        <label className="jb-bot-cfg-label">{inline ? '触发指令' : '定时指令（Prompt）'}</label>
        <Input.TextArea size="small" disabled={props.submitting}
          autoSize={{ minRows: 2, maxRows: 4 }} value={draft.prompt}
          placeholder={inline ? undefined : '到点触发时自动发送给该机器人后台会话的指令…'}
          onChange={(ev) => props.onChange({ ...draft, prompt: ev.target.value })} /></div>
      <div className="jb-bot-sched-form__foot">
        <Button size="small" disabled={props.submitting} onClick={props.onCancel}>取消</Button>
        <Button size="small" type="primary" loading={props.submitting} onClick={props.onSubmit}>{props.okText}</Button>
      </div></div>
  );
}

/** 渲染当前机器人的定时任务列表（增删改停/立即试跑/跳工作区查看）及新建紧凑表单。 */
export function BotSchedulerSection(props: BotSchedulerSectionProps): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const [jobs, setJobs] = useState<readonly ScheduledJob[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [busyJobId, setBusyJobId] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [newDraft, setNewDraft] = useState<JobDraft>({
    name: '', minutes: 30, workspaceId: props.defaultWorkspace, prompt: '',
  });
  const [editingJobId, setEditingJobId] = useState('');
  const [editDraft, setEditDraft] = useState<JobDraft>({ name: '', minutes: 30, workspaceId: '', prompt: '' });
  const fetchSeqRef = useRef(0);
  const activeBot = useRef(props.botId);
  const acceptJob = (job: ScheduledJob): boolean => {
    if (job.botId !== activeBot.current) return false;
    fetchSeqRef.current += 1;
    setLoading(false);
    return true;
  };

  const fetchJobsForBot = useCallback(async (silent?: boolean): Promise<void> => {
    if (props.botId.length === 0) return;
    const mySeq = ++fetchSeqRef.current;
    if (silent !== true) setLoading(true);
    try {
      const allJobs = await apiClient.listSchedulerJobs({ silent: true });
      if (mySeq !== fetchSeqRef.current) return;
      setJobs(allJobs.filter((item) => item.botId === props.botId)); setLoadError('');
    } catch (err: unknown) {
      if (mySeq !== fetchSeqRef.current) return;
      const msg = extractErrorMessage({ err, fallback: '加载定时任务失败' });
      setLoadError(msg.includes('scheduler_unavailable') ? '后台定时任务插件当前未启用' : msg);
    } finally { if (mySeq === fetchSeqRef.current) setLoading(false); }
  }, [props.botId]);

  useEffect(() => {
    activeBot.current = props.botId;
    setJobs([]);
    setCreateOpen(false);
    setEditingJobId('');
    setBusyJobId('');
    void fetchJobsForBot(false);
    return () => {
      activeBot.current = '';
      fetchSeqRef.current += 1;
    };
  }, [props.botId, fetchJobsForBot]);
  useEffect(() => {
    if (!createOpen) setNewDraft((prev) => ({ ...prev, workspaceId: props.defaultWorkspace }));
  }, [props.defaultWorkspace, createOpen]);

  const runJobBusy = async (jobId: string, fallback: string, fn: () => Promise<void>): Promise<void> => {
    if (busyJobId.length > 0) return;
    setBusyJobId(jobId);
    try { await fn(); } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback }));
    } finally { setBusyJobId(''); }
  };
  const replaceJob = (updated: ScheduledJob): void => {
    if (!acceptJob(updated)) return;
    setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  };

  const handleSaveEdit = async (jobId: string): Promise<void> => {
    if (editDraft.name.trim().length === 0 || editDraft.prompt.trim().length === 0) {
      void antdMsg.warning('任务名称与指令正文不能为空'); return;
    }
    await runJobBusy(jobId, '更新定时任务失败', async () => {
      const updated = await apiClient.patchSchedulerJob({
        id: jobId, name: editDraft.name.trim(), intervalMinutes: normalizeMinutes(editDraft.minutes),
        workspaceId: editDraft.workspaceId, prompt: editDraft.prompt.trim(),
      });
      replaceJob(updated);
      setEditingJobId((id) => id === jobId ? '' : id);
      void antdMsg.success('已更新定时任务');
    });
  };

  const handleCreateSubmit = async (): Promise<void> => {
    if (createSubmitting || loading || activeBot.current !== props.botId) return;
    if (newDraft.name.trim().length === 0 || newDraft.prompt.trim().length === 0) {
      void antdMsg.warning('请填写定时任务名称与触发指令'); return;
    }
    setCreateSubmitting(true);
    try {
      const created = await apiClient.createSchedulerJob({
        name: newDraft.name.trim(), intervalMinutes: normalizeMinutes(newDraft.minutes),
        prompt: newDraft.prompt.trim(), workspaceId: newDraft.workspaceId, botId: props.botId, enabled: true,
      });
      if (!acceptJob(created)) return;
      setJobs((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setNewDraft({ name: '', minutes: 30, workspaceId: props.defaultWorkspace, prompt: '' });
      setCreateOpen(false); void antdMsg.success('已创建定时任务');
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '创建定时任务失败' }));
    } finally { setCreateSubmitting(false); }
  };

  return (
    <section className="jb-bot-cfg-section" aria-label="机器人定时任务管理">
      <div className="jb-bot-cfg-section__head">
        <span className="jb-bot-cfg-section__title">
          <ClockCircleOutlined className="jb-icon-cyan" /><span>自动与定时任务 ({String(jobs.length)})</span></span>
        <span className="jb-bot-cfg-section__actions">
          <Tooltip title="刷新定时任务"><Button size="small" type="text" icon={<ReloadOutlined />} loading={loading}
            disabled={createSubmitting || Boolean(busyJobId)} aria-label="刷新定时任务"
            onClick={() => void fetchJobsForBot(false)} /></Tooltip>
          <Tooltip title="一键预填「每日记忆巡检（15分钟）」静默任务">
            <Button size="small" type="default" disabled={createSubmitting} onClick={() => {
              setNewDraft({
                name: '每日记忆巡检', minutes: 15, workspaceId: props.defaultWorkspace, prompt: DAILY_MEMORY_PROMPT,
              });
              setCreateOpen(true);
            }}>+ 每日记忆巡检</Button></Tooltip>
          <Button size="small" type="primary" ghost disabled={createSubmitting} icon={<PlusOutlined />}
            onClick={() => setCreateOpen((prev) => !prev)}>新建任务</Button></span></div>

      {createOpen && <SchedulerJobForm draft={newDraft} submitting={createSubmitting || loading} okText="创建定时任务"
        wsOptions={buildJobWsOpts(props.workspaces, props.defaultWorkspace, newDraft.workspaceId)}
        onChange={setNewDraft} onCancel={() => setCreateOpen(false)} onSubmit={() => void handleCreateSubmit()} />}
      {loadError.length > 0 && <Alert type="warning" showIcon message={loadError} />}
      {!loading && loadError.length === 0 && jobs.length === 0 && !createOpen && (
        <div className="jb-bot-cfg-empty">当前机器人暂无定时任务，可点击右上角「新建任务」添加。</div>
      )}

      <div className="jb-bot-sched-list">
        {jobs.map((job) => {
          const isBusy = busyJobId === job.id;
          const fallbackWs = props.defaultWorkspace.trim() || 'default';
          const trimmedJobWs = job.workspaceId.trim();
          const wsLabel = trimmedJobWs.length > 0 ? trimmedJobWs : `${fallbackWs}（默认）`;
          const jumpWs = trimmedJobWs || fallbackWs;
          let lastRunText = '尚未执行';
          if (job.lastRunAt !== null && job.lastRunAt > 0) {
            lastRunText = `上次 ${formatRelativeTimeLabel({ timestamp: job.lastRunAt })}`;
          }
          return (
            <div key={job.id} className="jb-bot-sched-card" data-disabled={!job.enabled}>
              {editingJobId === job.id && <SchedulerJobForm inline draft={editDraft} submitting={isBusy} okText="保存"
                wsOptions={buildJobWsOpts(props.workspaces, props.defaultWorkspace, editDraft.workspaceId)}
                onChange={setEditDraft} onCancel={() => setEditingJobId('')}
                onSubmit={() => void handleSaveEdit(job.id)} />}
              {editingJobId !== job.id && (<>
                <div className="jb-bot-sched-card__top">
                  <span className="jb-bot-sched-card__name" title={job.name}>{job.name}</span>
                  <Switch size="small" checked={job.enabled} loading={isBusy} aria-label={`切换任务 ${job.name} 启停状态`}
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
                    <Button size="small" type="primary" ghost icon={<PlayCircleOutlined />} loading={isBusy}
                      onClick={() => void runJobBusy(job.id, '立即执行失败', async () => {
                        const triggered = await apiClient.runSchedulerJob({ id: job.id });
                        replaceJob(triggered.job);
                        void antdMsg.success(`已触发执行（会话 #${triggered.sessionId.slice(-6)}）`);
                      })}>立即运行</Button>
                    <Button size="small" icon={<EditOutlined />} disabled={Boolean(busyJobId)} onClick={() => {
                      setEditingJobId(job.id);
                      setEditDraft({
                        name: job.name, minutes: job.intervalMinutes,
                        workspaceId: job.workspaceId, prompt: job.prompt,
                      });
                    }}>编辑</Button>
                    <Popconfirm title="确认删除该定时任务？" okText="删除" cancelText="取消"
                      onConfirm={() => void runJobBusy(job.id, '删除定时任务失败', async () => {
                        await apiClient.deleteSchedulerJob({ id: job.id });
                        if (!acceptJob(job)) return;
                        setJobs((prev) => prev.filter((item) => item.id !== job.id));
                        if (editingJobId === job.id) setEditingJobId('');
                        void antdMsg.success('已删除定时任务');
                      })}>
                      <Button size="small" danger icon={<DeleteOutlined />} disabled={isBusy} aria-label="删除定时任务" />
                    </Popconfirm></div>
                  {job.lastSessionId.length > 0 && <Tooltip title={`直跳工作区查看上次执行会话 ${job.lastSessionId}`}>
                    <button type="button" className="jb-bot-sched-card__jump" onClick={() => {
                      props.onAfterJump?.();
                      void jumpToWorkspaceSessionTrace({
                        sessionId: job.lastSessionId, workspaceId: jumpWs, botId: props.botId, openTrace: false,
                      });
                    }}><ExportOutlined /><span>会话 #{job.lastSessionId.slice(-6)}</span></button></Tooltip>}</div></>)}
            </div>
          );
        })}</div></section>
  );
}
