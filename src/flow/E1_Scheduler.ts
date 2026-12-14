/** E1 · 定时任务到期扫描与后台执行。显式接收 scheduler 实例，不再隐式绑定 this。 */
import type { SchedulerScanResult, SchedulerTriggerResult } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import type { Scheduler } from '../plugins/scheduler/Index.ts';
import { createFlowSession, 后台运行 } from './B2_Session.ts';


// ======================================= 到期扫描与防重入 =======================================
/** 跳过间隔未到和上次仍在运行的任务。 */
export function scanDueJobs(input: {
  readonly scheduler: Scheduler;    /** 定时任务插件实例 */
  readonly nowMs?: number;          /** 可选当前毫秒时间戳 */
}): SchedulerScanResult {
  const { scheduler } = input;
  const baseMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? Math.trunc(input.nowMs) : Date.now();
  const enabledRows = scheduler.listEnabledJobs();
  const triggered: SchedulerTriggerResult[] = [];
  for (const row of enabledRows) {
    if (row.lastRunAt !== null && baseMs - row.lastRunAt < row.intervalMinutes * 60_000) continue;
    let prevState = '';
    if (row.lastSessionId.length > 0) {
      const runningSess = scheduler.bus.CallFn({
        from: 'scheduler', plugin: 'sessions', fn: 'peek', args: [row.lastSessionId],
        reason: `定时任务 ${row.id} 防重入检测上次会话运行状态`,
      });
      prevState = runningSess?.row.state ?? '';
    }
    if (prevState === 'running') continue;
    try {
      triggered.push(triggerJobNow({ scheduler, jobId: row.id, nowMs: baseMs }));
    } catch (err: unknown) {
      console.error(`[scheduler] 扫描触发定时任务 ${row.id}（${row.name}）失败：${recordUtils.getErrorMessage(err)}`);
    }
  }
  return { scanned: enabledRows.length, triggered };
}


// ======================================= 手动和自动触发共用工作会话 =======================================
/** 先登记本次执行，再发起后台工作会话。 */
export function triggerJobNow(input: {
  readonly scheduler: Scheduler;    /** 定时任务插件实例 */
  readonly jobId: string;           /** 目标定时任务编号 */
  readonly nowMs?: number;          /** 可选触发毫秒时间戳 */
}): SchedulerTriggerResult {
  const { scheduler, jobId } = input;
  const job = scheduler.getJob(jobId);
  if (job === undefined) throw new Error(`定时任务不存在：${jobId.trim()}`);

  const resolved = scheduler.bus.CallFn({
    from: 'scheduler', plugin: 'resources', fn: 'resolveBotAndModel',
    args: [{ botId: job.botId, model: job.model, strictBot: job.botId.length > 0 }],
    reason: `触发定时任务 ${job.id} 前统一解析目标机器人与生效模型`,
  });
  const workspaceId = job.workspaceId.trim() || resolved.workspace.trim() || 'default';
  const hasNow = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs);
  const triggerAt = hasNow ? Math.trunc(input.nowMs!) : Date.now();

  const session = createFlowSession({
    bus: scheduler.bus, from: 'scheduler', kind: 'work', model: resolved.model,
    botId: resolved.botId, botName: resolved.botName, workspace: workspaceId, channel: 'scheduler',
    extraMeta: {
      silent: true, scheduledJobId: job.id, scheduledJobName: job.name,
      createdFromSessionId: job.createdFromSessionId,
    },
    reason: `定时任务 ${job.id} 触发创建后台 work 执行会话并记录全链路溯源`,
  });

  scheduler.recordRun({ jobId: job.id, sessionId: session.row.id, triggerAt });
  scheduler.archiveOlderJobSessions(job.id);
  session.send(job.prompt);
  void 后台运行({ session, source: 'scheduler' }).finally(() => scheduler.archiveOlderJobSessions(job.id));

  const updatedJob = scheduler.getJob(job.id);
  if (updatedJob === undefined) throw new Error('更新定时任务执行记录后回读失败');
  return {
    ok: true, jobId: job.id, sessionId: session.row.id, workspaceId,
    botId: resolved.botId, model: resolved.model, triggeredAt: triggerAt, job: updatedJob,
  };
}
