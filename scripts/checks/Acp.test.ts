/** ACP 离线协议测试，进程连接由内存对象替代。 */
import * as t from 'bun:test';
import { ModelFlow } from '../../src/flow/B5_Model.ts';
import { AcpRunnerManager } from '../../src/plugins/model-runner/AcpRunner.ts';
import { buildAgyCliPrompt } from '../../src/plugins/model-runner/Index.ts';
import type { ChatRequest, ProviderConfig } from '../../src/types/Types.ts';
import * as h from './ProbeHarness.ts';


t.test('ACP 隔离不同发言人、新话题及滚动会话，首轮即落盘，超时和中止后丢弃旧编号', async () => {
  await h.withProbeApp({ prefix: 'acp-bind-', enableStore: true }, async ({ app, tempDir }) => {
    const provider: ProviderConfig = { id: 'demo', api: 'agy-acp', baseUrl: '', apiKey: '', models: ['m1'] };
    const manager = new AcpRunnerManager({
      bus: app.bus, resolveExecConfig: () => ({ executablePath: '', timeoutMs: 80 }),
      buildPrompt: buildAgyCliPrompt, buildChildEnv: () => ({}),
    });
    const scopeKey = 'feishu:group:shared';
    h.writeFiles(tempDir, {
      'acp-session-bindings.json': JSON.stringify({ scopeSessions: { ['demo:demo-bot:' + scopeKey]: 'legacy' } }),
    });
    const makeRequest = (sender: string, rollover?: string): ChatRequest => {
      const session = h.createProbeSession(app, 'demo-bot', 'feishu');
      Object.assign(session.row.meta, { scopeKey, sender, isOwner: false, rolledOverFromSessionId: rollover });
      return {
        session, model: 'demo/m1', signal: new AbortController().signal, system: [], tools: [],
        messages: [{ role: 'user', text: '测试', timestamp: 1 }],
      };
    };
    const requests = [makeRequest('a'), makeRequest('b'), makeRequest('a')];
    requests.push(makeRequest('a', requests[0].session.row.id));
    const notifications: string[] = [];
    const idOf = (request: ChatRequest) => request.session.row.meta.agyConversationId;
    let sessions = 0;
    let connections = 0;
    let disposed = 0;
    let failure = 'handshake';
    const controller = new AbortController();
    const pool = (manager as unknown as { connections: Map<string, unknown> }).connections;
    Object.assign(manager, { spawnConnection: (key: string) => {
      connections++;
      const conn = {
        openedSessions: new Set<string>(), sessionModels: new Map<string, string>(),
        isAlive: () => true, isIdleExpired: () => false,
        ensureInitialized: async () => {
          await Promise.resolve();
          if (failure === 'handshake') throw new Error('握手失败');
        },
        dispose: () => { disposed++; pool.delete(key); },
        beginTurnCapture: () => {}, endTurnCapture: (id: string) => id,
        sendNotification: (name: string) => { notifications.push(name); },
        sendRpc: async (name: string, payload: Record<string, unknown>) => {
          if (name === 'session/new') return { sessionId: 'abc-' + String(++sessions) };
          if (name !== 'session/prompt') return {};
          const request = requests.find((q) => idOf(q) === payload.sessionId);
          if (!request) throw new Error('未找到本地绑定');
          const query = { sessionId: request.session.row.id };
          const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [query]);
          t.expect(detail?.meta.agyConversationId).toBe(payload.sessionId);
          if (failure === 'timeout') throw new Error('session/prompt 超时');
          if (failure === 'abort') controller.abort();
          return {};
        },
      };
      pool.set(key, conn);
      return conn;
    } });
    const call = (request: ChatRequest) => manager.callSession({ provider, request, modelId: 'm1' });
    try {
      const failed = await Promise.allSettled(requests.map(call));
      t.expect(failed.every((r) => r.status === 'rejected')).toBe(true);
      t.expect([connections, disposed]).toEqual([1, 1]);
      failure = '';
      const replies = await Promise.all(requests.map(call));
      t.expect(connections).toBe(2);
      t.expect(sessions).toBe(4);
      t.expect(new Set(replies.map((reply) => reply.text)).size).toBe(4);
      const again = await call(requests[0]);
      t.expect(again.text).toBe(replies[0].text);
      failure = 'timeout';
      const timeout = await call(requests[0]).then(() => '', String);
      t.expect(timeout).toContain('超时');
      t.expect(idOf(requests[0])).toBe('');
      failure = 'abort';
      const aborted = await call({ ...requests[0], signal: controller.signal }).then(() => '', String);
      t.expect(aborted).toContain('中止');
      t.expect(idOf(requests[0])).toBe('');
      t.expect(notifications).toEqual(['session/cancel', 'session/cancel']);
      failure = '';
      const fresh = await call(requests[0]);
      t.expect(fresh.text).not.toBe(again.text);
    } finally { manager.disposeAll(); }
  });
});


t.test('CLI 和 ACP 续聊按顺序拼接同一轮多条追问与审查反馈', () => {
  const prompt = buildAgyCliPrompt(['系统'], [
    { role: 'user', text: '首轮', timestamp: 1 }, { role: 'assistant', text: '已收到', timestamp: 2 },
    { role: 'user', text: '第二条', timestamp: 3 }, { role: 'user', text: '第三条', timestamp: 4 },
  ], true, '请补充');
  t.expect(prompt).toBe('第二条\n\n第三条\n\n【本轮审查意见】请补充');
});


t.test('模型并发时旧请求迟到成功不清除另一请求新设的冷却', async () => {
  await h.withProbeApp({ prefix: 'model-cool-' }, async ({ app }) => {
    const flow = new ModelFlow(app.bus);
    const gate = Promise.withResolvers<string>();
    const common = { model: 'demo/m1', signal: new AbortController().signal };
    const slow = flow.executeWithFailover({ ...common, runCandidate: () => gate.promise });
    const fast = flow.executeWithFailover({ ...common, runCandidate: async () => { throw new Error('HTTP 429'); } });
    const error = await fast.then(() => '', String);
    t.expect(error).toContain('429');
    gate.resolve('完成');
    await slow;
    const cache = (flow as unknown as { cooldownUntil: Map<string, number> }).cooldownUntil;
    t.expect(cache.has('demo/m1')).toBe(true);
  });
});
