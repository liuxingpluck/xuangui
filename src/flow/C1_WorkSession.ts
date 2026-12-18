/** C1 · 前台调用 create_work_session，工作子会话复用 B2 和 B3。 */
import * as boardRoomUtils from '../utils/BoardAndRoomUtils.ts';
import * as harnessPrompt from '../plugins/bots/HarnessPrompt.ts';
import { createFlowSession, 追加并运行 } from './B2_Session.ts';
import type { Bus } from '../Bus.ts';
import type { SessionRow, SessionInstance, ToolRunInput } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';


/** 子会话完成后回传给父会话的摘要最大字符数（防撑爆上下文）。 */
const MAX_WORK_SUMMARY_CHARS = 1500;


/**
 * 由当前前台 `front` 会话派生并同步等待执行一个完整 `work` 工作子会话。
 * 触发入口：内建工具 `create_work_session`（仅限 `front` 会话可见）。
 * 安全与血缘边界：继承父会话工作区与模型、写入 `forkFromSessionId`，并联动监听父会话 `AbortSignal` 级联中止。
 * 建议英文：executeCreateWorkSession
 */
export async function 创建并等待工作子会话({ bus, input }: { bus: Bus; input: ToolRunInput }): Promise<string> {
  // ======================================= 1. 校验任务和父会话 =======================================
  const current = input.session;
  if (current.row.kind !== 'front') throw new Error('仅前台会话可派生工作会话');
  const rawTask = input.args.task;
  if (typeof rawTask !== 'string' || rawTask.trim().length === 0) throw new Error('参数 task 不能为空');
  if (input.signal.aborted) throw new Error('父会话已停止，取消派生工作会话');


  // ======================================= 2. 继承父会话信息和模型 =======================================
  const parentId = current.row.id;
  const botId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botId'), fallback: 'default' });
  const botName = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botName'), fallback: botId });
  const workspace = current.getWorkspaceId() || 'default';
  const channel = recordUtils.readNonEmptyText({ value: current.读取扩展数据('channel'), fallback: 'app' });
  const thinkingEffort = modelCapabilities.解析思考档位({
    bus, from: 'builtin-tools', model: current.row.model, requested: input.args.thinkingEffort, fallback: 'high',
  });


  // ======================================= 3. 创建工作子会话 =======================================
  let rawTitle = '';
  if (typeof input.args.title === 'string') {
    rawTitle = harnessPrompt.cleanSessionTitleText(input.args.title);
  }
  const workTitle = rawTitle.length > 0 ? rawTitle : harnessPrompt.deriveProvisionalTitle(rawTask);
  const workTitleSource: 'manual' | 'auto' = rawTitle.length > 0 ? 'manual' : 'auto';

  const childSession = createFlowSession({
    bus, from: 'builtin-tools', kind: 'work', model: current.row.model, thinkingEffort,
    botId, botName, workspace, channel, forkFromSessionId: parentId,
    extraMeta: {
      title: workTitle, titleSource: workTitleSource,
      isOwner: current.读取扩展数据('isOwner') === true,
      sessionAudience: current.读取扩展数据('sessionAudience'),
      scopeKey: current.读取扩展数据('scopeKey'),
      executionMode: current.读取扩展数据('executionMode') === 'auto' ? 'auto' : 'approve',
    },
    reason: '前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘',
  });


  // ======================================= 4. 联动停止并等待结果 =======================================
  /** 父会话停止时中止子会话。建议英文：onParentAbort */
  const 父会话停止时中止子会话 = (): void => {
    if (childSession.row.state !== 'archived') {
      try { childSession.stop('父会话已停止'); } catch { /* 忽略已停机子会话 */ }
    }
  };
  input.signal.addEventListener('abort', 父会话停止时中止子会话, { once: true });
  let finalRow: SessionRow;
  try {
    if (input.signal.aborted) {
      父会话停止时中止子会话();
      throw new Error('父会话已停止，取消派生工作会话');
    }
    try {
      await bus.CallFn({
        from: 'builtin-tools', plugin: 'sessions', fn: 'setTitle',
        args: [{ sessionId: childSession.row.id, title: workTitle, source: workTitleSource }],
        reason: '工作子会话创建即写入清晰任务标题以便工作区与会话树展示',
      });
    } catch { /* 离线或精简探针环境跳过标题落盘 */ }
    if (input.signal.aborted) throw new Error('父会话已停止，取消派生工作会话');
    childSession.send(rawTask.trim());
    finalRow = await childSession.run();
  } finally {
    input.signal.removeEventListener('abort', 父会话停止时中止子会话);
  }


  // ======================================= 5. 返回摘要 =======================================
  let summary = finalRow.reply.trim() || '（无文本摘要）';
  if (summary.length > MAX_WORK_SUMMARY_CHARS) summary = `${summary.slice(0, MAX_WORK_SUMMARY_CHARS)}…`;
  return [
    '工作子会话执行完成：',
    `sessionId: ${finalRow.id}`,
    `kind: ${finalRow.kind}`,
    `state: ${finalRow.state}`,
    `思考强度：${thinkingEffort}`,
    `steps: ${String(finalRow.steps)}`,
    `forkFromSessionId: ${parentId}`,
    `summary: ${summary}`,
  ].join('\n');
}


/** 未指定停止原因时写入目标会话的默认原因。 */
const DEFAULT_STOP_REASON = '已被同机器人的新会话停止';


/** 查询同机器人同工作区下除当前会话外仍在运行的会话。 */
export function queryRunningSessions(bus: Bus, session: SessionInstance): SessionInstance[] {
  const botId = harnessPrompt.读取机器人编号({ session });
  const currentWsId = session.getWorkspaceId();
  const running = bus.CallFn({
    from: 'bots', plugin: 'sessions', fn: 'listRunning',
    args: [{ botId, excludeId: session.row.id, workspaceId: currentWsId }], reason: '查询同机器人且同工作区下除当前会话外仍在运行的会话',
  });
  if (currentWsId) return running;
  return running.filter((item) => !item.getWorkspaceId());
}


// ======================================= 工具请求停止或追加到另一个会话 =======================================
/** 校验工具调用者和目标范围，停止同一工作区内的指定会话。 */
export function runStopSession({ bus, input }: { bus: Bus; input: ToolRunInput }): string {
  const current = input.session;
  if (boardRoomUtils.isExternalCustomerSession(current) || current.读取扩展数据('isOwner') === false) {
    throw new Error('权限拦截：外部或非主人会话禁止调用 stopSession');
  }
  const args = input.args;
  const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  if (targetId.length === 0) throw new Error('sessionId 不能为空');
  if (targetId === current.row.id) throw new Error('不能停止当前会话自身');
  if (boardRoomUtils.isExternalTurnRunning(targetId)) throw new Error('禁止停止正在运行中的外部客户会话');
  const parentId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('forkFromSessionId') });
  if (parentId.length > 0 && targetId === parentId) throw new Error('不能停止派生当前会话的父会话');
  const target = queryRunningSessions(bus, current).find((item) => item.row.id === targetId);
  if (target === undefined) return `未停止：同机器人下没有运行中的会话 ${targetId}（可能已结束或不存在）`;
  if (boardRoomUtils.isExternalCustomerSession(target)) throw new Error('禁止停止外部客户沙箱会话');
  if (current.row.kind === 'work' && target.row.kind === 'front') throw new Error('工作子会话不能停止前台会话');
  let reason = DEFAULT_STOP_REASON;
  if (typeof args.reason === 'string' && args.reason.trim().length > 0) reason = args.reason.trim();
  target.stop(reason);
  return `已停止：会话 ${targetId}`;
}


/** 工具只能向同一机器人、同一工作区中的可访问会话追加。 */
export function runAppendToSession({ bus, input }: { bus: Bus; input: ToolRunInput }): string {
  const current = input.session;
  if (boardRoomUtils.isExternalCustomerSession(current) || current.读取扩展数据('isOwner') === false) {
    throw new Error('权限拦截：外部或非主人会话禁止调用 append_to_session');
  }
  if (current.row.kind !== 'front') throw new Error('仅前台会话可调用 append_to_session');
  const args = input.args;
  const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  if (targetId.length === 0) throw new Error('sessionId 不能为空');
  if (targetId === current.row.id) throw new Error('不能向当前会话自身追加消息');
  if (boardRoomUtils.isExternalTurnRunning(targetId)) {
    throw new Error(`目标外部客户会话 ${targetId} 正在自动回复中，禁止并发插队追加消息`);
  }
  const rawContent = args.content;
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) throw new Error('content 不能为空');
  const target = bus.CallFn({
    from: 'bots', plugin: 'sessions', fn: 'get', args: [targetId], reason: '查找同机器人同工作区目标会话以追加消息',
  });
  if (target === undefined) throw new Error(`未找到目标会话：${targetId}`);
  if (boardRoomUtils.isExternalCustomerSession(target)) {
    throw new Error(`权限拦截：禁止跨工具向外部客户沙箱会话 ${targetId} 追加内部消息`);
  }
  if (harnessPrompt.读取机器人编号({ session: target }) !== harnessPrompt.读取机器人编号({ session: current })) {
    throw new Error(`禁止跨机器人向会话 ${targetId} 追加消息`);
  }
  if (current.getWorkspaceId() !== target.getWorkspaceId()) {
    throw new Error(`工作区越权：禁止跨工作区向会话 ${targetId} 追加消息`);
  }
  if (target.row.state === 'archived') throw new Error(`目标会话 ${targetId} 已归档，禁止追加消息`);
  const { queuedCount, resumed } = 追加并运行({ session: target, content: rawContent, source: 'tool' });
  return JSON.stringify({
    ok: true, accepted: true, delivered: false, sessionId: targetId,
    state: target.row.state, queuedCount, resumed,
  });
}
