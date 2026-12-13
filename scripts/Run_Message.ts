/**
 * 一条消息的离线演示。真实经过渠道收件、会话循环、工具与战报，只用本地固定回答替代上游模型。
 * 直接运行演示普通对话。加 --child 演示前台派生工作会话。所有输出都在本项目 cache/MessageDemo。
 */
import * as path from 'node:path';
import * as main from '../src/Flow_A1_Main.ts';
import type { JimuApp } from '../src/Bus.ts';
import type { ChatRequest } from '../src/types/Types.ts';


/** 最小收件入口。等待合并窗口结束，再等本轮推理退出。建议英文：sendOneMessage */
async function 发送一条消息(app: JimuApp, text: string) {
  const 收件结果 = await app.bus.CallFn({
    from: 'cli', plugin: 'bots', fn: 'receiveMessage',
    args: [{ channel: 'cli', botId: 'demo', text }],
    reason: '演示一条消息从收件到回复的完整路径',
  });
  return 收件结果.turn.runResult;
}


// m: 不加载个人配置，不启动飞书、Web、调度器或数据库。命令行渠道也不触发自动标题生成。
const 演示子会话 = process.argv.includes('--child');
const dataDir = path.resolve(import.meta.dir, '../cache/MessageDemo');
const app = await main.createApp({
  dataDir, enableStore: false, consoleLog: false, feishu: { enabled: false },
  configYaml: 'bots:\n  - { id: demo, name: 演示助手, model: demo/offline, workspace: default }',
});
try {
  // r: 观察顺序来自真实执行。示例不自行循环，也不手动创建子会话。
  app.bus.On({
    module: 'demo', event: 'session/before-model', handlerName: '提供离线回答',
    reason: '提供本地示例回答，避免调用真实模型', handler: 提供离线回答,
  });
  app.bus.On({
    module: 'demo', event: 'session/run-finished', handlerName: '显示运行路径',
    reason: '观察每个会话的实际退出顺序',
    handler: (report) => {
      console.log('  ' + report.sessionId + '  ' + report.decisions.join(' → '));
    },
  });

  // m: 调试可在下一行和 Flow_B3_Turn.ts 的「runTurn」中打断点。
  const text = 演示子会话 ? '请用工作子会话计算 6 × 7' : '你好';
  console.log('用户发送　' + text);
  const result = await 发送一条消息(app, text);
  if (result.state !== 'done') {
    throw new Error(result.reply);
  }
  console.log('最终回复　' + result.reply);
} finally {
  await app.close();
}
console.log('日志目录　' + path.join(dataDir, 'logs'));


/** 模拟模型响应。父会话第二次推理只使用工具实际返回的摘要。建议英文：replyOffline */
function 提供离线回答(request: ChatRequest): void {
  const { session, messages } = request;
  console.log(session.row.kind + '  ' + session.row.id + '  第 ' + String(session.row.steps) + ' 步');
  if (!演示子会话) {
    request.answer = { text: '你好，收到消息了。', toolCalls: [] };
    return;
  }
  if (session.row.kind === 'work') {
    request.answer = { text: '6 × 7 = 42', toolCalls: [] };
    return;
  }
  const last = messages.at(-1);
  if (last?.role === 'toolResult') {
    if (last.isError || !last.text.includes('state: done')) {
      throw new Error(last.text);
    }
    request.answer = { text: '子会话返回　' + last.text.split('summary: ').at(-1), toolCalls: [] };
    return;
  }
  request.answer = {
    text: '',
    toolCalls: [{ id: 'demo-1', name: 'create_work_session', arguments: { task: '计算 6 × 7' } }],
  };
}
