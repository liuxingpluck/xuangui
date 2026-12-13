/**
 * 独立流程回归。仅使用本机临时 HTTP 桩、模拟模型和临时数据目录，不连接真实服务。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as t from 'bun:test';
import * as h from './ProbeHarness.ts';


t.test('审查重试不写用户队列、不执行被驳回的工具，并受主循环步数限制', async () => {
  await h.withProbeApp({ prefix: 'xgai-retry-', enableStore: false }, async ({ app }) => {
    const session = h.createProbeSession(app, 'demo-bot', 'web');
    session.写入扩展数据({ key: 'maxSteps', value: 2 });
    let attempts = 0;
    let tools = 0;
    h.onModel(app, 'candidate', (request) => {
      attempts++;
      if (attempts === 2) {
        t.expect(request.system).toContain('请修正回答');
      }
      request.answer = { text: '', toolCalls: [{ id: 'blocked', name: 'list_dir', arguments: {} }] };
    });
    app.bus.On({
      module: 'check-probe', event: 'session/after-model', handlerName: 'retry', reason: '要求重试',
      handler: (review) => { review.retry = '请修正回答'; },
    });
    app.bus.On({
      module: 'check-probe', event: 'session/before-tool', handlerName: 'count', reason: '检测误执行',
      handler: () => { tools++; },
    });
    session.send('原始提问');
    const result = await session.run();
    t.expect([attempts, tools, result.state]).toEqual([2, 0, 'stopped']);
    t.expect(session.messages.map((m) => m.text)).toEqual(['原始提问']);
    t.expect(session.appendMessages).toHaveLength(0);
  });
});


t.test('授权版本可跨会话续跑，等待人工时中止同批工具，异常回执不重发', async () => {
  const calls: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const payload: unknown = await request.json();
      const body = h.obj(payload);
      calls.push(body);
      const revision = body.action === 'status' ? 'unexpected' : 'v1';
      const status = body.action === 'start' ? 'waiting_human' : 'completed';
      return Response.json({ revision, runId: 'task-42', status });
    },
  });
  try {
    const configYaml = [
      h.DEFAULT_PROBE_YAML, 'external_flows:',
      '  - id: check_docs', '    revision: v1', '    description: 核对文档',
      '    enabled: true', '    bot: demo-bot', '    workspace: default',
      '    endpoint: http://127.0.0.1:' + String(server.port) + '/run',
    ].join('\n');
    await h.withProbeApp({ prefix: 'xgai-flow-', enableStore: false, configYaml }, async ({ app, tempDir }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      session.写入扩展数据({ key: 'workspaceId', value: 'default' });
      h.onModel(app, 'mock', (req) => {
        const tool = req.tools.find((item) => item.name === 'external_flow');
        t.expect(tool?.description).toContain('check_docs@v1');
        const args = { flow: 'check_docs@v1', action: 'start', input: { page: 3 } };
        req.answer = { text: '', toolCalls: [
          { id: 'first', name: 'external_flow', arguments: args },
          { id: 'skipped', name: 'external_flow', arguments: args },
        ] };
      });
      session.send('请核对');
      const row = await session.run();
      t.expect(row.state).toBe('stopped');
      t.expect(row.reply).toContain('task-42');
      t.expect(session.messages.at(-1)?.text).toContain('未执行');
      t.expect(calls).toHaveLength(1);
      t.expect(calls[0].input).toEqual({ page: 3 });
      t.expect(calls[0].requestId).toBe(row.id + '/first');


      // m: 新会话只需要对端任务编号与同一已批准的版本。旧版本和其他工作区均不得出站。
      const next = h.createProbeSession(app, 'demo-bot', 'web');
      next.row.state = 'running';
      const resume = { flow: 'check_docs@v1', action: 'resume', runId: 'task-42' };
      next.写入扩展数据({ key: 'workspaceId', value: 'other' });
      const denied = await h.execTool(app, next, 'external_flow', resume);
      t.expect(denied.isError).toBe(true);
      next.写入扩展数据({ key: 'workspaceId', value: 'default' });
      const stale = await h.execTool(app, next, 'external_flow', { ...resume, flow: 'check_docs@v0' });
      t.expect(stale.isError).toBe(true);
      t.expect(calls).toHaveLength(1);
      const resumed = await h.execTool(app, next, 'external_flow', resume);
      t.expect(resumed.text).toContain('completed');
      const unknown = await h.execTool(app, next, 'external_flow', { ...resume, action: 'status' });
      t.expect(unknown.stop).toContain('未确认');
      t.expect(calls).toHaveLength(3);
      // g: 模拟已挂载场景的配置撤销，复用旧调用时必须在出站前被拒绝。
      const configPath = path.join(tempDir, 'config.yaml');
      fs.writeFileSync(configPath, h.DEFAULT_PROBE_YAML + '\nexternal_flows: []\n');
      h.busCall(app, 'resources', 'reloadConfig', []);
      const revoked = await h.execTool(app, next, 'external_flow', resume);
      t.expect(revoked.isError).toBe(true);
      t.expect(calls).toHaveLength(3);
      next.row.state = 'done';


      // g: 战报与启动清单互相独立，默认清单不含浏览器适配器。
      await app.close();
      const logs = path.join(tempDir, 'logs');
      const map = fs.readFileSync(path.join(logs, 'SYSTEM_MAP.md'), 'utf8');
      t.expect(map).toContain('external-flows.筛选可用流程');
      t.expect(map).not.toContain('aobb');
      const sessions = path.join(logs, 'sessions');
      const reports = fs.readdirSync(sessions, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.includes('runs') && name.endsWith('.md'));
      t.expect(reports).toHaveLength(1);
      const report = fs.readFileSync(path.join(sessions, reports[0]), 'utf8');
      t.expect(report).toContain('<details>');
      t.expect(report).toContain('未执行：本轮工具链已中止');
      t.expect(report).toContain('task-42');
    });
  } finally {
    await server.stop(true);
  }
});


t.test('同名插件挂载失败后，原服务仍可被调用和派发事件', async () => {
  await h.withProbeApp({ prefix: 'xgai-bus-', enableStore: false }, async ({ app }) => {
    const modules = h.busCall(app, 'resources', 'listModuleManifests', []);
    const original = modules.find((item) => item.name === 'sessions');
    if (!original) {
      throw new Error('缺少会话插件');
    }

    // m: 用空声明临时覆盖两张权限表，构造函数失败后必须完整恢复。
    const loading = app.bus.Mount({
      manifest: { ...original, emits: [], exports: [] },
      plugin: () => { throw new Error('演示装配失败'); },
      reason: '检查同名插件回滚',
    });
    const failed = await loading.then(() => false, () => true);
    t.expect(failed).toBe(true);
    h.onReply(app, '离线回答', () => '回滚后正常');
    const session = h.createProbeSession(app, 'demo-bot', 'cli');
    session.send('原服务是否可用');
    const row = await session.run();
    t.expect(row.reply).toBe('回滚后正常');
  });
});
