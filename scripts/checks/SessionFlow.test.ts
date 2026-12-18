/**
 * 独立流程回归。仅使用本机临时 HTTP 桩、模拟模型和临时数据目录，不连接真实服务。
 */
import './Acp.test.ts';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as t from 'bun:test';
import { io as ioClient } from 'socket.io-client';
import { finalizeSyntheticSession, Session, 恢复会话 } from '../../src/flow/B2_Session.ts';
import { 创建并等待工作子会话 } from '../../src/flow/C1_WorkSession.ts';
import { appendMessage, executeHttpTool, stopSession } from '../../src/flow/D1_Http.ts';
import { runCliMessage } from '../../src/flow/D5_Cli.ts';
import { decideTopicSessionRoute, ensureAutoChecklistForTopic } from '../../src/flow/B1_TopicRouter.ts';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as topicPrompt from '../../src/plugins/bots/TopicPrompt.ts';
import * as httpCore from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as boardUtils from '../../src/utils/BoardAndRoomUtils.ts';
import * as fileOps from '../../src/plugins/builtin-tools/FileAndCmdOps.ts';
import * as memorySync from '../../src/utils/VgrMemorySync.ts';
import * as modelCapabilities from '../../src/utils/ModelCapabilities.ts';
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
      `external_flows:\n  - { id: check_docs, revision: v1, description: 核对文档, enabled: true, `
        + `bot: demo-bot, workspace: default, endpoint: ${baseUrl}/run }`,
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
      const external_flowResult = await h.execTool(app, next, 'external_flow', resume);
      t.expect(external_flowResult.isError).toBe(true);
      next.写入扩展数据({ key: 'workspaceId', value: 'default' });
      const external_flowResult2 = await h.execTool(app, next, 'external_flow', { ...resume, flow: 'check_docs@v0' });
      t.expect(external_flowResult2.isError).toBe(true);
      t.expect(calls).toHaveLength(1);
      const external_flowResult3 = await h.execTool(app, next, 'external_flow', resume);
      t.expect(external_flowResult3.text).toContain('completed');
      const external_flowResult4 = await h.execTool(app, next, 'external_flow', { ...resume, action: 'status' });
      t.expect(external_flowResult4.stop).toContain('未确认');
      t.expect(calls).toHaveLength(3);
      fs.writeFileSync(path.join(tempDir, 'config.yaml'), `${h.DEFAULT_PROBE_YAML}\nexternal_flows: []\n`);
      h.busCall(app, 'resources', 'reloadConfig', []);
      const external_flowResult5 = await h.execTool(app, next, 'external_flow', resume);
      t.expect(external_flowResult5.isError).toBe(true);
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
    const runResult2 = await session.run();
    t.expect(runResult2.reply).toBe('回滚后正常');
  });
});

t.test('A1 缺省不挂载渠道，明确关闭时忽略端口和无效飞书配置', async () => {
  for (const disabled of [false, true]) {
    let configYaml;
    if (disabled) {
      configYaml = [h.DEFAULT_PROBE_YAML, 'server: { enabled: false, port: -2 }',
        'channels: { feishu: { enabled: false, apps: [{ enabled: true }] } }'].join('\n');
    } else {
      configYaml = h.DEFAULT_PROBE_YAML;
    }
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
        plugin: () => { portDuringSetup = bus.ReadVal({ from: 'setup-test', plugin: 'webApi',
          key: 'port', reason: '确认尚未监听' }); },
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
    t.expect(modules.find((item) => item.name === 'ch_web_api')?.exports.some((item) =>
      item.name === 'startListening')).toBe(false);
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
  const configYaml = h.DEFAULT_PROBE_YAML.replace('models: [m1]',
    'models: [m1], model_meta: { m1: { thinking: [low, high, max] } }');
  await h.withProbeApp({ prefix: 'xgai-batch-', configYaml, enableStore: false }, async ({ app }) => {
    h.onReply(app, '离线模型', () => '收到');
    const message = { channel: 'web', botId: 'demo-bot', text: '第一条', scopeKey: 'a:b', mergeKey: 'c' };
    const metadata = {
      agyConversationId: 'fake', agyProviderId: 'demo', agyLocalSessionId: 'foreign', agyProviderBindings: {},
    };
    const [auto, review, tail, other] = await Promise.all([
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, executionMode: 'auto', metadata }]),
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, text: '待确认' }]),
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, text: '补充', executionMode: 'approve' }]),
      h.busCall(app, 'bots', 'receiveMessage', [{ ...message, scopeKey: 'a', mergeKey: 'b:c' }]),
    ]);
    await Promise.all([auto.turn.runResult, review.turn.runResult, other.turn.runResult]);
    t.expect([auto.count, review.count, tail.count, other.count]).toEqual([1, 2, 2, 1]);
    for (const key of Object.keys(metadata)) t.expect(auto.turn.session.row.meta[key]).toBeUndefined();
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
      const expected = cancel ? [1, '撤回重跑', false] : [2, '回答2', false];
      t.expect([count, final.reply, session.loopRunning]).toEqual(expected);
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
          fn: async () => { trace.EmitCustomLine({ line: '子开始' }); await wait.promise; trace.EmitCustomLine({
            line: '子回复' }); },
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

t.test('B1_TopicRouter 关键词跨会话命中历史主题且显式新开意图必开新话题', async () => {
  await h.withProbeApp({ prefix: 'xgai-topic-router-', enableStore: false }, async ({ app }) => {
    const now = Date.now();
    const s1 = h.busCall(app, 'sessions', 'create', [{
      kind: 'front',
      model: 'demo/m1',
      originBotId: 'demo-bot',
      currentBotId: 'demo-bot',
      meta: {
        botId: 'demo-bot', workspace: 'default', workspaceId: 'default', channel: 'web',
        sender: 'user', executionMode: 'approve', isOwner: false, title: 'Google邮箱转发配置',
      },
      seed: {
        state: 'done',
        title: 'Google邮箱转发配置',
        reply: '已开启 Gmail 自动转发到 163 邮箱并说明白名单规则',
        messages: [
          { role: 'user', text: '帮我把 Gmail 邮件自动转发到 163 邮箱', timestamp: now - 7_200_000 },
          { role: 'assistant', text: '已开启转发，记得去 163 加白名单', timestamp: now - 7_190_000 },
        ],
      },
    }]);
    h.busCall(app, 'sessions', 'create', [{
      kind: 'front',
      model: 'demo/m1',
      originBotId: 'demo-bot',
      currentBotId: 'demo-bot',
      meta: {
        botId: 'demo-bot', workspace: 'default', workspaceId: 'default', channel: 'web',
        sender: 'user', executionMode: 'approve', isOwner: false, title: '前端样式排版调整',
      },
      seed: {
        state: 'done',
        title: '前端样式排版调整',
        reply: '已完成卡片边距与字体大小优化',
        messages: [
          { role: 'user', text: '帮我调一下网页卡片的 CSS 边距和阴影', timestamp: now - 3_600_000 },
          { role: 'assistant', text: '已经调好卡片样式', timestamp: now - 3_590_000 },
        ],
      },
    }]);

    const target = {
      channel: 'web', botId: 'demo-bot', workspace: 'default', scopeKey: '',
      sender: 'user', model: 'demo/m1', executionMode: 'approve' as const, isOwner: false, sessionAudience: '',
    };
    const hitOld = await decideTopicSessionRoute({
      bus: app.bus, target, rawConfig: {}, incomingText: '继续排查 163 邮箱收不到 Gmail 转发信和白名单设置',
    });
    t.expect(hitOld.mode).toBe('append_topic');
    t.expect(hitOld.targetSessionId).toBe(s1.row.id);
    t.expect(hitOld.candidatesCount).toBe(2);

    const explicitNew = await decideTopicSessionRoute({
      bus: app.bus, target, rawConfig: {}, incomingText: '新开话题：制定下周项目里程碑计划',
    });
    t.expect(explicitNew.mode).toBe('new_topic');
    t.expect(explicitNew.targetSessionId).toBe('');
    t.expect(explicitNew.reason).toContain('明确要求开启新话题');

    const staleNew = await decideTopicSessionRoute({
      bus: app.bus, target, rawConfig: {}, incomingText: '明天上海天气如何需要带伞吗',
    });
    t.expect(staleNew.mode).toBe('new_topic');
  });
});

t.test('标题 8/10 字裁剪、dispatcher 防递归、V100 思考档位透传与 400 降级', async () => {
  const s8 = boardUtils.shortenFocusTitle('玄圭画布八字标题');
  t.expect(s8.overflowed).toBe(false);
  t.expect(s8.shortTitle).toBe('玄圭画布八字标题');
  t.expect(boardUtils.shortenFocusTitle('A.B.C.D.E.F.G.H.I').shortTitle).toBe('A.B.C.D.E.F.G.H');
  const s9 = boardUtils.shortenFocusTitle('玄圭画布超长九字标');
  t.expect(s9.overflowed).toBe(true);
  t.expect(s9.shortTitle).toBe('玄圭画布超长九字');

  t.expect(boardUtils.clampTopicTitleNoPunct('分配·排查系统崩溃日志与核心异常原因！', 10)).toBe('分配·排查系统崩溃日志');
  t.expect(boardUtils.clampTopicTitleNoPunct('《你好，世界！测试标题裁剪验证》', 10)).toBe('你好，世界！测试标题裁剪');

  // V100 本地模型默认思考档位 + completeSimple 透传 chat_template_kwargs 与 400 剥离降级
  const receivedBodies: Record<string, unknown>[] = [];
  let attempt = 0;
  await h.withLocalServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'qwen3-32b' }] }));
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      receivedBodies.push(parsed);
      attempt += 1;
      if (attempt === 1) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
          error: 'unknown field chat_template_kwargs' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(h.openAiReply('V100 ok')));
    });
  }, async (baseUrl) => {
    const v100Yaml = [
      'providers:',
      `  v100_local: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: local, models: [qwen3-32b] }`,
      'bots:',
      '  - { id: assistant, name: 玄圭助手, model: v100_local/qwen3-32b, workspace: default }',
    ].join('\n');
    await h.withProbeApp({ prefix: 'xgai-v100-think-', configYaml: v100Yaml, enableStore: false }, async ({ app }) => {
      const cfg = app.bus.ReadVal({ from: 'check', plugin: 'resources', key: 'config', reason: '验证 V100 模型目录' });
      const catalog = await modelCapabilities.buildSanitizedModelCatalog({ config: cfg });
      t.expect(catalog[0]?.reasoningLevels).toEqual(['none', 'low', 'medium', 'high']);

      const out = await h.busCall(app, 'model', 'completeSimple', [{
        model: 'v100_local/qwen3-32b',
        systemPrompt: '你是助手',
        userPrompt: '测试思考档位',
        thinkingEffort: 'low',
      }]);
      t.expect(out).toBe('V100 ok');
      t.expect(receivedBodies).toHaveLength(2);
      t.expect(receivedBodies[0]?.reasoning_effort).toBe('low');
      t.expect(receivedBodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: true });
      t.expect(receivedBodies[1]?.reasoning_effort).toBeUndefined();
      t.expect(receivedBodies[1]?.chat_template_kwargs).toBeUndefined();
    });
  });

  // dispatcher 防递归：sessionRole='dispatcher' 绝不被 collectTopicCandidates 选中
  await h.withProbeApp({ prefix: 'xgai-disp-guard-', enableStore: false }, async ({ app }) => {
    h.busCall(app, 'sessions', 'create', [{
      kind: 'front', model: 'demo/m1', originBotId: 'demo-bot', currentBotId: 'demo-bot',
      meta: {
        sessionRole: 'dispatcher', botId: 'demo-bot', workspace: 'default', workspaceId: 'default',
        channel: 'web', sender: 'user', executionMode: 'approve', isOwner: false, title: '分配·支付异常排查',
      },
      seed: { state: 'done', title: '分配·支付异常排查', reply: '分配结论：支付异常排查' },
    }]);
    const target = {
      channel: 'web', botId: 'demo-bot', workspace: 'default', scopeKey: '',
      sender: 'user', model: 'demo/m1', executionMode: 'approve' as const, isOwner: false, sessionAudience: '',
    };
    const dec = await decideTopicSessionRoute({
      bus: app.bus, target, rawConfig: {}, incomingText: '继续排查支付异常日志',
    });
    t.expect(dec.mode).toBe('new_topic');
    t.expect(dec.candidatesCount).toBe(0);
  });
});

t.test('共享契约、可审计分配对话、?token= 鉴权脱敏与 /api/ext/* 外部 AI 网关', async () => {
  const mainTok = 'xgai-main-secret-2026';
  const workerTok = 'xgai-worker-secret-2026';
  const capturedLogs: string[] = [];
  const cfgYaml = [
    'server:',
    `  token: ${mainTok}`,
    `  worker_token: ${workerTok}`,
    'decision:',
    '  fast_model: demo/m1',
    'providers:',
    '  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1, m2] }',
    'bots:',
    '  - { id: assistant, name: 玄圭主助手, model: demo/m1, workspace: default }',
    '  - { id: helper, name: 辅助助手, model: demo/m1, workspace: default }',
  ].join('\n');

  await h.withTempDir('xgai-ext-gw-', async (tempDir) => {
    const cfgPath = path.join(tempDir, 'config.yaml');
    fs.writeFileSync(cfgPath, `${cfgYaml}\n`, 'utf8');
    await h.withApp(tempDir, {
      withWeb: true,
      extra: { configPath: cfgPath, configYaml: undefined, onLog: (line) => capturedLogs.push(line) },
    }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx), mainTok);
    h.onReply(app, '测试回复', () => '已完成数据库迁移方案整理');

    // 1. GET /api/bots 仅首要默认入口 isDefaultDriver=true
    const botsRes = await api.get('/api/bots');
    const bots = h.toObjList(botsRes.body.bots);
    t.expect(bots.find((b) => b.id === 'assistant')?.isDefaultDriver).toBe(true);
    t.expect(bots.find((b) => b.id === 'helper')?.isDefaultDriver).toBe(false);

    // 2. GET /api/settings 与 PATCH /api/settings/general 写入 decision.dispatcher_* 并热重载
    const set1 = await api.get('/api/settings');
    t.expect(h.obj(set1.body.general).dispatcherModel).toBe('demo/m1');
    t.expect(h.obj(set1.body.general).dispatcherThinkingEffort).toBe('low');
    const patchGen = await api.patch('/api/settings/general', {
      dispatcherModel: 'demo/m2',
      dispatcherThinkingEffort: 'medium',
    });
    t.expect(patchGen.status).toBe(200);
    t.expect(h.obj(patchGen.body.general).dispatcherModel).toBe('demo/m2');
    t.expect(h.obj(patchGen.body.general).dispatcherThinkingEffort).toBe('medium');
    const diskYaml = fs.readFileSync(path.join(tempDir, 'config.yaml'), 'utf8');
    t.expect(diskYaml).toContain('dispatcher_model: demo/m2');
    t.expect(diskYaml).toContain('dispatcher_thinking_effort: medium');

    // 3. 发送对话消息 -> 落盘真实可查分配对话 + 自动清单 + 透传字段
    const outcome = await h.busCall(app, 'bots', 'receiveMessage', [{
      channel: 'web', botId: 'assistant', text: '帮我规划玄圭数据库分表迁移方案',
    }]);
    await outcome.turn.runResult;
    const topicSid = outcome.turn.session.row.id;
    const dispSid = outcome.turn.session.读取扩展数据<string>('dispatcherSessionId') ?? '';
    t.expect(/^\d{20}$/u.test(dispSid)).toBe(true);
    const dispDetail = await api.get(`/api/sessions/${dispSid}`);
    t.expect(dispDetail.status).toBe(200);
    const dispSess = h.obj(dispDetail.body.session);
    t.expect(dispSess.sessionRole).toBe('dispatcher');
    t.expect(dispSess.dispatcherTargetSessionId).toBe(topicSid);
    t.expect(Array.isArray(dispSess.transcript) && dispSess.transcript.length === 2).toBe(true);

    const [msgRes, mapRes, listRes] = await Promise.all([
      api.get('/api/bots/assistant/messages'),
      api.get('/api/workspaces/default/map'),
      api.get('/api/sessions'),
    ]);
    const botMsgs = h.toObjList(msgRes.body.messages);
    t.expect(botMsgs.some((m) => m.sessionId === topicSid && m.dispatcherSessionId === dispSid)).toBe(true);
    t.expect(botMsgs.every((m) => m.sessionId !== dispSid)).toBe(true);
    const mapNodes = h.toObjList(mapRes.body.nodes);
    t.expect(mapNodes.some((n) => n.id === dispSid && n.sessionRole === 'dispatcher' &&
      n.dispatcherTargetSessionId === topicSid)).toBe(true);
    t.expect(mapNodes.some((n) => n.id === topicSid && n.dispatcherSessionId === dispSid)).toBe(true);
    const sessList = h.toObjList(listRes.body.sessions);
    t.expect(sessList.some((s) => s.id === dispSid && s.sessionRole === 'dispatcher')).toBe(true);

    // 4. ?token= 鉴权（mainToken & workerToken）+ 常数时间比对 + 日志脱敏
    t.expect(httpCore.safeTokenMatch(mainTok, mainTok)).toBe(true);
    t.expect(httpCore.safeTokenMatch(mainTok, 'wrong')).toBe(false);
    const [ovUnauth, ovBad, ovMain, ovWorker] = await Promise.all([
      api.remote('GET', '/api/ext/overview'),
      api.remote('GET', '/api/ext/overview?token=bad-token'),
      api.remote('GET', `/api/ext/overview?token=${mainTok}`),
      api.remote('GET', `/api/ext/overview?token=${workerTok}`),
    ]);
    t.expect(ovUnauth.status).toBe(401);
    t.expect(ovBad.status).toBe(401);
    t.expect(ovMain.status).toBe(200);
    t.expect(ovWorker.status).toBe(200);
    t.expect(ovMain.body.ok).toBe(true);
    t.expect(h.toObjList(ovMain.body.dispatcherLogs).some((d) => d.id === dispSid)).toBe(true);
    t.expect(Number(ovMain.body.toolsCount)).toBe(40);
    t.expect(capturedLogs.some((l) => l.includes('/api/ext/overview?token=***'))).toBe(true);
    t.expect(capturedLogs.some((l) => l.includes(mainTok) || l.includes(workerTok))).toBe(false);

    // 5. POST /api/ext/push 一站式回写消息 + 创建清单 + 聚焦画布卡片与轮次快照 + GET /api/ext/pull
    const pushRes = await api.remote('POST', `/api/ext/push?token=${workerTok}`, false, {
      botId: 'assistant',
      role: 'assistant',
      text: '外部持续 AI 已完成第一阶段巡检',
      checklist: { title: '外置巡检收口', content: '确认日志与画布同步', tags: ['ext-ai'] },
      focusCards: [{ title: '外置巡检卡片', summary: '外部持续 AI 推送卡片', subtasks: [{ title: '核对接口状态', done: true }] }],
      turnSnapshot: { sessionId: topicSid, label: '外部巡检快照' },
    });
    t.expect(pushRes.status).toBe(200);
    const pushBody = h.obj(pushRes.body.results);
    t.expect(h.field(h.obj(pushBody.message), 'messageId').length).toBeGreaterThan(0);
    t.expect(h.toObjList(pushBody.checklists).length).toBe(1);
    t.expect(pushBody.turnSnapshotRecorded).toBe(true);

    const pullRes = await api.remote('GET', `/api/ext/pull?botId=assistant&token=${workerTok}`);
    t.expect(pullRes.status).toBe(200);
    t.expect(h.toObjList(h.obj(pullRes.body.focusBoard).activeCards).some((c) => c.title === '外置巡检卡片')).toBe(true);
    t.expect(h.toObjList(pullRes.body.todoChecklists).some((c) => c.title === '外置巡检收口')).toBe(true);
    });
  });
});


t.test('重启后从大量分配审计中找到原话题并恢复真实消息', async () => {
  await h.withTempDir('xgai-cold-', async (dir) => {
    const target = {
      channel: 'web', botId: 'demo-bot', workspace: 'default', scopeKey: '',
      sender: 'user', model: 'demo/m1', executionMode: 'approve' as const, isOwner: false, sessionAudience: '',
    };
    const originalId = await h.withApp(dir, { enableStore: true }, ({ app }) => {
      let id = '';
      for (let i = 0; i <= 32; i++) {
        const sessionRole = i === 0 ? 'front' : 'dispatcher';
        const session = h.busCall(app, 'sessions', 'create', [{
          kind: 'front', model: target.model, originBotId: target.botId, currentBotId: target.botId,
          meta: { ...target, workspaceId: 'default', title: '邮件转发', sessionRole },
        }]);
        if (i === 0) id = session.row.id;
        finalizeSyntheticSession({ session, userText: '转发邮件', assistantText: '已配置邮件规则' });
      }
      return Promise.resolve(id);
    });
    await h.withApp(dir, { enableStore: true }, async ({ app }) => {
      const chats = await h.busCall(app, 'sessionStore', 'listBotMessages', [{ botId: target.botId }]);
      t.expect(chats.map((msg) => msg.sessionId)).toEqual([originalId, originalId]);
      const hit = await decideTopicSessionRoute({ bus: app.bus, target, rawConfig: {}, incomingText: '继续转发邮件' });
      t.expect([hit.candidatesCount, hit.targetSessionId]).toEqual([1, originalId]);
      h.onReply(app, '离线回复', () => '继续配置');
      const next = await h.busCall(app, 'bots', 'receiveMessage', [{
        channel: 'web', botId: target.botId, sender: target.sender, text: '继续转发邮件',
      }]);
      await next.turn.runResult;
      t.expect(next.turn.session.row.id).toBe(originalId);
      t.expect(next.turn.session.messages.map((m) => m.text)).toContain('已配置邮件规则');
    });
  });
}, 12000);


t.test('同题跨批排队，显式新题独立执行，停止命令绕过队列', async () => {
  await h.withProbeApp({ prefix: 'xgai-queue-', enableStore: false }, async ({ app }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    h.onReply(app, '离线慢任务', async () => {
      calls++;
      if (calls === 1) await held;
      return '收到';
    });
    const send = (text: string) => h.busCall(app, 'bots', 'receiveMessage', [{
      channel: 'web', botId: 'demo-bot', text,
    }]);
    const first = await send('检查邮件转发规则');
    try {
      const same = await send('继续检查邮件转发规则');
      t.expect(same.turn.runResult).toBe(first.turn.runResult);
      t.expect(same.turn.session.appendMessages).toHaveLength(1);
      const other = await send('新开话题：设计院子');
      t.expect(other.turn.session.row.id).not.toBe(first.turn.session.row.id);
      await other.turn.runResult;
      const stopped = await send('停止刚才的慢任务');
      t.expect(stopped.turn.control).toBe(true);
      t.expect(stopped.turn.session.row.id).toBe(first.turn.session.row.id);
    } finally {
      release();
      await first.turn.runResult;
    }
  });
}, 12000);


t.test('随听读取设置不创建任务，同日并发归档按记录编号去重', async () => {
  await h.withProbeApp({ prefix: 'xgai-ear-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const before = await api.get('/api/ear/pairings');
    t.expect(before.body.scannerJob).toBeNull();
    const code = 'ear-test';
    const saved = await api.put('/api/ear/pairings', { items: [{ code }] });
    t.expect(saved.status).toBe(200);
    const timestampMs = Date.now();
    const sends = ['one', 'two', 'one'].map((uid) => api.post('/api/ear/ingest', {
      code, transcripts: [{ uid, timestampMs, text: uid }],
    }));
    const results = await Promise.all(sends);
    t.expect(results.map((res) => res.body.acceptedTranscripts).sort()).toEqual([0, 1, 1]);
    const after = await api.get('/api/ear/pairings');
    t.expect(h.toObjList(after.body.items)[0].receivedTextCount).toBe(2);
  });
});


t.test('飞书投递失败时中继与外部回写都返回失败，不写已回复时间', async () => {
  await h.withProbeApp({ prefix: 'xgai-delivery-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    for (const url of ['/api/relay/reply', '/api/ext/push']) {
      const inbox = await api.post('/api/relay/inbox', { botId: 'demo-bot', text: '等待投递', workerId: 'demo' });
      const id = Number(h.obj(inbox.body.item).id);
      t.expect(id).toBeGreaterThan(0);
      const result = await api.post(url, { id, replyId: id, text: '离线回复', channels: ['feishu'] });
      t.expect(result.status).toBe(502);
      const [row] = h.busCall(app, 'store', 'queryAll', [{
        sql: 'SELECT state,replied_at FROM relay_messages WHERE id = ?', params: [id],
      }]);
      t.expect([row.state, row.replied_at]).toEqual(['failed', 0]);
    }
  });
});


t.test('话题分类通过轻量模型请求，新题无需显式指令也能与原会话并行', async () => {
  const requests: Record<string, unknown>[] = [];
  await h.withJsonServer(({ body }) => {
    requests.push(body);
    return h.openAiReply(JSON.stringify({ action: 'new', topicTitle: '庭院布置' }));
  }, async (baseUrl) => {
    const configYaml = h.DEFAULT_PROBE_YAML.replace('http://127.0.0.1:9', baseUrl)
      + '\ndecision: { dispatcher_model: demo/m1 }';
    await h.withProbeApp({ prefix: 'xgai-classify-', enableStore: false, configYaml }, async ({ app }) => {
      const held = Promise.withResolvers<void>();
      let calls = 0;
      h.onReply(app, '离线主模型', async () => {
        if (++calls === 1) await held.promise;
        return '完成';
      });
      const send = (text: string) => h.busCall(app, 'bots', 'receiveMessage', [{
        botId: 'demo-bot', channel: 'web', text,
      }]);
      const first = await send('核对差旅报销');
      try {
        const second = await send('帮我重新设计院子');
        t.expect(second.turn.session.row.id).not.toBe(first.turn.session.row.id);
        await second.turn.runResult;
        t.expect(first.turn.session.loopRunning).toBe(true);
        t.expect(requests.some((body) => body.max_tokens === 220 && body.temperature === 0)).toBe(true);
      } finally {
        held.resolve();
        await first.turn.runResult;
      }
    });
  });
}, 12000);


t.test('工作子会话保留访客隔离，创建中取消不会发送首条消息', async () => {
  await h.withProbeApp({ prefix: 'xgai-owner-' }, async ({ app, tempDir }) => {
    const memory = path.join(tempDir, 'memory', 'master');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'INDEX.md'), '主人专属测试记忆');
    const session = h.createProbeSession(app, 'demo-bot', 'feishu');
    const isolation = { isOwner: false, sessionAudience: 'guest', scopeKey: 'group-one' };
    Object.assign(session.row.meta, isolation, { agyConversationId: 'parent-only' });
    let called = 0;
    let prompt = '';
    h.onReply(app, '访客记忆隔离', (req) => {
      called++;
      prompt = req.system.join('\n');
      return '已完成';
    });
    const launch = (signal: AbortSignal) => 创建并等待工作子会话({
      bus: app.bus, input: {
        session, callId: 'child', signal, args: { task: '复核访客资料', title: '核实访客记忆隔离' },
      },
    });
    await launch(new AbortController().signal);
    const rows = () => h.busCall(app, 'sessions', 'list', []).filter((row) => row.kind === 'work');
    const child = rows()[0];
    t.expect(child.meta).toMatchObject({ ...isolation, executionMode: 'approve' });
    t.expect(child.meta.agyConversationId).toBeUndefined();
    t.expect(called).toBe(1);
    t.expect(prompt).not.toContain('主人专属测试记忆');

    const stop = new AbortController();
    const cancelled = launch(stop.signal);
    stop.abort();
    await assert.rejects(cancelled, /父会话已停止/u);
    const other = rows().find((row) => row.id !== child.id);
    t.expect(other?.state).toBe('stopped');
    t.expect(h.getProbeSession(app, other?.id ?? '')?.messages).toHaveLength(0);
    t.expect(called).toBe(1);
  });
});


t.test('停止命令清除本作用域合并窗口，HTTP 二次停止取消已预约重跑', async () => {
  await h.withProbeApp({ prefix: 'xgai-stops-', enableStore: false }, async ({ app }) => {
    const held = Promise.withResolvers<void>();
    let calls = 0;
    h.onReply(app, '保持停止窗口', async () => {
      calls++;
      await held.promise;
      return '已收尾';
    });
    const send = (text: string) => h.busCall(app, 'bots', 'receiveMessage', [{
      channel: 'web', botId: 'demo-bot', sender: 'speaker', text,
    }]);
    const first = await send('处理任务');
    const { session } = first.turn;
    try {
      const pending = Promise.allSettled([send('第一条追问'), send('第二条追问')]);
      const stop = await send('停止');
      t.expect(stop.turn.control).toBe(true);
      const outcomes = await pending;
      t.expect(outcomes.map((entry) => entry.status)).toEqual(['rejected', 'rejected']);
      session.appendMessage({ content: '恢复任务' });
      const restart = session.run();
      t.expect(session.hasActiveOrPendingRun).toBe(true);
      const second = stopSession({ bus: app.bus, sessionId: session.row.id });
      t.expect(second.stopped).toBe(true);
      held.resolve();
      await restart;
      t.expect(session.hasActiveOrPendingRun).toBe(false);
      t.expect(calls).toBe(1);
      t.expect(session.messages.map((entry) => entry.text)).not.toContain('第一条追问');
    } finally {
      held.resolve();
      await first.turn.runResult;
    }
  });
});


t.test('HTTP 工具与真实运行并发时保留停止状态，续聊配置只在下一模型步生效', async () => {
  await h.withProbeApp({ prefix: 'xgai-http-tool-', enableStore: false }, async ({ app }) => {
    const session = h.createProbeSession(app, 'demo-bot', 'web');
    const sessionId = session.row.id;
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const toolHeld = Promise.withResolvers<void>();
    const toolStarted = Promise.withResolvers<void>();
    const modes: unknown[] = [];
    h.onReply(app, '暂停首步', async (req) => {
      modes.push([req.model, req.session.row.currentBotId, req.session.row.meta.executionMode]);
      started.resolve();
      await held.promise;
      return '完成';
    });
    h.busOn(app, 'session/before-tool', '拖延独立工具', async (gate) => {
      toolStarted.resolve();
      await toolHeld.promise;
      gate.deny = '离线拦截';
    }, '控制独立工具完成时序');
    const tool = executeHttpTool({
      bus: app.bus, botId: 'demo-bot', sessionId, toolName: 'list_dir', args: {}, signal: new AbortController().signal,
    });
    await toolStarted.promise;
    t.expect(session.row.state).toBe('idle');
    session.写入扩展数据({ key: 'executionMode', value: 'auto' });
    session.send('旧模型问题');
    const active = session.run();
    await started.promise;
    try {
      await appendMessage({
        bus: app.bus, sessionId, content: '切换后处理', executionMode: 'approve',
        requestedBotId: 'bare-bot', requestedModel: 'demo/m2',
      });
      t.expect(session.row.meta.executionMode).toBe('auto');
      t.expect(session.row.model).toBe('demo/m1');
      held.resolve();
      await active;
      t.expect(modes).toEqual([['demo/m1', 'demo-bot', 'auto'], ['demo/m2', 'bare-bot', 'approve']]);
      session.stop('主动停止');
    } finally {
      held.resolve();
      toolHeld.resolve();
      await tool;
    }
    t.expect(session.row.state).toBe('stopped');
  });
});


t.test('会话删除等收尾并拒绝迟到写入与外置消息，单会话写入异常相互隔离', async () => {
  await h.withProbeApp({ prefix: 'xgai-delete-' }, async ({ app }) => {
    const session = h.createProbeSession(app, 'demo-bot', 'web');
    const sid = session.row.id;
    const start = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    h.onReply(app, '保持收尾窗口', async () => {
      start.resolve();
      await held.promise;
      return '迟到的回复';
    });
    session.send('即将删除');
    const running = session.run();
    await start.promise;
    const deletion = h.busCall(app, 'sessionStore', 'deleteSession', [{ sessionId: sid, purgeVgr: false }]);
    held.resolve();
    await Promise.all([deletion, running]);
    if (!(session instanceof Session)) throw new Error('预期完整会话实例');
    session.writeHistory({ role: 'toolResult', text: '迟到的工具结果', timestamp: Date.now() });
    session.changeState('done');
    const late = h.busCall(app, 'sessionStore', 'recordExternalMessage', [{
      sessionId: sid, botId: 'demo-bot', channel: 'web', role: 'assistant', text: '迟到的外置消息',
    }]);
    await assert.rejects(late, /会话已删除/u);
    const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: sid }]);
    t.expect(detail).toBeUndefined();
    t.expect(h.getProbeSession(app, sid)).toBeUndefined();

    const broken = h.createProbeSession(app, 'demo-bot', 'web');
    const other = h.createProbeSession(app, 'demo-bot', 'web');
    broken.写入扩展数据({ key: 'cyclic', value: broken.row.meta });
    broken.send('循环引用无法序列化');
    other.send('正常落盘');
    await h.busCall(app, 'sessionStore', 'flushSnapshot', [other.row.id]);
    const failed = h.busCall(app, 'sessionStore', 'flushSnapshot', [broken.row.id]);
    await assert.rejects(failed);
    delete broken.row.meta.cyclic;
  });
});


t.test('五百条分页不截断内部冷恢复，同会话并发恢复只生成一个实例', async () => {
  await h.withTempDir('xgai-full-', async (dir) => {
    const sid = await h.withApp(dir, {}, async ({ app }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      for (let i = 0; i < 502; i++) session.send('历史' + String(i));
      const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: session.row.id }]);
      t.expect(detail?.transcript).toHaveLength(500);
      return session.row.id;
    });
    await h.withApp(dir, {}, async ({ app }) => {
      const [first, second] = await Promise.all([
        恢复会话({ bus: app.bus, from: 'bots', sessionId: sid }),
        恢复会话({ bus: app.bus, from: 'ch_web_api', sessionId: sid }),
      ]);
      if (!first.ok || !second.ok) throw new Error('恢复失败');
      t.expect(first.session).toBe(second.session);
      t.expect(first.session.messages).toHaveLength(502);
      t.expect(first.session.messages[0].text).toBe('历史0');
    });
  });
}, 15000);


t.test('定时任务手动触发防重入，清单拒绝多跳循环', async () => {
  await h.withProbeApp({ prefix: 'xgai-tree-', extra: { scheduler: { autoStart: false } } }, async ({ app }) => {
    const held = Promise.withResolvers<void>();
    h.onReply(app, '保持任务在途', async () => {
      await held.promise;
      return '完成';
    });
    const job = h.busCall(app, 'scheduler', 'createJob', [{
      name: '离线测试', intervalMinutes: 5, prompt: '记录进度', botId: 'demo-bot',
    }]);
    const first = h.busCall(app, 'scheduler', 'triggerJobNow', [job.id]);
    try {
      t.expect(() => h.busCall(app, 'scheduler', 'triggerJobNow', [job.id])).toThrow('正在运行');
      t.expect(h.busCall(app, 'scheduler', 'getJob', [job.id])?.lastSessionId).toBe(first.sessionId);
    } finally {
      held.resolve();
      await h.getProbeSession(app, first.sessionId)?.waitSettled();
    }
    const add = (title: string, parentId?: string) => h.busCall(app, 'checklist', 'createItem', [{ title, parentId }]);
    const root = add('根任务');
    const middle = add('中间任务', root.id);
    const leaf = add('末级任务', middle.id);
    t.expect(() => h.busCall(app, 'checklist', 'updateItem', [{ id: root.id, parentId: leaf.id }])).toThrow('循环');
  });
});


t.test('独立 CLI 共用临时库不停止主服务中的运行会话', async () => {
  await h.withJsonServer(() => h.openAiReply('离线完成'), async (baseUrl) => {
    await h.withProbeApp({ prefix: 'xgai-cli-' }, async ({ app, tempDir }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      session.标记运行中();
      await h.busCall(app, 'sessionStore', 'flushSnapshot', [session.row.id]);
      const configPath = path.join(tempDir, 'cli-probe.yaml');
      const yaml = h.DEFAULT_PROBE_YAML.replace('http://127.0.0.1:9', baseUrl);
      fs.writeFileSync(configPath, yaml + '\nvoice_asr: { enabled: false }\n');
      const original = console.log;
      let exit;
      try {
        console.log = () => {};
        exit = await runCliMessage({ options: { dataDir: tempDir, configPath, message: '离线问答' }, argv: [] });
      } finally {
        console.log = original;
      }
      t.expect(exit).toBe(0);
      const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: session.row.id }]);
      t.expect(detail?.state).toBe('running');
    });
  });
});


t.test('路由模型等待中停止旧批次，显式新话题可以越过同一作用域的路由锁', async () => {
  const classify = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await h.withJsonServer(async ({ body }) => {
    if (body.max_tokens === 220) {
      classify.resolve();
      await answer.promise;
    }
    return h.openAiReply(JSON.stringify({ action: 'new', topicTitle: '临时任务' }));
  }, async (baseUrl) => {
    const configYaml = h.DEFAULT_PROBE_YAML.replace('http://127.0.0.1:9', baseUrl)
      + '\ndecision: { dispatcher_model: demo/m1 }';
    await h.withProbeApp({ prefix: 'xgai-route-stop-', enableStore: false, configYaml }, async ({ app }) => {
      let calls = 0;
      h.onReply(app, '保持主会话运行', async () => {
        if (++calls === 1) await finish.promise;
        return '完成';
      });
      const send = (text: string, newSession = false) => h.busCall(app, 'bots', 'receiveMessage', [{
        channel: 'web', botId: 'demo-bot', text, newSession,
      }]);
      const first = await send('整理开发规范');
      try {
        const pending = assert.rejects(send('补充说明如何安排多个模块的自动化测试'), /已停止任务/u);
        await classify.promise;
        const [other, next] = await Promise.all([send('独立任务', true), send('同秒独立任务', true)]);
        await Promise.all([other.turn.runResult, next.turn.runResult]);
        t.expect(other.turn.session.row.id).not.toBe(next.turn.session.row.id);
        t.expect(calls).toBe(3);
        const stopped = await send('取消');
        t.expect(stopped.turn.session.row.id).toBe(first.turn.session.row.id);
        answer.resolve();
        await pending;
        t.expect(calls).toBe(3);
      } finally {
        answer.resolve();
        finish.resolve();
        await first.turn.runResult;
      }
    });
  });
}, 12000);


t.test('路径锁等待时取消改写和删除，不覆盖首个任务写入的文件', async () => {
  await h.withProbeApp({ prefix: 'xgai-path-stop-', enableStore: false }, async ({ app }) => {
    const session = h.createWorkSession(app, 'demo-bot');
    const input = { bus: app.bus, session, args: { path: 'notes.txt', content: '原文' } };
    const write = fileOps.执行写入文件(input);
    const controller = new AbortController();
    const queued = { ...input, signal: controller.signal, args: { ...input.args, content: '不应写入' } };
    const overwritten = assert.rejects(fileOps.执行写入文件(queued), /会话已停止/u);
    const deleted = assert.rejects(fileOps.执行删除文件(queued), /会话已停止/u);
    controller.abort();
    await Promise.all([write, overwritten, deleted]);
    const { realRoot } = fileOps.解析会话工作区根目录(input);
    t.expect(fs.readFileSync(path.join(realRoot, 'notes.txt'), 'utf8')).toBe('原文');
    t.expect(fs.readdirSync(realRoot)).toEqual(['notes.txt']);
  });
});


t.test('停机时等待收尾中的工具结果落盘，刚创建的会话不会被分配审计挤出缓存', async () => {
  await h.withTempDir('xgai-drain-', async (dir) => {
    const sessionId = await h.withApp(dir, {}, async ({ app }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      for (let i = 0; i < 201; i++) h.createWorkSession(app, 'demo-bot');
      t.expect(h.getProbeSession(app, session.row.id)).toBe(session);
      const tool = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      h.onModel(app, '工具请求', (request) => {
        request.answer = h.ans('', [{ id: 'held', name: 'list_dir', arguments: {} }]);
      });
      h.busOn(app, 'session/before-tool', '模拟工具等待', async () => {
        tool.resolve();
        await release.promise;
      }, '等待服务关闭信号');
      session.send('模拟停机前最后一次工具调用');
      const running = session.run();
      await tool.promise;
      const close = app.close();
      release.resolve();
      await Promise.all([running, close]);
      return session.row.id;
    });
    await h.withApp(dir, {}, async ({ app }) => {
      const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId }]);
      t.expect(detail?.state).toBe('stopped');
      t.expect(detail?.transcript.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'held' });
    });
  });
});


t.test('VGR 同会话按序推送，失败后重新投递，成功后跳过已同步消息', async () => {
  const seen: string[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const third = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await h.withJsonServer(async ({ raw }) => {
    seen.push(raw);
    if (seen.length === 1) {
      first.resolve();
      await release.promise;
      return new Response('失败', { status: 503 });
    }
    if (seen.length === 2) second.resolve();
    if (seen.length === 3) third.resolve();
    return { ok: true };
  }, async (baseUrl) => {
    const configYaml = h.DEFAULT_PROBE_YAML + '\nvgr: { upstream_url: ' + baseUrl + ' }';
    await h.withProbeApp({ prefix: 'xgai-ingest-', enableStore: false, configYaml }, async ({ app }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      const flush = () => memorySync.scheduleSessionDrawerFlush({ bus: app.bus, session });
      session.send('失败后需要补发的消息');
      t.expect(flush()).toBeGreaterThan(0);
      await first.promise;
      session.send('第二条');
      flush();
      t.expect(seen.length).toBe(1);
      release.resolve();
      await second.promise;
      t.expect(seen[1]).toContain('失败后需要补发的消息');
      t.expect(seen[1]).toContain('第二条');
      session.send('只需新增第三条');
      flush();
      await third.promise;
      t.expect(seen[2]).not.toContain('第二条');
      t.expect(seen[2]).toContain('只需新增第三条');
      await memorySync.purgeSessionFromVgr({ bus: app.bus, sessionId: session.row.id });
    });
  });
});


t.test('会话切回审核后撤销 approve_all，未调用任何系统命令或桌面接口', async () => {
  await h.withEnv({ JIMUBOTS_SHELL_PORT: '' }, async () => {
    await h.withProbeApp({ prefix: 'xgai-approval-', enableStore: false }, async ({ app }) => {
      const store = new fileOps.CommandApprovalStore({ bus: app.bus });
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      const sessionId = session.row.id;
      const signal = new AbortController().signal;
      const input = {
        sessionId, signal, botId: 'demo-bot', toolName: 'run_command',
        command: '离线授权测试', cwd: '.', reason: '仅验证权限记录，不执行',
      };
      try {
        const approval = store.requestApproval(input);
        const [{ id }] = store.listPending({ sessionId });
        store.decide({ id, decision: 'approve_all' });
        await approval;
        t.expect(store.isSessionAutoApproved(sessionId)).toBe(true);
        store.revokeSessionAutoApproval(sessionId);
        t.expect(store.isSessionAutoApproved(sessionId)).toBe(false);
        const again = store.requestApproval(input);
        const pending = store.listPending({ sessionId });
        t.expect(pending).toHaveLength(1);
        store.decide({ id: pending[0].id, decision: 'deny' });
        const denied = await again;
        t.expect(denied.approved).toBe(false);
      } finally {
        store.disposeAll();
      }
    });
  });
});


t.test('模型树建树、导入、碎片升格与整树删除均在中途失败时完整回滚', async () => {
  await h.withProbeApp({ prefix: 'xgai-tree-rollback-' }, async ({ app }) => {
    const exec = (sql: string) => h.busCall(app, 'store', 'runSql', [{ sql }]);
    const snapshot = () => h.busCall(app, 'modelTree', 'getSnapshot', []).stats;
    const tree = () => h.busCall(app, 'modelTree', 'upsertNode', [{ nodeKind: 'tree', title: '测试模型树' }]);
    const before = snapshot();
    exec("CREATE TEMP TRIGGER deny_child BEFORE INSERT ON model_tree_nodes WHEN NEW.node_kind = 'model' "
      + "BEGIN SELECT RAISE(ABORT, '离线回滚'); END");
    t.expect(tree).toThrow();
    t.expect(snapshot()).toEqual(before);
    t.expect(() => h.busCall(app, 'modelTree', 'importFromKnowledgeBase', [{}])).toThrow();
    t.expect(snapshot()).toEqual(before);
    exec('DROP TRIGGER deny_child');

    const { id } = tree();
    const clip = h.busCall(app, 'modelTree', 'addClip', [{ treeId: id, text: '需要保留的碎片' }]);
    const original = snapshot();
    exec("CREATE TEMP TRIGGER deny_clip BEFORE DELETE ON model_tree_clips BEGIN SELECT RAISE(ABORT, '离线回滚'); END");
    t.expect(() => h.busCall(app, 'modelTree', 'promoteClipToNode', [{ parentId: id, clipId: clip.id }])).toThrow();
    t.expect(snapshot()).toEqual(original);
    t.expect(() => h.busCall(app, 'modelTree', 'deleteNode', [{ id }])).toThrow();
    t.expect(snapshot()).toEqual(original);
  });
});


t.test('旧会话库补齐扩展列，归档过滤先于数量限制，地图统计保留归档总量', async () => {
  await h.withTempDir('xgai-legacy-', async (dir) => {
    h.withSqlite(path.join(dir, 'jimu.db'), (db) => db.exec(h.LEGACY_SESSIONS_DDL));
    await h.withApp(dir, {}, async ({ app }) => {
      const active = h.createProbeSession(app, 'demo-bot', 'web');
      active.send('保留的正文');
      for (let i = 0; i < 4; i++) {
        const old = h.createProbeSession(app, 'demo-bot', 'web');
        old.send('需要归档');
        await h.busCall(app, 'sessions', 'setArchived', [{ sessionId: old.row.id, archived: true }]);
      }
      const filter = { botId: 'demo-bot', limit: 1 };
      const recent = await h.busCall(app, 'sessionStore', 'listRecentSessions', [filter]);
      t.expect(recent.map((row) => row.id)).toEqual([active.row.id]);
      const map = await h.busCall(app, 'sessionStore', 'buildSessionMap', [filter]);
      t.expect(map.archivedCount).toBe(4);
      t.expect(map.nodes.map((node) => node.id)).toEqual([active.row.id]);
      const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: active.row.id }]);
      t.expect(detail?.transcript[0].text).toBe('保留的正文');
    });
  });
});


t.test('仅有待合并消息时 HTTP 停止与被取消请求均返回 409，不创建会话', async () => {
  await h.withProbeApp({ prefix: 'xgai-early-stop-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const send = (text: string) => api.post('/api/message/async', { botId: 'demo-bot', text });
    const pending = send('待分配的问题');
    await Bun.sleep(20);
    const stop = await send('停止');
    const rejected = await pending;
    t.expect([stop.status, rejected.status]).toEqual([409, 409]);
    t.expect(stop.raw).toContain('已取消');
    const nextStop = await send('取消');
    t.expect(nextStop.status).toBe(409);
    t.expect(nextStop.raw).toContain('没有可停止');
    t.expect(h.busCall(app, 'sessions', 'list', [])).toHaveLength(0);
  });
});


t.test('运行中暂存的提权和模型切换在停止、撤回重跑或步数耗尽后不得跨轮生效', async () => {
  for (const cause of ['stop', 'cancel', 'limit']) {
    await h.withProbeApp({ prefix: 'xgai-switch-', enableStore: false }, async ({ app }) => {
      const session = h.createProbeSession(app, 'demo-bot', 'web');
      session.写入扩展数据({ key: 'executionMode', value: 'approve' });
      session.写入扩展数据({ key: 'maxSteps', value: 1 });
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      h.onReply(app, '配置变更前保持运行', async () => {
        started.resolve();
        await finish.promise;
        return '第一步完成';
      });
      session.send('第一步');
      const active = session.run();
      await started.promise;
      const target = { bus: app.bus, sessionId: session.row.id };
      try {
        if (cause === 'cancel') stopSession(target);
        const pending = appendMessage({
          ...target, content: '以新机器人继续', executionMode: 'auto',
          requestedBotId: 'bare-bot', requestedModel: 'demo/m2',
        });
        if (cause !== 'limit') stopSession(target);
        await pending;
      } finally {
        finish.resolve();
        await active;
      }
      await session.waitSettled();
      session.send('以后无关的轮次');
      await session.run();
      t.expect(session.row.model).toBe('demo/m1');
      t.expect(session.row.currentBotId).toBe('demo-bot');
      t.expect(session.读取扩展数据<string>('executionMode')).toBe('approve');
    });
  }
});


t.test('群聊同秒派发不合批，中继回复沿用原会话并遵守六十四次总上限', async () => {
  await h.withProbeApp({ prefix: 'xgai-group-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const groups = '/api/groups';
    const local = [{ id: 'a', name: '本地', mode: 'bot', botId: 'demo-bot' }];
    const created = await api.post(groups, { id: 'local-room', name: '本地群', members: local, maxAiHops: 0 });
    t.expect(created.status).toBe(200);
    let calls = 0;
    h.onReply(app, '群聊回复', () => '收到第' + String(++calls) + '条消息');
    const pathName = groups + '/local-room/send';
    const sends = await Promise.all([api.post(pathName, { text: '甲' }), api.post(pathName, { text: '乙' })]);
    const ids = sends.map((res) => h.field(res.body, 'sessionId')).sort();
    const replies = () => h.busCall(app, 'store', 'queryAll', [{
      sql: 'SELECT session_id FROM bot_messages WHERE bot_id = ? AND role = ? ORDER BY session_id',
      params: ['local-room', 'assistant'],
    }]);
    const complete = await h.waitUntil(() => replies().length === 2);
    t.expect(complete).toBe(true);
    t.expect(replies().map((row) => row.session_id)).toEqual(ids);
    t.expect(calls).toBe(2);

    const members = Array.from({ length: 66 }, (_, i) => ({
      id: 'm' + String(i), name: '成员' + String(i), mode: 'relay', workerId: 'worker' + String(i),
    }));
    await api.post(groups, { id: 'relay-room', name: '中继群', members, maxAiHops: 2 });
    const sent = await api.post(groups + '/relay-room/send', { text: '第一轮' });
    t.expect(sent.body.deliveredCount).toBe(64);
    const inbox = await api.get('/api/relay/inbox?workerId=worker0');
    const id = h.toObjList(inbox.body.items)[0]?.id;
    const reply = await api.post('/api/relay/reply', { id, text: '补充一条' });
    t.expect(reply.status).toBe(200);
    t.expect(reply.body.deliveredCount).toBe(0);
    const history = await h.busCall(app, 'sessionStore', 'listBotMessages', [{ botId: 'relay-room' }]);
    const originalId = h.field(sent.body, 'sessionId');
    t.expect(history.map((m) => m.sessionId)).toEqual([originalId, originalId]);
  });
});


t.test('群回调只接受启用成员和本群会话，变更地址或代理不复用脱敏密钥', async () => {
  await h.withProbeApp({ prefix: 'xgai-group-hooks-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const group = '/api/groups/group-hook';
    const member = {
      id: 'hook', name: '回调成员', mode: 'webhook', webhookUrl: 'https://callback.invalid/one',
      webhookToken: 'group-private', webhookProxy: 'https://proxy.invalid',
    };
    await api.post('/api/groups', { id: 'group-hook', name: '回调群', members: [member], maxAiHops: 0 });
    const callback = (sessionId = '') => api.remote('POST', group + '/member-reply', member.webhookToken, {
      memberId: member.id, text: '已收到', sessionId,
    });
    const masked = { ...member, webhookToken: '******' };
    const patch = (changes: Record<string, unknown>) => api.patch(group, { members: [{ ...masked, ...changes }] });
    await patch({});
    const accepted = await callback();
    t.expect(accepted.status).toBe(200);
    const continued = await callback(h.field(accepted.body, 'sessionId'));
    t.expect(continued.status).toBe(200);
    const foreign = await h.busCall(app, 'sessionStore', 'recordExternalMessage', [{
      botId: 'demo-bot', role: 'user', text: '另一处消息', channel: 'web',
    }]);
    const rejected = await callback(foreign.sessionId);
    t.expect(rejected.status).toBe(403);
    await patch({ enabled: false });
    const disabled = await callback();
    t.expect(disabled.status).toBe(401);
    for (const changes of [{ webhookUrl: 'https://callback.invalid/two' }, { webhookProxy: '' }]) {
      await patch(member);
      await patch(changes);
      const oldToken = await callback();
      t.expect(oldToken.status).toBe(401);
    }
  });
});


t.test('聚焦画布方案2：剥离合成前缀与Markdown、16字语义轨迹卡且不挤占5张重点聚焦卡', async () => {
  // 1. stripLeadingSyntheticHeaders 与 shortenFocusTitle(16) / normalizeSingleFocusCard 纯函数校验
  const quotedInput = [
    '[当前画布聚焦工作卡：思考速度设置]',
    '【回复的消息：“**先给结论：** 建议把默认思考档位调低”】',
    '首先是我该怎么去调思考速度',
  ].join('\n');
  t.expect(boardUtils.stripLeadingSyntheticHeaders(quotedInput)).toBe('首先是我该怎么去调思考速度');
  const multiLineQuoted = '【回复的消息：“**先给结论：**\n1. 先这样”】\n[当前画布聚焦工作卡：卡1]\n请检查思考速度配置';
  t.expect(boardUtils.stripLeadingSyntheticHeaders(multiLineQuoted)).toBe('请检查思考速度配置');
  t.expect(boardUtils.stripLeadingSyntheticHeaders('  ')).toBe('');

  t.expect(boardUtils.shortenFocusTitle('**1. 先给结论：调思考速度**', 16).shortTitle).toBe('先给结论：调思考速度');
  t.expect(boardUtils.shortenFocusTitle('### __`系统使用指导`：~~调~~思考速度__', 16).shortTitle)
    .toBe('系统使用指导：调思考速度');
  t.expect(boardUtils.shortenFocusTitle('系统使用指导：调思考速度').shortTitle).toBe('系统使用指导：调思');

  const traceCard = boardUtils.normalizeSingleFocusCard({
    id: 'exec_123_1', title: '**系统使用指导：调思考速度**', summary: '调思考速度',
  }, 'ai');
  t.expect(traceCard?.cardKind).toBe('trace');
  t.expect(traceCard?.title).toBe('系统使用指导：调思考速度');
  const normalCard = boardUtils.normalizeSingleFocusCard({
    id: 'focus_1', title: '系统使用指导：调思考速度', summary: '普通卡',
  }, 'ai');
  t.expect(normalCard?.cardKind).toBe('focus');
  t.expect(normalCard?.title).toBe('系统使用指导：调思');

  // 2. deriveProvisionalTitle 与 TopicPrompt 合成前缀免疫及 16 字 canvasTitle 解析
  t.expect(harnessPrompt.deriveProvisionalTitle(quotedInput)).toBe('调思考速度');
  t.expect(harnessPrompt.deriveProvisionalTitle(
    '【回复的消息：“**先给结论：** 这是一条很长的历史回复”】\n嗯，那个',
  )).toBe('新对话任务');
  t.expect(harnessPrompt.deriveProvisionalTitle(
    '【回复的消息：“**先给结论：** 这是一条很长的历史回复”】\n好的',
  )).toBe('好的');
  t.expect(topicPrompt.isShortChitchatMessage(
    '【回复的消息：“**先给结论：** 这是一条很长的历史回复”】\n好的',
  )).toBe(true);
  t.expect(topicPrompt.TOPIC_SYSTEM_PROMPT).toContain('系统使用指导：调思考速度');
  t.expect(topicPrompt.TOPIC_SYSTEM_PROMPT).toContain('闲聊或系统使用答疑留空');

  const ctx = topicPrompt.buildTopicContext({
    candidates: [], focusLines: [], checklistLines: [], incomingText: quotedInput,
  });
  t.expect(ctx.auditInputSummary.startsWith('【用户新消息】\n首先是我该怎么去调思考速度')).toBe(true);
  const parsedTopic = topicPrompt.parseTopicDecision({
    rawContent: JSON.stringify({
      action: 'new',
      topicTitle: '系统使用指导',
      canvasTitle: '系统使用指导：调思考速度',
      checklistTitle: '',
      reason: '使用答疑',
    }),
    model: 'demo/m1',
    thinkingEffort: 'low',
    incomingText: quotedInput,
    ctx,
    startedAt: Date.now(),
  });
  t.expect(parsedTopic?.canvasTitle).toBe('系统使用指导：调思考速度');

  // 3. 端到端：语义标题优先级、兜底刷新、5 张重点卡零挤占与旧轨迹卡自动归档
  await h.withProbeApp({ prefix: 'xgai-focus-s2-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const seedCards = ['第一重点卡', '第二重点卡', '第三重点卡', '第四重点卡', '第五重点卡'].map((title, idx) => (
      boardUtils.normalizeSingleFocusCard({ id: `focus_keep_${String(idx + 1)}`, title, summary: title }, 'user')!
    ));
    const oldTrace = boardUtils.normalizeSingleFocusCard({
      id: 'exec_old_001_1', title: '上一轮旧轨迹卡片', summary: '旧轨迹', cardKind: 'trace',
    }, 'ai')!;
    boardUtils.writeFocusBoardState({
      bus: app.bus, from: 'check',
      state: {
        botId: 'demo-bot', activeCards: [oldTrace, ...seedCards], hiddenCards: [],
        overloadWarning: false, overloadMessage: '', updatedAt: Date.now(), turnSessionId: '',
      },
    });

    // 3a. 优先级 1：lastTopicRoute.canvasTitle 优先 + 5 张重点聚焦卡全部保留且不触发混杂
    const sessRoute = h.createProbeSession(app, 'demo-bot', 'web');
    sessRoute.写入扩展数据({
      key: 'lastTopicRoute',
      value: {
        mode: 'new_topic', targetSessionId: sessRoute.row.id, targetTitle: '历史话题',
        canvasTitle: '系统使用指导：调思考速度', reason: '语义路由', candidatesCount: 0,
      },
    });
    h.onReply(app, '首轮带语义路由', () => '可前往设置页切换思考档位');
    sessRoute.send(quotedInput);
    await sessRoute.run();

    const boardAfter1 = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(boardAfter1.overloadWarning).toBe(false);
    t.expect(boardAfter1.activeCards).toHaveLength(6);
    t.expect(boardAfter1.activeCards[0]?.cardKind).toBe('trace');
    t.expect(boardAfter1.activeCards[0]?.title).toBe('系统使用指导：调思考速度');
    t.expect(boardAfter1.activeCards[0]?.summary).toBe('首先是我该怎么去调思考速度');
    t.expect(boardAfter1.activeCards.slice(1).map((c) => c.id)).toEqual(seedCards.map((c) => c.id));
    t.expect(boardAfter1.hiddenCards.some((c) => c.id === 'exec_old_001_1')).toBe(true);

    // 3b. 验证 add_card 在已有活跃轨迹卡时同样不挤占 5 张重点聚焦卡（加第 5 张替换或更新均不误折叠）
    const addRes = await api.post('/api/focus', {
      botId: 'demo-bot', action: 'add_card',
      card: { id: 'focus_keep_5', title: '第五重点改', summary: '更新第5张卡' },
    });
    t.expect(addRes.status).toBe(200);
    const boardAfterPatch = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(boardAfterPatch.overloadWarning).toBe(false);
    t.expect(boardAfterPatch.activeCards).toHaveLength(6);
    t.expect(boardAfterPatch.activeCards.some((c) => c.id === 'focus_keep_5' && c.title === '第五重点改')).toBe(true);

    // 3c. 优先级 3 兜底 + session/after-tool 异步刷新：无路由且标题为泛化「新对话任务」时先兜底，工具完成后自动刷新
    const sessFallback = h.createProbeSession(app, 'demo-bot', 'web');
    sessFallback.写入扩展数据({ key: 'title', value: '新对话任务' });
    sessFallback.写入扩展数据({
      key: 'lastTopicRoute',
      value: {
        mode: 'append_topic', targetSessionId: sessFallback.row.id, targetTitle: '历史话题',
        reason: '兜底路由', candidatesCount: 0,
      },
    });
    let modelStep = 0;
    let afterToolSawRefreshed = false;
    h.onModel(app, '兜底后更新标题', (req) => {
      modelStep += 1;
      if (modelStep === 1) {
        req.answer = h.ans('', [{ id: 'tc_list', name: 'list_dir', arguments: {} }]);
        return;
      }
      req.answer = h.ans('已完成工作区检查', []);
    });
    h.busOn(app, 'session/before-tool', '模拟工具阶段异步标题提炼完成', (gate) => {
      if (gate.session.row.id === sessFallback.row.id) {
        gate.session.写入扩展数据({ key: 'title', value: '工作区目录巡检结果' });
      }
    }, '触发 session/after-tool 刷新轨迹卡标题');
    h.busOn(app, 'session/after-tool', '验证工具完成时已刷新画布标题', (done) => {
      if (done.session.row.id === sessFallback.row.id) {
        const cur = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
        afterToolSawRefreshed = cur.activeCards[0]?.title === '工作区目录巡检结果';
      }
    }, '验证 after-tool 自动刷新标题');
    sessFallback.send(quotedInput);
    await sessFallback.run();

    const boardAfter2 = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(afterToolSawRefreshed).toBe(true);
    t.expect(boardAfter2.activeCards[0]?.cardKind).toBe('trace');
    t.expect(boardAfter2.activeCards[0]?.title).toBe('工作区目录巡检结果');
    t.expect(boardAfter2.activeCards).toHaveLength(6);

    // 3d. 兜底标题在 session/change 终态自动刷新
    const sessTerminal = h.createProbeSession(app, 'demo-bot', 'web');
    sessTerminal.写入扩展数据({ key: 'title', value: '新对话任务' });
    h.onModel(app, '终态前更新会话标题', (req) => {
      if (req.session.row.id === sessTerminal.row.id) {
        req.session.写入扩展数据({ key: 'title', value: '思考速度参数核对' });
      }
      req.answer = h.ans('已完成思考速度核对', []);
    });
    sessTerminal.send(quotedInput);
    await sessTerminal.run();
    const boardAfter3 = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(boardAfter3.activeCards[0]?.cardKind).toBe('trace');
    t.expect(boardAfter3.activeCards[0]?.title).toBe('思考速度参数核对');

    // 3e. ensureAutoChecklistForTopic 对合成前缀后的纯闲聊不建清单，对真实任务剥离前缀后建清单
    const chitchatRes = ensureAutoChecklistForTopic({
      bus: app.bus, workspace: 'default', botId: 'demo-bot', targetSessionId: sessFallback.row.id,
      incomingText: '【回复的消息：“**先给结论：** 随便说说”】\n谢谢',
      finalTopicTitle: '新对话任务',
      decision: {
        mode: 'new_topic', targetSessionId: '', targetTitle: '', reason: '闲聊', candidatesCount: 0,
      },
      isOwner: true, channel: 'web',
    });
    t.expect(chitchatRes).toBeUndefined();

    const taskChecklistRes = ensureAutoChecklistForTopic({
      bus: app.bus, workspace: 'default', botId: 'demo-bot', targetSessionId: sessTerminal.row.id,
      incomingText: quotedInput,
      finalTopicTitle: '思考速度配置',
      decision: {
        mode: 'new_topic', targetSessionId: '', targetTitle: '', reason: '新任务', candidatesCount: 0,
      },
      isOwner: true, channel: 'web',
    });
    t.expect(taskChecklistRes?.created).toBe(true);
    const createdItem = h.busCall(app, 'checklist', 'getItem', [taskChecklistRes!.checklistItemId]);
    t.expect(createdItem?.content).toContain('首先是我该怎么去调思考速度');
    t.expect(createdItem?.content).not.toContain('当前画布聚焦工作卡');
    t.expect(createdItem?.content).not.toContain('回复的消息');
  });
});


t.test('画布去 Markdown、裸引用头清洗、因果极性与 delete_subtask 时间轴', async () => {
  // 1. stripMarkdownPlain 与裸前缀清洗
  t.expect(boardUtils.stripMarkdownPlain('### > **[官网](https://example.com)** ~~旧~~ `代码` *斜体*'))
    .toBe('官网 旧 代码 斜体');
  t.expect(boardUtils.stripLeadingSyntheticHeaders('回复的消息：**先给结论：** 123\n引用消息：旧内容\n真实问题'))
    .toBe('真实问题');
  t.expect(boardUtils.stripLeadingSyntheticHeaders('回复的消息：**先给结')).toBe('');

  const card = boardUtils.normalizeSingleFocusCard({
    id: 'focus_clean_1',
    title: '### **[增长飞轮](https://x.test)**',
    summary: '回复的消息：**先给结论：**\n> **核心摘要**与[链接](https://y.test)',
    tags: ['#回复的消息：**先给结', '引用消息:脏标签', '**因果模型**', '`拼图思考`'],
    subtasks: [
      {
        id: 'st_1',
        title: '**四维信任**',
        causal_role: 'cause_pos',
        children: [{ id: 'st_1_1', title: '~~伪~~`公理`', causalRole: 'axiom' }],
      },
      { id: 'st_2', title: '> 决策摩擦', causalRole: 'cause_neg' },
      { id: 'st_bad_role', title: '待验缺口', causalRole: 'invalid_role' },
    ],
  }, 'ai');
  t.expect(card?.title).toBe('增长飞轮');
  t.expect(card?.summary).toBe('核心摘要与链接');
  t.expect(card?.tags).toEqual(['因果模型', '拼图思考']);
  t.expect(card?.subtasks[0]?.title).toBe('四维信任');
  t.expect(card?.subtasks[0]?.causalRole).toBe('cause_pos');
  t.expect(card?.subtasks[0]?.children?.[0]?.title).toBe('伪公理');
  t.expect(card?.subtasks[0]?.children?.[0]?.causalRole).toBe('axiom');
  t.expect(card?.subtasks[1]?.title).toBe('决策摩擦');
  t.expect(card?.subtasks[1]?.causalRole).toBe('cause_neg');
  t.expect(card?.subtasks[2]?.causalRole).toBeUndefined();

  // 2. TurnCanvasTracker 根除 #回复的消息：**先给结 与摘要裸 Markdown + causalRole 更新与 delete_subtask
  await h.withProbeApp({ prefix: 'xgai-canvas-clean-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const sess = h.createProbeSession(app, 'demo-bot', 'web');
    sess.写入扩展数据({
      key: 'lastTopicRoute',
      value: {
        mode: 'append_topic', targetSessionId: sess.row.id,
        targetTitle: '#回复的消息：**先给结', reason: '测试清洗', candidatesCount: 1,
      },
    });
    h.onReply(app, '轨迹清洗测试', () => '已完成清洗验证');
    sess.send('回复的消息：**先给结\n**核心结论**：[查看详情](https://example.com)');
    await sess.run();
    const traceBoard = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    const traceCard = traceBoard.activeCards[0];
    t.expect(traceCard?.summary).toBe('核心结论：查看详情');
    t.expect(traceCard?.tags.some((tag) => tag.includes('回复的消息') || tag.includes('**'))).toBe(false);

    // 3. 写入工作卡后通过 HTTP API 更新 causalRole 与 delete_subtask 递归删除并记入时间轴
    await api.post('/api/focus', {
      botId: 'demo-bot',
      action: 'set',
      cards: [{
        id: 'card_causal_1',
        title: '首单转化',
        summary: '因果模型验证',
        subtasks: [
          {
            id: 'f_pos', title: '价值增量', causalRole: 'cause_pos',
            children: [{ id: 'f_leaf', title: '刚需痛点', causalRole: 'axiom' }],
          },
          { id: 'f_gap', title: '破冰钩子', causalRole: 'gap' },
        ],
      }],
    });
    const updRole = await api.patch('/api/focus/demo-bot', {
      action: 'update_subtask', cardId: 'card_causal_1', subtaskId: 'f_gap',
      patch: { causalRole: 'cause_neg' },
    });
    t.expect(updRole.status).toBe(200);
    const b1 = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(b1.activeCards[0]?.subtasks.find((s) => s.id === 'f_gap')?.causalRole).toBe('cause_neg');

    const clrRole = await api.patch('/api/focus/demo-bot', {
      action: 'update_subtask', cardId: 'card_causal_1', subtaskId: 'f_gap',
      patch: { causalRole: '' },
    });
    t.expect(clrRole.status).toBe(200);
    const b2 = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(b2.activeCards[0]?.subtasks.find((s) => s.id === 'f_gap')?.causalRole).toBeUndefined();

    const snapBeforeDel = boardUtils.readFocusTurnSnapshots({ bus: app.bus, from: 'check', botId: 'demo-bot' }).length;
    const delSub = await api.post('/api/focus', {
      botId: 'demo-bot', action: 'delete_subtask', cardId: 'card_causal_1', subtaskId: 'f_pos',
    });
    t.expect(delSub.status).toBe(200);
    const b3 = boardUtils.readFocusBoardState({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(b3.activeCards[0]?.subtasks.map((s) => s.id)).toEqual(['f_gap']);
    const snapsAfterDel = boardUtils.readFocusTurnSnapshots({ bus: app.bus, from: 'check', botId: 'demo-bot' });
    t.expect(snapsAfterDel.length).toBeGreaterThan(snapBeforeDel);
  });
});


t.test('聚焦画布有效卡片自动注入 focus_canvas 与空画布/纯轨迹卡零注入契约', async () => {
  // 1. 纯函数边界：空画布与纯无批注轨迹卡均返回空串
  t.expect(harnessPrompt.构造聚焦画布上下文段({
    botId: 'demo-bot', activeCards: [], hiddenCards: [], overloadWarning: false,
    overloadMessage: '', updatedAt: 0, turnSessionId: '',
  })).toBe('');
  const plainTrace = boardUtils.normalizeSingleFocusCard({
    id: 'exec_1_1', title: '普通轨迹', summary: '无批注无因果', cardKind: 'trace',
    subtasks: [{ id: 's1', title: '理解规划', done: true }],
  }, 'ai')!;
  t.expect(harnessPrompt.构造聚焦画布上下文段({
    botId: 'demo-bot', activeCards: [plainTrace], hiddenCards: [], overloadWarning: false,
    overloadMessage: '', updatedAt: 1, turnSessionId: '',
  })).toBe('');
  t.expect(harnessPrompt.JIMU_CANVAS_PROMPT).toContain('【商业因果因素与拼图思考闭环】');
  t.expect(harnessPrompt.JIMU_CANVAS_PROMPT).toContain('用户保留未删改的因素即代表默认认可');

  // 2. 运行时提示词注入：空画布 0 注入，有效因果卡自动注入 focus_canvas
  await h.withProbeApp({ prefix: 'xgai-focus-prompt-', withWeb: true }, async ({ app }) => {
    const captures: Array<{ readonly sys: string[]; readonly segNames: string[] }> = [];
    h.onModel(app, 'captureFocusCanvasPrompt', (req) => {
      const traceRec = h.obj(req.promptTrace);
      const segs = h.toObjList(traceRec.segments);
      captures.push({ sys: [...req.system], segNames: segs.map((s) => h.field(s, 'name')) });
      req.answer = h.ans('ok');
    });

    const sEmpty = h.createProbeSession(app, 'demo-bot', 'web');
    sEmpty.send('空画布测试');
    await sEmpty.run();
    t.expect(captures[0]?.segNames).not.toContain('focus_canvas');
    t.expect(captures[0]?.segNames).toHaveLength(3);

    const focusCard = boardUtils.normalizeSingleFocusCard({
      id: 'focus_biz_1',
      title: '首单转化',
      summary: '因果推演拼图',
      tags: ['因果模型', '拼图思考'],
      userNote: '优先验证低门槛首单钩子',
      subtasks: [
        { id: 'c1', title: '四维信任', causalRole: 'cause_pos', done: true, userNote: '已补实测截图' },
        { id: 'c2', title: '决策顾虑', causalRole: 'cause_neg', done: false },
        { id: 'c3', title: '首单钩子', causalRole: 'gap', done: false },
      ],
    }, 'ai')!;
    boardUtils.writeFocusBoardState({
      bus: app.bus, from: 'check',
      state: {
        botId: 'demo-bot', activeCards: [focusCard], hiddenCards: [],
        overloadWarning: false, overloadMessage: '', updatedAt: Date.now(), turnSessionId: '',
      },
    });

    const sFilled = h.createProbeSession(app, 'demo-bot', 'web');
    sFilled.send('基于画布继续推演');
    await sFilled.run();
    t.expect(captures[1]?.segNames).toContain('focus_canvas');
    const joinedSys = captures[1]?.sys.join('\n') ?? '';
    t.expect(joinedSys).toContain('当前聚焦画布与商业因果/拼图因素');
    t.expect(joinedSys).toContain('[+促进因] 四维信任');
    t.expect(joinedSys).toContain('[-阻碍因] 决策顾虑');
    t.expect(joinedSys).toContain('[?待验拼图] 首单钩子');
    t.expect(joinedSys).toContain('✍️ 用户批注：优先验证低门槛首单钩子');
    t.expect(joinedSys).toContain('✍️ 用户批注：已补实测截图');

    // 验证 40 项工具契约未变且 focus_set 描述已包含 causalRole
    const allTools = h.busCall(app, 'tools', 'listAll', []);
    t.expect(allTools).toHaveLength(40);
    const focusTool = allTools.find((tool) => tool.name === 'focus_set');
    t.expect(focusTool?.description).toContain('causalRole');
  });
});


t.test('模型树收集拼图 dedupeKey 幂等批量写入、patchClip 排除伪因与语舱线程探测', async () => {
  await h.withProbeApp({ prefix: 'xgai-mt-puzzle-', withWeb: true }, async ({ app }) => {
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const snap0 = h.busCall(app, 'modelTree', 'getSnapshot', []);
    const treeId = snap0.trees[0]?.id ?? '';
    const rootNodeId = snap0.nodes.find((n) => n.treeId === treeId && n.causalRole === 'root')?.id ?? '';

    // 1. 批量写入含 dedupeKey / source / suggestedRole
    const batch1 = await api.post('/api/model-tree/clips', {
      treeId,
      clips: [
        {
          text: '老客转介绍率提升直接降低获客成本',
          concept: '转介绍飞轮',
          source: '语舱对话#thread_01',
          suggestedRole: 'cause_pos',
          dedupeKey: 'yc:thread_01:1',
        },
        {
          text: '盲目降价会稀释品牌信任度',
          concept: '低价伪规律',
          source: '语舱对话#thread_01',
          suggestedRole: 'cause_neg',
          dedupeKey: 'yc:thread_01:2',
        },
      ],
    });
    t.expect(batch1.status).toBe(201);
    const clips1 = h.toObjList(batch1.body.clips);
    t.expect(clips1).toHaveLength(2);
    const clip0 = clips1[0] ?? {};
    const clip1 = clips1[1] ?? {};
    const clipId1 = h.field(clip0, 'id');
    const clipId2 = h.field(clip1, 'id');
    t.expect(h.field(clip0, 'source')).toBe('语舱对话#thread_01');
    t.expect(h.field(clip0, 'suggestedRole')).toBe('cause_pos');

    // 2. patchClip 将第 2 条标为 excluded（排除伪因）
    const patched = await api.post('/api/model-tree/clips', {
      patchClipId: clipId2, status: 'excluded', concept: '降价伪因', suggestedRole: 'cause_neg',
    });
    t.expect(patched.status).toBe(200);
    t.expect(h.field(h.obj(patched.body.clip), 'status')).toBe('excluded');
    t.expect(h.field(h.obj(patched.body.clip), 'concept')).toBe('降价伪因');

    // 3. 相同 dedupeKey 再次批量写入：不重复插入，且不覆盖已设为 excluded 的状态
    const batch2 = await api.post('/api/model-tree/clips', {
      treeId,
      clips: [
        {
          text: '老客转介绍率提升直接降低获客成本（复盘修正）',
          source: '语舱对话#thread_01',
          suggestedRole: 'cause_pos',
          dedupeKey: 'yc:thread_01:1',
        },
        {
          text: '盲目降价会稀释品牌信任度（再次抓取）',
          source: '语舱对话#thread_01',
          suggestedRole: 'cause_neg',
          dedupeKey: 'yc:thread_01:2',
        },
      ],
    });
    t.expect(batch2.status).toBe(201);
    const clips2 = h.toObjList(batch2.body.clips);
    const nextClip0 = clips2[0] ?? {};
    const nextClip1 = clips2[1] ?? {};
    t.expect(h.field(nextClip0, 'id')).toBe(clipId1);
    t.expect(h.field(nextClip1, 'id')).toBe(clipId2);
    t.expect(h.field(nextClip1, 'status')).toBe('excluded');
    const afterDedupe = h.busCall(app, 'modelTree', 'getSnapshot', [{ treeId }]).clips;
    t.expect(afterDedupe.filter((c) => c.dedupeKey === 'yc:thread_01:2')).toHaveLength(1);

    // 4. promoteClipToNode 继承 suggestedRole 且携带来源头
    const promoted = h.busCall(app, 'modelTree', 'promoteClipToNode', [{ clipId: clipId1, parentId: rootNodeId }]);
    t.expect(promoted.causalRole).toBe('cause_pos');
    t.expect(promoted.content).toContain('来源：语舱对话#thread_01');

    // 5. AI 工具扩展验证（model_tree_list / model_tree_upsert / model_tree_prune）
    const sess = h.createProbeSession(app, 'demo-bot', 'web');
    const [listOut, clipToolOut] = await h.withRunning(sess, () => Promise.all([
      h.execTool(app, sess, 'model_tree_list', { treeId }),
      h.execTool(app, sess, 'model_tree_upsert', {
        mode: 'clip', treeId, title: '拼图缺口验证', content: '待实盘验证线索',
        source: 'AI自动收集', causalRole: 'gap', dedupeKey: 'ai:clip:1',
      }),
    ]));
    t.expect(listOut.isError).toBe(false);
    t.expect(listOut.text).toContain('"clips"');
    t.expect(clipToolOut.isError).toBe(false);
    const toolClipId = h.field(h.obj(h.parseJsonObj(clipToolOut.text).clip), 'id');
    t.expect(toolClipId.startsWith('mc_')).toBe(true);
    const pruneOut = await h.withRunning(sess, () => h.execTool(app, sess, 'model_tree_prune', { id: toolClipId }));
    t.expect(pruneOut.isError).toBe(false);
    t.expect(h.parseJsonObj(pruneOut.text).deleted).toBe(true);

    // 6. GET /api/model-tree/yucang-opened（不可达优雅降级 & 可达透传线程）
    await h.withEnv({ XGAI_YUCANG_THREADS_URL: 'http://127.0.0.1:1/api/v1/threads' }, async () => {
      const unreachable = await api.get('/api/model-tree/yucang-opened');
      t.expect(unreachable.status).toBe(200);
      t.expect(unreachable.body.ok).toBe(true);
      t.expect(unreachable.body.reachable).toBe(false);
      t.expect(unreachable.body.threads).toEqual([]);
    });
    await h.withJsonServer(() => ({
      threads: [{ id: 'th_1', title: '客户复盘讨论' }],
    }), (base) => h.withEnv({ XGAI_YUCANG_THREADS_URL: `${base}/api/v1/threads` }, async () => {
      const reachable = await api.get('/api/model-tree/yucang-opened');
      t.expect(reachable.status).toBe(200);
      t.expect(reachable.body.ok).toBe(true);
      t.expect(reachable.body.reachable).toBe(true);
      t.expect(h.toObjList(reachable.body.threads)[0]?.id).toBe('th_1');
    }));
  });
});
