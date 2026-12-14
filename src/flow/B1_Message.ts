/** B1 · 新消息从 bots.receiveMessage 进入。合并窗口只派发一次，外置中继不进入本地推理。 */
import type * as busService from '../Bus.ts';
import type { MergedTurn, MergeOutcome, ReceiveMessageInput } from '../types/Types.ts';
import * as tracer from '../trace/Tracer.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as modelCapabilities from '../utils/ModelCapabilities.ts';
import * as relayRouting from '../plugins/bots/HarnessPrompt.ts';
import * as inbox from '../plugins/bots/ChannelInbox.ts';


const RESERVED_META_KEYS = new Set([
  'scopeKey', 'botId', 'botName', 'workspace', 'workspaceId', 'channel', 'sender',
  'forkFromSessionId', 'originBotId', 'currentBotId', 'handledBotIds', 'maxSteps',
  'entryTrace', 'appId', 'thinkingEffort', 'executionMode',
]);


/**
 * 统一渠道收件核心流程：校验正文、解析机器人/模型与次高思考档位、1 秒窗口合并并创建 20 位并发会话开跑。
 * 调用方：由 `Bots.receiveMessage` 独占调用，供网页、飞书等渠道共享。建议英文：receiveMessage
 */
export async function 接收渠道消息(params: {
  readonly bus: busService.Bus;                     /** 总线实例 */
  readonly batches: Map<string, MergeBatchSlot>;    /** 本应用等待合并的消息 */
  readonly input: ReceiveMessageInput;              /** 标准入站收件参数 */
}): Promise<MergeOutcome> {
  // ======================================= 1. 校验消息、机器人和工作区 =======================================
  const { input, bus, batches } = params;
  if (typeof input !== 'object' || input === null || typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new Error('消息正文不能为空');
  }


  const channel = recordUtils.readNonEmptyText({ value: input.channel, fallback: 'web' });
  const sender = recordUtils.readNonEmptyText({ value: input.sender, fallback: 'user' });
  const scopeKey = recordUtils.readNonEmptyText({ value: input.scopeKey });
  const sessionKind = recordUtils.readNonEmptyText({ value: input.sessionKind, fallback: 'front' });
  const forkId = recordUtils.readNonEmptyText({ value: input.forkFromSessionId });
  if (forkId.length > 0 && !recordUtils.ID20_RE.test(forkId)) {
    throw new Error('无效的 forkFromSessionId，必须为 20 位数字');
  }


  const bot = bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'resolveBotAndModel', args: [{ botId: input.botId, model: input.model }],
    reason: '统一收件：按优先级解析目标机器人、默认工作区、模型与外置工作节点',
  });
  await inbox.校验同工作区分叉({ bus, forkFromSessionId: forkId, targetWorkspace: bot.workspace });


  // ======================================= 2. 确定思考档位和权限 =======================================
  const thinkingEffort = modelCapabilities.解析思考档位({
    bus, from: 'bots', model: bot.model, requested: input.thinkingEffort,
  });
  const executionMode: 'auto' | 'approve' = input.executionMode === 'auto' ? 'auto' : 'approve';
  const rawMetadata = recordUtils.isPlainObject(input.metadata) ? input.metadata : {};


  // ======================================= 3. 合并同一秒的消息 =======================================
  // 分开编码各字段，避免带冒号的自定义键撞到其他隔离域。审批消息不能搭上自动执行的会话。
  const mergeKey = JSON.stringify([
    channel, bot.botId, bot.workspace, bot.relayWorker, scopeKey,
    recordUtils.readNonEmptyText({ value: input.mergeKey }),
    sender, bot.model, sessionKind, thinkingEffort, forkId, executionMode,
    rawMetadata.isOwner, rawMetadata.sessionAudience,
  ]);
  const pending = batches.get(mergeKey);
  if (pending) {
    const index = pending.texts.push(input.text) - 1;
    const turn = await pending.promise;
    return { turn, index, count: pending.texts.length };
  }


  // ======================================= 整理本批会话信息 =======================================
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawMetadata)) {
    if (!recordUtils.RESERVED_PROTO_KEYS.has(key) && !RESERVED_META_KEYS.has(key)) meta[key] = value;
  }
  Object.assign(meta, {
    botId: bot.botId, botName: bot.botName, workspace: bot.workspace, workspaceId: bot.workspace,
    channel, sender, originBotId: bot.botId, currentBotId: bot.botId, handledBotIds: [bot.botId],
    thinkingEffort, executionMode,
  });
  if (scopeKey.length > 0) meta.scopeKey = scopeKey;
  if (forkId.length > 0) meta.forkFromSessionId = forkId;


  const entryTrace = tracer.NormalizeEntryTrace({
    raw: input.entryTrace ?? rawMetadata.entryTrace, fallbackChannel: channel,
  });


  // ======================================= 4. 交给外置中继或本地会话 =======================================
  // 一秒后按合并的完整正文路由。外置中继只入库，本地会话进入 B2。
  const dispatch = async (mergedText: string): Promise<MergedTurn> => {
    const routeConfig = bus.ReadVal({
      from: 'bots', plugin: 'resources', key: 'config', reason: '读取配置快照解析飞书好友私聊、群聊与前缀多路外置中继路由',
    });
    const resolvedRoute = relayRouting.解析外置中继路由({
      config: routeConfig, botId: bot.botId, defaultWorker: bot.relayWorker,
      channel, sender, metadata: input.metadata, text: mergedText,
    });
    let sessionModel = bot.model;
    if (resolvedRoute.workerId.length > 0) {
      meta.relayWorker = resolvedRoute.workerId;
      sessionModel = `external/${resolvedRoute.workerId}`;
    }
    const session = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'create',
      args: [{
        kind: sessionKind, model: sessionModel, thinkingEffort,
        originBotId: bot.botId, currentBotId: bot.botId, handledBotIds: [bot.botId], meta, entryTrace,
      }],
      reason: '统一渠道收件：窗口收口后新建 20 位并发会话并开跑',
    });


    if (resolvedRoute.workerId.length > 0) {
      session.send(resolvedRoute.text);
      session.标记运行中();
      const relayText = inbox.enrichRelayTextWithAttachments({
        bus, session, config: routeConfig, botId: bot.botId, workspace: bot.workspace, text: resolvedRoute.text,
      });
      const payload = inbox.写入外置中继收件({
        bus, workerId: resolvedRoute.workerId, botId: bot.botId, channel,
        sessionId: session.row.id, text: relayText,
        metadata: input.metadata,
      });
      if (payload) {
        bus.Emit({
          from: 'bots', event: 'relay/inbox-created', mode: 'emit', payload, reason: '外置中继新收件入库，唤醒长轮询监听',
        });
      }
      return { session, runResult: Promise.resolve(session.row) };
    }


    // m: 本地消息从这里进入 flow/B2_Session.run。
    session.appendMessage({ content: resolvedRoute.text });
    return { session, runResult: session.run() };
  };


  // ======================================= 启动合并计时器 =======================================
  const texts = [input.text];
  const { promise, resolve, reject } = Promise.withResolvers<MergedTurn>();
  const timer = setTimeout(() => {
    batches.delete(mergeKey);
    resolve(dispatch(texts.join('\n')));
  }, 1000);
  batches.set(mergeKey, { texts, promise, timer, reject });
  const turn = await promise;
  return { turn, index: 0, count: texts.length };
}


/** 每个分组只持有一份正文、一个定时器和一个共享结果。 */
export interface MergeBatchSlot {
  readonly texts: string[];                         /** 按到达顺序存储 */
  readonly promise: Promise<MergedTurn>;            /** 共享投递结果 */
  readonly timer: ReturnType<typeof setTimeout>;    /** 合并窗口 */
  readonly reject: (error: Error) => void;          /** 停机时通知等待者 */
}
