/**
 * 积木 AI 内建工具守卫、消息队列统一收件、独立提示词热重载与 N 层树形/入口轨迹探针套件：
 * 1. 验证 36 项工具权限隔离（`front` vs `work`）、工作区路径沙箱、并发写锁与本机开发调试路由；
 * 2. 验证 `appendMessages` 全生命周期、`append_to_session`、`bots.receiveMessage` 与多渠道 `[ENTRY]` 入口轨迹；
 * 3. 验证独立 `prompts/` 目录、Bot 配置无损写回热重载与 N 层树形结构化调用链模板；
 * 4. 核心导出：`makeFeishuEvent`、`检查内建工具与开发路由`、`检查队列与统一收件`、`检查提示词配置与树形轨迹`、`检查入站入口轨迹`。
 * 上游调用方：`CheckSuiteRegistry.ts`、`FeishuAndAuditProbes.ts`；下游依赖：`ProbeHarness.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import type * as fastify from 'fastify';
import type { JimuApp } from '../../src/Bus.ts';
import * as mainEntry from '../../src/flow.ts';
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
  readonly messageId: string; /** 消息 ID */
  readonly chatId: string; /** 会话 ID */
  readonly chatType: string; /** 聊天类型 */
  readonly senderOpenId: string; /** 发送者 open_id */
  readonly messageType: string; /** 消息类型 */
  readonly content: string; /** 消息正文 JSON */
  readonly parentId?: string; /** 可选父消息 ID */
  readonly mentions?: unknown[]; /** 可选 @ 提及数组 */
}): Record<string, unknown> {
  return { sender: { sender_id: { open_id: p.senderOpenId }, sender_type: 'user' }, message: {
      message_id: p.messageId, chat_id: p.chatId, chat_type: p.chatType, message_type: p.messageType,
      content: p.content, parent_id: p.parentId, mentions: p.mentions } };
}

/** 串联执行内建工具清单、工作区守卫、并发写锁、work 子会话派生及目录/VSCode 开发路由探针。 */
export async function 检查内建工具与开发路由(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  await h.withProbeApp({ prefix: 'jimu-tools-probe-', withWeb: true, getFastify }, async ({ app, fastify: f }) => {
    const fastifyInst = f!;
    // 1. 工具总数、归属与 front/work 权限隔离
    const allTools = h.busCall(app, 'tools', 'listAll', []);
    ok(allTools.length === 39, `[工具总数异常] 预期 39，实际=${String(allTools.length)}`);
    ok(allTools.some((t) => t.name === 'submit_reply' && t.owner === 'ch_web_api'), '[submit_reply 归属异常]');
    ok(allTools.some((t) => t.name === 'xgai_ui' && t.owner === 'ch_web_api'), '[xgai_ui 归属异常]');
    const bNames = h.busCall(app, 'builtinTools', 'listRegisteredToolNames', []);
    const coreOk = [
      'run_command', 'memory_read', 'memory_search', 'memory_drawer_read', 'memory_supersede',
      'push_message', 'focus_set', 'feishu_send_file', 'ui_control',
    ].every((n) => bNames.includes(n));
    ok(bNames.length === 19 && coreOk, `[builtin-tools 数量异常] ${String(bNames.length)}`);
    for (const priv of ['memory_search', 'memory_drawer_read', 'memory_supersede']) {
      ok(!boardRoomUtils.EXTERNAL_SAFE_TOOLS.has(priv), `[外部客户白名单越权] ${priv}`);
    }
    for (const bn of bNames) {
      ok(allTools.some((t) => t.name === bn && t.owner === 'builtin-tools'), `[builtin-tools 归属异常] ${bn}`);
    }
    const fNames = app.bus
      .CallFn({ from: 'check', plugin: 'tools', fn: 'listForKind', args: ['front'], reason: 'front 工具' })
      .map((t) => t.name);
    const wNames = app.bus
      .CallFn({ from: 'check', plugin: 'tools', fn: 'listForKind', args: ['work'], reason: 'work 工具' })
      .map((t) => t.name);
    const sharedReq = ['write_file', 'edit_file', 'checklist_list', 'checklist_create', 'checklist_update',
      'checklist_add_block', 'scheduler_list', 'scheduler_create', 'scheduler_toggle'];
    ok(!allTools.some((tool) => tool.name.startsWith('aobb_')), '[未选装的外部工具泄漏到默认会话]');
    for (const n of ['list_dir', 'read_file', 'search_files', 'create_work_session', 'append_to_session',...sharedReq,
    ]) { ok(fNames.includes(n), `[front 权限缺失] ${n}`);
    }
    ok(!fNames.includes('delete_file'), '[front 越权] 不应包含 delete_file');
    for (const n of ['delete_file', ...sharedReq]) ok(wNames.includes(n), `[work 权限缺失] ${n}`);
    for (const n of ['create_work_session', 'append_to_session'])
      ok(!wNames.includes(n), `[work 权限隔离失败] ${n}`);

    const sig = new AbortController().signal;
    const execTool = (session: SessionInstance, name: string, args: Record<string, unknown>, callSig = sig) =>
      app.bus.CallFn({ from: 'check', plugin: 'tools', fn: 'execute',
        args: [{ call: { id: `tc_${name}`, name, arguments: args }, session, signal: callSig }], reason: `自检 ${name}`,
      });
    const frontSess = h.createProbeSession(app, 'demo-bot', 'cli');
    frontSess.写入扩展数据({ key: 'workspace', value: 'default' });
    frontSess.row.state = 'running';
    const wOk = await execTool(frontSess, 'write_file', { path: 'front-ok.txt', content: 'v1' });
    const eOk = await execTool(frontSess, 'edit_file', { path: 'front-ok.txt', oldText: 'v1', newText: 'v2' });
    const dDeny = await execTool(frontSess, 'delete_file', { path: 'front-ok.txt' });
    frontSess.row.state = 'done';
    ok(!wOk.isError && !eOk.isError && dDeny.isError, '[front 工具权限校验失败]');


    // 2. 工作区守卫、六大文件工具与并发写/编辑锁
    const workSess = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1',
      meta: { botId: 'demo-bot', workspace: 'default' } }]);
    workSess.row.state = 'running';
    const evilPaths = ['../secret.txt', 'sub/../../escape.txt', ['C:', 'Windows', 'win.ini'].join('\\'),
      `${'D'}:/secret.txt`, '.env', '.env.local', '.ssh/id_rsa', 'id_rsa', 'id_rsa.pub', 'sub/private.key',
      'cert.pem'];
    for (const evil of evilPaths) {
      let blocked = false;
      try {
        sessionPathGuard.解析工作区安全路径({ bus: app.bus, session: workSess, rawPath: evil });
      } catch { blocked = true;
      }
      ok(blocked, `[工作区守卫漏放] ${evil}`);
    }
    const wRes = await execTool(workSess, 'write_file', { path: 'notes/demo.txt', content: 'alpha\nbeta\ngamma' });
    const lRes = await execTool(workSess, 'list_dir', { path: 'notes' });
    const rRes = await execTool(workSess, 'read_file', { path: 'notes/demo.txt', startLine: 2, endLine: 3 });
    const eRes = await execTool(workSess, 'edit_file', { path: 'notes/demo.txt', oldText: 'beta', newText: 'BETA_OK',
    });
    const sRes = await execTool(workSess, 'search_files', { query: 'BETA_OK' });
    const dRes = await execTool(workSess, 'delete_file', { path: 'notes/demo.txt' });
    const rAfter = await execTool(workSess, 'read_file', { path: 'notes/demo.txt' });
    ok(!wRes.isError && lRes.text.includes('demo.txt'), '[list_dir/write_file 失败]');
    ok(!rRes.isError && rRes.text.includes('2: beta') && !rRes.text.includes('alpha'), '[read_file 行切片失败]');
    ok(!eRes.isError && !sRes.isError && sRes.text.includes('BETA_OK'), '[edit_file/search_files 失败]');
    ok(!dRes.isError && rAfter.isError, '[delete_file 闭环失败]');
    for (const bp of ['.env', '.ssh/id_rsa', 'sub/secret.key', 'cert.pem']) {
      const br = await execTool(workSess, 'write_file', { path: bp, content: 'evil' });
      ok(br.isError, `[工具守卫漏放] ${bp}`);
    }
    const pA = `${'A'.repeat(2048)}\nTAIL_A`;
    const pB = `${'B'.repeat(2048)}\nTAIL_B`;
    const cw = await Promise.all([execTool(workSess, 'write_file', { path: 'concurrent/race.txt', content: pA }),
      execTool(workSess, 'write_file', { path: 'CONCURRENT/RACE.TXT', content: pB }),
      execTool(workSess, 'write_file', { path: 'concurrent/race.txt', content: pA }),
      execTool(workSess, 'write_file', { path: 'concurrent/race.txt', content: pB })]);
    const rRace = await execTool(workSess, 'read_file', { path: 'concurrent/race.txt' });
    const cleanRace = (rRace.text.includes('TAIL_A') && !rRace.text.includes('TAIL_B')) ||
      (rRace.text.includes('TAIL_B') && !rRace.text.includes('TAIL_A'));
    ok(!cw.some((x) => x.isError) && !rRace.isError && cleanRace, '[并发写入损坏]');
    await execTool(workSess, 'write_file', { path: 'concurrent/edit.txt', content: 'PART_1\nPART_2\n' });
    const ce = await Promise.all([
      execTool(workSess, 'edit_file', { path: 'concurrent/edit.txt', oldText: 'PART_1', newText: 'DONE_1' }),
      execTool(workSess, 'edit_file', { path: 'concurrent/edit.txt', oldText: 'PART_2', newText: 'DONE_2' })]);
    const rEdit = await execTool(workSess, 'read_file', { path: 'concurrent/edit.txt' });
    ok(!ce.some((x) => x.isError) && rEdit.text.includes('DONE_1') && rEdit.text.includes('DONE_2'), '[并发编辑丢更新]');
    const abCtrl = new AbortController();
    abCtrl.abort();
    const abRes = await execTool(workSess, 'search_files', { query: 'DONE' }, abCtrl.signal);
    ok(abRes.isError, '[search_files 中止检查失效]');

    // 2.1 read_file 读取工作区 .docx、本 Bot 渠道附件与跨 Bot 隔离拦截 + 外置中继自动提取正文
    const makeDocx = (label: string): Buffer => {
      const xml = Buffer.from(`<w:document><w:body><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:body></w:document>`);
      const nameBuf = Buffer.from('word/document.xml', 'utf8');
      const comp = zlib.deflateRawSync(xml);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(comp.length, 18);
      lh.writeUInt32LE(xml.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(comp.length, 20);
      cd.writeUInt32LE(xml.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length + nameBuf.length, 12);
      eocd.writeUInt32LE(lh.length + nameBuf.length + comp.length, 16);
      return Buffer.concat([lh, nameBuf, comp, cd, nameBuf, eocd]);
    };
    const chRoot = h.busCall(app, 'resources', 'getRuntimeDir', ['channels']);
    const wsDocPath = path.join(chRoot, 'ws_default', 'brief.docx');
    const ownAttDir = path.join(chRoot, 'ch_feishu_demo-bot', '2026-12-09', 'attachments');
    const otherAttDir = path.join(chRoot, 'ch_feishu_other-bot', '2026-12-09', 'attachments');
    fs.mkdirSync(ownAttDir, { recursive: true });
    fs.mkdirSync(otherAttDir, { recursive: true });
    fs.writeFileSync(wsDocPath, makeDocx('工作区文档内容OK'));
    fs.writeFileSync(path.join(ownAttDir, 'spec.docx'), makeDocx('本机器人专属附件OK'));
    fs.writeFileSync(path.join(otherAttDir, 'spec.docx'), makeDocx('他人机密附件'));
    const rWsDoc = await execTool(workSess, 'read_file', { path: 'brief.docx' });
    const rOwnAtt = await execTool(workSess, 'read_file', {
      path: 'channels/ch_feishu_demo-bot/2026-12-09/attachments/spec.docx',
    });
    const rCrossAtt = await execTool(workSess, 'read_file', {
      path: 'channels/ch_feishu_other-bot/2026-12-09/attachments/spec.docx',
    });
    ok(!rWsDoc.isError && rWsDoc.text.includes('工作区文档内容OK'), '[read_file 读取工作区 docx 失败]');
    ok(!rOwnAtt.isError && rOwnAtt.text.includes('本机器人专属附件OK'), '[read_file 读取本 Bot 渠道附件失败]');
    ok(rCrossAtt.isError && rCrossAtt.text.includes('路径越界拦截'), '[read_file 跨 Bot 渠道附件隔离失效]');

    await h.withProbeApp({
      prefix: 'jimu-relay-doc-',
      configYaml: 'bots:\n  - { id: ext-doc-bot, name: 外置文档测试, relay_worker: Worker_Doc, workspace: default }\n',
    }, async ({ app: relayApp }) => {
      const rCh = h.busCall(relayApp, 'resources', 'getRuntimeDir', ['channels']);
      const rDir = path.join(rCh, 'ch_feishu_ext-doc-bot', '2026-12-09', 'attachments');
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, 'live.docx'), makeDocx('临床医生直播文案要点'));
      const rawMsg = '请写文案 [附件已保存: channels/ch_feishu_ext-doc-bot/2026-12-09/attachments/live.docx]';
      const out = await h.busCall(relayApp, 'bots', 'receiveMessage', [{
        channel: 'feishu', botId: 'ext-doc-bot', text: rawMsg, mergeKey: 'doc-relay-probe',
      }]);
      const rows = h.busCall(relayApp, 'store', 'queryAll', [{
        sql: 'SELECT text FROM relay_messages WHERE worker_id = ?', params: ['Worker_Doc'],
      }]);
      const rawRelay = rows[0]?.text;
      const relayTxt = typeof rawRelay === 'string' ? rawRelay : '';
      const userBubble = out.turn.session.messages.find((m) => m.role === 'user')?.text ?? '';
      ok(relayTxt.includes('临床医生直播文案要点') && relayTxt.includes('/api/attachments/channel'),
        '[外置中继附件正文自动提取失败]');
      ok(userBubble === rawMsg && !userBubble.includes('临床医生直播文案要点'),
        '[外置中继附件提取污染了用户气泡原文]');
    });


    // 3. front 派生 work 子会话、子杀父保护与父停子级联停止
    let notifyCascade: (() => void) | undefined;
    let cascadeChild: SessionInstance | undefined;
    h.onModel(app, 'answerWorkForkProbe', async (req) => {
        const hasTool = req.messages.some((m) => m.role === 'toolResult');
        const txt = req.messages.find((m) => m.role === 'user')?.text ?? '';
        if (req.session.row.kind === 'front') {
          if (!hasTool) {
            const task = txt === '请验证级联停止' ? '级联停止等待任务' : '写入交付文件';
            req.answer = { text: '', toolCalls: [{ id: 'f_1', name: 'create_work_session', arguments: { task } }] };
            return;
          }
          req.answer = { text: '前台已汇总 work 子会话结果', toolCalls: [] };
          return;
        }
        if (txt === '级联停止等待任务') {
          cascadeChild = req.session;
          notifyCascade?.();
          await new Promise<void>((resolve) => {
            if (req.signal.aborted) {
              resolve();
              return;
            }
            req.signal.addEventListener('abort', () => { resolve(); }, { once: true });
            setTimeout(resolve, 1500);
          });
          req.answer = { text: '级联停止测试不应完成', toolCalls: [] };
          return;
        }
        if (hasTool) {
          req.answer = { text: 'work 子会话已完成写入', toolCalls: [] };
          return;
        }
        req.answer = { text: '',
          toolCalls: [{ id: 'w_1', name: 'write_file', arguments: { path: 'sub/work.txt', content: 'ok' } }] };
      });
    const fFork = h.busCall(app, 'sessions', 'create', [{ kind: 'front',
          model: 'demo/m1', meta: { botId: 'demo-bot', botName: '自检助手', workspace: 'default', channel: 'http' } }]);
    fFork.send('请派发工作子会话');
    const fRow = await fFork.run();
    const tRes = fFork.messages.find((m) => m.role === 'toolResult');
    const childId = (/sessionId:\s*(\d{20})/u.exec(tRes?.text ?? '') ?? [])[1] ?? '';
    ok(fRow.state === 'done' && tRes !== undefined && !tRes.isError && /^\d{20}$/u.test(childId),
      '[create_work_session 失败]');
    const cSess = h.getProbeSession(app, childId);
    ok(cSess?.row.kind === 'work' && cSess.读取扩展数据('forkFromSessionId') === fFork.row.id, '[work 子会话血缘缺失]');
    const mRes = await h.req(fastifyInst, 'GET', '/api/sessions/map?botId=demo-bot');
    const mEdges = h.toObjList(mRes.body.edges);
    ok(mEdges.some((e) => e.kind === 'fork' && e.source === fFork.row.id && e.target === childId),
      '[create_work_session 分叉边缺失]');

    const pLive = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot',
      workspace: 'default' } }]);
    const cLive = h.busCall(app, 'sessions', 'create', [{ kind: 'work',
          model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default', forkFromSessionId: pLive.row.id } }]);
    pLive.row.state = 'running';
    cLive.row.state = 'running';
    const stopPar = await execTool(cLive, 'stopSession', { sessionId: pLive.row.id });
    const stillRun = pLive.row.state === 'running';
    pLive.row.state = 'done';
    cLive.row.state = 'done';
    ok(stopPar.isError && stillRun, '[子杀父拦截失效]');

    const casFront = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', workspace: 'default' } }]);
    const entered = new Promise<void>((resolve) => { notifyCascade = resolve; });
    casFront.send('请验证级联停止');
    const casRun = casFront.run();
    await Promise.race([entered, new Promise((r) => setTimeout(r, 1000))]);
    casFront.stop('用户手动停止');
    await casRun;
    ok(cascadeChild?.row.state === 'stopped' && cascadeChild.row.reply === '父会话已停止', '[父停子级联停止失效]');


    // 4. 目录接口与 /api/dev/open-in-vscode 边界校验
    const mRem = await h.req(fastifyInst, 'GET', '/api/models', undefined, { remoteAddress: '10.20.30.40' });
    const tRem = await h.req(fastifyInst, 'GET', '/api/tools', undefined, { remoteAddress: '10.20.30.40' });
    ok(mRem.status === 401 && tRem.status === 401, '[目录接口鉴权漏洞]');
    const mLoc = await h.req(fastifyInst, 'GET', '/api/models');
    ok(mLoc.status === 200 && !mLoc.raw.includes('apiKey') && !mLoc.raw.includes('proxy') &&
        mLoc.raw.includes('demo/m1'), '[GET /api/models 异常]');
    const tLoc = await h.req(fastifyInst, 'GET', '/api/tools');
    ok(tLoc.status === 200 && Array.isArray(tLoc.body.tools) && tLoc.body.tools.length === 39
      && tLoc.raw.includes('"xgai_ui"'), '[GET /api/tools 异常]');
    const uiClients = await h.injectJson(fastifyInst, { method: 'POST', url: '/api/ui/action', payload: { action: 'clients' } });
    ok(uiClients.status === 200 && uiClients.body.ok === true && Array.isArray(uiClients.body.clients), '[xgai_ui clients 异常]');
    const uiSync = await h.injectJson(fastifyInst, { method: 'POST', url: '/api/ui/sync', payload: { clientId: 'missing' } });
    const uiReply = await h.injectJson(fastifyInst, { method: 'POST', url: '/api/ui/reply', payload: { requestId: 'none', ok: true } });
    ok(uiSync.status === 200 && uiReply.status === 200 && httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/ui/events' })
      && httpTrace.是否静默轮询请求({ method: 'POST', pathname: '/api/ui/sync' }), '[xgai_ui 桥接路由或静默配置异常]');
    const extUiSess = h.createProbeSession(app, 'demo-bot', 'web');
    extUiSess.写入扩展数据({ key: 'sessionAudience', value: 'external' });
    extUiSess.row.state = 'running';
    frontSess.row.state = 'running';
    const extUiRes = await execTool(extUiSess, 'xgai_ui', { action: 'clients' });
    const ownerUiRes = await execTool(frontSess, 'xgai_ui', { action: 'clients' });
    extUiSess.row.state = 'done';
    frontSess.row.state = 'done';
    ok(extUiRes.isError && !ownerUiRes.isError && ownerUiRes.text.includes('"clients"'),
      `[xgai_ui 权限与执行校验失败] ext=${String(extUiRes.isError)} owner=${String(ownerUiRes.isError)} ${ownerUiRes.text}`);
    const aLoc = await h.req(fastifyInst, 'GET', '/api/approvals');
    ok(aLoc.status === 200 && aLoc.body.ok === true && Array.isArray(aLoc.body.items), '[GET /api/approvals 异常]');
    ok(httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/models' }) &&
        httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/tools' }), '[HttpTrace 静默白名单缺失]');
    for (const vc of [{ addr: '10.20.30.40', loc: 'Tools.ts:1', code: 403 },
      { addr: '127.0.0.1', loc: '../package.json:1', code: 400 },
      { addr: '127.0.0.1', loc: 'utils/NoSuchProbeFile.js:1', code: 404 }]) {
      const r = await h.injectJson(fastifyInst, { method: 'POST', url: '/api/dev/open-in-vscode',
        remoteAddress: vc.addr, payload: { location: vc.loc } });
      ok(r.status === vc.code, `[open-in-vscode] ${vc.loc} 预期 ${String(vc.code)}`);
    }
  });
}


// ======================================= 2. 消息队列与统一收件生命周期探针 =======================================

/** 串联执行 appendMessages 全生命周期、append_to_session 与 bots.receiveMessage 探针。 */
export async function 检查队列与统一收件(input: { readonly errors: string[] /** 错误数组 */ }): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  // 1. appendMessages 全生命周期
  await h.withProbeApp({ prefix: 'jimu-append-life-' }, async ({ app }) => {
    const sess = h.createProbeSession(app, 'demo-bot', 'cli');
    sess.写入扩展数据({ key: 'workspace', value: 'default' });
    const st = { toolQ: false, inferQ: false, leaked: false };
    app.bus.On({ module: 'check-probe', event: 'session/before-tool', handlerName: 'queueDuringToolExec',
      reason: '工具期排队', handler: (gate) => {
        if (gate.session.row.id !== sess.row.id || st.toolQ) return;
        st.toolQ = true;
        gate.session.appendMessage({ content: '工具执行期间排队' });
        if (gate.session.messages.some((m) => m.text === '工具执行期间排队')) st.leaked = true;
      } });
    h.onModel(app, 'answerAppendLifecycleProbe', (req) => {
        if (req.session.row.id !== sess.row.id) return;
        const last = req.messages[req.messages.length - 1]?.text ?? '';
        if (last === '首句' && !st.inferQ) {
          st.inferQ = true;
          req.session.appendMessage({ content: '推理中插队' });
          req.answer = { text: '先答首句', toolCalls: [] };
          return;
        }
        if (last === '推理中插队') {
          req.answer = { text: '', toolCalls: [{ id: 'tc_mid', name: 'list_dir', arguments: {} }] };
          return;
        }
        if (last === '工具执行期间排队') {
          req.answer = { text: '工具和排队消息均已答复', toolCalls: [] };
          return;
        }
        req.answer = { text: `复跑回复:${last}`, toolCalls: [] };
      });
    sess.appendMessage({ content: '首句' });
    ok(sess.appendMessages.length === 1 && sess.messages.length === 0, '[appendMessages idle 异常]');
    const rowDone = await sess.run();
    ok(rowDone.state === 'done' && sess.appendMessages.length === 0 && !st.leaked, '[appendMessages 运行搬运异常]');
    const summary = sess.messages.map((m) => `${m.role}:${m.text}`).join('|');
    let pos = -1;
    for (const part of ['user:首句', 'assistant:先答首句', 'user:推理中插队', 'assistant:', 'toolResult:', 'user:工具执行期间排队',
      'assistant:工具和排队消息均已答复']) {
      const idx = summary.indexOf(part, pos + 1);
      if (idx <= pos) {
        errors.push(`[appendMessages 时序错乱] ${part}`);
        break;
      }
      pos = idx;
    }
    sess.appendMessage({ content: '已完成再唤醒' });
    const rDone = await sess.run();
    ok(rDone.state === 'done' && rDone.reply === '复跑回复:已完成再唤醒', '[done 唤醒失败]');
    sess.stop('测试停止态');
    sess.appendMessage({ content: '已停止再唤醒' });
    const rStop = await sess.run();
    ok(rStop.state === 'done' && rStop.reply === '复跑回复:已停止再唤醒', '[stopped 唤醒失败]');
    sess.row.state = 'failed';
    sess.appendMessage({ content: '失败态再唤醒' });
    const rFail = await sess.run();
    ok(rFail.state === 'done' && rFail.reply === '复跑回复:失败态再唤醒', '[failed 唤醒失败]');
    const persisted = await h.busCall(app, 'sessionStore', 'getSessionMessages', [{ sessionId: sess.row.id }]);
    ok(persisted.some((m) => m.text === '推理中插队') && persisted.some((m) => m.text === '已停止再唤醒'),
      '[appendMessages 持久化缺失]');
    sess.row.state = 'archived';
    let bA = false;
    let bS = false;
    let bR = false;
    try {
      sess.appendMessage({ content: '禁' });
    } catch { bA = true;
    }
    try {
      sess.send('禁');
    } catch { bS = true;
    }
    try {
      await sess.run();
    } catch { bR = true;
    }
    ok(bA && bS && bR, '[archived 拦截失效]');
  });


  // 2. append_to_session 工具与 bots.receiveMessage 统一收件
  await h.withProbeApp({ prefix: 'jimu-append-tool-' }, async ({ app }) => {
    let releaseSlow = (): void => {};
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });
    try {
      h.onModel(app, 'answerInboxAndToolProbe', async (req) => {
          const t = req.messages[req.messages.length - 1]?.text ?? '';
          if (t === '慢运行占用') {
            await slowGate;
            req.answer = { text: '慢运行收工', toolCalls: [] };
            return;
          }
          req.answer = { text: `应答:${t}`, toolCalls: [] };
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
      const workCaller = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1',
        meta: { botId: 'demo-bot' } }]);
      workCaller.row.state = 'running';
      const sig = new AbortController().signal;
      const callAppend = (actor: SessionInstance, sid: string, content: string) => h.busCall(app, 'tools', 'execute',
        [{
              call: { id: `tc_${sid}`, name: 'append_to_session', arguments: { sessionId: sid, content } },
              session: actor, signal: sig }]);
      const resD = await callAppend(caller, targetDone.row.id, '唤醒已完成会话');
      const dJson = h.parseJsonObj(resD.text);
      ok(!resD.isError && dJson.ok === true && dJson.resumed === true && dJson.queuedCount === 1,
        `[append_to_session 唤醒失败] ${resD.text}`);
      const fin = await h.waitUntil(() => targetDone.row.state === 'done' && targetDone.row.reply === '应答:唤醒已完成会话',
        2000);
      ok(fin, '[append_to_session 唤醒未收工]');
      const resR = await callAppend(caller, targetRun.row.id, '运行中追加一句');
      const rJson = h.parseJsonObj(resR.text);
      ok(!resR.isError && rJson.ok === true && rJson.resumed === false && rJson.queuedCount === 1,
        '[append_to_session 运行中追加失败]');
      releaseSlow();
      await slowP;
      for (const dc of [{ lbl: '自追加', a: caller, sid: caller.row.id },
        { lbl: '跨机器人', a: caller, sid: otherBot.row.id }, { lbl: '已归档', a: caller, sid: archSess.row.id },
        { lbl: 'work禁止', a: workCaller, sid: targetDone.row.id }]) {
        const denied = await callAppend(dc.a, dc.sid, '越权测试');
        ok(denied.isError, `[append_to_session 安全越权未拦] ${dc.lbl}`);
      }
      caller.row.state = 'done';
      workCaller.row.state = 'done';

      const [r1, r2, r3] = await Promise.all([h.busCall(app, 'bots', 'receiveMessage', [{ channel: 'feishu',
        botId: 'demo-bot', sender: 'ou_1', scopeKey: 'feishu:ou_1', text: '飞书1',
              metadata: { chatId: 'oc_9' } }]), h.busCall(app, 'bots', 'receiveMessage', [{ channel: 'feishu',
                botId: 'demo-bot', sender: 'ou_1',
              scopeKey: 'feishu:ou_1', text: '飞书2', metadata: { chatId: 'oc_9' } }]),
        h.busCall(app, 'bots', 'receiveMessage', [{ channel: 'feishu', botId: 'demo-bot', sender: 'ou_2',
          scopeKey: 'feishu:ou_2', text: '访客2' }])]);
      const row1 = await r1.turn.runResult;
      const row3 = await r3.turn.runResult;
      ok(r1.turn.session.row.id === r2.turn.session.row.id && r1.count === 2 &&
          r1.turn.session.row.id !== r3.turn.session.row.id && r1.turn.session.读取扩展数据('channel') === 'feishu' &&
          r1.turn.session.读取扩展数据('chatId') === 'oc_9' && row1.reply === '应答:飞书1\n飞书2' && row3.reply === '应答:访客2',
            '[bots.receiveMessage 异常]');
    } finally { releaseSlow();
    }
  });
}


// ======================================= 3. 独立提示词热重载与 N 层树形轨迹探针 =======================================

/** 串联执行独立提示词目录、Bot 配置无损写回热重载与 N 层树形轨迹模板全量回归探针。 */
export async function 检查提示词配置与树形轨迹(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const promptYaml = [
    'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: probe-k, models: ' +
      '[m1] }',
    'bots:\n  - { id: demo-bot, name: 提示词助手, model: demo/m1, system_prompt: 来自配置的内联提示词, workspace: default }',
    '  - { id: file-bot, name: 文件提示词助手, model: demo/m1, system_prompt: 应被覆盖, workspace: default }'].join('\n');

  // 1. prompts/ 自动种入、file-bot 磁盘优先与既有文件不覆盖
  await h.withProbeApp({ prefix: 'jimu-prompts-seed-', configYaml: promptYaml, withWeb: true, getFastify },
    async ({ app, tempDir, fastify: f }) => {
      const baseFile = path.join(tempDir, 'prompts', '01_dsh_base.md');
      const ovFile = path.join(tempDir, 'prompts', '02_jimu_override.md');
      ok(fs.existsSync(baseFile) && fs.readFileSync(baseFile, 'utf8') === harnessPrompt.HARNESS_BASE_PROMPT,
        '[01_dsh_base.md 异常]');
      ok(fs.existsSync(ovFile) && fs.readFileSync(ovFile, 'utf8') === harnessPrompt.JIMU_OVERRIDE_PROMPT,
        '[02_jimu_override.md 异常]');
      const botDir = path.join(tempDir, 'prompts', 'bots');
      fs.mkdirSync(botDir, { recursive: true });
      fs.writeFileSync(path.join(botDir, 'file-bot.md'), '来自磁盘文件的专属提示词', 'utf8');

      const cap = new Map<string, { readonly sys: string[]; readonly trace: unknown }>();
      h.onModel(app, 'capturePromptTraceProbe', (req) => {
          cap.set(req.session.row.id, { sys: [...req.system], trace: req.promptTrace });
          req.answer = { text: 'prompt-ok', toolCalls: [] };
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
      const t2 = h.obj(c2?.trace);
      const segs1 = h.toObjList(t1.segments);
      const segs2 = h.toObjList(t2.segments);
      ok(c1?.sys[0] === harnessPrompt.HARNESS_BASE_PROMPT && t1.promptDir === 'prompts/' && segs1.length === 3,
        '[demo-bot 提示词轨迹异常]');
      ok(segs1[0]?.path === 'prompts/01_dsh_base.md' && segs1[2]?.path === 'inline:config.yaml',
        '[demo-bot 提示词路径错误]');
      ok(c2?.sys[2] === '来自磁盘文件的专属提示词' && segs2[2]?.path === 'prompts/bots/file-bot.md', '[file-bot 磁盘提示词失效]');

      const badOpen = await h.req(f!, 'POST', '/api/dev/open-in-vscode', { location: 'prompts/../config.yaml:1' });
      const missOpen = await h.req(f!, 'POST', '/api/dev/open-in-vscode', { location: 'prompts/bots/not-exist.md' });
      ok(badOpen.status === 400 && missOpen.status === 404, '[提示词跳转校验异常]');
    });

  await h.withTempDir('jimu-prompts-keep-', async (persistDir) => {
    const customBase = 'You are a custom preserved DSH base prompt.';
    fs.mkdirSync(path.join(persistDir, 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(persistDir, 'prompts', '01_dsh_base.md'), customBase, 'utf8');
    const appKeep = await mainEntry.createApp({ dataDir: persistDir, configYaml: promptYaml, logDir: '',
      consoleLog: false });
    try {
      ok(fs.readFileSync(path.join(persistDir, 'prompts', '01_dsh_base.md'), 'utf8') === customBase, '[提示词覆盖违例]');
      let seen = '';
      h.onModel(appKeep, 'captureCustomBase', (req) => { seen = req.system[0] ?? '';
          req.answer = { text: 'keep-ok', toolCalls: [] };
        });
      const sk = h.createProbeSession(appKeep, 'demo-bot', 'cli');
      sk.send('检验保留');
      await sk.run();
      ok(seen === customBase, `[未尊重磁盘提示词] ${seen}`);
    } finally {
      await appKeep.close();
    }
  });


  // 2. GET /api/bots 丰富元数据与 PATCH /api/bots/:botId 无损写回 config.yaml
  await h.withTempDir('jimu-bot-patch-', async (tempDir) => {
    const secKey = 'sk-bot-patch-secret-999';
    const secFs = 'sec_feishu_must_not_leak_888';
    const cfgPath = path.join(tempDir, 'config.yaml');
    const initYaml = ['# 顶部系统配置注释（必须保留）',
      `providers:\n  demo:\n    api: openai-completions\n    base_url: http://127.0.0.1:9/v1\n    api_key: ` +
        `${secKey} # 供应商密钥注释\n    models: [m1, m2]`,
      'bots:\n  - id: demo-bot\n    name: 自检助手\n    model: demo/m1 # 机器人默认模型注释\n    system_prompt: 原始内联提示词\n    ' +
        'workspace: default',
      `channels:\n  feishu:\n    enabled: true\n    apps:\n      - app_id: cli_a1234567890\n        app_secret: ` +
        `${secFs}\n        bot_id: demo-bot`,
    ].join('\n');
    fs.writeFileSync(cfgPath, `${initYaml}\n`, 'utf8');
    const app = await mainEntry.createApp({ dataDir: tempDir, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false }, feishu: { enabled: false } });
    try {
      const f = getFastify(app.ctx);
      const listRes = await h.req(f, 'GET', '/api/bots');
      ok(listRes.status === 200 && !listRes.raw.includes(secKey) && !listRes.raw.includes(secFs),
        '[GET /api/bots 失败或密钥泄漏]');
      h.assertNoHostPathLeak(errors, 'GET /api/bots', listRes.raw);
      const b0 = h.obj(h.toObjList(listRes.body.bots)[0]);
      const fsMeta = h.obj(b0.feishu);
      ok(b0.systemPrompt === '原始内联提示词' && b0.relayWorker === '' && Array.isArray(b0.webhooks) &&
          fsMeta.enabled === true && fsMeta.appIdMasked === 'cli_a1****' && b0.promptDir === 'prompts/' &&
          Array.isArray(b0.promptFiles) && b0.promptFiles[0] === 'prompts/01_dsh_base.md', '[GET /api/bots 元数据缺失]');
      const miss = await h.req(f, 'PATCH', '/api/bots/not-exist-bot', { model: 'demo/m2' });
      const badWs = await h.req(f, 'PATCH', '/api/bots/demo-bot', { workspace: '../evil' });
      const badUrl = await h.req(f, 'PATCH', '/api/bots/demo-bot',
        { webhooks: [{ id: 'w1', name: 'bad', url: 'ftp://bad/hook', enabled: true }] });
      const badNm = await h.req(f, 'PATCH', '/api/bots/demo-bot',
        { webhooks: [{ id: 'w2', name: '  ', url: 'https://ok/hook', enabled: true }] });
      ok(miss.status === 404 && badWs.status === 400 && badUrl.status === 400 && badNm.status === 400,
        '[PATCH /api/bots 校验拦截失败]');

      const patch = await h.req(f, 'PATCH', '/api/bots/demo-bot',
        { model: 'demo/m2',
          workspace: 'ws-alpha', systemPrompt: '热重载后的新提示词', relayWorker: 'worker-alpha',
          webhooks: [{ id: 'wh_1', name: '结果推送', url: 'https://hook.example.com/notify', enabled: true }],
        });
      ok(patch.status === 200 && !patch.raw.includes(secKey) && !patch.raw.includes(secFs), '[PATCH /api/bots 失败]');
      const disk = fs.readFileSync(cfgPath, 'utf8');
      for (const keep of ['# 顶部系统配置注释（必须保留）', '# 供应商密钥注释', '# 机器人默认模型注释', secKey, secFs,
        'https://hook.example.com/notify',
        'ws-alpha', 'demo/m2', '热重载后的新提示词']) { ok(disk.includes(keep), `[YAML 无损写回丢失内容] ${keep}`);
      }
      const rb = h.busCall(app, 'resources', 'pickBot', ['demo-bot']);
      ok(rb?.model === 'demo/m2' && rb.workspace === 'ws-alpha' && rb.systemPrompt === '热重载后的新提示词' &&
          rb.relayWorker === 'worker-alpha' && rb.webhooks?.length === 1, '[热重载未生效]');
    } finally {
      await app.close();
    }
  });


  // 3. N 层树形轨迹与 7 类精简模板（含续聊第二条 depth=0 entry）
  await h.withProbeApp({ prefix: 'jimu-tree-trace-', withWeb: true, getFastify, logDir: undefined,
      extra: { logDir: undefined }, configYaml:
        'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: tree-k, models: ' +
          '[m1] }\nbots:\n  - { id: demo-bot, name: 树形轨迹助手, model: demo/m1, system_prompt: 专属提示词, workspace: ' +
            'default }',
    }, async ({ app, tempDir, fastify: f }) => { h.onModel(app, 'driveToolAndReplyTrace', (req) => {
          const hasTool = req.messages.some((m) => m.role === 'toolResult');
          if (hasTool) {
            req.answer = { text: '树形轨迹验证完成', toolCalls: [] };
            return;
          }
          req.answer = { text: '', toolCalls: [{ id: 'tc_tree_1', name: 'list_dir', arguments: { path: '' } }] };
        });
      const sub = await h.req(f!, 'POST', '/api/message/async', { text: '树形轨迹全模板验证', botId: 'demo-bot' });
      const sid = h.field(sub.body, 'sessionId');
      const done = await h.waitUntil(() => h.getProbeSession(app, sid)?.row.state === 'done', 4000);
      if (sub.status !== 202 || !done) {
        errors.push('[树形轨迹探针提交或超时失败]');
        return;
      }

      const tracePath = path.join(tempDir, 'logs', 'sessions', `${sid}.trace.jsonl`);
      const logPath = path.join(tempDir, 'logs', 'sessions', `${sid}.log`);
      ok(fs.existsSync(logPath) && fs.existsSync(tracePath), '[轨迹文件缺失]');
      if (fs.existsSync(tracePath))
        h.assertNoHostPathLeak(errors, '.trace.jsonl', fs.readFileSync(tracePath, 'utf8'));

      const logRes = await h.req(f!, 'GET', `/api/sessions/${sid}/log`);
      ok(logRes.status === 200 && Array.isArray(logRes.body.lines) && logRes.body.lines.length > 0,
        '[GET /api/sessions/:id/log 失败]');
      h.assertNoHostPathLeak(errors, 'GET /api/sessions/:id/log', logRes.raw);
      const rawLog = await h.req(f!, 'GET', '/api/sessions/' + sid + '/log?view=raw');
      ok(rawLog.status === 200 && h.toObjList(rawLog.body.treeSteps).length === 0 &&
        Array.isArray(rawLog.body.lines) && rawLog.body.lines.length > 0, '[原始日志不应加载调用树]');
      const steps = h.toObjList(logRes.body.treeSteps);
      const spans = new Set(steps.map((s) => h.str(s.spanId)).filter((s) => s.length > 0));
      const depths = new Set(steps.map((s) => s.depth).filter((d): d is number => typeof d === 'number'));
      const tpls = new Set(steps.map((s) => h.field(h.obj(s.template), 'type')).filter((t) => t.length > 0));
      for (const s of steps) {
        const pId = h.field(s, 'parentSpanId');
        if (pId.length > 0) ok(spans.has(pId), `[调用树断链] ${pId}`);
      }
      for (const d of [0, 1, 2, 3]) ok(depths.has(d), `[调用树深度缺失] depth=${String(d)}`);
      for (const t of ['entry', 'state_change', 'message', 'tools_list', 'tool_exec', 'prompt_inject', 'model_call',
      ]) { ok(tpls.has(t), `[精简模板缺失] ${t}`);
      }
      const pStep = steps.find((s) => h.obj(s.template).type === 'prompt_inject');
      const pTpl = h.obj(pStep?.template);
      const pSeg0 = h.obj(h.toObjList(pTpl.segments)[0]);
      ok(pTpl.promptDir === 'prompts/' && pSeg0.path === 'prompts/01_dsh_base.md', '[prompt_inject 模板异常]');

      const follow = await h.req(f!, 'POST', `/api/sessions/${sid}/messages`, { text: '多轮续聊树形验证' });
      ok(follow.status === 202, '[多轮续聊提交失败]');
      await h.waitUntil(() => {
        const s = h.getProbeSession(app, sid);
        return s !== undefined && !s.loopRunning && s.row.state === 'done';
      }, 3000);
      const fLog = await h.req(f!, 'GET', `/api/sessions/${sid}/log`);
      const fSteps = Array.isArray(fLog.body.treeSteps) ? fLog.body.treeSteps : [];
      const entries = fSteps.filter((x) => h.obj(h.obj(x).template).type === 'entry');
      ok(entries.length >= 2, `[续聊入口缺失] count=${String(entries.length)}`);
    });
}

/** 断言单场会话切片日志首行与 HTTP 日志均包含真实 [ENTRY] 入口轨迹且零宿主机路径泄漏。 */
async function assertEntryFirstLine(p: {
  readonly app: JimuApp; /** 应用实例 */
  readonly fastify: fastify.FastifyInstance; /** Fastify 实例 */
  readonly sessionId: string; /** 20 位会话编号 */
  readonly endpoint: string; /** 期望入口端点 */
  readonly locPrefix: string; /** 期望源码前缀 */
  readonly chain: readonly string[]; /** 期望函数链片段 */
  readonly errors: string[]; /** 错误数组 */
}): Promise<void> {
  const { app, fastify: f, sessionId, endpoint, locPrefix, chain, errors } = p;
  if (!/^\d{20}$/u.test(sessionId)) {
    errors.push(`[入口轨迹探针] 非法 sid=${sessionId}`);
    return;
  }
  const slicePath = app.bus.trace.RunSilent(() => h.busCall(app, 'sessions', 'getLogPath', [sessionId]));
  if (!fs.existsSync(slicePath)) {
    errors.push(`[入口轨迹探针] 缺失切片日志 (${endpoint})`);
    return;
  }
  const diskText = fs.readFileSync(slicePath, 'utf8');
  const first = diskText.trim().split(/\r?\n/u)[0] ?? '';
  for (const tok of ['[ENTRY]', endpoint, locPrefix, ...chain]) {
    h.check(errors, first.includes(tok), `[入口轨迹首行缺失] ${endpoint} 缺 "${tok}"`);
  }
  h.assertNoHostPathLeak(errors, `${endpoint} 切片日志`, diskText);
  const httpLog = await h.req(f, 'GET', `/api/sessions/${sessionId}/log`);
  const hFirst: unknown = Array.isArray(httpLog.body.lines) ? httpLog.body.lines[0] : '';
  h.check(errors, httpLog.status === 200 && typeof hFirst === 'string' && hFirst.includes('[ENTRY]') &&
      hFirst.includes(endpoint), `[入口轨迹接口异常] ${sessionId}`);
  h.assertNoHostPathLeak(errors, `GET /api/sessions/${sessionId}/log`, httpLog.raw);
}


// ======================================= 4. 多渠道入站 [ENTRY] 入口轨迹探针 =======================================

/** 实测 HTTP 对话、工作区会话与飞书入站产生的切片日志首行 [ENTRY] 真实入口轨迹。 */
export async function 检查入站入口轨迹(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  // 1. 验证 HTTP 异步对话与工作区会话入口产生的 [ENTRY] 切片日志首行
  const entryYaml = [
    'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }',
    'bots:\n  - { id: demo-bot, name: 入口探针助手, model: demo/m1, workspace: default }',
    '  - { id: chat-bot, name: 同步探针助手, model: demo/m1, workspace: default }'].join('\n');
  await h.withProbeApp({ prefix: 'jimu-entry-trace-', configYaml: entryYaml, withWeb: true, getFastify,
      logDir: undefined, extra: { logDir: undefined } }, async ({ app, fastify: f }) => { h.onModel(app,
        'answerEntryTraceProbe', (req) => { req.answer = { text: 'entry-probe-ok', toolCalls: [] };
        });
      const r1 = await h.req(f!, 'POST', '/api/message/async', { text: '异步1', botId: 'demo-bot' });
      await assertEntryFirstLine({ app, fastify: f!, sessionId: h.field(r1.body, 'sessionId'),
        endpoint: 'POST /api/message/async', locPrefix: 'flow/D1_Http.ts:',
        chain: ['SessionRoutes.postMessageAsync', 'bots.receiveMessage'], errors });
      const r2 = await h.req(f!, 'POST', '/api/workspaces/default/sessions', { text: '工作区入口', kind: 'front',
        botId: 'demo-bot' });
      await assertEntryFirstLine({ app, fastify: f!, sessionId: h.field(r2.body, 'sessionId'),
        endpoint: 'POST /api/workspaces/:workspaceId/sessions', locPrefix: 'plugins/ch_web_api/WorkspaceRoutes.ts:',
        chain: ['WorkspaceRoutes.postWorkspaceSession', 'workspaces.startOrForkSession'], errors });
    });


  // 2. 验证飞书离线入站事件产生的 [ENTRY] 切片日志首行与零宿主机路径泄漏
  const hook: { inboundFn?: (ev: unknown) => unknown } = {};
  const sdkFactory: FeishuSdkFactory = { createClient: async () => ({
        request: async () => ({ bot: { open_id: 'ou_bot_entry' } }), im: { v1: { message: {
              reply: async () => ({ code: 0, data: { message_id: 'om_r' } }),
              create: async () => ({ code: 0, data: { message_id: 'om_c' } }) }, messageReaction: {
              create: async () => ({ data: { reaction_id: 'rx' } }), delete: async () => undefined } } },
      }) as unknown as larkSdk.Client, createDispatcher: async () => ({ register(hs) {
        hook.inboundFn = hs['im.message.receive_v1'];
      } }), createWsClient: async (opts) => ({ start: async () => {
        if (typeof opts.onReady === 'function') Reflect.apply(opts.onReady, undefined, []);
      }, close() {
        /* 离线释放 */
      } }) };
  const fsYaml = [
    'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }',
    'bots:\n  - { id: demo-bot, name: 飞书入口助手, model: demo/m1, workspace: default }',
    'channels:\n  feishu:\n    enabled: true\n    owner_open_ids: [ou_entry_owner]\n    apps:\n      - { app_id: ' +
      'cli_a8888entryprobe, app_secret: sec_entry_probe, bot_id: demo-bot }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'jimu-feishu-entry-', configYaml: fsYaml, withWeb: true, getFastify,
      logDir: undefined, extra: { logDir: undefined, feishu: { autoConnect: true, sdkFactory } } },
    async ({ app, fastify: f }) => {
      const ready = await h.waitUntil(() => hook.inboundFn !== undefined, 2000);
      if (!ready || hook.inboundFn === undefined) {
        errors.push('[飞书入口轨迹探针] WS 未就绪');
        return;
      }
      h.onModel(app, 'answerFeishuEntryProbe', (req) => { req.answer = { text: 'feishu-entry-ok', toolCalls: [] };
        });
      hook.inboundFn(makeFeishuEvent({ messageId: 'om_entry_trace_1', chatId: 'oc_entry_p2p', chatType: 'p2p',
          senderOpenId: 'ou_entry_owner', messageType: 'text', content: '{"text":"飞书入口追踪验证"}' }));
      const hasSess = await h.waitUntil(() => app.bus
            .CallFn({ from: 'check', plugin: 'sessions', fn: 'list', args: [], reason: '查飞书会话' })
            .some((s) => s.state === 'done'), 3000);
      const list = h.busCall(app, 'sessions', 'list', []);
      if (!hasSess || list.length === 0) {
        errors.push('[飞书入口轨迹探针] 未在 3 秒内完成');
        return;
      }
      await assertEntryFirstLine({ app, fastify: f!, sessionId: list[0].id, endpoint: 'FEISHU im.message.receive_v1',
        locPrefix: 'flow/D2_Feishu.ts:', chain: ['ch_feishu.handleInboundEvent', 'bots.receiveMessage'],
        errors });
    });
}


// =============================== 5. v0.8.111 父子单层层级、Master 审计隔离、d3runtime、口语清洗与视口联动探针 ===============================

/** 实测 v0.8.111 父子单层 Bot 约束、Master 单向审计隔离、d3runtime 脱敏状态、口语热词清洗与画布视口指令。 */
export async function 检查111父子层级与离线运行时探针(input: {
  readonly errors: string[];                                          /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance;     /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);

  // 1. 纯算法探针：0ms 口语冗余清洗 + 画布热词单字错听与大小写对齐
  const cleaned = decisionPlugin.cleanOralAndAlignHotwords(
    '<|zh|><|NEUTRAL|>嗯，那个，把周小林的 mineru 方案卡片放大一点',
    ['周小灵', 'MinerU'],
  );
  ok(cleaned === '把周小灵的 MinerU 方案卡片放大一点', `[v0.8.111 口语热词清洗异常] actual=${cleaned}`);

  // 2. 全栈离线探针：三层父子约束 + 三级单向审计隔离 + ui_control(front/work) + d3runtime 6 包零路径泄露
  const yamlText = [
    'providers:',
    '  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }',
    'bots:',
    '  - { id: parent-bot, name: 周小灵, model: demo/m1, workspace: default }',
    '  - { id: child-a, name: 好友甲, model: demo/m1, workspace: default, parent_bot_id: parent-bot,'
      + ' feishu_open_ids: [ou_friend_a] }',
    '  - { id: child-b, name: 好友乙, model: demo/m1, workspace: default, parent_bot_id: parent-bot,'
      + ' feishu_open_ids: [ou_friend_b] }',
    '  - { id: grp-a1, name: 好友甲共享群, model: demo/m1, workspace: default, parent_bot_id: child-a,'
      + ' shared_member_bot_ids: [child-b], feishu_open_ids: [oc_grp_a1] }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'jimu-v112-', configYaml: yamlText, withWeb: true, getFastify }, async ({
    app, fastify: f, tempDir,
  }) => {
    const webF = f!;
    // 2.1 三层父子约束校验（允许 3 层：parent -> child -> grp；禁止自挂、循环引用与第 4 层嵌套）
    const selfRes = await h.req(webF, 'PATCH', '/api/bots/parent-bot', { parentBotId: 'parent-bot' });
    const cycleRes = await h.req(webF, 'PATCH', '/api/bots/parent-bot', { parentBotId: 'child-a' });
    const fourthRes = await h.req(webF, 'POST', '/api/bots', { name: '非法第四层', parentBotId: 'grp-a1' });
    const stSummary = `${String(selfRes.status)}/${String(cycleRes.status)}/${String(fourthRes.status)}`;
    ok(selfRes.status === 400 && cycleRes.status === 400 && fourthRes.status === 400,
      `[v0.8.112 三层父子约束失效] ${stSummary}`);

    // 2.2 三级单向审计隔离：Master 穿透三层；好友甲/乙可看共同群 grp-a1；好友甲不可看好友乙私聊；三层群不可看父级
    const dayDir = '2026-12-10';
    const childAChat = path.join(tempDir, 'channels', 'ch_feishu_child-a', dayDir, 'chat.md');
    const childBChat = path.join(tempDir, 'channels', 'ch_feishu_child-b', dayDir, 'chat.md');
    const grpA1Chat = path.join(tempDir, 'channels', 'ch_feishu_grp-a1', dayDir, 'chat.md');
    const childAAtt = path.join(tempDir, 'channels', 'ch_feishu_child-a', dayDir, 'attachments', 'plan.txt');
    fs.mkdirSync(path.dirname(childAAtt), { recursive: true });
    fs.mkdirSync(path.dirname(childBChat), { recursive: true });
    fs.mkdirSync(path.dirname(grpA1Chat), { recursive: true });
    fs.writeFileSync(childAChat, '好友甲专属进度记录-ALPHA', 'utf8');
    fs.writeFileSync(childBChat, '好友乙私密记录-BETA', 'utf8');
    fs.writeFileSync(grpA1Chat, '三层共享群业务记录-GAMMA', 'utf8');
    fs.writeFileSync(childAAtt, '好友甲附件核心正文', 'utf8');

    const sig = new AbortController().signal;
    const execTool = (session: SessionInstance, name: string, args: Record<string, unknown>) => h.busCall(
      app, 'tools', 'execute', [{ call: { id: `tc112_${name}`, name, arguments: args }, session, signal: sig }],
    );

    const masterSess = h.busCall(app, 'sessions', 'create', [{
      model: 'demo/m1', originBotId: 'parent-bot', currentBotId: 'parent-bot',
      meta: { botId: 'parent-bot', workspace: 'default', isOwner: true },
    }]);
    masterSess.标记运行中();
    const histMaster = await execTool(masterSess, 'read_channel_history', { childBotId: 'child-a', days: 3 });
    const histMasterL3 = await execTool(masterSess, 'read_channel_history', { childBotId: 'grp-a1', days: 3 });
    const attMaster = await execTool(masterSess, 'read_file', {
      path: `channels/ch_feishu_child-a/${dayDir}/attachments/plan.txt`,
    });
    ok(!histMaster.isError && histMaster.text.includes('好友甲专属进度记录-ALPHA') && !histMaster.text.includes('BETA'),
      `[v0.8.112 Master审计子好友记录失败] ${histMaster.text}`);
    ok(!histMasterL3.isError && histMasterL3.text.includes('三层共享群业务记录-GAMMA'),
      `[v0.8.112 Master穿透审计三层群失败] ${histMasterL3.text}`);
    ok(!attMaster.isError && attMaster.text.includes('好友甲附件核心正文'),
      `[v0.8.112 Master审计子好友附件失败] ${attMaster.text}`);

    const friendASess = h.busCall(app, 'sessions', 'create', [{
      model: 'demo/m1', originBotId: 'child-a', currentBotId: 'child-a',
      meta: { botId: 'child-a', workspace: 'default', isOwner: false },
    }]);
    friendASess.标记运行中();
    const friendAGrp = await execTool(friendASess, 'read_channel_history', { childBotId: 'grp-a1', days: 3 });
    const friendACross = await execTool(friendASess, 'read_channel_history', { childBotId: 'child-b', days: 3 });
    const friendACrossAtt = await execTool(friendASess, 'read_file', {
      path: `channels/ch_feishu_child-b/${dayDir}/attachments/plan.txt`,
    });
    ok(!friendAGrp.isError && friendAGrp.text.includes('GAMMA'), `[v0.8.112 好友甲看名下群失败] ${friendAGrp.text}`);
    ok(friendACross.isError && friendACrossAtt.isError, '[v0.8.112 好友甲跨好友越权未拦截]');

    const friendBSess = h.busCall(app, 'sessions', 'create', [{
      model: 'demo/m1', originBotId: 'child-b', currentBotId: 'child-b',
      meta: { botId: 'child-b', workspace: 'default', isOwner: false },
    }]);
    friendBSess.标记运行中();
    const friendBShared = await execTool(friendBSess, 'read_channel_history', { childBotId: 'grp-a1', days: 3 });
    ok(!friendBShared.isError && friendBShared.text.includes('GAMMA'),
      `[v0.8.112 共同群成员好友乙查看共享群失败] ${friendBShared.text}`);

    const grpSess = h.busCall(app, 'sessions', 'create', [{
      model: 'demo/m1', originBotId: 'grp-a1', currentBotId: 'grp-a1',
      meta: { botId: 'grp-a1', workspace: 'default', isOwner: false },
    }]);
    grpSess.标记运行中();
    const grpUpLeak = await execTool(grpSess, 'read_channel_history', { childBotId: 'child-a', days: 3 });
    ok(grpUpLeak.isError, '[v0.8.112 三层群向上越权读取父好友私聊未拦截]');

    // 2.3 focus_set viewport + ui_control 前后台通用自控（非主人拒绝）
    let capturedVp: boardRoomUtils.FocusViewportCommand | undefined;
    const unsubVp = boardRoomUtils.subscribeFocusViewport((cmd) => { capturedVp = cmd; });
    try {
      const vpTool = await execTool(masterSess, 'focus_set', { action: 'viewport', zoom: 1.25, centerTitle: '玄圭' });
      const vpOk = !vpTool.isError && capturedVp?.scopeId === 'parent-bot'
        && capturedVp.zoom === 1.25 && capturedVp.centerTitle === '玄圭';
      ok(vpOk, `[v0.8.112 focus_set viewport 异常] ${vpTool.text}`);
    } finally {
      unsubVp();
    }

    const masterWorkSess = h.busCall(app, 'sessions', 'create', [{
      kind: 'work', model: 'demo/m1', originBotId: 'parent-bot', currentBotId: 'parent-bot',
      meta: { botId: 'parent-bot', workspace: 'default', isOwner: true },
    }]);
    masterWorkSess.标记运行中();
    const uiCmds: boardRoomUtils.UiControlCommand[] = [];
    const unsubUi = boardRoomUtils.subscribeUiControlCommands((cmd) => { uiCmds.push(cmd); });
    try {
      const uiFront = await execTool(masterSess, 'ui_control', {
        nav: 'bots', workspaceView: 'focus', dockCollapsed: true,
      });
      const uiWork = await execTool(masterWorkSess, 'ui_control', { nav: 'settings', settingsCategory: 'plugins' });
      const uiDenied = await execTool(friendASess, 'ui_control', { nav: 'settings' });
      ok(!uiFront.isError && !uiWork.isError && uiDenied.isError && uiCmds.length === 2,
        `[v0.8.112 ui_control 校验异常] cmds=${String(uiCmds.length)}`);
      ok(uiCmds[0]?.dockCollapsed === true && uiCmds[1]?.settingsCategory === 'plugins',
        '[v0.8.112 ui_control 载荷不符]');
    } finally {
      unsubUi();
    }

    // 2.4 d3runtime 6 包脱敏状态零路径泄露 + 若本机存在 xgai-docparse 则实测纯 Rust 解析
    const d3Res = await h.req(webF, 'GET', '/api/d3runtime/status');
    const d3Items = h.toObjList(d3Res.body.items);
    ok(d3Res.status === 200 && d3Items.length === 6, `[v0.8.112 d3runtime 状态数量异常] ${String(d3Items.length)}`);
    h.assertNoHostPathLeak(errors, 'GET /api/d3runtime/status', d3Res.raw);

    const d3Root = path.join(tempDir, 'd3runtime');
    fs.mkdirSync(path.join(d3Root, 'docparse'), { recursive: true });
    fs.writeFileSync(path.join(d3Root, 'docparse', 'xgai-docparse.exe'), Buffer.alloc(60_000));
    ok(d3RuntimeManager.isD3RuntimePackReady(d3Root, 'docparse'), '[v0.8.112 docparse 就绪检测异常]');

    const rustBin = path.resolve(process.cwd(), 'apps', 'docparse', 'target', 'release', 'xgai-docparse.exe');
    if (fs.existsSync(rustBin)) {
      const htmlPath = path.join(tempDir, 'sample.html');
      fs.writeFileSync(htmlPath, '<html><body><h1>玄圭极速解析</h1><p>Rust 原生正文验证通过</p></body></html>', 'utf8');
      const parsed = d3RuntimeManager.tryExtractWithRustDocparse({
        filePath: htmlPath, d3Root, exePathOverride: rustBin,
      });
      ok(parsed !== undefined && parsed.kind === 'html' && parsed.text.includes('玄圭极速解析'),
        `[v0.8.112 Rust docparse 解析异常] ${JSON.stringify(parsed)}`);
    }
  });
}
