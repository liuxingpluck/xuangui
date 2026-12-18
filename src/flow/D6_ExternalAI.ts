/** D6 · 外部 AI 一次推送依次处理回复、清单和画布。鉴权及请求解析由 HTTP 渠道负责。 */
import type { Bus } from '../Bus.ts';
import { applySingleChecklistPush, applyFocusAndSnapshotPush, parseExternalMessage }
  from '../plugins/ch_web_api/ExternalPush.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as httpCore from '../plugins/ch_web_api/HttpCore.ts';
import type { GroupReplyHandler } from '../plugins/ch_web_api/RelayDelivery.ts';
import { deliverReply } from './D4_Relay.ts';


// ======================================= 外部 AI 回写 =======================================
/** 在任何对外投递前确认本批需要的清单插件可用。建议英文 applyExternalPush。 */
export async function 执行外部推送(input: {
  bus: Bus;                                                     /** 总线实例 */
  auth: httpCore.HttpAuthContext;                               /** 已核验的调用主体 */
  body: Record<string, unknown>;                                /** 请求正文 */
  getGroupReplyHandler: () => GroupReplyHandler | undefined;    /** 获取群聊回写入口 */
}) {
  const { bus, body } = input;
  const entries: Record<string, unknown>[] = [];
  if (recordUtils.isPlainObject(body.checklist)) entries.push(body.checklist);
  if (Array.isArray(body.checklists)) {
    for (const item of body.checklists) {
      if (recordUtils.isPlainObject(item)) entries.push(item);
    }
  }
  if (entries.length && !httpCore.isPluginOnline({ bus, pluginName: 'checklist', reason: '外部推送前确认清单在线' })) {
    throw httpCore.createRouteError({ statusCode: 503, message: 'checklist_unavailable' });
  }

  const messages = await applyMessageOrRelayPush(input);
  if (messages.relay && !messages.relay.ok) return { status: 502, body: messages.relay };
  const results: Record<string, unknown> = { ...messages };
  if (entries.length) results.checklists = entries.map((entry) => applySingleChecklistPush(bus, entry));

  const cfg = httpCore.readConfig(bus, '外部 AI 推送时解析默认机器人');
  const focus = applyFocusAndSnapshotPush(bus, body, cfg.bots[0]?.id || 'default');
  if (focus.focusBoard) results.focusBoard = focus.focusBoard;
  if (focus.turnSnapshotRecorded) results.turnSnapshotRecorded = true;
  if (!Object.keys(results).length) {
    throw httpCore.createRouteError({ statusCode: 400, message: '至少需要提供一个推送动作' });
  }
  return { status: 200, body: { ok: true, results } };
}


// ======================================= 2. POST /api/ext/push 子动作处理器 =======================================

/** 处理对话消息写入或中继消息回复。 */
async function applyMessageOrRelayPush(params: {
  readonly bus: Bus;                                                     /** 总线实例 */
  readonly auth: httpCore.HttpAuthContext;                               /** 已核验的调用主体 */
  readonly body: Record<string, unknown>;                                /** 请求正文 */
  readonly getGroupReplyHandler: () => GroupReplyHandler | undefined;    /** 获取群聊回写入口 */
}): Promise<{ readonly message?: unknown; readonly relay?: Awaited<ReturnType<typeof deliverReply>> }> {
  const { bus, body, getGroupReplyHandler } = params;
  const results: { message?: unknown; relay?: Awaited<ReturnType<typeof deliverReply>> } = {};
  const rawReplyId = body.replyId ?? body.reply_id;
  const chatObj = recordUtils.isPlainObject(body.chat) ? body.chat : body;
  const rawText = recordUtils.readStringField({ record: chatObj, keys: ['text', 'reply', 'message', 'content'] });
  let rawFiles: Record<string, unknown>[];
  if (Array.isArray(body.files)) {
    rawFiles = body.files.filter((item): item is Record<string, unknown> => recordUtils.isPlainObject(item));
  } else {
    rawFiles = [];
  }

  if (rawReplyId !== undefined && rawReplyId !== null && rawReplyId !== '') {
    const replyId = Number(rawReplyId);
    if (!Number.isSafeInteger(replyId) || replyId <= 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: 'replyId 必须为正整数' });
    }
    if (rawText.length === 0 && rawFiles.length === 0) {
      throw httpCore.createRouteError({ statusCode: 400, message: '中继回写时 text 与 files 不能同时为空' });
    }
    results.relay = await deliverReply({
      bus, auth: params.auth, body, id: replyId, text: rawText, rawFiles, groupReplyHandler: getGroupReplyHandler(),
    });
    return results;
  }

  if (rawText.length > 0) {
    const message = parseExternalMessage(bus, chatObj, rawText);
    results.message = await bus.CallFn({
      from: 'ch_web_api', plugin: 'sessionStore', fn: 'recordExternalMessage',
      args: [message],
      reason: '外部 AI 网关写入对话消息并广播前端实时刷新',
    });
  }
  return results;
}
