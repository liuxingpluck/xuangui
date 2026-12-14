import type { SchedulerScanResult, SchedulerTriggerResult } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import type { Scheduler } from '../plugins/scheduler/Index.ts';
import { 后台运行 } from './B2_Session.ts';


// ======================================= 到期扫描与防重入 =======================================
/** 跳过间隔未到和上次仍在运行的任务。 */
export function scanDueJobs(this: Scheduler, nowMs?: number): SchedulerScanResult {
  const baseMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now();
  const enabledRows = this.listEnabledJobs();
  const triggered: SchedulerTriggerResult[] = [];
  for (const row of enabledRows) {
    if (row.lastRunAt !== null && baseMs - row.lastRunAt < row.intervalMinutes * 60_000) continue;
    let prevState = '';
    if (row.lastSessionId.length > 0) {
      const runningSess = this.bus.CallFn({
        from: 'scheduler', plugin: 'sessions', fn: 'peek', args: [row.lastSessionId],
        reason: `定时任务 ${row.id} 防重入检测上次会话运行状态`,
      });
      prevState = runningSess?.row.state ?? '';
    }
    if (prevState === 'running') continue;
    try {
      triggered.push(this.triggerJobNow(row.id, baseMs));
    } catch (err: unknown) {
      console.error(`[scheduler] 扫描触发定时任务 ${row.id}（${row.name}）失败：${recordUtils.getErrorMessage(err)}`);
    }
  }
  return { scanned: enabledRows.length, triggered };
}


// ======================================= 手动和自动触发共用工作会话 =======================================
/** 先登记本次执行，再发起后台工作会话。 */
export function triggerJobNow(this: Scheduler, jobId: string, nowMs?: number): SchedulerTriggerResult {
  // 1. 查询定时任务并统一解析生效机器人、模型与工作区归属
  const job = this.getJob(jobId);
  if (job === undefined) throw new Error(`定时任务不存在：${jobId.trim()}`);

  const resolved = this.bus.CallFn({
    from: 'scheduler', plugin: 'resources', fn: 'resolveBotAndModel',
    args: [{ botId: job.botId, model: job.model, strictBot: job.botId.length > 0 }],
    reason: `触发定时任务 ${job.id} 前统一解析目标机器人与生效模型`,
  });
  const workspaceId = job.workspaceId.trim() || resolved.workspace.trim() || 'default';
  const hasNow = typeof nowMs === 'number' && Number.isFinite(nowMs);
  const triggerAt = hasNow ? Math.trunc(nowMs) : Date.now();


  // 2. 创建带定时溯源 meta 的静默后台 work 会话并先落库记录 lastRunAt / lastSessionId
  const session = this.bus.CallFn({
    from: 'scheduler', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'work',
      model: resolved.model,
      originBotId: resolved.botId,
      currentBotId: resolved.botId,
      handledBotIds: [resolved.botId],
      meta: {
        botId: resolved.botId, botName: resolved.botName, workspace: workspaceId, workspaceId,
        channel: 'scheduler', silent: true, originBotId: resolved.botId, currentBotId: resolved.botId,
        handledBotIds: [resolved.botId], scheduledJobId: job.id, scheduledJobName: job.name,
        createdFromSessionId: job.createdFromSessionId,
      },
    }],
    reason: `定时任务 ${job.id} 触发创建后台 work 执行会话并记录全链路溯源`,
  });

  this.recordRun({ jobId: job.id, sessionId: session.row.id, triggerAt });
  this.archiveOlderJobSessions(job.id);
  session.send(job.prompt);
  void 后台运行({ session, source: 'scheduler' }).finally(() => this.archiveOlderJobSessions(job.id));

  const updatedJob = this.getJob(job.id);
  if (updatedJob === undefined) throw new Error('更新定时任务执行记录后回读失败');
  return {
    ok: true, jobId: job.id, sessionId: session.row.id, workspaceId,
    botId: resolved.botId, model: resolved.model, triggeredAt: triggerAt, job: updatedJob,
  };
}
