/** 离线验证公开下载与受限文件访问。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import fastify from 'fastify';
import type { Bus } from '../../src/Bus.ts';
import { registerReleaseCenterRoutes } from '../../src/plugins/ch_web_api/ReleaseCenterRoutes.ts';
import * as h from './ProbeHarness.ts';


const token = 'release-probe-boss';
const apk = 'ear-mobile-latest.apk';
const body = '0123456789abcdef';
const appRoute = '/api/app/ear-mobile';
type Api = ReturnType<typeof h.mkApi>;
type Check = ReturnType<typeof h.mkOk>;


/** 仅在 Windows 无创建文件链接权限时跳过，目录联接始终覆盖。 */
function tryLink(source: string, link: string): boolean {
  try {
    fs.symlinkSync(source, link, 'file');
    return true;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EPERM') return false;
    throw err;
  }
}

async function verifyPublicRelease(api: Api, root: string, ok: Check) {
  const sha256 = 'a'.repeat(64);
  const apps = [
    { filename: 'setup.exe', status: 'available', sha256 },
    { filename: 'future.exe', status: 'coming_soon' },
    { filename: 'pending.exe', status: 'available', available: false },
    { filename: 'demo.zip', status: 'available', sha256: 'broken' },
    { filename: 'alias.zip', status: 'available' },
    { filename: 'large.zip', status: 'available' },
  ];
  const manifest = path.join(root, 'manifest.json');
  const outside = path.join(root, '..', 'outside.zip');
  fs.writeFileSync(outside, body);
  for (const file of ['setup.exe', 'future.exe', 'pending.exe', 'demo.zip', 'unknown.zip']) {
    fs.writeFileSync(path.join(root, file), body);
  }
  const fileLink = tryLink(outside, path.join(root, 'alias.zip'));
  const future = '/releases/future.exe';
  for (const shape of [apps, { ...apps }]) {
    fs.writeFileSync(manifest, JSON.stringify({ apps: shape }));
    const summary = await api.proxied('GET', '/api/releases/manifest');
    const alternate = await api.proxied('GET', '/releases/manifest.json');
    const rows = h.toObjList(summary.body.apps);
    ok(summary.status === 200 && alternate.status === 200 && summary.raw === alternate.raw,
      '[公开下载清单双入口不一致]');
    ok(rows[0]?.available === true && rows[1]?.available === false && rows[1]?.downloadUrl === '',
      '[未发布安装包被标记为可下载]');
  }
  const hidden = await api.proxied('GET', future);
  const disabled = await api.get('/releases/pending.exe');
  ok(hidden.status === 404 && disabled.status === 404, '[待发布或停用的安装包仍可直下]');
  for (const file of ['..%2Foutside.zip', '.hidden', 'bad%00.zip', 'unknown.zip']) {
    const response = await api.proxied('GET', '/releases/' + file);
    ok([400, 404].includes(response.status), '[非法安装包名称放行] ' + file);
  }
  if (fileLink) {
    const alias = await api.get('/releases/alias.zip');
    ok(alias.status === 404, '[安装包链接越界]');
  }
  const download = await api.proxied('GET', '/releases/setup.exe');
  ok(download.status === 200 && download.raw === body && download.headers['x-content-sha256'] === sha256
    && download.headers['accept-ranges'] === 'bytes' && download.headers['x-content-type-options'] === 'nosniff',
  '[公开安装包二进制或安全响应头异常]');
  const badHash = await api.get('/releases/demo.zip');
  ok(badHash.status === 200 && !badHash.headers['x-content-sha256'], '[畸形 SHA256 被写入响应头]');
  for (const [range, expected] of [['0-3', '0123'], ['4-', body.slice(4)], ['-4', 'cdef']] as const) {
    const part = await api.get('/releases/setup.exe', { headers: { range: 'bytes=' + range } });
    ok(part.status === 206 && part.raw === expected, '[下载 Range 内容错误] ' + range);
  }
  for (const range of ['-', '999999-', '5-2', '-0', '0-1,3-4']) {
    const bad = await api.get('/releases/setup.exe', { headers: { range: 'bytes=' + range } });
    ok(bad.status === 416 && bad.headers['content-range'] === 'bytes */16', '[无效 Range 放行] ' + range);
  }
  fs.renameSync(manifest, manifest + '.old');
  if (tryLink(manifest + '.old', manifest)) {
    const linked = await api.get('/releases/setup.exe');
    ok(linked.status === 404, '[清单链接仍可发布文件]');
    fs.unlinkSync(manifest);
  }
  fs.writeFileSync(manifest, JSON.stringify({ apps, note: 'a'.repeat(1024 * 1024) }));
  const large = await api.get('/releases/setup.exe');
  ok(large.status === 404, '[清单超过 1 MiB 未拦截]');
  fs.unlinkSync(manifest);
  fs.renameSync(manifest + '.old', manifest);
  const aliasDir = path.join(root, '..', 'release-alias');
  fs.symlinkSync(root, aliasDir, 'junction');
  await h.withEnv({ XGAI_RELEASES_DIR: aliasDir }, async () => {
    const alias = await api.get('/releases/setup.exe');
    ok(alias.status === 404, '[发布根目录链接未拦截]');
  });
}

async function verifyInterruptedDownloads(bus: Bus, root: string, ok: Check) {
  const app = fastify();
  let observed = 0;
  let closed = 0;
  app.addHook('onSend', async (_req, _reply, payload) => {
    if (payload instanceof Readable) {
      observed += 1;
      payload.once('close', () => { closed += 1; });
    }
    return payload;
  });
  registerReleaseCenterRoutes({ app, bus });
  const target = path.join(root, 'large.zip');
  fs.writeFileSync(target, '');
  fs.truncateSync(target, 8 * 1024 * 1024);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法获取离线下载监听端口');
  const url = 'http://127.0.0.1:' + String(addr.port) + '/releases/large.zip';
  try {
    for (let n = 0; n < 3; n += 1) {
      const control = new AbortController();
      const response = await fetch(url, { signal: control.signal, headers: { connection: 'close' } });
      const first = await response.body?.getReader().read();
      ok(response.status === 200 && !!first?.value?.length, '[TCP 中断探针未收到首块]');
      control.abort();
    }
    const released = await h.waitUntil(() => observed === 3 && closed === 3);
    ok(released, '[中断安装包下载后文件流未释放]');
  } finally {
    await app.close();
  }
}

async function verifyApp(api: Api, tempDir: string, ok: Check) {
  const root = path.join(tempDir, 'app_releases');
  const folder = path.join(root, 'ear-mobile');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, apk), body);
  fs.writeFileSync(path.join(folder, 'manifest.json'), '{invalid');
  for (const suffix of ['', '/version', '/download']) {
    const guest = await api.proxied('GET', appRoute + suffix);
    const wrong = await api.get(appRoute + suffix + '?token=wrong');
    ok(guest.status === 401 && wrong.status === 401, '[应用发布未拒绝匿名或错误凭据] ' + suffix);
  }
  const version = await api.proxied('GET', appRoute + '/version', { token });
  ok(version.status === 200 && version.body.versionCode === 1 && version.body.fileName === apk,
    '[应用清单解析异常未安全降级]');
  const html = await api.proxied('GET', appRoute + '?token=' + token);
  const ticket = /download\?ticket=([a-f0-9]+)/u.exec(html.raw)?.[1];
  ok(html.status === 200 && !html.raw.includes(token) && !html.raw.includes('?token=') && !!ticket,
    '[应用下载页泄漏长期凭据或未签发短期票据]');
  const download = await api.proxied('GET', appRoute + '/download?ticket=' + String(ticket), {
    extra: { headers: { range: 'bytes=-4' } },
  });
  ok(download.status === 206 && download.raw === 'cdef' && download.headers['x-content-type-options'] === 'nosniff',
    '[应用下载后缀 Range 或响应头异常]');
  fs.symlinkSync(folder, path.join(root, 'ear-alias'), 'junction');
  fs.writeFileSync(path.join(folder, 'ear-alias-latest.apk'), body);
  const alias = await api.get('/api/app/ear-alias/download');
  ok(alias.status === 404, '[应用链接跨目录访问未拦截]');
  const original = path.join(folder, apk);
  fs.renameSync(original, original + '.old');
  if (tryLink(original + '.old', original)) {
    const unsafe = await api.get(appRoute + '/download');
    ok(unsafe.status === 404, '[应用安装包软链接未拦截]');
  }
}

async function verifyInspect(api: Api, root: string, errors: string[]) {
  const ok = h.mkOk(errors);
  const inspect = (name: string) => api.proxied('GET', '/api/fs/inspect?path='
    + encodeURIComponent(path.resolve(root, name)), { token });
  fs.writeFileSync(path.join(root, 'large.txt'), 'a'.repeat(220_000));
  fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([65, 0, 66]));
  fs.writeFileSync(path.join(root, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(path.join(root, 'big.png'), Buffer.alloc(530_000));
  const text = await inspect('large.txt');
  const binary = await inspect('binary.dat');
  const png = await inspect('logo.png');
  const large = await inspect('big.png');
  ok(text.status === 200 && text.body.truncated === true && h.str(text.body.content).length === 204800,
    '[文本预览截断错误]');
  ok(binary.body.binary === true && h.str(png.body.imageDataUrl).startsWith('data:image/png')
    && !!large.body.note, '[图片或二进制预览异常]');
  const short = path.join(root, 'short.txt');
  fs.writeFileSync(short, 'before');
  const handle = await fs.promises.open(short, 'r');
  const proto = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  const original = Reflect.get(proto, 'read');
  const truncate = function(this: typeof handle, ...args: unknown[]) {
    fs.truncateSync(short, 2);
    return Reflect.apply(original, this, args) as Promise<unknown>;
  };
  Reflect.set(proto, 'read', truncate);
  try {
    const clipped = await inspect('short.txt');
    ok(clipped.body.content === 'be', '[并发缩短文件时出现预读缓冲尾部垃圾]');
  } finally {
    Reflect.set(proto, 'read', original);
  }
  fs.symlinkSync(path.dirname(root), path.join(root, 'outside'), 'junction');
  const escaped = tryLink(path.join(root, '..', 'outside.zip'), path.join(root, 'escape-file.zip'));
  const blocked = ['.env', '.ssh/id_rsa', 'config.yaml', 'jimubots.db', 'CON', 'x.txt:ads'];
  const extraEscapes = escaped ? ['escape-file.zip'] : [];
  for (const name of [...blocked, '../outside.zip', 'outside/outside.zip', ...extraEscapes]) {
    const denied = await inspect(name);
    ok([400, 403].includes(denied.status), '[敏感文件未拒绝] ' + name + ' ' + String(denied.status));
    h.assertNoHostPathLeak(errors, '拒绝文件预览', denied.raw);
  }
  for (let i = 0; i < 205; i += 1) fs.writeFileSync(path.join(root, 'file-' + String(i)), '');
  const dir = await inspect('.');
  ok(dir.status === 200 && dir.body.truncated === true && h.toObjList(dir.body.entries).length === 200,
    '[文件夹预览未按 200 项截断]');
  for (const credential of [token, 'release-worker', 'release-guest']) {
    const denied = await api.proxied('POST', '/api/fs/open-local', { token: credential });
    ok(denied.status === 403, '[反代或者非主人可调用本机打开接口]');
  }
}


/** 软件分发、应用更新和文件预览的独立离线回归。 */
export async function 检查发布与文件预览({ getFastify, errors }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withTempDir('xg-release-probe-', async (tempDir) => {
    const root = path.join(tempDir, 'packages');
    fs.mkdirSync(root);
    const configYaml = [
      h.DEFAULT_PROBE_YAML, 'server:', '  token: ' + token, '  worker_token: release-worker',
      '  invited_users: [{ id: reader, token: release-guest, allowedWorkspaces: [default], allowedBots: [demo-bot] }]',
      '  fs_inspect_roots: [' + JSON.stringify(root) + ']',
    ].join('\n');
    await h.withEnv({ XGAI_RELEASES_DIR: root }, () => h.withApp(tempDir, {
      configYaml, withWeb: true, getFastify,
    }, async ({ fastify: server, app }) => {
      const api = h.mkApi(server!);
      await verifyPublicRelease(api, root, ok);
      await verifyApp(api, tempDir, ok);
      await verifyInspect(api, root, errors);
      await verifyInterruptedDownloads(app.bus, root, ok);
    }));
  });
}
