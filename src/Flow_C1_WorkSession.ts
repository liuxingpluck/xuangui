/** C1 · 前台调用 create_work_session，工作子会话复用 B2 和 B3。 */
import type { Bus } from './Bus.ts';
import type { SessionRow, ToolRunInput } from './types/Types.ts';
import * as recordUtils from './utils/RecordUtils.ts';
import * as httpCore from './plugins/ch_web_api/HttpCore.ts';

/** 子会话完成后回传给父会话的摘要最大字符数（防撑爆上下文）。 */
const MAX_WORK_SUMMARY_CHARS = 1500;

/**
 * 由当前前台 `front` 会话派生并同步等待执行一个完整 `work` 工作子会话。
 * 触发入口：内建工具 `create_work_session`（仅限 `front` 会话可见）。
 * 安全与血缘边界：继承父会话工作区与模型、写入 `forkFromSessionId`，并联动监听父会话 `AbortSignal` 级联中止。
 * 建议英文：executeCreateWorkSession
 */
export async function 创建并等待工作子会话({ bus, input }: { bus: Bus; input: ToolRunInput }): Promise<string> {
  // 1. 校验会话类型、必填任务文本与父会话存活状态
  const current = input.session;
  if (current.row.kind !== 'front') throw new Error('仅前台会话可派生工作会话');
  const rawTask = input.args.task;
  if (typeof rawTask !== 'string' || rawTask.trim().length === 0) throw new Error('参数 task 不能为空');
  if (input.signal.aborted) throw new Error('父会话已停止，取消派生工作会话');


  // 2. 继承父会话元数据并按模型能力缓存解析后台 work 默认思考强度
  const parentId = current.row.id;
  const botId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botId'), fallback: 'default' });
  const botName = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botName'), fallback: botId });
  const workspace = current.getWorkspaceId() || 'default';
  const channel = recordUtils.readNonEmptyText({ value: current.读取扩展数据('channel'), fallback: 'app' });
  let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: input.args.thinkingEffort });
  if (thinkingEffort === 'default') {
    const config = bus.ReadVal({
      from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '读取配置快照按目标模型解析后台 work 子会话次高思考强度',
    });
    const resolvedDefault = httpCore.resolveCachedDefaultThinkingLevel({ config, fullModel: current.row.model });
    if (resolvedDefault !== '') thinkingEffort = resolvedDefault;
    else if (!httpCore.inspectCachedModelThinking({ config, fullModel: current.row.model }).hasExplicitSpec) {
      thinkingEffort = 'high';
    }
  }


  // 3. 通过 sessions 插件创建带分叉血缘的 work 子会话并投递初始任务
  const childSession = bus.CallFn({
    from: 'builtin-tools', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'work', model: current.row.model, thinkingEffort,
      originBotId: botId, currentBotId: botId, handledBotIds: [botId],
      meta: { botId, botName, workspace, workspaceId: workspace, channel, forkFromSessionId: parentId, thinkingEffort },
    }],
    reason: '前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘',
  });
  childSession.send(rawTask.trim());
  if (input.signal.aborted) throw new Error('父会话已停止，取消派生工作会话');


  // 4. 绑定父会话中止级联回调并等待子会话运行结束
  /** 父会话停止时中止子会话。建议英文：onParentAbort */
  const 父会话停止时中止子会话 = (): void => {
    if (childSession.row.state !== 'archived') {
      try { childSession.stop('父会话已停止'); } catch { /* 忽略已停机子会话 */ }
    }
  };
  input.signal.addEventListener('abort', 父会话停止时中止子会话, { once: true });
  let finalRow: SessionRow;
  try {
    finalRow = await childSession.run();
  } finally {
    input.signal.removeEventListener('abort', 父会话停止时中止子会话);
  }


  // 5. 截断过长回复并拼装结构化执行摘要返回给父会话模型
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
