/**
 * 独立流程回归。仅使用本机临时 HTTP 桩、模拟模型和临时数据目录，不连接真实服务。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as t from 'bun:test';
import { io as ioClient } from 'socket.io-client';
import * as h from './ProbeHarness.ts';

t.test('审查重试不写用户队列、不执行被驳回的工具，并受主循环步数限制', async () => {
  await h.withProbeApp({ prefix: 'xgai-retry-', enableStore: false }, async ({ app }) => {
    const session = h.createProbeSession(app, 'demo-bot', 'web');
    session.写入扩展数据({ key: 'maxSteps', value: 2 });
    let attempts = 0;
    let tools = 0;
    h.onModel(app, 'candidate', (request) => {
      attempts++;
      if (attempts === 2) t.expect(request.system).toContain('请修正回答');
      request.answer = h.ans('', [{ id: 'blocked', name: 'list_dir', arguments: {} }]);
    });
    h.busOn(app, 'session/after-model', 'retry', (review) => { review.retry = '请修正回答'; }, '要求重试');
    h.busOn(app, 'session/before-tool', 'count', () => { tools++; }, '检测误执行');
    session.send('原始提问');
    const result = await session.run();
    t.expect([attempts, tools, result.state]).toEqual([2, 0, 'stopped']);
    t.expect(session.messages.map((m) => m.text)).toEqual(['原始提问']);
    t.expect(session.appendMessages).toHaveLength(0);
  });
});

t.test('授权版本可跨会话续跑，等待人工时中止同批工具，异常回执不重发', async () => {
  const calls: Record<string, unknown>[] = [];
  await h.withJsonServer(({ body }) => {
    calls.push(body);
    return {
      revision: body.action === 'status' ? 'unexpected' : 'v1',
      runId: 'task-42',
      status: body.action === 'start' ? 'waiting_human' : 'completed',
    };
  }, async (baseUrl) => {
    const configYaml = [
      h.DEFAULT_PROBE_YAML,
      `external_flows:\n  - { id: check_docs, revision: v1, description: 核对文档, enabled: true, bot: demo-bot, workspace: default, endpoint: ${baseUrl}/run }`,
    ].join('\n');
    await h.withProbeApp({ prefix: 'xgai-flow-', enableStore: false, configYaml }, async ({ app, tempDir }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      session.写入扩展数据({ key: 'workspaceId', value: 'default' });
      h.onModel(app, 'mock', (req) => {
        t.expect(req.tools.find((item) => item.name === 'external_flow')?.description).toContain('check_docs@v1');
        const args = { flow: 'check_docs@v1', action: 'start', input: { page: 3 } };
        req.answer = h.ans('', [
          { id: 'first', name: 'external_flow', arguments: args },
          { id: 'skipped', name: 'external_flow', arguments: args },
        ]);
      });
      session.send('请核对');
      const row = await session.run();
      t.expect(row.state).toBe('stopped');
      t.expect(row.reply).toContain('task-42');
      t.expect(session.messages.at(-1)?.text).toContain('未执行');
      t.expect(calls).toHaveLength(1);
      t.expect(calls[0].input).toEqual({ page: 3 });
      t.expect(calls[0].requestId).toBe(`${row.id}/first`);

      const next = h.createProbeSession(app, 'demo-bot', 'web');
      next.row.state = 'running';
      const resume = { flow: 'check_docs@v1', action: 'resume', runId: 'task-42' };
      next.写入扩展数据({ key: 'workspaceId', value: 'other' });
      t.expect((await h.execTool(app, next, 'external_flow', resume)).isError).toBe(true);
      next.写入扩展数据({ key: 'workspaceId', value: 'default' });
      t.expect((await h.execTool(app, next, 'external_flow', { ...resume, flow: 'check_docs@v0' })).isError).toBe(true);
      t.expect(calls).toHaveLength(1);
      t.expect((await h.execTool(app, next, 'external_flow', resume)).text).toContain('completed');
      t.expect((await h.execTool(app, next, 'external_flow', { ...resume, action: 'status' })).stop).toContain('未确认');
      t.expect(calls).toHaveLength(3);
      fs.writeFileSync(path.join(tempDir, 'config.yaml'), `${h.DEFAULT_PROBE_YAML}\nexternal_flows: []\n`);
      h.busCall(app, 'resources', 'reloadConfig', []);
      t.expect((await h.execTool(app, next, 'external_flow', resume)).isError).toBe(true);
      t.expect(calls).toHaveLength(3);
      next.row.state = 'done';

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
  });
});

t.test('同名插件挂载失败后，原服务仍可被调用和派发事件', async () => {
  await h.withProbeApp({ prefix: 'xgai-bus-', enableStore: false }, async ({ app }) => {
    const original = h.busCall(app, 'resources', 'listModuleManifests', []).find((item) => item.name === 'sessions');
    if (!original) throw new Error('缺少会话插件');
    const failed = await app.bus.Mount({
      manifest: { ...original, emits: [], exports: [] },
      plugin: () => { throw new Error('演示装配失败'); },
      reason: '检查同名插件回滚',
    }).then(() => false, () => true);
    t.expect(failed).toBe(true);
    h.onReply(app, '离线回答', () => '回滚后正常');
    const session = h.createProbeSession(app, 'demo-bot', 'cli');
    session.send('原服务是否可用');
    t.expect((await session.run()).reply).toBe('回滚后正常');
  });
});

t.test('A1 缺省不挂载渠道，明确关闭时忽略端口和无效飞书配置', async () => {
  for (const disabled of [false, true]) {
    const configYaml = disabled
      ? [h.DEFAULT_PROBE_YAML, 'server: { enabled: false, port: -2 }', 'channels: { feishu: { enabled: false, apps: [{ enabled: true }] } }'].join('\n')
      : h.DEFAULT_PROBE_YAML;
    await h.withProbeApp({
      prefix: 'xgai-disabled-', configYaml,
      extra: disabled ? { feishu: { enabled: true }, webApi: { enabled: true, port: 0 } } : {},
    }, async ({ app }) => {
      const modules = h.busCall(app, 'resources', 'listModuleManifests', []).map((item) => item.name);
      t.expect(modules).not.toContain('ch_feishu');
      t.expect(modules).not.toContain('ch_web_api');
    });
  }
});

t.test('A1 等扩展就绪才监听本机临时端口，启动方法不向其他插件开放', async () => {
  let portDuringSetup: number | undefined;
  await h.withProbeApp({
    prefix: 'xgai-http-',
    configYaml: `${h.DEFAULT_PROBE_YAML}\nserver: { enabled: true, host: 127.0.0.1, port: 0 }`,
    extra: {
      scheduler: { autoStart: false },
      extraPlugins: [(bus) => ({
        manifest: { name: 'setup-test', summary: '读取监听前端口', inject: [], emits: [], listens: [], exports: [] },
        plugin: () => { portDuringSetup = bus.ReadVal({ from: 'setup-test', plugin: 'webApi', key: 'port', reason: '确认尚未监听' }); },
        reason: '测试扩展先于监听加载',
      })],
    },
  }, async ({ app }) => {
    t.expect(portDuringSetup).toBe(0);
    t.expect(h.busRead(app, 'webApi', 'port')).toBeGreaterThan(0);
    const base = h.busRead(app, 'webApi', 'baseUrl');
    const response = await fetch(`${base}/api/health`);
    t.expect(response.ok).toBe(true);
    await response.text();
    const modules = h.busCall(app, 'resources', 'listModuleManifests', []);
    t.expect(modules.find((item) => item.name === 'ch_web_api')?.exports.some((item) => item.name === 'startListening')).toBe(false);
    t.expect(modules.some((item) => item.name === 'ch_feishu')).toBe(false);

    const legacyRes = await fetch(`${base}/api/${'chat'}/events`);
    t.expect(legacyRes.status).toBe(404);
    await legacyRes.text();

    const sock = ioClient(base, { path: '/api/socket.io', reconnection: false, transports: ['polling', 'websocket'] });
    try {
      await new Promise<void>((resolve, reject) => {
        const tm = setTimeout(() => reject(new Error('socket_connect_timeout')), 3000);
        sock.once('connect', () => { clearTimeout(tm); resolve(); });
        sock.once('connect_error', (err) => { clearTimeout(tm); reject(err); });
      });
      const got = new Set<string>();
      const allReady = new Promise<void>((resolve, reject) => {
        const tm = setTimeout(() => reject(new Error(`missing_events:${[...got].join(',')}`)), 3000);
        const mark = (ev: string) => () => {
          got.add(ev);
          if (got.size === 3) { clearTimeout(tm); resolve(); }
        };
        sock.once('settings:ready', mark('settings:ready'));
        sock.once('chat:typing_snapshot', mark('chat:typing_snapshot'));
        sock.once('focus:ready', mark('focus:ready'));
      });
      for (const topic of ['settings', 'chat', 'focus']) sock.emit('sub', topic);
      await allReady;
      t.expect([...got].sort()).toEqual(['chat:typing_snapshot', 'focus:ready', 'settings:ready']);
      await app.close();
    } finally {
      sock.disconnect();
    }
  });
});

t.test('B1 同一秒只合并同权限、同隔离域的消息，关闭 HTTP 也能读取模型档位', async () => {
  const configYaml = h.DEFAULT_PROBE_YAML.replace('models: [m1]', 'models: [m1], model_meta: { m1: { thinking: [low, high, max] } }');
  await h.withProbeApp({ prefix: 'xgai-batch-', configYaml, enableStore: false }, async ({ app }) => {
    h.onReply(app, '离线模型', () => '收到');
    const message = { channel: 'web', botId: 'demo-bot', text: '第一条', scopeKey: 'a:b', mergeKey: 'c' };
    const [auto, review, tail, other] = await Promise.all([
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, executionMode: 'auto' }]),
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, text: '待确认' }]),
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, text: '补充', executionMode: 'approve' }]),
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, scopeKey: 'a', mergeKey: 'b:c' }]),
    ]);
    await Promise.all([auto.turn.runResult, review.turn.runResult, other.turn.runResult]);
    t.expect([auto.count, review.count, tail.count, other.count]).toEqual([1, 2, 2, 1]);
    t.expect(tail.turn.session.row.id).toBe(review.turn.session.row.id);
    t.expect(auto.turn.session.读取扩展数据<string>('executionMode')).toBe('auto');
    t.expect(review.turn.session.读取扩展数据<string>('executionMode')).toBe('approve');
    t.expect(review.turn.session.读取扩展数据<string>('thinkingEffort')).toBe('high');
  });
});

t.test('B2 重复运行共享同一轮，停止后的重跑只执行一次，再次停止可取消重跑', async () => {
  for (const cancel of [true, false]) {
    await h.withProbeApp({ prefix: 'xgai-rerun-', enableStore: false }, async ({ app }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'cli');
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let count = 0;
      h.onReply(app, '等待停止', async () => {
        count++;
        started.resolve();
        await finish.promise;
        return `回答${String(count)}`;
      });
      session.send('第一条');
      const first = session.run();
      await started.promise;
      t.expect(session.run()).toBe(first);
      session.stop('停止');
      session.appendMessage({ content: '第二条' });
      const second = session.run();
      t.expect(session.run()).toBe(second);
      if (cancel) session.stop('撤回重跑');
      finish.resolve();
      const final = await second;
      t.expect([count, final.reply, session.loopRunning]).toEqual([cancel ? 1 : 2, cancel ? '撤回重跑' : '回答2', false]);
      t.expect(session.appendMessages).toHaveLength(0);
    });
  }
});

t.test('Trace 开关、静默与写入异常不改变串行审查、首个模型响应或业务异常', async () => {
  for (const mode of ['on', 'off', 'silent', 'error']) {
    await h.withProbeApp({
      prefix: 'xgai-trace-', enableStore: false,
      extra: { enableLog: mode !== 'off', onLog: () => { if (mode === 'error') throw new Error('记录失败'); } },
    }, async ({ app }) => {
      const calls: string[] = [];
      const session = h.createProbeSession(app, 'demo-bot', 'cli');
      h.busOn(app, 'session/before-model', '第一个', async () => { calls.push('第一'); return '审查完成'; }, '返回说明文字');
      h.onReply(app, '第二个', () => { calls.push('第二'); return '成功'; });
      h.busOn(app, 'session/call-model', '备用', () => { calls.push('不应执行'); return true; }, '模型已答复时不应执行');
      session.send('你好');
      const run = () => session.run();
      const row = await (mode === 'silent' ? app.bus.trace.RunSilent(run) : run());
      t.expect(calls).toEqual(['第一', '第二']);
      t.expect(row.reply).toBe('成功');
      h.onModel(app, '业务失败', () => { throw new Error('审查失败'); });
      const failed = await session.run();
      t.expect(failed.state).toBe('failed');
      t.expect(failed.reply).toContain('审查失败');
    });
  }
});

t.test('父会话等子会话期间，另一个会话插入日志，三份文件互不串写', async () => {
  await h.withProbeApp({ prefix: 'xgai-scope-', enableStore: false, extra: { logDir: undefined } }, async ({ app }) => {
    const trace = app.bus.trace;
    const ids = ['20261214000000000001', '20261214000000000002', '20261214000000000003'];
    const wait = Promise.withResolvers<void>();
    const parent = trace.RunWithScope({
      scopeId: ids[0],
      fn: async () => {
        trace.EmitCustomLine({ line: '父开始' });
        await trace.RunWithScope({
          scopeId: ids[1],
          fn: async () => { trace.EmitCustomLine({ line: '子开始' }); await wait.promise; trace.EmitCustomLine({ line: '子回复' }); },
        });
        trace.EmitCustomLine({ line: '父结束' });
      },
    });
    trace.RunWithScope({ scopeId: ids[2], fn: () => trace.EmitCustomLine({ line: '网页消息' }) });
    wait.resolve();
    await parent;
    const logs = ids.map((id) => fs.readFileSync(trace.sessions.getSessionLogPath(id), 'utf8').trim());
    t.expect(logs).toEqual(['父开始\n父结束', '子开始\n子回复', '网页消息']);
  });
});
