/**
 * 玄圭 AI 会话推进的唯一入口。渠道负责入队，Cordis 插件提供上下文、模型和审查反馈。
 * 先读「处理本轮消息」。有工具时看「执行本步工具」，并发与重跑看「运行会话」。
 * before-tool 由工具执行器统一检查，避免其他调用入口绕过权限。插件通过 stop、retry 或改写结果反馈。
 */
import type { Bus } from '../Bus.ts';
import type * as types from '../types/Types.ts';
import type { SessionInstance, SessionRow, SessionState } from '../types/Types.ts';
import * as recordUtils from '../utils/RecordUtils.ts';
import * as runtime from '../sessions/SessionRuntime.ts';
import * as context from './ContextSummary.ts';


/** 主流程只在这里决定继续推理、调用工具、结束或停止。每次重试都占用一步。 建议英文：advanceTurn */
async function 处理本轮消息(flow: 会话流程参数, signal: AbortSignal, decisions: string[]): Promise<void> {
  const { session, bus } = flow;
  const limit = 读取推理步数上限(session);
  /** 审查意见只进下一步请求，不伪装成用户消息，不留在排队区。 */
  let 重试提示: string | undefined;

  for (let step = 0; step < limit; step++) {
    // m: 接收本步开始前的真实消息，组装请求副本。
    if (signal.aborted || session.row.state !== 'running') {
      return;
    }
    flow.接收排队消息();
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


    // m: 插件组装人设、记忆和权限，也可以直接给出答案或要求停止。
    await bus.Emit({
      from: 'sessions', event: 'session/before-model', mode: 'serial', payload: request,
      reason: '组装模型上下文并收取插件反馈',
    });
    if (检查是否停止(request)) {
      return;
    }
    重试提示 = undefined;


    // m: 长上下文压缩（如有需要）。已由插件给出答案时不调用摘要模型。
    if (request.answer === undefined) {
      const summary = await context.按需压缩上下文(bus, request);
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


    // m: 重试优先于工具，丢弃被驳回的候选回答，避免执行其中的副作用。
    if (审查结果.retry !== undefined) {
      decisions.push('插件驳回候选，下一步重试');
      重试提示 = 审查结果.retry;
      continue;
    }
    const { text, toolCalls } = 审查结果.answer;
    flow.写入历史({ role: 'assistant', text, toolCalls, timestamp: Date.now() });
    if (toolCalls.length > 0) {
      await 执行本步工具(flow, signal, toolCalls, decisions);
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
    flow.切换状态('done');
    return;
  }

  session.row.reply = '停止：达到最大循环步数上限';
  flow.切换状态('stopped');
}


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


/** 串行执行工具。中途停止也为剩余调用补齐结果，保证上游消息协议成对。 建议英文：executeTools */
async function 执行本步工具(
  flow: 会话流程参数, signal: AbortSignal, calls: readonly types.ToolCall[], decisions: string[],
): Promise<void> {
  const { session, bus } = flow;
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
      flow.写入历史({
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
      flow.写入历史({
        role: 'toolResult', text,
        toolCallId: skipped.id, isError: true, timestamp: Date.now(),
      });
    }
  }
}


/** 默认单场会话防死循环安全步数上限（可通过 `meta.maxSteps` 在 `1..40` 内调低）。 */
const DEFAULT_MAX_LOOP_STEPS = 40;

/** 解析单场会话允许的最大推理步数上限（钳位在 1..DEFAULT_MAX_LOOP_STEPS 闭区间）。 建议英文：resolveSessionMaxSteps */
function 读取推理步数上限(session: SessionInstance): number {
  const rawMax = session.读取扩展数据('maxSteps');
  if (typeof rawMax === 'number' && Number.isFinite(rawMax)) {
    return Math.max(1, Math.min(DEFAULT_MAX_LOOP_STEPS, Math.floor(rawMax)));
  }
  return DEFAULT_MAX_LOOP_STEPS;
}


/** 主循环互斥与中止控制状态容器（与 Session 协同读写）。 */
interface 会话运行状态 {
  loopRunning: boolean;                                    /** 主循环是否正在运行 */
  stopRequested: boolean;                                  /** 是否已请求停跑 */
  rerunRequested: boolean;                                 /** 是否登记了单次接力重跑 */
  runGeneration: number;                                   /** 单调递增运行代际号 */
  runStartedAt: number;                                    /** 最近一次进入 running 的时间戳 */
  abortController: AbortController | undefined;            /** 本代中止控制器 */
  activeRunPromise: Promise<SessionRow> | undefined;       /** 当前在途主循环 Promise */
  pendingRerunPromise: Promise<SessionRow> | undefined;    /** 排队接力重跑 Promise */
}


/** 会话骨架保管实例和写入入口，只有本文件能推进一轮推理。 */
export interface 会话流程参数 {
  readonly bus: Bus;                                     /** 总线门面 */
  readonly session: SessionInstance;                     /** 会话实例 */
  readonly ctrl: 会话运行状态;                                 /** 主循环控制状态 */
  readonly 写入历史: (msg: types.SessionMessage) => void;    /** 写入历史并广播消息 */
  readonly 切换状态: (nextState: SessionState) => void;      /** 状态切换回调 */
  readonly 接收排队消息: () => number;                         /** 排干队列回调 */
}


/** 从外部或关口停止，取消正在等待的调用。运行中由本代 finally 搬运尚未消费的消息。 建议英文：stopSession */
export function 停止会话(flow: 会话流程参数, reason: string): void {
  const { session, ctrl, bus } = flow;
  if (session.row.state === 'archived' || session.row.archived) {
    throw new Error('已归档会话禁止停止或修改');
  }

  ctrl.stopRequested = true;
  ctrl.rerunRequested = false;
  ctrl.abortController?.abort();
  session.row.reply = reason;
  runtime.runInSessionScope({
    bus, sessionId: session.row.id,
    fn: () => {
      flow.切换状态('stopped');
      if (!ctrl.loopRunning && session.appendMessages.length > 0) {
        flow.接收排队消息();
      }
    },
  });
}


/** Session.run 的唯一入口，控制并发接力、取消、异常与解锁。 建议英文：runSession */
export async function 运行会话(params: 会话流程参数): Promise<SessionRow> {
  // 1. 校验未归档状态，并在已有主循环在途时复用或排队单次接力重跑
  const { session, ctrl } = params;
  if (session.row.state === 'archived' || session.row.archived === true) {
    throw new Error(`会话 ${session.row.id} 已归档，禁止继续运行`);
  }
  if (ctrl.loopRunning && ctrl.activeRunPromise !== undefined) {
    if (!ctrl.stopRequested && session.row.state === 'running') {
      return ctrl.activeRunPromise;
    }
    ctrl.rerunRequested = true;
    if (ctrl.pendingRerunPromise === undefined) {
      const priorLoop = ctrl.activeRunPromise;
      ctrl.pendingRerunPromise = (async () => {
        try {
          await priorLoop;
        } finally {
          ctrl.pendingRerunPromise = undefined;
        }
        if (session.row.state === 'archived' || session.row.archived === true) {
          throw new Error(`会话 ${session.row.id} 已归档，禁止继续运行`);
        }
        if (!ctrl.rerunRequested) {
          return session.row;
        }
        ctrl.rerunRequested = false;
        return 运行会话(params);
      })();
    }
    return ctrl.pendingRerunPromise;
  }


  // 2. 抢占单循环互斥锁、递增运行代际号并初始化本代 AbortController
  ctrl.loopRunning = true;
  ctrl.runGeneration += 1;
  const loopGen = ctrl.runGeneration;
  ctrl.stopRequested = false;
  ctrl.rerunRequested = false;
  ctrl.abortController = new AbortController();
  const abortSignal = ctrl.abortController.signal;
  ctrl.runStartedAt = Date.now();
  const initialSteps = session.row.steps;
  const decisions: string[] = [];

  /** 释放本轮运行锁。建议英文：unlock */
  const 释放本轮运行锁 = (): void => {
    if (ctrl.runGeneration === loopGen) {
      ctrl.loopRunning = false;
      ctrl.activeRunPromise = undefined;
    }
  };


  // 3. 在会话异步作用域内循环推进单步推理，异常收敛为 failed 并在 finally 排干队列与解锁
  try {
    const loopPromise = runtime.runInSessionScope({
      bus: params.bus,
      sessionId: session.row.id,
      fn: async () => {
        try {
          params.切换状态('running');
          await 处理本轮消息(params, abortSignal, decisions);
          return session.row;
        } catch (loopError) {
          if (abortSignal.aborted || ctrl.stopRequested) {
            return session.row;
          }
          session.row.reply = recordUtils.getErrorMessage(loopError);
          params.切换状态('failed');
          return session.row;
        } finally {
          // r: 无论业务或监听器是否失败都必须解锁，战报只接收退出快照。
          try {
            if (session.appendMessages.length > 0) {
              params.接收排队消息();
            }
            params.bus.Emit({
              from: 'sessions', event: 'session/run-finished', mode: 'emit', reason: '记录实际运行路径',
              payload: {
                sessionId: session.row.id, runId: recordUtils.generateId20(), state: session.row.state,
                steps: session.row.steps - initialSteps, elapsedMs: Date.now() - ctrl.runStartedAt,
                result: session.row.reply, decisions,
              },
            });
          } finally {
            释放本轮运行锁();
          }
        }
      },
    });
    ctrl.activeRunPromise = loopPromise;
    return loopPromise;
  } catch (syncErr) {
    释放本轮运行锁();
    throw syncErr;
  }
}
