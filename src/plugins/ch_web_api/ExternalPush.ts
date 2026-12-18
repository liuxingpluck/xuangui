/** 外置程序的清单、对话与画布请求字段适配。 */
import type { Bus } from '../../Bus.ts';
import type { ChecklistItem, SessionState } from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';

const ALLOWED_SESSION_STATES = new Set<SessionState>(['idle', 'running', 'done', 'stopped', 'failed', 'archived']);


/** 处理单条工作清单创建或更新（含可选追加记录块）。 */
export function applySingleChecklistPush(bus: Bus, rawEntry: Record<string, unknown>): ChecklistItem {
  const id = recordUtils.readStringField({ record: rawEntry, keys: ['id', 'itemId', 'item_id'] });
  const title = typeof rawEntry.title === 'string' ? rawEntry.title : undefined;
  const content = typeof rawEntry.content === 'string' ? rawEntry.content : undefined;
  const tags = Array.isArray(rawEntry.tags) ? recordUtils.readStringList(rawEntry.tags) : undefined;
  const done = typeof rawEntry.done === 'boolean' ? rawEntry.done : undefined;
  let parentId;
  if (rawEntry.parentId === null) {
    parentId = '';
  } else if (typeof rawEntry.parentId === 'string') {
    parentId = rawEntry.parentId;
  } else {
    parentId = undefined;
  }
  let sortOrder;
  if (typeof rawEntry.sortOrder === 'number' && Number.isFinite(rawEntry.sortOrder)) {
    sortOrder = rawEntry.sortOrder;
  } else {
    sortOrder = undefined;
  }

  let item: ChecklistItem;
  if (id.length > 0) {
    item = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'updateItem',
      args: [{ id, title, content, tags, done, parentId, sortOrder }],
      reason: '外部 AI 网关更新工作清单条目',
    });
  } else {
    const cleanTitle = (title ?? '').trim();
    if (cleanTitle.length === 0) throw httpCore.createRouteError({ statusCode: 400, message: '新建清单项 title 不能为空' });
    item = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'createItem',
      args: [{ title: cleanTitle, content, tags, done, parentId, sortOrder }],
      reason: '外部 AI 网关新建工作清单条目',
    });
  }

  const blockObj = recordUtils.toPlainObject(rawEntry.block);
  let effectiveBlockContent;
  if (recordUtils.isPlainObject(rawEntry.block)) {
    effectiveBlockContent = recordUtils.readStringField({ record: blockObj, keys: ['content'] });
  } else {
    effectiveBlockContent = recordUtils.readStringField({ record: rawEntry, keys: ['blockContent', 'block_content'] });
  }
  if (effectiveBlockContent.length > 0) {
    const res = bus.CallFn({
      from: 'ch_web_api', plugin: 'checklist', fn: 'addBlock',
      args: [{
        itemId: item.id,
        content: effectiveBlockContent,
        title: recordUtils.readStringField({ record: blockObj, keys: ['title'] }) || undefined,
        type: recordUtils.readStringField({ record: blockObj, keys: ['type'] }) || undefined,
        author: recordUtils.readStringField({ record: blockObj, keys: ['author'] }) || 'external-ai',
        authorRole: 'ai',
      }],
      reason: '外部 AI 网关向清单条目追加 AI 进展记录块',
    });
    return res.item;
  }
  return item;
}

/** 处理聚焦画布卡片与轮次快照写入并实时广播前端刷新。 */
export function applyFocusAndSnapshotPush(bus: Bus, body: Record<string, unknown>, fallbackBotId: string) {
  const focusBotId = recordUtils.readStringField({
    record: body, keys: ['focusBotId', 'focus_bot_id', 'channelId', 'channel_id', 'botId', 'bot_id'],
  }) || fallbackBotId;
  const rawFocusCards = body.focusCards ?? body.focus_cards;
  const rawSnap = recordUtils.isPlainObject(body.turnSnapshot) ? body.turnSnapshot : body.turn_snapshot;
  const snap = recordUtils.toPlainObject(rawSnap);
  const sessionKeys = ['sessionId', 'session_id'];
  const snapSessionId = recordUtils.readStringField({ record: snap, keys: sessionKeys })
    || recordUtils.readStringField({ record: body, keys: sessionKeys });
  const turnKey = recordUtils.readStringField({ record: snap, keys: ['turnKey', 'turn_key'] });
  const snapMessageId = recordUtils.readStringField({ record: snap, keys: ['messageId', 'message_id'] });
  const snapLabel = recordUtils.readStringField({ record: snap, keys: ['label'] });
  let focusBoard: boardUtils.FocusBoardState | undefined;
  let turnSnapshotRecorded = false;

  if (Array.isArray(rawFocusCards)) {
    const cards = rawFocusCards
      .map((item) => boardUtils.normalizeSingleFocusCard(item, 'ai'))
      .filter((c): c is boardUtils.FocusCard => c !== undefined);
    focusBoard = boardUtils.applyNextTurnFocus({
      bus, from: 'ch_web_api', botId: focusBotId, nextCards: cards,
      ...(snapSessionId.length > 0 ? { turnSessionId: snapSessionId } : {}),
      ...(turnKey.length > 0 ? { snapshotTurnKey: turnKey } : {}),
      ...(snapMessageId.length > 0 ? { messageId: snapMessageId } : {}),
      ...(snapLabel.length > 0 ? { turnLabel: snapLabel } : {}),
    });
    if (snapSessionId.length > 0 || turnKey.length > 0) turnSnapshotRecorded = true;
  }

  if (recordUtils.isPlainObject(rawSnap) && !turnSnapshotRecorded) {
    const snapTurnKey = turnKey || snapSessionId || `ext_${recordUtils.generateId20()}`;
    const rawSnapCards = Array.isArray(rawSnap.activeCards) ? rawSnap.activeCards : [];
    const currentBoard = focusBoard ?? boardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId: focusBotId });
    const existingPool = [...currentBoard.activeCards, ...currentBoard.hiddenCards];
    let activeCards;
    if (rawSnapCards.length > 0) {
      activeCards = boardUtils.preserveFocusCardsNotes(
        rawSnapCards.map((c) => boardUtils.normalizeSingleFocusCard(c,
          'ai')).filter((c): c is boardUtils.FocusCard => c !== undefined),
        existingPool,
        { forcePreserveUserNote: true },
      );
    } else {
      activeCards = currentBoard.activeCards;
    }
    boardUtils.recordFocusTurnSnapshot({
      bus, from: 'ch_web_api', botId: focusBotId, sessionId: snapSessionId || snapTurnKey,
      ...(snapMessageId.length > 0 ? { messageId: snapMessageId } : {}),
      label: snapLabel || '外部快照', activeCards, turnKey: snapTurnKey,
    });
    turnSnapshotRecorded = true;
  }

  return { focusBoard, turnSnapshotRecorded };
}

/** 将聊天别名和消息状态转换为持久化入参。 */
export function parseExternalMessage(bus: Bus, chatObj: Record<string, unknown>, text: string) {
  const rawRole = recordUtils.readStringField({ record: chatObj, keys: ['role'] }).toLowerCase();
  const role: 'user' | 'assistant' = rawRole === 'user' ? 'user' : 'assistant';
  const sessionId = recordUtils.readStringField({ record: chatObj, keys: ['sessionId', 'session_id'] });
  const cfg = httpCore.readConfig(bus, '外部 AI 网关写入对话前解析默认机器人');
  const fallbackBot = cfg.bots[0]?.id || 'default';
  const botId = recordUtils.readStringField({ record: chatObj, keys: ['botId', 'bot_id'] }) || fallbackBot;
  const workspaceId = recordUtils.readStringField({
    record: chatObj, keys: ['workspaceId', 'workspace_id', 'workspace'],
  }) || undefined;
  const channel = recordUtils.readStringField({ record: chatObj, keys: ['channel'] }) || 'web';
  const model = recordUtils.readStringField({ record: chatObj, keys: ['model'] }) || undefined;
  const rawState = recordUtils.readStringField({ record: chatObj, keys: ['state'] }).toLowerCase() as SessionState;
  const state = ALLOWED_SESSION_STATES.has(rawState) ? rawState : undefined;
  return { sessionId: sessionId || undefined, botId, workspaceId, channel, role, text, model, state };
}
