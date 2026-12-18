/**
 * 积木 AI 手机版托管/Serve 入口、附件托管、VGR 公网网关、思考强度/可读审计文档及 KB Vault/AOBB/模型树探针套件：
 * 1. 验证桌面/手机版静态资源防目录穿越、`/api/programs` 伴生探活与 `Serve.js` 参数/主机绑定；
 * 2. 验证附件上传/下载/SVG 防脚本/413/鉴权/删除、VGR 网关独立鉴权隔离与只读 SQLite 降级；
 * 3. 验证全档位 `thinkingEffort` 透传与 400 降级、可读审计文档外置、阶段一扩展（KB Vault + AOBB + 工作区质检）、Agy 额度与模型树插件；
 * 4. 核心导出：`检查手机版托管与Serve入口`、`检查附件托管闭环`、`检查Vgr网关与界面闭环`、`检查思考强度与可读审计文档`、`检查阶段一扩展能力`、`检查Antigravity双池额度探测`、`检查模型树独立插件闭环`。
 * 上游调用方：`CheckSuiteRegistry.ts`；下游依赖：`ProbeHarness.ts`、`CoreRuntimeProbes.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as zlib from 'node:zlib';
import * as fastifyPkg from 'fastify';
import { io as ioClient } from 'socket.io-client';
import * as browserAdapter from '../../extensions/aobb/Index.ts';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as httpTrace from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as staticServe from '../../src/plugins/ch_web_api/StaticServe.ts';
import { startServeMain } from '../../src/ServeCore.ts';
import * as serveEntry from '../../src/Serve.js';
import * as callSiteResolver from '../../src/trace/CallSiteResolver.ts';
import type { ThinkingEffort } from '../../src/types/Types.ts';
import * as agyQuotaProbe from '../../src/utils/AgyQuotaProbe.ts';
import * as configParser from '../../src/utils/ConfigUtils.ts';
import * as docTextUtils from '../../src/utils/DocTextUtils.ts';
import * as coreProbes from './CoreRuntimeProbes.ts';
import { 检查随听安全 } from './EarProbes.ts';
import * as h from './ProbeHarness.ts';


// ======================================= 1. 路径常量与手机版托管 / Serve 入口探针 =======================================

const REPO_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..');

const ATT_ID_RE = /^att_\d{8}_[a-f0-9]{12}$/u;

/** 串联执行手机版静态托管防穿越、/api/programs 伴生服务与 Serve.js 参数/Host 读取探针。 */
export async function 检查手机版托管与Serve入口({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  // 1. 手机版静态托管、未构建 503 与穿越/符号链接 403
  await h.withTempDir('jimu-mobile-static-', async (tempDir) => {
    const webDir = path.join(tempDir, 'web');
    const mobDir = path.join(tempDir, 'web-mobile');
    const secret = path.join(tempDir, 'secret.txt');
    h.writeFiles(tempDir, {
      'web/index.html': '<!doctype html><html><body>pc-home</body></html>',
      'web-mobile/index.html': '<!doctype html><html><body><div id="mobile-root">mobile-home</div></body></html>',
      'web-mobile/assets/mobile-app.js': 'console.log("mobile-ok");',
      'web-mobile/assets/mobile.css': 'body{margin:0}',
      'secret.txt': 'TOP_SECRET',
    });
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    let symOk = false;
    try { fs.symlinkSync(secret, path.join(mobDir, 'assets', 'escape-link.txt')); symOk = true; } catch { /* 忽略权限 */ }

    const appWith = fastifyPkg.fastify({ logger: false });
    const appWithout = fastifyPkg.fastify({ logger: false });
    try {
      staticServe.挂载前端静态路由({ app: appWith, webDistDir: webDir, mobileWebDistDir: mobDir });
      const getW = (u: string) => appWith.inject({ method: 'GET', url: u });
      const [rRedir, rIdx, rExp, rJs, rCss, r404] = await Promise.all([
        getW('/m'), getW('/m/'), getW('/m/index.html'), getW('/m/assets/mobile-app.js'),
        getW('/m/assets/mobile.css'), getW('/m/assets/not-found.js'),
      ]);
      ok(rRedir.statusCode === 302 && rRedir.headers.location === '/m/', '[手机版重定向失败]');
      ok(rIdx.statusCode === 200 && rIdx.body.includes('mobile-home') && rExp.statusCode === 200, '[手机版入口失败]');
      ok(rJs.statusCode === 200 && rJs.body.includes('mobile-ok') &&
        String(rCss.headers['content-type']).includes('text/css') && r404.statusCode === 404, '[手机版静态资源异常]');
      for (const evil of ['/m/assets/..%2Fsecret.txt', '/m/assets/%2e%2e%2fsecret.txt',
        '/m/assets/a%00b.js', '/m/assets/a%5cb.js']) {
        const getWResult = await getW(evil);
        ok(getWResult.statusCode === 403, `[手机版静态越界未拦] ${evil}`);
      }
      if (symOk) {
        const assetsEscapeLinkResult = await getW('/m/assets/escape-link.txt');
        ok(assetsEscapeLinkResult.statusCode === 403, '[手机版符号链接逃逸未拦]');
      }

      staticServe.挂载前端静态路由({ app: appWithout, webDistDir: webDir, mobileWebDistDir: undefined });
      const unb = await appWithout.inject({ method: 'GET', url: '/m/' });
      const unbBlk = await appWithout.inject({ method: 'GET', url: '/m/assets/..%2Fsecret.txt' });
      ok(unb.statusCode === 503 && unb.body.includes('npm run build:mobile') &&
        unbBlk.statusCode === 403, '[手机版未构建 503/403 异常]');
    } finally {
      await appWith.close();
      await appWithout.close();
    }
  });

  // 2. /api/programs 伴生服务列表 + 鉴权 + 静默轮询
  const tok = 'serve-mobile-probe-token-2026';
  const progYaml =
    `server:\n  token: ${tok}\nbots:\n  - { id: demo-bot, name: 助手, model: demo/m1, workspace: default }`;
  await h.withProbeApp({ prefix: 'jimu-programs-probe-', configYaml: progYaml, withWeb: true, getFastify,
    logDir: undefined, extra: { logDir: undefined } }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!, tok);
    const loc = await api.get('/api/programs');
    const progs = h.toObjList(loc.body.programs).map((x) => h.field(x, 'name'));
    ok(loc.status === 200 && progs.length === 2 && ['magpie', 'vgr-memory'].every((n) => progs.includes(n)),
      '[GET /api/programs 契约失败]');
    const programsResult = await api.remote('GET', '/api/programs');
    const authorizedPrograms = await api.remote('GET', '/api/programs', true);
    ok(programsResult.status === 401 && authorizedPrograms.status === 200,
      '[GET /api/programs 鉴权异常]');
    const mAssetsResult = await api.raw('GET', '/m/assets/..%2Fconfig.yaml');
    ok(mAssetsResult.statusCode === 403, '[集成手机版穿越拦截失败]');
    if (fs.existsSync(app.bus.trace.logFilePath)) {
      ok(!fs.readFileSync(app.bus.trace.logFilePath, 'utf8').includes('/api/programs'), '[轮询静默失效 /api/programs]');
    }
  });

  // 3. parseServeArgs、version 子命令与 runServe 读取 server.host
  const full = serveEntry.parseServeArgs(['serve', '--data', 'customData', '--port', '31086', '--host', '0.0.0.0']);
  const def = serveEntry.parseServeArgs(['serve', '--data', 'dataOnly', '--port', '31087']);
  ok(full.dataDir === 'customData' && full.port === 31086 && full.host === '0.0.0.0' &&
    full.hostExplicit && !full.showVersion,
    '[parseServeArgs 显式参数失败]');
  ok(def.host === '127.0.0.1' && !def.hostExplicit, '[parseServeArgs 默认主机失败]');
  for (const va of [['version'], ['--version'], ['-v']]) ok(serveEntry.parseServeArgs(va).showVersion,
    '[parseServeArgs version 失效]');
  const expectedVersion = 'XGAI V' + configParser.readPackageVersion();
  ok(serveEntry.formatServeVersionLine() === expectedVersion, '[版本输出格式异常]');
  const argv = process.argv;
  const exit = Object.getOwnPropertyDescriptor(process, 'exit')!;
  const log = console.log;
  const versionExit = new Error('捕获版本查询退出');
  try {
    for (const sub of ['version', '--version']) {
      let output = '';
      let status;
      process.argv = [...argv.slice(0, 2), sub];
      process.exit = (code) => { status = code; throw versionExit; };
      console.log = (line: string) => { output = line; };
      await startServeMain().catch((error: unknown) => {
        if (error !== versionExit) throw error;
      });
      ok(status === 0 && output === expectedVersion, '[Serve CLI 版本查询失败] ' + sub);
    }
  } finally {
    process.argv = argv;
    Object.defineProperty(process, 'exit', exit);
    console.log = log;
  }
  await h.withTempDir('jimu-serve-host-', async (tmpHost) => {
    const d1 = path.join(tmpHost, 'cfg');
    const d2 = path.join(tmpHost, 'def');
    h.writeFiles(tmpHost, {
      'cfg/config.yaml':
        'server:\n  enabled: true\n  host: 0.0.0.0\nbots:\n  - { id: demo-bot, name: 测试, model: demo/m1 }\n',
    });
    fs.mkdirSync(d2, { recursive: true });
    const withServe = async (args: string[],
      fn: (app: Awaited<ReturnType<typeof serveEntry.runServe>>) => Promise<void> | void) => {
      const inst = await serveEntry.runServe(args);
      try { await fn(inst); } finally { await inst.close(); }
    };
    await withServe(['serve', '--data', d1, '--port', '0'], async (a1) => {
      const port1 = h.busRead(a1, 'webApi', 'port');
      const fetchResult = await fetch(`http://127.0.0.1:${String(port1)}/api/programs`);
      ok(h.busRead(a1, 'webApi', 'host') === '0.0.0.0' && port1 > 0 && fetchResult.status === 200,
        '[config.yaml host 绑定失败]');
    });
    await withServe(['serve', '--data', d1, '--port', '0', '--host', '127.0.0.1'],
      (a2) => ok(h.busRead(a2, 'webApi', 'host') === '127.0.0.1', '[--host 覆盖失败]'));
    await withServe(['--data', d2, '--port', '0'], (dis) => ok(!h.busCall(dis, 'resources',
      'isPluginOnline', ['ch_web_api']), '[未配置时不应挂载 HTTP]'));
    fs.writeFileSync(path.join(d2, 'config.yaml'), 'server: { enabled: true }\n', 'utf8');
    await withServe(['--data', d2, '--port', '0'], (a3) => ok(h.busRead(a3, 'webApi',
      'host') === '127.0.0.1', '[默认 host 回退失败]'));
  });
}


// ======================================= 2. 全站附件托管闭环探针 =======================================

/** 构造最小合法含 FlateDecode 与 ToUnicode CMap 的离线中文 PDF 缓冲区。 */
function buildMinimalChinesePdf(): Buffer {
  const s1 = zlib.deflateSync(Buffer.from('1 beginbfchar\n<0001> <76F4>\n<0002> <64AD>\nendbfchar\n', 'latin1'));
  const s2 = zlib.deflateSync(Buffer.from('BT\n/F1 12 Tf\n(<0001>) Tj\n<00010002> Tj\n[(Hello ) <00010002>] TJ\nET\n',
    'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'), s1,
    Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'), s2,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

/** 串联执行全站图片与文件附件托管底座闭环探针（上传/下载/SVG防脚本/413/鉴权/URL脱敏/物理删除）。 */
export async function 检查附件托管闭环({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const tok = 'att-probe-secret-token-2026';
  const logs: string[] = [];
  await h.withTempDir('jimu-check-attachments-', (tempDir) => h.withApp(tempDir, {
    configYaml: `server:\n  token: ${tok}`, logDir: path.join(tempDir, 'logs'), withWeb: true, getFastify,
    extra: { enableLog: true, onLog: (line) => { logs.push(line); } },
  }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!, tok);
    const checkHdrs = (hdrs: Record<string, unknown>, mime: string, disp: 'inline' | 'attachment',
      lbl: string): void => {
      const ct = h.str(hdrs['content-type']);
      const cd = h.str(hdrs['content-disposition']);
      ok(ct.toLowerCase().startsWith(mime) && cd.startsWith(`${disp};`) &&
        (disp !== 'attachment' || cd.includes("filename*=UTF-8''")) &&
        String(hdrs['x-content-type-options']).toLowerCase() === 'nosniff' &&
        String(hdrs['cache-control']) === 'private, max-age=86400', `[附件响应头异常] ${lbl} ct=${ct} cd=${cd}`);
    };

    // 1. 校验 PNG 附件上传落盘、inline/attachment 响应头及多格式（TXT/PDF/BIN/SVG）防脚本约束
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1,
    ]);
    const pUp = await api.post('/api/attachments', {
      fileName: '../../evil\\dir/demo-图.png', dataBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
    });
    const pAtt = h.obj(pUp.body.attachment);
    const pngId = h.field(pAtt, 'id');
    if (pUp.status !== 201 || !ATT_ID_RE.test(pngId) || pAtt.fileName !== 'demo-图.png' || pAtt.isImage !== true) {
      errors.push(`[上传 PNG 失败] ${pUp.raw}`);
      return;
    }
    h.assertNoHostPathLeak(errors, 'POST /api/attachments', pUp.raw);
    const allIds = [pngId];
    const dayFolder = `${pngId.slice(4, 8)}-${pngId.slice(8, 10)}-${pngId.slice(10, 12)}`;
    const attDir = path.join(tempDir, 'channels', 'ch_bot_default', dayFolder, 'attachments');
    ok(fs.existsSync(path.join(attDir, `${pngId}.png`)) && fs.existsSync(path.join(attDir,
      `${pngId}.meta.json`)), '[附件落盘缺失]');

    const [gPng, gNamed, gDl] = await Promise.all([
      api.raw('GET', `/api/attachments/${pngId}`), api.raw('GET',
        `/api/attachments/${pngId}/${encodeURIComponent('demo-图.png')}`), api.raw('GET',
        `/api/attachments/${pngId}?download=1`),
    ]);
    ok(gPng.statusCode === 200 && Buffer.compare(gPng.rawPayload, pngBytes) === 0 &&
      gNamed.statusCode === 200 && gDl.statusCode === 200, '[读取 PNG 字节不一致]');
    checkHdrs(gPng.headers, 'image/png', 'inline', 'PNG inline');
    checkHdrs(gDl.headers, 'image/png', 'attachment', 'PNG dl');

    const uploads: ReadonlyArray<[string, Buffer]> = [
      ['readme.txt', Buffer.from('文本 2026')], [`${'长名'.repeat(70)}.pdf`, Buffer.from('%PDF-1.4\n%%EOF')],
      ['rawblob', Buffer.from([1, 2, 3, 4, 5])], ['medium.bin', Buffer.alloc(1536 * 1024,
        0x5a)], ['vector.svg', Buffer.from('<svg><script>alert(1)</script></svg>')],
    ];
    for (const [name, buf] of uploads) {
      const r = await api.post('/api/attachments', { fileName: name, dataBase64: buf.toString('base64') });
      const att = h.obj(r.body.attachment);
      const id = h.field(att, 'id');
      ok(r.status === 201 && id.length > 0 && String(att.fileName).length <= 120, `[上传失败] ${name}`);
      if (!id) continue;
      allIds.push(id);
      if (name === 'vector.svg') {
        const attachmentsResult = await api.raw('GET', `/api/attachments/${id}`);
        checkHdrs(attachmentsResult.headers, 'image/svg+xml', 'attachment', 'SVG force attachment');
      }
    }

    // 2. 校验 400/404/413 边界、远端鉴权、URL token 脱敏与物理删除闭环
    const overB64 = 'A'.repeat(Math.ceil((100 * 1024 * 1024 + 3) / 3) * 4);
    const [b1, b2, b3, b4, b413] = await Promise.all([
      api.raw('GET', '/api/attachments/bad-id'), api.raw('GET', '/api/attachments/..%2Fconfig.yaml'),
        api.raw('GET', '/api/attachments/att_20261204_000000000000'),
      api.raw('POST', '/api/attachments', { payload: { fileName: 'e.png', dataBase64: 'data:image/png;base64,' } }),
      api.raw('POST', '/api/attachments', { payload: { fileName: 'big.bin', dataBase64: overB64 } }),
    ]);
    ok(b1.statusCode === 400 && b2.statusCode === 400 && b3.statusCode === 404 &&
      b4.statusCode === 400 && b413.statusCode === 413, '[附件边界状态码异常]');

    const [rPostBad, rPostOk, rGet0, rGetBad, rGetOk] = await Promise.all([
      api.remote('POST', '/api/attachments?token=bad', false, { fileName: 'x.txt', dataBase64: 'eA==' }),
      api.remote('POST', `/api/attachments?token=${tok}`, false, { fileName: 'x.txt', dataBase64: 'eA==' }),
      api.remote('GET', `/api/attachments/${pngId}`), api.remote('GET',
        `/api/attachments/${pngId}?token=bad`), api.remote('GET', `/api/attachments/${pngId}?token=${tok}&download=1`),
    ]);
    const tokAttId = h.field(h.obj(rPostOk.body.attachment), 'id');
    if (tokAttId.length > 0) allIds.push(tokAttId);
    ok(rPostBad.status === 401 && rPostOk.status === 201 && rGet0.status === 401 &&
      rGetBad.status === 401 && rGetOk.status === 200, '[附件远端鉴权异常]');
    ok(httpTrace.脱敏请求网址('/api/attachments/a?token=s1&download=1') === '/api/attachments/a?token=***&download=1',
      '[HttpTrace 脱敏函数异常]');
    ok(logs.some((l) => l.includes(`/api/attachments/${pngId}?token=***&download=1`)) &&
      !logs.some((l) => l.includes(tok)), '[HttpTrace 附件日志脱敏异常]');
    if (fs.existsSync(app.bus.trace.logFilePath)) ok(!fs.readFileSync(app.bus.trace.logFilePath,
      'utf8').includes(tok), '[总日志泄露附件 token]');

    for (const id of allIds) {
      const del = await api.remote('DELETE', `/api/attachments/${id}`, true);
      ok(del.status === 200 && del.body.ok === true, `[DELETE 附件失败] ${id}`);
    }
    const attachmentsResult2 = await api.raw('GET', `/api/attachments/${pngId}`);
    ok(attachmentsResult2.statusCode === 404 && !fs.existsSync(path.join(attDir, `${pngId}.png`)), '[附件删除后残留]');

    // 3. 校验零脚本 .docx/.pdf 提取与 GET /api/attachments/channel 路由（text/raw/安全拦截/远端鉴权）
    const docxXml =
      '<w:document><w:body><w:p><w:r><w:t>严肃医疗直播需求</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p>'
        + '<w:r><w:t>讲师</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>张文波律师</w:t></w:r></w:p>'
        + '</w:tc></w:tr></w:tbl></w:body></w:document>';
    const docxBuf = h.buildMinimalZip([{ name: 'word/document.xml', data: Buffer.from(docxXml, 'utf8') }]);
    const exDocx = docTextUtils.extractDocTextFromBuffer({ buffer: docxBuf, fileName: 'spec.docx' });
    const exPdf = docTextUtils.extractDocTextFromBuffer({ buffer: buildMinimalChinesePdf(), fileName: 'brief.pdf' });
    ok(exDocx?.kind === 'docx' && exDocx.text.includes('严肃医疗直播需求') && exDocx.text.includes('张文波律师'), '[DOCX 离线提取失败]');
    ok(exPdf?.kind === 'pdf' && exPdf.text.includes('直播') && exPdf.text.includes('Hello'), '[PDF CMap 离线提取失败]');

    const chRel = 'channels/ch_feishu_probe/2026-12-09/attachments/om_1_spec.docx';
    h.writeFiles(tempDir, { [chRel]: docxBuf });
    const chEnc = encodeURIComponent(chRel);
    const [chText, chRaw, chBad1, chBad2, ch401, chRemOk] = await Promise.all([
      api.get(`/api/attachments/channel?format=text&path=${chEnc}`), api.raw('GET',
        `/api/attachments/channel?path=${chEnc}`),
      api.raw('GET', '/api/attachments/channel?path=..%2Fconfig.yaml'), api.raw('GET',
        '/api/attachments/channel?path=channels/ch_feishu_x/2026-12-09/attachments/.env'),
      api.remote('GET', `/api/attachments/channel?format=text&path=${chEnc}`), api.remote('GET',
        `/api/attachments/channel?format=text&path=${chEnc}`, true),
    ]);
    ok(chText.status === 200 && chText.body.kind === 'docx' && String(chText.body.text).includes('张文波律师'),
      '[GET /api/attachments/channel format=text 失败]');
    ok(chRaw.statusCode === 200 && Buffer.compare(chRaw.rawPayload, docxBuf) === 0,
      '[GET /api/attachments/channel format=raw 失败]');
    ok(chBad1.statusCode === 400 && chBad2.statusCode === 400 && ch401.status === 401 &&
      chRemOk.status === 200, '[GET /api/attachments/channel 安全边界异常]');
  }));
}


// ======================================= 3. VGR 记忆库公网网关与独立界面探针 =======================================

/** 三段输入在第一次语音决策结束前到达，下一次判断应包含全部未提交文本。 */
async function checkVoiceQueue(errors: string[]): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withJsonServer(async () => {
    await h.sleep(50);
    return h.openAiReply('{"action":"hold","reason":"等待下一句"}');
  }, async (base) => {
    const configYaml = [
      h.DEFAULT_PROBE_YAML.replace('http://127.0.0.1:9', base),
      'server: { enabled: true, host: 127.0.0.1, port: 0 }',
      'voice_asr: { enabled: false }',
    ].join('\n');
    await h.withProbeApp({ prefix: 'voice-stream-', configYaml }, async ({ app }) => {
      const socket = ioClient(h.busRead(app, 'webApi', 'baseUrl'), {
        path: '/api/socket.io', reconnection: false, query: { channel: 'voice', botId: 'demo-bot' },
      });
      const texts: string[] = [];
      socket.on('decision', (body: { transcript: string }) => { texts.push(body.transcript); });
      try {
        socket.emit('text', { text: '第一句' });
        socket.emit('text', { text: '第二句' });
        socket.emit('text', { text: '第三句', force: true });
        await h.waitUntil(() => texts.length === 3, 3000);
        ok(texts.join('|') === '第一句|第一句 第二句|第一句 第二句 第三句', '[连续语音决策丢片或乱序]');
      } finally { socket.disconnect(); }
    });
  });
}


/** 上游语音重试、白名单、无效正文及 VGR 响应体超时。 */
async function checkVoiceAndVgrBudget({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  let asrCalls = 0;
  let chat: Record<string, unknown> = {};
  let mode = 'invalid';
  await h.withJsonServer(({ path: route, body }) => {
    if (route === '/asr') {
      asrCalls++;
      if (mode === 'invalid') return new Response('<html>no</html>');
      if (mode === 'retry') return new Response('busy', { status: 503 });
      return { text: '已转写' };
    }
    if (route === '/health') {
      let timer: ReturnType<typeof setTimeout>;
      return new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('{"ok":'));
          timer = setTimeout(() => {
            stream.enqueue(new TextEncoder().encode('true}'));
            stream.close();
          }, 1700);
        },
        cancel() { clearTimeout(timer); },
      }), { headers: { 'content-type': 'application/json' } });
    }
    chat = body;
    return h.openAiReply('总结');
  }, async (base) => {
    const configYaml = [
      h.DEFAULT_PROBE_YAML.replace('providers:', 'providers:\n  magpie: { base_url: ' + base + ' }'),
      'voice_asr: { enabled: false, service_url: ' + base + '/asr }',
      'vgr: { enabled: true, timeout_ms: 1000, upstream_url: ' + base + ' }',
    ].join('\n');
    await h.withProbeApp({ prefix: 'voice-http-', configYaml, withWeb: true, getFastify }, async ({ fastify: f }) => {
      const api = h.mkApi(f!);
      const ping = await api.get('/api/voice/ping');
      const locked = await api.proxied('GET', '/api/voice/ping');
      ok(ping.status === 200 && ping.body.asrConfigured === true && locked.status === 401, '[语音探活或鉴权失败]');
      const transcribe = (wavBase64: string) => api.post('/api/voice/transcribe', { wavBase64 });
      const invalid = await transcribe('bad!*');
      const wrong = await transcribe(Buffer.from('not wav').toString('base64'));
      const over = await transcribe('A'.repeat(20 * 1024 * 1024 + 4));
      ok(invalid.status === 400 && wrong.status === 400 && over.status === 413 && asrCalls === 0, '[音频预检未拦截]');
      const wav = Buffer.from('RIFF0000WAVEfmt ' + 'a'.repeat(32)).toString('base64');
      const badJson = await transcribe(wav);
      mode = 'retry';
      const busy = await transcribe(wav);
      mode = 'ok';
      const good = await transcribe(wav);
      ok(badJson.status === 502 && busy.status === 502 && asrCalls === 4 && good.body.text === '已转写',
        '[语音非 JSON 或重试次数异常]');
      const result = await api.post('/api/voice/chat', {
        messages: [{ role: 'user', content: '总结', hidden: true }], temperature: 0.2, tools: [], proxy: 'denied',
      });
      ok(result.status === 200 && chat.temperature === 0.2 && !('proxy' in chat) && !('tools' in chat)
        && !JSON.stringify(chat).includes('hidden'), '[语音总结透传了非法参数]');
      const slow = await api.get('/vgr/api/health');
      ok(slow.status === 504, '[VGR 正文读取阶段未执行超时，实际状态 ' + String(slow.status) + ']');
    });
  });
}


/** 串联执行 VGR 记忆库公网网关、独立鉴权隔离、CORS、只读 SQLite 及危险路径 404 拦截探针。 */
export async function 检查Vgr网关与界面闭环({ errors, getFastify }: h.ProbeInput): Promise<void> {
  await checkVoiceQueue(errors);
  await checkVoiceAndVgrBudget({ errors, getFastify });
  const ok = h.mkOk(errors);
  const mainTok = 'main-probe-secret-token-2026';
  const vgrKey = 'vgr-probe-open-key-2026';
  await h.withTempDir('jimu-check-vgr-', async (tempDir) => {
    // 1. 初始化模拟 VGR SQLite 数据库与上游桩服务，并挂载主应用网关
    const vgrDir = path.join(tempDir, 'vgr-data');
    const dbPath = path.join(vgrDir, 'data', 'memory', 'memory.db');
    h.withSqlite(dbPath, (db) => {
      db.exec([
        'CREATE TABLE docs(id INTEGER PRIMARY KEY,source TEXT,scope TEXT,bot TEXT,customer TEXT,'
          + 'session TEXT,title TEXT,text TEXT,at INTEGER,start_at INTEGER,end_at INTEGER,vec '
          + 'BLOB,graph INTEGER DEFAULT 0);',
        'CREATE TABLE entities(id INTEGER PRIMARY KEY,space TEXT,name TEXT,vec BLOB);',
        "CREATE TABLE relations(id INTEGER PRIMARY KEY,space TEXT,text TEXT,subj INTEGER,obj "
          + "INTEGER,vec BLOB,pred TEXT DEFAULT '',valid_from INTEGER DEFAULT 0,valid_to "
          + "INTEGER,superseded_by INTEGER);",
        'CREATE TABLE rel_docs(relation INTEGER,doc INTEGER,PRIMARY KEY(relation,doc));',
      ].join('\n'));
      const docRows = [
        [1, 'kb:guide', 'knowledge', '', '', '', '架构指引', 'VGR BGE-M3 检索', 1733300000000, 0, 24, Buffer.from([1, 2]), 1],
        [2, 'chat:101', 'history', 'demo-bot', 'feishu:u1', 's1', '客户会话', '合同 36 万', 1733300100000, 0, 16, null, 0],
        [3, 'xgai:msg:s_m:1-2', 'history', 'demo-bot', 'xgai:master', 's_m', '星河科技尾款改6万',
          '[用户] 星河科技合同尾款改6万\n[助手] 已记录星河科技尾款6万元整', 1733300200000, 0, 2, null, 1],
      ];
      for (const row of docRows) db.run('INSERT INTO docs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', row);
      db.run('INSERT INTO entities(id,space,name) VALUES(1,"k:","VGR引擎"),(2,"k:","BGE-M3")');
      db.run('INSERT INTO relations(id,space,text,subj,obj,pred,valid_from,valid_to,'
        + 'superseded_by) VALUES(1,"k:","使用模型",1,2,"使用模型",1000,NULL,NULL),(2,"k:","旧模型",1,2,"使用模型",500,1000,1)');
      db.run('INSERT INTO rel_docs VALUES(1,1)');
    });

    const calls: Array<{ readonly path: string; readonly body: Record<string, unknown> }> = [];
    const staticRoutes: Record<string, Record<string, unknown>> = {
      '/health': { ok: true, service: 'jmbots-memory', version: '0.1.0', runtime: vgrDir, pid: 43512, rssMb: 128.4,
        counts: { docs: 2 }, embedding: { ready: true, dim: 1024 } },
      '/remove': { ok: true, deleted: 1 },
      '/embed': { ok: true, vectors: [[0.1, 0.2]] },
      '/passages/12': { passage: { id: 12, scope: 'knowledge', customer: '', text: '原文' }, relations: [] },
      '/passages/3': { passage: { id: 3, scope: 'history', customer: 'xgai:master', bot: 'demo-bot', session: 's_m',
        title: '星河科技尾款改6万', text: '[用户] 星河科技合同尾款改6万\n[助手] 已记录星河科技尾款6万元整', at: 1733300200000 },
        relations: ['星河科技 合同尾款 6万'], expiredRelations: ['星河科技 合同尾款 8万'] },
      '/passages/2': { passage: { id: 2, scope: 'history', customer: 'feishu:u1', bot: 'demo-bot',
        text: '他人机密合同' }, relations: [] },
      '/relations/supersede': { ok: true, relationId: 9, expired: 1 },
      '/relations/invalidate': { ok: true, invalidated: 1 },
      '/graph/retry': { ok: true, retry: 2 },
    };
    const logs: string[] = [];
    await h.withJsonServer(({ path: p, body }) => {
      calls.push({ path: p, body });
    if (p === '/v1/chat/completions') {
      const reply = body.model === 'summary' ? '历史合同信息' : '本轮已确认';
      return h.openAiReply(reply);
    }
      if (p === '/ingest') return { ok: true, count: Array.isArray(body.docs) ? body.docs.length : 0 };
      if (p === '/search') {
        return {
          hits: [{ id: 3, title: '星河科技尾款改6万', scope: 'history', bot: 'demo-bot', score: 0.95, snippet: '星河科技合同尾款改6万' }],
          mode: body.mode, relations: ['星河科技 合同尾款 6万'], ms: { total: 3 },
        };
      }
      return staticRoutes[p] ?? new Response('not found', { status: 404 });
    }, async (stubUrl) => {
      const yaml = [
        `server:\n  token: ${mainTok}\n  vgr_cors_origins: ['https://approved.example']`,
        'bots:\n  - { id: demo-bot, name: 演示助手, model: demo/m1, workspace: default }',
        `vgr:\n  enabled: true\n  upstream_url: ${stubUrl}\n  data_dir: ${vgrDir}\n  api_key: ${vgrKey}`,
        `providers:\n  demo: { api: openai-completions, base_url: ${stubUrl}/v1, api_key: k, models: [m1, summary] }`,
        'context:\n  summary_model: demo/summary\n  compact_max_messages: 6\n  compact_keep_recent: 2',
      ].join('\n');
      await h.withApp(path.join(tempDir, 'app-data'), {
        configYaml: yaml, logDir: path.join(tempDir, 'logs'), withWeb: true, getFastify,
        extra: { enableLog: true, onLog: (l) => { logs.push(l); } },
      }, async ({ app, fastify: f }) => {
        const api = h.mkApi(f!, vgrKey);
        const vgr = (m: h.HttpMethod, p: string, pay?: Record<string, unknown>) => api.remote(m,
          `/vgr/api${p}`, true, pay);
        // 2. 校验 VGR 页面入口、独立鉴权隔离、CORS、代理路由、SQLite 查询及危险接口 404 拦截
        const [redir, page] = await Promise.all([api.raw('GET', '/vgr'), api.raw('GET', '/vgr/')]);
        ok(redir.statusCode === 302 && redir.headers.location === '/vgr/' && page.statusCode === 200 &&
          page.body.includes('./api'), '[VGR 页面入口失败]');
        const [noK, okH, isoMain, admH, cors] = await Promise.all([
          api.remote('GET', '/vgr/api/health'), api.remote('GET', '/vgr/api/health', false,
            undefined, { headers: { 'x-api-key': vgrKey } }),
          api.remote('GET', '/api/bots', true), api.remote('GET', '/vgr/api/health', mainTok),
            api.remote('OPTIONS', '/vgr/api/search'),
        ]);
        ok(noK.status === 401 && okH.status === 200 && okH.body.runtime === undefined && okH.body.pid === undefined &&
          isoMain.status === 401 && admH.status === 200 && cors.status === 204 &&
            cors.headers['access-control-allow-origin'] === undefined, '[VGR 鉴权隔离或脱敏失败]');
        const preflight = (origin: string) => api.remote('OPTIONS', '/vgr/api/search', false, undefined,
          { headers: { origin } });
        const allowed = await preflight('https://approved.example');
        const blocked = await preflight('https://denied.example');
        const viaProxy = await api.proxied('GET', '/vgr/api/health');
        const invalid = await api.get('/vgr/api/health?token=bad');
        const mixedHeaders = { authorization: 'Bearer bad', 'x-api-key': vgrKey };
        const mixed = await api.get('/vgr/api/health', { headers: mixedHeaders });
        ok(allowed.headers['access-control-allow-origin'] === 'https://approved.example' &&
          allowed.headers.vary === 'Origin' && blocked.headers['access-control-allow-origin'] === undefined,
          '[VGR CORS 未严格限定来源]');
        ok(viaProxy.status === 401 && invalid.status === 401 && mixed.status === 401, '[VGR 错误凭据发生免密回退]');

        const [ing, src, rm, emb, embOver, psg, badPsg, rty] = await Promise.all([
          vgr('POST', '/ingest', { text: '测试文档正文用于验证简写归一化', customer: 'demo:c1', graph: false }),
          vgr('POST', '/search', { query: '架构' }), vgr('POST', '/remove', { source: 'kb:guide' }),
            vgr('POST', '/embed', { texts: ['hi'] }),
          vgr('POST', '/embed', { texts: Array.from({ length: 33 }, () => 't') }), vgr('GET',
            '/passages/12'), vgr('GET', '/passages/abc'), vgr('POST', '/graph/retry'),
        ]);
        ok([ing, src, rm, emb, psg, rty].every((r) => r.status === 200) && embOver.status === 400 &&
          badPsg.status === 400, '[VGR 代理路由异常]');

        const [docsR, grR, grAllR, supR, invR, asOfSrc] = await Promise.all([
          vgr('GET', '/docs?limit=50&customer=feishu:u1&scope=history'), vgr('GET',
            '/graph?space=k:&limit=120'), vgr('GET', '/graph?space=k:&limit=120&includeExpired=true'),
          vgr('POST', '/relations/supersede', { space: 'h:xgai:master', subj: '星河科技', pred: '合同尾款', newObj: '6万' }),
          vgr('POST', '/relations/invalidate', { space: 'h:xgai:master', subj: '星河科技', pred: '合同尾款' }),
          vgr('POST', '/search', { query: '尾款', customer: 'xgai:master', asOf: '2026-12-08' }),
        ]);
        ok(docsR.status === 200 && h.toObjList(docsR.body.items).length === 1 && grR.status === 200 &&
          h.toObjList(grR.body.nodes).length === 2 && h.toObjList(grR.body.edges).length === 1 &&
          h.toObjList(grAllR.body.edges).length === 2, '[VGR 时序图谱 SQLite 过滤异常]');
        ok(supR.status === 200 && supR.body.expired === 1 && invR.status === 200 && invR.body.invalidated === 1 &&
          asOfSrc.status === 200 && typeof calls.filter((c) => c.path === '/search').pop()?.body.asOf === 'number',
            '[VGR 时序接口与 asOf 透传异常]');

        // 3. 验证 L1 中文超短目录注入、二段原文抽屉展开、跨租户拦截、回合停顿自动落盘与压缩前无感抢救
        const capturedPrompts: string[][] = [];
        let seenCompactedLen = 0;
        let seenSummary = false;
        h.onModel(app, 'vgrFusionBeforeModel', (req) => {
          capturedPrompts.push([...req.system]);
          if (!req.messages.some((msg) => msg.text.includes('长会话第'))) req.answer = h.ans('收到并确认尾款6万元');
        });
        h.busOn(app, 'session/after-model', 'vgrFusionAfterModel', (req) => {
          if (req.messages[0]?.text.includes('历史合同信息')) { seenSummary = true; seenCompactedLen = req.messages.length; }
        }, '验证独立子对话生成的摘要进入实际请求');
        const mSess = h.createProbeSession(app, 'demo-bot', 'web');
        mSess.send('确认一下星河科技尾款');
        await mSess.run();
        const ingested = (text: string) => calls.some((c) => c.path === '/ingest' &&
          JSON.stringify(c.body).includes(text));
        await h.waitUntil(() => ingested('确认一下星河科技尾款'), 2500);
        const firstSys = capturedPrompts[0]?.join('\n') ?? '';
        ok(firstSys.includes('<stored-memory-index scope="master">') &&
          firstSys.includes('ptr=vgr:3'), '[L1 中文超短目录注入失败]');
        ok(ingested('xgai:master'), '[回合停顿自动落盘 VGR 失败]');

        const [msRes, mdOk, mdDeny, mdMsg, mSup] = await h.withRunning(mSess, () => Promise.all([
          h.execTool(app, mSess, 'memory_search', { query: '尾款', asOf: '2026-12-09' }),
          h.execTool(app, mSess, 'memory_drawer_read', { ptr: 'vgr:3' }),
          h.execTool(app, mSess, 'memory_drawer_read', { ptr: 'vgr:2' }),
          h.execTool(app, mSess, 'memory_drawer_read', { ptr: `msg:${mSess.row.id}:1-2` }),
          h.execTool(app, mSess, 'memory_supersede', { subj: '星河科技', pred: '合同尾款', newObj: '6万' }),
        ]));
        ok(!msRes.isError && msRes.text.includes('ptr":"vgr:3"'), `[memory_search 异常] ${msRes.text}`);
        ok(!mdOk.isError && mdOk.text.includes('已记录星河科技尾款6万元整') &&
          mdOk.text.includes('expiredRelations'), `[memory_drawer_read vgr 异常] ${mdOk.text}`);
        ok(mdDeny.isError && mdDeny.text.includes('权限拦截'), `[memory_drawer_read 跨租户越权未拦] ${mdDeny.text}`);
        ok(!mdMsg.isError && mdMsg.text.includes('确认一下星河科技尾款'), `[memory_drawer_read msg 异常] ${mdMsg.text}`);
        ok(!mSup.isError && mSup.text.includes('"action":"supersede"'), `[memory_supersede 异常] ${mSup.text}`);

        const longSess = h.createProbeSession(app, 'demo-bot', 'web');
        for (let i = 1; i <= 4; i += 1) { longSess.send(`长会话第${String(i)}轮测试`); await longSess.run(); }
        const children = calls.filter((call) => call.body.model === 'summary');
        ok(children.length === 1 && !children[0].body.tools && longSess.messages.length === 8, '[摘要必须独立单轮调用且不更改父会话历史]');
        ok(seenSummary && seenCompactedLen > 0 && seenCompactedLen <= 4,
          `[历史摘要注入异常] notice=${String(seenSummary)} len=${String(seenCompactedLen)}`);

        fs.unlinkSync(dbPath);
        const empD = await api.get('/vgr/api/docs', { headers: { authorization: `Bearer ${vgrKey}` } });
        ok(empD.status === 200 && empD.raw.includes('"items":[]'), '[VGR 缺库降级失败]');
        for (const blk of ['/jmbots/v1/exit', '/jmbots/v1/pause', '/ingest-dir']) {
          const vgrResult = await vgr('POST', blk);
          ok(vgrResult.status === 404, `[VGR 危险接口未拦 404] /vgr/api${blk}`);
        }
        ok(!calls.some((c) => c.path.includes('/jmbots/') || c.path.includes('ingest-dir')), '[VGR 危险路径穿透上游]');
        ok(!logs.some((l) => l.includes(vgrKey) || l.includes(mainTok)), '[VGR 日志泄露密钥]');
      });
    });
  });
}


// ======================================= 4. 思考强度全链路与可读审计文档探针 =======================================

/** 串联执行全链路 thinkingEffort、HTTP 400 自动剥离降级、次高档模型探测与可读审计 Markdown 文档探针。 */
export async function 检查思考强度与可读审计文档({ errors }: h.ErrInput): Promise<void> {
  const ok = h.mkOk(errors);
  // 1. 全档位 reasoning_effort 透传与 HTTP 400 自动剥离重试
  let rejectReasoning = false;
  const seen: Record<string, unknown>[] = [];
  await h.withJsonServer(({ body }) => {
    seen.push(body);
    if (rejectReasoning && Object.hasOwn(body, 'reasoning_effort')) {
      return Response.json({ error: { message: 'unknown field: reasoning_effort' } }, { status: 400 });
    }
    return h.openAiReply('上游已收到', []);
  }, async (baseUrl) => {
    const yaml = [
      'server:\n  token: probe-secret-token-thinking',
      `providers:\n  local: { api: openai-completions, base_url: ${baseUrl}/v1, api_key: k, models: [m1] }`,
      'workspaces:\n  ws-think: { name: 思考测试区, default_bot_id: demo-bot }',
      'bots:\n  - { id: demo-bot, name: 测试助手, model: local/m1, workspace: ws-think }',
    ].join('\n');
    await h.withProbeApp({ prefix: 'jimu-think-model-', configYaml: yaml }, async ({ app }) => {
      const cases: ReadonlyArray<{ readonly effort: ThinkingEffort; readonly exp?: string }> = [
        { effort: 'default', exp: undefined }, { effort: 'none', exp: 'none' }, { effort: 'off', exp: 'none' },
        { effort: 'low', exp: 'low' }, { effort: 'medium', exp: 'medium' }, { effort: 'high', exp: 'high' },
        { effort: 'xhigh', exp: 'xhigh' }, { effort: 'max', exp: 'max' }, { effort: 'ultra', exp: 'ultra' },
      ];
      const pick = (marker: string) =>
        seen.filter((p) => Array.isArray(p.messages) && p.messages.some((m) => h.obj(m).content === marker));
      for (const c of cases) {
        const s = h.busCall(app, 'sessions', 'create', [{ model: 'local/m1', thinkingEffort: c.effort,
          meta: { botId: 'demo-bot' } }]);
        s.send(`档位-${c.effort}`);
        const row = await s.run();
        ok(row.state === 'done' && pick(`档位-${c.effort}`)[0]?.reasoning_effort === c.exp,
          `[reasoning_effort 映射错误] ${c.effort}`);
      }
      rejectReasoning = true;
      const fb = h.busCall(app, 'sessions', 'create', [{ model: 'local/m1', thinkingEffort: 'high',
        meta: { botId: 'demo-bot' } }]);
      fb.send('测试 400 降级');
      const fbRow = await fb.run();
      const pair = pick('测试 400 降级');
      ok(fbRow.state === 'done' && pair.length === 2 && pair[0]?.reasoning_effort === 'high' &&
        !Object.hasOwn(pair[1] ?? {}, 'reasoning_effort'), '[400 自动降级失败]');
    });

    // 2. HTTP / Workspaces / Channel / create_work_session 透传与跨重启持久化
    rejectReasoning = false;
    await h.withTempDir('jimu-think-http-', async (tempDir) => {
      let maxSid = '';
      let wsSid = '';
      await h.withApp(tempDir, { configYaml: yaml, withWeb: true }, async ({ app }) => {
        const api = h.mkApi(h.getTestFastify(app.ctx));
        const rMax = await api.post('/api/message/async', { text: 'max测试', botId: 'demo-bot', thinkingEffort: 'max' });
        const rInv = await api.post('/api/message/async', {
          text: '非法测试', botId: 'demo-bot', thinkingEffort: 'super-x', newSession: true,
        });
        const rWs = await api.post('/api/workspaces/ws-think/sessions', { text: 'ws测试',
          botId: 'demo-bot', thinkingEffort: 'medium' });
        maxSid = h.field(rMax.body, 'sessionId');
        wsSid = h.field(rWs.body, 'sessionId');
        ok(rMax.body.thinkingEffort === 'max' && rInv.body.thinkingEffort === 'default' &&
          rWs.body.thinkingEffort === 'medium',
          '[HTTP thinkingEffort 异常]');
        await h.waitDone(app, [maxSid, wsSid], 4000);

        ok(harnessPrompt.JIMU_OVERRIDE_PROMPT.includes('【前后台会话分工与思考强度规则】'), '[前后台分工提示词规则缺失]');
        const works: unknown[] = [];
        h.onModel(app, 'driveWorkEffortProbe', (req) => {
          if (req.session.row.kind === 'work') {
            works.push(req.session.读取扩展数据('thinkingEffort'));
            req.answer = h.ans('ok');
            return;
          }
          if (req.messages.some((m) => m.role === 'toolResult')) {
            req.answer = h.ans('汇总');
          } else {
            req.answer = h.ans('', [
              { id: 'c1', name: 'create_work_session', arguments: { task: '默认' } },
              { id: 'c2', name: 'create_work_session', arguments: { task: '极难', thinkingEffort: 'max' } },
            ]);
          }
        });
        const fS = h.createProbeSession(app, 'demo-bot', 'web', 'local/m1');
        fS.写入扩展数据({ key: 'workspace', value: 'ws-think' });
        fS.send('派生');
        await fS.run();
        ok(works[0] === 'high' && works[1] === 'max', `[create_work_session 思考强度异常] ${JSON.stringify(works)}`);
      });

      await h.withApp(tempDir, { configYaml: yaml, withWeb: true }, async ({ app }) => {
        const api = h.mkApi(h.getTestFastify(app.ctx));
        const det = await api.get(`/api/sessions/${maxSid}`);
        const wNodesResult = await api.get('/api/workspaces/ws-think/sessions/map?limit=50');
        const wNodes = h.toObjList(wNodesResult.body.nodes);
        ok(h.obj(det.body.session).thinkingEffort === 'max' &&
          wNodes.find((n) => n.id === wsSid)?.thinkingEffort === 'medium',
          '[跨重启 thinkingEffort 持久化异常]');
      });
    });
  });

  // 3. 次高档模型目录探测 + 可读审计 Markdown 文档与按天归档链接
  await coreProbes.checkSecondHighestAndModelCatalogProbes(errors);
  const rdYaml = `server:\n  token: readable-probe-token\n${h
    .DEMO_PROV}\nbots:\n  - { id: demo-bot, name: 审计助手, model: demo/m1, system_prompt: 专属审计提示词, workspace: default }`;
  await h.withProbeApp({ prefix: 'jimu-readable-md-', withWeb: true, configYaml: rdYaml }, async ({ app, tempDir }) => {
    const longOut = `LONG_START_${'Z'.repeat(3500)}_LONG_END`;
    h.busCall(app, 'tools', 'register', [{ name: 'probe_big_tool', owner: 'tools', description: '长输出工具',
      sessionKinds: ['front', 'work'], run: () => longOut }]);
    h.onModel(app, 'driveReadableDocProbe', (req) => {
      if (req.messages.some((m) => m.role === 'toolResult')) {
        req.answer = h.ans('已完成全部审计步骤');
      } else {
        req.answer = h.ans('准备调用工具', [{ id: 'tc_big_1', name: 'probe_big_tool', arguments: { mode: 'full' } }]);
      }
    });
    const api = h.mkApi(h.getTestFastify(app.ctx));
    const sidResult = await api.post('/api/message/async', { text: '执行可读审计文档测试', botId: 'demo-bot',
      thinkingEffort: 'max' });
    const sid = h.field(sidResult.body, 'sessionId');
    await h.waitDone(app, sid, 4000);
    const rd = await api.get(`/api/sessions/${sid}/readable-md`);
    h.assertNoHostPathLeak(errors, 'GET /readable-md', rd.raw);
    const md = h.field(rd.body, 'markdown');
    const dayText = `${sid.slice(0, 4)}-${sid.slice(4, 6)}-${sid.slice(6, 8)}`;
    const dayDir = path.join(tempDir, 'logs', 'sessions', dayText);
    const diskDoc = path.join(dayDir, `demo-bot_${sid}.md`);
    const step1 = path.join(dayDir, 'prompts', `${sid}_step1.system.md`);
    const step2 = path.join(dayDir, 'prompts', `${sid}_step2.system.md`);
    const toolTxt = path.join(dayDir, 'prompts', `${sid}_tool_tc_big_1.txt`);
    ok(rd.status === 200 && fs.existsSync(diskDoc) && fs.existsSync(step1) && !fs.existsSync(step2) &&
      fs.existsSync(toolTxt) && fs.readFileSync(toolTxt, 'utf8') === longOut, '[可读审计文件或去重外置异常]');
    ok(md.includes('| 思考强度（thinkingEffort） | `max` |') && md.includes('LONG_START_') &&
      !md.includes('LONG_END') && md.includes(`./prompts/${sid}_tool_tc_big_1.txt`), '[可读 Markdown 内容异常]');
    await h.busCall(app, 'sessionStore', 'flushSnapshot', []);
    const archTxt = fs.readFileSync(path.join(tempDir, 'channels', 'ch_bot_demo-bot', dayText, 'chat.md'), 'utf8');
    ok(archTxt.includes(`../../../logs/sessions/${dayText}/demo-bot_${sid}.md`), '[聊天归档缺少审计链接]');

    fs.rmSync(diskDoc, { force: true });
    fs.rmSync(step1, { force: true });
    const fb = await api.get(`/api/sessions/${sid}/readable-md`);
    const unauth = await api.remote('GET', `/api/sessions/${sid}/readable-md`);
    const badId = await api.get('/api/sessions/bad!id/readable-md');
    const nf = await api.get('/api/sessions/20990101000000000088/readable-md');
    ok(fb.status === 200 && h.field(fb.body, 'markdown').includes('执行可读审计文档测试') &&
      unauth.status === 401 && badId.status === 400 && nf.status === 404, '[历史动态渲染或鉴权异常]');
  });
}


// ================================ 5. 阶段一扩展能力回归探针（CallSiteResolver / KB Vault / AOBB） ================================

/** 通过真实路由、临时 SQLite 与本机 TCP 验证中继并发、节点和断连。 */
export async function checkRelayIsolation({ errors, getFastify }: h.ProbeInput) {
  const ok = h.mkOk(errors);
  const configYaml = [
    h.DEFAULT_PROBE_YAML, 'server:', '  enabled: true', '  host: 127.0.0.1', '  port: 0',
    '  token: relay-owner', '  worker_token: relay-a', '  worker_bindings:',
    '    - { workerId: A, allowedWorkspaces: [default], allowedBots: [demo-bot] }',
    '    - { token: relay-b, workerId: B, allowedWorkspaces: [default] }',
    '  invited_users:', '    - { id: guest, token: relay-invited }',
  ].join('\n');
  await h.withProbeApp({ prefix: 'xgai-relay-', configYaml, getFastify }, async ({ app, fastify }) => {
    const api = h.mkApi(fastify!);
    const inbox = '/api/relay/inbox';
    const agents = '/api/relay/agents';
    const register = agents + '/register';
    const reply = '/api/relay/reply';
    const routes: [h.HttpMethod, string][] = [
      ['GET', inbox], ['POST', inbox], ['POST', reply], ['POST', register], ['GET', agents],
    ];
    for (const [method, route] of routes) {
      const anonymous = await api.proxied(method, route);
      const bad = await api.remote(method, route, 'wrong');
      const guest = await api.remote(method, route, 'relay-invited');
      ok(anonymous.status === 401 && bad.status === 401 && guest.status === 403, '[中继鉴权错误] ' + method + route);
    }
    const payload = { botId: 'demo-bot', workerId: 'A', text: '中继防重' };
    const one = await api.post(inbox, payload);
    const id = Number(h.obj(one.body.item).id);
    const crossNode = await Promise.all([
      api.remote('GET', inbox + '?workerId=A', 'relay-b'),
      api.remote('POST', register, 'relay-b', { workerId: 'A' }),
      api.remote('POST', reply, 'relay-b', { id, text: '冒领' }),
      api.remote('POST', '/api/ext/push', 'relay-b', { replyId: id, text: '冒领' }),
      api.remote('GET', '/api/ext/pull?workerId=A', 'relay-b'),
    ]);
    ok(crossNode.every((res) => res.status === 403), '[跨节点操作未拒绝] ' + crossNode.map((r) => r.status).join());
    const hidden = await api.remote('GET', inbox, 'relay-b');
    const visible = await api.remote('GET', inbox, 'relay-a');
    ok(hidden.body.count === 0 && visible.body.count === 1, '[省略 workerId 可越权读取]');
    const attempt = { id, replyId: id, channels: ['web'], text: '只送达一次' };
    const concurrent = await Promise.all([
      api.remote('POST', reply, 'relay-a', attempt), api.remote('POST', '/api/ext/push', 'relay-a', attempt),
    ]);
    ok(concurrent.map((r) => r.status).sort().join() === '200,409', '[两个入口重复认领中继]');
    const two = await api.post(inbox, payload);
    const failedId = Number(h.obj(two.body.item).id);
    const partial = { id: failedId, channels: ['web', 'feishu'], text: '部分失败' };
    const first = await api.post(reply, partial);
    const retry = await api.post(reply, partial);
    const receipts = h.toObjList(retry.body.channelResults);
    const rows = h.busCall(app, 'store', 'queryAll', [{
      sql: 'SELECT content FROM bot_messages WHERE role = ? AND content IN (?, ?)',
      params: ['assistant', attempt.text, partial.text],
    }]);
    ok(first.status === 502 && retry.status === 502 && receipts.length === 2 && rows.length === 2
      && rows.some((r) => r.content === attempt.text) && rows.some((r) => r.content === partial.text),
    '[部分失败重复投递或丢失回执]');
    const time = Date.now;
    try {
      for (let i = 0; i < 513; i++) await api.post(register, { workerId: 'agent-' + String(i) });
      const bounded = await api.get(agents);
      Date.now = () => time() + 360_000;
      const expired = await api.get(agents);
      ok(bounded.body.count === 512 && expired.body.count === 0, '[中继心跳没有按容量和时限淘汰]');
    } finally { Date.now = time; }
    const poll = await api.remote('GET', inbox + '?waitMs=10', 'relay-b');
    ok(poll.body.count === 0, '[空收件长轮询未正常超时]');
    const base = h.busRead(app, 'webApi', 'baseUrl');
    const controller = new AbortController();
    const pending = fetch(base + inbox + '?workerId=B&waitMs=5000', { signal: controller.signal });
    await h.sleep(50);
    controller.abort();
    const cancelled = await pending.then(() => false, () => true);
    const waiting = api.remote('GET', inbox + '?waitMs=2000', 'relay-b');
    await h.sleep(30);
    await api.post(inbox, { ...payload, workerId: 'B' });
    const woken = await waiting;
    ok(cancelled && woken.body.count === 1, '[断连后重新长轮询未正常唤醒]');
    h.busCall(app, 'store', 'runSql', [{
      sql: 'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 201) '
        + 'INSERT INTO relay_messages (worker_id, bot_id, source_channel, session_id, text, feishu_meta_json, '
        + 'default_channels_json, state, reply_text, created_at, replied_at) '
        + "SELECT worker_id, bot_id, source_channel, session_id, text, '{}', '[]', 'pending', '', created_at, 0 "
        + 'FROM relay_messages, n WHERE id = ?',
      params: [id],
    }]);
    const overviewA = await api.remote('GET', '/api/ext/overview', 'relay-a');
    const overviewB = await api.remote('GET', '/api/ext/overview', 'relay-b');
    ok(overviewA.body.pendingRelayCount === 201 && overviewB.body.pendingRelayCount === 1,
      '[待处理中继总数受分页影响或跨节点泄漏]');

  });
}

/** 串联执行阶段一扩展能力回归探针（CallSiteResolver / dev.source_dir / prompt-artifact / KB Vault / AOBB 6 工具）。 */
export async function 检查阶段一扩展能力(params: h.ProbeInput): Promise<void> {
  const { errors } = params;
  await 检查随听安全(params);
  await checkRelayIsolation(params);
  const ok = h.mkOk(errors);
  // 1. CallSiteResolver & parseDevConfig
  ok(callSiteResolver.resolveEntryLocation('POST /api/message/async', 'plugins/ch_web_api/SessionRoutes.ts:100') ===
    'plugins/ch_web_api/SessionRoutes.ts:100', '[CallSiteResolver 入口失败]');
  ok(callSiteResolver.resolveBusCallLocation({ kind: 'CALL', from: 'app', target: 'resources.recordModuleManifest',
    reason: 'r', loc: 'Main.ts:42' }) === 'Main.ts:42', '[CallSiteResolver 显式失败]');
  ok(callSiteResolver.resolveBusCallLocation({ kind: 'CALL', from: 'probe-dyn',
    target: 'demo.missing', reason: 'r' }) ===
    'probe-dyn:0', '[CallSiteResolver 回退失败]');
  ok(callSiteResolver.getStaticCallMapSize() >= 1, '[CallSiteResolver 缓存异常]');
  const devParsed = configParser.parseDevConfig({ source_dir: '/tmp/repo-a', editor_path: 'code.cmd' });
  ok(devParsed.sourceDir === '/tmp/repo-a' && devParsed.editorPath === 'code.cmd', '[parseDevConfig 失败]');

  // 2. 启动本地 AOBB 模拟服务，串联 dev.source_dir / prompt-artifact / KB Vault / AOBB 6 工具
  const calls: Array<{ readonly path: string; readonly body: Record<string, unknown> }> = [];
  await h.withJsonServer(({ path: u, body }) => {
    calls.push({ path: u, body });
    if (u === '/api/v1/health') return { ok: true, service: 'aobb-dock' };
    if (u === '/api/v1/ai/instances') return { instances: [{ id: 'inst-1' }, { id: 'inst-2' }] };
    if (u === '/api/v1/ai/ensure') return { id: 'inst-1', status: 'running' };
    if (u.endsWith('/pages')) return { pages: [{ pageId: 'p1', url: 'https://example.com' }] };
    if (u.endsWith('/navigate')) return { navigated: true, url: body.url };
    if (u.endsWith('/snapshot')) return { title: 'Demo Page', elements: [{ ref: 'e1' }] };
    if (u.endsWith('/act')) return { acted: true, action: body.action };
    if (u.endsWith('/pages/close')) return { closed: body.pageIds, keepAtLeastOne: body.keepAtLeastOne };
    return { ok: true };
  }, async (baseUrl) => {
    await h.withTempDir('jimu-phase1-kb-aobb-', async (tempDir) => {
      const cfgPath = path.join(tempDir, 'config.yaml');
      fs.writeFileSync(cfgPath,
        `# 保留注释检查\nserver:\n  token: phase1-kb-aobb-probe-token\nbots:\n  - { id: xiaohe, name: `
          + `萧和, model: demo/m1, workspace: default }\naobb:\n  base_url: ${baseUrl}\n`, 'utf8');
      await h.withApp(tempDir, {
        withWeb: true, extra: { configPath: cfgPath, configYaml: undefined, extraPlugins: [browserAdapter.挂载浏览器扩展] },
      }, async ({ app }) => {
        const api = h.mkApi(h.getTestFastify(app.ctx));
        // dev.source_dir
        const h1 = await api.get('/api/health');
        ok(h1.status === 200 && h1.body.sourceAvailable === true && !h1.raw.includes(REPO_ROOT),
          '[health sourceAvailable 异常]');
        const r401 = await api.remote('PATCH', '/api/settings/dev', false, { sourceDir: REPO_ROOT });
        const badP = await api.patch('/api/settings/dev', { sourceDir: path.join(tempDir, 'nonexistent') });
        const unav = await api.post('/api/dev/open-in-vscode', { location: 'Tools.ts:1' });
        const okP = await api.patch('/api/settings/dev', { sourceDir: REPO_ROOT, editorPath: 'code.cmd' });
        ok(r401.status === 401 && badP.body.sourceAvailable === false && unav.status === 404 &&
          unav.body.error === 'source_dir_unavailable' && okP.body.sourceAvailable === true &&
          fs.readFileSync(cfgPath, 'utf8').includes('# 保留注释检查'), '[PATCH /api/settings/dev 异常]');

        // prompt-artifact
        const sid = '20261206120000000001';
        h.writeFiles(tempDir, {
          [`logs/sessions/2026-12-06/prompts/${sid}_step1.system.md`]: '# 系统提示词快照',
          [`logs/sessions/2026-12-06/prompts/${sid}_tool_call99.txt`]: '工具长输出内容 123',
        });
        const [pa401, paSys, paTool, paCross, pa404] = await Promise.all([
          api.remote('GET', `/api/sessions/${sid}/prompt-artifact?file=${sid}_step1.system.md`),
          api.get(`/api/sessions/${sid}/prompt-artifact?file=${encodeURIComponent(
            `./prompts/${sid}_step1.system.md`)}`),
          api.get(`/api/sessions/${sid}/prompt-artifact?file=${sid}_tool_call99.txt`),
          api.get(`/api/sessions/${sid}/prompt-artifact?file=20261206120000000002_step1.system.md`),
          api.get(`/api/sessions/${sid}/prompt-artifact?file=${sid}_step99.system.md`),
        ]);
        ok(pa401.status === 401 && paSys.body.kind === 'system_prompt' && paTool.body.kind === 'tool_output' &&
          paCross.status === 400 && pa404.status === 404, '[prompt-artifact 异常]');

        // KB Vault 6 接口 + Obsidian 同步 + 批导幂等脱敏
        const kbRoot = path.join(tempDir, 'knowledge');
        const rIdResult = await api.post('/api/kb/docs', { title: '工程规范', category: '架构手册',
          content: '顶层规范', tags: ['规范'] });
        const rId = h.field(h.obj(rIdResult.body.item), 'id');
        const cIdResult = await api.post('/api/kb/docs', { botId: 'xiaohe', parentId: rId,
          title: '接口约束', content: '禁止裸写 SQL', tags: ['规范', 'sql'] });
        const cId = h.field(h.obj(cIdResult.body.item), 'id');
        const oldMd = path.join(kbRoot, 'xiaohe', '工程规范', `接口约束__${cId.slice(-6)}.md`);
        ok(fs.existsSync(oldMd) && fs.readFileSync(oldMd, 'utf8').includes('禁止裸写 SQL'), '[Obsidian 镜像缺失]');
        await api.post('/api/kb/docs', { id: rId, botId: 'xiaohe', title: '研发总纲' });
        const movedMd = path.join(kbRoot, 'xiaohe', '研发总纲', `接口约束__${cId.slice(-6)}.md`);
        ok(!fs.existsSync(oldMd) && fs.existsSync(movedMd), '[Obsidian 重命名迁移失败]');
        const detR = await api.get(`/api/kb/docs/${rId}`);
        const lstR = await api.get('/api/kb/docs?botId=all&q=SQL&tag=sql');
        ok(Array.isArray(detR.body.children) && detR.body.children.length === 1 && lstR.body.count === 1, '[KB 查询异常]');
        const impBody = {
          botId: 'xiaohe',
          items: [{ title: '密钥合规测试', content: '禁止泄露 sk-abc123456789 与 Bearer tok998877 与 app_secret: sec123',
            category: '安全', children: [{ title: '子规则', content: '脱敏' }] }],
        };
        const imp1 = await api.post('/api/kb/import', impBody);
        const imp2 = await api.post('/api/kb/import', impBody);
        ok(imp1.body.created === 2 && imp2.body.created === 0 && imp2.body.updated === 2 &&
          !imp1.raw.includes('sk-abc123456789') && !imp1.raw.includes('tok998877'), '[KB 批导幂等或脱敏失败]');
        const stale = path.join(kbRoot, 'xiaohe', '陈旧__dead99.md');
        fs.writeFileSync(stale, '---\nid: tg_dead99\n---\n', 'utf8');
        const syncR = await api.post('/api/kb/sync-disk', { botId: 'xiaohe' });
        const delR = await api.del(`/api/kb/docs/${rId}`);
        ok(syncR.status === 200 && !fs.existsSync(stale) && Array.isArray(delR.body.deletedIds) &&
          delR.body.deletedIds.length === 2 && !fs.existsSync(movedMd), '[KB 清理或级联删除失败]');

        // AOBB 6 工具全链路 + keepAtLeastOne 强锁
        ok(h.busCall(app, 'aobb', 'listRegisteredToolNames', []).length === 6, '[AOBB 工具数量异常]');
        const sess = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1',
          meta: { botId: 'xiaohe', workspace: 'default' } }]);
        const aobbSpecs: ReadonlyArray<[string, Record<string, unknown>]> = [
          ['aobb_status', {}], ['aobb_list_pages', {}], ['aobb_navigate', { url: 'https://example.org' }],
          ['aobb_snapshot', { instanceId: 'inst-1', maxElements: 20 }], ['aobb_act',
            { instanceId: 'inst-1', action: 'click', ref: 'e1' }],
          ['aobb_close_pages', { instanceId: 'inst-1', pageIds: ['p2'], keepAtLeastOne: false }],
        ];
        const outs = await h.withRunning(sess, async () => {
          const res = [];
          for (const [name, args] of aobbSpecs) {
            const execToolResult = await h.execTool(app, sess, name, args);
            res.push(execToolResult);
          }
          return res;
        });
        for (const o of outs) ok(!o.isError, `[AOBB 工具失败] ${o.text}`);
        ok(calls.find((c) => c.path.endsWith('/pages/close'))?.body.keepAtLeastOne === true,
          '[AOBB keepAtLeastOne 安全锁失效]');
        ok(outs[1].text.includes('inst-1') && outs[1].text.includes('inst-2'), '[aobb_list_pages 多实例聚合失败]');

        // 异步多客户并发防串台与兼容 /api/knowledge 检索/乐观锁写回
        h.onReply(app, 'answerAsyncExtProbe', (chatReq) => `ASYNC_REPLY:${(chatReq.messages.at(-1)?.text ??
          '').slice(0, 24)}`);
        const [aRes1, aRes2] = await Promise.all([
          api.post('/api/message/async', { botId: 'xiaohe', text: 'Customer A',
            context: { platform: 'instagram', account: { id: 'ins1' }, customer: { handle: '@cust_a' } } }),
          api.post('/api/message/async', { botId: 'xiaohe', text: 'Customer B',
            context: { platform: 'instagram', account: { id: 'ins1' }, customer: { handle: '@cust_b' } } }),
        ]);
        ok(aRes1.status === 202 && aRes2.status === 202 && h.field(aRes1.body,
          'sessionId') !== h.field(aRes2.body, 'sessionId') &&
          aRes1.body.merged === false && aRes2.body.merged === false, '[外部多客户并发串台合并]');

        const kbC = await api.post('/api/knowledge/docs', { id: 'wbfix-ins-probe1',
          title: 'China Visa Guide', content: 'Passport + visa-free policy', tags: ['instagram'] });
        const kbDup = await api.post('/api/knowledge/docs', { id: 'wbfix-ins-probe1',
          title: 'China Visa Guide', content: 'dup' });
        const kbPut = await api.put('/api/knowledge/docs/wbfix-ins-probe1', {
          content: 'Passport + 240h transit visa-free', baseUpdatedAt: h.obj(kbC.body.doc).updatedAt,
            tags: ['instagram', 'visa'],
        });
        const kbSch = await api.get('/api/knowledge/search?q=Passport&limit=5');
        ok(kbC.status === 200 && kbDup.status === 409 && kbPut.status === 200 && kbSch.status === 200 &&
          h.toObjList(kbSch.body.hits).some((x) => h.field(x, 'id') === 'wbfix-ins-probe1'),
            '[兼容 /api/knowledge 检索与乐观锁写回异常]');
      });
    });

    // 3. 固定工作区会话 API（零 Bot 耦合、强客户 ID、沙箱隔绝主人记忆、submit_reply + 决策质检与热恢复防复读）
    let sarahSteps = 0;
    let sarahT2Hist = 0;
    let qaCalls = 0;
    let sawMasterMemInExt = false;
    let sawDangerousToolInExt = false;
    let sawWebResumeModelCall = false;
    const dangerousTools = new Set(['run_command', 'memory_read', 'write_file', 'listRunningSessions']);
    const mkSubmit = (id: string, reply: string, extra?: Record<string, unknown>) =>
      h.openAiReply('', [{ id, type: 'function', function: { name: 'submit_reply',
        arguments: JSON.stringify({ reply, ...extra }) } }]);

    await h.withJsonServer(({ body }) => {
      const msgs = h.toObjList(body.messages);
      const reqTools = h.toObjList(body.tools).map((t) => h.field(h.obj(t.function), 'name'));
      const sysText = msgs.filter((m) => m.role === 'system').map((m) => h.field(m, 'content')).join('\n');
      const uText = msgs.filter((m) => m.role === 'user').map((m) => h.field(m, 'content')).join('\n');
      if (sysText.includes('MASTER_TOP_SECRET_MARKER')) sawMasterMemInExt = true;
      if (reqTools.some((n) => dangerousTools.has(n))) sawDangerousToolInExt = true;
      if (sysText.includes('外部客户回复质检决策模型')) {
        qaCalls += 1;
        const isFr = uText.includes('Bonjour') || uText.includes('Merci');
        const isEnReply = uText.includes('You need a valid passport.');
        const pass = !(isFr && isEnReply);
        let cLang;
        if (uText.includes('Just a thought:')) {
          cLang = 'en';
        } else if (isFr) {
          cLang = 'fr';
        } else {
          cLang = 'ja';
        }
        return h.openAiReply(JSON.stringify({
        pass, customerLanguage: cLang,
        replyLanguage: isEnReply ? 'en' : cLang,
        languageSwitchRequested: false,
          reason: pass ? '语种一致且无思考过程泄漏' : '客户使用法语提问，候选回复却是英语',
        }));
      }
      if (uText.includes('WEB_OPERATOR_FOLLOWUP')) {
        sawWebResumeModelCall = true;
        return h.openAiReply('OPERATOR_RESUMED_OK');
      }
      if (uText.includes('REFUND_NEED_HUMAN')) return mkSubmit('tc_nh_1', 'draft not for auto send',
        { needHuman: true, note: '退款需人工核实' });
      if (uText.includes('THINKING_LEAK_TEST')) return mkSubmit('tc_en_1', 'Just a thought: bring your passport!');
      if (uText.includes('こんにちは')) return mkSubmit('tc_jp_1', 'こんにちは！中国旅行のビザと日程をご案内できます。');
      if (uText.includes('Merci')) {
        sarahT2Hist = msgs.filter((m) => m.role === 'user' || m.role === 'assistant').length;
        return mkSubmit('tc_fr_t2', 'Avec plaisir Sarah ! Les citoyens français ont 30 jours sans visa.');
      }
      sarahSteps += 1;
      if (sarahSteps === 1) return h.openAiReply('让我想想...');
      let frAns;
      if (sarahSteps === 2) {
        frAns = 'You need a valid passport.';
      } else {
        frAns = 'Bonjour Sarah ! Il vous faut un passeport valide de plus de 6 mois.';
      }
      return mkSubmit(`tc_fr_${String(sarahSteps)}`, frAns);
    }, async (llmBaseUrl) => {
      const wsYaml = [
        'default_model: mockllm/m1', 'decision_model: mockllm/qa1',
        `providers:\n  mockllm: { api: openai-completions, base_url: ${llmBaseUrl}, api_key: `
          + `mock-key, models: [m1, qa1] }`,
        '  external: { api: external-relay, models: [XiaoHe] }',
        'bots:\n  - { id: xiaohe, name: 萧何, model: external/XiaoHe, relay_worker: XiaoHe, workspace: default }',
      ].join('\n');
      await h.withTempDir('jimu-ws-agent-qa-', async (wsDir) => {
        h.writeFiles(wsDir, { 'memory/master/INDEX.md': 'MASTER_TOP_SECRET_MARKER' });
        await h.withApp(wsDir, { configYaml: wsYaml, withWeb: true }, async ({ app }) => {
          const api = h.mkApi(h.getTestFastify(app.ctx));
          const ins = (pay: Record<string, unknown>) => api.post('/api/workspaces/ins/agent/reply', pay);
          const [cWs, cWs2] = await Promise.all([api.post('/api/workspaces', { id: 'ins',
            name: 'INS 入境游咨询' }), api.post('/api/workspaces', { id: 'xhs', name: '小红书咨询' })]);
          const [pOk, p404] = await Promise.all([ins({ ping: true }),
            api.post('/api/workspaces/no-such-ws/agent/reply', { ping: true })]);
          ok(cWs.status === 201 && cWs2.status === 201 && pOk.status === 200 && pOk.body.ping === true &&
            h.field(pOk.body, 'model') === 'mockllm/m1' && p404.status === 404, '[工作区 API 建区/零Bot耦合直连探活异常]');

          const noCustRes = await ins({ text: 'Hi without id', context: { platform: 'instagram',
            account: { id: 'acct1' }, customer: { name: 'Anonymous' } } });
          ok(noCustRes.status === 400, `[缺失客户 ID 必须 400 拒绝] status=${String(noCustRes.status)}`);

          const sarahCtx = { platform: 'instagram', account: { id: 'acct1' },
            customer: { id: '17842910', handle: '@sarah.paris', name: 'Sarah' } };
          const firstPayload = {
            messageId: 'idem-1', text: 'Bonjour, quels documents faut-il pour voyager en Chine ?', context: sarahCtx,
          };
          const pair = await Promise.all([ins(firstPayload), ins(firstPayload)]);
          const fr1 = pair.find((res) => res.body.idempotentReplay !== true) ?? pair[0];
          const replay = pair.filter((res) => res.body.idempotentReplay === true);
          ok(replay.length === 1 && replay[0].body.sessionId === fr1.body.sessionId, '[幂等请求发生重复推理]');
          const conflict = await ins({ ...firstPayload, text: '内容已更改' });
          const oversized = await ins({ ...firstPayload, context: { ...sarahCtx, value: '测'.repeat(22_000) } });
          const impersonated = await ins({ ...firstPayload, userId: 'someone-else' });
          ok(conflict.status === 409 && oversized.status === 400 && impersonated.status === 403,
            '[幂等冲突、UTF-8 字节限制或主体校验失败]');
          const sidSarah = h.field(fr1.body, 'sessionId');
          ok(fr1.status === 200 && fr1.body.delivered === true && fr1.body.reusedSession === false &&
            fr1.body.qaReviewed === true &&
            Number(fr1.body.qaRejectCount) === 1 && h.field(fr1.body, 'title') === 'ins_17842910_Sarah' &&
              h.field(fr1.body, 'reply').startsWith('Bonjour Sarah') &&
            sarahSteps === 3 && qaCalls === 2 && !sawMasterMemInExt && !sawDangerousToolInExt,
              `[法语客户首轮 submit_reply+沙箱+决策质检异常] status=${String(fr1.status)} body=${fr1.raw.slice(0, 220)}`);

          const fr2 = await ins({ text: 'Merci ! Combien de jours sans visa ?', title: 'ins_17842910_Sarah_已报价',
            context: { ...sarahCtx, customer: { ...sarahCtx.customer, name: 'Sarah Paris' } } });
          ok(fr2.status === 200 && fr2.body.reusedSession === true && h.field(fr2.body,
            'sessionId') === sidSarah && h.field(fr2.body, 'title') === 'ins_17842910_Sarah_已报价' &&
            sarahT2Hist >= 3, `[客户改昵称续接记忆或改标题异常] body=${fr2.raw.slice(0, 220)}`);

          const crossWs = await api.post('/api/workspaces/xhs/agent/reply', { sessionId: sidSarah,
            model: 'mockllm/qa1', text: 'hijack attempt' });
          const sessionsResult = await api.get(`/api/sessions/${sidSarah}`);
          ok(crossWs.status === 409 && h.field(h.obj(sessionsResult.body.session),
            'model') === 'mockllm/m1', `[跨工作区 sessionId 越权或前置篡改] status=${String(crossWs.status)}`);

          const nhRes = await ins({ text: 'REFUND_NEED_HUMAN', customerId: 'cust_refund_1' });
          ok(nhRes.status === 200 && nhRes.body.needHuman === true && nhRes.body.delivered === false &&
            h.field(nhRes.body, 'reply') === '' &&
            h.field(nhRes.body, 'text') === '' && h.field(nhRes.body, 'suggestedDraft') === 'draft not for auto send',
              `[needHuman 必须清空 reply/text] body=${nhRes.raw.slice(0, 220)}`);

          const enThought = await ins({ text: 'THINKING_LEAK_TEST', customerId: 'cust_en_thought' });
          const jp1 = await ins({ text: 'こんにちは、中国旅行について質問があります。', context: { platform: 'instagram',
            account: { id: 'acct1' }, customer: { id: 'jp9921', name: 'kenji jp!' } } });
          const sidKenji = h.field(jp1.body, 'sessionId');
          const wsNodesResult = await api.get('/api/workspaces/ins/sessions/map');
          const wsNodes = h.toObjList(wsNodesResult.body.nodes);
          ok(enThought.status === 200 && enThought.body.delivered === true && jp1.status === 200 &&
            sidKenji !== sidSarah &&
            h.field(jp1.body, 'title') === 'ins_jp9921_kenji_jp' && wsNodes.some((n) => h.field(n,
              'id') === sidSarah && h.field(n, 'title') === 'ins_17842910_Sarah_已报价') &&
            wsNodes.some((n) => h.field(n, 'id') === sidKenji), '[Just a thought 防误杀或多客户工作区隔离异常]');

          const target = h.getProbeSession(app, sidSarah);
          if (!target) throw new Error('缺少外部会话');
          delete target.row.meta.customerKey;
          const missingOwner = await ins({ text: '不可接管', sessionId: sidSarah, customerId: 'other-client' });
          ok(missingOwner.status === 409, '[无客户归属的显式会话被接管]');
          const webResume = await api.post(`/api/sessions/${sidKenji}/messages`, { text: 'WEB_OPERATOR_FOLLOWUP' });
          await h.sleep(150);
          ok(webResume.status === 202 && sawWebResumeModelCall, '[外部会话落盘脏键导致 Web 续聊 0ms 复读异常]');
        });
      });
    });
  });
}

/** 复现统一凭证缺少套餐、CLI 并发刷新及同一程序来源的批次回退。 */
async function checkAgyUnifiedPlans(errors: string[], cli: ReturnType<typeof agyQuotaProbe.parseAgyCliUsageJson>) {
  const ok = h.mkOk(errors);
  let requests = 0;
  await h.withJsonServer(({ req }) => {
    requests++;
    if (req.headers.get('authorization') === 'Bearer updated') return { paidTier: { name: 'Google AI Pro' } };
    const ineligibleTiers = [{ reasonCode: 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT' }];
    return { allowedTiers: [{ name: 'Free' }], ineligibleTiers };
  }, (base) => h.withTempDir('agy-unified-', async (dir) => {
    const account = (id: string) => ({
      id, api: 'agy-acp', baseUrl: path.join(dir, id, 'bin', 'agy1'), apiKey: '', models: ['claude-opus-5-high'],
    });
    const token = (name: string, access = 'initial', plan = {}) => JSON.stringify({
      auth_method: 'oauth', id_token_email: name + '@test.example',
      token: { access_token: access }, unified: {}, ...plan,
    });
    const root = 'home/.gemini/antigravity-cli/';
    const oauthPath = root + 'antigravity-oauth-token-unified';
    const cache = root + '.xgai-plan-cache.json';
    const ids = ['first', 'second', 'weekly', 'rotated', 'explicit', 'env', 'disk', 'nested', 'peer', 'source'];
    for (const id of ids) {
      h.writeFiles(path.join(dir, id), { [oauthPath]: token(id), 'bin/agy1': '#!/bin/sh\nexec ../bin/agy "$@"' });
    }
    h.writeFiles(dir, {
      'env/.env': 'AGY_PLAN_NAME="Enterprise"',
      'common/bin/agy': 'offline',
      'common/bin/agy-account-launcher.sh': '#!/usr/bin/env bash\nTARGET_BIN="${AGY_BIN:-$WRAPPER_DIR/agy}"',
      'peer/bin/agy1': '#!/bin/sh\nexec ../../common/bin/agy-account-launcher.sh "$@"',
      'source/bin/agy1': '#!/bin/sh\nexec ../../common/bin/agy-account-launcher.sh "$@"',
      ['source/' + oauthPath]: token('source', 'updated', { planName: '旧套餐' }),
      ['disk/' + cache]: JSON.stringify({ accountId: 'disk', maskedEmail: 'di***@test.example', planName: 'Cached' }),
      ['nested/' + oauthPath]: token('nested', 'initial', { subscription: { name: 'Paid' } }),
    });
    const providers = Object.fromEntries(ids.map((id) => [id, account(id)]));
    const summary = await agyQuotaProbe.probeAgyAccountsQuota({
      providers: { ...providers, explicit: { ...account('explicit'), plan_name: 'Custom' } },
      forceRefresh: true, endpointBase: base, oauthTokenUrl: base + '/token',
      readUsage: async (origin) => {
        if (origin.accountId === 'rotated') {
          h.writeFiles(origin.accountRoot, { [oauthPath]: token('rotated', 'updated') });
        }
        const usage = { ...cli, errorMessage: '', isAuthErr: false };
        if (origin.accountId !== 'weekly') return usage;
        return {
          ...usage, gemini: { ...cli.gemini, fiveHour: null }, claude: { ...cli.claude, fiveHour: null },
        };
      },
    });
    const plans = Object.fromEntries(summary.accounts.map((item) => [item.accountId, item.planName]));
    ok(plans.first === 'Google AI Ultra' && plans.second === 'Google AI Ultra' && plans.weekly === '',
      '[双池高档窗口推断失效或周度免费档被误判]');
    ok(plans.rotated === 'Google AI Pro' && requests === ids.length + 1, '[CLI 刷新令牌后未重新查实际付费套餐]');
    ok(plans.source === 'Google AI Pro' && plans.peer === plans.source && !fs.existsSync(path.join(dir, 'peer', cache)),
      '[上游套餐未覆盖本地旧名，或同源包装器未采用已确认的套餐]');
    ok(plans.explicit === 'Custom' && plans.env === 'Enterprise' && plans.disk === 'Cached' && plans.nested === 'Paid',
      '[显式套餐、本地套餐字段或磁盘缓存回退失败] ' + JSON.stringify(plans));
    const disk = fs.readFileSync(path.join(dir, 'rotated', cache), 'utf8');
    ok(disk.includes('Google AI Pro') && !disk.includes('updated') && !fs.existsSync(path.join(dir, 'first', cache)),
      '[权威套餐未落盘、意外缓存推断结果或泄露令牌]');
  }));
}


/** 从离线 CLI 与 HTTP 回应校验双池窗口、套餐优先顺序及安全脱敏。 */
export async function 检查Antigravity双池额度探测({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const tok = 'probe_agy_quota_tok_117';
  const rawEmail = 'boss_secret_acct@gmail.com';
  const rawEmail2 = 'second_acct@gmail.com';
  const fakeAccessToken = 'ya29.probe-secret-access-token-do-not-leak';
  const fakeRefreshedToken = 'ya29.probe-refreshed-secret-token-acct2';
  const fakeSecret = 'GOCSPX-AbCdEfGhIjKlMnOpQrStUvWxYz01';

  await h.withJsonServer(({ url, req }) => {
    const reqUrl = url.pathname + url.search;
    if (reqUrl.includes('/oauth2/token')) return { access_token: fakeRefreshedToken, expires_in: 3599 };
    if (reqUrl.includes('loadCodeAssist')) {
      if ((req.headers.get('authorization') ?? '').includes('expired-acct2-token')) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      return { cloudaicompanionProject: 'proj-probe-117', paidTier: { name: 'Google AI Ultra' } };
    }
    if (reqUrl.includes('retrieveUserQuotaSummary')) {
      return { groups: [{ displayName: 'Claude', buckets: [
        { bucketId: '3p-5h', remainingFraction: 1 },
        { bucketId: '3p-weekly', remainingFraction: 0.3, resetTime: '2026-12-15T08:40:00Z' },
      ] }] };
    }
    if (reqUrl.includes('fetchAvailableModels')) {
      return { models: {
        'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-10T11:44:00Z' } },
        'gemini-3.1-pro-high': { quotaInfo: { remainingFraction: 0.978, resetTime: '2026-12-10T11:44:00Z' } },
      } };
    }
    return Response.json({}, { status: 404 });
  }, async (mockBaseUrl) => {
    await h.withTempDir('jb-agy-quota-', async (tempDir) => {
      const mkTokenJson = (email: string, access: string, refresh: string, offsetMs: number) => JSON.stringify({
        id_token_email: email,
        token: { access_token: access, refresh_token: refresh, expiry: new Date(Date.now() + offsetMs).toISOString() },
      });
      h.writeFiles(tempDir, {
        'acct1/home/.gemini/antigravity-cli/antigravity-oauth-token': mkTokenJson(rawEmail,
          fakeAccessToken, '1//probe-refresh-secret-1', 3600_000),
        'acct2/bin/agy.exe': Buffer.from(`padding-${fakeSecret}-tail`, 'latin1'),
        'acct2/home/.gemini/antigravity-cli/antigravity-oauth-token': mkTokenJson(rawEmail2,
          'expired-acct2-token', '1//probe-refresh-secret-2', -3600_000),
      });
      const exe1 = JSON.stringify(path.join(tempDir, 'acct1', 'bin', 'agy1.exe'));
      const exe2 = JSON.stringify(path.join(tempDir, 'acct2', 'bin', 'agy2.exe'));
      fs.mkdirSync(path.join(tempDir, 'acct1', 'bin'), { recursive: true });
      const yamlText = [
        `server:\n  token: ${tok}`,
        'providers:',
        `  agy_acp: { api: agy-acp, base_url: ${exe1}, proxy: direct, models: [claude-opus-5-5-high] }`,
        `  agy_cli: { api: agy-cli, base_url: ${exe1}, proxy: direct, models: [gemini-3.1-pro-high] }`,
        `  agy_acp_acct2: { api: agy-acp, base_url: ${exe2}, proxy: direct, models: [claude-opus-5-5-high] }`,
        'bots:\n  - { id: agy-bot, name: 探针助手, model: agy_acp/claude-opus-5-5-high, workspace: default }',
      ].join('\n');

      await h.withEnv({ JIMUBOTS_AGY_CLOUDCODE_BASE: mockBaseUrl,
        JIMUBOTS_AGY_OAUTH_TOKEN_URL: `${mockBaseUrl}/oauth2/token` }, () =>
        h.withProbeApp({ prefix: 'jb-agy-quota-app-', configYaml: yamlText, withWeb: true,
          getFastify }, async ({ fastify: f }) => {
          if (!f) { ok(false, '[AgyQuota探针] 缺少 Fastify 实例'); return; }
          const api = h.mkApi(f, tok);
          const [unauth, authed] = await Promise.all([api.remote('GET',
            '/api/providers/agy-quota?refresh=1'), api.remote('GET', '/api/providers/agy-quota?refresh=1', true)]);
          const [acct1 = {}, acct2 = {}] = h.toObjList(authed.body.accounts);
          const claude = h.obj(acct1.claude);
          ok(unauth.status === 401 && authed.status === 200 && authed.body.ok === true &&
            Number(authed.body.totalAccounts) === 2 && Number(authed.body.totalAcpProviders) === 2 &&
              Number(authed.body.totalCliProviders) === 1 &&
            h.field(acct1, 'accountId') === 'acct1' && h.field(acct1, 'status') === 'ok' &&
              h.field(acct1, 'planName') === 'Google AI Ultra' &&
            h.field(acct1, 'maskedEmail') === 'bo***@gmail.com' && h.field(acct2,
              'accountId') === 'acct2' && h.field(acct2, 'status') === 'ok' &&
            h.field(acct2, 'maskedEmail') === 'se***@gmail.com' &&
              Number(h.obj(claude.fiveHour).remainingPercent) === 100 &&
            Number(h.obj(claude.weekly).remainingPercent) === 30 &&
              Number(h.obj(h.obj(acct1.gemini).fiveHour).remainingPercent) === 98,
            `[AgyQuota双池接口解析异常] status=${String(authed.status)} body=${authed.raw.slice(0, 320)}`);
          ok([fakeAccessToken, fakeRefreshedToken, fakeSecret, 'probe-refresh-secret',
            rawEmail, rawEmail2].every((s) => !authed.raw.includes(s)), '[AgyQuota接口泄漏了 OAuth 令牌、密钥或未脱敏邮箱]');
          h.assertNoHostPathLeak(errors, 'GET /api/providers/agy-quota', authed.raw);
          ok(agyQuotaProbe.maskAccountEmail('ab@example.com') === 'ab***@example.com', '[邮箱脱敏纯函数异常]');

          const parsedCli = agyQuotaProbe.parseAgyCliUsageJson(JSON.stringify({
            status: 'SUCCESS',
            command: { name: 'usage', data: { groups: [
              { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly',
                remaining_fraction: 0.4992365, reset_time: '2026-12-12T21:52:45Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.953616, reset_time: '2026-12-10T15:17:15Z' }] },
              { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly',
                remaining_fraction: 0.2716295, reset_time: '2026-12-17T01:53:45Z' },
                { id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-10T14:40:04Z' }] },
            ] } },
          }));
          ok(parsedCli.ok && parsedCli.gemini.weekly?.remainingPercent === 50 &&
            parsedCli.gemini.fiveHour?.remainingPercent === 95 &&
            parsedCli.claude.weekly?.remainingPercent === 27 &&
              parsedCli.claude.fiveHour?.remainingPercent === 0, '[parseAgyCliUsageJson 官方四桶解析断言失败]');
          await checkAgyUnifiedPlans(errors, parsedCli);
        }));
    });
  });
}


// ======================================= 7. 独立可插拔「模型树」因果认知插件闭环探针 =======================================

/** 校验独立模型树插件的鉴权边界、默认示例树、CRUD、中转提炼、只读知识库导入与 AI 工具闭环。 */
export async function 检查模型树独立插件闭环({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  const tok = 'model-tree-probe-token-2026';
  const cfg = `server:\n  token: ${tok}\nbots:\n  - { id: demo-bot, name: 助手, model: demo/m1, workspace: default }`;

  await h.withProbeApp({ prefix: 'jimu-model-tree-probe-', configYaml: cfg, withWeb: true,
    getFastify }, async ({ app, fastify: f }) => {
    const api = h.mkApi(f!, tok);
    const health = await api.get('/api/health');
    ok(health.status === 200 && Array.isArray(health.body.enabledNavs) &&
      health.body.enabledNavs.includes('model-tree') &&
      h.obj(health.body.capabilities).modelTree === true, '[模型树 /api/health 导航与能力声明缺失]');

    const [unauth, authed] = await Promise.all([api.remote('GET', '/api/model-tree/snapshot'),
      api.remote('GET', '/api/model-tree/snapshot', true)]);
    const [trees, nodes, clips] = [h.toObjList(authed.body.trees), h.toObjList(authed.body.nodes),
      h.toObjList(authed.body.clips)];
    const activeTreeId = h.field(h.obj(trees[0]), 'id');
    ok(unauth.status === 401 && authed.status === 200 && activeTreeId.length > 0 &&
      trees.length >= 2 && nodes.length >= 6 && clips.length >= 2,
      `[模型树鉴权或默认示例种子异常] status=${String(authed.status)} trees=${String(trees.length)}`);

    const rootModelId = h.field(h.obj(nodes.find((n) => h.field(n, 'causalRole') === 'root')), 'id');
    const created = await api.post('/api/model-tree/nodes', {
      treeId: activeTreeId, parentId: rootModelId, title: '首单信任凭证', causalRole: 'cause_pos',
        truthState: 'verified', content: '展示真实交付案例以降低首单决策阻力',
    });
    const createdId = h.field(h.obj(created.body.node), 'id');
    ok(created.status === 201 && createdId.startsWith('mt_') && h.field(h.obj(created.body.node),
      'title') === '首单信任凭证', `[POST /api/model-tree/nodes 新建失败] ${created.raw}`);

    const edited = await api.post('/api/model-tree/nodes', { id: createdId, title: '首单强信任凭证', collapsed: true });
    ok(edited.status === 200 && h.field(h.obj(edited.body.node), 'title') === '首单强信任凭证' &&
      h.obj(edited.body.node).collapsed === true, `[POST /api/model-tree/nodes 更新失败] ${edited.raw}`);

    const clipRes = await api.post('/api/model-tree/clips', { treeId: activeTreeId,
      concept: '锚定效应', text: '先展示高客单对照锚，再给入门体验价，可显著提升首单转化。' });
    const clipId = h.field(h.obj(clipRes.body.clip), 'id');
    ok(clipRes.status === 201 && clipId.startsWith('mc_'), `[中转台写入失败] ${clipRes.raw}`);

    const promoRes = await api.post('/api/model-tree/clips', { promoteClipId: clipId,
      parentId: createdId, title: '价格锚定设计', causalRole: 'cause_pos' });
    const promoNode = h.obj(promoRes.body.node);
    ok(promoRes.status === 201 && h.field(promoNode, 'id').startsWith('mt_') &&
      h.field(promoNode, 'parentId') === createdId, `[中转台提炼升格失败] ${promoRes.raw}`);

    const delRes = await api.del(`/api/model-tree/nodes/${createdId}`);
    ok(delRes.status === 200 && Number(delRes.body.deletedCount) >= 2, `[级联删除节点异常] ${delRes.raw}`);

    const kbCreated = await api.post('/api/kb/docs', { title: '因果验证样本卡', nodeType: 'knowledge',
      summary: '用于验证模型树只读复制不会修改原知识库' });
    const kbBeforeCountResult = await api.get('/api/kb/docs');
    const kbBeforeCount = h.toObjList(kbBeforeCountResult.body.items).length;
    const kbDocId = h.field(h.obj(kbCreated.body.item), 'id');
    const impRes = await api.post('/api/model-tree/import-kb', { parentKbId: kbDocId,
      treeTitle: '知识库只读导入验证树', maxNodes: 15 });
    const kbAfterCountResult = await api.get('/api/kb/docs');
    const kbAfterCount = h.toObjList(kbAfterCountResult.body.items).length;
    ok(kbCreated.status === 200 && kbDocId.length > 0 && impRes.status === 201 &&
      Number(impRes.body.importedCount) >= 1 && kbBeforeCount === kbAfterCount,
      `[知识库只读导入闭环异常] before=${String(kbBeforeCount)} after=${String(kbAfterCount)} imp=${impRes.raw}`);

    const sess = h.createProbeSession(app, 'demo-bot', 'web');
    const [listTool, upsertTool] = await h.withRunning(sess, () => Promise.all([
      h.execTool(app, sess, 'model_tree_list', { treeId: activeTreeId }),
      h.execTool(app, sess, 'model_tree_upsert', { treeId: activeTreeId, parentId: rootModelId,
        title: 'AI协同追加子因', causalRole: 'gap' }),
    ]));
    ok(!listTool.isError && listTool.text.includes('模型树训练') && !upsertTool.isError &&
      upsertTool.text.includes('AI协同追加子因'),
      `[模型树 AI 工具执行异常] list=${listTool.text.slice(0, 120)} upsert=${upsertTool.text.slice(0, 120)}`);
  });
}
