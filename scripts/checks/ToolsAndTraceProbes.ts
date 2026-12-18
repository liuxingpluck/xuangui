/**
 * 积木 AI 内建工具守卫、消息队列统一收件、独立提示词热重载与 N 层树形/入口轨迹探针套件：
 * 1. 验证 40 项工具权限隔离（`front` vs `work`）、工作区路径沙箱、并发写锁、`xgai_ui`/`screen_guide` 与本机开发路由；
 * 2. 验证 `appendMessages` 全生命周期、`append_to_session`、`bots.receiveMessage` 与多渠道 `[ENTRY]` 入口轨迹；
 * 3. 验证独立 `prompts/` 目录、Bot 配置无损写回热重载、N 层树形结构化调用链模板与 v0.8.111 三层审计隔离/d3runtime；
 * 4. 核心导出：`makeFeishuEvent`、`检查内建工具与开发路由`、`检查队列与统一收件`、`检查提示词配置与树形轨迹`、`检查入站入口轨迹`、`检查111父子层级与离线运行时探针`。
 * 上游调用方：`CheckSuiteRegistry.ts`、`FeishuAndAuditProbes.ts`；下游依赖：`ProbeHarness.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import type * as fastify from 'fastify';
import { io as ioClient } from 'socket.io-client';
import type { Socket as ServerSocket } from 'socket.io';
import type { JimuApp } from '../../src/Bus.ts';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as sessionPathGuard from '../../src/plugins/builtin-tools/FileAndCmdOps.ts';
import type { FeishuSdkFactory } from '../../src/plugins/ch_feishu/ClientRuntime.ts';
import * as httpTrace from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as decisionPlugin from '../../src/plugins/decision/Index.ts';
import type { SessionInstance } from '../../src/types/Types.ts';
import * as boardRoomUtils from '../../src/utils/BoardAndRoomUtils.ts';
import * as d3RuntimeManager from '../../src/utils/D3RuntimeManager.ts';
import * as h from './ProbeHarness.ts';


// ======================================= 1. 飞书事件夹具与内建工具 / 开发路由探针 =======================================

/** 构造用于离线飞书事件探针的标准 im.message.receive_v1 载荷。 */
export function makeFeishuEvent(p: {
  readonly messageId: string; readonly chatId: string; readonly chatType: string;
  readonly senderOpenId: string; readonly messageType: string; readonly content: string;
  readonly parentId?: string; readonly mentions?: unknown[];
}): Record<string, unknown> {
  return {
    sender: { sender_id: { open_id: p.senderOpenId }, sender_type: 'user' },
    message: {
      message_id: p.messageId, chat_id: p.chatId, chat_type: p.chatType, message_type: p.messageType,
      content: p.content, parent_id: p.parentId, mentions: p.mentions,
    },
  };
}

/** 固定默认工具名称和归属，避免空数组占位或桌面动作悄悄扩充工具。 */
function verifyToolContract(app: JimuApp, errors: string[]): void {
  const names = {
    'builtin-tools': [
      'list_dir', 'read_file', 'search_files', 'write_file', 'edit_file', 'delete_file', 'create_work_session',
      'run_command', 'memory_list', 'memory_read', 'memory_write', 'read_channel_history', 'push_message',
      'memory_search', 'memory_drawer_read', 'memory_supersede', 'feishu_send_file', 'focus_set', 'ui_control',
    ],
    bots: ['listRunningSessions', 'stopSession', 'append_to_session'],
    workspaces: ['create_workspace', 'list_workspaces'],
    checklist: ['checklist_list', 'checklist_create', 'checklist_update', 'checklist_add_block'],
    decision: ['thinking_graph_get', 'thinking_graph_upsert_node', 'thinking_graph_register_check'],
    'model-tree': ['model_tree_list', 'model_tree_upsert', 'model_tree_prune'],
    scheduler: ['scheduler_list', 'scheduler_create', 'scheduler_toggle'],
    'screen-guide': ['screen_guide'],
    ch_web_api: ['submit_reply', 'xgai_ui'],
  };
  const expected = Object.entries(names).flatMap(([owner, list]) => list.map((name) => owner + '/' + name)).sort();
  const actual = h.busCall(app, 'tools', 'listAll', []).map((tool) => tool.owner + '/' + tool.name).sort();
  h.mkOk(errors)(actual.length === 40 && actual.join('|') === expected.join('|'), '[40 项工具名称或归属有变]');
}


/** 所有桌面请求只在临时回环 HTTP 服务中记录参数，不启动桌面引擎。 */
async function checkDesktopActions({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const configYaml = h.DEFAULT_PROBE_YAML + '\nexternal_flows: []\nserver: { worker_token: worker-ui }';
  await h.withProbeApp({ prefix: 'xgai-ui-', configYaml, withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    verifyToolContract(app, errors);
    const api = h.mkApi(f!);
    const post = (body: Record<string, unknown>) => api.post('/api/ui/action', body);
    const calls: h.JsonServerReq[] = [];
    await h.withJsonServer((req) => {
      calls.push(req);
      if (req.path === '/api/capture') return { ok: true, jpegBase64: '/9j/2Q==' };
      if (req.body.app === 'busy') return new Response('busy', { status: 504 });
      return { ok: true };
    }, (base) => h.withEnv({ XGAI_AOBD_URL: base }, async () => {
      const action = 'desktop_pointer';
      const worker = await api.remote('POST', '/api/ui/action', 'worker-ui', { action });
      const tool = { name: 'xgai_ui', args: { action } };
      const execute = await api.remote('POST', '/api/tools/execute', 'worker-ui', tool);
      ok(worker.status === 403 && execute.status === 403, '[worker 触达了桌面管理路由]');
      const guest = h.createProbeSession(app, 'demo-bot', 'web');
      guest.写入扩展数据({ key: 'isOwner', value: false });
      const guestResult = await h.withRunning(guest, () => h.execTool(app, guest, 'xgai_ui', { action }));
      ok(guestResult.isError === true, '[非主人会话可使用桌面工具]');
      for (const bad of [
        { action, pointerMode: 'physical' }, { action, pointerMode: 'background', mode: 'physical' },
        { action, inputMode: 'physical' }, { action, x: '1' }, { action, pointerKind: 'unknown' },
        { action: 'desktop_act', elementId: 1, desktopAction: 'open' },
        { action: 'desktop_act', elementId: 2, dryRun: 'true' },
        { action: 'desktop_act', elementId: -1 }, { action: 'desktop_act', elementId: 1.5 },
        { action: 'desktop_inspect', pid: 0 }, { action: 'desktop_inspect', app: 123 },
      ]) {
        const result = await post(bad);
        ok(result.status === 400 && calls.length === 0, '[非法桌面动作未在下游前拦截] ' + JSON.stringify(bad));
      }
      const windows = await post({ action: 'desktop_windows', ignored: 1 });
      const inspect = await post({ action: 'desktop_inspect', pid: 4, app: 'demo', ignored: true });
      const act = await post({ action: 'desktop_act', elementId: 2, desktopAction: 'focus', dryRun: true, n: -5 });
      const capture = await post({ action: 'desktop_capture', shotDir: 'untrusted', includeBase64: false });
      const pointer = await post({ action, x: 1, y: 2, ignored: 'secret' });
      ok([windows, inspect, act, capture, pointer].every((res) => res.status === 200), '[桌面动作合法调用失败]');
      ok(calls.length === 5 && calls[0]?.method === 'GET' && calls[0].path === '/api/windows' &&
        calls[1]?.path === '/api/uia/inspect' && calls[1].body.pid === 4 && !('ignored' in calls[1].body) &&
        calls[2]?.path === '/api/act' && calls[2].body.n === 2 && calls[2].body.action === 'focus' &&
        calls[2].body.dryRun === true && calls[3]?.path === '/api/capture' && calls[3].body.includeBase64 === true &&
        String(calls[3].body.shotDir).endsWith('ui-screenshots') && !capture.raw.includes('jpegBase64') &&
        capture.body.byteLength === 4 && calls[4]?.path === '/api/pointer' && calls[4].body.mode === 'background' &&
        !('ignored' in calls[4].body), '[桌面协议不一致、参数越权或截图未脱敏]');
      await post({ action, app: 'busy' });
      await post({ action: 'desktop_act', elementId: 1, app: 'busy' });
      ok(calls.length === 7, '[桌面超时后重复执行有状态动作]');
      verifyToolContract(app, errors);
    }));
  });
}

/** 验证独立 `screen-guide` 插件权限隔离、`pointer_guide` 二次授权拦截、动作转发与停机 `dispose()` 回收。 */
async function checkScreenGuidePlugin({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const sgCalls: h.JsonServerReq[] = [];
  await h.withJsonServer((req) => {
    sgCalls.push(req);
    if (req.path === '/api/health') {
      return { ok: true, port: 30194, monitors: [{ id: 'DISPLAY1', primary: true }], activeShapesCount: 0 };
    }
    if (req.path === '/api/observe') {
      return {
        ok: true, format: 'jpeg', mimeType: 'image/jpeg', imageBase64: '/9j/2Q==',
        width: 1920, height: 1080, bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      };
    }
    if (req.path === '/api/annotate') return { ok: true, activeShapesCount: 2, durationMs: 8000 };
    if (req.path === '/api/clear') return { ok: true, activeShapesCount: 0 };
    if (req.path === '/api/focus-code') {
      return { ok: true, file: req.body.file, line: req.body.line, vscodeOpened: true };
    }
    if (req.path === '/api/pointer-guide') return { ok: true, x: req.body.x, y: req.body.y, aborted: false };
    if (req.path === '/api/shutdown') return { ok: true, shuttingDown: true };
    return new Response('not found', { status: 404 });
  }, (sgBase) => h.withEnv({ XGAI_SCREEN_GUIDE_URL: sgBase }, async () => {
    await h.withProbeApp({
      prefix: 'xgai-screen-guide-', withWeb: true, getFastify,
    }, async ({ app, tempDir }) => {
      verifyToolContract(app, errors);
      const ownerSess = h.createProbeSession(app, 'demo-bot', 'web');
      const guestSess = h.createProbeSession(app, 'demo-bot', 'web');
      guestSess.写入扩展数据({ key: 'isOwner', value: false });
      const extSess = h.createProbeSession(app, 'demo-bot', 'web');
      extSess.写入扩展数据({ key: 'sessionAudience', value: 'external' });

      const [guestRes, extRes, unsafePtrRes] = await h.withRunning([guestSess, extSess, ownerSess], () =>
        Promise.all([
          h.execTool(app, guestSess, 'screen_guide', { action: 'status' }),
          h.execTool(app, extSess, 'screen_guide', { action: 'observe' }),
          h.execTool(app, ownerSess, 'screen_guide', { action: 'pointer_guide', x: 100, y: 200 }),
        ]));
      ok(guestRes.isError && extRes.isError, '[screen_guide 非主人或外部会话权限拦截失败]');
      ok(unsafePtrRes.isError && sgCalls.length === 0, '[pointer_guide 缺少 allowPhysicalPointer 时未在下游前拦截]');

      const [statusRes, obsRes, annRes, focusRes, clearRes, ptrRes] = await h.withRunning(ownerSess, async () => [
        await h.execTool(app, ownerSess, 'screen_guide', { action: 'status' }),
        await h.execTool(app, ownerSess, 'screen_guide', { action: 'observe', maxWidth: 1280 }),
        await h.execTool(app, ownerSess, 'screen_guide', {
          action: 'annotate', durationMs: 8000,
          shapes: [
            { type: 'box', x: 100, y: 120, width: 400, height: 180 },
            { type: 'label', x: 100, y: 310, text: '中文导读标签' },
          ],
        }),
        await h.execTool(app, ownerSess, 'screen_guide', {
          action: 'focus_code', file: 'src/flow/A1_Main.ts', line: 94, title: '挂载点', note: '挂载 screen-guide',
        }),
        await h.execTool(app, ownerSess, 'screen_guide', { action: 'clear' }),
        await h.execTool(app, ownerSess, 'screen_guide', {
          action: 'pointer_guide', x: 320, y: 240, allowPhysicalPointer: true, click: 'none',
        }),
      ]);
      ok(!statusRes.isError && statusRes.text.includes('DISPLAY1'), `[screen_guide status 异常] ${statusRes.text}`);
      const obsParsed = h.parseJsonObj(obsRes.text);
      const savedPath = h.field(obsParsed, 'savedPath');
      ok(!obsRes.isError && !obsRes.text.includes('imageBase64') && savedPath.includes('screen-guide')
        && fs.existsSync(savedPath), `[screen_guide observe 落盘或脱敏异常] ${obsRes.text}`);
      ok(!annRes.isError && !focusRes.isError && !clearRes.isError && !ptrRes.isError,
        `[screen_guide 动作转发异常] ann=${annRes.text} focus=${focusRes.text} clear=${clearRes.text}`);
      ok(sgCalls.some((c) => c.path === '/api/annotate' && Array.isArray(c.body.shapes))
        && sgCalls.some((c) => c.path === '/api/focus-code' && c.body.line === 94)
        && sgCalls.some((c) => c.path === '/api/clear')
        && sgCalls.some((c) => c.path === '/api/pointer-guide' && c.body.x === 320),
        '[screen_guide 转发下游协议路径或载荷缺失]');
      void tempDir;
    });
    ok(sgCalls.some((c) => c.path === '/api/shutdown'), '[screen-guide 停机 dispose() 未发送 /api/shutdown 回收]');
  }));
}


/** 串联执行内建工具清单、工作区守卫、并发写锁、work 子会话派生及目录/VSCode 开发路由探针。 */
export async function 检查内建工具与开发路由({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  await checkDesktopActions({ errors, getFastify });
  await checkScreenGuidePlugin({ errors, getFastify });
  await h.withProbeApp({ prefix: 'jimu-tools-probe-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!);
    // 1. 工具总数、归属与 front/work 权限隔离
    verifyToolContract(app, errors);
    const allTools = h.busCall(app, 'tools', 'listAll', []);
    ok(allTools.length === 40, `[工具总数异常] 预期 40，实际=${String(allTools.length)}`);
    ok(allTools.some((t) => t.name === 'submit_reply' && t.owner === 'ch_web_api'), '[submit_reply 归属异常]');
    ok(allTools.some((t) => t.name === 'xgai_ui' && t.owner === 'ch_web_api'), '[xgai_ui 归属异常]');
    const bNames = h.busCall(app, 'builtinTools', 'listRegisteredToolNames', []);
    const coreTools = ['run_command', 'memory_read', 'memory_search', 'memory_drawer_read', 'memory_supersede',
      'push_message', 'focus_set', 'feishu_send_file', 'ui_control'];
    ok(bNames.length === 19 && coreTools.every((n) => bNames.includes(n)),
      `[builtin-tools 数量异常] ${String(bNames.length)}`);
    for (const priv of ['memory_search', 'memory_drawer_read', 'memory_supersede']) {
      ok(!boardRoomUtils.EXTERNAL_SAFE_TOOLS.has(priv), `[外部客户白名单越权] ${priv}`);
    }
    for (const bn of bNames) ok(allTools.some((t) => t.name === bn && t.owner === 'builtin-tools'),
      `[builtin-tools 归属异常] ${bn}`);

    const fNames = h.busCall(app, 'tools', 'listForKind', ['front']).map((t) => t.name);
    const wNames = h.busCall(app, 'tools', 'listForKind', ['work']).map((t) => t.name);
    const sharedReq = ['write_file', 'edit_file', 'checklist_list', 'checklist_create', 'checklist_update',
      'checklist_add_block', 'scheduler_list', 'scheduler_create', 'scheduler_toggle'];
    ok(!allTools.some((tool) => tool.name.startsWith('aobb_')), '[未选装的外部工具泄漏到默认会话]');
    for (const n of ['list_dir', 'read_file', 'search_files', 'create_work_session',
      'append_to_session', ...sharedReq]) {
      ok(fNames.includes(n), `[front 权限缺失] ${n}`);
    }
    ok(!fNames.includes('delete_file'), '[front 越权] 不应包含 delete_file');
    for (const n of ['delete_file', ...sharedReq]) ok(wNames.includes(n), `[work 权限缺失] ${n}`);
    for (const n of ['create_work_session', 'append_to_session']) ok(!wNames.includes(n), `[work 权限隔离失败] ${n}`);

    const frontSess = h.createProbeSession(app, 'demo-bot', 'cli');
    frontSess.写入扩展数据({ key: 'workspace', value: 'default' });
    const [wOk, eOk, dDeny] = await h.withRunning(frontSess, async () => [
      await h.execTool(app, frontSess, 'write_file', { path: 'front-ok.txt', content: 'v1' }),
      await h.execTool(app, frontSess, 'edit_file', { path: 'front-ok.txt', oldText: 'v1', newText: 'v2' }),
      await h.execTool(app, frontSess, 'delete_file', { path: 'front-ok.txt' }),
    ]);
    ok(!wOk.isError && !eOk.isError && dDeny.isError, '[front 工具权限校验失败]');

    // 2. 工作区守卫、六大文件工具与并发写/编辑锁
    const workSess = h.createWorkSession(app, 'demo-bot');
    workSess.row.state = 'running';
    const evilPaths = ['../secret.txt', 'sub/../../escape.txt', ['C:', 'Windows', 'win.ini'].join('\\'),
      ['D:', 'secret.txt'].join('/'), '.env', '.env.local', '.ssh/id_rsa', 'id_rsa',
        'id_rsa.pub', 'sub/private.key', 'cert.pem'];
    for (const evil of evilPaths) {
      let blocked = false;
      try { sessionPathGuard.解析工作区安全路径({ bus: app.bus, session: workSess, rawPath: evil }); } catch { blocked = true; }
      ok(blocked, `[工作区守卫漏放] ${evil}`);
    }
    const [wRes, lRes, rRes, eRes, sRes, dRes, rAfter] = [
      await h.execTool(app, workSess, 'write_file', { path: 'notes/demo.txt', content: 'alpha\nbeta\ngamma' }),
      await h.execTool(app, workSess, 'list_dir', { path: 'notes' }),
      await h.execTool(app, workSess, 'read_file', { path: 'notes/demo.txt', startLine: 2, endLine: 3 }),
      await h.execTool(app, workSess, 'edit_file', { path: 'notes/demo.txt', oldText: 'beta', newText: 'BETA_OK' }),
      await h.execTool(app, workSess, 'search_files', { query: 'BETA_OK' }),
      await h.execTool(app, workSess, 'delete_file', { path: 'notes/demo.txt' }),
      await h.execTool(app, workSess, 'read_file', { path: 'notes/demo.txt' }),
    ];
    ok(!wRes.isError && lRes.text.includes('demo.txt'), '[list_dir/write_file 失败]');
    ok(!rRes.isError && rRes.text.includes('2: beta') && !rRes.text.includes('alpha'), '[read_file 行切片失败]');
    ok(!eRes.isError && !sRes.isError && sRes.text.includes('BETA_OK'), '[edit_file/search_files 失败]');
    ok(!dRes.isError && rAfter.isError, '[delete_file 闭环失败]');
    for (const bp of ['.env', '.ssh/id_rsa', 'sub/secret.key', 'cert.pem']) {
      const write_fileResult = await h.execTool(app, workSess, 'write_file', { path: bp, content: 'evil' });
      ok(write_fileResult.isError, `[工具守卫漏放] ${bp}`);
    }
    const [pA, pB] = [`${'A'.repeat(2048)}\nTAIL_A`, `${'B'.repeat(2048)}\nTAIL_B`];
    const cw = await Promise.all([
      ['concurrent/race.txt', pA], ['CONCURRENT/RACE.TXT', pB], ['concurrent/race.txt', pA],
        ['concurrent/race.txt', pB],
    ].map(([p, content]) => h.execTool(app, workSess, 'write_file', { path: p, content })));
    const rRace = await h.execTool(app, workSess, 'read_file', { path: 'concurrent/race.txt' });
    ok(!cw.some((x) => x.isError) && !rRace.isError &&
      (rRace.text.includes('TAIL_A') !== rRace.text.includes('TAIL_B')), '[并发写入损坏]');
    await h.execTool(app, workSess, 'write_file', { path: 'concurrent/edit.txt', content: 'PART_1\nPART_2\n' });
    const ce = await Promise.all([
      h.execTool(app, workSess, 'edit_file', { path: 'concurrent/edit.txt', oldText: 'PART_1', newText: 'DONE_1' }),
      h.execTool(app, workSess, 'edit_file', { path: 'concurrent/edit.txt', oldText: 'PART_2', newText: 'DONE_2' }),
    ]);
    const rEdit = await h.execTool(app, workSess, 'read_file', { path: 'concurrent/edit.txt' });
    ok(!ce.some((x) => x.isError) && rEdit.text.includes('DONE_1') && rEdit.text.includes('DONE_2'), '[并发编辑丢更新]');
    const abCtrl = new AbortController();
    abCtrl.abort();
    const search_filesResult = await h.execTool(app, workSess, 'search_files', { query: 'DONE' }, abCtrl.signal);
    ok(search_filesResult.isError, '[search_files 中止检查失效]');

    // 2.1 read_file 读取工作区 .docx、本 Bot 渠道附件与跨 Bot 隔离拦截 + 外置中继自动提取正文
    const chRoot = h.busCall(app, 'resources', 'getRuntimeDir', ['channels']);
    h.writeFiles(chRoot, {
      'ws_default/brief.docx': h.makeMinimalDocx('工作区文档内容OK'),
      'ch_feishu_demo-bot/2026-12-09/attachments/spec.docx': h.makeMinimalDocx('本机器人专属附件OK'),
      'ch_feishu_other-bot/2026-12-09/attachments/spec.docx': h.makeMinimalDocx('他人机密附件'),
    });
    const rWsDoc = await h.execTool(app, workSess, 'read_file', { path: 'brief.docx' });
    const rOwnAtt = await h.execTool(app, workSess, 'read_file',
      { path: 'channels/ch_feishu_demo-bot/2026-12-09/attachments/spec.docx' });
    const rCrossAtt = await h.execTool(app, workSess, 'read_file',
      { path: 'channels/ch_feishu_other-bot/2026-12-09/attachments/spec.docx' });
    ok(!rWsDoc.isError && rWsDoc.text.includes('工作区文档内容OK'), '[read_file 读取工作区 docx 失败]');
    ok(!rOwnAtt.isError && rOwnAtt.text.includes('本机器人专属附件OK'), '[read_file 读取本 Bot 渠道附件失败]');
    ok(rCrossAtt.isError && rCrossAtt.text.includes('路径越界拦截'), '[read_file 跨 Bot 渠道附件隔离失效]');

    await h.withProbeApp({
      prefix: 'jimu-relay-doc-',
      configYaml: 'bots:\n  - { id: ext-doc-bot, name: 外置文档测试, relay_worker: Worker_Doc, workspace: default }\n',
    }, async ({ app: relayApp }) => {
      const rCh = h.busCall(relayApp, 'resources', 'getRuntimeDir', ['channels']);
      h.writeFiles(rCh, { 'ch_feishu_ext-doc-bot/2026-12-09/attachments/live.docx': h.makeMinimalDocx('临床医生直播文案要点') });
      const rawMsg = '请写文案 [附件已保存: channels/ch_feishu_ext-doc-bot/2026-12-09/attachments/live.docx]';
      const out = await h.busCall(relayApp, 'bots', 'receiveMessage', [{ channel: 'feishu',
        botId: 'ext-doc-bot', text: rawMsg, mergeKey: 'doc-relay-probe' }]);
      const rows = h.busCall(relayApp, 'store', 'queryAll',
        [{ sql: 'SELECT text FROM relay_messages WHERE worker_id = ?', params: ['Worker_Doc'] }]);
      const relayTxt = h.str(rows[0]?.text);
      const userBubble = out.turn.session.messages.find((m) => m.role === 'user')?.text ?? '';
      ok(relayTxt.includes('临床医生直播文案要点') && relayTxt.includes('/api/attachments/channel'), '[外置中继附件正文自动提取失败]');
      ok(userBubble === rawMsg && !userBubble.includes('临床医生直播文案要点'), '[外置中继附件提取污染了用户气泡原文]');
    });

    // 3. front 派生 work 子会话、子杀父保护与父停子级联停止
    let notifyCascade: (() => void) | undefined;
    let cascadeChild: SessionInstance | undefined;
    h.onModel(app, 'answerWorkForkProbe', async (req) => {
      const hasTool = req.messages.some((m) => m.role === 'toolResult');
      const txt = req.messages.find((m) => m.role === 'user')?.text ?? '';
      if (req.session.row.kind === 'front') {
        const task = txt === '请验证级联停止' ? '级联停止等待任务' : '写入交付文件';
        const title = txt === '请验证级联停止' ? '验证级联停止任务' : '写入交付成果文档';
        if (hasTool) {
          req.answer = h.ans('前台已汇总 work 子会话结果');
        } else {
          req.answer = h.ans('', [{ id: 'f_1', name: 'create_work_session', arguments: { title, task } }]);
        }
        return;
      }
      if (txt === '级联停止等待任务') {
        cascadeChild = req.session;
        notifyCascade?.();
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) { resolve(); return; }
          req.signal.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 1500);
        });
        req.answer = h.ans('级联停止测试不应完成');
        return;
      }
      if (hasTool) {
        req.answer = h.ans('work 子会话已完成写入');
      } else {
        req.answer = h.ans('', [{ id: 'w_1', name: 'write_file', arguments: { path: 'sub/work.txt', content: 'ok' } }]);
      }
    });
    const fFork = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', botName: '自检助手', workspace: 'default', channel: 'http' } }]);
    fFork.send('请派发工作子会话');
    const fRow = await fFork.run();
    const tRes = fFork.messages.find((m) => m.role === 'toolResult');
    const childId = (/sessionId:\s*(\d{20})/u.exec(tRes?.text ?? '') ?? [])[1] ?? '';
    ok(fRow.state === 'done' && tRes !== undefined && !tRes.isError && /^\d{20}$/u.test(childId),
      '[create_work_session 失败]');
    const cSess = h.getProbeSession(app, childId);
    ok(cSess?.row.kind === 'work' && cSess.读取扩展数据('forkFromSessionId') === fFork.row.id, '[work 子会话血缘缺失]');
    ok(cSess?.读取扩展数据('title') === '写入交付成果文档' && cSess.读取扩展数据('titleSource') === 'manual',
      '[work 子会话显式标题缺失]');
    const mEdgesResult = await api.get('/api/sessions/map?botId=demo-bot');
    const mEdges = h.toObjList(mEdgesResult.body.edges);
    ok(mEdges.some((e) => e.kind === 'fork' && e.source === fFork.row.id &&
      e.target === childId), '[create_work_session 分叉边缺失]');

    const pLive = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', workspace: 'default' } }]);
    const cLive = h.createWorkSession(app, 'demo-bot', { forkFromSessionId: pLive.row.id });
    const [stopPar, stillRun] = await h.withRunning([pLive, cLive], async () => {
      const r = await h.execTool(app, cLive, 'stopSession', { sessionId: pLive.row.id });
      return [r, pLive.row.state === 'running'] as const;
    });
    ok(stopPar.isError && stillRun, '[子杀父拦截失效]');

    const casFront = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', workspace: 'default' } }]);
    const entered = new Promise<void>((resolve) => { notifyCascade = resolve; });
    casFront.send('请验证级联停止');
    const casRun = casFront.run();
    await Promise.race([entered, h.sleep(1000)]);
    casFront.stop('用户手动停止');
    await casRun;
    ok(cascadeChild?.row.state === 'stopped' && cascadeChild.row.reply === '父会话已停止', '[父停子级联停止失效]');

    // 4. 目录接口与 /api/dev/open-in-vscode 边界校验
    const modelsResult = await api.remote('GET', '/api/models');
    const remoteTools = await api.remote('GET', '/api/tools');
    ok(modelsResult.status === 401 && remoteTools.status === 401, '[目录接口鉴权漏洞]');
    const mLoc = await api.get('/api/models');
    ok(mLoc.status === 200 && !mLoc.raw.includes('apiKey') && !mLoc.raw.includes('proxy') &&
      mLoc.raw.includes('demo/m1'), '[GET /api/models 异常]');
    const tLoc = await api.get('/api/tools');
    ok(tLoc.status === 200 && Array.isArray(tLoc.body.tools) && tLoc.body.tools.length === 40 &&
      tLoc.raw.includes('"xgai_ui"'), '[GET /api/tools 异常]');

    const uiClients = await api.post('/api/ui/action', { action: 'clients' });
    ok(uiClients.status === 200 && uiClients.body.ok === true && Array.isArray(uiClients.body.clients),
      '[xgai_ui clients 异常]');
    ok(httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/socket.io/' }), '[Socket.IO 静默路径配置异常]');
    const extUiSess = h.createProbeSession(app, 'demo-bot', 'web');
    extUiSess.写入扩展数据({ key: 'sessionAudience', value: 'external' });
    const [extUiRes, ownerUiRes] = await h.withRunning([extUiSess, frontSess], () => Promise.all([
      h.execTool(app, extUiSess, 'xgai_ui', { action: 'clients' }),
      h.execTool(app, frontSess, 'xgai_ui', { action: 'clients' }),
    ]));
    ok(extUiRes.isError && !ownerUiRes.isError && ownerUiRes.text.includes('"clients"'),
      `[xgai_ui 权限与执行校验失败] ext=${String(extUiRes.isError)} owner=${String(ownerUiRes.isError)} ${ownerUiRes.text}`);

    // 4.1 实时 Socket.IO 双向桥接（ui:sync + ui:cmd Ack）与远端 ?token= 拒绝校验
    const sioTok = 'probe-sio-secret';
    await h.withProbeApp({
      prefix: 'jimu-ui-sio-',
      configYaml: h.DEFAULT_PROBE_YAML
        + `\nserver: { enabled: true, host: 127.0.0.1, port: 0, token: ${sioTok}, worker_token: ui-worker }`,
      extra: { scheduler: { autoStart: false } },
    }, async ({ app: sioApp }) => {
      const base = h.busRead(sioApp, 'webApi', 'baseUrl');
      const mkFakeSock = (handshake: Record<string, unknown>) => ({ handshake }) as unknown as ServerSocket;
      ok(!httpTrace.isSocketIoAuthorized(sioApp.bus, mkFakeSock({
        address: h.REMOTE_IP, headers: {}, auth: {}, query: { token: sioTok },
      })), '[Socket.IO 远端 ?token= 应被拒绝]');
      ok(httpTrace.isSocketIoAuthorized(sioApp.bus, mkFakeSock({
        address: h.REMOTE_IP, headers: {}, auth: { token: sioTok }, query: {},
      })), '[Socket.IO 远端 auth.token 应放行]');

      const badSock = ioClient(base, {
        path: '/api/socket.io', reconnection: false, auth: { token: 'wrong-tok' }, query: { token: sioTok },
      });
      const rejected = await new Promise<boolean>((resolve) => {
        const tm = setTimeout(() => resolve(false), 3000);
        badSock.once('connect', () => { clearTimeout(tm); resolve(false); });
        badSock.once('connect_error', () => { clearTimeout(tm); resolve(true); });
      });
      badSock.disconnect();
      ok(rejected, '[Socket.IO 错令牌携带 ?token= 未被拒绝]');

      const uiSock = ioClient(base, { path: '/api/socket.io', reconnection: false, auth: { token: sioTok } });
      try {
        await new Promise<void>((resolve, reject) => {
          const tm = setTimeout(() => reject(new Error('ui_sock_timeout')), 3000);
          uiSock.once('connect', () => { clearTimeout(tm); resolve(); });
          uiSock.once('connect_error', (err) => { clearTimeout(tm); reject(err); });
        });
        uiSock.on('ui:cmd', (_cmd: unknown, ack?: (res: Record<string, unknown>) => void) => {
          ack?.({ ok: true, result: { title: 'ProbeUI' } });
        });
        uiSock.emit('ui:sync', {
          clientId: 'probe_pc', platform: 'pc', title: 'ProbeUI', urlPath: '/', viewport: { width: 1280, height: 800 },
        });
        const postUi = async (payload: Record<string, unknown>) => {
          const resp = await fetch(`${base}/api/ui/action`, {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${sioTok}` },
            body: JSON.stringify(payload),
          });
          return (await resp.json()) as Record<string, unknown>;
        };
        let listCount = 0;
        await h.waitUntil(async () => {
          const res = await postUi({ action: 'clients' });
          listCount = typeof res.count === 'number' ? res.count : 0;
          return listCount === 1;
        }, 3000);
        const inspected = await postUi({ action: 'inspect' });
        ok(listCount === 1 && inspected.ok === true && inspected.title === 'ProbeUI',
          `[Socket.IO ui:sync/ui:cmd 校验失败] count=${String(listCount)} title=${String(inspected.title)}`);
        uiSock.emit('ui:sync', { clientId: 'probe_pc', title: 'A'.repeat(500), urlPath: 'B'.repeat(1800) });
        uiSock.emit('ui:sync', { clientId: 'second-tab', title: '不应改绑' });
        const worker = ioClient(base, {
          path: '/api/socket.io', reconnection: false, auth: { token: 'ui-worker' },
        });
        try {
          worker.emit('ui:sync', { clientId: 'worker-tab' });
          await h.waitUntil(() => worker.connected, 2000);
          await h.sleep(80);
          const live = await postUi({ action: 'clients' });
          const first = h.toObjList(live.clients)[0] ?? {};
          ok(live.count === 1 && first.clientId === 'probe_pc' && h.field(first, 'title').length === 256 &&
            h.field(first, 'urlPath').length === 1024, '[Socket.IO 连接身份、单客户端或字段限长失效]');
        } finally { worker.disconnect(); }
      } finally { uiSock.disconnect(); }
    });

    const aLoc = await api.get('/api/approvals');
    ok(aLoc.status === 200 && aLoc.body.ok === true && Array.isArray(aLoc.body.items), '[GET /api/approvals 异常]');
    ok(httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/models' }) &&
      httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/tools' }), '[HttpTrace 静默白名单缺失]');
    for (const vc of [
      { addr: h.REMOTE_IP, loc: 'Tools.ts:1', code: 403 },
      { addr: '127.0.0.1', loc: '../package.json:1', code: 400 },
      { addr: '127.0.0.1', loc: 'utils/NoSuchProbeFile.js:1', code: 404 },
    ]) {
      const r = await api.post('/api/dev/open-in-vscode', { location: vc.loc }, { remoteAddress: vc.addr });
      ok(r.status === vc.code, `[open-in-vscode] ${vc.loc} 预期 ${String(vc.code)}`);
    }
  });
}


// ======================================= 2. 消息队列与统一收件生命周期探针 =======================================

/** 串联执行 appendMessages 全生命周期、append_to_session 与 bots.receiveMessage 探针。 */
export async function 检查队列与统一收件({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  // 1. appendMessages 全生命周期
  await h.withProbeApp({ prefix: 'jimu-append-life-' }, async ({ app }) => {
    const sess = h.createProbeSession(app, 'demo-bot', 'cli');
    sess.写入扩展数据({ key: 'workspace', value: 'default' });
    const st = { toolQ: false, inferQ: false, leaked: false };
    h.busOn(app, 'session/before-tool', 'queueDuringToolExec', (gate) => {
      if (gate.session.row.id !== sess.row.id || st.toolQ) return;
      st.toolQ = true;
      gate.session.appendMessage({ content: '工具执行期间排队' });
      if (gate.session.messages.some((m) => m.text === '工具执行期间排队')) st.leaked = true;
    }, '工具期排队');
    h.onModel(app, 'answerAppendLifecycleProbe', (req) => {
      if (req.session.row.id !== sess.row.id) return;
      const last = req.messages.at(-1)?.text ?? '';
      if (last === '首句' && !st.inferQ) {
        st.inferQ = true;
        req.session.appendMessage({ content: '推理中插队' });
        req.answer = h.ans('先答首句');
      } else if (last === '推理中插队') {
        req.answer = h.ans('', [{ id: 'tc_mid', name: 'list_dir', arguments: {} }]);
      } else {
        req.answer = h.ans(last === '工具执行期间排队' ? '工具和排队消息均已答复' : `复跑回复:${last}`);
      }
    });
    sess.appendMessage({ content: '首句' });
    ok(sess.appendMessages.length === 1 && sess.messages.length === 0, '[appendMessages idle 异常]');
    const rowDone = await sess.run();
    ok(rowDone.state === 'done' && sess.appendMessages.length === 0 && !st.leaked, '[appendMessages 运行搬运异常]');
    const summary = sess.messages.map((m) => `${m.role}:${m.text}`).join('|');
    let pos = -1;
    for (const part of ['user:首句', 'assistant:先答首句', 'user:推理中插队', 'assistant:', 'toolResult:',
      'user:工具执行期间排队', 'assistant:工具和排队消息均已答复']) {
      const idx = summary.indexOf(part, pos + 1);
      if (idx <= pos) { errors.push(`[appendMessages 时序错乱] ${part}`); break; }
      pos = idx;
    }
    const wakeChecks: ReadonlyArray<[string, () => void, string]> = [
      ['已完成再唤醒', () => {}, 'done'],
      ['已停止再唤醒', () => sess.stop('测试停止态'), 'stopped'],
      ['失败态再唤醒', () => { sess.row.state = 'failed'; }, 'failed'],
    ];
    for (const [text, prep, tag] of wakeChecks) {
      prep();
      sess.appendMessage({ content: text });
      const row = await sess.run();
      ok(row.state === 'done' && row.reply === `复跑回复:${text}`, `[${tag} 唤醒失败]`);
    }
    const persisted = await h.busCall(app, 'sessionStore', 'getSessionMessages', [{ sessionId: sess.row.id }]);
    ok(persisted.some((m) => m.text === '推理中插队') && persisted.some((m) => m.text === '已停止再唤醒'),
      '[appendMessages 持久化缺失]');

    sess.row.state = 'archived';
    const throws = async (fn: () => unknown) => { try { await fn(); return false; } catch { return true; } };
    const [bA, bS, bR] = await Promise.all([
      throws(() => sess.appendMessage({ content: '禁' })),
      throws(() => sess.send('禁')),
      throws(() => sess.run()),
    ]);
    ok(bA && bS && bR, '[archived 拦截失效]');
  });

  // 2. append_to_session 工具与 bots.receiveMessage 统一收件
  await h.withProbeApp({ prefix: 'jimu-append-tool-' }, async ({ app }) => {
    const slowGate = Promise.withResolvers<void>();
    try {
      h.onModel(app, 'answerInboxAndToolProbe', async (req) => {
        const t = req.messages.at(-1)?.text ?? '';
        if (t === '慢运行占用') { await slowGate.promise; req.answer = h.ans('慢运行收工'); return; }
        req.answer = h.ans(`应答:${t}`);
      });
      const caller = h.createProbeSession(app, 'demo-bot', 'web');
      caller.row.state = 'running';
      const targetDone = h.createProbeSession(app, 'demo-bot', 'web');
      targetDone.row.state = 'done';
      const targetRun = h.createProbeSession(app, 'demo-bot', 'web');
      targetRun.appendMessage({ content: '慢运行占用' });
      const slowP = targetRun.run();
      const otherBot = h.createProbeSession(app, 'bare-bot', 'web');
      const archSess = h.createProbeSession(app, 'demo-bot', 'web');
      archSess.row.state = 'archived';
      const workCaller = h.createWorkSession(app, 'demo-bot');
      workCaller.row.state = 'running';

      const callAppend = (actor: SessionInstance, sid: string, content: string) =>
        h.execTool(app, actor, 'append_to_session', { sessionId: sid, content });
      const resD = await callAppend(caller, targetDone.row.id, '唤醒已完成会话');
      const dJson = h.parseJsonObj(resD.text);
      ok(!resD.isError && dJson.ok === true && dJson.resumed === true && dJson.queuedCount === 1,
        `[append_to_session 唤醒失败] ${resD.text}`);
      const waitUntilResult = await h.waitUntil(() => targetDone.row.state === 'done' &&
        targetDone.row.reply === '应答:唤醒已完成会话', 2000);
      ok(waitUntilResult,
        '[append_to_session 唤醒未收工]');
      const resR = await callAppend(caller, targetRun.row.id, '运行中追加一句');
      const rJson = h.parseJsonObj(resR.text);
      ok(!resR.isError && rJson.ok === true && rJson.resumed === false && rJson.queuedCount === 1,
        '[append_to_session 运行中追加失败]');
      slowGate.resolve();
      await slowP;

      for (const dc of [
        { lbl: '自追加', a: caller, sid: caller.row.id }, { lbl: '跨机器人', a: caller, sid: otherBot.row.id },
        { lbl: '已归档', a: caller, sid: archSess.row.id }, { lbl: 'work禁止', a: workCaller, sid: targetDone.row.id },
      ]) {
        const callAppendResult = await callAppend(dc.a, dc.sid, '越权测试');
        ok(callAppendResult.isError, `[append_to_session 安全越权未拦] ${dc.lbl}`);
      }
      caller.row.state = 'done';
      workCaller.row.state = 'done';

      const [r1, r2, r3] = await Promise.all([
        h.busCall(app, 'bots', 'receiveMessage', [{ channel: 'feishu', botId: 'demo-bot',
          sender: 'ou_1', scopeKey: 'feishu:ou_1', text: '飞书1', metadata: { chatId: 'oc_9' } }]),
        h.busCall(app, 'bots', 'receiveMessage', [{ channel: 'feishu', botId: 'demo-bot',
          sender: 'ou_1', scopeKey: 'feishu:ou_1', text: '飞书2', metadata: { chatId: 'oc_9' } }]),
        h.busCall(app, 'bots', 'receiveMessage', [{ channel: 'feishu', botId: 'demo-bot',
          sender: 'ou_2', scopeKey: 'feishu:ou_2', text: '访客2' }]),
      ]);
      const [row1, row3] = await Promise.all([r1.turn.runResult, r3.turn.runResult]);
      ok(r1.turn.session.row.id === r2.turn.session.row.id && r1.count === 2 &&
        r1.turn.session.row.id !== r3.turn.session.row.id && r1.turn.session.读取扩展数据('channel') === 'feishu' &&
        r1.turn.session.读取扩展数据('chatId') === 'oc_9' && row1.reply === '应答:飞书1\n飞书2' && row3.reply === '应答:访客2',
        '[bots.receiveMessage 异常]');
    } finally { slowGate.resolve(); }
  });
}


// ======================================= 3. 独立提示词热重载与 N 层树形轨迹探针 =======================================

/** 串联执行独立提示词目录、Bot 配置无损写回热重载与 N 层树形轨迹模板全量回归探针。 */
export async function 检查提示词配置与树形轨迹({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const promptYaml = [
    h.DEMO_PROV,
    'bots:\n  - { id: demo-bot, name: 提示词助手, model: demo/m1, system_prompt: 来自配置的内联提示词, workspace: default }',
    '  - { id: file-bot, name: 文件提示词助手, model: demo/m1, system_prompt: 应被覆盖, workspace: default }',
  ].join('\n');

  // 1. prompts/ 自动种入、file-bot 磁盘优先与既有文件不覆盖
  await h.withProbeApp({ prefix: 'jimu-prompts-seed-', configYaml: promptYaml, withWeb: true,
    getFastify }, async ({ app, tempDir, fastify: f }) => {
    const api = h.mkApi(f!);
    const baseFile = path.join(tempDir, 'prompts', '01_dsh_base.md');
    const ovFile = path.join(tempDir, 'prompts', '02_jimu_override.md');
    ok(fs.existsSync(baseFile) && fs.readFileSync(baseFile, 'utf8') === harnessPrompt.HARNESS_BASE_PROMPT,
      '[01_dsh_base.md 异常]');
    ok(fs.existsSync(ovFile) && fs.readFileSync(ovFile, 'utf8') === harnessPrompt.JIMU_OVERRIDE_PROMPT,
      '[02_jimu_override.md 异常]');
    h.writeFiles(tempDir, { 'prompts/bots/file-bot.md': '来自磁盘文件的专属提示词' });

    const cap = new Map<string, { readonly sys: string[]; readonly trace: unknown }>();
    h.onModel(app, 'capturePromptTraceProbe', (req) => {
      cap.set(req.session.row.id, { sys: [...req.system], trace: req.promptTrace });
      req.answer = h.ans('prompt-ok');
    });
    const s1 = h.createProbeSession(app, 'demo-bot', 'cli');
    s1.send('检验内联');
    await s1.run();
    const s2 = h.createProbeSession(app, 'file-bot', 'cli');
    s2.send('检验磁盘');
    await s2.run();
    const c1 = cap.get(s1.row.id);
    const c2 = cap.get(s2.row.id);
    const t1 = h.obj(c1?.trace);
    const segs1 = h.toObjList(t1.segments);
    const segs2 = h.toObjList(h.obj(c2?.trace).segments);
    ok(c1?.sys[0] === harnessPrompt.HARNESS_BASE_PROMPT && t1.promptDir === 'prompts/' &&
      segs1.length === 3, '[demo-bot 提示词轨迹异常]');
    ok(segs1[0]?.path === 'prompts/01_dsh_base.md' && segs1[2]?.path === 'inline:config.yaml', '[demo-bot 提示词路径错误]');
    ok(c2?.sys[2] === '来自磁盘文件的专属提示词' && segs2[2]?.path === 'prompts/bots/file-bot.md', '[file-bot 磁盘提示词失效]');

    const badOpen = await api.post('/api/dev/open-in-vscode', { location: 'prompts/../config.yaml:1' });
    const missOpen = await api.post('/api/dev/open-in-vscode', { location: 'prompts/bots/not-exist.md' });
    ok(badOpen.status === 400 && missOpen.status === 404, '[提示词跳转校验异常]');
  });

  await h.withTempDir('jimu-prompts-keep-', async (persistDir) => {
    const customBase = 'You are a custom preserved DSH base prompt.';
    h.writeFiles(persistDir, { 'prompts/01_dsh_base.md': customBase });
    await h.withApp(persistDir, { configYaml: promptYaml }, async ({ app: appKeep }) => {
      ok(fs.readFileSync(path.join(persistDir, 'prompts', '01_dsh_base.md'), 'utf8') === customBase, '[提示词覆盖违例]');
      let seen = '';
      h.onModel(appKeep, 'captureCustomBase', (req) => { seen = req.system[0] ?? ''; req.answer = h.ans('keep-ok'); });
      const sk = h.createProbeSession(appKeep, 'demo-bot', 'cli');
      sk.send('检验保留');
      await sk.run();
      ok(seen === customBase, `[未尊重磁盘提示词] ${seen}`);
    });
  });

  // 2. GET /api/bots 丰富元数据与 PATCH /api/bots/:botId 无损写回 config.yaml
  await h.withTempDir('jimu-bot-patch-', async (tempDir) => {
    const secKey = 'sk-bot-patch-secret-999';
    const secFs = 'sec_feishu_must_not_leak_888';
    const cfgPath = path.join(tempDir, 'config.yaml');
    const initYaml = [
      '# 顶部系统配置注释（必须保留）',
      `providers:\n  demo:\n    api: openai-completions\n    base_url: http://127.0.0.1:9/v1\n  `
        + `  api_key: ${secKey} # 供应商密钥注释\n    models: [m1, m2]`,
      'bots:\n  - id: demo-bot\n    name: 自检助手\n    model: demo/m1 # 机器人默认模型注释\n    '
        + 'system_prompt: 原始内联提示词\n    workspace: default',
      `channels:\n  feishu:\n    enabled: true\n    apps:\n      - app_id: cli_a1234567890\n    `
        + `    app_secret: ${secFs}\n        bot_id: demo-bot`,
    ].join('\n');
    fs.writeFileSync(cfgPath, `${initYaml}\n`, 'utf8');
    await h.withApp(tempDir, { withWeb: true, getFastify, extra: { configYaml: undefined,
      feishu: { enabled: false } } }, async ({ app, fastify: f }) => {
      const api = h.mkApi(f!);
      const listRes = await api.get('/api/bots');
      ok(listRes.status === 200 && !listRes.raw.includes(secKey) && !listRes.raw.includes(secFs),
        '[GET /api/bots 失败或密钥泄漏]');
      h.assertNoHostPathLeak(errors, 'GET /api/bots', listRes.raw);
      const b0 = h.obj(h.toObjList(listRes.body.bots)[0]);
      const fsMeta = h.obj(b0.feishu);
      ok(b0.systemPrompt === '原始内联提示词' && b0.relayWorker === '' && Array.isArray(b0.webhooks) &&
        fsMeta.enabled === true && fsMeta.appIdMasked === 'cli_a1****' && b0.promptDir === 'prompts/' &&
        Array.isArray(b0.promptFiles) && b0.promptFiles[0] === 'prompts/01_dsh_base.md', '[GET /api/bots 元数据缺失]');

      const [miss, badWs, badUrl, badNm] = await Promise.all([
        api.patch('/api/bots/not-exist-bot', { model: 'demo/m2' }),
        api.patch('/api/bots/demo-bot', { workspace: '../evil' }),
        api.patch('/api/bots/demo-bot', { webhooks: [{ id: 'w1', name: 'bad', url: 'ftp://bad/hook',
          enabled: true }] }),
        api.patch('/api/bots/demo-bot', { webhooks: [{ id: 'w2', name: '  ', url: 'https://ok/hook',
          enabled: true }] }),
      ]);
      ok(miss.status === 404 && badWs.status === 400 && badUrl.status === 400 &&
        badNm.status === 400, '[PATCH /api/bots 校验拦截失败]');

      const patch = await api.patch('/api/bots/demo-bot', {
        model: 'demo/m2', workspace: 'ws-alpha', systemPrompt: '热重载后的新提示词', relayWorker: 'worker-alpha',
        webhooks: [{ id: 'wh_1', name: '结果推送', url: 'https://hook.example.com/notify', enabled: true }],
      });
      ok(patch.status === 200 && !patch.raw.includes(secKey) && !patch.raw.includes(secFs), '[PATCH /api/bots 失败]');
      const disk = fs.readFileSync(cfgPath, 'utf8');
      for (const keep of ['# 顶部系统配置注释（必须保留）', '# 供应商密钥注释', '# 机器人默认模型注释', secKey, secFs,
        'https://hook.example.com/notify', 'ws-alpha', 'demo/m2', '热重载后的新提示词']) {
        ok(disk.includes(keep), `[YAML 无损写回丢失内容] ${keep}`);
      }
      const rb = h.busCall(app, 'resources', 'pickBot', ['demo-bot']);
      ok(rb?.model === 'demo/m2' && rb.workspace === 'ws-alpha' && rb.systemPrompt === '热重载后的新提示词' &&
        rb.relayWorker === 'worker-alpha' && rb.webhooks?.length === 1, '[热重载未生效]');
    });
  });

  // 3. N 层树形轨迹与 7 类精简模板（含续聊第二条 depth=0 entry）
  const treeYaml = `${h
    .DEMO_PROV}\nbots:\n  - { id: demo-bot, name: 树形轨迹助手, model: demo/m1, system_prompt: 专属提示词, workspace: default }`;
  await h.withProbeApp({ prefix: 'jimu-tree-trace-', withWeb: true, getFastify, logDir: undefined,
    extra: { logDir: undefined }, configYaml: treeYaml },
    async ({ app, tempDir, fastify: f }) => {
      const api = h.mkApi(f!);
      h.onModel(app, 'driveToolAndReplyTrace', (req) => {
        if (req.messages.some((m) => m.role === 'toolResult')) {
          req.answer = h.ans('树形轨迹验证完成');
        } else {
          req.answer = h.ans('', [{ id: 'tc_tree_1', name: 'list_dir', arguments: { path: '' } }]);
        }
      });
      const sub = await api.post('/api/message/async', { text: '树形轨迹全模板验证', botId: 'demo-bot' });
      const sid = h.field(sub.body, 'sessionId');
      if (sub.status !== 202 || !(await h.waitDone(app, sid, 4000))) {
        errors.push('[树形轨迹探针提交或超时失败]');
        return;
      }
      const tracePath = path.join(tempDir, 'logs', 'sessions', `${sid}.trace.jsonl`);
      const logPath = path.join(tempDir, 'logs', 'sessions', `${sid}.log`);
      ok(fs.existsSync(logPath) && fs.existsSync(tracePath), '[轨迹文件缺失]');
      if (fs.existsSync(tracePath)) h.assertNoHostPathLeak(errors, '.trace.jsonl', fs.readFileSync(tracePath, 'utf8'));

      const logRes = await api.get(`/api/sessions/${sid}/log`);
      ok(logRes.status === 200 && Array.isArray(logRes.body.lines) && logRes.body.lines.length > 0,
        '[GET /api/sessions/:id/log 失败]');
      h.assertNoHostPathLeak(errors, 'GET /api/sessions/:id/log', logRes.raw);
      const rawLog = await api.get(`/api/sessions/${sid}/log?view=raw`);
      ok(rawLog.status === 200 && h.toObjList(rawLog.body.treeSteps).length === 0 &&
        Array.isArray(rawLog.body.lines) && rawLog.body.lines.length > 0, '[原始日志不应加载调用树]');

      const steps = h.toObjList(logRes.body.treeSteps);
      const spans = new Set(steps.map((s) => h.str(s.spanId)).filter(Boolean));
      const depths = new Set(steps.map((s) => s.depth).filter((d): d is number => typeof d === 'number'));
      const tpls = new Set(steps.map((s) => h.field(h.obj(s.template), 'type')).filter(Boolean));
      for (const s of steps) {
        const pId = h.field(s, 'parentSpanId');
        if (pId.length > 0) ok(spans.has(pId), `[调用树断链] ${pId}`);
      }
      for (const d of [0, 1, 2, 3]) ok(depths.has(d), `[调用树深度缺失] depth=${String(d)}`);
      for (const t of ['entry', 'state_change', 'message', 'tools_list', 'tool_exec', 'prompt_inject', 'model_call']) {
        ok(tpls.has(t), `[精简模板缺失] ${t}`);
      }
      const pTpl = h.obj(steps.find((s) => h.obj(s.template).type === 'prompt_inject')?.template);
      ok(pTpl.promptDir === 'prompts/' && h.obj(h.toObjList(pTpl.segments)[0]).path === 'prompts/01_dsh_base.md',
        '[prompt_inject 模板异常]');

      const sessionsResult = await api.post(`/api/sessions/${sid}/messages`, { text: '多轮续聊树形验证' });
      ok(sessionsResult.status === 202, '[多轮续聊提交失败]');
      await h.waitUntil(() => {
        const s = h.getProbeSession(app, sid);
        return s !== undefined && !s.loopRunning && s.row.state === 'done';
      }, 3000);
      const fStepsResult = await api.get(`/api/sessions/${sid}/log`);
      const fSteps = h.toObjList(fStepsResult.body.treeSteps);
      const entries = fSteps.filter((x) => h.obj(x.template).type === 'entry');
      ok(entries.length >= 2, `[续聊入口缺失] count=${String(entries.length)}`);
    });
}

/** 断言单场会话切片日志首行与 HTTP 日志均包含真实 [ENTRY] 入口轨迹且零宿主机路径泄漏。 */
async function assertEntryFirstLine(p: {
  readonly app: JimuApp; readonly fastify: fastify.FastifyInstance; readonly sessionId: string;
  readonly endpoint: string; readonly locPrefix: string; readonly chain: readonly string[]; readonly errors: string[];
}): Promise<void> {
  const { app, fastify: f, sessionId, endpoint, locPrefix, chain, errors } = p;
  if (!/^\d{20}$/u.test(sessionId)) { errors.push(`[入口轨迹探针] 非法 sid=${sessionId}`); return; }
  const slicePath = app.bus.trace.RunSilent(() => h.busCall(app, 'sessions', 'getLogPath', [sessionId]));
  if (!fs.existsSync(slicePath)) { errors.push(`[入口轨迹探针] 缺失切片日志 (${endpoint})`); return; }
  const diskText = fs.readFileSync(slicePath, 'utf8');
  const first = diskText.trim().split(/\r?\n/u)[0] ?? '';
  for (const tok of ['[ENTRY]', endpoint, locPrefix, ...chain]) {
    h.check(errors, first.includes(tok), `[入口轨迹首行缺失] ${endpoint} 缺 "${tok}"`);
  }
  h.assertNoHostPathLeak(errors, `${endpoint} 切片日志`, diskText);
  const httpLog = await h.req(f, 'GET', `/api/sessions/${sessionId}/log`);
  const hFirst: unknown = Array.isArray(httpLog.body.lines) ? httpLog.body.lines[0] : '';
  h.check(errors, httpLog.status === 200 && typeof hFirst === 'string' && hFirst.includes('[ENTRY]') &&
    hFirst.includes(endpoint),
    `[入口轨迹接口异常] ${sessionId}`);
  h.assertNoHostPathLeak(errors, `GET /api/sessions/${sessionId}/log`, httpLog.raw);
}


// ======================================= 4. 多渠道入站 [ENTRY] 入口轨迹探针 =======================================

/** 实测 HTTP 对话、工作区会话与飞书入站产生的切片日志首行 [ENTRY] 真实入口轨迹。 */
export async function 检查入站入口轨迹({ errors, getFastify }: h.ProbeInput): Promise<void> {
  // 1. 验证 HTTP 异步对话与工作区会话入口产生的 [ENTRY] 切片日志首行
  const entryYaml = [
    h.DEMO_PROV,
    'bots:\n  - { id: demo-bot, name: 入口探针助手, model: demo/m1, workspace: default }',
    '  - { id: chat-bot, name: 同步探针助手, model: demo/m1, workspace: default }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'jimu-entry-trace-', configYaml: entryYaml, withWeb: true, getFastify,
    logDir: undefined, extra: { logDir: undefined } }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!);
    h.onReply(app, 'answerEntryTraceProbe', () => 'entry-probe-ok');
    const r1 = await api.post('/api/message/async', { text: '异步1', botId: 'demo-bot' });
    await assertEntryFirstLine({ app, fastify: f!, sessionId: h.field(r1.body, 'sessionId'),
      endpoint: 'POST /api/message/async', locPrefix: 'flow/D1_Http.ts:',
      chain: ['SessionRoutes.postMessageAsync', 'bots.receiveMessage'], errors });
    const r2 = await api.post('/api/workspaces/default/sessions', { text: '工作区入口', kind: 'front', botId: 'demo-bot' });
    await assertEntryFirstLine({ app, fastify: f!, sessionId: h.field(r2.body, 'sessionId'),
      endpoint: 'POST /api/workspaces/:workspaceId/sessions', locPrefix: 'plugins/ch_web_api/WorkspaceRoutes.ts:',
      chain: ['WorkspaceRoutes.postWorkspaceSession', 'workspaces.startOrForkSession'], errors });
  });

  // 2. 验证飞书离线入站事件产生的 [ENTRY] 切片日志首行与零宿主机路径泄漏
  const hook: { inboundFn?: (ev: unknown) => unknown } = {};
  const sdkFactory: FeishuSdkFactory = {
    createClient: async () => ({
      request: async () => ({ bot: { open_id: 'ou_bot_entry' } }),
      im: { v1: {
        message: { reply: async () => ({ code: 0, data: { message_id: 'om_r' } }),
          create: async () => ({ code: 0, data: { message_id: 'om_c' } }) },
        messageReaction: { create: async () => ({ data: { reaction_id: 'rx' } }), delete: async () => undefined },
      } },
    }) as unknown as larkSdk.Client,
    createDispatcher: async () => ({ register(hs) { hook.inboundFn = hs['im.message.receive_v1']; } }),
    createWsClient: async (opts) => ({
      start: async () => { if (typeof opts.onReady === 'function') Reflect.apply(opts.onReady, undefined, []); },
      close() { /* 离线释放 */ },
    }),
  };
  const fsYaml = [
    h.DEMO_PROV,
    'bots:\n  - { id: demo-bot, name: 飞书入口助手, model: demo/m1, workspace: default }',
    'channels:\n  feishu:\n    enabled: true\n    owner_open_ids: [ou_entry_owner]\n    apps:\n '
      + '     - { app_id: cli_a8888entryprobe, app_secret: sec_entry_probe, bot_id: demo-bot }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'jimu-feishu-entry-', configYaml: fsYaml, withWeb: true, getFastify,
    logDir: undefined, extra: { logDir: undefined, feishu: { autoConnect: true, sdkFactory } } },
      async ({ app, fastify: f }) => {
    if (!(await h.waitUntil(() => hook.inboundFn !== undefined, 2000)) || !hook.inboundFn) {
      errors.push('[飞书入口轨迹探针] WS 未就绪');
      return;
    }
    h.onReply(app, 'answerFeishuEntryProbe', () => 'feishu-entry-ok');
    hook.inboundFn(makeFeishuEvent({ messageId: 'om_entry_trace_1', chatId: 'oc_entry_p2p', chatType: 'p2p',
      senderOpenId: 'ou_entry_owner', messageType: 'text', content: '{"text":"飞书入口追踪验证"}' }));
    const hasSess = await h.waitUntil(() => h.busCall(app, 'sessions', 'list',
      []).some((s) => s.state === 'done'), 3000);
    const list = h.busCall(app, 'sessions', 'list', []);
    if (!hasSess || list.length === 0) { errors.push('[飞书入口轨迹探针] 未在 3 秒内完成'); return; }
    await assertEntryFirstLine({ app, fastify: f!, sessionId: list[0].id, endpoint: 'FEISHU im.message.receive_v1',
      locPrefix: 'flow/D2_Feishu.ts:', chain: ['ch_feishu.handleInboundEvent', 'bots.receiveMessage'], errors });
  });
}


// =============================== 5. v0.8.111 父子单层层级、Master 审计隔离、d3runtime、口语清洗与视口联动探针 ===============================

/** 实测 v0.8.111 父子单层 Bot 约束、Master 单向审计隔离、d3runtime 脱敏状态、口语热词清洗与画布视口指令。 */
export async function 检查111父子层级与离线运行时探针({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  // 1. 纯算法探针：0ms 仅清理 <|...|> 控制标签与多余空白，100% 原字不删不翻字
  const cleaned = decisionPlugin.cleanOralAndAlignHotwords('<|zh|><|NEUTRAL|>嗯，那个，把周小林的 mineru 方案卡片放大一点',
    ['周小灵', 'MinerU']);
  ok(cleaned === '嗯，那个，把周小林的 mineru 方案卡片放大一点', `[语音原字保留校验异常] actual=${cleaned}`);

  // 2. 全栈离线探针：三层父子约束 + 三级单向审计隔离 + ui_control(front/work) + d3runtime 6 包零路径泄露
  const yamlText = [
    h.DEMO_PROV, 'bots:',
    '  - { id: parent-bot, name: 周小灵, model: demo/m1, workspace: default }',
    '  - { id: child-a, name: 好友甲, model: demo/m1, workspace: default, parent_bot_id: '
      + 'parent-bot, feishu_open_ids: [ou_friend_a] }',
    '  - { id: child-b, name: 好友乙, model: demo/m1, workspace: default, parent_bot_id: '
      + 'parent-bot, feishu_open_ids: [ou_friend_b] }',
    '  - { id: grp-a1, name: 好友甲共享群, model: demo/m1, workspace: default, parent_bot_id: child-a,'
      + ' shared_member_bot_ids: [child-b], feishu_open_ids: [oc_grp_a1] }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'jimu-v112-', configYaml: yamlText, withWeb: true,
    getFastify }, async ({ app, fastify: f, tempDir }) => {
    const api = h.mkApi(f!);
    // 2.1 三层父子约束校验
    const [selfRes, cycleRes, fourthRes] = await Promise.all([
      api.patch('/api/bots/parent-bot', { parentBotId: 'parent-bot' }),
      api.patch('/api/bots/parent-bot', { parentBotId: 'child-a' }),
      api.post('/api/bots', { name: '非法第四层', parentBotId: 'grp-a1' }),
    ]);
    ok(selfRes.status === 400 && cycleRes.status === 400 && fourthRes.status === 400,
      `[v0.8.112 三层父子约束失效] ${String(selfRes.status)}/${String(cycleRes.status)}/${String(fourthRes.status)}`);

    // 2.2 三级单向审计隔离
    const dayDir = '2026-12-10';
    h.writeFiles(path.join(tempDir, 'channels'), {
      [`ch_feishu_child-a/${dayDir}/chat.md`]: '好友甲专属进度记录-ALPHA',
      [`ch_feishu_child-b/${dayDir}/chat.md`]: '好友乙私密记录-BETA',
      [`ch_feishu_grp-a1/${dayDir}/chat.md`]: '三层共享群业务记录-GAMMA',
      [`ch_feishu_child-a/${dayDir}/attachments/plan.txt`]: '好友甲附件核心正文',
    });
    const mkRunning = (botId: string, isOwner: boolean, kind: 'front' | 'work' = 'front') => {
      const s = h.busCall(app, 'sessions', 'create', [{
        kind, model: 'demo/m1', originBotId: botId, currentBotId: botId, meta: { botId, workspace: 'default', isOwner },
      }]);
      s.标记运行中();
      return s;
    };
    const masterSess = mkRunning('parent-bot', true);
    const histMaster = await h.execTool(app, masterSess, 'read_channel_history', { childBotId: 'child-a', days: 3 });
    const histMasterL3 = await h.execTool(app, masterSess, 'read_channel_history', { childBotId: 'grp-a1', days: 3 });
    const attMaster = await h.execTool(app, masterSess, 'read_file',
      { path: `channels/ch_feishu_child-a/${dayDir}/attachments/plan.txt` });
    ok(!histMaster.isError && histMaster.text.includes('好友甲专属进度记录-ALPHA') && !histMaster.text.includes('BETA'),
      `[v0.8.112 Master审计子好友记录失败] ${histMaster.text}`);
    ok(!histMasterL3.isError && histMasterL3.text.includes('三层共享群业务记录-GAMMA'),
      `[v0.8.112 Master穿透审计三层群失败] ${histMasterL3.text}`);
    ok(!attMaster.isError && attMaster.text.includes('好友甲附件核心正文'), `[v0.8.112 Master审计子好友附件失败] ${attMaster.text}`);

    const friendASess = mkRunning('child-a', false);
    const friendAGrp = await h.execTool(app, friendASess, 'read_channel_history', { childBotId: 'grp-a1', days: 3 });
    const friendACross = await h.execTool(app, friendASess, 'read_channel_history', { childBotId: 'child-b', days: 3 });
    const friendACrossAtt = await h.execTool(app, friendASess, 'read_file',
      { path: `channels/ch_feishu_child-b/${dayDir}/attachments/plan.txt` });
    ok(!friendAGrp.isError && friendAGrp.text.includes('GAMMA'), `[v0.8.112 好友甲看名下群失败] ${friendAGrp.text}`);
    ok(friendACross.isError && friendACrossAtt.isError, '[v0.8.112 好友甲跨好友越权未拦截]');

    const friendBShared = await h.execTool(app, mkRunning('child-b', false), 'read_channel_history',
      { childBotId: 'grp-a1', days: 3 });
    ok(!friendBShared.isError && friendBShared.text.includes('GAMMA'),
      `[v0.8.112 共同群成员好友乙查看共享群失败] ${friendBShared.text}`);
    const grpResult = await h.execTool(app, mkRunning('grp-a1', false), 'read_channel_history',
      { childBotId: 'child-a', days: 3 });
    ok(grpResult.isError,
      '[v0.8.112 三层群向上越权读取父好友私聊未拦截]');

    // 2.3 focus_set viewport + ui_control 前后台通用自控（非主人拒绝）
    let capturedVp: boardRoomUtils.FocusViewportCommand | undefined;
    const unsubVp = boardRoomUtils.subscribeFocusViewport((cmd) => { capturedVp = cmd; });
    try {
      const vpTool = await h.execTool(app, masterSess, 'focus_set', { action: 'viewport',
        zoom: 1.25, centerTitle: '玄圭' });
      ok(!vpTool.isError && capturedVp?.scopeId === 'parent-bot' && capturedVp.zoom === 1.25 &&
        capturedVp.centerTitle === '玄圭',
        `[v0.8.112 focus_set viewport 异常] ${vpTool.text}`);
    } finally { unsubVp(); }

    const masterWorkSess = mkRunning('parent-bot', true, 'work');
    const uiCmds: boardRoomUtils.UiControlCommand[] = [];
    const unsubUi = boardRoomUtils.subscribeUiControlCommands((cmd) => { uiCmds.push(cmd); });
    try {
      const uiFront = await h.execTool(app, masterSess, 'ui_control', { nav: 'bots',
        workspaceView: 'focus', dockCollapsed: true });
      const uiWork = await h.execTool(app, masterWorkSess, 'ui_control', { nav: 'settings',
        settingsCategory: 'plugins' });
      const uiDenied = await h.execTool(app, friendASess, 'ui_control', { nav: 'settings' });
      ok(!uiFront.isError && !uiWork.isError && uiDenied.isError && uiCmds.length === 2,
        `[v0.8.112 ui_control 校验异常] cmds=${String(uiCmds.length)}`);
      ok(uiCmds[0]?.dockCollapsed === true && uiCmds[1]?.settingsCategory === 'plugins', '[v0.8.112 ui_control 载荷不符]');
    } finally { unsubUi(); }

    // 2.4 d3runtime 6 包脱敏状态零路径泄露 + 若本机存在 xgai-docparse 则实测纯 Rust 解析
    const d3Res = await api.get('/api/d3runtime/status');
    const d3Items = h.toObjList(d3Res.body.items);
    ok(d3Res.status === 200 && d3Items.length === 6, `[v0.8.112 d3runtime 状态数量异常] ${String(d3Items.length)}`);
    h.assertNoHostPathLeak(errors, 'GET /api/d3runtime/status', d3Res.raw);

    const d3Root = path.join(tempDir, 'd3runtime');
    h.writeFiles(d3Root, { 'docparse/xgai-docparse.exe': Buffer.alloc(60_000) });
    ok(d3RuntimeManager.isD3RuntimePackReady(d3Root, 'docparse'), '[v0.8.112 docparse 就绪检测异常]');

    const rustBin = path.resolve(process.cwd(), 'apps', 'docparse', 'target', 'release', 'xgai-docparse.exe');
    if (fs.existsSync(rustBin)) {
      const htmlPath = path.join(tempDir, 'sample.html');
      fs.writeFileSync(htmlPath, '<html><body><h1>玄圭极速解析</h1><p>Rust 原生正文验证通过</p></body></html>', 'utf8');
      const parsed = d3RuntimeManager.tryExtractWithRustDocparse({ filePath: htmlPath,
        d3Root, exePathOverride: rustBin });
      ok(parsed !== undefined && parsed.kind === 'html' && parsed.text.includes('玄圭极速解析'),
        `[v0.8.112 Rust docparse 解析异常] ${JSON.stringify(parsed)}`);
    }
  });
}
