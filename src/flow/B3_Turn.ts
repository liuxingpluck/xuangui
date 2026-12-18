/** B3 · 只在 runTurn 决定何时继续、重试、调工具或结束。工具权限由 Tools.execute 统一检查。 */
import type { Session } from './B2_Session.ts';
import type * as types from '../types/Types.ts';
import type { SessionInstance } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import { getExternalTurn } from '../utils/BoardAndRoomUtils.ts';
import * as context from './B4_Summary.ts';


// ======================================= 推理循环 =======================================
/** 主流程只在这里决定继续推理、调用工具、结束或停止。每次重试都占用一步。 */
export async function runTurn({ session, signal, decisions }: {
  session: Session;                           /** 当前会话 */
  signal: AbortSignal;                        /** 本轮中止信号 */
  decisions: string[];                        /** 按发生顺序记录的战报条目 */
}): Promise<void> {
  const { bus } = session;
  const limit = 读取推理步数上限(session);
  /** 审查意见只进下一步请求，不伪装成用户消息，不留在排队区。 */
  let 重试提示: string | undefined;


  for (let step = 0; step < limit; step++) {
    // ======================================= 接收排队消息，组装请求副本 =======================================
    if (signal.aborted || session.row.state !== 'running') {
      return;
    }
    session.receiveQueuedMessages();
    session.row.steps += 1;
    decisions.push('第 ' + String(step + 1) + ' 步，组装上下文');
    const request: types.ChatRequest = {
      session, signal, model: session.row.model, messages: [...session.messages],
      reviewFeedback: 重试提示, system: 重试提示 ? [重试提示] : [],
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') }),
      tools: bus.CallFn({
        from: 'sessions', plugin: 'tools', fn: 'listForKind', args: [session.row.kind],
        reason: '读取当前会话可见工具',
      }),
    };


    // ======================================= 插件审查 =======================================
    // m: 插件组装人设、记忆和权限，也可以直接给出答案或要求停止。
    await bus.Emit({
      from: 'sessions', event: 'session/before-model', mode: 'serial', payload: request,
      reason: '组装模型上下文并收取插件反馈',
    });
    if (检查是否停止(request)) {
      return;
    }
    重试提示 = undefined;


    // ======================================= 长上下文压缩（如有需要） =======================================
    if (request.answer === undefined) {
      const summary = await context.按需压缩上下文({ bus, request });
      if (summary) {
        decisions.push(summary);
      }
      if (检查是否停止(request)) {
        return;
      }
    }
    bus.Emit({
      from: 'sessions', event: 'session/request-ready', mode: 'emit', payload: request,
      reason: '上下文就绪，记录本步送往模型的提示词快照',
    });


    // ======================================= 调用模型和审查答案 =======================================
    // m: 首个响应的模型服务给出答案，后置插件可以改写或申请重试。
    await bus.Emit({
      from: 'sessions', event: 'session/call-model', mode: 'first', payload: request,
      reason: '请求模型或使用插件已给出的答案',
    });
    if (检查是否停止(request)) {
      return;
    }
    if (!request.answer) {
      throw new Error('失败：未挂载响应 session/call-model 的模型服务');
    }
    const 审查结果: types.AnsweredRequest = { ...request, answer: request.answer };
    await bus.Emit({
      from: 'sessions', event: 'session/after-model', mode: 'serial', payload: 审查结果,
      reason: '审查回答，接收改写、停止或重试意见',
    });
    if (检查是否停止(审查结果)) {
      return;
    }


    // ======================================= 重试、使用工具或结束 =======================================
    // m: 重试优先于工具，丢弃被驳回的候选回答，避免执行其中的副作用。
    if (审查结果.retry !== undefined) {
      decisions.push('插件驳回候选，下一步重试');
      重试提示 = 审查结果.retry;
      continue;
    }
    const { text, toolCalls } = 审查结果.answer;
    session.writeHistory({ role: 'assistant', text, toolCalls, timestamp: Date.now() });
    if (toolCalls.length > 0) {
      await 执行本步工具({ session, signal, calls: toolCalls, decisions });
      if (signal.aborted || session.row.state !== 'running') {
        return;
      }
      continue;
    }
    if (session.appendMessages.length > 0) {
      decisions.push('收到新消息，继续推理');
      continue;
    }
    decisions.push('回答完成');
    session.row.reply = text;
    session.changeState('done');
    return;
  }


  session.row.reply = '停止：达到最大循环步数上限';
  session.changeState('stopped');
}


// ======================================= 停止判断 =======================================
/** 每个异步关口都先尊重外部中止，避免覆盖已经生效的停止原因。 建议英文：halted */
function 检查是否停止(request: types.ChatRequest): boolean {
  if (request.signal.aborted || request.session.row.state !== 'running') {
    return true;
  }
  if (request.stop !== undefined) {
    request.session.stop(request.stop);
    return true;
  }
  return false;
}


// ======================================= 依次执行工具 =======================================
/** 串行执行工具。中途停止也为剩余调用补齐结果，保证上游消息协议成对。 建议英文：executeTools */
async function 执行本步工具({ session, signal, calls, decisions }: {
  session: Session;                           /** 当前会话 */
  signal: AbortSignal;                        /** 本轮中止信号 */
  calls: readonly types.ToolCall[];           /** 模型本步要求的工具调用 */
  decisions: string[];                        /** 按发生顺序记录的战报条目 */
}): Promise<void> {
  const { bus } = session;
  let completed = 0;
  let 正在审查结果 = false;
  try {
    for (const call of calls) {
      // m: tools.execute 统一做 before-tool 权限审查，再执行被允许的能力。
      const outcome = await bus.CallFn({
        from: 'sessions', plugin: 'tools', fn: 'execute', args: [{ call, session, signal }],
        reason: '先审查再执行单个工具',
      });
      正在审查结果 = true;
      const result: types.ToolDone = { session, call, outcome };
      await bus.Emit({
        from: 'sessions', event: 'session/after-tool', mode: 'serial', payload: result,
        reason: '审查工具结果并接收停止反馈',
      });
      session.writeHistory({
        role: 'toolResult', text: result.outcome.text, toolCallId: call.id,
        isError: result.outcome.isError, timestamp: Date.now(),
      });
      completed++;
      正在审查结果 = false;
      const label = result.outcome.isError ? '失败或拒绝' : '已返回';
      decisions.push('工具 ' + call.name + ' · ' + label);
      if (signal.aborted || session.row.state !== 'running') {
        return;
      }
      const stop = outcome.stop ?? result.stop;
      if (stop !== undefined) {
        session.stop(stop);
        return;
      }
    }
  } finally {
    for (const skipped of calls.slice(completed)) {
      // g: 结果审查抛错时，本次工具可能已经产生副作用。仅后续调用能标记为未执行。
      const text = 正在审查结果 ? '工具已返回，审查异常，请先核对结果' : '未执行：本轮工具链已中止';
      decisions.push('工具 ' + skipped.name + ' · ' + text);
      正在审查结果 = false;
      session.writeHistory({
        role: 'toolResult', text,
        toolCallId: skipped.id, isError: true, timestamp: Date.now(),
      });
    }
  }
}


// ======================================= 步数上限 =======================================
/** 默认单场会话防死循环安全步数上限（可通过 `meta.maxSteps` 在 `1..40` 内调低）。 */
const DEFAULT_MAX_LOOP_STEPS = 40;


/** 解析单场会话允许的最大推理步数上限（钳位在 1..DEFAULT_MAX_LOOP_STEPS 闭区间）。 建议英文：resolveSessionMaxSteps */
function 读取推理步数上限(session: SessionInstance): number {
  const transient = getExternalTurn(session.row.id);
  const rawMax = transient ? transient.maxTurnSteps + 4 : session.读取扩展数据('maxSteps');
  if (typeof rawMax === 'number' && Number.isFinite(rawMax)) {
    return Math.max(1, Math.min(DEFAULT_MAX_LOOP_STEPS, Math.floor(rawMax)));
  }
  return DEFAULT_MAX_LOOP_STEPS;
}
