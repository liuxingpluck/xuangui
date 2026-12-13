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
import { Database } from 'bun:sqlite';
import * as drizzle from 'drizzle-orm';
import type * as fastify from 'fastify';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as httpAuth from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as modelRunnerPlugin from '../../src/plugins/model-runner/Index.ts';
import * as botChatArchive from '../../src/plugins/session-store/ChatArchive.ts';
import * as sessionSchema from '../../src/plugins/session-store/Schema.ts';
import type { ChatRequest, SessionMessage } from '../../src/types/Types.ts';
import * as channelPathUtils from '../../src/utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';
import * as h from './ProbeHarness.ts';

//==========================================================
//  1. 共享辅助与两级日志 / 存储 / HTTP 核心闭环探针
//==========================================================

/** 源码根目录（`src/`）绝对路径。 */
const SRC_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..', 'src');

/** 统计字符串中精确子串出现的次数。 */
function countSubstr(text: string, needle: string): number {
  return needle.length === 0 ? 0 : text.split(needle).length - 1;
}

/** 等待中止信号触发或超时返回。 */
function waitForAbort(signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => { const timer = setTimeout(resolve, timeoutMs);
    signal.addEventListener('abort', () => { clearTimeout(timer);
        resolve();
      }, { once: true });
  });
}

/** 实测 Bus 两级日志结构：总日志仅记 [SESSION] 指针行，单会话切片日志承接该会话全部轨迹。 */
export async function 检查两级会话日志(errors: string[]): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-twolevel-', configYaml: '', enableStore: false, logDir: undefined,
      extra: { logDir: undefined } }, async ({ app }) => { ok(/jimu-\d{8}\.log$/u.test(app.bus.trace.logFilePath)
        && fs.existsSync(app.bus.trace.logFilePath), `[两级日志失效] 未创建按天总日志：${app.bus.trace.logFilePath}`);
      const session = h.busCall(app, 'sessions', 'create', [{ model: 'xiaomi/mimo-v2.6-flash' }]);
      const sid = session.row.id;
      const slicePath = h.busCall(app, 'sessions', 'getLogPath', [sid]);
      ok(slicePath.endsWith(path.join('sessions', `${sid}.log`)), `[切片路径不一致] ${slicePath}`);

      const asyncReason = '验证 ALS 异步上下文自动归属切片日志';
      await app.bus.trace.RunWithScope({ scopeId: sid, fn: async () => {
          await Promise.resolve();
          app.bus.CallFn({ from: 'check', plugin: 'resources', fn: 'resolveModel', args: ['xiaomi/mimo-v2.6-flash'],
            reason: asyncReason });
        } });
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
export async function 检查存储与HTTP渠道(input: {
  readonly errors: string[]; /** 错误收集数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const secretApiKey = 'demo-secret-key-should-mask';
  const secretToken = 'demo-server-token-should-mask';
  const yaml = [
    'providers:\n  demo:\n    api: openai-completions\n    base_url: http://127.0.0.1:9/v1',
    `    api_key: ${secretApiKey}\n    models: [m1]`,
    'bots:\n  - { id: demo-bot, name: 自检助手, model: demo/m1, system_prompt: 你是积木自检助手, workspace: default }',
    `server:\n  token: ${secretToken}`].join('\n');

  await h.withTempDir('jimu-store-http-', async (tempDir) => {
    // 1. 预置旧版 SQLite 表数据，并启动应用校验 Store 账本、读写与历史消息回填
    const legacyTs = Date.now() - 60_000;
    const seedDb = new Database(path.join(tempDir, 'jimu.db'));
    try {
      seedDb.exec(sessionSchema.SESSIONS_CREATE_SQL);
      seedDb.exec(sessionSchema.MESSAGES_CREATE_SQL);
      seedDb.exec(sessionSchema.BOT_MESSAGES_CREATE_SQL);
      seedDb.run('INSERT INTO sessions (id,bot_id,bot_name,workspace,workspace_id,kind,channel,model,state,steps,' +
          'reply,meta_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ['20250101000000000001',
          'demo-bot', '自检助手', 'default', 'default', 'front', 'http', 'demo/m1', 'done', 1, '旧回复', '{}', legacyTs,
          legacyTs + 1]);
      seedDb.run(
        'INSERT INTO messages (id,session_id,seq,role,text,tool_calls_json,tool_call_id,is_error,timestamp)' +
          ' VALUES (?,?,?,?,?,?,?,?,?)',
        ['20250101000000000002', '20250101000000000001', 1, 'user', '旧表历史消息-兼容回填', '', '', 0, legacyTs]);
    } finally { seedDb.close(true);
    }

    const app = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false } });
    try {
      const dbPath = h.busRead(app, 'store', 'dbPath');
      ok(dbPath.endsWith('jimu.db'), `[Store 路径违例] ${dbPath}`);
      const ledger = h.busCall(app, 'store', 'queryAll',
        [{ sql: 'SELECT table_name FROM _store_tables ORDER BY table_name' }]);
      const tNames = ledger.map((r) => h.str(r.table_name));
      for (const t of ['sessions', 'messages', 'bot_messages', 'web_preferences']) {
        ok(tNames.includes(t), `[Store 账本缺失] ${t}`);
      }
      h.busCall(app, 'store', 'registerTable', [{ plugin: 'check',
            name: 'check_probe_items', createSql:
              "CREATE TABLE IF NOT EXISTS check_probe_items (id TEXT PRIMARY KEY, label TEXT NOT NULL, ext_json " +
                "TEXT NOT NULL DEFAULT '{}')",
          }]);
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
          botMsgs[botMsgs.length - 1]?.content === '持久化自检第一条消息', `[bot_messages 兼容失败] ${JSON.stringify(botMsgs)}`);
      const sharedDb = h.busRead(app, 'store', 'db');
      const dRows = sharedDb.select().from(sessionSchema.sessionsTable)
        .where(drizzle.eq(sessionSchema.sessionsTable.id, sess.row.id)).all();
      ok(dRows.length === 1, '[Drizzle 直查失败]');


      // 2. 校验 HTTP 渠道核心路由、回环/令牌鉴权、配置脱敏、日志落盘与静默轮询
      const fastifyInst = getFastify(app.ctx);
      const health = await h.req(fastifyInst, 'GET', '/api/health');
      const navs = health.body.enabledNavs;
      const caps = h.obj(health.body.capabilities);
      ok(health.status === 200 && Array.isArray(navs) && navs.includes('bots') && navs.includes('workspace'),
        '[能力门控失败] enabledNavs');
      ok(caps.tasks === false && caps.workspace === true && caps.arch === false, '[能力门控失败] tasks/arch');
      ok(caps.settings === true && caps.guide === true && caps.theme === true, '[能力门控失败] settings/guide');

      const authLocal = await h.req(fastifyInst, 'GET', '/api/auth/me');
      const authRej = await h.req(fastifyInst, 'GET', '/api/auth/me', undefined, { remoteAddress: '10.20.30.40' });
      const authPass = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/auth/me',
        remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${secretToken}` } });
      ok(authLocal.status === 200 && authRej.status === 401 && authPass.status === 200, '[HTTP 鉴权失败]');

      const botsRes = await h.req(fastifyInst, 'GET', '/api/bots');
      ok(botsRes.status === 200 && botsRes.raw.includes('demo-bot'), '[HTTP Bots 失败]');
      const bmRej = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/bots/demo-bot/messages',
        remoteAddress: '10.20.30.40' });
      const bmOk = await h.req(fastifyInst, 'GET', '/api/bots/demo-bot/messages?limit=50');
      ok(bmRej.status === 401, '[Bot 消息流鉴权漏洞]');
      ok(bmOk.status === 200 && bmOk.body.ok === true && bmOk.body.botId === 'demo-bot' &&
          Array.isArray(bmOk.body.messages) && bmOk.body.messages.length >= 2, `[Bot 消息流接口失败] ${bmOk.raw}`);

      const setRes = await h.req(fastifyInst, 'GET', '/api/settings');
      ok(setRes.status === 200 && setRes.raw.includes('***'), '[HTTP 脱敏失败]');
      ok(!setRes.raw.includes(secretApiKey) && !setRes.raw.includes(secretToken), '[HTTP 密钥泄漏]');

      const pPatch = await h.req(fastifyInst, 'PATCH', '/api/auth/preferences',
        { preferences: { theme: 'dark-tech', guideCompleted: ['bots-first-chat'] } });
      const pGet = await h.req(fastifyInst, 'GET', '/api/auth/preferences');
      ok(pPatch.status === 200 && pGet.status === 200 && pGet.raw.includes('dark-tech'), '[HTTP 偏好失败]');

      const sessRes = await h.req(fastifyInst, 'GET', '/api/sessions');
      ok(sessRes.status === 200 && sessRes.raw.includes('demo-bot'), '[HTTP 会话失败]');
      const sList = Array.isArray(sessRes.body.sessions) ? sessRes.body.sessions : [];
      let targetSid = '';
      if (sList.length > 0) targetSid = h.field(h.obj(sList[0]), 'id');
      if (targetSid.length > 0) {
        const logRej = await h.injectJson(fastifyInst, { method: 'GET', url: `/api/sessions/${targetSid}/log`,
          remoteAddress: '10.20.30.40' });
        const logOk = await h.req(fastifyInst, 'GET', `/api/sessions/${targetSid}/log`);
        const lines = Array.isArray(logOk.body.lines) ? logOk.body.lines : [];
        ok(logRej.status === 401, '[会话日志鉴权漏洞]');
        ok(logOk.status === 200 && logOk.body.ok === true && logOk.body.sessionId === targetSid &&
            lines.some((l) => typeof l === 'string' && l.includes('session/new-message')), `[会话日志接口失败] ${logOk.raw}`);
      }

      const clRej = await h.injectJson(fastifyInst, { method: 'POST', url: '/api/client-logs',
        remoteAddress: '10.20.30.40',
        payload: { entries: [{ tag: 'INFO', from: 'ui', target: 'probe', reason: '未鉴权远端拦截' }] } });
      ok(clRej.status === 401, '[前端日志鉴权漏洞]');
      const clOk = await h.req(fastifyInst, 'POST', '/api/client-logs',
        { entries: [{
              ts: '12:34:56.789', tag: 'ACTION', from: 'bots-chat', target: 'ChatStore.sendMessage',
              reason: '自检验证前端竖线日志落盘', detail: 'x'.repeat(700) }] });
      const webLogFile = h.field(clOk.body, 'logFile');
      const absWebLog = path.resolve(path.dirname(app.bus.trace.logFilePath), path.basename(webLogFile));
      ok(clOk.status === 200 && clOk.body.ok === true && clOk.body.written === 1 &&
          /^logs\/web-\d{8}\.log$/u.test(webLogFile) && fs.existsSync(absWebLog), `[前端日志落盘失败] ${clOk.raw}`);
      if (fs.existsSync(absWebLog)) {
        const firstLine = fs.readFileSync(absWebLog, 'utf8').trim().split(/\r?\n/u)[0] ?? '';
        ok(firstLine.includes('[ACTION]') && firstLine.includes('自检验证前端竖线日志落盘') &&
            firstLine.length <= 500, '[前端日志格式违例]');
      }

      const mapRes = await h.req(fastifyInst, 'GET', '/api/sessions/map?botId=demo-bot');
      ok(mapRes.status === 200, `[地图静默探针] ${String(mapRes.status)}`);
      if (fs.existsSync(app.bus.trace.logFilePath)) {
        const master = fs.readFileSync(app.bus.trace.logFilePath, 'utf8');
        ok(!master.includes('/api/client-logs') && !master.includes('自检验证前端竖线日志落盘'), '[前端日志静默失效]');
        ok(!master.includes('/api/sessions/map'), '[地图轮询静默失效]');
        ok(!master.includes('/api/bots/demo-bot/messages'), '[聊天流轮询静默失效]');
        if (targetSid.length > 0) ok(!master.includes(`/api/sessions/${targetSid}/log`), '[会话日志静默失效]');
      }

      if (fs.existsSync(path.resolve(process.cwd(), 'dist', 'web', 'index.html'))) {
        const htmlRes = await h.req(fastifyInst, 'GET', '/');
        ok(htmlRes.status === 200 && htmlRes.raw.includes('<div id="root">'), '[HTTP 静态托管失败]');
      }

      // 物理删除单条聊天消息与整场会话（含鉴权 401、三表清零、切片日志/归档文件删除及防重生）
      const delSess = h.createProbeSession(app, 'demo-bot', 'web');
      const delSid = delSess.row.id;
      delSess.send('待删第一条消息');
      delSess.send('待删第二条消息');
      await h.busCall(app, 'sessionStore', 'flushSnapshot', []);
      const delSliceLog = h.busCall(app, 'sessions', 'getLogPath', [delSid]);
      const delMsgsBefore = await h.req(fastifyInst, 'GET', '/api/bots/demo-bot/messages?limit=50');
      const delMsgRows = h.toObjList(delMsgsBefore.body.messages).filter((m) => m.sessionId === delSid);
      const firstMsgId = delMsgRows.length > 0 ? h.field(delMsgRows[0] ?? {}, 'id') : '';
      ok(delMsgRows.length === 2 && firstMsgId.length > 0 && fs.existsSync(delSliceLog), '[删除探针前置数据准备失败]');

      const del401 = await h.injectJson(fastifyInst, {
        method: 'DELETE', url: `/api/sessions/${delSid}`, remoteAddress: '10.20.30.40',
      });
      const delMsgOk = await h.req(fastifyInst, 'DELETE', `/api/bots/demo-bot/messages/${firstMsgId}`);
      const delMsg404 = await h.req(fastifyInst, 'DELETE', `/api/bots/demo-bot/messages/${firstMsgId}`);
      ok(del401.status === 401 && delMsgOk.status === 200 && delMsgOk.body.deleted === true && delMsg404.status === 404,
        '[单条聊天消息物理删除或鉴权失败]');

      const delSessOk = await h.req(fastifyInst, 'DELETE', `/api/sessions/${delSid}`);
      const delSessAfter = await h.req(fastifyInst, 'GET', `/api/sessions/${delSid}`);
      const delSess404 = await h.req(fastifyInst, 'DELETE', `/api/sessions/${delSid}`);
      const delMsgsAfter = await h.req(fastifyInst, 'GET', '/api/bots/demo-bot/messages?limit=50');
      const remainForDel = h.toObjList(delMsgsAfter.body.messages).filter((m) => m.sessionId === delSid);
      ok(delSessOk.status === 200 && delSessOk.body.deleted === true && delSessAfter.status === 404
        && delSess404.status === 404 && remainForDel.length === 0 && !fs.existsSync(delSliceLog),
      `[整会话物理删除或防日志重生失败] logExists=${String(fs.existsSync(delSliceLog))}`);
    } finally {
      await app.close();
    }
  });
}

//==========================================================
//  2. Bots 提示词注入、连发合并、并发操控与按天聊天归档探针
//==========================================================

/** 检查三段式系统提示词注入与旧逻辑清理。 */
export async function 检查三段式提示词注入(input: { readonly errors: string[] /** 错误数组 */ }): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-bots-prompt-', withWeb: true }, async ({ app }) => {
    const captured = new Map<string, string[]>();
    h.onModel(app, 'captureSystem', (req) => { captured.set(req.session.row.id, [...req.system]);
        req.answer = { text: 'ok', toolCalls: [] };
      });
    for (const c of [{ botId: 'demo-bot', len: 3, custom: '你是积木自检助手' }, { botId: 'bare-bot', len: 2, custom: '' }]) {
      const sess = h.createProbeSession(app, c.botId, 'cli');
      sess.send('提示词探针');
      await sess.run();
      const sys = captured.get(sess.row.id);
      if (sys === undefined) {
        errors.push(`[提示词缺失] ${c.botId}`);
        continue;
      }
      ok(sys[0] === harnessPrompt.HARNESS_BASE_PROMPT && sys[1] === harnessPrompt.JIMU_OVERRIDE_PROMPT,
        `[提示词段序错误] ${c.botId}`);
      ok(sys.length === c.len, `[提示词段数错误] ${c.botId}`);
      if (c.custom.length > 0) ok(sys[2] === c.custom, `[自定义段缺失] ${c.botId}`);
    }
    const bindings = h.busCall(app, 'resources', 'listEventBindings', ['session/before-model']);
    const mods = bindings.filter((i) => i.module !== 'check-probe').map((i) => i.module);
    ok(mods.join(',') === 'bots', `[提示词重复注入] ${mods.join(',')}`);
    for (const rel of ['Cli.ts', 'plugins/ch_web_api/HttpCore.ts', 'plugins/ch_web_api/Index.ts']) {
      const txt = fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
      ok(!txt.includes('request.system.push') && !txt.includes("'systemPrompt'"), `[旧注入残留] ${rel}`);
    }
  });
}

/** 检查连发合并、隔离域边界、跨秒并发感知与 stopSession 真实停止。 */
export async function 检查连发合并与并发会话操控(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-bots-merge-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    // 1. 挂载可控模型响应，模拟慢任务与调用 listRunningSessions/stopSession 的新任务
    const state = { firstId: '', sawRunning: false };
    h.onModel(app, 'answerConcurrencyProbe', async (req: ChatRequest) => {
        const u = req.messages.find((m) => m.role === 'user');
        if (u === undefined) return;
        if (u.text.startsWith('慢任务')) {
          await waitForAbort(req.signal, 8000);
          throw new Error('探针：上游请求已被中止');
        }
        if (!u.text.startsWith('新任务')) return;
        if (req.messages.some((m) => m.role === 'toolResult')) { req.answer = { text: '已停止前序慢任务', toolCalls: [] };
          return;
        }
        const lastSec = req.system[req.system.length - 1];
        if (lastSec !== undefined && lastSec.includes(state.firstId)) state.sawRunning = true;
        req.answer = { text: '', toolCalls: [{ id: 'probe_list', name: 'listRunningSessions', arguments: {} },
            { id: 'probe_self', name: 'stopSession', arguments: { sessionId: req.session.row.id } },
            { id: 'probe_stop', name: 'stopSession', arguments: { sessionId: state.firstId } }] };
      });
    const fastifyInst = f!;
    try {
      const frags = ['慢任务：片段一', '片段二', '片段三'];
      const resList = await Promise.all(
        frags.map((text) => h.req(fastifyInst, 'POST', '/api/message/async', { text, bot: 'demo-bot' })));
      const ids = resList.map((r) => h.field(r.body, 'sessionId'));
      const merged = resList.filter((r) => r.body.merged === true).length;
      for (const r of resList) ok(r.status === 202, `[连发合并失败] status=${String(r.status)}`);
      state.firstId = ids[0] ?? '';
      ok(/^\d{20}$/u.test(state.firstId) && ids[1] === state.firstId && ids[2] === state.firstId && merged === 2,
        `[连发合并失败] ${ids.join(',')}`);
      const firstSess = h.getProbeSession(app, state.firstId);
      if (firstSess === undefined) {
        errors.push('[连发合并失败] 首会话缺失');
        return;
      }

      const guestVis = h.busCall(app, 'sessions', 'listRunning', [{ botId: 'demo-bot',
        excludeId: '00000000000000000000', scopeKey: 'feishu:guest_1' }]);
      ok(guestVis.length === 0, `[隔离域漏洞] len=${String(guestVis.length)}`);
      ok(firstSess.messages.find((m) => m.role === 'user')?.text === frags.join('\n'), '[连发合并失败] 正文不匹配');


      // 2. 跨秒发起新会话，断言并发感知与 stopSession 精准停止前序慢任务
      await new Promise((r) => setTimeout(r, 1100));
      const secRes = await h.req(fastifyInst, 'POST', '/api/message/async', { text: '新任务：取消刚才的慢任务', bot: 'demo-bot',
      });
      const secondId = h.field(secRes.body, 'sessionId');
      ok(/^\d{20}$/u.test(secondId) && secondId !== state.firstId, `[跨秒并发失败] ${secondId}`);
      const done = await h.waitUntil(() => h.getProbeSession(app, secondId)?.row.state === 'done', 3000);
      await new Promise((r) => setTimeout(r, 100));
      ok(done, '[跨秒并发失败] 第二个会话未在 3 秒内完成');
      ok(state.sawRunning, '[运行中感知失败] 未含前序运行中会话 ID');
      ok(firstSess.row.state === 'stopped', '[stopSession 失败] 非 stopped');
      ok(firstSess.row.reply === '已被同机器人的新会话停止', `[停止原因被覆盖] ${firstSess.row.reply}`);
      const second = h.getProbeSession(app, secondId);
      if (second === undefined) {
        errors.push('[跨秒并发失败] 找不到第二个会话');
        return;
      }
      ok(second.messages.find((m) => m.toolCallId === 'probe_list')?.text.includes(state.firstId) === true,
        '[listRunningSessions 失败]');
      ok(second.messages.find((m) => m.toolCallId === 'probe_self')?.isError === true, '[stopSession 越权]');
      ok(second.messages.find((m) => m.toolCallId === 'probe_stop')?.text.includes('已停止') === true,
        '[stopSession 失败]');
    } finally {
      const leftover = h.getProbeSession(app, state.firstId);
      if (leftover?.row.state === 'running') leftover.stop('自检收尾');
    }
  });
}

/** 检查聊天按天归档、并发不丢行、防路径穿越及飞书 OpenID 纳管路由优先级。 */
export async function 检查聊天归档(input: { readonly errors: string[] /** 错误数组 */ }): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-chat-archive-', withWeb: true }, async ({ app, tempDir }) => {
    // 1. 并发写入 30 条 Web 消息、1 条 CLI 消息及路径穿越样本，断言落盘顺序与目录隔离
    const channelsRoot = path.join(tempDir, 'channels');
    const webSess = h.createProbeSession(app, 'demo-bot', 'http');
    for (let i = 0; i < 30; i += 1) webSess.send(`归档并发第${String(i)}条`);
    h.createProbeSession(app, 'cli-only-bot', 'cli').send('CLI 消息统一归档到 channels 目录');
    h.createProbeSession(app, '../evil', 'http').send('恶意路径不应落盘');

    const nowMs = Date.now();
    const archFile = botChatArchive.resolveArchivePath({ rootDir: channelsRoot, botId: 'demo-bot', timestamp: nowMs,
    });
    const cliFile = botChatArchive.resolveArchivePath({ rootDir: channelsRoot, botId: 'cli-only-bot',
      timestamp: nowMs });
    ok(/[\\/]channels[\\/]ch_bot_demo-bot[\\/]\d{4}-\d{2}-\d{2}[\\/]chat\.md$/u.test(archFile),
      `[归档路径违例] ${archFile}`);

    const countBlocks = (fp: string): number => {
      if (!fs.existsSync(fp)) return 0;
      return countSubstr(fs.readFileSync(fp, 'utf8'), '· 用户 ·');
    };
    const written = await h.waitUntil(() => countBlocks(archFile) === 30 && countBlocks(cliFile) === 1, 3000);
    ok(written, '[归档丢行] 3 秒内未写满 30 条 Web 消息及 1 条 CLI 消息');
    if (fs.existsSync(archFile)) {
      const txt = fs.readFileSync(archFile, 'utf8');
      ok(txt.startsWith('# ch_bot_demo-bot · '), '[归档格式违例]');
      let lastPos = -1;
      for (let i = 0; i < 30; i += 1) {
        const pos = txt.indexOf(`归档并发第${String(i)}条`);
        if (pos <= lastPos) {
          errors.push(`[归档乱序] 第 ${String(i)} 条缺失或乱序`);
          break;
        }
        lastPos = pos;
      }
    }
    ok(!fs.existsSync(path.join(channelsRoot, 'web')), '[冗余目录残留] channels/web');
    ok(!fs.existsSync(path.join(tempDir, 'evil')) && !fs.existsSync(path.join(channelsRoot, 'evil')),
      '[路径穿越] ../evil');
    for (const bad of ['..', '../evil', 'a/b', 'a\\b', 'C:', 'x\u0000y', '']) {
      ok(botChatArchive.resolveArchivePath({ rootDir: channelsRoot, botId: bad, timestamp: nowMs }).length === 0,
        `[路径穿越] ${bad}`);
    }


    // 2. 校验飞书 OpenID 纳管配置热更新与路由匹配优先级
    const updBot = h.busCall(app, 'resources', 'updateBotConfig', [{ botId: 'demo-bot',
      patch: { feishuOpenIds: ['ou_probe_user_1', 'oc_probe_grp_1'] } }]);
    const liveCfg = h.busRead(app, 'resources', 'config');
    const byChat = channelPathUtils.resolveBoundFeishuBot({ bots: liveCfg.bots, chatId: 'oc_probe_grp_1',
      senderOpenId: 'ou_other' });
    const byUser = channelPathUtils.resolveBoundFeishuBot({ bots: liveCfg.bots, chatId: 'oc_other',
      senderOpenId: 'ou_probe_user_1' });
    const scope = channelPathUtils.resolveMemoryScope({ config: liveCfg, botId: 'demo-bot' });
    ok(Array.isArray(updBot.feishuOpenIds) && updBot.feishuOpenIds.length === 2 &&
        byChat?.id === 'demo-bot' && byUser?.id === 'demo-bot' && scope === 'bot_demo-bot', '[飞书 OpenID 纳管自检失败]');
  });
}

//==========================================================
//  3. 工具链补全、回环鉴权、会话地图分叉与配置脱敏探针
//==========================================================

/** 检查孤儿 tool_calls 补全、serial 不短路与 first 仍短路。 */
export async function 检查工具链补全与串行不短路(input: {
  readonly errors: string[]; /** 错误数组 */
}): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-p0-tools-' }, async ({ app }) => {
    const counters = { gateLater: 0, firstLeak: 0 };
    let targetId = '';
    h.onModel(app, 'answerThreeTools', (req) => {
        if (req.session.row.id !== targetId) return;
        req.answer = { text: '', toolCalls: [{ id: 'o1', name: 'noSuchTool', arguments: {} },
            { id: 'o2', name: 'noSuchTool', arguments: {} }, { id: 'o3', name: 'noSuchTool', arguments: {} }] };
      });
    app.bus.On({ module: 'check-probe', event: 'session/before-tool', handlerName: 'returnsNonEmpty',
      reason: 'serial 返非空', handler: () => 1 as unknown as void });
    app.bus.On({ module: 'check-probe', event: 'session/before-tool', handlerName: 'mustStillRun',
      reason: 'serial 续行', handler: () => { counters.gateLater += 1; } });
    app.bus.On({ module: 'check-probe', event: 'session/call-model', handlerName: 'mustNotRun', reason: 'first 短路验证',
      handler: () => { counters.firstLeak += 1;
        return true;
      } });
    app.bus.On({ module: 'check-probe', event: 'session/after-tool', handlerName: 'stopAtFirstTool', reason: '关口四喊停',
      handler: (done) => { if (done.call.id === 'o1') done.stop = '自检：首个工具后喊停'; } });

    const sess = h.createProbeSession(app, 'demo-bot', 'cli');
    targetId = sess.row.id;
    sess.send('触发三个工具调用');
    await sess.run();

    const rIds = sess.messages.filter((m) => m.role === 'toolResult' && m.toolCallId !== undefined)
      .map((m) => m.toolCallId);
    ok(rIds.join(',') === 'o1,o2,o3', `[孤儿 tool_calls] 实际：${rIds.join(',')}`);
    ok(sess.row.state === 'stopped', `[孤儿 tool_calls] state=${sess.row.state}`);
    const ser = modelRunnerPlugin.buildOpenAiMessages({ systemPrompts: [], messages: sess.messages });
    ok(ser.filter((i) => i.role === 'tool').length === 3, '[孤儿 tool_calls] 序列化 tool 消息非 3 条');
    ok(counters.gateLater === 1, `[serial 短路] gateLater=${String(counters.gateLater)}`);
    ok(counters.firstLeak === 0, '[first 短路失效]');
  });
}

/** 检查本机回环鉴权边界与 1 秒连发合并回执契约。 */
export async function 检查本机来源校验(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-p0-origin-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    const fastifyInst = f!;
    ok(!httpAuth.是否本机回环地址(undefined) && !httpAuth.是否本机回环地址(''), '[回环判定漏洞]');
    const loc = await h.req(fastifyInst, 'GET', '/api/bots');
    const rem = await h.req(fastifyInst, 'GET', '/api/bots', undefined, { remoteAddress: '10.20.30.40' });
    ok(loc.status === 200 && rem.status === 401, `[回环鉴权异常] ${String(loc.status)}/${String(rem.status)}`);

    h.onModel(app, 'answerMergedProbe', (req) => { req.answer = { text: '合并回执探针回复', toolCalls: [] }; });
    const [r1, r2] = await Promise.all([
      h.req(fastifyInst, 'POST', '/api/message/async', { text: '片段甲', bot: 'demo-bot' }),
      h.req(fastifyInst, 'POST', '/api/message/async', { text: '片段乙', bot: 'demo-bot' })]);
    ok(r1.status === 202 && r2.status === 202, '[合并回执异常] 非 202');
    const bodies = [r1.body, r2.body];
    const mArr = bodies.filter((b) => b.merged === true);
    const tArr = bodies.filter((b) => b.merged === false);
    if (mArr.length !== 1 || tArr.length !== 1) {
      errors.push('[合并回执异常] 预期 1 merged + 1 tail');
      return;
    }
    const mBody = mArr[0];
    const tSid = h.field(tArr[0], 'sessionId');
    const mSid = h.field(mBody, 'sessionId');
    ok(mBody.accepted === true && mSid === tSid && mBody.mergedInto === tSid &&
        mBody.botId === 'demo-bot' && mBody.botName === '自检助手' && mBody.state === 'merged' &&
        mBody.status === 'merged', `[合并回执字段缺失] ${JSON.stringify(mBody)}`);
    await h.waitUntil(() => h.getProbeSession(app, tSid)?.row.state !== 'running', 2000);
  });
}

/** 检查会话地图快照接口、并发波次分组与 forkFromSessionId 分叉血缘持久化。 */
export async function 检查会话地图与分叉血缘(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-p0-map-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    // 1. 校验地图接口鉴权，并发起母会话与同波次并发兄弟会话
    const fastifyInst = f!;
    h.onModel(app, 'answerSessionMapProbe', (req) => {
        const hasTool = req.messages.some((m) => m.role === 'toolResult');
        const txt = req.messages.find((m) => m.role === 'user')?.text ?? '';
        if (!hasTool && txt.startsWith('母会话')) {
          req.answer = { text: '', toolCalls: [{ id: 'tc_map_1', name: 'listRunningSessions', arguments: {} }] };
          return;
        }
        req.answer = { text: txt.startsWith('分叉') ? '分叉会话回复' : '母会话回复', toolCalls: [] };
      });
    const rej = await h.req(fastifyInst, 'GET', '/api/sessions/map', undefined, { remoteAddress: '10.20.30.40' });
    ok(rej.status === 401, '[地图鉴权漏洞]');

    const resA = await h.req(fastifyInst, 'POST', '/api/message/async', { text: '母会话：请对比方案A与方案B', bot: 'demo-bot' });
    const rootId = h.field(resA.body, 'sessionId');
    if (resA.status !== 202 || !/^\d{20}$/u.test(rootId)) {
      errors.push(`[地图探针] 母会话失败 ${resA.raw}`);
      return;
    }

    await new Promise((r) => setTimeout(r, 1100));
    const resB = await h.req(fastifyInst, 'POST', '/api/message/async', { text: '并发兄弟会话：同步检查性能指标', bot: 'demo-bot' });
    const sibId = h.field(resB.body, 'sessionId');
    const bothDone = await h.waitUntil(() => h.getProbeSession(app, rootId)?.row.state === 'done' &&
        h.getProbeSession(app, sibId)?.row.state === 'done', 3000);
    if (!bothDone) {
      errors.push('[地图探针] 并发会话未完成');
      return;
    }
    const rootSess = h.getProbeSession(app, rootId);
    const rootMsgsBefore = rootSess?.messages.length ?? 0;


    // 2. 校验非法/合法分叉请求、母会话隔离及会话地图并发波次与 fork 边组装
    const badFork = await h.req(fastifyInst, 'POST', '/api/message/async', { text: '无效分叉', bot: 'demo-bot',
      forkFromSessionId: 'bad-id' });
    ok(badFork.status === 400, '[分叉校验失效]');
    const forkRes = await h.req(fastifyInst, 'POST', '/api/message/async', { text: '分叉追问：方案B', bot: 'demo-bot',
      forkFromSessionId: rootId });
    const forkId = h.field(forkRes.body, 'sessionId');
    if (forkRes.status !== 202 || !/^\d{20}$/u.test(forkId) || forkId === rootId) {
      errors.push('[分叉提交失败]');
      return;
    }
    const forkDone = await h.waitUntil(() => h.getProbeSession(app, forkId)?.row.state === 'done', 3000);
    if (!forkDone) {
      errors.push('[分叉探针] 分叉会话未完成');
      return;
    }
    ok((rootSess?.messages.length ?? 0) === rootMsgsBefore, '[分叉隔离违例]');

    const mapRes = await h.req(fastifyInst, 'GET', '/api/sessions/map?botId=demo-bot&limit=120');
    const nodes = h.toObjList(mapRes.body.nodes);
    const edges = h.toObjList(mapRes.body.edges);
    const nRoot = nodes.find((n) => n.id === rootId);
    const nSib = nodes.find((n) => n.id === sibId);
    const nFork = nodes.find((n) => n.id === forkId);
    if (mapRes.status !== 200 || !nRoot || !nSib || !nFork) {
      errors.push('[地图节点缺失]');
      return;
    }
    ok(nRoot.concurrentGroup === nSib.concurrentGroup, '[并发波次分组失效]');
    ok(Number(nRoot.toolCallCount) >= 1 && String(nRoot.promptPreview).length > 0, '[地图节点摘要缺失]');
    ok(nFork.forkFromSessionId === rootId, '[分叉元数据缺失]');
    ok(edges.some((e) => e.kind === 'fork' && e.source === rootId && e.target === forkId), '[分叉连线缺失]');
  });
}

/** 检查 20 位单调编号同毫秒连续递增与配置脱敏补全。 */
export function 检查单调编号与配置脱敏(input: { readonly errors: string[] /** 错误数组 */ }): void {
  const { errors } = input;
  const ok = h.mkOk(errors);
  const now = new Date();
  const ids = Array.from({ length: 20 }, () => recordUtils.generateId20(now));
  ok(new Set(ids).size === 20, '[ID20 碰撞]');
  for (let i = 0; i < ids.length; i += 1) {
    ok(/^\d{20}$/u.test(ids[i]), `[ID20 格式违例] ${ids[i]}`);
    if (i > 0) ok(ids[i] > ids[i - 1], `[ID20 非递增] ${ids[i - 1]} >= ${ids[i]}`);
  }
  const masked = JSON.stringify(httpAuth.脱敏配置对象({ value: { api_keys: ['sk-arr-secret-1', 'sk-arr-secret-2'],
        tokens: ['tok-arr-secret'],
        channels: { feishu: { encrypt_key: 'feishu-enc-key', private_key: 'rsa-private-key' } },
        auth: { cookie: 'sid=abc', credential: 'cred-xyz' }, providers: { demo: {
            proxy: 'http://alice:superpass@127.0.0.1:7890',
            base_url: 'https://example.com/@user?email=a@b.com',
          } } } }));
  for (const s of ['sk-arr-secret-1', 'sk-arr-secret-2', 'tok-arr-secret', 'feishu-enc-key', 'superpass']) {
    ok(!masked.includes(s), `[脱敏漏网] ${s}`);
  }
  ok(masked.includes('http://***@127.0.0.1:7890'), '[URL 脱敏失败]');
  ok(masked.includes('https://example.com/@user?email=a@b.com'), '[URL 误伤]');
}

//==========================================================
//  4. 超长会话恢复、模型重试/步数停机与次高档思考能力探测探针
//==========================================================

/** 检查超长会话重启恢复最新 500 条、MAX(seq) 连续性及停机排干队列。 */
export async function 检查超长会话恢复与停机刷盘(input: {
  readonly errors: string[]; /** 错误数组 */
}): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  await h.withTempDir('jimu-p1-store-', async (tempDir) => {
    let sid: string;
    const app1 = await mainEntry.createApp({ dataDir: tempDir, configYaml: '', logDir: '', consoleLog: false,
      enableLog: false });
    try {
      const s = h.createProbeSession(app1, 'demo-bot', 'cli');
      for (let i = 1; i <= 510; i += 1) s.send(`长会话消息-${String(i)}`);
      sid = s.row.id;
    } finally {
      await app1.close();
    }
    const app2 = await mainEntry.createApp({ dataDir: tempDir, configYaml: '', logDir: '', consoleLog: false,
      enableLog: false });
    try {
      const detail = await h.busCall(app2, 'sessionStore', 'getSessionDetail', [{ sessionId: sid }]);
      const seed: readonly SessionMessage[] = detail?.transcript ?? [];
      ok(seed.length === 500, `[恢复条数异常] ${String(seed.length)}`);
      if (seed.length === 500) ok(seed[0]?.text === '长会话消息-11' && seed[499]?.text === '长会话消息-510', '[截取顺序异常]');
      const resumed = h.busCall(app2, 'sessions', 'create', [{ id: sid, model: 'demo/m1',
        seed: { messages: seed } }]);
      resumed.send('重启后追加-511');
      resumed.send('重启后追加-512');
      const after = await h.busCall(app2, 'sessionStore', 'getSessionMessages', [{ sessionId: sid }]);
      ok(after.length === 500 && after[499]?.text === '重启后追加-512', '[重启续写异常]');
      const seqRows = h.busCall(app2, 'store', 'queryAll',
        [{ sql: 'SELECT seq FROM messages WHERE session_id = ? ORDER BY seq ASC', params: [sid] }]);
      ok(seqRows.length === 512 && seqRows.every((r, idx) => r.seq === idx + 1), '[seq 冲突或落盘丢失]');
    } finally {
      await app2.close();
    }
  });
}

/** 检查模型 503 重试、400 快败、空 choices/缺 message、超时、步数上限及停机零挂死。 */
export async function 检查模型重试与步数停机(input: { readonly errors: string[] /** 错误数组 */ }): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  let mode = 'retry-503';
  let reqCount = 0;
  let fbPrimaryHits = 0;
  let fbBackupHits = 0;
  await h.withLocalServer((req, res) => { reqCount += 1;
      const urlPath = req.url ?? '';
      const jsonEnd = (obj: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
      };
      if (urlPath.startsWith('/fb-primary/')) {
        fbPrimaryHits += 1;
        res.writeHead(401).end('token revoked');
        return;
      }
      if (urlPath.startsWith('/fb-backup/')) {
        fbBackupHits += 1;
        if (mode === 'fb-400') {
          res.writeHead(400).end('bad request');
          return;
        }
        jsonEnd({ choices: [{ message: { role: 'assistant', content: '备用切流成功' } }] });
        return;
      }
      if (mode === 'retry-503') {
        if (reqCount === 1) {
          res.writeHead(503, { 'retry-after': '0' }).end('busy');
          return;
        }
        jsonEnd({ choices: [{ message: { role: 'assistant', content: '重试成功' } }] });
        return;
      }
      if (mode === 'fail-400') {
        res.writeHead(400).end('bad request');
        return;
      }
      if (mode === 'empty-choices') {
        jsonEnd({ choices: [] });
        return;
      }
      if (mode === 'missing-message') {
        jsonEnd({ choices: [{}] });
        return;
      }
      if (mode === 'hang') {
        req.on('close', () => { if (!res.writableEnded) res.end(); });
        return;
      }
      jsonEnd({ choices: [{ message: { role: 'assistant', content: '',
              tool_calls: [{ id: 'tc_loop', type: 'function', function: { name: 'noTool', arguments: '{}' } }] } }],
      });
    }, async (baseUrl) => {
      const yaml = [
        `providers:\n  fast: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: k, timeout_ms: 150,` +
          ` models: [m1] }`,
        `  slow: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: k, timeout_ms: 10000, models: [m1] }`,
        `  fb_primary: { api: openai-completions, base_url: ${baseUrl}/fb-primary, api_key: k, models: [m1], fallback_providers: [fb_backup] }`,
        `  fb_backup: { api: openai-completions, base_url: ${baseUrl}/fb-backup, api_key: k, models: [m1] }`,
        'bots:\n  - { id: demo-bot, name: 自检助手, model: fast/m1, workspace: default }'].join('\n');
      await h.withTempDir('jimu-p1-model-', async (tempDir) => {
        // 1. 依次验证 503 重试、400 快败、空 choices、缺 message、超时与最大步数停机
        const app1 = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
          enableLog: false });
        const runTurn = (text: string, maxSteps?: number) => {
          const s = h.createProbeSession(app1, 'demo-bot', 'cli', 'fast/m1');
          if (maxSteps !== undefined) s.写入扩展数据({ key: 'maxSteps', value: maxSteps });
          s.send(text);
          return s.run();
        };
        try {
          const rRetry = await runTurn('测试 503 重试');
          ok(rRetry.state === 'done' && rRetry.reply === '重试成功' && reqCount === 2, '[503 重试失败]');
          mode = 'fail-400';
          reqCount = 0;
          const r400 = await runTurn('测试 400 快败');
          ok(r400.state === 'failed' && reqCount === 1, '[400 快败失效]');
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
          const rMax = await runTurn('测试最大步数', 2);
          ok(rMax.state === 'stopped' && rMax.steps === 2, '[步数上限失效]');

          // 验证 401 自动切流至备用供应商、冷却期直通备用及 400 不误切
          const runFb = (text: string) => {
            const s = h.createProbeSession(app1, 'demo-bot', 'cli', 'fb_primary/m1');
            s.send(text);
            return s.run();
          };
          const rFb1 = await runFb('测试 401 切流');
          const rFb2 = await runFb('测试冷却期直通备用');
          ok(rFb1.state === 'done' && rFb1.reply === '备用切流成功' && rFb2.state === 'done'
            && fbPrimaryHits === 1 && fbBackupHits === 2,
          `[上游故障转移或冷却池失效] p=${String(fbPrimaryHits)} b=${String(fbBackupHits)}`);
          mode = 'fb-400';
          const rFb400 = await runFb('测试备用 400 快败');
          ok(rFb400.state === 'failed' && fbPrimaryHits === 1, '[备用链 400 快败失效]');
        } finally {
          await app1.close();
        }


        // 2. 验证挂起请求下应用优雅停机可在 2 秒内中止收敛零挂死
        mode = 'hang';
        const app2 = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
          enableLog: false, webApi: { enabled: true, port: 0, autoListen: false } });
        const sSlow = h.createProbeSession(app2, 'demo-bot', 'cli', 'slow/m1');
        sSlow.send('测试停机零挂死');
        const pRun = sSlow.run();
        await new Promise((r) => setTimeout(r, 30));
        const t0 = Date.now();
        await app2.close();
        const elapsed = Date.now() - t0;
        await pRun;
        ok(elapsed <= 2000 && sSlow.row.state === 'stopped', `[停机挂死] ${String(elapsed)}ms`);
      });
    });
}

/** 校验次高档默认思考强度计算、GET /api/models 能力探测缓存及前后台自动应用。 */
export async function checkSecondHighestAndModelCatalogProbes(errors: string[]): Promise<void> {
  // 1. 验证次高档默认思考强度纯函数计算覆盖各档位组合
  const ok = h.mkOk(errors);
  const cases = [{ levels: ['none', 'low', 'high', 'max'], exp: 'high' },
    { levels: ['low', 'medium', 'high', 'xhigh', 'max'], exp: 'xhigh' },
    { levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], exp: 'max' },
    { levels: ['off', 'high'], exp: 'high' }, { levels: [], exp: '' }];
  for (const c of cases) {
    const act = recordUtils.computeSecondHighestThinkingLevel({ levels: c.levels });
    ok(act === c.exp, `[次高档计算错误] ${c.exp}!=${act}`);
  }


  // 2. 启动本地模拟供应商，验证 /api/models 能力探测缓存及前后台会话自动应用
  let probeHits = 0;
  const seenPosts: Record<string, unknown>[] = [];
  await h.withLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => { chunks.push(c); });
      req.on('end', () => {
        const body = h.parseJsonObj(Buffer.concat(chunks).toString('utf8'));
        if (req.method === 'POST') seenPosts.push(body);
        if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
          probeHits += 1;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [{
                  id: 'workbuddy/deepseek-v4.1-flash', reasoning: true,
                  reasoning_levels: ['none', 'low', 'high', 'max'] }, { id: 'minimax-code/MiniMax-M3.1-Flash',
                  reasoning: true, reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'] }, {
                  id: 'codex/gpt-6.2-sol', reasoning: true,
                  supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((effort) => ({
                    effort })) }, { id: 'openrouter/flint', reasoning: false, reasoning_levels: [] }] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'cap-ok', tool_calls: [] } }] }));
      });
    }, async (baseUrl) => {
      const yaml = [
        `providers:\n  magpie:\n    api: openai-completions\n    base_url: ${baseUrl}/v1\n    api_key: k-cap`,
        '    models: [workbuddy/deepseek-v4.1-flash, minimax-code/MiniMax-M3.1-Flash, codex/gpt-6.2-sol,' +
          ' openrouter/flint, static/fallback-m]',
        '    model_meta:\n      static/fallback-m:\n        thinking: [off, high]',
        '  external:\n    api: external-relay\n    models: [XiaoHe]',
        'workspaces:\n  ws-cap: { name: 能力探测工作区, default_bot_id: bot-sol }',
        'bots:\n  - { id: bot-sol, name: 索尔, model: magpie/codex/gpt-6.2-sol, workspace: ws-cap }',
        '  - { id: bot-xiaohe, name: 萧何, model: external/XiaoHe, workspace: ws-cap }'].join('\n');
      await h.withProbeApp({ prefix: 'jimu-cap-models-', configYaml: yaml, withWeb: true }, async ({ app }) => {
        const f = h.getTestFastify(app.ctx);
        const m1 = await h.req(f, 'GET', '/api/models');
        const m2 = await h.req(f, 'GET', '/api/models');
        const list = h.toObjList(m1.body.models);
        const byId = new Map(list.map((m) => [h.field(m, 'id'), m]));
        const expectedDef: Record<string, string> = { 'magpie/workbuddy/deepseek-v4.1-flash': 'high',
          'magpie/minimax-code/MiniMax-M3.1-Flash': 'xhigh', 'magpie/codex/gpt-6.2-sol': 'max',
          'magpie/openrouter/flint': '', 'magpie/static/fallback-m': 'high', 'external/XiaoHe': '' };
        ok(m1.status === 200 && m2.status === 200 && probeHits === 1,
          `[GET /api/models 缓存异常] hits=${String(probeHits)}`);
        for (const [id, exp] of Object.entries(expectedDef)) {
          ok(byId.get(id)?.defaultReasoningLevel === exp, `[GET /api/models 能力异常] ${id}`);
        }
        const aSol = await h.req(f, 'POST', '/api/message/async', { text: '默认次高档测试', botId: 'bot-sol' });
        const aXh = await h.req(f, 'POST', '/api/message/async', { text: '中继不传思考档位', botId: 'bot-xiaohe' });
        const wsSol = await h.req(f, 'POST', '/api/workspaces/ws-cap/sessions', { text: '工作区次高档', botId: 'bot-sol' });
        ok(aSol.body.thinkingEffort === 'max' && aXh.body.thinkingEffort === 'default' &&
            wsSol.body.thinkingEffort === 'max', '[默认次高档应用失败]');

        const solSid = h.field(aSol.body, 'sessionId');
        const wsSid = h.field(wsSol.body, 'sessionId');
        await h.waitUntil(() => h.getProbeSession(app, solSid)?.row.state === 'done' &&
            h.getProbeSession(app, wsSid)?.row.state === 'done', 3000);
        const sent = seenPosts.find(
          (p) => Array.isArray(p.messages) && p.messages.some((m) => h.obj(m).content === '默认次高档测试'));
        ok(sent?.reasoning_effort === 'max', '[model-runner 次高档透传失败]');

        const childEfforts: unknown[] = [];
        h.onModel(app, 'captureCapWorkEffort', (req) => {
            if (req.session.row.kind === 'work') {
              childEfforts.push(req.session.读取扩展数据('thinkingEffort'));
              req.answer = { text: 'work-cap-ok', toolCalls: [] };
            }
          });
        const mmF = h.busCall(app, 'sessions', 'create', [{ kind: 'front',
          model: 'magpie/minimax-code/MiniMax-M3.1-Flash', meta: { botId: 'bot-sol' } }]);
        const xhF = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'external/XiaoHe',
          meta: { botId: 'bot-xiaohe' } }]);
        mmF.row.state = 'running';
        xhF.row.state = 'running';
        const sig = new AbortController().signal;
        await h.busCall(app, 'tools', 'execute', [{
              call: { id: 'cw_mm', name: 'create_work_session', arguments: { task: 'mm任务' } }, session: mmF,
              signal: sig }]);
        await h.busCall(app, 'tools', 'execute', [{
              call: { id: 'cw_xh', name: 'create_work_session', arguments: { task: 'xh任务' } }, session: xhF,
              signal: sig }]);
        mmF.row.state = 'done';
        xhF.row.state = 'done';
        ok(childEfforts[0] === 'xhigh' && childEfforts[1] === 'default',
          `[create_work_session 次高档异常] ${JSON.stringify(childEfforts)}`);
      });
    });
}
