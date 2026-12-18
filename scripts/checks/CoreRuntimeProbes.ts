/**
 * 积木 AI 核心运行时、会话持久层、Bots 提示词/并发、稳定性与模型能力探测探针套件：
 * 1. 验证两级日志切片、`store` + `session-store` + `ch_web_api` 核心闭环与三段式系统提示词注入；
 * 2. 验证 1 秒连发合帧、并发会话操控、按天聊天归档、孤儿 `tool_calls` 补全与会话地图分叉血缘；
 * 3. 验证单调 20 位 ID、超长会话恢复、模型 503 重试/超时/步数停机与 `/api/models` 思考能力缓存探测；
 * 4. 核心导出：12 项核心运行时与稳定性探针函数（由 `CheckSuiteRegistry.ts` 与 `WebVgrAndExtProbes.ts` 调度）。
 * 上游调用方：`CheckSuiteRegistry.ts`、`WebVgrAndExtProbes.ts`；下游依赖：`ProbeHarness.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import { io as ioClient } from 'socket.io-client';
import * as drizzle from 'drizzle-orm';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as httpAuth from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as modelRunnerPlugin from '../../src/plugins/model-runner/Index.ts';
import * as botChatArchive from '../../src/plugins/session-store/ChatArchive.ts';
import * as sessionSchema from '../../src/plugins/session-store/Schema.ts';
import type { ChatRequest, SessionMessage } from '../../src/types/Types.ts';
import * as channelPathUtils from '../../src/utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';
import * as h from './ProbeHarness.ts';


// ======================================= 1. 共享辅助与两级日志 / 存储 / HTTP 核心闭环探针 =======================================

const SRC_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..', 'src');

function countSubstr(text: string, needle: string): number {
  return needle.length === 0 ? 0 : text.split(needle).length - 1;
}

function waitForAbort(signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** 实测 Bus 两级日志结构：总日志仅记 [SESSION] 指针行，单会话切片日志承接该会话全部轨迹。 */
export async function 检查两级会话日志(errors: string[]): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-twolevel-', configYaml: '', enableStore: false, logDir: undefined,
    extra: { logDir: undefined } }, async ({ app }) => {
    ok(/jimu-\d{8}\.log$/u.test(app.bus.trace.logFilePath) && fs.existsSync(app.bus.trace.logFilePath),
      `[两级日志失效] 未创建按天总日志：${app.bus.trace.logFilePath}`);
    const session = h.busCall(app, 'sessions', 'create', [{ model: 'xiaomi/mimo-v2.6-flash' }]);
    const sid = session.row.id;
    const slicePath = h.busCall(app, 'sessions', 'getLogPath', [sid]);
    ok(slicePath.endsWith(path.join('sessions', `${sid}.log`)), `[切片路径不一致] ${slicePath}`);

    const asyncReason = '验证 ALS 异步上下文自动归属切片日志';
    await app.bus.trace.RunWithScope({
      scopeId: sid,
      fn: async () => {
        await Promise.resolve();
        h.busCall(app, 'resources', 'resolveModel', ['xiaomi/mimo-v2.6-flash'], asyncReason);
      },
    });
    session.send('两级日志切片测试消息');

    const masterText = fs.readFileSync(app.bus.trace.logFilePath, 'utf8');
    ok(masterText.includes(`[SESSION] ${sid}`) && masterText.includes(`logs/sessions/${sid}.log`),
      '[总日志指针缺失] jimu-YYYYMMDD.log 未登记 [SESSION] 切片指针行');
    ok(countSubstr(masterText, `[SESSION] ${sid}`) === 1, '[总日志指针重复] 不应重复登记指针');
    ok(!masterText.includes(asyncReason) && !masterText.includes('两级日志切片测试消息'), '[总日志污染] 单会话细节泄漏进每日总日志');
    ok(fs.existsSync(slicePath), `[切片日志缺失] ${slicePath}`);
    if (fs.existsSync(slicePath)) {
      const sliceText = fs.readFileSync(slicePath, 'utf8');
      ok(sliceText.includes(asyncReason) && sliceText.includes('session/new-message'),
        '[切片内容缺失] 会话切片日志未完整记录 ALS 调用与 [EMIT] 事件');
      ok(sliceText.includes('├─ 详情：') && sliceText.includes('JSON: ../payloads/'),
        '[格式化日志缺失] 会话切片日志未生成折行详情或 JSON 快照路径');
    }
  });
}

/** 实测 Store + SessionStore（Drizzle + bun:sqlite）与 ch_web_api 全量核心路由及脱敏鉴权。 */
export async function 检查存储与HTTP渠道({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const secretApiKey = 'demo-secret-key-should-mask';
  const secretToken = 'demo-server-token-should-mask';
  const yaml = [
    `providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: `
      + `${secretApiKey}, models: [m1] }`,
    'bots:\n  - { id: demo-bot, name: 自检助手, model: demo/m1, system_prompt: 你是积木自检助手, workspace: default }',
    `server:\n  token: ${secretToken}`,
  ].join('\n');

  await h.withTempDir('jimu-store-http-', async (tempDir) => {
    // 1. 预置旧版 SQLite 表数据，并启动应用校验 Store 账本、读写与历史消息回填
    const legacyTs = Date.now() - 60_000;
    h.withSqlite(path.join(tempDir, 'jimu.db'), (seedDb) => {
      seedDb.exec(sessionSchema.SESSIONS_CREATE_SQL + '\n' + sessionSchema.MESSAGES_CREATE_SQL +
        '\n' + sessionSchema.BOT_MESSAGES_CREATE_SQL);
      seedDb.run(
        'INSERT INTO sessions (id,bot_id,bot_name,workspace,workspace_id,kind,channel,model,'
          + 'state,steps,reply,meta_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ['20250101000000000001', 'demo-bot', '自检助手', 'default', 'default', 'front', 'http',
          'demo/m1', 'done', 1, '旧回复', '{}', legacyTs, legacyTs + 1]);
      seedDb.run(
        'INSERT INTO messages (id,session_id,seq,role,text,tool_calls_json,tool_call_id,'
          + 'is_error,timestamp) VALUES (?,?,?,?,?,?,?,?,?)',
        ['20250101000000000002', '20250101000000000001', 1, 'user', '旧表历史消息-兼容回填', '', '', 0, legacyTs]);
    });

    await h.withApp(tempDir, { configYaml: yaml, withWeb: true, getFastify, logDir: undefined,
      extra: { logDir: undefined } }, async ({ app, fastify: f }) => {
      const dbPath = h.busRead(app, 'store', 'dbPath');
      ok(dbPath.endsWith('jimu.db'), `[Store 路径违例] ${dbPath}`);
      const tNames = h.busCall(app, 'store', 'queryAll',
        [{ sql: 'SELECT table_name FROM _store_tables ORDER BY table_name' }]).map((r) => h.str(r.table_name));
      for (const t of ['sessions', 'messages', 'bot_messages', 'web_preferences']) ok(tNames.includes(t),
        `[Store 账本缺失] ${t}`);
      h.busCall(app, 'store', 'registerTable', [{ plugin: 'check', name: 'check_probe_items',
        createSql:
          "CREATE TABLE IF NOT EXISTS check_probe_items (id TEXT PRIMARY KEY, label TEXT NOT "
            + "NULL, ext_json TEXT NOT NULL DEFAULT '{}')" }]);
      h.busCall(app, 'store', 'runSql', [{ sql: 'INSERT INTO check_probe_items (id, label) VALUES (?, ?)',
        params: ['k1', 'ok'] }]);
      const ins = h.busCall(app, 'store', 'queryOne', [{ sql: 'SELECT id, label FROM check_probe_items WHERE id = ?',
        params: ['k1'] }]);
      ok(ins?.label === 'ok', '[Store 读写失败] check_probe_items 查询不一致');

      const sess = h.busCall(app, 'sessions', 'create', [{ model: 'demo/m1', meta: { botId: 'demo-bot',
        botName: '自检助手', workspace: 'default' } }]);
      sess.send('持久化自检第一条消息');
      sess.stop('自检状态切换停止');

      const recent = await h.busCall(app, 'sessionStore', 'listRecentSessions', [{ botId: 'demo-bot', limit: 20 }]);
      ok(recent.some((i) => i.id === sess.row.id && i.state === 'stopped'), '[SessionStore 列表缺失]');
      const detail = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: sess.row.id }]);
      ok(detail?.transcript.length === 1 && detail.transcript[0]?.text === '持久化自检第一条消息', '[SessionStore 详情缺失]');
      const msgs = await h.busCall(app, 'sessionStore', 'getSessionMessages', [{ sessionId: sess.row.id }]);
      ok(msgs.length === 1 && msgs[0]?.text === '持久化自检第一条消息', '[SessionStore 消息缺失]');
      const botMsgs = await h.busCall(app, 'sessionStore', 'listBotMessages', [{ botId: 'demo-bot', limit: 20 }]);
      ok(botMsgs.length >= 2 && botMsgs[0]?.content === '旧表历史消息-兼容回填' &&
        botMsgs.at(-1)?.content === '持久化自检第一条消息', `[bot_messages 兼容失败] ${JSON.stringify(botMsgs)}`);
      const dRows = h.busRead(app, 'store', 'db').select().from(sessionSchema.sessionsTable)
        .where(drizzle.eq(sessionSchema.sessionsTable.id, sess.row.id)).all();
      ok(dRows.length === 1, '[Drizzle 直查失败]');

      // 2. 校验 HTTP 渠道核心路由、回环/令牌鉴权、配置脱敏、日志落盘与静默轮询
      const api = h.mkApi(f!, secretToken);
      const health = await api.get('/api/health');
      const navs = health.body.enabledNavs;
      const caps = h.obj(health.body.capabilities);
      ok(health.status === 200 && Array.isArray(navs) && navs.includes('bots') &&
        navs.includes('workspace'), '[能力门控失败] enabledNavs');
      ok(caps.tasks === false && caps.workspace === true && caps.arch === false, '[能力门控失败] tasks/arch');
      ok(caps.settings === true && caps.guide === true && caps.theme === true, '[能力门控失败] settings/guide');

      const authMeResult = await api.get('/api/auth/me');
      const denied = await api.remote('GET', '/api/auth/me');
      const authorized = await api.remote('GET', '/api/auth/me', true);
      ok(authMeResult.status === 200 && denied.status === 401 && authorized.status === 200, '[HTTP 鉴权失败]');
      const botsRes = await api.get('/api/bots');
      ok(botsRes.status === 200 && botsRes.raw.includes('demo-bot'), '[HTTP Bots 失败]');
      const demoBotMessagesResult = await api.remote('GET', '/api/bots/demo-bot/messages');
      ok(demoBotMessagesResult.status === 401, '[Bot 消息流鉴权漏洞]');
      const bmOk = await api.get('/api/bots/demo-bot/messages?limit=50');
      ok(bmOk.status === 200 && bmOk.body.ok === true && bmOk.body.botId === 'demo-bot' &&
        Array.isArray(bmOk.body.messages) && bmOk.body.messages.length >= 2, `[Bot 消息流接口失败] ${bmOk.raw}`);

      const setRes = await api.get('/api/settings');
      ok(setRes.status === 200 && setRes.raw.includes('***'), '[HTTP 脱敏失败]');
      ok(!setRes.raw.includes(secretApiKey) && !setRes.raw.includes(secretToken), '[HTTP 密钥泄漏]');

      const pPatch = await api.patch('/api/auth/preferences', { preferences: { theme: 'dark-tech',
        guideCompleted: ['bots-first-chat'] } });
      const pGet = await api.get('/api/auth/preferences');
      ok(pPatch.status === 200 && pGet.status === 200 && pGet.raw.includes('dark-tech'), '[HTTP 偏好失败]');

      const sessRes = await api.get('/api/sessions');
      ok(sessRes.status === 200 && sessRes.raw.includes('demo-bot'), '[HTTP 会话失败]');
      const targetSid = h.field(h.obj(h.toObjList(sessRes.body.sessions)[0]), 'id');
      if (targetSid.length > 0) {
        const sessionsResult = await api.remote('GET', `/api/sessions/${targetSid}/log`);
        ok(sessionsResult.status === 401, '[会话日志鉴权漏洞]');
        const logOk = await api.get(`/api/sessions/${targetSid}/log`);
        const lines = Array.isArray(logOk.body.lines) ? logOk.body.lines : [];
        ok(logOk.status === 200 && logOk.body.ok === true && logOk.body.sessionId === targetSid &&
          lines.some((l) => typeof l === 'string' && l.includes('session/new-message')), `[会话日志接口失败] ${logOk.raw}`);
      }

      const clientLogsResult = await api.remote('POST', '/api/client-logs', false, {
        entries: [{ tag: 'INFO', from: 'ui', target: 'probe', reason: '未鉴权远端拦截' }],
      });
      ok(clientLogsResult.status === 401, '[前端日志鉴权漏洞]');
      const clOk = await api.post('/api/client-logs', {
        entries: [{ ts: '12:34:56.789', tag: 'ACTION', from: 'bots-chat', target: 'ChatStore.sendMessage',
          reason: '自检验证前端竖线日志落盘', detail: 'x'.repeat(700) }],
      });
      const webLogFile = h.field(clOk.body, 'logFile');
      const absWebLog = path.resolve(path.dirname(app.bus.trace.logFilePath), path.basename(webLogFile));
      ok(clOk.status === 200 && clOk.body.ok === true && clOk.body.written === 1 &&
        /^logs\/web-\d{8}\.log$/u.test(webLogFile) && fs.existsSync(absWebLog), `[前端日志落盘失败] ${clOk.raw}`);
      if (fs.existsSync(absWebLog)) {
        const firstLine = fs.readFileSync(absWebLog, 'utf8').trim().split(/\r?\n/u)[0] ?? '';
        ok(firstLine.includes('[ACTION]') && firstLine.includes('自检验证前端竖线日志落盘') &&
          firstLine.length <= 500, '[前端日志格式违例]');
      }

      const mapRes = await api.get('/api/sessions/map?botId=demo-bot');
      ok(mapRes.status === 200, `[地图静默探针] ${String(mapRes.status)}`);
      if (fs.existsSync(app.bus.trace.logFilePath)) {
        const master = fs.readFileSync(app.bus.trace.logFilePath, 'utf8');
        ok(!master.includes('/api/client-logs') && !master.includes('自检验证前端竖线日志落盘'), '[前端日志静默失效]');
        ok(!master.includes('/api/sessions/map'), '[地图轮询静默失效]');
        ok(!master.includes('/api/bots/demo-bot/messages'), '[聊天流轮询静默失效]');
        if (targetSid.length > 0) ok(!master.includes(`/api/sessions/${targetSid}/log`), '[会话日志静默失效]');
      }

      if (fs.existsSync(path.resolve(process.cwd(), 'dist', 'web', 'index.html'))) {
        const htmlRes = await api.get('/');
        ok(htmlRes.status === 200 && htmlRes.raw.includes('<div id="root">'), '[HTTP 静态托管失败]');
      }

      // 物理删除单条聊天消息与整场会话
      const delSess = h.createProbeSession(app, 'demo-bot', 'web');
      const delSid = delSess.row.id;
      delSess.send('待删第一条消息');
      delSess.send('待删第二条消息');
      await h.busCall(app, 'sessionStore', 'flushSnapshot', []);
      const delSliceLog = h.busCall(app, 'sessions', 'getLogPath', [delSid]);
      const delMsgRowsResult = await api.get('/api/bots/demo-bot/messages?limit=50');
      const delMsgRows = h.toObjList(delMsgRowsResult.body.messages).filter((m) => m.sessionId === delSid);
      const firstMsgId = h.field(delMsgRows[0] ?? {}, 'id');
      ok(delMsgRows.length === 2 && firstMsgId.length > 0 && fs.existsSync(delSliceLog), '[删除探针前置数据准备失败]');

      const [del401, delMsgOk] = await Promise.all([api.remote('DELETE', `/api/sessions/${delSid}`),
        api.del(`/api/bots/demo-bot/messages/${firstMsgId}`)]);
      const delMsg404 = await api.del(`/api/bots/demo-bot/messages/${firstMsgId}`);
      ok(del401.status === 401 && delMsgOk.status === 200 && delMsgOk.body.deleted === true &&
        delMsg404.status === 404, '[单条聊天消息物理删除或鉴权失败]');

      const delSessOk = await api.del(`/api/sessions/${delSid}`);
      const [delSessAfter, delSess404, delMsgsAfter] = await Promise.all([
        api.get(`/api/sessions/${delSid}`), api.del(`/api/sessions/${delSid}`),
          api.get('/api/bots/demo-bot/messages?limit=50'),
      ]);
      const remainForDel = h.toObjList(delMsgsAfter.body.messages).filter((m) => m.sessionId === delSid);
      ok(delSessOk.status === 200 && delSessOk.body.deleted === true && delSessAfter.status === 404 &&
        delSess404.status === 404 && remainForDel.length === 0 && !fs.existsSync(delSliceLog),
        `[整会话物理删除或防日志重生失败] logExists=${String(fs.existsSync(delSliceLog))}`);
    });
  });
}


// ======================================= 2. Bots 提示词注入、连发合并、并发操控与按天聊天归档探针 =======================================

/** 检查三段式系统提示词注入与旧逻辑清理。 */
export async function 检查三段式提示词注入({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-bots-prompt-', withWeb: true }, async ({ app }) => {
    const captured = new Map<string, string[]>();
    h.onModel(app, 'captureSystem', (req) => { captured.set(req.session.row.id,
      [...req.system]); req.answer = h.ans('ok'); });
    for (const c of [{ botId: 'demo-bot', len: 3, custom: '你是积木自检助手' }, { botId: 'bare-bot', len: 2, custom: '' }]) {
      const sess = h.createProbeSession(app, c.botId, 'cli');
      sess.send('提示词探针');
      await sess.run();
      const sys = captured.get(sess.row.id);
      if (!sys) { errors.push(`[提示词缺失] ${c.botId}`); continue; }
      ok(sys[0] === harnessPrompt.HARNESS_BASE_PROMPT && sys[1] === harnessPrompt.JIMU_OVERRIDE_PROMPT,
        `[提示词段序错误] ${c.botId}`);
      ok(sys.length === c.len, `[提示词段数错误] ${c.botId}`);
      if (c.custom.length > 0) ok(sys[2] === c.custom, `[自定义段缺失] ${c.botId}`);
    }
    const mods = h.busCall(app, 'resources', 'listEventBindings', ['session/before-model'])
      .filter((i) => i.module !== 'check-probe').map((i) => i.module);
    ok(mods.join(',') === 'bots', `[提示词重复注入] ${mods.join(',')}`);
    for (const rel of ['Cli.ts', 'plugins/ch_web_api/HttpCore.ts', 'plugins/ch_web_api/Index.ts']) {
      const txt = fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
      ok(!txt.includes('request.system.push') && !txt.includes("'systemPrompt'"), `[旧注入残留] ${rel}`);
    }
  });
}

/** 检查连发合并、隔离域边界、跨秒并发感知与 stopSession 真实停止。 */
export async function 检查连发合并与并发会话操控({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-bots-merge-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!);
    const state = { firstId: '', sawRunning: false };
    h.onModel(app, 'answerConcurrencyProbe', async (req: ChatRequest) => {
      const u = req.messages.find((m) => m.role === 'user');
      if (!u) return;
      if (u.text.startsWith('慢任务')) {
        await waitForAbort(req.signal, 8000);
        throw new Error('探针：上游请求已被中止');
      }
      if (!u.text.startsWith('新任务')) return;
      if (req.messages.some((m) => m.role === 'toolResult')) { req.answer = h.ans('已停止前序慢任务'); return; }
      if (req.system.at(-1)?.includes(state.firstId)) state.sawRunning = true;
      req.answer = h.ans('', [
        { id: 'probe_list', name: 'listRunningSessions', arguments: {} },
        { id: 'probe_self', name: 'stopSession', arguments: { sessionId: req.session.row.id } },
        { id: 'probe_stop', name: 'stopSession', arguments: { sessionId: state.firstId } },
      ]);
    });
    try {
      const frags = ['慢任务：片段一', '片段二', '片段三'];
      const resList = await Promise.all(frags.map((text) => api.post('/api/message/async', { text, bot: 'demo-bot' })));
      const ids = resList.map((r) => h.field(r.body, 'sessionId'));
      const merged = resList.filter((r) => r.body.merged === true).length;
      for (const r of resList) ok(r.status === 202, `[连发合并失败] status=${String(r.status)}`);
      state.firstId = ids[0] ?? '';
      ok(/^\d{20}$/u.test(state.firstId) && ids[1] === state.firstId && ids[2] === state.firstId &&
        merged === 2, `[连发合并失败] ${ids.join(',')}`);
      const firstSess = h.getProbeSession(app, state.firstId);
      if (!firstSess) { errors.push('[连发合并失败] 首会话缺失'); return; }

      const guestVis = h.busCall(app, 'sessions', 'listRunning', [{ botId: 'demo-bot',
        excludeId: '00000000000000000000', scopeKey: 'feishu:guest_1' }]);
      ok(guestVis.length === 0, `[隔离域漏洞] len=${String(guestVis.length)}`);
      ok(firstSess.messages.find((m) => m.role === 'user')?.text === frags.join('\n'), '[连发合并失败] 正文不匹配');

      await h.sleep(1100);
      const secondIdResult = await api.post('/api/message/async', { text: '新任务：取消刚才的慢任务', bot: 'demo-bot' });
      const secondId = h.field(secondIdResult.body, 'sessionId');
      ok(/^\d{20}$/u.test(secondId) && secondId !== state.firstId, `[跨秒并发失败] ${secondId}`);
      const done = await h.waitDone(app, secondId, 3000);
      await h.sleep(100);
      ok(done, '[跨秒并发失败] 第二个会话未在 3 秒内完成');
      ok(state.sawRunning, '[运行中感知失败] 未含前序运行中会话 ID');
      ok(firstSess.row.state === 'stopped', '[stopSession 失败] 非 stopped');
      ok(firstSess.row.reply === '已被同机器人的新会话停止', `[停止原因被覆盖] ${firstSess.row.reply}`);
      const second = h.getProbeSession(app, secondId);
      if (!second) { errors.push('[跨秒并发失败] 找不到第二个会话'); return; }
      ok(second.messages.find((m) => m.toolCallId === 'probe_list')?.text.includes(state.firstId) === true,
        '[listRunningSessions 失败]');
      ok(second.messages.find((m) => m.toolCallId === 'probe_self')?.isError === true, '[stopSession 越权]');
      ok(second.messages.find((m) => m.toolCallId === 'probe_stop')?.text.includes('已停止') === true, '[stopSession 失败]');
    } finally {
      const leftover = h.getProbeSession(app, state.firstId);
      if (leftover?.row.state === 'running') leftover.stop('自检收尾');
    }
  });
}

/** 检查聊天按天归档、并发不丢行、防路径穿越及飞书 OpenID 纳管路由优先级。 */
export async function 检查聊天归档({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-chat-archive-', withWeb: true }, async ({ app, tempDir }) => {
    const channelsRoot = path.join(tempDir, 'channels');
    const webSess = h.createProbeSession(app, 'demo-bot', 'http');
    for (let i = 0; i < 30; i += 1) webSess.send(`归档并发第${String(i)}条`);
    h.createProbeSession(app, 'cli-only-bot', 'cli').send('CLI 消息统一归档到 channels 目录');
    h.createProbeSession(app, '../evil', 'http').send('恶意路径不应落盘');

    const nowMs = Date.now();
    const archFile = botChatArchive.resolveArchivePath({ rootDir: channelsRoot, botId: 'demo-bot', timestamp: nowMs });
    const cliFile = botChatArchive.resolveArchivePath({ rootDir: channelsRoot, botId: 'cli-only-bot',
      timestamp: nowMs });
    ok(/[\\/]channels[\\/]ch_bot_demo-bot[\\/]\d{4}-\d{2}-\d{2}[\\/]chat\.md$/u.test(archFile), `[归档路径违例] ${archFile}`);

    const countBlocks = (fp: string) => {
      if (!fs.existsSync(fp)) return 0;
      return countSubstr(fs.readFileSync(fp, 'utf8'), '· 用户 ·');
    };
    const waitUntilResult = await h.waitUntil(() => countBlocks(archFile) === 30 && countBlocks(cliFile) === 1, 3000);
    ok(waitUntilResult,
      '[归档丢行] 3 秒内未写满 30 条 Web 消息及 1 条 CLI 消息');
    if (fs.existsSync(archFile)) {
      const txt = fs.readFileSync(archFile, 'utf8');
      ok(txt.startsWith('# ch_bot_demo-bot · '), '[归档格式违例]');
      let lastPos = -1;
      for (let i = 0; i < 30; i += 1) {
        const pos = txt.indexOf(`归档并发第${String(i)}条`);
        if (pos <= lastPos) { errors.push(`[归档乱序] 第 ${String(i)} 条缺失或乱序`); break; }
        lastPos = pos;
      }
    }
    ok(!fs.existsSync(path.join(channelsRoot, 'web')), '[冗余目录残留] channels/web');
    ok(!fs.existsSync(path.join(tempDir, 'evil')) && !fs.existsSync(path.join(channelsRoot, 'evil')), '[路径穿越] ../evil');
    for (const bad of ['..', '../evil', 'a/b', 'a\\b', 'C:', 'x\u0000y', '']) {
      ok(botChatArchive.resolveArchivePath({ rootDir: channelsRoot, botId: bad,
        timestamp: nowMs }).length === 0, `[路径穿越] ${bad}`);
    }

    const updBot = h.busCall(app, 'resources', 'updateBotConfig', [{ botId: 'demo-bot',
      patch: { feishuOpenIds: ['ou_probe_user_1', 'oc_probe_grp_1'] } }]);
    const liveCfg = h.busRead(app, 'resources', 'config');
    const byChat = channelPathUtils.resolveBoundFeishuBot({ bots: liveCfg.bots,
      chatId: 'oc_probe_grp_1', senderOpenId: 'ou_other' });
    const byUser = channelPathUtils.resolveBoundFeishuBot({ bots: liveCfg.bots, chatId: 'oc_other',
      senderOpenId: 'ou_probe_user_1' });
    const scope = channelPathUtils.resolveMemoryScope({ config: liveCfg, botId: 'demo-bot' });
    ok(Array.isArray(updBot.feishuOpenIds) && updBot.feishuOpenIds.length === 2 &&
      byChat?.id === 'demo-bot' && byUser?.id === 'demo-bot' && scope === 'bot_demo-bot', '[飞书 OpenID 纳管自检失败]');
  });
}


// ======================================= 3. 工具链补全、回环鉴权、会话地图分叉与配置脱敏探针 =======================================

/** 检查孤儿 tool_calls 补全、serial 不短路与 first 仍短路。 */
export async function 检查工具链补全与串行不短路({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-p0-tools-' }, async ({ app }) => {
    const counters = { gateLater: 0, firstLeak: 0 };
    let targetId = '';
    h.onModel(app, 'answerThreeTools', (req) => {
      if (req.session.row.id !== targetId) return;
      req.answer = h.ans('', ['o1', 'o2', 'o3'].map((id) => ({ id, name: 'noSuchTool', arguments: {} })));
    });
    h.busOn(app, 'session/before-tool', 'returnsNonEmpty', () => 1 as unknown as void, 'serial 返非空');
    h.busOn(app, 'session/before-tool', 'mustStillRun', () => { counters.gateLater += 1; }, 'serial 续行');
    h.busOn(app, 'session/call-model', 'mustNotRun', () => { counters.firstLeak += 1; return true; }, 'first 短路验证');
    h.busOn(app, 'session/after-tool', 'stopAtFirstTool', (done) => {
      if (done.call.id === 'o1') done.stop = '自检：首个工具后喊停';
    }, '关口四喊停');

    const sess = h.createProbeSession(app, 'demo-bot', 'cli');
    targetId = sess.row.id;
    sess.send('触发三个工具调用');
    await sess.run();

    const rIds = sess.messages.filter((m) => m.role === 'toolResult' &&
      m.toolCallId !== undefined).map((m) => m.toolCallId);
    ok(rIds.join(',') === 'o1,o2,o3', `[孤儿 tool_calls] 实际：${rIds.join(',')}`);
    ok(sess.row.state === 'stopped', `[孤儿 tool_calls] state=${sess.row.state}`);
    const ser = modelRunnerPlugin.buildOpenAiMessages({ systemPrompts: [], messages: sess.messages });
    ok(ser.filter((i) => i.role === 'tool').length === 3, '[孤儿 tool_calls] 序列化 tool 消息非 3 条');
    ok(counters.gateLater === 1, `[serial 短路] gateLater=${String(counters.gateLater)}`);
    ok(counters.firstLeak === 0, '[first 短路失效]');
  });
}

async function checkRoleBoundaries({ errors, getFastify }: h.ProbeInput) {
  const ok = h.mkOk(errors);
  const bindings = { worker_bindings: { 'private-worker-key': { workerId: 'A' } } };
  const masked = httpAuth.脱敏配置对象({ value: bindings });
  ok(!JSON.stringify(masked).includes('private-worker-key'), '[节点绑定泄漏凭据键名]');
  for (const statusCode of [400, 401, 403, 404, 409, 413, 416, 429, 502, 503, 504]) {
    const err = httpAuth.createRouteError({ statusCode, message: '异常路径：' + process.cwd() });
    const result = httpAuth.mapPluginRouteError({ err, fallbackMessage: '处理失败' });
    ok(result.statusCode === statusCode && !result.errorText.includes(process.cwd()), '[明示错误码或路径脱敏异常]');
  }
  const unknown = httpAuth.mapPluginRouteError({ err: new Error('internal'), fallbackMessage: '处理失败' });
  ok(unknown.statusCode === 500 && unknown.errorText === '处理失败', '[未识别异常泄漏]');
  const configYaml = [
    h.DEFAULT_PROBE_YAML, 'server:', '  enabled: true', '  host: 127.0.0.1', '  port: 0',
    '  token: owner-test', '  worker_token: worker-test', '  trusted_proxy_cidrs: [127.0.0.0/8]',
    '  proxy_secret: edge-key', '  invited_users:',
    '    - { id: guest, token: guest-test, allowedWorkspaces: [default], allowedBots: [demo-bot] }',
    '    - { id: other, token: other-test, allowedWorkspaces: [default], allowedBots: [demo-bot] }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'xgai-roles-', configYaml, getFastify }, async ({ app, fastify }) => {
    const api = h.mkApi(fastify!);
    const proxied = api.proxied;
    const me = '/api/auth/me';
    const worker = { token: 'worker-test' };
    const guest = { token: 'guest-test' };
    for (const name of ['x-real-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host',
      'forwarded', 'cf-connecting-ip']) {
      const denied = await api.get(me, { headers: { [name]: '127.0.0.1' } });
      ok(denied.status === 401, '[转发头穿透] ' + name);
    }
    const local = await api.get(me);
    const anonymous = await proxied('GET', me);
    const edge = await proxied('GET', me, { extra: { headers: { 'x-xgai-proxy-secret': 'edge-key' } } });
    const owner = await proxied('GET', me, { token: 'owner-test' });
    const remoteWorker = await proxied('GET', me, worker);
    const overview = await proxied('GET', '/api/ext/overview', worker);
    ok(local.body.isLocal === true && local.body.role === 'boss_admin' && anonymous.status === 401
      && edge.status === 401 && owner.body.isLocal === false && owner.body.viaProxy === true
      && remoteWorker.body.role === 'worker' && overview.status === 200, '[来源与主体鉴权失败]');
    const cfg = h.busRead(app, 'resources', 'config');
    const origin = httpAuth.resolveClientOrigin({ ip: '127.0.0.1', headers: {
      'x-forwarded-for': '203.0.113.9', 'x-xgai-proxy-secret': 'edge-key',
    } }, cfg);
    ok(origin.clientIp === '203.0.113.9' && !origin.isLocal, '[可信代理未隔离来源和权限]');
    const blocked = httpAuth.resolveClientOrigin({ ip: '::1', headers: {} }, {
      ...cfg, raw: { ...cfg.raw, server: { loopback_no_token: false } },
    });
    ok(blocked.viaProxy && !blocked.isLocal, '[禁用免密未生效]');
    for (const pathName of [me, '/api/shares', '/vgr/api/health']) {
      const wrong = await Promise.all([
        api.get(pathName, { headers: { authorization: 'Bearer wrong' } }),
        api.get(pathName, { headers: { 'x-api-key': 'wrong' } }),
        api.get(pathName + '?token='), api.get(pathName + '?token=bad'),
        proxied('GET', pathName + '?token=bad', { token: 'owner-test' }),
      ]);
      ok(wrong.every((res) => res.status === 401), '[错误凭据回退放行] ' + pathName);
    }
    for (const urlPath of ['/api/fs/open-local', '/api/dev/open-in-vscode', '/api/dev/open-prompts-dir']) {
      const denied = await proxied('POST', urlPath);
      const remoteAdmin = await proxied('POST', urlPath, { token: 'owner-test' });
      ok([401, 403].includes(denied.status) && remoteAdmin.status === 403, '[代理调用本机动作] ' + urlPath);
    }
    const matrix: [h.HttpMethod, string][] = [
      ['PATCH', '/api/settings'], ['GET', '/api/settings'], ['POST', '/api/bots'], ['PATCH', '/api/bots/demo-bot'],
      ['POST', '/api/tools/execute'], ['GET', '/api/fs/inspect'], ['POST', '/api/ui/action'],
      ['POST', '/api/ui/control'], ['POST', '/api/approvals/1/decide'], ['POST', '/api/d3runtime/install'],
      ['GET', '/api/ear/pairings'], ['POST', '/api/ear/scan-now'], ['GET', '/api/prompts/file'],
    ];
    for (const [method, route] of matrix) {
      const checks = await Promise.all([proxied(method, route, worker), proxied(method, route, guest)]);
      ok(checks.every((res) => res.status === 403), '[管理接口角色越权] ' + route);
    }
    const skill = await proxied('GET', '/SKILL.md');
    const health = await proxied('GET', '/api/health');
    const minimal = { ok: true, status: 'ok', publicDownloadEnabled: true };
    ok(skill.status === 401 && health.raw === JSON.stringify(minimal), '[公网暴露了技能或主机诊断信息]');
    const bots = await proxied('GET', '/api/bots', guest);
    const deniedBot = await proxied('GET', '/api/bots/bare-bot/messages', guest);
    const deniedWs = await proxied('GET', '/api/workspaces/other/files', guest);
    ok(h.toObjList(bots.body.bots).length === 1 && deniedBot.status === 403 && deniedWs.status === 403,
      '[受邀用户机器人或工作区越权]');
    h.onReply(app, '受邀用户探针', () => '隔离测试');
    const posted = await proxied('POST', '/api/message/async', { ...guest, extra: {
      payload: { text: '测试个人会话', botId: 'demo-bot', noMerge: true, executionMode: 'auto' },
    } });
    const sid = h.field(posted.body, 'sessionId');
    const pathSid = '/api/sessions/' + sid;
    const own = await proxied('GET', pathSid, guest);
    const other = await proxied('GET', pathSid, { token: 'other-test' });
    const sess = h.getProbeSession(app, sid);
    ok(posted.status === 202 && own.status === 200 && other.status === 403 && sess?.row.meta.isOwner === false
      && sess.row.meta.executionMode === 'approve', '[受邀用户会话隔离失效]');
    await checkRestrictedSocket(h.busRead(app, 'webApi', 'baseUrl'), errors);
  });
}

async function checkRestrictedSocket(base: string, errors: string[]) {
  const options = { path: '/api/socket.io', reconnection: false, extraHeaders: { 'x-forwarded-for': '203.0.113.9' } };
  const anonymous = ioClient(base, options);
  const worker = ioClient(base, { ...options, auth: { token: 'worker-test' } });
  try {
    const rejected = new Promise<boolean>((resolve) => {
      anonymous.once('connect_error', () => resolve(true));
      anonymous.once('connect', () => resolve(false));
    });
    const denied = new Promise<boolean>((resolve) => {
      worker.once('connect', () => worker.emit('sub', 'settings'));
      worker.once('sub:error', (data: unknown) => resolve(h.obj(data).status === 403));
      worker.once('connect_error', () => resolve(false));
    });
    const result = await Promise.race([Promise.all([rejected, denied]), h.sleep(3000)]);
    if (!result || !result.every(Boolean)) errors.push('[Socket.IO 反代或受限主题隔离失败]');
  } finally {
    anonymous.disconnect();
    worker.disconnect();
  }
}

/** 检查本机回环鉴权边界与 1 秒连发合并回执契约。 */
export async function 检查本机来源校验({ errors, getFastify }: h.ProbeInput): Promise<void> {
  await checkRoleBoundaries({ errors, getFastify });
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-p0-origin-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!);
    ok(!httpAuth.是否本机回环地址(undefined) && !httpAuth.是否本机回环地址(''), '[回环判定漏洞]');
    const loc = await api.get('/api/bots');
    const rem = await api.remote('GET', '/api/bots');
    ok(loc.status === 200 && rem.status === 401, `[回环鉴权异常] ${String(loc.status)}/${String(rem.status)}`);

    h.onReply(app, 'answerMergedProbe', () => '合并回执探针回复');
    const [r1, r2] = await Promise.all([
      api.post('/api/message/async', { text: '片段甲', bot: 'demo-bot' }),
      api.post('/api/message/async', { text: '片段乙', bot: 'demo-bot' }),
    ]);
    ok(r1.status === 202 && r2.status === 202, '[合并回执异常] 非 202');
    const bodies = [r1.body, r2.body];
    const mArr = bodies.filter((b) => b.merged === true);
    const tArr = bodies.filter((b) => b.merged === false);
    if (mArr.length !== 1 || tArr.length !== 1) { errors.push('[合并回执异常] 预期 1 merged + 1 tail'); return; }
    const mBody = mArr[0];
    const tSid = h.field(tArr[0], 'sessionId');
    ok(mBody.accepted === true && h.field(mBody, 'sessionId') === tSid && mBody.mergedInto === tSid &&
      mBody.botId === 'demo-bot' && mBody.botName === '自检助手' && mBody.state === 'merged' && mBody.status === 'merged',
      `[合并回执字段缺失] ${JSON.stringify(mBody)}`);
    await h.waitUntil(() => h.getProbeSession(app, tSid)?.row.state !== 'running', 2000);
  });
}

/** 检查会话地图快照接口、并发波次分组与 forkFromSessionId 分叉血缘持久化。 */
export async function 检查会话地图与分叉血缘({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-p0-map-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!);
    h.onModel(app, 'answerSessionMapProbe', (req) => {
      const hasTool = req.messages.some((m) => m.role === 'toolResult');
      const txt = req.messages.find((m) => m.role === 'user')?.text ?? '';
      if (!hasTool && txt.startsWith('母会话')) {
        req.answer = h.ans('', [{ id: 'tc_map_1', name: 'listRunningSessions', arguments: {} }]);
        return;
      }
      req.answer = h.ans(txt.startsWith('分叉') ? '分叉会话回复' : '母会话回复');
    });
    const sessionsMapResult = await api.remote('GET', '/api/sessions/map');
    ok(sessionsMapResult.status === 401, '[地图鉴权漏洞]');

    const resA = await api.post('/api/message/async', { text: '母会话：请对比方案A与方案B', bot: 'demo-bot' });
    const rootId = h.field(resA.body, 'sessionId');
    if (resA.status !== 202 || !/^\d{20}$/u.test(rootId)) { errors.push(`[地图探针] 母会话失败 ${resA.raw}`); return; }
    if (!(await h.waitDone(app, rootId, 3000))) { errors.push('[地图探针] 母会话未完成'); return; }
    const rootSessInitial = h.getProbeSession(app, rootId);
    const rootTitle = String(rootSessInitial?.读取扩展数据('title') ?? '').trim();
    ok(rootTitle.length > 0, '[会话初始标题缺失] 新建前台会话未写入可读标题');

    const followRes = await api.post('/api/message/async', { text: '继续追问：请补充成本对比', bot: 'demo-bot' });
    const reusedId = h.field(followRes.body, 'sessionId');
    const reusedBaseLen = Number(followRes.body.baseTranscriptLen ?? 0);
    ok(followRes.status === 202 && reusedId === rootId && reusedBaseLen >= 2,
      `[256K 持续复用失败] reusedId=${reusedId} rootId=${rootId} baseLen=${String(reusedBaseLen)}`);
    if (!(await h.waitDone(app, rootId, 3000))) { errors.push('[地图探针] 复用续聊未完成'); return; }

    await h.sleep(1100);
    const sibRes = await api.post('/api/message/async', {
      text: '并发兄弟会话：同步检查性能指标', bot: 'demo-bot', newSession: true,
    });
    const sibId = h.field(sibRes.body, 'sessionId');
    ok(/^\d{20}$/u.test(sibId) && sibId !== rootId, `[显式新开会话失败] sibId=${sibId} rootId=${rootId}`);
    if (!(await h.waitDone(app, [rootId, sibId], 3000))) { errors.push('[地图探针] 并发会话未完成'); return; }
    const rootSess = h.getProbeSession(app, rootId);
    const rootMsgsBefore = rootSess?.messages.length ?? 0;

    const messageAsyncResult = await api.post('/api/message/async', { text: '无效分叉',
      bot: 'demo-bot', forkFromSessionId: 'bad-id' });
    ok(messageAsyncResult.status === 400, '[分叉校验失效]');
    const forkRes = await api.post('/api/message/async', { text: '分叉追问：方案B', bot: 'demo-bot',
      forkFromSessionId: rootId });
    const forkId = h.field(forkRes.body, 'sessionId');
    if (forkRes.status !== 202 || !/^\d{20}$/u.test(forkId) || forkId === rootId) { errors.push('[分叉提交失败]'); return; }
    if (!(await h.waitDone(app, forkId, 3000))) { errors.push('[分叉探针] 分叉会话未完成'); return; }
    ok((rootSess?.messages.length ?? 0) === rootMsgsBefore, '[分叉隔离违例]');

    const mapRes = await api.get('/api/sessions/map?botId=demo-bot&limit=120');
    const nodes = h.toObjList(mapRes.body.nodes);
    const edges = h.toObjList(mapRes.body.edges);
    const nRoot = nodes.find((n) => n.id === rootId);
    const nSib = nodes.find((n) => n.id === sibId);
    const nFork = nodes.find((n) => n.id === forkId);
    if (mapRes.status !== 200 || !nRoot || !nSib || !nFork) { errors.push('[地图节点缺失]'); return; }
    ok(nRoot.concurrentGroup === nSib.concurrentGroup, '[并发波次分组失效]');
    ok(Number(nRoot.toolCallCount) >= 1 && String(nRoot.promptPreview).length > 0, '[地图节点摘要缺失]');
    ok(nFork.forkFromSessionId === rootId, '[分叉元数据缺失]');
    ok(edges.some((e) => e.kind === 'fork' && e.source === rootId && e.target === forkId), '[分叉连线缺失]');
  });
}

/** 检查 20 位单调编号同毫秒连续递增与配置脱敏补全。 */
export function 检查单调编号与配置脱敏({ errors }: h.ErrInput): void {
  const ok = h.mkOk(errors);
  const now = new Date();
  const ids = Array.from({ length: 20 }, () => recordUtils.generateId20(now));
  ok(new Set(ids).size === 20, '[ID20 碰撞]');
  for (let i = 0; i < ids.length; i += 1) {
    ok(/^\d{20}$/u.test(ids[i]), `[ID20 格式违例] ${ids[i]}`);
    if (i > 0) ok(ids[i] > ids[i - 1], `[ID20 非递增] ${ids[i - 1]} >= ${ids[i]}`);
  }
  const masked = JSON.stringify(httpAuth.脱敏配置对象({
    value: {
      api_keys: ['sk-arr-secret-1', 'sk-arr-secret-2'], tokens: ['tok-arr-secret'],
      channels: { feishu: { encrypt_key: 'feishu-enc-key', private_key: 'rsa-private-key' } },
      auth: { cookie: 'sid=abc', credential: 'cred-xyz' },
      providers: { demo: { proxy: 'http://alice:superpass@127.0.0.1:7890',
        base_url: 'https://example.com/@user?email=a@b.com' } },
    },
  }));
  for (const s of ['sk-arr-secret-1', 'sk-arr-secret-2', 'tok-arr-secret', 'feishu-enc-key', 'superpass']) {
    ok(!masked.includes(s), `[脱敏漏网] ${s}`);
  }
  ok(masked.includes('http://***@127.0.0.1:7890'), '[URL 脱敏失败]');
  ok(masked.includes('https://example.com/@user?email=a@b.com'), '[URL 误伤]');
}


// ======================================= 4. 超长会话恢复、模型重试/步数停机与次高档思考能力探测探针 =======================================

/** 检查超长会话重启恢复最新 500 条、MAX(seq) 连续性及停机排干队列。 */
export async function 检查超长会话恢复与停机刷盘({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withTempDir('jimu-p1-store-', async (tempDir) => {
    let sid = '';
    await h.withApp(tempDir, { configYaml: '', extra: { enableLog: false } }, async ({ app }) => {
      const s = h.createProbeSession(app, 'demo-bot', 'cli');
      for (let i = 1; i <= 510; i += 1) s.send(`长会话消息-${String(i)}`);
      sid = s.row.id;
    });
    await h.withApp(tempDir, { configYaml: '', extra: { enableLog: false } }, async ({ app }) => {
      const seed: readonly SessionMessage[] = (await h.busCall(app, 'sessionStore',
        'getSessionDetail', [{ sessionId: sid }]))?.transcript ?? [];
      ok(seed.length === 500, `[恢复条数异常] ${String(seed.length)}`);
      if (seed.length === 500) ok(seed[0]?.text === '长会话消息-11' && seed[499]?.text === '长会话消息-510', '[截取顺序异常]');
      const resumed = h.busCall(app, 'sessions', 'create', [{ id: sid, model: 'demo/m1', seed: { messages: seed } }]);
      resumed.send('重启后追加-511');
      resumed.send('重启后追加-512');
      const after = await h.busCall(app, 'sessionStore', 'getSessionMessages', [{ sessionId: sid }]);
      ok(after.length === 500 && after[499]?.text === '重启后追加-512', '[重启续写异常]');
      const seqRows = h.busCall(app, 'store', 'queryAll',
        [{ sql: 'SELECT seq FROM messages WHERE session_id = ? ORDER BY seq ASC', params: [sid] }]);
      ok(seqRows.length === 512 && seqRows.every((r, idx) => r.seq === idx + 1), '[seq 冲突或落盘丢失]');
    });
  });
}

/** 检查模型 503 重试、400 快败、空 choices/缺 message、超时、步数上限及停机零挂死。 */
export async function 检查模型重试与步数停机({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  let mode = 'retry-503';
  let reqCount = 0;
  let fbPrimaryHits = 0;
  let fbBackupHits = 0;
  await h.withLocalServer((req, res) => {
    reqCount += 1;
    const urlPath = req.url ?? '';
    const jsonEnd = (obj: unknown) => res.writeHead(200,
      { 'content-type': 'application/json' }).end(JSON.stringify(obj));
    if (urlPath.startsWith('/fb-primary/')) { fbPrimaryHits += 1; res.writeHead(401).end('token revoked'); return; }
    if (urlPath.startsWith('/fb-backup/')) {
      fbBackupHits += 1;
      if (mode === 'fb-400') { res.writeHead(400).end('bad request'); return; }
      jsonEnd(h.openAiReply('备用切流成功'));
      return;
    }
    if (mode === 'retry-503') {
      if (reqCount === 1) { res.writeHead(503, { 'retry-after': '0' }).end('busy'); return; }
      jsonEnd(h.openAiReply('重试成功'));
      return;
    }
    if (mode === 'fail-400') { res.writeHead(400).end('bad request'); return; }
      if (mode === 'empty-choices' || mode === 'missing-message') {
        jsonEnd({ choices: mode === 'empty-choices' ? [] : [{}] });
        return;
      }
    if (mode === 'hang') { req.on('close', () => { if (!res.writableEnded) res.end(); }); return; }
    jsonEnd(h.openAiReply('', [{ id: 'tc_loop', type: 'function', function: { name: 'noTool', arguments: '{}' } }]));
  }, async (baseUrl) => {
    const yaml = [
      `providers:\n  fast: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: k, `
        + `timeout_ms: 150, models: [m1] }`,
      `  slow: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: k, timeout_ms: 10000, models: [m1] }`,
      `  fb_primary: { api: openai-completions, base_url: ${baseUrl}/fb-primary, api_key: k, `
        + `models: [m1], fallback_providers: [fb_backup] }`,
      `  fb_backup: { api: openai-completions, base_url: ${baseUrl}/fb-backup, api_key: k, models: [m1] }`,
      'bots:\n  - { id: demo-bot, name: 自检助手, model: fast/m1, workspace: default }',
    ].join('\n');
    await h.withTempDir('jimu-p1-model-', async (tempDir) => {
      await h.withApp(tempDir, { configYaml: yaml, extra: { enableLog: false } }, async ({ app }) => {
        const runTurn = (text: string, model = 'fast/m1', maxSteps?: number) => {
          const s = h.createProbeSession(app, 'demo-bot', 'cli', model);
          if (maxSteps !== undefined) s.写入扩展数据({ key: 'maxSteps', value: maxSteps });
          s.send(text);
          return s.run();
        };
        const rRetry = await runTurn('测试 503 重试');
        ok(rRetry.state === 'done' && rRetry.reply === '重试成功' && reqCount === 2, '[503 重试失败]');
        mode = 'fail-400';
        reqCount = 0;
        const runTurnResult = await runTurn('测试 400 快败');
        ok(runTurnResult.state === 'failed' && reqCount === 1, '[400 快败失效]');
        mode = 'empty-choices';
        const rEmp = await runTurn('测试空 choices');
        ok(rEmp.state === 'failed' && rEmp.reply.includes('choices'), '[200 空 choices 未失败]');
        mode = 'missing-message';
        const rMiss = await runTurn('测试缺 message');
        ok(rMiss.state === 'failed' && rMiss.reply.includes('choice.message'), '[200 缺 message 未失败]');
        mode = 'hang';
        const rTo = await runTurn('测试超时');
        ok(rTo.state === 'failed' && rTo.reply.includes('超时'), '[请求超时失效]');
        mode = 'tool-loop';
        const rMax = await runTurn('测试最大步数', 'fast/m1', 2);
        ok(rMax.state === 'stopped' && rMax.steps === 2, '[步数上限失效]');

        const rFb1 = await runTurn('测试 401 切流', 'fb_primary/m1');
        const rFb2 = await runTurn('测试冷却期直通备用', 'fb_primary/m1');
        ok(rFb1.state === 'done' && rFb1.reply === '备用切流成功' && rFb2.state === 'done' &&
          fbPrimaryHits === 1 && fbBackupHits === 2,
          `[上游故障转移或冷却池失效] p=${String(fbPrimaryHits)} b=${String(fbBackupHits)}`);
        mode = 'fb-400';
        const runTurnResult2 = await runTurn('测试备用 400 快败', 'fb_primary/m1');
        ok(runTurnResult2.state === 'failed' && fbPrimaryHits === 1, '[备用链 400 快败失效]');
      });

      // 2. 验证挂起请求下应用优雅停机可在 2 秒内中止收敛零挂死
      mode = 'hang';
      await h.withApp(tempDir, { configYaml: yaml, withWeb: true, extra: { enableLog: false } }, async ({ app }) => {
        const sSlow = h.createProbeSession(app, 'demo-bot', 'cli', 'slow/m1');
        sSlow.send('测试停机零挂死');
        const pRun = sSlow.run();
        await h.sleep(30);
        const t0 = Date.now();
        await app.close();
        const elapsed = Date.now() - t0;
        await pRun;
        ok(elapsed <= 2000 && sSlow.row.state === 'stopped', `[停机挂死] ${String(elapsed)}ms`);
      });
    });
  });
}

/** 校验次高档默认思考强度计算、GET /api/models 能力探测缓存及前后台自动应用。 */
export async function checkSecondHighestAndModelCatalogProbes(errors: string[]): Promise<void> {
  const ok = h.mkOk(errors);
  const cases = [
    { levels: ['none', 'low', 'high', 'max'], exp: 'high' },
    { levels: ['low', 'medium', 'high', 'xhigh', 'max'], exp: 'xhigh' },
    { levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], exp: 'max' },
    { levels: ['off', 'high'], exp: 'high' }, { levels: [], exp: '' },
  ];
  for (const c of cases) {
    const act = recordUtils.computeSecondHighestThinkingLevel({ levels: c.levels });
    ok(act === c.exp, `[次高档计算错误] ${c.exp}!=${act}`);
  }

  let probeHits = 0;
  const seenPosts: Record<string, unknown>[] = [];
  await h.withJsonServer(({ method, path: p, body }) => {
    if (method === 'POST') seenPosts.push(body);
    if (method === 'GET' && p.endsWith('/models')) {
      probeHits += 1;
      return {
        object: 'list',
        data: [
          { id: 'workbuddy/deepseek-v4.1-flash', reasoning: true, reasoning_levels: ['none', 'low', 'high', 'max'] },
          { id: 'minimax-code/MiniMax-M3.1-Flash', reasoning: true, reasoning_levels: ['low',
            'medium', 'high', 'xhigh', 'max'] },
          { id: 'codex/gpt-6.2-sol', reasoning: true, supported_reasoning_levels: ['low',
            'medium', 'high', 'xhigh', 'max', 'ultra'].map((effort) => ({ effort })) },
          { id: 'openrouter/flint', reasoning: false, reasoning_levels: [] },
        ],
      };
    }
    return h.openAiReply('cap-ok', []);
  }, async (baseUrl) => {
    const yaml = [
      `providers:\n  magpie:\n    api: openai-completions\n    base_url: ${baseUrl}/v1\n    api_key: k-cap`,
      '    models: [workbuddy/deepseek-v4.1-flash, minimax-code/MiniMax-M3.1-Flash, '
        + 'codex/gpt-6.2-sol, openrouter/flint, static/fallback-m]',
      '    model_meta:\n      static/fallback-m:\n        thinking: [off, high]',
      '  external:\n    api: external-relay\n    models: [XiaoHe]',
      'workspaces:\n  ws-cap: { name: 能力探测工作区, default_bot_id: bot-sol }',
      'bots:\n  - { id: bot-sol, name: 索尔, model: magpie/codex/gpt-6.2-sol, workspace: ws-cap }',
      '  - { id: bot-xiaohe, name: 萧何, model: external/XiaoHe, workspace: ws-cap }',
    ].join('\n');
    await h.withProbeApp({ prefix: 'jimu-cap-models-', configYaml: yaml, withWeb: true }, async ({ app }) => {
      const api = h.mkApi(h.getTestFastify(app.ctx));
      const m1 = await api.get('/api/models');
      const m2 = await api.get('/api/models');
      const byId = new Map(h.toObjList(m1.body.models).map((m) => [h.field(m, 'id'), m]));
      const expectedDef: Record<string, string> = {
        'magpie/workbuddy/deepseek-v4.1-flash': 'high', 'magpie/minimax-code/MiniMax-M3.1-Flash': 'xhigh',
        'magpie/codex/gpt-6.2-sol': 'max', 'magpie/openrouter/flint': '',
        'magpie/static/fallback-m': 'high', 'external/XiaoHe': '',
      };
      ok(m1.status === 200 && m2.status === 200 && probeHits === 1, `[GET /api/models 缓存异常] hits=${String(probeHits)}`);
      for (const [id, exp] of Object.entries(expectedDef)) ok(byId.get(id)?.defaultReasoningLevel === exp,
        `[GET /api/models 能力异常] ${id}`);

      const aSol = await api.post('/api/message/async', { text: '默认次高档测试', botId: 'bot-sol' });
      const aXh = await api.post('/api/message/async', { text: '中继不传思考档位', botId: 'bot-xiaohe' });
      const wsSol = await api.post('/api/workspaces/ws-cap/sessions', { text: '工作区次高档', botId: 'bot-sol' });
      ok(aSol.body.thinkingEffort === 'max' && aXh.body.thinkingEffort === 'default' &&
        wsSol.body.thinkingEffort === 'max', '[默认次高档应用失败]');

      await h.waitDone(app, [h.field(aSol.body, 'sessionId'), h.field(wsSol.body, 'sessionId')], 3000);
      const sent = seenPosts.find((p) => Array.isArray(p.messages) &&
        p.messages.some((m) => h.obj(m).content === '默认次高档测试'));
      ok(sent?.reasoning_effort === 'max', '[model-runner 次高档透传失败]');

      const childEfforts: unknown[] = [];
      h.onModel(app, 'captureCapWorkEffort', (req) => {
        if (req.session.row.kind === 'work') {
          childEfforts.push(req.session.读取扩展数据('thinkingEffort'));
          req.answer = h.ans('work-cap-ok');
        }
      });
      const mmF = h.busCall(app, 'sessions', 'create', [{ kind: 'front',
        model: 'magpie/minimax-code/MiniMax-M3.1-Flash', meta: { botId: 'bot-sol' } }]);
      const xhF = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'external/XiaoHe',
        meta: { botId: 'bot-xiaohe' } }]);
      await h.withRunning([mmF, xhF], async () => {
        await h.execTool(app, mmF, 'create_work_session', { task: 'mm任务' });
        await h.execTool(app, xhF, 'create_work_session', { task: 'xh任务' });
      });
      ok(childEfforts[0] === 'xhigh' && childEfforts[1] === 'default',
        `[create_work_session 次高档异常] ${JSON.stringify(childEfforts)}`);
    });
  });
}
