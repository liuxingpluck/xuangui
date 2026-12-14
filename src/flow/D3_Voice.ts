/** D3 · 语音引擎提供识别结果，决策插件给出意图，只有这里决定执行哪个动作。 */
import type { Bus } from '../Bus.ts';
import type { DecisionEvaluateResult, MapNodePosition } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import type { ParsedDecision } from '../plugins/decision/Index.ts';


// ======================================= 语音决策按动作分派 =======================================
/** 匹配选中的会话后执行语音动作。建议英文 applyVoiceAction */
export async function 执行语音动作({ bus, botId, parsed, activeSessionId, nodes, rawTranscript }: {
  bus: Bus;                                     /** 跨插件调用 */
  botId: string;                                /** 机器人编号 */
  parsed: ParsedDecision;                       /** 决策模型返回的动作 */
  activeSessionId?: string;                     /** 界面选中的节点 */
  nodes: readonly Record<string, unknown>[];    /** 最近会话节点 */
  rawTranscript?: string;                       /** 用户原始语音转写（严禁改写） */
}): Promise<DecisionEvaluateResult> {
  const id = matchTargetSessionId(parsed.targetSessionId, activeSessionId, nodes);
  const { action, reason, prompt, title, note, aiPosition } = parsed;
  const verbatimText = (rawTranscript?.trim() ?? '') || prompt.trim();
  const idle = { ok: true, action, reason, mutated: false };
  const result = { ...idle, targetSessionId: id || undefined };
  const updated = { ...result, updatedSessionId: id, mutated: true };
  const valid = recordUtils.ID20_RE.test(id);


  // ======================================= 运行中直接追加，否则新建或从目标分叉 =======================================
  if (action === 'new_session' || action === 'fork_session' || action === 'append_session') {
    if (!verbatimText) return result;
    if (action === 'append_session' && valid) {
      const session = bus.CallFn({
        from: 'decision', plugin: 'sessions', fn: 'peek', args: [id], reason: '检查语音续聊目标是否正在运行',
      });
      if (session?.row.state === 'running' && !session.row.archived) {
        session.send(verbatimText);
        return updated;
      }
    }
    const forkFromSessionId = action !== 'new_session' && valid ? id : undefined;
    const out = await bus.CallFn({
      from: 'decision', plugin: 'bots', fn: 'receiveMessage',
      args: [{ channel: 'web', botId, text: verbatimText, forkFromSessionId }], reason: '语音触发新对话或分叉',
    });
    const createdSessionId = out.turn.session.row.id;
    await syncNodeMeta(bus, createdSessionId, title, note, aiPosition);
    return { ...result, createdSessionId, mutated: true };
  }


  // ======================================= 修改节点、作废或停止 =======================================
  if (!valid || action === 'hold') return result;
  if (action === 'update_node') {
    const changed = await syncNodeMeta(bus, id, title, note, aiPosition);
    return changed ? updated : result;
  }
  if (action === 'strike_node') {
    const mem = bus.CallFn({
      from: 'decision', plugin: 'sessions', fn: 'peek', args: [id], reason: '作废前先停止运行中的会话',
    });
    if (mem?.row.state === 'running' && !mem.row.archived) mem.stop('语音指令划掉作废');
    const struckReason = parsed.struckReason.trim() || '语音指令划掉作废';
    await bus.CallFn({
      from: 'decision', plugin: 'sessionStore', fn: 'updateSessionMapMeta',
      args: [{ sessionId: id, struck: true, struckReason }], reason: '标记已作废并保留地图节点',
    });
    return updated;
  }
  if (action === 'stop_session') {
    const mem = bus.CallFn({
      from: 'decision', plugin: 'sessions', fn: 'get', args: [id], reason: '语音指令立即停止会话',
    });
    if (mem?.row.state !== 'running' || mem.row.archived) return result;
    mem.stop('语音指令喊停');
    return updated;
  }
  return { ...idle, action: 'hold' };
}


// ======================================= 会话编号匹配与节点信息 =======================================
/** 将模型给出的完整或尾号目标会话 ID 匹配回真实的 20 位会话编号（未命中严禁偷换）。 */
function matchTargetSessionId(
  rawTargetId: string, activeSessionId: string | undefined, nodes: readonly Record<string, unknown>[],
): string {
  let cleanTarget = rawTargetId.trim().replace(/^#/u, '');
  if (/^(?:null|none|无)$/iu.test(cleanTarget)) cleanTarget = '';
  if (cleanTarget.length === 0) {
    if (typeof activeSessionId === 'string' && recordUtils.ID20_RE.test(activeSessionId.trim())) {
      return activeSessionId.trim();
    }
    return '';
  }
  if (recordUtils.ID20_RE.test(cleanTarget)) return cleanTarget;
  for (const node of nodes) {
    const nodeId = recordUtils.readStringField({ record: node, keys: ['id'] });
    if (nodeId === cleanTarget || (cleanTarget.length >= 4 && nodeId.endsWith(cleanTarget))) return nodeId;
  }
  // 显式指定了目标但未命中已知节点时严禁偷换为当前选中节点，防止误删/误停其他会话。
  return '';
}


/** 仅透传非空标题/备注/坐标给 sessionStore.updateSessionMapMeta。 */
async function syncNodeMeta(
  bus: Bus, sessionId: string, title: string, note: string, aiPosition?: MapNodePosition,
): Promise<boolean> {
  const cleanTitle = title.length > 0 ? title : undefined;
  const cleanNote = note.length > 0 ? note : undefined;
  if (cleanTitle === undefined && cleanNote === undefined && aiPosition === undefined) return false;
  await bus.CallFn({
    from: 'decision', plugin: 'sessionStore', fn: 'updateSessionMapMeta',
    args: [{ sessionId, title: cleanTitle, note: cleanNote, aiPosition }], reason: '语音决策同步写入会话地图节点标题、备注或指定坐标',
  });
  return true;
}
