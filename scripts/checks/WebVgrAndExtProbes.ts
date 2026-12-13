/**
 * 积木 AI 手机版托管/Serve 入口、附件托管、VGR 公网网关、思考强度/可读审计文档及 KB Vault/AOBB 探针套件：
 * 1. 验证桌面/手机版静态资源防目录穿越、`/api/programs` 伴生探活与 `Serve.js` 参数/主机绑定；
 * 2. 验证附件上传/下载/SVG 防脚本/413/鉴权/删除、VGR 网关独立鉴权隔离与只读 SQLite 降级；
 * 3. 验证全档位 `thinkingEffort` 透传与 400 降级、可读审计文档外置与阶段一扩展能力（KB Vault + AOBB）；
 * 4. 核心导出：`检查手机版托管与Serve入口`、`检查附件托管闭环`、`检查Vgr网关与界面闭环`、`检查思考强度与可读审计文档`、`检查阶段一扩展能力`。
 * 上游调用方：`CheckSuiteRegistry.ts`；下游依赖：`ProbeHarness.ts`、`CoreRuntimeProbes.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as zlib from 'node:zlib';
import * as sqlite from 'bun:sqlite';
import * as fastifyPkg from 'fastify';
import type * as fastify from 'fastify';
import * as browserAdapter from '../../extensions/aobb/Index.ts';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
import * as harnessPrompt from '../../src/plugins/bots/HarnessPrompt.ts';
import * as httpTrace from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as staticServe from '../../src/plugins/ch_web_api/StaticServe.ts';
import * as serveEntry from '../../src/Serve.js';
import * as callSiteResolver from '../../src/trace/CallSiteResolver.ts';
import type { ThinkingEffort } from '../../src/types/Types.ts';
import * as agyQuotaProbe from '../../src/utils/AgyQuotaProbe.ts';
import * as configParser from '../../src/utils/ConfigUtils.ts';
import * as docTextUtils from '../../src/utils/DocTextUtils.ts';
import * as coreProbes from './CoreRuntimeProbes.ts';
import * as h from './ProbeHarness.ts';

//==========================================================
//  1. 路径常量与手机版托管 / Serve 入口探针
//==========================================================

/** 仓库根目录绝对路径（用于 dev.source_dir 探针与零路径泄漏核对）。 */
const REPO_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../..');
/** 业务源码 `src/` 目录绝对路径。 */
const SRC_ROOT = path.join(REPO_ROOT, 'src');
/** 站内附件编号 `att_YYYYMMDD_<12位hex>` 校验正则。 */
const ATT_ID_RE = /^att_\d{8}_[a-f0-9]{12}$/u;

/** 串联执行手机版静态托管防穿越、/api/programs 伴生服务与 Serve.js 参数/Host 读取探针。 */
export async function 检查手机版托管与Serve入口(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  // 1. 手机版静态托管、未构建 503 与穿越/符号链接 403
  await h.withTempDir('jimu-mobile-static-', async (tempDir) => {
    const webDir = path.join(tempDir, 'web');
    const mobDir = path.join(tempDir, 'web-mobile');
    const secret = path.join(tempDir, 'secret.txt');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(mobDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body>pc-home</body></html>', 'utf8');
    fs.writeFileSync(path.join(mobDir, 'index.html'),
      '<!doctype html><html><body><div id="mobile-root">mobile-home</div></body></html>', 'utf8');
    fs.writeFileSync(path.join(mobDir, 'assets', 'mobile-app.js'), 'console.log("mobile-ok");', 'utf8');
    fs.writeFileSync(path.join(mobDir, 'assets', 'mobile.css'), 'body{margin:0}', 'utf8');
    fs.writeFileSync(secret, 'TOP_SECRET', 'utf8');
    let symOk = false;
    try {
      fs.symlinkSync(secret, path.join(mobDir, 'assets', 'escape-link.txt'));
      symOk = true;
    } catch {
      /* 忽略权限 */
    }

    const appWith = fastifyPkg.fastify({ logger: false });
    const appWithout = fastifyPkg.fastify({ logger: false });
    try {
      staticServe.挂载前端静态路由({ app: appWith, webDistDir: webDir, mobileWebDistDir: mobDir });
      const rRedir = await appWith.inject({ method: 'GET', url: '/m' });
      const rIdx = await appWith.inject({ method: 'GET', url: '/m/' });
      const rExp = await appWith.inject({ method: 'GET', url: '/m/index.html' });
      const rJs = await appWith.inject({ method: 'GET', url: '/m/assets/mobile-app.js' });
      const rCss = await appWith.inject({ method: 'GET', url: '/m/assets/mobile.css' });
      const r404 = await appWith.inject({ method: 'GET', url: '/m/assets/not-found.js' });
      ok(rRedir.statusCode === 302 && rRedir.headers.location === '/m/', '[手机版重定向失败]');
      ok(rIdx.statusCode === 200 && rIdx.body.includes('mobile-home') && rExp.statusCode === 200, '[手机版入口失败]');
      ok(rJs.statusCode === 200 && rJs.body.includes('mobile-ok') &&
          String(rCss.headers['content-type']).includes('text/css') && r404.statusCode === 404, '[手机版静态资源异常]');
      for (const evil of ['/m/assets/..%2Fsecret.txt', '/m/assets/%2e%2e%2fsecret.txt', '/m/assets/a%00b.js',
        '/m/assets/a%5cb.js']) {
        const b = await appWith.inject({ method: 'GET', url: evil });
        ok(b.statusCode === 403, `[手机版静态越界未拦] ${evil}`);
      }
      if (symOk) {
        const sl = await appWith.inject({ method: 'GET', url: '/m/assets/escape-link.txt' });
        ok(sl.statusCode === 403, '[手机版符号链接逃逸未拦]');
      }
      staticServe.挂载前端静态路由({ app: appWithout, webDistDir: webDir, mobileWebDistDir: undefined });
      const unb = await appWithout.inject({ method: 'GET', url: '/m/' });
      const unbBlk = await appWithout.inject({ method: 'GET', url: '/m/assets/..%2Fsecret.txt' });
      ok(unb.statusCode === 503 && unb.body.includes('npm run build:mobile') && unbBlk.statusCode === 403,
        '[手机版未构建 503/403 异常]');
    } finally {
      await appWith.close();
      await appWithout.close();
    }
  });


  // 2. /api/programs 伴生服务列表 + 鉴权 + 静默轮询
  const tok = 'serve-mobile-probe-token-2026';
  await h.withProbeApp({ prefix: 'jimu-programs-probe-',
      configYaml: `server:\n  token: ${tok}\nbots:\n  - { id: demo-bot, name: 助手, model: demo/m1, workspace: ` +
        `default }`,
      withWeb: true, getFastify, logDir: undefined, extra: { logDir: undefined } }, async ({ app, fastify: f }) => {
      const fInst = f!;
      const loc = await h.req(fInst, 'GET', '/api/programs');
      const progs = h.toObjList(loc.body.programs).map((x) => h.field(h.obj(x), 'name'));
      ok(loc.status === 200 && progs.length === 2 &&
          ['magpie', 'vgr-memory'].every((n) => progs.includes(n)),
            '[GET /api/programs 契约失败]');
      const r401 = await h.req(fInst, 'GET', '/api/programs', undefined, { remoteAddress: '10.20.30.40' });
      const r200 = await h.injectJson(fInst, { method: 'GET', url: '/api/programs', remoteAddress: '10.20.30.40',
        headers: { authorization: `Bearer ${tok}` } });
      ok(r401.status === 401 && r200.status === 200, '[GET /api/programs 鉴权异常]');
      const mBlk = await fInst.inject({ method: 'GET', url: '/m/assets/..%2Fconfig.yaml' });
      ok(mBlk.statusCode === 403, '[集成手机版穿越拦截失败]');
      if (fs.existsSync(app.bus.trace.logFilePath)) {
        ok(!fs.readFileSync(app.bus.trace.logFilePath, 'utf8').includes('/api/programs'), '[轮询静默失效 /api/programs]');
      }
    });


  // 3. parseServeArgs、version 子命令与 runServe 读取 server.host
  const full = serveEntry.parseServeArgs(['serve', '--data', 'customData', '--port', '31086', '--host', '0.0.0.0']);
  const def = serveEntry.parseServeArgs(['serve', '--data', 'dataOnly', '--port', '31087']);
  ok(full.dataDir === 'customData' && full.port === 31086 && full.host === '0.0.0.0' &&
      full.hostExplicit && !full.showVersion, '[parseServeArgs 显式参数失败]');
  ok(def.host === '127.0.0.1' && !def.hostExplicit, '[parseServeArgs 默认主机失败]');
  for (const va of [['version'], ['--version'], ['-v']])
    ok(serveEntry.parseServeArgs(va).showVersion, '[parseServeArgs version 失效]');
  const expectedVersion = 'XGAI V' + configParser.readPackageVersion();
  ok(serveEntry.formatServeVersionLine() === expectedVersion, '[版本输出格式异常]');
  const servePath = path.join(SRC_ROOT, 'Serve.js');
  for (const sub of ['version', '--version']) {
    const sp = globalThis.Bun.spawnSync([process.execPath, servePath, sub], { stdout: 'pipe', stderr: 'pipe' });
    ok(sp.exitCode === 0 && sp.stdout.toString().trim() === expectedVersion, `[Serve CLI ${sub} 失败]`);
  }
  await h.withTempDir('jimu-serve-host-', async (tmpHost) => {
    const d1 = path.join(tmpHost, 'cfg');
    const d2 = path.join(tmpHost, 'def');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    fs.writeFileSync(path.join(d1, 'config.yaml'),
      'server:\n  enabled: true\n  host: 0.0.0.0\nbots:\n  - { id: demo-bot, name: 测试, model: demo/m1 }\n', 'utf8');
    const a1 = await serveEntry.runServe(['serve', '--data', d1, '--port', '0']);
    try {
      const host1 = h.busRead(a1, 'webApi', 'host');
      const port1 = h.busRead(a1, 'webApi', 'port');
      const pResp = await fetch(`http://127.0.0.1:${String(port1)}/api/programs`);
      ok(host1 === '0.0.0.0' && port1 > 0 && pResp.status === 200, '[config.yaml host 绑定失败]');
    } finally {
      await a1.close();
    }
    const a2 = await serveEntry.runServe(['serve', '--data', d1, '--port', '0', '--host', '127.0.0.1']);
    try { ok(h.busRead(a2, 'webApi', 'host') === '127.0.0.1', '[--host 覆盖失败]'); } finally { await a2.close(); }
    const disabled = await serveEntry.runServe(['--data', d2, '--port', '0']);
    try {
      ok(!h.busCall(disabled, 'resources', 'isPluginOnline', ['ch_web_api']), '[未配置时不应挂载 HTTP]');
    } finally { await disabled.close(); }
    fs.writeFileSync(path.join(d2, 'config.yaml'), 'server: { enabled: true }\n', 'utf8');
    const a3 = await serveEntry.runServe(['--data', d2, '--port', '0']);
    try { ok(h.busRead(a3, 'webApi', 'host') === '127.0.0.1', '[默认 host 回退失败]'); } finally { await a3.close(); }
  });
}

//==========================================================
//  2. 全站附件托管闭环探针
//==========================================================

/** 构造最小合法 PKZIP 缓冲区（用于离线验证 `.docx` 零脚本提取）。 */
function buildMinimalZip(
  entries: readonly { readonly name: string; /** 条目名 */ readonly data: Buffer /** 数据 */ }[],
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const comp = zlib.deflateRawSync(item.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(item.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(item.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/** 构造最小合法含 FlateDecode 与 ToUnicode CMap 的离线中文 PDF 缓冲区。 */
function buildMinimalChinesePdf(): Buffer {
  const cmapStr = '1 beginbfchar\n<0001> <76F4>\n<0002> <64AD>\nendbfchar\n';
  const contentStr = 'BT\n/F1 12 Tf\n(<0001>) Tj\n<00010002> Tj\n[(Hello ) <00010002>] TJ\nET\n';
  const s1 = zlib.deflateSync(Buffer.from(cmapStr, 'latin1'));
  const s2 = zlib.deflateSync(Buffer.from(contentStr, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    s1,
    Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    s2,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

/** 串联执行全站图片与文件附件托管底座闭环探针（上传/下载/SVG防脚本/413/鉴权/URL脱敏/物理删除）。 */
export async function 检查附件托管闭环(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const tok = 'att-probe-secret-token-2026';
  const logs: string[] = [];
  await h.withTempDir('jimu-check-attachments-', async (tempDir) => {
    const app = await mainEntry.createApp({ dataDir: tempDir, configYaml: `server:\n  token: ${tok}`,
      logDir: path.join(tempDir, 'logs'), consoleLog: false, enableLog: true, onLog: (line) => { logs.push(line);
      }, webApi: { enabled: true, port: 0, autoListen: false } });
    try {
      const f = getFastify(app.ctx);
      // 1. 校验 PNG 附件上传落盘、inline/attachment 响应头及多格式（TXT/PDF/BIN/SVG）防脚本约束
      const checkHdrs = (hdrs: Record<string, unknown>, mime: string, disp: 'inline' | 'attachment', lbl: string,
      ): void => {
        const ct = h.str(hdrs['content-type']);
        const cd = h.str(hdrs['content-disposition']);
        ok(ct.toLowerCase().startsWith(mime) && cd.startsWith(`${disp};`) &&
            (disp !== 'attachment' || cd.includes("filename*=UTF-8''")) &&
            String(hdrs['x-content-type-options']).toLowerCase() === 'nosniff' &&
            String(hdrs['cache-control']) === 'private, max-age=86400', `[附件响应头异常] ${lbl} ct=${ct} cd=${cd}`);
      };

      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
      const pUp = await h.req(f, 'POST', '/api/attachments',
        {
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
      ok(fs.existsSync(path.join(attDir, `${pngId}.png`)) && fs.existsSync(path.join(attDir, `${pngId}.meta.json`)),
        '[附件落盘缺失]');

      const gPng = await f.inject({ method: 'GET', url: `/api/attachments/${pngId}` });
      const gNamed = await f.inject({ method: 'GET',
        url: `/api/attachments/${pngId}/${encodeURIComponent('demo-图.png')}` });
      const gDl = await f.inject({ method: 'GET', url: `/api/attachments/${pngId}?download=1` });
      ok(gPng.statusCode === 200 && Buffer.compare(gPng.rawPayload, pngBytes) === 0 &&
          gNamed.statusCode === 200 && gDl.statusCode === 200, '[读取 PNG 字节不一致]');
      checkHdrs(gPng.headers, 'image/png', 'inline', 'PNG inline');
      checkHdrs(gDl.headers, 'image/png', 'attachment', 'PNG dl');

      // TXT / PDF / .bin / 1.5MiB / SVG 强制下载防脚本
      const uploads = [
        { name: 'readme.txt', buf: Buffer.from('文本 2026'), mime: 'text/plain', disp: 'inline' as const }, {
          name: `${'长名'.repeat(70)}.pdf`, buf: Buffer.from('%PDF-1.4\n%%EOF'), mime: 'application/pdf',
          disp: 'inline' as const }, { name: 'rawblob', buf: Buffer.from([1, 2, 3, 4, 5]),
          mime: 'application/octet-stream', disp: 'attachment' as const }, { name: 'medium.bin',
          buf: Buffer.alloc(1536 * 1024, 0x5a), mime: 'application/octet-stream', disp: 'attachment' as const }, {
          name: 'vector.svg', buf: Buffer.from('<svg><script>alert(1)</script></svg>'), mime: 'image/svg+xml',
          disp: 'attachment' as const }];
      for (const u of uploads) {
        const r = await h.req(f, 'POST', '/api/attachments', { fileName: u.name, dataBase64: u.buf.toString('base64'),
        });
        const att = h.obj(r.body.attachment);
        const id = h.field(att, 'id');
        ok(r.status === 201 && id.length > 0 && String(att.fileName).length <= 120, `[上传失败] ${u.name}`);
        if (id.length === 0) continue;
        allIds.push(id);
        if (u.name !== 'vector.svg') continue;
        const gSvg = await f.inject({ method: 'GET', url: `/api/attachments/${id}` });
        checkHdrs(gSvg.headers, 'image/svg+xml', 'attachment', 'SVG force attachment');
      }


      // 2. 校验 400/404/413 边界、远端鉴权、URL token 脱敏与物理删除闭环
      const b1 = await f.inject({ method: 'GET', url: '/api/attachments/bad-id' });
      const b2 = await f.inject({ method: 'GET', url: '/api/attachments/..%2Fconfig.yaml' });
      const b3 = await f.inject({ method: 'GET', url: '/api/attachments/att_20261204_000000000000' });
      const b4 = await f.inject({ method: 'POST', url: '/api/attachments',
        payload: { fileName: 'e.png', dataBase64: 'data:image/png;base64,' } });
      const overB64 = 'A'.repeat(Math.ceil((100 * 1024 * 1024 + 3) / 3) * 4);
      const b413 = await f.inject({ method: 'POST', url: '/api/attachments',
        payload: { fileName: 'big.bin', dataBase64: overB64 } });
      ok(b1.statusCode === 400 && b2.statusCode === 400 && b3.statusCode === 404 &&
          b4.statusCode === 400 && b413.statusCode === 413, '[附件边界状态码异常]');

      const rPost = await f.inject({ method: 'POST', url: `/api/attachments?token=${tok}`,
        remoteAddress: '10.20.30.40', payload: { fileName: 'x.txt', dataBase64: 'eA==' } });
      const rGet0 = await f.inject({ method: 'GET', url: `/api/attachments/${pngId}`, remoteAddress: '10.20.30.40' });
      const rGetBad = await f.inject({ method: 'GET', url: `/api/attachments/${pngId}?token=bad`,
        remoteAddress: '10.20.30.40' });
      const rGetOk = await f.inject({ method: 'GET', url: `/api/attachments/${pngId}?token=${tok}&download=1`,
        remoteAddress: '10.20.30.40' });
      ok(rPost.statusCode === 401 && rGet0.statusCode === 401 && rGetBad.statusCode === 401 &&
          rGetOk.statusCode === 200, '[附件远端鉴权异常]');
      ok(httpTrace.脱敏请求网址('/api/attachments/a?token=s1&download=1') ===
          '/api/attachments/a?token=***&download=1', '[HttpTrace 脱敏函数异常]');
      ok(logs.some((l) => l.includes(`/api/attachments/${pngId}?token=***&download=1`)) &&
          !logs.some((l) => l.includes(tok)), '[HttpTrace 附件日志脱敏异常]');
      if (fs.existsSync(app.bus.trace.logFilePath))
        ok(!fs.readFileSync(app.bus.trace.logFilePath, 'utf8').includes(tok), '[总日志泄露附件 token]');

      for (const id of allIds) {
        const del = await h.injectJson(f, { method: 'DELETE', url: `/api/attachments/${id}`,
          remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${tok}` } });
        ok(del.status === 200 && del.body.ok === true, `[DELETE 附件失败] ${id}`);
      }
      const afterDel = await f.inject({ method: 'GET', url: `/api/attachments/${pngId}` });
      ok(afterDel.statusCode === 404 && !fs.existsSync(path.join(attDir, `${pngId}.png`)), '[附件删除后残留]');


      // 3. 校验零脚本 .docx/.pdf 提取与 GET /api/attachments/channel 路由（text/raw/安全拦截/远端鉴权）
      const docxXml = '<w:document><w:body><w:p><w:r><w:t>严肃医疗直播需求</w:t></w:r></w:p>'
        + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>讲师</w:t></w:r></w:p></w:tc>'
        + '<w:tc><w:p><w:r><w:t>张文波律师</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
      const docxBuf = buildMinimalZip([{ name: 'word/document.xml', data: Buffer.from(docxXml, 'utf8') }]);
      const pdfBuf = buildMinimalChinesePdf();
      const exDocx = docTextUtils.extractDocTextFromBuffer({ buffer: docxBuf, fileName: 'spec.docx' });
      const exPdf = docTextUtils.extractDocTextFromBuffer({ buffer: pdfBuf, fileName: 'brief.pdf' });
      ok(exDocx?.kind === 'docx' && exDocx.text.includes('严肃医疗直播需求') && exDocx.text.includes('张文波律师'),
        '[DOCX 离线提取失败]');
      ok(exPdf?.kind === 'pdf' && exPdf.text.includes('直播') && exPdf.text.includes('Hello'), '[PDF CMap 离线提取失败]');

      const chAttDir = path.join(tempDir, 'channels', 'ch_feishu_probe', '2026-12-09', 'attachments');
      fs.mkdirSync(chAttDir, { recursive: true });
      fs.writeFileSync(path.join(chAttDir, 'om_1_spec.docx'), docxBuf);
      const chRel = 'channels/ch_feishu_probe/2026-12-09/attachments/om_1_spec.docx';
      const chTextUrl = `/api/attachments/channel?format=text&path=${encodeURIComponent(chRel)}`;
      const chText = await h.req(f, 'GET', chTextUrl);
      const chRawUrl = `/api/attachments/channel?path=${encodeURIComponent(chRel)}`;
      const chRaw = await f.inject({ method: 'GET', url: chRawUrl });
      const chBad1 = await f.inject({ method: 'GET', url: '/api/attachments/channel?path=..%2Fconfig.yaml' });
      const chBad2 = await f.inject({
        method: 'GET', url: '/api/attachments/channel?path=channels/ch_feishu_x/2026-12-09/attachments/.env',
      });
      const ch401 = await f.inject({
        method: 'GET', url: `/api/attachments/channel?format=text&path=${encodeURIComponent(chRel)}`,
        remoteAddress: '10.20.30.40',
      });
      const chRemOk = await h.injectJson(f, {
        method: 'GET', url: `/api/attachments/channel?format=text&path=${encodeURIComponent(chRel)}`,
        remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${tok}` },
      });
      ok(chText.status === 200 && chText.body.kind === 'docx' && String(chText.body.text).includes('张文波律师'),
        '[GET /api/attachments/channel format=text 失败]');
      ok(chRaw.statusCode === 200 && Buffer.compare(chRaw.rawPayload, docxBuf) === 0,
        '[GET /api/attachments/channel format=raw 失败]');
      ok(chBad1.statusCode === 400 && chBad2.statusCode === 400 && ch401.statusCode === 401
        && chRemOk.status === 200, '[GET /api/attachments/channel 安全边界异常]');
    } finally {
      await app.close();
    }
  });
}

//==========================================================
//  3. VGR 记忆库公网网关与独立界面探针
//==========================================================

/** 串联执行 VGR 记忆库公网网关、独立鉴权隔离、CORS、只读 SQLite 及危险路径 404 拦截探针。 */
export async function 检查Vgr网关与界面闭环(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const mainTok = 'main-probe-secret-token-2026';
  const vgrKey = 'vgr-probe-open-key-2026';
  await h.withTempDir('jimu-check-vgr-', async (tempDir) => {
    // 1. 初始化模拟 VGR SQLite 数据库与上游桩服务，并挂载主应用网关
    const vgrDir = path.join(tempDir, 'vgr-data');
    const dbPath = path.join(vgrDir, 'data', 'memory', 'memory.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new sqlite.Database(dbPath);
    try {
      db.exec([
          'CREATE TABLE docs(id INTEGER PRIMARY KEY,source TEXT,scope TEXT,bot TEXT,customer TEXT,session TEXT,' +
            'title TEXT,text TEXT,at INTEGER,start_at INTEGER,end_at INTEGER,vec BLOB,graph INTEGER DEFAULT 0);',
          'CREATE TABLE entities(id INTEGER PRIMARY KEY,space TEXT,name TEXT,vec BLOB);',
          'CREATE TABLE relations(id INTEGER PRIMARY KEY,space TEXT,text TEXT,subj INTEGER,obj INTEGER,vec BLOB,' +
            'pred TEXT DEFAULT \'\',valid_from INTEGER DEFAULT 0,valid_to INTEGER,superseded_by INTEGER);',
          'CREATE TABLE rel_docs(relation INTEGER,doc INTEGER,PRIMARY KEY(relation,doc));'].join('\n'));
      db.run('INSERT INTO docs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', [1, 'kb:guide', 'knowledge', '', '', '', '架构指引',
        'VGR BGE-M3 检索', 1733300000000, 0, 24, Buffer.from([1, 2]), 1]);
      db.run('INSERT INTO docs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', [2, 'chat:101', 'history', 'demo-bot', 'feishu:u1',
        's1', '客户会话', '合同 36 万', 1733300100000, 0, 16, null, 0]);
      db.run('INSERT INTO docs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', [3, 'xgai:msg:s_m:1-2', 'history', 'demo-bot', 'xgai:master',
        's_m', '星河科技尾款改6万', '[用户] 星河科技合同尾款改6万\n[助手] 已记录星河科技尾款6万元整', 1733300200000, 0, 2, null, 1]);
      db.run('INSERT INTO entities(id,space,name) VALUES(?,?,?)', [1, 'k:', 'VGR引擎']);
      db.run('INSERT INTO entities(id,space,name) VALUES(?,?,?)', [2, 'k:', 'BGE-M3']);
      db.run('INSERT INTO relations(id,space,text,subj,obj,pred,valid_from,valid_to) VALUES(?,?,?,?,?,?,?,?)',
        [1, 'k:', '使用模型', 1, 2, '使用模型', 1000, null]);
      db.run('INSERT INTO relations(id,space,text,subj,obj,pred,valid_from,valid_to,superseded_by) VALUES(?,?,?,?,?,?,?,?,?)',
        [2, 'k:', '旧模型', 1, 2, '使用模型', 500, 1000, 1]);
      db.run('INSERT INTO rel_docs VALUES(1,1)');
    } finally { db.close();
    }

    const calls: Array<{ readonly path: string; readonly body: unknown }> = [];
    const stub = globalThis.Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
        const u = new URL(req.url);
        let body: Record<string, unknown> | undefined;
        if (req.method === 'POST') {
          const rawTxt = await req.text();
          body = h.parseJsonObj(rawTxt);
        }
        calls.push({ path: u.pathname, body });
        if (u.pathname === '/v1/chat/completions') {
          const content = body?.model === 'summary' ? '历史合同信息' : '本轮已确认';
          return Response.json({ choices: [{ message: { content } }] });
        }
        if (u.pathname === '/health') return Response.json({
            ok: true, service: 'jmbots-memory', version: '0.1.0', runtime: vgrDir, pid: 43512, rssMb: 128.4,
            counts: { docs: 2 }, embedding: { ready: true, dim: 1024 } });
        if (u.pathname === '/ingest') {
          const cnt = Array.isArray(body?.docs) ? body.docs.length : 0;
          return Response.json({ ok: true, count: cnt });
        }
        if (u.pathname === '/search') return Response.json({
            hits: [{ id: 3, title: '星河科技尾款改6万', scope: 'history', bot: 'demo-bot', score: 0.95, snippet: '星河科技合同尾款改6万' }],
            mode: body?.mode, relations: ['星河科技 合同尾款 6万'], ms: { total: 3 } });
        if (u.pathname === '/remove') return Response.json({ ok: true, deleted: 1 });
        if (u.pathname === '/embed') return Response.json({ ok: true, vectors: [[0.1, 0.2]] });
        if (u.pathname === '/passages/12') return Response.json({ passage: { id: 12, scope: 'knowledge', customer: '', text: '原文' }, relations: [] });
        if (u.pathname === '/passages/3') return Response.json({
            passage: { id: 3, scope: 'history', customer: 'xgai:master', bot: 'demo-bot', session: 's_m', title: '星河科技尾款改6万',
              text: '[用户] 星河科技合同尾款改6万\n[助手] 已记录星河科技尾款6万元整', at: 1733300200000 },
            relations: ['星河科技 合同尾款 6万'], expiredRelations: ['星河科技 合同尾款 8万'] });
        if (u.pathname === '/passages/2') return Response.json({
            passage: { id: 2, scope: 'history', customer: 'feishu:u1', bot: 'demo-bot', text: '他人机密合同' }, relations: [] });
        if (u.pathname === '/relations/supersede') return Response.json({ ok: true, relationId: 9, expired: 1 });
        if (u.pathname === '/relations/invalidate') return Response.json({ ok: true, invalidated: 1 });
        if (u.pathname === '/graph/retry') return Response.json({ ok: true, retry: 2 });
        return new Response('not found', { status: 404 });
      } });
    const logs: string[] = [];
    const app = await mainEntry.createApp({ dataDir: path.join(tempDir, 'app-data'),
      configYaml: [
        'server:', '  token: ' + mainTok, 'bots:',
        '  - { id: demo-bot, name: 演示助手, model: demo/m1, workspace: default }',
        'vgr:', '  enabled: true', '  upstream_url: http://127.0.0.1:' + String(stub.port),
        '  data_dir: ' + vgrDir, '  api_key: ' + vgrKey,
        'providers:', '  demo:', '    api: openai-completions',
        '    base_url: http://127.0.0.1:' + String(stub.port) + '/v1',
        '    api_key: k', '    models: [m1, summary]',
        'context:', '  summary_model: demo/summary', '  compact_max_messages: 6', '  compact_keep_recent: 2',
      ].join('\n'),
      logDir: path.join(tempDir, 'logs'), consoleLog: false, enableLog: true, onLog: (l) => { logs.push(l);
      }, webApi: { enabled: true, port: 0, autoListen: false } });


    // 2. 校验 VGR 页面入口、独立鉴权隔离、CORS、代理路由、SQLite 查询及危险接口 404 拦截
    try {
      const f = getFastify(app.ctx);
      const auth = { authorization: `Bearer ${vgrKey}` };
      const redir = await f.inject({ method: 'GET', url: '/vgr' });
      const page = await f.inject({ method: 'GET', url: '/vgr/' });
      ok(redir.statusCode === 302 && redir.headers.location === '/vgr/' && page.statusCode === 200 &&
          page.body.includes('./api'), '[VGR 页面入口失败]');
      const noK = await f.inject({ method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40' });
      const okH = await h.injectJson(f, { method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40',
        headers: { 'x-api-key': vgrKey } });
      const isoMain = await f.inject({ method: 'GET', url: '/api/bots', remoteAddress: '10.20.30.40', headers: auth,
      });
      const admH = await f.inject({ method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40',
        headers: { authorization: `Bearer ${mainTok}` } });
      const cors = await f.inject({ method: 'OPTIONS', url: '/vgr/api/search', remoteAddress: '10.20.30.40' });
      ok(noK.statusCode === 401 && okH.status === 200 && okH.body.runtime === undefined &&
          okH.body.pid === undefined && isoMain.statusCode === 401 && admH.statusCode === 200 &&
          cors.statusCode === 204 && cors.headers['access-control-allow-origin'] === '*', '[VGR 鉴权隔离或脱敏失败]');

      const ing = await h.injectJson(f, { method: 'POST', url: '/vgr/api/ingest', remoteAddress: '10.20.30.40',
        headers: auth, payload: { text: '测试文档正文用于验证简写归一化', customer: 'demo:c1', graph: false } });
      const src = await h.injectJson(f, { method: 'POST', url: '/vgr/api/search', remoteAddress: '10.20.30.40',
        headers: auth, payload: { query: '架构' } });
      const rm = await f.inject({ method: 'POST', url: '/vgr/api/remove', remoteAddress: '10.20.30.40', headers: auth,
        payload: { source: 'kb:guide' } });
      const emb = await f.inject({ method: 'POST', url: '/vgr/api/embed', remoteAddress: '10.20.30.40', headers: auth,
        payload: { texts: ['hi'] } });
      const embOver = await f.inject({ method: 'POST', url: '/vgr/api/embed', remoteAddress: '10.20.30.40',
        headers: auth, payload: { texts: Array.from({ length: 33 }, () => 't') } });
      const psg = await f.inject({ method: 'GET', url: '/vgr/api/passages/12', remoteAddress: '10.20.30.40',
        headers: auth });
      const badPsg = await f.inject({ method: 'GET', url: '/vgr/api/passages/abc', remoteAddress: '10.20.30.40',
        headers: auth });
      const rty = await f.inject({ method: 'POST', url: '/vgr/api/graph/retry', remoteAddress: '10.20.30.40',
        headers: auth });
      ok(ing.status === 200 && src.status === 200 && rm.statusCode === 200 && emb.statusCode === 200 &&
          embOver.statusCode === 400 && psg.statusCode === 200 && badPsg.statusCode === 400 && rty.statusCode === 200,
            '[VGR 代理路由异常]');

      const docsR = await h.injectJson(f, { method: 'GET',
        url: '/vgr/api/docs?limit=50&customer=feishu:u1&scope=history', remoteAddress: '10.20.30.40', headers: auth,
      });
      const grR = await h.injectJson(f, { method: 'GET', url: '/vgr/api/graph?space=k:&limit=120',
        remoteAddress: '10.20.30.40', headers: auth });
      const grAllR = await h.injectJson(f, { method: 'GET', url: '/vgr/api/graph?space=k:&limit=120&includeExpired=true',
        remoteAddress: '10.20.30.40', headers: auth });
      const supR = await h.injectJson(f, { method: 'POST', url: '/vgr/api/relations/supersede', remoteAddress: '10.20.30.40',
        headers: auth, payload: { space: 'h:xgai:master', subj: '星河科技', pred: '合同尾款', newObj: '6万' } });
      const invR = await h.injectJson(f, { method: 'POST', url: '/vgr/api/relations/invalidate', remoteAddress: '10.20.30.40',
        headers: auth, payload: { space: 'h:xgai:master', subj: '星河科技', pred: '合同尾款' } });
      const asOfSrc = await h.injectJson(f, { method: 'POST', url: '/vgr/api/search', remoteAddress: '10.20.30.40',
        headers: auth, payload: { query: '尾款', customer: 'xgai:master', asOf: '2026-12-08' } });
      const lastSearchCall = calls.filter((c) => c.path === '/search').pop();
      ok(docsR.status === 200 && Array.isArray(docsR.body.items) && docsR.body.items.length === 1 &&
          grR.status === 200 && Array.isArray(grR.body.nodes) && grR.body.nodes.length === 2 &&
          Array.isArray(grR.body.edges) && grR.body.edges.length === 1 &&
          Array.isArray(grAllR.body.edges) && grAllR.body.edges.length === 2, '[VGR 时序图谱 SQLite 过滤异常]');
      ok(supR.status === 200 && supR.body.expired === 1 && invR.status === 200 && invR.body.invalidated === 1 &&
          asOfSrc.status === 200 && typeof h.obj(lastSearchCall?.body).asOf === 'number', '[VGR 时序接口与 asOf 透传异常]');

      // 3. 验证 L1 中文超短目录注入、二段原文抽屉展开、跨租户拦截、回合停顿自动落盘与压缩前无感抢救
      const capturedPrompts: string[][] = [];
      let seenCompactedLen = 0;
      let seenSummary = false;
      h.onModel(app, 'vgrFusionBeforeModel', (req) => {
        capturedPrompts.push([...req.system]);
        if (!req.messages.some((msg) => msg.text.includes('长会话第'))) {
          req.answer = { text: '收到并确认尾款6万元', toolCalls: [] };
        }
      });
      app.bus.On({
        module: 'check-probe', event: 'session/after-model', handlerName: 'vgrFusionAfterModel',
        reason: '验证独立子对话生成的摘要进入实际请求',
        handler: (req) => {
          if (req.messages[0]?.text.includes('历史合同信息')) {
            seenSummary = true;
            seenCompactedLen = req.messages.length;
          }
        },
      });
      const mSess = h.createProbeSession(app, 'demo-bot', 'web');
      mSess.send('确认一下星河科技尾款');
      await mSess.run();
      await h.waitUntil(() => calls.some((c) => c.path === '/ingest' && JSON.stringify(c.body).includes('确认一下星河科技尾款')), 2500);
      const firstSys = capturedPrompts[0]?.join('\n') ?? '';
      ok(firstSys.includes('<stored-memory-index scope="master">') && firstSys.includes('ptr=vgr:3'), '[L1 中文超短目录注入失败]');
      ok(calls.some((c) => c.path === '/ingest' && JSON.stringify(c.body).includes('xgai:master')), '[回合停顿自动落盘 VGR 失败]');

      const sig = new AbortController().signal;
      const runMemTool = (sess: typeof mSess, name: string, args: Record<string, unknown>) =>
        app.bus.CallFn({ from: 'check', plugin: 'tools', fn: 'execute',
          args: [{ call: { id: `tc_${name}`, name, arguments: args }, session: sess, signal: sig }], reason: `自检 ${name}` });
      mSess.row.state = 'running';
      const msRes = await runMemTool(mSess, 'memory_search', { query: '尾款', asOf: '2026-12-09' });
      const mdOk = await runMemTool(mSess, 'memory_drawer_read', { ptr: 'vgr:3' });
      const mdDeny = await runMemTool(mSess, 'memory_drawer_read', { ptr: 'vgr:2' });
      const mdMsg = await runMemTool(mSess, 'memory_drawer_read', { ptr: `msg:${mSess.row.id}:1-2` });
      const mSup = await runMemTool(mSess, 'memory_supersede', { subj: '星河科技', pred: '合同尾款', newObj: '6万' });
      mSess.row.state = 'done';
      ok(!msRes.isError && msRes.text.includes('ptr":"vgr:3"'), `[memory_search 异常] ${msRes.text}`);
      ok(!mdOk.isError && mdOk.text.includes('已记录星河科技尾款6万元整') && mdOk.text.includes('expiredRelations'),
        `[memory_drawer_read vgr 异常] ${mdOk.text}`);
      ok(mdDeny.isError && mdDeny.text.includes('权限拦截'), `[memory_drawer_read 跨租户越权未拦] ${mdDeny.text}`);
      ok(!mdMsg.isError && mdMsg.text.includes('确认一下星河科技尾款'), `[memory_drawer_read msg 异常] ${mdMsg.text}`);
      ok(!mSup.isError && mSup.text.includes('"action":"supersede"'), `[memory_supersede 异常] ${mSup.text}`);

      // 长会话超过阈值后只在请求副本压缩，历史不变，VGR 单独归档
      const longSess = h.createProbeSession(app, 'demo-bot', 'web');
      for (let i = 1; i <= 4; i += 1) {
        longSess.send(`长会话第${String(i)}轮测试`);
        await longSess.run();
      }
      const children = calls.filter((call) => h.obj(call.body).model === 'summary');
      ok(children.length === 1 && !h.obj(children[0].body).tools && longSess.messages.length === 8,
        '[摘要必须独立单轮调用且不更改父会话历史]');
      ok(seenSummary && seenCompactedLen > 0 && seenCompactedLen <= 4,
        `[历史摘要注入异常] notice=${String(seenSummary)} len=${String(seenCompactedLen)}`);

      fs.unlinkSync(dbPath);
      const empD = await h.req(f, 'GET', '/vgr/api/docs', undefined, { headers: auth });
      ok(empD.status === 200 && empD.raw.includes('"items":[]'), '[VGR 缺库降级失败]');
      for (const blk of ['/vgr/api/jmbots/v1/exit', '/vgr/api/jmbots/v1/pause', '/vgr/api/ingest-dir']) {
        const bR = await f.inject({ method: 'POST', url: blk, remoteAddress: '10.20.30.40', headers: auth });
        ok(bR.statusCode === 404, `[VGR 危险接口未拦 404] ${blk}`);
      }
      ok(!calls.some((c) => c.path.includes('/jmbots/') || c.path.includes('ingest-dir')), '[VGR 危险路径穿透上游]');
      ok(!logs.some((l) => l.includes(vgrKey) || l.includes(mainTok)), '[VGR 日志泄露密钥]');
    } finally {
      await stub.stop(true);
      await app.close();
    }
  });
}

//==========================================================
//  4. 思考强度全链路与可读审计文档探针
//==========================================================

/** 串联执行全链路 thinkingEffort、HTTP 400 自动剥离降级、次高档模型探测与可读审计 Markdown 文档探针。 */
export async function 检查思考强度与可读审计文档(input: {
  readonly errors: string[]; /** 错误数组 */
}): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  // 1. 全档位 reasoning_effort 透传与 HTTP 400 自动剥离重试
  let rejectReasoning = false;
  const seen: Record<string, unknown>[] = [];
  await h.withLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => { chunks.push(c); });
      req.on('end', () => {
        const body = h.parseJsonObj(Buffer.concat(chunks).toString('utf8'));
        seen.push(body);
        if (rejectReasoning && Object.hasOwn(body, 'reasoning_effort')) {
          res.writeHead(400, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: { message: 'unknown field: reasoning_effort' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
              choices: [{ message: { role: 'assistant', content: '上游已收到', tool_calls: [] } }] }));
      });
    }, async (baseUrl) => {
      const yaml = [
        `server:\n  token: probe-secret-token-thinking\nproviders:\n  local: { api: openai-completions, base_url: ` +
          `${baseUrl}/v1, api_key: k, models: [m1] }`,
        'workspaces:\n  ws-think: { name: 思考测试区, default_bot_id: demo-bot }\nbots:\n  - { id: demo-bot, name: ' +
          '测试助手, model: local/m1, workspace: ws-think }',
      ].join('\n');
      await h.withProbeApp({ prefix: 'jimu-think-model-', configYaml: yaml }, async ({ app }) => {
        const cases: ReadonlyArray<{ readonly effort: ThinkingEffort; readonly exp?: string }> = [
          { effort: 'default', exp: undefined }, { effort: 'none', exp: 'none' }, { effort: 'off', exp: 'none' },
          { effort: 'low', exp: 'low' }, { effort: 'medium', exp: 'medium' }, { effort: 'high', exp: 'high' },
          { effort: 'xhigh', exp: 'xhigh' }, { effort: 'max', exp: 'max' }, { effort: 'ultra', exp: 'ultra' }];
        const pick = (marker: string) =>
          seen.filter((p) => Array.isArray(p.messages) && p.messages.some((m) => h.obj(m).content === marker));
        for (const c of cases) {
          const s = h.busCall(app, 'sessions', 'create', [{ model: 'local/m1', thinkingEffort: c.effort,
            meta: { botId: 'demo-bot' } }]);
          s.send(`档位-${c.effort}`);
          const row = await s.run();
          const sent = pick(`档位-${c.effort}`)[0];
          ok(row.state === 'done' && sent?.reasoning_effort === c.exp, `[reasoning_effort 映射错误] ${c.effort}`);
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
        const app1 = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
          webApi: { enabled: true, port: 0, autoListen: false } });
        try {
          const f1 = h.getTestFastify(app1.ctx);
          const rMax = await h.req(f1, 'POST', '/api/message/async', { text: 'max测试', botId: 'demo-bot',
            thinkingEffort: 'max' });
          const rInv = await h.req(f1, 'POST', '/api/message/async', { text: '非法测试', botId: 'demo-bot',
            thinkingEffort: 'super-x' });
          const rWs = await h.req(f1, 'POST', '/api/workspaces/ws-think/sessions', { text: 'ws测试', botId: 'demo-bot',
            thinkingEffort: 'medium' });
          maxSid = h.field(rMax.body, 'sessionId');
          wsSid = h.field(rWs.body, 'sessionId');
          ok(rMax.body.thinkingEffort === 'max' && rInv.body.thinkingEffort === 'default' &&
              rWs.body.thinkingEffort === 'medium', '[HTTP thinkingEffort 异常]');
          await h.waitUntil(() => h.getProbeSession(app1, maxSid)?.row.state === 'done' &&
              h.getProbeSession(app1, wsSid)?.row.state === 'done', 4000);

          ok(harnessPrompt.JIMU_OVERRIDE_PROMPT.includes('【前后台会话分工与思考强度规则】'), '[前后台分工提示词规则缺失]');
          const works: unknown[] = [];
          h.onModel(app1, 'driveWorkEffortProbe', (req) => {
              if (req.session.row.kind === 'work') {
                works.push(req.session.读取扩展数据('thinkingEffort'));
                req.answer = { text: 'ok', toolCalls: [] };
                return;
              }
              if (req.messages.some((m) => m.role === 'toolResult')) { req.answer = { text: '汇总', toolCalls: [] };
                return;
              }
              req.answer = { text: '', toolCalls: [
                  { id: 'c1', name: 'create_work_session', arguments: { task: '默认' } },
                  { id: 'c2', name: 'create_work_session', arguments: { task: '极难', thinkingEffort: 'max' } }] };
            });
          const fS = h.createProbeSession(app1, 'demo-bot', 'web', 'local/m1');
          fS.写入扩展数据({ key: 'workspace', value: 'ws-think' });
          fS.send('派生');
          await fS.run();
          ok(works[0] === 'high' && works[1] === 'max', `[create_work_session 思考强度异常] ${JSON.stringify(works)}`);
        } finally {
          await app1.close();
        }

        const app2 = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
          webApi: { enabled: true, port: 0, autoListen: false } });
        try {
          const f2 = h.getTestFastify(app2.ctx);
          const det = await h.req(f2, 'GET', `/api/sessions/${maxSid}`);
          const wMap = await h.req(f2, 'GET', '/api/workspaces/ws-think/sessions/map?limit=50');
          const wNodes = h.toObjList(wMap.body.nodes);
          ok(h.obj(det.body.session).thinkingEffort === 'max' &&
              wNodes.find((n) => n.id === wsSid)?.thinkingEffort === 'medium', '[跨重启 thinkingEffort 持久化异常]');
        } finally {
          await app2.close();
        }
      });
    });


  // 3. 次高档模型目录探测 + 可读审计 Markdown 文档与按天归档链接
  await coreProbes.checkSecondHighestAndModelCatalogProbes(errors);
  await h.withProbeApp({ prefix: 'jimu-readable-md-', withWeb: true, configYaml:
        'server:\n  token: readable-probe-token\nproviders:\n  demo: { api: openai-completions, base_url: ' +
          'http://127.0.0.1:9/v1, api_key: k, models: [m1] }\nbots:\n  - { id: demo-bot, name: 审计助手, model: ' +
            'demo/m1, system_prompt: 专属审计提示词, workspace: default }',
    }, async ({ app, tempDir }) => {
      const longOut = `LONG_START_${'Z'.repeat(3500)}_LONG_END`;
      h.busCall(app, 'tools', 'register', [{ name: 'probe_big_tool',
            owner: 'tools', description: '长输出工具', sessionKinds: ['front', 'work'], run: () => longOut }]);
      h.onModel(app, 'driveReadableDocProbe', (req) => {
          if (req.messages.some((m) => m.role === 'toolResult')) { req.answer = { text: '已完成全部审计步骤', toolCalls: [] };
            return;
          }
          req.answer = { text: '准备调用工具',
            toolCalls: [{ id: 'tc_big_1', name: 'probe_big_tool', arguments: { mode: 'full' } }] };
        });
      const f = h.getTestFastify(app.ctx);
      const post = await h.req(f, 'POST', '/api/message/async', { text: '执行可读审计文档测试', botId: 'demo-bot',
        thinkingEffort: 'max' });
      const sid = h.field(post.body, 'sessionId');
      await h.waitUntil(() => h.getProbeSession(app, sid)?.row.state === 'done', 4000);
      const rd = await h.req(f, 'GET', `/api/sessions/${sid}/readable-md`);
      h.assertNoHostPathLeak(errors, 'GET /readable-md', rd.raw);
      const md = h.field(rd.body, 'markdown');
      const dayText = `${sid.slice(0, 4)}-${sid.slice(4, 6)}-${sid.slice(6, 8)}`;
      const diskDoc = path.join(tempDir, 'logs', 'sessions', dayText, `demo-bot_${sid}.md`);
      const step1 = path.join(tempDir, 'logs', 'sessions', dayText, 'prompts', `${sid}_step1.system.md`);
      const step2 = path.join(tempDir, 'logs', 'sessions', dayText, 'prompts', `${sid}_step2.system.md`);
      const toolTxt = path.join(tempDir, 'logs', 'sessions', dayText, 'prompts', `${sid}_tool_tc_big_1.txt`);
      ok(rd.status === 200 && fs.existsSync(diskDoc) && fs.existsSync(step1) && !fs.existsSync(step2) &&
          fs.existsSync(toolTxt) && fs.readFileSync(toolTxt, 'utf8') === longOut, '[可读审计文件或去重外置异常]');
      ok(md.includes('| 思考强度（thinkingEffort） | `max` |') && md.includes('LONG_START_') &&
          !md.includes('LONG_END') && md.includes(`./prompts/${sid}_tool_tc_big_1.txt`), '[可读 Markdown 内容异常]');
      await h.busCall(app, 'sessionStore', 'flushSnapshot', []);
      const archTxt = fs.readFileSync(path.join(tempDir, 'channels', 'ch_bot_demo-bot', dayText, 'chat.md'), 'utf8');
      ok(archTxt.includes(`../../../logs/sessions/${dayText}/demo-bot_${sid}.md`), '[聊天归档缺少审计链接]');

      fs.rmSync(diskDoc, { force: true });
      fs.rmSync(step1, { force: true });
      const fb = await h.req(f, 'GET', `/api/sessions/${sid}/readable-md`);
      const unauth = await f.inject({ method: 'GET', url: `/api/sessions/${sid}/readable-md`,
        remoteAddress: '10.20.30.40' });
      const badId = await f.inject({ method: 'GET', url: '/api/sessions/bad!id/readable-md' });
      const nf = await f.inject({ method: 'GET', url: '/api/sessions/20990101000000000088/readable-md' });
      ok(fb.status === 200 && h.field(fb.body, 'markdown').includes('执行可读审计文档测试') &&
          unauth.statusCode === 401 && badId.statusCode === 400 && nf.statusCode === 404, '[历史动态渲染或鉴权异常]');
    });
}

//==========================================================
//  5. 阶段一扩展能力回归探针（CallSiteResolver / KB Vault / AOBB）
//==========================================================

/** 串联执行阶段一扩展能力回归探针（CallSiteResolver / dev.source_dir / prompt-artifact / KB Vault / AOBB 6 工具）。 */
export async function 检查阶段一扩展能力(input: { readonly errors: string[] /** 错误数组 */ }): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  // 1. CallSiteResolver & parseDevConfig
  ok(callSiteResolver.resolveEntryLocation('POST /api/message/async', 'plugins/ch_web_api/SessionRoutes.ts:100') ===
      'plugins/ch_web_api/SessionRoutes.ts:100', '[CallSiteResolver 入口失败]');
  ok(callSiteResolver.resolveBusCallLocation({ kind: 'CALL', from: 'app',
      target: 'resources.recordModuleManifest', reason: 'r', loc: 'Main.ts:42' }) === 'Main.ts:42',
        '[CallSiteResolver 显式失败]');
  ok(callSiteResolver.resolveBusCallLocation({ kind: 'CALL', from: 'probe-dyn', target: 'demo.missing',
      reason: 'r' }) === 'probe-dyn:0', '[CallSiteResolver 回退失败]');
  ok(callSiteResolver.getStaticCallMapSize() >= 1, '[CallSiteResolver 缓存异常]');
  const devParsed = configParser.parseDevConfig({ source_dir: '/tmp/repo-a', editor_path: 'code.cmd' });
  ok(devParsed.sourceDir === '/tmp/repo-a' && devParsed.editorPath === 'code.cmd', '[parseDevConfig 失败]');


  // 2. 启动本地 AOBB 模拟服务，串联 dev.source_dir / prompt-artifact / KB Vault / AOBB 6 工具
  const calls: Array<{ readonly path: string; readonly body: Record<string, unknown> }> = [];
  await h.withLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => { chunks.push(c); });
      req.on('end', () => {
        const u = req.url ?? '/';
        const body = h.parseJsonObj(Buffer.concat(chunks).toString('utf8'));
        calls.push({ path: u, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (u === '/api/v1/health') {
          res.end(JSON.stringify({ ok: true, service: 'aobb-dock' }));
          return;
        }
        if (u === '/api/v1/ai/instances') {
          res.end(JSON.stringify({ instances: [{ id: 'inst-1' }, { id: 'inst-2' }] }));
          return;
        }
        if (u === '/api/v1/ai/ensure') {
          res.end(JSON.stringify({ id: 'inst-1', status: 'running' }));
          return;
        }
        if (u.endsWith('/pages')) {
          res.end(JSON.stringify({ pages: [{ pageId: 'p1', url: 'https://example.com' }] }));
          return;
        }
        if (u.endsWith('/navigate')) {
          res.end(JSON.stringify({ navigated: true, url: body.url }));
          return;
        }
        if (u.endsWith('/snapshot')) {
          res.end(JSON.stringify({ title: 'Demo Page', elements: [{ ref: 'e1' }] }));
          return;
        }
        if (u.endsWith('/act')) {
          res.end(JSON.stringify({ acted: true, action: body.action }));
          return;
        }
        if (u.endsWith('/pages/close')) {
          res.end(JSON.stringify({ closed: body.pageIds, keepAtLeastOne: body.keepAtLeastOne }));
          return;
        }
        res.end('{"ok":true}');
      });
    }, async (baseUrl) => {
      await h.withTempDir('jimu-phase1-kb-aobb-', async (tempDir) => {
        const cfgPath = path.join(tempDir, 'config.yaml');
        fs.writeFileSync(cfgPath,
          `# 保留注释检查\nserver:\n  token: phase1-kb-aobb-probe-token\nbots:\n  - { id: xiaohe, name: 萧和, model: ` +
            `demo/m1, workspace: default }\naobb:\n  base_url: ${baseUrl}\n`,
          'utf8');
        const app = await mainEntry.createApp({ dataDir: tempDir, configPath: cfgPath, logDir: '', consoleLog: false,
          extraPlugins: [browserAdapter.挂载浏览器扩展], webApi: { enabled: true, port: 0, autoListen: false } });
        try {
          const f = h.getTestFastify(app.ctx);
          // dev.source_dir
          const h1 = await h.req(f, 'GET', '/api/health');
          ok(h1.status === 200 && h1.body.sourceAvailable === true && !h1.raw.includes(REPO_ROOT),
            '[health sourceAvailable 异常]');
          const r401 = await f.inject({ method: 'PATCH', url: '/api/settings/dev', remoteAddress: '10.20.30.40',
            payload: { sourceDir: REPO_ROOT } });
          const badP = await h.req(f, 'PATCH', '/api/settings/dev', { sourceDir: path.join(tempDir, 'nonexistent') });
          const unav = await h.req(f, 'POST', '/api/dev/open-in-vscode', { location: 'Tools.ts:1' });
          const okP = await h.req(f, 'PATCH', '/api/settings/dev', { sourceDir: REPO_ROOT, editorPath: 'code.cmd' });
          const diskY = fs.readFileSync(cfgPath, 'utf8');
          ok(r401.statusCode === 401 && badP.body.sourceAvailable === false && unav.status === 404 &&
              unav.body.error === 'source_dir_unavailable' && okP.body.sourceAvailable === true &&
              diskY.includes('# 保留注释检查'), '[PATCH /api/settings/dev 异常]');

          // prompt-artifact
          const sid = '20261206120000000001';
          const pDir = path.join(tempDir, 'logs', 'sessions', '2026-12-06', 'prompts');
          fs.mkdirSync(pDir, { recursive: true });
          fs.writeFileSync(path.join(pDir, `${sid}_step1.system.md`), '# 系统提示词快照', 'utf8');
          fs.writeFileSync(path.join(pDir, `${sid}_tool_call99.txt`), '工具长输出内容 123', 'utf8');
          const pa401 = await f.inject({ method: 'GET',
            url: `/api/sessions/${sid}/prompt-artifact?file=${sid}_step1.system.md`, remoteAddress: '10.20.30.40' });
          const paSys = await h.injectJson(f, { method: 'GET',
            url: `/api/sessions/${sid}/prompt-artifact?file=${encodeURIComponent(
              `./prompts/${sid}_step1.system.md`)}`,
          });
          const paTool = await h.req(f, 'GET', `/api/sessions/${sid}/prompt-artifact?file=${sid}_tool_call99.txt`);
          const paCross = await f.inject({ method: 'GET',
            url: `/api/sessions/${sid}/prompt-artifact?file=20261206120000000002_step1.system.md` });
          const pa404 = await f.inject({ method: 'GET',
            url: `/api/sessions/${sid}/prompt-artifact?file=${sid}_step99.system.md` });
          ok(pa401.statusCode === 401 && paSys.body.kind === 'system_prompt' &&
              paTool.body.kind === 'tool_output' && paCross.statusCode === 400 && pa404.statusCode === 404,
                '[prompt-artifact 异常]');

          // KB Vault 6 接口 + Obsidian 同步 + 批导幂等脱敏
          const kbRoot = path.join(tempDir, 'knowledge');
          const k1 = await h.req(f, 'POST', '/api/kb/docs', { title: '工程规范', category: '架构手册', content: '顶层规范',
            tags: ['规范'] });
          const rId = h.field(h.obj(k1.body.item), 'id');
          const k2 = await h.req(f, 'POST', '/api/kb/docs', { botId: 'xiaohe', parentId: rId, title: '接口约束',
            content: '禁止裸写 SQL', tags: ['规范', 'sql'] });
          const cId = h.field(h.obj(k2.body.item), 'id');
          const oldMd = path.join(kbRoot, 'xiaohe', '工程规范', `接口约束__${cId.slice(-6)}.md`);
          ok(fs.existsSync(oldMd) && fs.readFileSync(oldMd, 'utf8').includes('禁止裸写 SQL'), '[Obsidian 镜像缺失]');
          await h.req(f, 'POST', '/api/kb/docs', { id: rId, botId: 'xiaohe', title: '研发总纲' });
          const movedMd = path.join(kbRoot, 'xiaohe', '研发总纲', `接口约束__${cId.slice(-6)}.md`);
          ok(!fs.existsSync(oldMd) && fs.existsSync(movedMd), '[Obsidian 重命名迁移失败]');
          const detR = await h.req(f, 'GET', `/api/kb/docs/${rId}`);
          const lstR = await h.req(f, 'GET', '/api/kb/docs?botId=all&q=SQL&tag=sql');
          ok(Array.isArray(detR.body.children) && detR.body.children.length === 1 && lstR.body.count === 1,
            '[KB 查询异常]');
          const impBody = { botId: 'xiaohe', items: [{ title: '密钥合规测试',
                content: '禁止泄露 sk-abc123456789 与 Bearer tok998877 与 app_secret: sec123', category: '安全',
                children: [{ title: '子规则', content: '脱敏' }] }] };
          const imp1 = await h.req(f, 'POST', '/api/kb/import', impBody);
          const imp2 = await h.req(f, 'POST', '/api/kb/import', impBody);
          ok(imp1.body.created === 2 && imp2.body.created === 0 && imp2.body.updated === 2 &&
              !imp1.raw.includes('sk-abc123456789') && !imp1.raw.includes('tok998877'), '[KB 批导幂等或脱敏失败]');
          const stale = path.join(kbRoot, 'xiaohe', '陈旧__dead99.md');
          fs.writeFileSync(stale, '---\nid: tg_dead99\n---\n', 'utf8');
          const syncR = await h.req(f, 'POST', '/api/kb/sync-disk', { botId: 'xiaohe' });
          const delR = await h.req(f, 'DELETE', `/api/kb/docs/${rId}`);
          ok(syncR.status === 200 && !fs.existsSync(stale) && Array.isArray(delR.body.deletedIds) &&
              delR.body.deletedIds.length === 2 && !fs.existsSync(movedMd), '[KB 清理或级联删除失败]');

          // AOBB 6 工具全链路 + keepAtLeastOne 强锁
          const aobbNames = h.busCall(app, 'aobb', 'listRegisteredToolNames', []);
          ok(aobbNames.length === 6, '[AOBB 工具数量异常]');
          const sess = h.busCall(app, 'sessions', 'create', [{ kind: 'front', model: 'demo/m1',
            meta: { botId: 'xiaohe', workspace: 'default' } }]);
          sess.row.state = 'running';
          const sig = new AbortController().signal;
          const ex = (name: string, args: Record<string, unknown>) => app.bus.CallFn({ from: 'check', plugin: 'tools',
              fn: 'execute',
              args: [{ call: { id: `tc_${name}`, name, arguments: args }, session: sess, signal: sig }], reason: name,
            });
          const outs = [await ex('aobb_status', {}), await ex('aobb_list_pages', {}),
            await ex('aobb_navigate', { url: 'https://example.org' }),
            await ex('aobb_snapshot', { instanceId: 'inst-1', maxElements: 20 }),
            await ex('aobb_act', { instanceId: 'inst-1', action: 'click', ref: 'e1' }),
            await ex('aobb_close_pages', { instanceId: 'inst-1', pageIds: ['p2'], keepAtLeastOne: false })];
          sess.row.state = 'done';
          for (const o of outs) ok(!o.isError, `[AOBB 工具失败] ${o.text}`);
          ok(calls.find((c) => c.path.endsWith('/pages/close'))?.body.keepAtLeastOne === true,
            '[AOBB keepAtLeastOne 安全锁失效]');
          ok(outs[1].text.includes('inst-1') && outs[1].text.includes('inst-2'), '[aobb_list_pages 多实例聚合失败]');

          // 异步多客户并发防串台与兼容 /api/knowledge 检索/乐观锁写回
          h.onModel(app, 'answerAsyncExtProbe', (chatReq) => {
            const last = chatReq.messages[chatReq.messages.length - 1]?.text ?? '';
            chatReq.answer = h.ans(`ASYNC_REPLY:${last.slice(0, 24)}`);
          });
          const [aRes1, aRes2] = await Promise.all([
            h.req(f, 'POST', '/api/message/async', {
              botId: 'xiaohe', text: 'Customer A',
              context: { platform: 'instagram', account: { id: 'ins1' }, customer: { handle: '@cust_a' } },
            }),
            h.req(f, 'POST', '/api/message/async', {
              botId: 'xiaohe', text: 'Customer B',
              context: { platform: 'instagram', account: { id: 'ins1' }, customer: { handle: '@cust_b' } },
            }),
          ]);
          ok(aRes1.status === 202 && aRes2.status === 202
            && h.field(aRes1.body, 'sessionId') !== h.field(aRes2.body, 'sessionId')
            && aRes1.body.merged === false && aRes2.body.merged === false, '[外部多客户并发串台合并]');

          const kbC = await h.req(f, 'POST', '/api/knowledge/docs', {
            id: 'wbfix-ins-probe1', title: 'China Visa Guide', content: 'Passport + visa-free policy',
            tags: ['instagram'],
          });
          const kbDup = await h.req(f, 'POST', '/api/knowledge/docs', {
            id: 'wbfix-ins-probe1', title: 'China Visa Guide', content: 'dup',
          });
          const kbDoc = h.obj(kbC.body.doc);
          const kbPut = await h.req(f, 'PUT', '/api/knowledge/docs/wbfix-ins-probe1', {
            content: 'Passport + 240h transit visa-free', baseUpdatedAt: kbDoc.updatedAt, tags: ['instagram', 'visa'],
          });
          const kbSch = await h.req(f, 'GET', '/api/knowledge/search?q=Passport&limit=5');
          const hits = h.toObjList(kbSch.body.hits);
          ok(kbC.status === 200 && kbDup.status === 409 && kbPut.status === 200
            && kbSch.status === 200 && hits.some((x) => h.field(x, 'id') === 'wbfix-ins-probe1'),
          '[兼容 /api/knowledge 检索与乐观锁写回异常]');
        } finally {
          await app.close();
        }
      });


      // 3. 固定工作区会话 API（零 Bot 耦合、强客户 ID、沙箱隔绝主人记忆、submit_reply + 决策质检与热恢复防复读）
      let sarahSteps = 0; let sarahT2Hist = 0; let qaCalls = 0;
      let sawMasterMemInExt = false; let sawDangerousToolInExt = false; let sawWebResumeModelCall = false;
      const mkSubmit = (id: string, replyText: string, extra?: Record<string, unknown>): string => {
        const fnCall = { name: 'submit_reply', arguments: JSON.stringify({ reply: replyText, ...(extra ?? {}) }) };
        return JSON.stringify({
          choices: [{ message: { content: '', tool_calls: [{ id, type: 'function', function: fnCall }] } }],
        });
      };
      await h.withLocalServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsedBody = h.parseJsonObj(Buffer.concat(chunks).toString('utf8'));
          const msgs = h.toObjList(parsedBody.messages);
          const reqTools = h.toObjList(parsedBody.tools).map((t) => h.field(h.obj(t.function), 'name'));
          const sysText = msgs.filter((m) => m.role === 'system').map((m) => h.field(m, 'content')).join('\n');
          const uText = msgs.filter((m) => m.role === 'user').map((m) => h.field(m, 'content')).join('\n');
          if (sysText.includes('MASTER_TOP_SECRET_MARKER')) sawMasterMemInExt = true;
          const dangerousTools = new Set(['run_command', 'memory_read', 'write_file', 'listRunningSessions']);
          if (reqTools.some((n) => dangerousTools.has(n))) sawDangerousToolInExt = true;
          res.statusCode = 200; res.setHeader('content-type', 'application/json; charset=utf-8');
          if (sysText.includes('外部客户回复质检决策模型')) {
            qaCalls += 1;
            const isFr = uText.includes('Bonjour') || uText.includes('Merci');
            const isEnReply = uText.includes('You need a valid passport.');
            const isThoughtEn = uText.includes('Just a thought:');
            const pass = !(isFr && isEnReply);
            let cLang = isFr ? 'fr' : 'ja';
            if (isThoughtEn) cLang = 'en';
            let rLang = cLang;
            if (isEnReply) rLang = 'en';
            res.end(JSON.stringify({
              choices: [{
                message: {
                  content: JSON.stringify({
                    pass, customerLanguage: cLang, replyLanguage: rLang, languageSwitchRequested: false,
                    reason: pass ? '语种一致且无思考过程泄漏' : '客户使用法语提问，候选回复却是英语',
                  }),
                },
              }],
            }));
            return;
          }
          if (uText.includes('WEB_OPERATOR_FOLLOWUP')) {
            sawWebResumeModelCall = true;
            res.end(JSON.stringify({ choices: [{ message: { content: 'OPERATOR_RESUMED_OK' } }] })); return;
          }
          if (uText.includes('REFUND_NEED_HUMAN')) {
            res.end(mkSubmit('tc_nh_1', 'draft not for auto send', { needHuman: true, note: '退款需人工核实' })); return;
          }
          if (uText.includes('THINKING_LEAK_TEST')) {
            res.end(mkSubmit('tc_en_1', 'Just a thought: bring your passport!')); return;
          }
          if (uText.includes('こんにちは')) {
            res.end(mkSubmit('tc_jp_1', 'こんにちは！中国旅行のビザと日程をご案内できます。')); return;
          }
          if (uText.includes('Merci')) {
            sarahT2Hist = msgs.filter((m) => m.role === 'user' || m.role === 'assistant').length;
            const t2Text = 'Avec plaisir Sarah ! Les citoyens français ont 30 jours sans visa.';
            res.end(mkSubmit('tc_fr_t2', t2Text)); return;
          }
          sarahSteps += 1;
          if (sarahSteps === 1) { res.end(JSON.stringify({ choices: [{ message: { content: '让我想想...' } }] })); return; }
          let frAns = 'Bonjour Sarah ! Il vous faut un passeport valide de plus de 6 mois.';
          if (sarahSteps === 2) frAns = 'You need a valid passport.';
          res.end(mkSubmit(`tc_fr_${String(sarahSteps)}`, frAns));
        });
      }, async (llmBaseUrl) => {
        // 故意令 bots[0] 为 external-relay，验证工作区 API 零 Bot 耦合直接走全局 default_model！
        const wsYaml = [
          'default_model: mockllm/m1', 'decision_model: mockllm/qa1', 'providers:', '  mockllm:',
          '    api: openai-completions', `    base_url: ${llmBaseUrl}`, '    api_key: mock-key',
          '    models: [m1, qa1]', '  external:', '    api: external-relay', '    models: [XiaoHe]',
          'bots:', '  - id: xiaohe', '    name: 萧何', '    model: external/XiaoHe',
          '    relay_worker: XiaoHe', '    workspace: default',
        ].join('\n');
        await h.withTempDir('jimu-ws-agent-qa-', async (wsDir) => {
          fs.mkdirSync(path.join(wsDir, 'memory', 'master'), { recursive: true });
          fs.writeFileSync(path.join(wsDir, 'memory', 'master', 'INDEX.md'), 'MASTER_TOP_SECRET_MARKER', 'utf8');
          const wsApp = await mainEntry.createApp({
            dataDir: wsDir, configYaml: wsYaml, logDir: '', consoleLog: false,
            webApi: { enabled: true, port: 0, autoListen: false },
          });
          try {
            const wf = h.getTestFastify(wsApp.ctx);
            const cWs = await h.req(wf, 'POST', '/api/workspaces', { id: 'ins', name: 'INS 入境游咨询' });
            const cWs2 = await h.req(wf, 'POST', '/api/workspaces', { id: 'xhs', name: '小红书咨询' });
            const pOk = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', { ping: true });
            const p404 = await h.req(wf, 'POST', '/api/workspaces/no-such-ws/agent/reply', { ping: true });
            ok(cWs.status === 201 && cWs2.status === 201 && pOk.status === 200 && pOk.body.ping === true
              && h.field(pOk.body, 'model') === 'mockllm/m1' && p404.status === 404,
            '[工作区 API 建区/零Bot耦合直连探活异常]');

            // 缺少稳定客户 ID（仅传店铺账号+昵称）必须直接 400 拒绝，防止多客户串号
            const noCustRes = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', {
              text: 'Hi without id',
              context: { platform: 'instagram', account: { id: 'acct1' }, customer: { name: 'Anonymous' } },
            });
            ok(noCustRes.status === 400, `[缺失客户 ID 必须 400 拒绝] status=${String(noCustRes.status)}`);

            const sarahCtx = {
              platform: 'instagram', account: { id: 'acct1' },
              customer: { id: '17842910', handle: '@sarah.paris', name: 'Sarah' },
            };
            const fr1 = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', {
              text: 'Bonjour, quels documents faut-il pour voyager en Chine ?', context: sarahCtx,
            });
            const sidSarah = h.field(fr1.body, 'sessionId');
            ok(fr1.status === 200 && fr1.body.delivered === true && fr1.body.reusedSession === false
              && fr1.body.qaReviewed === true && Number(fr1.body.qaRejectCount) === 1
              && h.field(fr1.body, 'title') === 'ins_17842910_Sarah'
              && h.field(fr1.body, 'reply').startsWith('Bonjour Sarah') && sarahSteps === 3 && qaCalls === 2
              && !sawMasterMemInExt && !sawDangerousToolInExt,
            `[法语客户首轮 submit_reply+沙箱+决策质检异常] status=${String(fr1.status)} body=${fr1.raw.slice(0, 220)}`);

            // 客户改昵称（Sarah -> Sarah Paris）仍应命中同一会话保留持久记忆，并支持 API 改标题
            const fr2 = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', {
              text: 'Merci ! Combien de jours sans visa ?', title: 'ins_17842910_Sarah_已报价',
              context: { ...sarahCtx, customer: { ...sarahCtx.customer, name: 'Sarah Paris' } },
            });
            ok(fr2.status === 200 && fr2.body.reusedSession === true && h.field(fr2.body, 'sessionId') === sidSarah
              && h.field(fr2.body, 'title') === 'ins_17842910_Sarah_已报价' && sarahT2Hist >= 3,
            `[客户改昵称续接记忆或改标题异常] body=${fr2.raw.slice(0, 220)}`);

            // 跨工作区显式 sessionId 必须先只读校验返回 409，绝不篡改原会话模型
            const crossWs = await h.req(wf, 'POST', '/api/workspaces/xhs/agent/reply', {
              sessionId: sidSarah, model: 'mockllm/qa1', text: 'hijack attempt',
            });
            const sarahDetailAfter = await h.req(wf, 'GET', `/api/sessions/${sidSarah}`);
            ok(crossWs.status === 409 && h.field(h.obj(sarahDetailAfter.body.session), 'model') === 'mockllm/m1',
              `[跨工作区 sessionId 越权或前置篡改] status=${String(crossWs.status)}`);

            // needHuman=true 必须 reply/text 均为空串，草稿仅放 suggestedDraft
            const nhRes = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', {
              text: 'REFUND_NEED_HUMAN', customerId: 'cust_refund_1',
            });
            ok(nhRes.status === 200 && nhRes.body.needHuman === true && nhRes.body.delivered === false
              && h.field(nhRes.body, 'reply') === '' && h.field(nhRes.body, 'text') === ''
              && h.field(nhRes.body, 'suggestedDraft') === 'draft not for auto send',
            `[needHuman 必须清空 reply/text] body=${nhRes.raw.slice(0, 220)}`);

            // 硬规则不得误杀 "Just a thought:"，且带独立客户 ID 的日语客户应正确隔离
            const enThought = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', {
              text: 'THINKING_LEAK_TEST', customerId: 'cust_en_thought',
            });
            const jp1 = await h.req(wf, 'POST', '/api/workspaces/ins/agent/reply', {
              text: 'こんにちは、中国旅行について質問があります。',
              context: {
                platform: 'instagram', account: { id: 'acct1' },
                customer: { id: 'jp9921', name: 'kenji jp!' },
              },
            });
            const sidKenji = h.field(jp1.body, 'sessionId');
            const wsMapRes = await h.req(wf, 'GET', '/api/workspaces/ins/sessions/map');
            const wsNodes = h.toObjList(wsMapRes.body.nodes);
            ok(enThought.status === 200 && enThought.body.delivered === true
              && jp1.status === 200 && sidKenji !== sidSarah && h.field(jp1.body, 'title') === 'ins_jp9921_kenji_jp'
              && wsNodes.some((n) => h.field(n, 'id') === sidSarah && h.field(n, 'title') === 'ins_17842910_Sarah_已报价')
              && wsNodes.some((n) => h.field(n, 'id') === sidKenji),
            '[Just a thought 防误杀或多客户工作区隔离异常]');

            // 验证无瞬态脏键落盘：Web 端向外部老会话追加消息必须真实调模型，不可 0ms 复读旧回复
            const webResume = await h.req(wf, 'POST', `/api/sessions/${sidKenji}/messages`, {
              text: 'WEB_OPERATOR_FOLLOWUP',
            });
            await new Promise((r) => setTimeout(r, 150));
            ok(webResume.status === 202 && sawWebResumeModelCall, '[外部会话落盘脏键导致 Web 续聊 0ms 复读异常]');
          } finally { await wsApp.close(); }
        });
      });
    });
}

/** 验证 Antigravity 多账号归并、双池（Claude / Gemini）实时额度解析、远端 401 鉴权与零凭证/路径泄漏。 */
export async function 检查Antigravity双池额度探测(params: {
  readonly errors: string[];                                      /** 契约违例消息收集数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** 提取 Fastify 实例回调 */
}): Promise<void> {
  const { errors, getFastify } = params;
  const ok = h.mkOk(errors);
  const tok = 'probe_agy_quota_tok_117';
  const rawEmail = 'boss_secret_acct@gmail.com';
  const rawEmail2 = 'second_acct@gmail.com';
  const fakeAccessToken = 'ya29.probe-secret-access-token-do-not-leak';
  const fakeRefreshedToken = 'ya29.probe-refreshed-secret-token-acct2';
  const fakeSecret = 'GOCSPX-AbCdEfGhIjKlMnOpQrStUvWxYz01';

  await h.withLocalServer(async (req, res) => {
    const reqUrl = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (reqUrl.includes('/oauth2/token')) {
      res.end(JSON.stringify({ access_token: fakeRefreshedToken, expires_in: 3599 }));
      return;
    }
    if (reqUrl.includes('loadCodeAssist')) {
      const auth = String(req.headers.authorization ?? '');
      if (auth.includes('expired-acct2-token')) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.end(JSON.stringify({
        cloudaicompanionProject: 'proj-probe-117',
        paidTier: { name: 'Google AI Ultra' },
      }));
      return;
    }
    if (reqUrl.includes('retrieveUserQuotaSummary')) {
      res.end(JSON.stringify({
        groups: [
          {
            displayName: 'Claude',
            buckets: [
              { bucketId: '3p-5h', remainingFraction: 1 },
              { bucketId: '3p-weekly', remainingFraction: 0.3, resetTime: '2026-12-15T08:40:00Z' },
            ],
          },
        ],
      }));
      return;
    }
    if (reqUrl.includes('fetchAvailableModels')) {
      res.end(JSON.stringify({
        models: {
          'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-10T11:44:00Z' } },
          'gemini-3.1-pro-high': { quotaInfo: { remainingFraction: 0.978, resetTime: '2026-12-10T11:44:00Z' } },
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  }, async (mockBaseUrl) => {
    await h.withTempDir('jb-agy-quota-', async (tempDir) => {
      const acct1Root = path.join(tempDir, 'acct1');
      const exe1Path = path.join(acct1Root, 'bin', 'agy1.exe');
      const oauth1Dir = path.join(acct1Root, 'home', '.gemini', 'antigravity-cli');
      fs.mkdirSync(path.dirname(exe1Path), { recursive: true });
      fs.mkdirSync(oauth1Dir, { recursive: true });
      fs.writeFileSync(path.join(oauth1Dir, 'antigravity-oauth-token'), JSON.stringify({
        id_token_email: rawEmail,
        token: {
          access_token: fakeAccessToken,
          refresh_token: '1//probe-refresh-secret-1',
          expiry: new Date(Date.now() + 3600_000).toISOString(),
        },
      }), 'utf8');

      const acct2Root = path.join(tempDir, 'acct2');
      const exe2Path = path.join(acct2Root, 'bin', 'agy2.exe');
      const oauth2Dir = path.join(acct2Root, 'home', '.gemini', 'antigravity-cli');
      fs.mkdirSync(path.dirname(exe2Path), { recursive: true });
      fs.mkdirSync(oauth2Dir, { recursive: true });
      fs.writeFileSync(path.join(acct2Root, 'bin', 'agy.exe'), `padding-${fakeSecret}-tail`, 'latin1');
      fs.writeFileSync(path.join(oauth2Dir, 'antigravity-oauth-token'), JSON.stringify({
        id_token_email: rawEmail2,
        token: {
          access_token: 'expired-acct2-token',
          refresh_token: '1//probe-refresh-secret-2',
          expiry: new Date(Date.now() - 3600_000).toISOString(),
        },
      }), 'utf8');

      const yamlText = [
        `server:\n  token: ${tok}`,
        'providers:',
        `  agy_acp: { api: agy-acp, base_url: ${JSON.stringify(exe1Path)}, proxy: direct, models: [claude-opus-5-5-high] }`,
        `  agy_cli: { api: agy-cli, base_url: ${JSON.stringify(exe1Path)}, proxy: direct, models: [gemini-3.1-pro-high] }`,
        `  agy_acp_acct2: { api: agy-acp, base_url: ${JSON.stringify(exe2Path)}, proxy: direct, models: [claude-opus-5-5-high] }`,
        'bots:',
        '  - { id: agy-bot, name: 探针助手, model: agy_acp/claude-opus-5-5-high, workspace: default }',
      ].join('\n');

      const prevEnv = process.env.JIMUBOTS_AGY_CLOUDCODE_BASE;
      const prevOAuth = process.env.JIMUBOTS_AGY_OAUTH_TOKEN_URL;
      process.env.JIMUBOTS_AGY_CLOUDCODE_BASE = mockBaseUrl;
      process.env.JIMUBOTS_AGY_OAUTH_TOKEN_URL = `${mockBaseUrl}/oauth2/token`;
      try {
        await h.withProbeApp({
          prefix: 'jb-agy-quota-app-',
          configYaml: yamlText,
          webApi: { enabled: true, port: 0, autoListen: false },
          getFastify,
        }, async ({ fastify: f }) => {
          if (!f) { ok(false, '[AgyQuota探针] 缺少 Fastify 实例'); return; }
          const unauth = await f.inject({
            method: 'GET', url: '/api/providers/agy-quota?refresh=1', remoteAddress: '10.20.30.40',
          });
          const authed = await h.injectJson(f, {
            method: 'GET', url: '/api/providers/agy-quota?refresh=1',
            remoteAddress: '10.20.30.40', headers: { authorization: `Bearer ${tok}` },
          });
          const accounts = h.toObjList(authed.body.accounts);
          const acct1 = accounts[0] ?? {};
          const acct2 = accounts[1] ?? {};
          const claude = h.obj(acct1.claude);
          const gemini = h.obj(acct1.gemini);
          const c5h = h.obj(claude.fiveHour);
          const cWk = h.obj(claude.weekly);
          const g5h = h.obj(gemini.fiveHour);
          ok(
            unauth.statusCode === 401
            && authed.status === 200
            && authed.body.ok === true
            && Number(authed.body.totalAccounts) === 2
            && Number(authed.body.totalAcpProviders) === 2
            && Number(authed.body.totalCliProviders) === 1
            && h.field(acct1, 'accountId') === 'acct1'
            && h.field(acct1, 'status') === 'ok'
            && h.field(acct1, 'planName') === 'Google AI Ultra'
            && h.field(acct1, 'maskedEmail') === 'bo***@gmail.com'
            && h.field(acct2, 'accountId') === 'acct2'
            && h.field(acct2, 'status') === 'ok'
            && h.field(acct2, 'maskedEmail') === 'se***@gmail.com'
            && Number(c5h.remainingPercent) === 100
            && Number(cWk.remainingPercent) === 30
            && Number(g5h.remainingPercent) === 98,
            `[AgyQuota双池接口解析异常] status=${String(authed.status)} body=${authed.raw.slice(0, 320)}`,
          );
          ok(
            !authed.raw.includes(fakeAccessToken)
            && !authed.raw.includes(fakeRefreshedToken)
            && !authed.raw.includes(fakeSecret)
            && !authed.raw.includes('probe-refresh-secret')
            && !authed.raw.includes(rawEmail)
            && !authed.raw.includes(rawEmail2),
            '[AgyQuota接口泄漏了 OAuth 令牌、密钥或未脱敏邮箱]',
          );
          h.assertNoHostPathLeak(errors, 'GET /api/providers/agy-quota', authed.raw);
          ok(agyQuotaProbe.maskAccountEmail('ab@example.com') === 'ab***@example.com', '[邮箱脱敏纯函数异常]');
          const parsedCli = agyQuotaProbe.parseAgyCliUsageJson(JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4992365, reset_time: '2026-12-12T21:52:45Z' },
                      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.953616, reset_time: '2026-12-10T15:17:15Z' },
                    ],
                  },
                  {
                    name: 'Claude and GPT models',
                    buckets: [
                      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.2716295, reset_time: '2026-12-17T01:53:45Z' },
                      { id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-10T14:40:04Z' },
                    ],
                  },
                ],
              },
            },
          }));
          ok(
            parsedCli.ok
            && parsedCli.gemini.weekly?.remainingPercent === 50
            && parsedCli.gemini.fiveHour?.remainingPercent === 95
            && parsedCli.claude.weekly?.remainingPercent === 27
            && parsedCli.claude.fiveHour?.remainingPercent === 0,
            '[parseAgyCliUsageJson 官方四桶解析断言失败]',
          );
        });
      } finally {
        if (prevEnv === undefined) delete process.env.JIMUBOTS_AGY_CLOUDCODE_BASE;
        else process.env.JIMUBOTS_AGY_CLOUDCODE_BASE = prevEnv;
        if (prevOAuth === undefined) delete process.env.JIMUBOTS_AGY_OAUTH_TOKEN_URL;
        else process.env.JIMUBOTS_AGY_OAUTH_TOKEN_URL = prevOAuth;
      }
    });
  });
}

//==========================================================
//  7. 独立可插拔「模型树」因果认知插件闭环探针
//==========================================================

/** 校验独立模型树插件的鉴权边界、默认示例树、CRUD、中转提炼、只读知识库导入与 AI 工具闭环。 */
export async function 检查模型树独立插件闭环(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const tok = 'model-tree-probe-token-2026';
  const cfg = `server:\n  token: ${tok}\nbots:\n  - { id: demo-bot, name: 助手, model: demo/m1, workspace: default }`;

  await h.withProbeApp({
    prefix: 'jimu-model-tree-probe-',
    configYaml: cfg,
    withWeb: true,
    getFastify,
  }, async ({ app, fastify: f }) => {
    const fInst = f!;
    // 1. 健康检查导航声明 + 远端鉴权拦截 + 默认示例树校验
    const health = await h.req(fInst, 'GET', '/api/health');
    const navs = Array.isArray(health.body.enabledNavs) ? health.body.enabledNavs : [];
    const caps = h.obj(health.body.capabilities);
    ok(health.status === 200 && navs.includes('model-tree') && caps.modelTree === true,
      '[模型树 /api/health 导航与能力声明缺失]');

    const unauth = await fInst.inject({
      method: 'GET', url: '/api/model-tree/snapshot', remoteAddress: '10.20.30.40',
    });
    const authed = await h.injectJson(fInst, {
      method: 'GET', url: '/api/model-tree/snapshot', remoteAddress: '10.20.30.40',
      headers: { authorization: `Bearer ${tok}` },
    });
    const trees = h.toObjList(authed.body.trees);
    const nodes = h.toObjList(authed.body.nodes);
    const clips = h.toObjList(authed.body.clips);
    const activeTreeId = h.field(h.obj(trees[0]), 'id');
    ok(unauth.statusCode === 401 && authed.status === 200 && activeTreeId.length > 0
      && trees.length >= 2 && nodes.length >= 6 && clips.length >= 2,
      `[模型树鉴权或默认示例种子异常] status=${String(authed.status)} trees=${String(trees.length)}`);

    // 2. 新建因果子因节点 + 更新节点标题与折叠状态
    const rootModel = nodes.find((n) => h.field(n, 'causalRole') === 'root');
    const rootModelId = h.field(h.obj(rootModel), 'id');
    const created = await h.req(fInst, 'POST', '/api/model-tree/nodes', {
      treeId: activeTreeId,
      parentId: rootModelId,
      title: '首单信任凭证',
      causalRole: 'cause_pos',
      truthState: 'verified',
      content: '展示真实交付案例以降低首单决策阻力',
    });
    const createdNode = h.obj(created.body.node);
    const createdId = h.field(createdNode, 'id');
    ok(created.status === 201 && createdId.startsWith('mt_') && h.field(createdNode, 'title') === '首单信任凭证',
      `[POST /api/model-tree/nodes 新建失败] ${created.raw}`);

    const edited = await h.req(fInst, 'POST', '/api/model-tree/nodes', {
      id: createdId,
      title: '首单强信任凭证',
      collapsed: true,
    });
    const editedNode = h.obj(edited.body.node);
    ok(edited.status === 200 && h.field(editedNode, 'title') === '首单强信任凭证' && editedNode.collapsed === true,
      `[POST /api/model-tree/nodes 更新失败] ${edited.raw}`);

    // 3. 中转台写入碎片 + 一键提炼升格为模型节点
    const clipRes = await h.req(fInst, 'POST', '/api/model-tree/clips', {
      treeId: activeTreeId,
      concept: '锚定效应',
      text: '先展示高客单对照锚，再给入门体验价，可显著提升首单转化。',
    });
    const clipId = h.field(h.obj(clipRes.body.clip), 'id');
    ok(clipRes.status === 201 && clipId.startsWith('mc_'), `[中转台写入失败] ${clipRes.raw}`);

    const promoRes = await h.req(fInst, 'POST', '/api/model-tree/clips', {
      promoteClipId: clipId,
      parentId: createdId,
      title: '价格锚定设计',
      causalRole: 'cause_pos',
    });
    const promoId = h.field(h.obj(promoRes.body.node), 'id');
    ok(promoRes.status === 201 && promoId.startsWith('mt_') && h.field(h.obj(promoRes.body.node), 'parentId') === createdId,
      `[中转台提炼升格失败] ${promoRes.raw}`);

    // 4. 级联删除父节点应一并清理升格的子节点
    const delRes = await h.req(fInst, 'DELETE', `/api/model-tree/nodes/${createdId}`);
    ok(delRes.status === 200 && Number(delRes.body.deletedCount) >= 2, `[级联删除节点异常] ${delRes.raw}`);

    // 5. 只读从现有知识库复制导入预览树，确认原知识库文档计数与内容零变更
    const kbCreated = await h.req(fInst, 'POST', '/api/kb/docs', {
      title: '因果验证样本卡',
      nodeType: 'knowledge',
      summary: '用于验证模型树只读复制不会修改原知识库',
    });
    const kbBefore = await h.req(fInst, 'GET', '/api/kb/docs');
    const kbBeforeCount = h.toObjList(kbBefore.body.items).length;
    const kbDocId = h.field(h.obj(kbCreated.body.item), 'id');
    const impRes = await h.req(fInst, 'POST', '/api/model-tree/import-kb', {
      parentKbId: kbDocId,
      treeTitle: '知识库只读导入验证树',
      maxNodes: 15,
    });
    const kbAfter = await h.req(fInst, 'GET', '/api/kb/docs');
    const kbAfterCount = h.toObjList(kbAfter.body.items).length;
    ok(kbCreated.status === 200 && kbDocId.length > 0 && impRes.status === 201 && Number(impRes.body.importedCount) >= 1
      && kbBeforeCount === kbAfterCount,
      `[知识库只读导入闭环异常] before=${String(kbBeforeCount)} after=${String(kbAfterCount)} imp=${impRes.raw}`);

    // 6. 验证 AI 工具 model_tree_list 与 model_tree_upsert 已注册且可执行
    const sess = h.createProbeSession(app, 'demo-bot', 'web');
    sess.row.state = 'running';
    const sig = new AbortController().signal;
    const listTool = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{ call: { id: 'tc_mt_list', name: 'model_tree_list', arguments: { treeId: activeTreeId } }, session: sess, signal: sig }],
      reason: '自检调用 model_tree_list 工具',
    });
    const upsertTool = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: {
          id: 'tc_mt_upsert',
          name: 'model_tree_upsert',
          arguments: { treeId: activeTreeId, parentId: rootModelId, title: 'AI协同追加子因', causalRole: 'gap' },
        },
        session: sess,
        signal: sig,
      }],
      reason: '自检调用 model_tree_upsert 工具',
    });
    sess.row.state = 'done';
    ok(!listTool.isError && listTool.text.includes('模型树训练') && !upsertTool.isError && upsertTool.text.includes('AI协同追加子因'),
      `[模型树 AI 工具执行异常] list=${listTool.text.slice(0, 120)} upsert=${upsertTool.text.slice(0, 120)}`);
  });
}
