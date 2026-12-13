/**
 * 积木 AI 多工作区、安全隔离、老库迁移、会话归档/自动标题、工作清单与定时扫描探针套件：
 * 1. 验证多工作区创建、受控文件浏览、三层分叉树、跨区拦截、老库迁移与会话归档/自动标题；
 * 2. 验证工作清单（`checklist`）门控、修订号递增、CRUD、记录块、删父升子级与 4 项 AI 工具；
 * 3. 验证内嵌画布提示词契约与后台定时扫描（`scheduler`）全量离线闭环；
 * 4. 核心导出：`检查工作区插件闭环`、`检查工作清单插件闭环`、`检查定时扫描插件闭环`。
 * 上游调用方：`CheckSuiteRegistry.ts`；下游依赖：`ProbeHarness.ts`、`scripts/Db_Upgrade.js`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import type * as fastify from 'fastify';
import * as dbUpgrade from '../Db_Upgrade.js';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as httpTrace from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';
import * as h from './ProbeHarness.ts';


//==========================================================
//  1. 多工作区、安全隔离、老库迁移与会话归档/标题探针
//==========================================================

/** 串联执行 Workspaces 插件主闭环、老库迁移、深度安全隔离及会话归档/自动标题全量探针。 */
export async function 检查工作区插件闭环(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const wsToken = 'ws-probe-secret-token-2026';
  const wsYaml = [`server:\n  token: ${wsToken}`,
    'workspaces:\n  proj-alpha: { name: 研发项目Alpha, description: 工作区探针项目, default_bot_id: coder-bot }',
    'bots:\n  - { id: demo-bot, name: 主助手, model: demo/m1, workspace: default }',
    '  - { id: coder-bot, name: 编码助手, model: demo/m1, workspace: proj-alpha }',
    '  - { id: review-bot, name: 评审助手, model: demo/m1, workspace: proj-alpha }'].join('\n');

  // 1. 同步、创建、安全文件列表、三层分叉树、AI 工作区工具与 503 降级门控
  await h.withProbeApp({ prefix: 'jimu-workspaces-probe-', configYaml: wsYaml, withWeb: true, getFastify },
    async ({ app, tempDir, fastify: f }) => {
      const fastifyInst = f!;
      const listR = await h.req(fastifyInst, 'GET', '/api/workspaces');
      ok(listR.status === 200 && listR.raw.includes('proj-alpha') && listR.raw.includes('default'), '[工作区同步失败]');
      h.assertNoHostPathLeak(errors, 'GET /api/workspaces', listR.raw);

      const wsRoot = h.busCall(app, 'resources', 'getRuntimeDir', ['channels']);
      ok(fs.existsSync(path.join(wsRoot, 'ws_proj-alpha')) && fs.existsSync(path.join(wsRoot, 'ws_default')),
        '[工作区目录缺失]');
      for (const evil of ['../escape', 'a/b', 'a\\b', 'CON', '.git', 'bad ws', '']) {
        const br = await h.req(fastifyInst, 'POST', '/api/workspaces', { id: evil });
        ok(br.status === 400, `[非法工作区未拦] ${evil}`);
      }
      const creR = await h.req(fastifyInst, 'POST', '/api/workspaces', { id: 'team-lab', name: '团队实验室',
        description: '隔离实验区', defaultBotId: 'demo-bot' });
      ok(creR.status === 201 && creR.raw.includes('团队实验室'), '[创建工作区失败]');
      h.assertNoHostPathLeak(errors, 'POST /api/workspaces', creR.raw);
      const dupR = await h.req(fastifyInst, 'POST', '/api/workspaces', { id: 'team-lab' });
      ok(dupR.status === 409, '[重复创建未拦]');

      const alphaDir = path.join(wsRoot, 'ws_proj-alpha');
      fs.mkdirSync(path.join(alphaDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(alphaDir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(alphaDir, '.ssh'), { recursive: true });
      fs.writeFileSync(path.join(alphaDir, 'README.md'), '# Alpha', 'utf8');
      fs.writeFileSync(path.join(alphaDir, 'src', 'app.ts'), 'export const x = 1;', 'utf8');
      fs.writeFileSync(path.join(alphaDir, '.env'), 'SECRET=1', 'utf8');
      fs.writeFileSync(path.join(alphaDir, '.git', 'config'), '[core]', 'utf8');
      fs.writeFileSync(path.join(alphaDir, '.ssh', 'id_rsa'), 'PRIVATE', 'utf8');
      fs.writeFileSync(path.join(alphaDir, 'package.json'), '{}', 'utf8');
      const outDir = path.join(tempDir, 'outside-secret');
      fs.mkdirSync(outDir, { recursive: true });
      const badSubs = ['../default', '.git', '.env', 'a/b/c/d/e/f/g/h/i/j/k'];
      try {
        fs.symlinkSync(outDir, path.join(alphaDir, 'escape-link'), 'junction');
        badSubs.push('escape-link');
      } catch {
        /* 忽略权限不足 */
      }

      const filesR = await h.req(fastifyInst, 'GET', '/api/workspaces/proj-alpha/files');
      const names = h.toObjList(filesR.body.entries).map((e) => h.field(h.obj(e), 'name'));
      ok(filesR.status === 200 && names.includes('src') && names.includes('README.md') &&
          names.includes('package.json'), '[工作区文件列表失败]');
      for (const hid of ['.git', '.ssh', '.env', 'escape-link'])
        ok(!names.includes(hid), `[敏感条目泄漏] ${hid}`);
      h.assertNoHostPathLeak(errors, 'GET /files', filesR.raw);
      const subR = await h.req(fastifyInst, 'GET', '/api/workspaces/proj-alpha/files?path=src');
      ok(subR.status === 200 && subR.raw.includes('src/app.ts'), '[子目录文件列表失败]');
      for (const bs of badSubs) {
        const blk = await h.injectJson(fastifyInst, { method: 'GET',
          url: `/api/workspaces/proj-alpha/files?path=${encodeURIComponent(bs)}` });
        ok(blk.status === 400, `[非法子路径未拦] ${bs}`);
      }

      // 三层分叉树 + 跨区拦截
      h.onModel(app, 'answerWorkspaceTreeProbe', (req) => { req.answer = {
            text: `工作区回复:${req.messages.find((m) => m.role === 'user')?.text ?? ''}`, toolCalls: [] };
        });
      const rRoot = await h.req(fastifyInst, 'POST', '/api/workspaces/proj-alpha/sessions', { text: '根指令',
        kind: 'front' });
      const rootId = h.field(rRoot.body, 'sessionId');
      const rChild = await h.req(fastifyInst, 'POST', '/api/workspaces/proj-alpha/sessions', { text: '二级后台',
        kind: 'work', botId: 'demo-bot', forkFromSessionId: rootId });
      const childId = h.field(rChild.body, 'sessionId');
      const rGrand = await h.req(fastifyInst, 'POST', '/api/workspaces/proj-alpha/sessions', { text: '三级分叉',
        kind: 'work', botId: 'review-bot', forkFromSessionId: childId });
      const grandId = h.field(rGrand.body, 'sessionId');
      ok(rRoot.status === 202 && rRoot.body.botId === 'coder-bot' && rChild.status === 202 && rGrand.status === 202,
        '[工作区三层分叉失败]');
      await h.waitUntil(
        () => [rootId, childId, grandId].every((id) => h.getProbeSession(app, id)?.row.state === 'done'), 3000);
      h.getProbeSession(app, rootId)?.switchCurrentBot({ botId: 'review-bot' });
      const mapR = await h.req(fastifyInst, 'GET', '/api/workspaces/proj-alpha/sessions/map?limit=200');
      const nodes = h.toObjList(mapR.body.nodes);
      const edges = h.toObjList(mapR.body.edges);
      const nRoot = nodes.find((n) => n.id === rootId);
      ok(nRoot !== undefined && nodes.some((n) => n.id === childId) &&
          nodes.some((n) => n.id === grandId) &&
          edges.some((e) => e.kind === 'fork' && e.source === rootId && e.target === childId) &&
          edges.some((e) => e.kind === 'fork' && e.source === childId && e.target === grandId) &&
          nRoot.originBotId === 'coder-bot' && nRoot.currentBotId === 'review-bot', '[工作区地图血缘异常]');
      const crossR = await h.req(fastifyInst, 'POST', '/api/workspaces/default/sessions', { text: '跨区分叉',
        forkFromSessionId: childId });
      ok(crossR.status === 409, '[跨工作区分叉未拦]');

      // AI 工具 create_workspace / list_workspaces
      const sig = new AbortController().signal;
      const fSess = h.createProbeSession(app, 'demo-bot', 'cli');
      fSess.row.state = 'running';
      const wSess = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot',
        workspace: 'default' } }]);
      wSess.row.state = 'running';
      const runWsTool = (session: typeof fSess, name: string, args: Record<string, unknown>) => app.bus.CallFn({
          from: 'check', plugin: 'tools', fn: 'execute',
          args: [{ call: { id: `ws_${name}`, name, arguments: args }, session, signal: sig }], reason: `执行 ${name}`,
        });
      const tExp = await runWsTool(fSess, 'create_workspace', { id: 'ai-lab', name: 'AI实验区', description: 'AI自建' });
      const tAuto = await runWsTool(wSess, 'create_workspace', { name: 'Auto Work Lab' });
      const tCn = await runWsTool(wSess, 'create_workspace', { name: '纯中文实验区' });
      const tBad = await runWsTool(fSess, 'create_workspace', { id: '../escape' });
      const tList = await runWsTool(fSess, 'list_workspaces', {});
      fSess.row.state = 'done';
      wSess.row.state = 'done';
      const cnId = h.field(h.obj(h.parseJsonObj(tCn.text).workspace), 'id');
      ok(!tExp.isError && fs.existsSync(path.join(wsRoot, 'ws_ai-lab')), '[create_workspace 显式失败]');
      ok(!tAuto.isError && fs.existsSync(path.join(wsRoot, 'ws_auto-work-lab')), '[create_workspace 自动失败]');
      ok(!tCn.isError && cnId.startsWith('ws-') && fs.existsSync(path.join(wsRoot, `ws_${cnId}`)),
        '[create_workspace 中文失败]');
      ok(tBad.isError && !tList.isError && tList.text.includes('ai-lab') && tList.text.includes(cnId),
        '[list_workspaces 异常]');
      h.assertNoHostPathLeak(errors, 'workspace tools', `${tExp.text}${tAuto.text}${tList.text}`);

      // 路由鉴权 + 503 降级门控
      for (const rt of [{ method: 'GET' as const, url: '/api/workspaces' },
        { method: 'POST' as const, url: '/api/workspaces', payload: { id: 'remote-ws' } },
        { method: 'GET' as const, url: '/api/workspaces/proj-alpha/files' },
        { method: 'GET' as const, url: '/api/workspaces/proj-alpha/sessions/map' },
        { method: 'POST' as const, url: '/api/workspaces/proj-alpha/sessions', payload: { text: 'hi' } }]) {
        const rej = await h.injectJson(fastifyInst, { ...rt, remoteAddress: '10.20.30.40' });
        ok(rej.status === 401, `[工作区鉴权漏洞] ${rt.url}`);
      }
      const okAuth = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/workspaces',
        remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${wsToken}` } });
      ok(okAuth.status === 200, '[工作区 Bearer 失效]');
      h.busCall(app, 'resources', 'recordPluginStatus', [{ name: 'workspaces', state: 'failed',
        error: 'probe-off' }]);
      const offH = await h.req(fastifyInst, 'GET', '/api/health');
      const offWs = await h.req(fastifyInst, 'GET', '/api/workspaces');
      ok(h.obj(offH.body.capabilities).workspace === false && offWs.status === 503, '[未挂载工作区降级失败]');
    });


  // 2. 老库 workspace_id 在线补列 + Db_Upgrade
  await h.withTempDir('jimu-ws-legacy-', async (rootDir) => {
    const legacySid = '20230501000000000009';
    const d1 = path.join(rootDir, 'on');
    const d2 = path.join(rootDir, 'cli');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    for (const dir of [d1, d2]) {
      const db = new Database(path.join(dir, 'jimu.db'));
      try {
        db.exec(h.LEGACY_SESSIONS_DDL);
        db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [legacySid, 'demo-bot', '老助手', 'default',
          'front', 'http', 'demo/m1', 'done', 1, 'ok', JSON.stringify({ workspace: 'legacy-ws', botId: 'demo-bot' }),
          500, 600]);
      } finally { db.close(true);
      }
    }
    const app = await mainEntry.createApp({ dataDir: d1, configYaml: 'workspaces:\n  legacy-ws:\n    name: 历史工作区',
      logDir: '', consoleLog: false, enableLog: false });
    try {
      const cols = h.busCall(app, 'store', 'queryAll', [{ sql: 'PRAGMA table_info("sessions");' }]);
      const wsMap = await h.busCall(app, 'workspaces', 'buildWorkspaceSessionMap', [{ workspaceId: 'legacy-ws',
        limit: 50 }]);
      ok(cols.some((c) => c.name === 'workspace_id') && wsMap.nodes.some((n) => n.id === legacySid), '[老库工作区兼容迁移失败]');
    } finally {
      await app.close();
    }
    const sDb = path.join(d2, 'jimu.db');
    const dry = dbUpgrade.runDbUpgrade({ dbPath: sDb, dryRun: true });
    const apl = dbUpgrade.runDbUpgrade({ dbPath: sDb, dryRun: false });
    const rer = dbUpgrade.runDbUpgrade({ dbPath: sDb, dryRun: false });
    ok(dry.status === 'planned' && dry.actions.some((a) => a.includes('workspace_id')) &&
        apl.status === 'upgraded' && rer.status === 'up-to-date', '[Db_Upgrade workspace_id 异常]');
  });


  // 3. 深度安全防线：归档禁分叉、同 Bot 跨区隔离、千条索引召回、大小写冲突、只读 /files 与静默轮询
  const secYaml = ['server:\n  token: sec-probe-token-2026',
    'workspaces:\n  ws-alpha: { name: Alpha, default_bot_id: shared-bot }\n  ws-beta: { name: Beta,' +
      ' default_bot_id: shared-bot }\n  ws-old: { name: Old, default_bot_id: shared-bot }',
    'bots:\n  - { id: shared-bot, name: 共享助手, model: demo/m1, workspace: ws-alpha }\n  - { id: beta-bot, name: ' +
      '乙区助手, model: demo/m1, workspace: ws-beta }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'jimu-ws-sec-', configYaml: secYaml, withWeb: true, getFastify, logDir: undefined,
      extra: { logDir: undefined, enableLog: true } }, async ({ app, tempDir, fastify: f }) => {
      const fastifyInst = f!;
      h.onModel(app, 'secWorkGuardGate', (req) => { req.answer = { text: 'ok', toolCalls: [] }; });
      const archS = h.busCall(app, 'sessions', 'create', [{ kind: 'front',
            model: 'demo/m1', meta: { botId: 'shared-bot', workspace: 'ws-alpha', workspaceId: 'ws-alpha' } }]);
      archS.row.state = 'archived';
      const afR = await h.req(fastifyInst, 'POST', '/api/workspaces/ws-alpha/sessions', { text: '尝试分叉',
        forkFromSessionId: archS.row.id });
      const fbR = await h.req(fastifyInst, 'POST', '/api/workspaces/ws-alpha/sessions', { text: '幻影',
        botId: 'nonexistent-bot-999' });
      ok(afR.status === 409 && fbR.status === 404, '[工作区归档分叉或伪造 botId 拦截失败]');

      const aLive = h.busCall(app, 'sessions', 'create', [{ kind: 'front',
            model: 'demo/m1', meta: { botId: 'shared-bot', workspace: 'ws-alpha', workspaceId: 'ws-alpha' } }]);
      const bLive = h.busCall(app, 'sessions', 'create', [{ kind: 'front',
            model: 'demo/m1', meta: { botId: 'shared-bot', workspace: 'ws-beta', workspaceId: 'ws-beta' } }]);
      aLive.row.state = 'running';
      bLive.row.state = 'running';
      const sig = new AbortController().signal;
      const isoL = await h.busCall(app, 'tools', 'execute', [{ call: { id: 'il', name: 'listRunningSessions',
        arguments: {} }, session: aLive, signal: sig }]);
      await h.busCall(app, 'tools', 'execute', [{
            call: { id: 'is', name: 'stopSession', arguments: { sessionId: bLive.row.id } }, session: aLive,
            signal: sig }]);
      const isoA = await h.busCall(app, 'tools', 'execute', [{
            call: { id: 'ia', name: 'append_to_session', arguments: { sessionId: bLive.row.id, content: '越权' } },
            session: aLive, signal: sig }]);
      const crossA = await h.req(fastifyInst, 'POST', '/api/message/async', { text: '跨区', botId: 'beta-bot',
        forkFromSessionId: aLive.row.id });
      ok(!isoL.text.includes(bLive.row.id) && bLive.row.state === 'running' && isoA.isError &&
          crossA.status === 409, '[同 Bot 跨工作区隔离失败]');
      aLive.row.state = 'done';
      bLive.row.state = 'done';
      aLive.switchCurrentBot({ botId: 'beta-bot' });
      ok(aLive.读取扩展数据('botName') === '乙区助手', '[switchCurrentBot botName 未同步]');

      // 千条干扰下索引召回
      const oldId = '20240101000000000001';
      const insSql =
        'INSERT INTO sessions (id,bot_id,bot_name,origin_bot_id,current_bot_id,handled_bot_ids,workspace,' +
          'workspace_id,kind,channel,model,state,steps,reply,meta_json,created_at,updated_at) VALUES (?,?,?,?,?,?,' +
            '?,?,?,?,?,?,?,?,?,?,?)';
      h.busCall(app, 'store', 'runSql', [{ sql: insSql, params: [oldId,
              'shared-bot', '共享助手', 'shared-bot', 'shared-bot', '["shared-bot"]', 'ws-old', 'ws-old', 'front',
              'workspace', 'demo/m1', 'done', 1, 'ok', '{"workspaceId":"ws-old"}', 1000, 2000] }]);
      h.busCall(app, 'store', 'transaction', [() => {
            for (let i = 0; i < 1050; i += 1) {
              app.bus.CallFn({ from: 'check', plugin: 'store', fn: 'runSql', args: [{ sql: insSql, params: [
                      `202612031200${String(i).padStart(8, '0')}`, 'shared-bot', '共享助手', 'shared-bot', 'shared-bot',
                      '["shared-bot"]', 'default', 'default', 'front', 'web', 'demo/m1', 'done', 1, 'ok', '{}',
                      5000 + i, 5000 + i] }], reason: '干扰会话' });
            }
          }]);
      const oldMap = await h.req(fastifyInst, 'GET', '/api/workspaces/ws-old/sessions/map?limit=50');
      const oldNodes = h.toObjList(oldMap.body.nodes);
      ok(oldMap.status === 200 && oldNodes.some((n) => n.id === oldId), '[千条后索引召回失败]');

      // 大小写碰撞、并发 409、只读 /files、EACCES 脱敏与静默轮询
      const cR = await h.req(fastifyInst, 'POST', '/api/workspaces', { id: 'WS-Alpha' });
      const race = await Promise.all([h.req(fastifyInst, 'POST', '/api/workspaces', { id: 'race-ws' }),
        h.req(fastifyInst, 'POST', '/api/workspaces', { id: 'race-ws' })]);
      const codes = race.map((r) => r.status).sort((a, b) => a - b);
      ok(cR.status === 409 && codes[0] === 201 && codes[1] === 409, '[大小写冲突或并发建区异常]');
      const wsRoot = h.busCall(app, 'resources', 'getRuntimeDir', ['channels']);
      const raceDir = path.join(wsRoot, 'ws_race-ws');
      fs.rmSync(raceDir, { recursive: true, force: true });
      const roFiles = await h.req(fastifyInst, 'GET', '/api/workspaces/race-ws/files');
      ok(roFiles.status === 200 && !fs.existsSync(raceDir), '[只读 /files 不应隐式建目录]');

      const origReaddir = fs.promises.readdir;
      fs.promises.readdir = async () => {
        const e = new Error(`EACCES '${tempDir}'`) as Error & { code?: string };
        e.code = 'EACCES';
        throw e;
      };
      try {
        const eR = await h.req(fastifyInst, 'GET', '/api/workspaces/ws-alpha/files');
        ok(eR.status === 500 && !eR.raw.includes(tempDir) && !eR.raw.includes('EACCES'), '[系统异常路径泄漏]');
      } finally { fs.promises.readdir = origReaddir;
      }
      ok(httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/workspaces' }) &&
          httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/workspaces/ws-alpha/sessions/map' }), '[工作区轮询静默白名单缺失]');
      const b0 = fs.statSync(app.bus.trace.logFilePath).size;
      await h.req(fastifyInst, 'GET', '/api/workspaces');
      await h.req(fastifyInst, 'GET', '/api/workspaces/ws-alpha/sessions/map');
      ok(fs.statSync(app.bus.trace.logFilePath).size === b0, '[工作区轮询刷屏写总日志]');
    });


  // 4. 会话归档隐藏与异步自动标题提炼闭环
  ok(harnessPrompt.cleanSessionTitleText('《搭建工作区视图。》\n附注') === '搭建工作区视图', '[标题清洗失败]');
  ok(harnessPrompt.cleanSessionTitleText('1. "重构会话归档与标题接口！"') === '重构会话归档与标题接口', '[标题序号引号清洗失败]');
  ok(harnessPrompt.cleanSessionTitleText('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十').length === 24, '[标题截断失败]');

  let titleReqs = 0;
  let nextTitle = '《重构后端会话接口》';
  let hangTitle = false;
  let hangEntered = false;
  let hangAborted = false;
  await h.withLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => { chunks.push(c); });
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let reply = '主对话已完成结构整理与测试验证。';
        if (body.includes('对话标题提炼器')) {
          titleReqs += 1;
          if (hangTitle) {
            hangEntered = true;
            req.on('close', () => { hangAborted = true;
              if (!res.writableEnded) res.end();
            });
            return;
          }
          reply = nextTitle;
        }
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
      });
    }, async (baseUrl) => {
      const tYaml = ['server:\n  token: archive-title-probe-token-2026',
        `providers:\n  localtest: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: k, models: [fast] }`,
        'workspaces:\n  ws-title-test: { name: 归档测试区, default_bot_id: title-bot }',
        'bots:\n  - { id: title-bot, name: 标题助手, model: localtest/fast, workspace: ws-title-test }'].join('\n');
      await h.withTempDir('jimu-archive-title-', async (tempDir) => {
        let s1Id = '';
        const app1 = await mainEntry.createApp({ dataDir: tempDir, configYaml: tYaml, logDir: '', consoleLog: false,
          webApi: { enabled: true, port: 0, autoListen: false } });
        try {
          const f1 = getFastify(app1.ctx);
          const st1 = await h.req(f1, 'POST', '/api/workspaces/ws-title-test/sessions', { text: '梳理后端接口归档设计',
            kind: 'front' });
          s1Id = h.field(st1.body, 'sessionId');
          const okT = await h.waitUntil(() => h.getProbeSession(app1, s1Id)?.读取扩展数据('title') === '重构后端会话接口', 4000);
          ok(okT && titleReqs === 1, '[首轮自动标题提炼失败]');

          const cliS = h.busCall(app1, 'sessions', 'create', [{ model: 'localtest/fast', meta: { botId: 'title-bot',
            channel: 'cli' } }]);
          cliS.appendMessage({ content: 'cli' });
          await cliS.run();
          await new Promise((r) => setTimeout(r, 60));
          ok(titleReqs === 1, '[CLI 误触自动标题]');

          const pMan = await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, { title: ' 手动锁定标题 ' });
          ok(pMan.status === 200 && pMan.body.title === '手动锁定标题' && pMan.body.titleSource === 'manual', '[手动改标题失败]');
          await h.busCall(app1, 'sessions', 'setTitle', [{ sessionId: s1Id, title: '不应覆盖', source: 'auto' }]);
          nextTitle = '《补齐归档测试验证》';
          await h.req(f1, 'POST', `/api/sessions/${s1Id}/messages`, { text: '二轮' });
          await h.waitUntil(() => (h.getProbeSession(app1, s1Id)?.messages.length ?? 0) >= 4 &&
              h.getProbeSession(app1, s1Id)?.row.state === 'done', 4000);
          await new Promise((r) => setTimeout(r, 60));
          const dMan = await h.req(f1, 'GET', `/api/sessions/${s1Id}`);
          ok(titleReqs === 1 && h.obj(dMan.body.session).title === '手动锁定标题', '[手动标题被覆盖]');

          await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, { title: ' ' });
          await h.req(f1, 'POST', `/api/sessions/${s1Id}/messages`, { text: '清空再跑' });
          const reAuto = await h.waitUntil(() => h.getProbeSession(app1, s1Id)?.读取扩展数据('title') === '补齐归档测试验证', 4000);
          ok(reAuto, '[清空手动标题后未恢复自动提炼]');

          const st2 = await h.req(f1, 'POST', '/api/workspaces/ws-title-test/sessions', { text: '第二条对照',
            kind: 'front' });
          const s2Id = h.field(st2.body, 'sessionId');
          await h.waitUntil(() => h.getProbeSession(app1, s2Id)?.row.state === 'done', 4000);

          // PATCH 负测 + 归档过滤/恢复
          const nUnauth = await h.injectJson(f1, { method: 'PATCH', url: `/api/sessions/${s1Id}`,
            payload: { archived: true }, remoteAddress: '10.20.30.40' });
          const nEmp = await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, {});
          const nBad = await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, { archived: 'yes' });
          const nId = await h.req(f1, 'PATCH', '/api/sessions/bad!id', { archived: true });
          const n404 = await h.req(f1, 'PATCH', '/api/sessions/20990101000000000099', { archived: true });
          ok(nUnauth.status === 401 && nEmp.status === 400 && nBad.status === 400 &&
              nId.status === 400 && n404.status === 404, '[PATCH /api/sessions 负测失败]');

          const archR = await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, { archived: true });
          const hidMap = await h.req(f1, 'GET', '/api/workspaces/ws-title-test/sessions/map');
          const allMap = await h.req(f1, 'GET', '/api/workspaces/ws-title-test/sessions/map?includeArchived=1');
          const forkBlk = await h.req(f1, 'POST', '/api/workspaces/ws-title-test/sessions', { text: '禁分叉',
            forkFromSessionId: s1Id });
          const appBlk = await h.req(f1, 'POST', `/api/sessions/${s1Id}/messages`, { text: '禁续聊' });
          ok(archR.status === 200 && Number(hidMap.body.archivedCount) === 1 &&
              Number(allMap.body.count) === 2 && forkBlk.status === 409 && appBlk.status === 409, '[归档过滤或防护失败]');
          const restR = await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, { archived: false });
          ok(restR.status === 200, '[取消归档失败]');
          await h.req(f1, 'PATCH', `/api/sessions/${s1Id}`, { archived: true });
        } finally {
          await app1.close();
        }

        // 重启持久化 + 停机中止在途标题请求
        const app2 = await mainEntry.createApp({ dataDir: tempDir, configYaml: tYaml, logDir: '', consoleLog: false,
          webApi: { enabled: true, port: 0, autoListen: false } });
        try {
          const f2 = getFastify(app2.ctx);
          const cDet = await h.req(f2, 'GET', `/api/sessions/${s1Id}`);
          const cSess = h.obj(cDet.body.session);
          ok(cSess.archived === true && cSess.title === '补齐归档测试验证', '[重启归档标题持久化失败]');
        } finally {
          await app2.close();
        }

        hangTitle = true;
        const app3 = await mainEntry.createApp({ dataDir: tempDir, configYaml: tYaml, logDir: '', consoleLog: false,
          webApi: { enabled: true, port: 0, autoListen: false } });
        await h.req(getFastify(app3.ctx), 'POST', '/api/workspaces/ws-title-test/sessions', { text: '停机取消在途标题',
          kind: 'front' });
        await h.waitUntil(() => hangEntered, 4000);
        const t0 = Date.now();
        await app3.close();
        const elapsed = Date.now() - t0;
        await h.waitUntil(() => hangAborted, 2000);
        ok(hangEntered && elapsed < 2000 && hangAborted, '[停机中止在途标题失败]');
      });
    });
}

//==========================================================
//  2. 工作清单（Checklist）插件与 AI 工具闭环探针
//==========================================================

/** 执行工作清单插件全量离线闭环自检探针（门控、鉴权、meta 递增、CRUD、记录块、删父升子级与 4 AI 工具）。 */
export async function 检查工作清单插件闭环(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const tok = 'chk-probe-secret-token-2026';
  await h.withProbeApp({ prefix: 'jimu-check-checklist-', configYaml: `server:\n  token: ${tok}`, withWeb: true,
      getFastify, logDir: undefined, extra: { logDir: undefined } }, async ({ app, fastify: f }) => {
      const fastifyInst = f!;
      // 1. 校验工作清单能力门控、远端鉴权、轮询静默及任务树/记录块全量 CRUD
      const getMeta = async () => {
        const r = await h.req(fastifyInst, 'GET', '/api/checklist/meta');
        return { ok: r.status === 200 && r.body.ok === true, count: Number(r.body.count),
          rev: Number(r.body.revision), at: Number(r.body.updatedAt) };
      };
      const health = await h.req(fastifyInst, 'GET', '/api/health');
      const navs = health.body.enabledNavs;
      ok(Array.isArray(navs) && navs.includes('checklist') && h.obj(health.body.capabilities).checklist === true,
        '[清单门控失败]');
      const r401 = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/checklist/meta',
        remoteAddress: '10.20.30.40' });
      const r200 = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/checklist/meta',
        remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${tok}` } });
      ok(r401.status === 401 && r200.status === 200, '[清单鉴权失败]');
      if (fs.existsSync(app.bus.trace.logFilePath)) {
        ok(!fs.readFileSync(app.bus.trace.logFilePath, 'utf8').includes('/api/checklist/meta'), '[清单轮询静默失效]');
      }

      const m0 = await getMeta();
      ok(m0.ok && m0.count === 0 && m0.rev > 0, '[清单初始 meta 异常]');
      const crRoot = await h.req(fastifyInst, 'POST', '/api/checklist/items', { title: '  搭建工作清单后端插件  ',
        content: 'SQLite REST', tags: ['#status.ready', '##ai.claude', 'STATUS.READY', '   ', '#P0'], sortOrder: 10,
      });
      const rootItem = h.obj(crRoot.body.item);
      const rootId = h.field(rootItem, 'id');
      ok(crRoot.status === 201 && /^\d{20}$/u.test(rootId) &&
          JSON.stringify(rootItem.tags) === JSON.stringify(['status.ready', 'ai.claude', 'P0']), '[清单建任务或标签归一化失败]');
      const m1 = await getMeta();
      ok(m1.rev > m0.rev, '[清单修订号未递增]');

      const crMid = await h.req(fastifyInst, 'POST', '/api/checklist/items', { parentId: rootId, title: '核心操作',
        content: '同事务删父升子级', tags: ['#backend', '#P0'] });
      const midId = h.field(h.obj(crMid.body.item), 'id');
      const crLeaf = await h.req(fastifyInst, 'POST', '/api/checklist/items', { parentId: midId, title: '探针',
        content: '覆盖筛选', tags: ['#qa'], done: true });
      const leafId = h.field(h.obj(crLeaf.body.item), 'id');

      const todoR = await h.req(fastifyInst, 'GET', '/api/checklist/items?status=todo');
      const doneR = await h.req(fastifyInst, 'GET', '/api/checklist/items?status=done');
      const tagR = await h.req(fastifyInst, 'GET', '/api/checklist/items?tag=%23p0');
      const qR = await h.req(fastifyInst, 'GET', `/api/checklist/items?q=${encodeURIComponent('升子级')}`);
      ok(todoR.body.count === 2 && doneR.body.count === 1 && tagR.body.count === 2 && qR.body.count === 1,
        '[清单筛选失败]');

      const patR = await h.req(fastifyInst, 'PATCH', `/api/checklist/items/${rootId}`,
        { title: '定稿', tags: ['#status.done'], done: true });
      const missR = await h.req(fastifyInst, 'GET', '/api/checklist/items/not-exist');
      const pNull = await h.req(fastifyInst, 'PATCH', `/api/checklist/items/${midId}`, { parentId: null });
      const pRe = await h.req(fastifyInst, 'PATCH', `/api/checklist/items/${midId}`, { parentId: rootId });
      ok(patR.status === 200 && missR.status === 404 && h.obj(pNull.body.item).parentId === '' &&
          h.obj(pRe.body.item).parentId === rootId, '[清单更新/升根失败]');

      const addB = await h.req(fastifyInst, 'POST', `/api/checklist/items/${midId}/blocks`,
        { type: 'markdown', title: '进展', author: 'xiaohe', authorRole: 'ai', content: '正文' });
      const blkId = h.field(h.obj(addB.body.block), 'id');
      const patB = await h.req(fastifyInst, 'PATCH', `/api/checklist/items/${midId}/blocks/${blkId}`,
        { title: '修订', content: '正文2' });
      await h.req(fastifyInst, 'POST', `/api/checklist/items/${midId}/blocks`, { author: 'boss', content: '二块' });
      const delB = await h.req(fastifyInst, 'DELETE', `/api/checklist/items/${midId}/blocks/${blkId}`);
      ok(addB.status === 201 && /^blk_[0-9a-f]{10}$/u.test(blkId) && patB.status === 200 &&
          delB.status === 200 && delB.body.deleted === true, '[清单记录块增改删失败]');

      const delMid = await h.req(fastifyInst, 'DELETE', `/api/checklist/items/${midId}`);
      const orph = h.busCall(app, 'store', 'queryAll', [{ sql: 'SELECT id FROM checklist_blocks WHERE item_id = ?',
        params: [midId] }]);
      const leaf1 = await h.req(fastifyInst, 'GET', `/api/checklist/items/${leafId}`);
      await h.req(fastifyInst, 'DELETE', `/api/checklist/items/${rootId}`);
      const leaf2 = await h.req(fastifyInst, 'GET', `/api/checklist/items/${leafId}`);
      ok(delMid.status === 200 && orph.length === 0 && h.obj(leaf1.body.item).parentId === rootId &&
          h.obj(leaf2.body.item).parentId === '', '[清单删父升子级失败]');


      // 2. 校验 4 个工作清单 AI 工具（create / list / update / add_block）闭环
      const sig = new AbortController().signal;
      const fS = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot',
        botName: '自检助手' } }]);
      const wS = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1', meta: { botId: 'worker-bot',
        botName: '后台执行器' } }]);
      fS.row.state = 'running';
      wS.row.state = 'running';
      const ex = (s: typeof fS, name: string, args: Record<string, unknown>) => app.bus.CallFn({ from: 'check',
          plugin: 'tools', fn: 'execute',
          args: [{ call: { id: `c_${name}`, name, arguments: args }, session: s, signal: sig }], reason: name });
      const c1 = await ex(fS, 'checklist_create', { title: 'AI任务', content: '测试', tags: ['#ai-probe'] });
      const cid = h.field(h.obj(h.parseJsonObj(c1.text).item), 'id');
      const c2 = await ex(wS, 'checklist_list', { tag: '#ai-probe' });
      const c3 = await ex(wS, 'checklist_update', { id: cid, done: true });
      const c4 = await ex(fS, 'checklist_add_block', { itemId: cid, title: '小结', content: '完成' });
      fS.row.state = 'done';
      wS.row.state = 'done';
      const blk4 = h.obj(h.parseJsonObj(c4.text).block);
      ok(!c1.isError && h.parseJsonObj(c2.text).count === 1 && !c3.isError && blk4.author === '自检助手' &&
          blk4.authorRole === 'ai', '[清单 AI 工具闭环失败]');
    });
}

//==========================================================
//  3. 后台定时扫描（Scheduler）与画布提示词契约探针
//==========================================================

/** 执行内嵌画布提示词契约与后台定时扫描插件全量离线闭环探针。 */
export async function 检查定时扫描插件闭环(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  // 1. 校验内嵌画布提示词契约（mindmap / flowchart JSON 样例完整性）
  const ok = h.mkOk(errors);
  const ov = harnessPrompt.JIMU_OVERRIDE_PROMPT;
  const cv = harnessPrompt.JIMU_CANVAS_PROMPT;
  ok(ov.includes(cv) && ov.includes('jimu-canvas') && cv.includes('mindmap') && cv.includes('flowchart'),
    '[画布提示词引导缺失]');
  const types = new Set<string>();
  for (const line of cv.split('\n')) {
    const t = line.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      const ty = h.field(h.parseJsonObj(t), 'type');
      if (ty.length > 0) types.add(ty);
    }
  }
  ok(types.has('mindmap') && types.has('flowchart'), '[画布样例 JSON 不完整]');


  // 2. 校验定时扫描插件 HTTP 鉴权、启停扫描、手动触发溯源、Bot 回退及 3 个 AI 工具闭环
  const tok = 'sch-probe-secret-token-2026';
  const schYaml = [
    'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }',
    'bots:\n  - { id: demo-bot, name: 定时助手, model: demo/m1, workspace: default }\n  - { id: ops-bot, name: 运维助手,' +
      ' model: demo/m1, workspace: ops-room }',
    `server:\n  token: ${tok}`].join('\n');
  await h.withProbeApp({ prefix: 'jimu-check-scheduler-', configYaml: schYaml, withWeb: true, getFastify,
      extra: { scheduler: { autoStart: false } } }, async ({ app, fastify: f }) => {
      const fastifyInst = f!;
      h.onModel(app, 'answerSchedulerProbe', (req) => { req.answer = { text: '定时巡检已完成', toolCalls: [] }; });
      const r401 = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/scheduler/jobs',
        remoteAddress: '10.20.30.40' });
      const r200 = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/scheduler/jobs',
        remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${tok}` } });
      ok(r401.status === 401 && r200.status === 200 && r200.body.count === 0, '[定时任务鉴权或初始列表失败]');

      const orig = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot',
        workspaceId: 'ops-watch' } }]);
      const cr = await h.req(fastifyInst, 'POST', '/api/scheduler/jobs', { name: '每5分钟巡检', intervalMinutes: 5,
        prompt: '巡检清单', workspaceId: 'ops-watch', botId: 'demo-bot', createdFromSessionId: orig.row.id });
      const job = h.obj(cr.body.job);
      const jobId = h.field(job, 'id');
      ok(cr.status === 201 && recordUtils.ID20_RE.test(jobId) && job.createdFromSessionId === orig.row.id,
        '[新建定时任务失败]');

      await h.req(fastifyInst, 'PATCH', `/api/scheduler/jobs/${jobId}`, { enabled: false, intervalMinutes: 10 });
      const scPaused = h.busCall(app, 'scheduler', 'scanDueJobs', [Date.now()]);
      ok(scPaused.scanned === 0 && scPaused.triggered.length === 0, '[暂停任务误触发]');
      await h.req(fastifyInst, 'PATCH', `/api/scheduler/jobs/${jobId}`, { enabled: true });

      const runR = await h.req(fastifyInst, 'POST', `/api/scheduler/jobs/${jobId}/run`);
      const sid = h.field(runR.body, 'sessionId');
      const trigAt = Number(runR.body.triggeredAt);
      const done = await h.waitUntil(() => h.getProbeSession(app, sid)?.row.state === 'done', 3000);
      const tSess = h.getProbeSession(app, sid);
      ok(runR.status === 200 && done && tSess?.row.kind === 'work' &&
          tSess.读取扩展数据('scheduledJobId') === jobId && tSess.读取扩展数据('createdFromSessionId') === orig.row.id,
            '[定时任务手动触发或溯源失败]');

      const scEarly = h.busCall(app, 'scheduler', 'scanDueJobs', [trigAt + 1000]);
      const scDue = h.busCall(app, 'scheduler', 'scanDueJobs', [trigAt + 10 * 60_000 + 1]);
      ok(scEarly.triggered.length === 0 && scDue.triggered.length === 1, '[定时任务到期扫描异常]');
      if (scDue.triggered[0])
        await h.waitUntil(() => h.getProbeSession(app, scDue.triggered[0].sessionId)?.row.state === 'done', 3000);

      const delR = await h.req(fastifyInst, 'DELETE', `/api/scheduler/jobs/${jobId}`);
      const runDel = await h.req(fastifyInst, 'POST', `/api/scheduler/jobs/${jobId}/run`);
      const badWs = await h.req(fastifyInst, 'POST', '/api/scheduler/jobs', { name: '非法', intervalMinutes: 5,
        prompt: 'x', workspaceId: '../escape' });
      ok(delR.status === 200 && runDel.status === 404 && badWs.status === 400, '[定时任务删除或边界校验失败]');

      // 省略工作区按 Bot 回退 + PATCH null 清空
      const botJob = await h.req(fastifyInst, 'POST', '/api/scheduler/jobs', { name: '按Bot回退', intervalMinutes: 5,
        prompt: '巡检', botId: 'ops-bot' });
      const bjId = h.field(h.obj(botJob.body.job), 'id');
      const bjRun = await h.req(fastifyInst, 'POST', `/api/scheduler/jobs/${bjId}/run`);
      const bjSids = [h.field(bjRun.body, 'sessionId')];
      for (let i = 0; i < 3; i += 1) {
        const prevId = bjSids[bjSids.length - 1] ?? '';
        if (prevId.length > 0) {
          await h.waitUntil(() => h.getProbeSession(app, prevId)?.row.state === 'done', 3000);
        }
        const extraRun = await h.req(fastifyInst, 'POST', `/api/scheduler/jobs/${bjId}/run`);
        bjSids.push(h.field(extraRun.body, 'sessionId'));
      }
      const lastBjSid = bjSids[bjSids.length - 1] ?? '';
      await h.waitUntil(() => h.getProbeSession(app, lastBjSid)?.row.state === 'done', 3000);
      const pruneOk = await h.waitUntil(async () => {
        const d0 = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: bjSids[0] ?? '' }]);
        const d1 = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: bjSids[1] ?? '' }]);
        const d3 = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: bjSids[3] ?? '' }]);
        return d0?.archived === true && d1?.archived === true && d3?.archived !== true;
      }, 3000);
      ok(pruneOk, '[定时任务超限历史会话自动归档失败]');

      // 校验 only_relay_bots 防原生非中继机器人前缀误劫持
      const cfgSnap = app.bus.ReadVal({ from: 'check', plugin: 'resources', key: 'config', reason: '读取内存配置快照' });
      const mockCfg = {
        ...cfgSnap,
        raw: {
          ...cfgSnap.raw,
          relay: {
            helpers: [{ name: 'XiaoHe', only_relay_bots: true, prefixes: ['xh ', '萧何 '] }],
          },
        },
      };
      const nativeR = harnessPrompt.解析外置中继路由({
        config: mockCfg, botId: '周小灵', defaultWorker: '', channel: 'web', sender: 'owner',
        metadata: { isOwner: true }, text: 'xh 不要劫持我',
      });
      const relayR = harnessPrompt.解析外置中继路由({
        config: mockCfg, botId: 'xiaohe', defaultWorker: 'XiaoHe', channel: 'web', sender: 'owner',
        metadata: { isOwner: true }, text: 'xh 正常中继',
      });
      ok(nativeR.workerId === '' && relayR.workerId === 'XiaoHe' && relayR.text === '正常中继',
        '[only_relay_bots 防前缀误劫持失败]');

      const bjClr = await h.req(fastifyInst, 'PATCH', `/api/scheduler/jobs/${bjId}`,
        { workspaceId: null, botId: null, model: null });
      const clrJ = h.obj(bjClr.body.job);
      ok(bjRun.status === 200 && bjRun.body.workspaceId === 'ops-room' &&
          clrJ.workspaceId === 'default' && clrJ.botId === '', '[定时任务 Bot 回退或 null 清空失败]');
      await h.req(fastifyInst, 'DELETE', `/api/scheduler/jobs/${bjId}`);

      // 3 个 AI 工具闭环
      const sig = new AbortController().signal;
      const fS = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot',
        workspaceId: 'ws-auto' } }]);
      const wS = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot',
        workspaceId: 'ws-auto' } }]);
      fS.row.state = 'running';
      wS.row.state = 'running';
      const ex = (s: typeof fS, name: string, args: Record<string, unknown>) => app.bus.CallFn({ from: 'check',
          plugin: 'tools', fn: 'execute',
          args: [{ call: { id: `s_${name}`, name, arguments: args }, session: s, signal: sig }], reason: name });
      const t1 = await ex(fS, 'scheduler_create', { name: 'AI巡检', intervalMinutes: 15, prompt: '巡检' });
      const tid = h.field(h.obj(h.parseJsonObj(t1.text).job), 'id');
      const t2 = await ex(wS, 'scheduler_list', { workspaceId: 'ws-auto' });
      const t3 = await ex(wS, 'scheduler_toggle', { id: tid, enabled: false });
      const t4 = await ex(fS, 'scheduler_toggle', { id: tid, delete: true });
      fS.row.state = 'done';
      wS.row.state = 'done';
      ok(!t1.isError && h.parseJsonObj(t2.text).count === 1 &&
          h.obj(h.parseJsonObj(t3.text).job).enabled === false && h.parseJsonObj(t4.text).deleted === true,
            '[定时任务 AI 工具闭环失败]');
    });
}
