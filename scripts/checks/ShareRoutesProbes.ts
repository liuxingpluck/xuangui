/**
 * 积木 AI 原生局域网开放目录 API（`ShareRoutes.ts`）全链路离线回归探针（`scripts/checks/ShareRoutesProbes.ts`）：
 * 1. 验证 `GET/PUT /api/settings/shares` 原子落盘 `config.yaml` 与热重载持久化；
 * 2. 验证非回环必须鉴权、公网未鉴权 401、关闭免令牌后 Bearer 鉴权切换与零宿主机路径泄漏；
 * 3. 验证 `/api/shares/:id/{list,stat,read,search,write,mkdir,delete}`、Range 206 流式读取、PUT 流式上传、
 *    只读目录写删拒 403、越界 `..` 拦截与符号链接逃逸防护；
 * 4. 核心导出：`检查开放目录接口闭环`。
 * 上游调用方：`CheckSuiteRegistry.ts`；下游依赖：`ProbeHarness.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as h from './ProbeHarness.ts';


// ======================================= 1. 局域网开放目录读写与安全边界全链路探针 =======================================

/** 校验局域网开放目录配置持久化、私网鉴权隔离、流式读写及路径安全护栏。 */
export async function 检查开放目录接口闭环({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  await h.withTempDir('jimu-shares-probe-', async (tempDir) => {
    // 1. 准备隔离数据目录、可读写目录、只读目录与越界敏感文件
    const [dataDir, rwDir, roDir] = ['data', 'share-rw', 'share-ro'].map((n) => path.join(tempDir, n));
    const outsideSecret = path.join(tempDir, 'outside-secret.txt');
    const configPath = path.join(dataDir, 'config.yaml');
    h.writeFiles(tempDir, {
      'share-ro/readme.txt': 'readonly-hello',
      'outside-secret.txt': 'DO_NOT_LEAK',
      'data/config.yaml': `server:\n  token: share-probe-secret-token\n${h.DEFAULT_PROBE_YAML}`,
    });
    fs.mkdirSync(rwDir, { recursive: true });
    let symCreated = false;
    try { fs.symlinkSync(outsideSecret, path.join(rwDir,
      'escape-link.txt')); symCreated = true; } catch { /* 无符号链接权限环境忽略 */ }

    await h.withApp(dataDir, { withWeb: true, getFastify, extra: { configPath,
      configYaml: undefined } }, async ({ fastify: f }) => {
      await f!.ready();
      const api = h.mkApi(f!, 'share-probe-secret-token');

      // 2. 通过管理接口保存开放目录配置并校验落盘持久化
      const putRes = await api.put('/api/settings/shares', {
        lanNoToken: true,
        items: [
          { id: 'rw', name: '可读写测试仓', path: rwDir, enabled: true, read: true, write: true, delete: true },
          { id: 'ro', name: '只读测试仓', path: roDir, enabled: true, read: true, write: false, delete: false },
          { id: 'off', name: '停用仓', path: roDir, enabled: false, read: true, write: false, delete: false },
        ],
      });
      ok(putRes.status === 200 && putRes.body.ok === true && putRes.body.lanNoToken === true, '[开放目录保存失败]');
      const diskYaml = fs.readFileSync(configPath, 'utf8');
      ok(diskYaml.includes('shared_dirs:') && diskYaml.includes('lan_no_token: true'), '[开放目录未落盘 config.yaml]');
      const getSet = await api.get('/api/settings/shares');
      ok(getSet.status === 200 && h.toObjList(getSet.body.items).length === 3, '[开放目录设置读取异常]');

      // 3. 校验公网 401 拦截、私网显式授权与元数据不泄漏宿主机路径
      const pubDeny = await api.get('/api/shares', { remoteAddress: '8.8.8.8' });
      ok(pubDeny.status === 401, `[公网未鉴权访问共享目录未拦截] status=${String(pubDeny.status)}`);
      const denied = await api.lan('GET', '/api/shares');
      ok(denied.status === 401, '[非回环地址即使打开局域网开关也必须鉴权]');
      const badLocal = await api.get('/api/shares?token=bad');
      ok(badLocal.status === 401, '[本机错误凭据不能回退免令牌]');
      const authorization = 'Bearer share-probe-secret-token';
      const lan = (method: Parameters<typeof api.lan>[0], url: string, payload?: Record<string, unknown>) =>
        api.lan(method, url, payload, { headers: { authorization } });
      const lanList = await lan('GET', '/api/shares');
      ok(lanList.status === 200 && h.toObjList(lanList.body.shares).length === 2, '[私网局域网列举已启用共享目录失败]');
      h.assertNoHostPathLeak(errors, 'GET /api/shares', lanList.raw);

      // 4. 校验 mkdir / JSON 写追加 / PUT 流式二进制写 / list / stat / search / text & Range 读取 / delete 闭环
      const mkRes = await lan('POST', '/api/shares/rw/mkdir', { path: 'nested/sub' });
      ok(mkRes.status === 200 && mkRes.body.created === true, '[开放目录 mkdir 失败]');
      const w1 = await lan('POST', '/api/shares/rw/write', { path: 'nested/sub/note.txt', content: 'hello-' });
      const w2 = await lan('POST', '/api/shares/rw/write', { path: 'nested/sub/note.txt',
        content: 'xgai', append: true });
      ok(w1.status === 200 && w2.status === 200, '[开放目录 JSON 写入/追加失败]');

      const putBin = await api.raw('PUT', '/api/shares/rw/write?path=bin/raw.bin', {
        remoteAddress: h.LAN_IP, headers: { authorization, 'content-type': 'application/octet-stream' },
        payload: Buffer.from([0x00, 0x01, 0x02, 0x03, 0x41, 0x42, 0x43, 0x44]),
      });
      ok(putBin.statusCode === 200 && h.parseJsonObj(putBin.body).bytesWritten === 8, '[开放目录 PUT 流式写入失败]');

      const textRead = await lan('GET', '/api/shares/rw/read?path=nested/sub/note.txt&mode=text');
      ok(textRead.status === 200 && textRead.body.content === 'hello-xgai', '[开放目录文本读取内容不符]');
      const rangeRead = await api.raw('GET', '/api/shares/rw/read?path=bin/raw.bin',
        { remoteAddress: h.LAN_IP, headers: { authorization, range: 'bytes=4-7' } });
      ok(rangeRead.statusCode === 206 && rangeRead.body === 'ABCD', '[开放目录 Range 206 流式读取失败]');

      const listRes = await lan('GET', '/api/shares/rw/list?path=nested');
      ok(listRes.status === 200 && h.toObjList(listRes.body.entries).length === 1, '[开放目录 list 失败]');
      const statRes = await lan('GET', '/api/shares/rw/stat?path=nested/sub/note.txt');
      ok(statRes.status === 200 && statRes.body.type === 'file' && statRes.body.size === 10, '[开放目录 stat 失败]');
      const searchRes = await lan('POST', '/api/shares/rw/search', { query: 'note', ext: '.txt' });
      const matches = h.toObjList(searchRes.body.matches);
      ok(searchRes.status === 200 && matches.length === 1 && matches[0]?.relPath === 'nested/sub/note.txt',
        '[开放目录 search 失败]');
      const delRes = await lan('DELETE', '/api/shares/rw/delete?path=nested/sub/note.txt');
      ok(delRes.status === 200 && delRes.body.deleted === true, '[开放目录 delete 失败]');

      // 5. 校验只读写删拒 403、停用目录拒 403、路径越界与符号链接逃逸拦截及关闭免令牌切换
      const [roWrite, roDel, offList] = await Promise.all([
        lan('POST', '/api/shares/ro/write', { path: 'deny.txt', content: 'x' }),
        lan('DELETE', '/api/shares/ro/delete?path=readme.txt'),
        lan('GET', '/api/shares/off/list'),
      ]);
      ok(roWrite.status === 403 && roDel.status === 403 && offList.status === 403, '[只读或停用目录权限拦截失效]');

      for (const evil of ['../outside-secret.txt', 'a/../../outside-secret.txt', 'bad%00name.txt']) {
        const res = await lan('GET', `/api/shares/rw/read?path=${evil}`);
        ok(res.status === 400 || res.status === 403, `[开放目录越界路径未拦截] ${evil} -> ${String(res.status)}`);
        h.assertNoHostPathLeak(errors, `evil share read ${evil}`, res.raw);
      }
      if (symCreated) {
        const symRes = await lan('GET', '/api/shares/rw/read?path=escape-link.txt');
        ok(symRes.status === 403, `[开放目录符号链接逃逸未拦截] status=${String(symRes.status)}`);
      }

      const link = path.join(rwDir, 'alias');
      fs.symlinkSync(roDir, link, 'junction');
      const unlinked = await lan('DELETE', '/api/shares/rw/delete?path=alias');
      ok(unlinked.status === 200 && !fs.existsSync(link) && fs.existsSync(path.join(roDir, 'readme.txt')),
        '[删除共享目录链接只允许解除链接自身]');
      const invalidRange = await api.raw('GET', '/api/shares/rw/read?path=bin/raw.bin', {
        headers: { range: 'bytes=-' },
      });
      ok(invalidRange.statusCode === 416 && invalidRange.headers['content-range'] === 'bytes */8',
        '[共享目录非法 Range 响应不完整]');

      fs.writeFileSync(path.join(rwDir, 'empty.bin'), '');
      const empty = await api.raw('GET', '/api/shares/rw/read?path=empty.bin', { headers: { range: 'bytes=-4' } });
      ok(empty.statusCode === 416 && empty.headers['content-range'] === 'bytes */0', '[空文件非法 Range 未拒绝]');

      const disableLan = await api.put('/api/settings/shares', {
        lanNoToken: false,
        items: [{ id: 'ro', name: '只读测试仓', path: roDir, enabled: true, read: true, write: false, delete: false }],
      });
      ok(disableLan.status === 200 && disableLan.body.lanNoToken === false, '[关闭局域网免令牌失败]');
      const lanDeny = await api.lan('GET', '/api/shares');
      const lanBearerOk = await api.lan('GET', '/api/shares', undefined,
        { headers: { authorization: 'Bearer share-probe-secret-token' } });
      ok(lanDeny.status === 401 && lanBearerOk.status === 200, '[关闭免令牌后 Bearer 鉴权切换异常]');
    });
  });
}
