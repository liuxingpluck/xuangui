/**
 * 积木 AI 原生局域网开放目录 API（`ShareRoutes.ts`）全链路离线回归探针（`scripts/checks/ShareRoutesProbes.ts`）：
 * 1. 验证 `GET/PUT /api/settings/shares` 原子落盘 `config.yaml` 与热重载持久化；
 * 2. 验证私网局域网免令牌直连、公网未鉴权 401、关闭免令牌后 Bearer 鉴权切换与零宿主机路径泄漏；
 * 3. 验证 `/api/shares/:id/{list,stat,read,search,write,mkdir,delete}`、Range 206 流式读取、PUT 流式上传、
 *    只读目录写删拒 403、越界 `..` 拦截与符号链接逃逸防护；
 * 4. 核心导出：`检查开放目录接口闭环`。
 * 上游调用方：`CheckSuiteRegistry.ts`；下游依赖：`ProbeHarness.ts`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as fastify from 'fastify';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';
import * as h from './ProbeHarness.ts';

//==========================================================
//  1. 局域网开放目录读写与安全边界全链路探针
//==========================================================

/** 校验局域网开放目录配置持久化、私网鉴权隔离、流式读写及路径安全护栏。 */
export async function 检查开放目录接口闭环(input: {
  readonly errors: string[];                                          /** 错误收集数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance;     /** Fastify 实例提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);

  await h.withTempDir('jimu-shares-probe-', async (tempDir) => {
    // 1. 准备隔离数据目录、可读写目录、只读目录与越界敏感文件
    const dataDir = path.join(tempDir, 'data');
    const rwDir = path.join(tempDir, 'share-rw');
    const roDir = path.join(tempDir, 'share-ro');
    const outsideSecret = path.join(tempDir, 'outside-secret.txt');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(rwDir, { recursive: true });
    fs.mkdirSync(roDir, { recursive: true });
    fs.writeFileSync(path.join(roDir, 'readme.txt'), 'readonly-hello', 'utf8');
    fs.writeFileSync(outsideSecret, 'DO_NOT_LEAK', 'utf8');

    let symCreated = false;
    try {
      fs.symlinkSync(outsideSecret, path.join(rwDir, 'escape-link.txt'));
      symCreated = true;
    } catch { /* 无符号链接权限环境忽略 */ }

    const configPath = path.join(dataDir, 'config.yaml');
    const initYaml = [
      'server:',
      '  token: share-probe-secret-token',
      h.DEFAULT_PROBE_YAML,
    ].join('\n');
    fs.writeFileSync(configPath, initYaml, 'utf8');

    const app = await mainEntry.createApp({
      dataDir, configPath, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      const fastifyInst = getFastify(app.ctx);
      await fastifyInst.ready();


      // 2. 通过管理接口保存开放目录配置并校验落盘持久化
      const putRes = await h.injectJson(fastifyInst, {
        method: 'PUT',
        url: '/api/settings/shares',
        payload: {
          lanNoToken: true,
          items: [
            { id: 'rw', name: '可读写测试仓', path: rwDir, enabled: true, read: true, write: true, delete: true },
            { id: 'ro', name: '只读测试仓', path: roDir, enabled: true, read: true, write: false, delete: false },
            { id: 'off', name: '停用仓', path: roDir, enabled: false, read: true, write: false, delete: false },
          ],
        },
      });
      ok(putRes.status === 200 && putRes.body.ok === true && putRes.body.lanNoToken === true, '[开放目录保存失败]');
      const diskYaml = fs.readFileSync(configPath, 'utf8');
      ok(diskYaml.includes('shared_dirs:') && diskYaml.includes('lan_no_token: true'), '[开放目录未落盘 config.yaml]');
      const getSet = await h.injectJson(fastifyInst, { method: 'GET', url: '/api/settings/shares' });
      const setItems = Array.isArray(getSet.body.items) ? getSet.body.items : [];
      ok(getSet.status === 200 && setItems.length === 3, '[开放目录设置读取异常]');


      // 3. 校验公网 401 拦截、私网免令牌放行与元数据不泄漏宿主机路径
      const pubDeny = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares', remoteAddress: '8.8.8.8',
      });
      ok(pubDeny.status === 401, `[公网未鉴权访问共享目录未拦截] status=${String(pubDeny.status)}`);
      const lanList = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares', remoteAddress: '192.168.3.106',
      });
      const enabledShares = Array.isArray(lanList.body.shares) ? lanList.body.shares : [];
      ok(lanList.status === 200 && enabledShares.length === 2, '[私网局域网列举已启用共享目录失败]');
      h.assertNoHostPathLeak(errors, 'GET /api/shares', lanList.raw);


      // 4. 校验 mkdir / JSON 写追加 / PUT 流式二进制写 / list / stat / search / text & Range 读取 / delete 闭环
      const mkRes = await h.injectJson(fastifyInst, {
        method: 'POST', url: '/api/shares/rw/mkdir', remoteAddress: '192.168.3.106',
        payload: { path: 'nested/sub' },
      });
      ok(mkRes.status === 200 && mkRes.body.created === true, '[开放目录 mkdir 失败]');

      const w1 = await h.injectJson(fastifyInst, {
        method: 'POST', url: '/api/shares/rw/write', remoteAddress: '192.168.3.106',
        payload: { path: 'nested/sub/note.txt', content: 'hello-' },
      });
      const w2 = await h.injectJson(fastifyInst, {
        method: 'POST', url: '/api/shares/rw/write', remoteAddress: '192.168.3.106',
        payload: { path: 'nested/sub/note.txt', content: 'xgai', append: true },
      });
      ok(w1.status === 200 && w2.status === 200, '[开放目录 JSON 写入/追加失败]');

      const binPayload = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x41, 0x42, 0x43, 0x44]);
      const putBin = await fastifyInst.inject({
        method: 'PUT', url: '/api/shares/rw/write?path=bin/raw.bin', remoteAddress: '192.168.3.106',
        headers: { 'content-type': 'application/octet-stream' },
        payload: binPayload,
      });
      const putBinObj = h.parseJsonObj(putBin.body);
      ok(putBin.statusCode === 200 && putBinObj.bytesWritten === 8, '[开放目录 PUT 流式写入失败]');

      const textRead = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares/rw/read?path=nested/sub/note.txt&mode=text', remoteAddress: '192.168.3.106',
      });
      ok(textRead.status === 200 && textRead.body.content === 'hello-xgai', '[开放目录文本读取内容不符]');

      const rangeRead = await fastifyInst.inject({
        method: 'GET', url: '/api/shares/rw/read?path=bin/raw.bin', remoteAddress: '192.168.3.106',
        headers: { range: 'bytes=4-7' },
      });
      ok(rangeRead.statusCode === 206 && rangeRead.body === 'ABCD', '[开放目录 Range 206 流式读取失败]');

      const listRes = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares/rw/list?path=nested', remoteAddress: '192.168.3.106',
      });
      const listEntries = Array.isArray(listRes.body.entries) ? listRes.body.entries : [];
      ok(listRes.status === 200 && listEntries.length === 1, '[开放目录 list 失败]');

      const statRes = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares/rw/stat?path=nested/sub/note.txt', remoteAddress: '192.168.3.106',
      });
      ok(statRes.status === 200 && statRes.body.type === 'file' && statRes.body.size === 10, '[开放目录 stat 失败]');

      const searchRes = await h.injectJson(fastifyInst, {
        method: 'POST', url: '/api/shares/rw/search', remoteAddress: '192.168.3.106',
        payload: { query: 'note', ext: '.txt' },
      });
      const matches = Array.isArray(searchRes.body.matches) ? searchRes.body.matches : [];
      const firstMatch = recordUtils.toPlainObject(matches[0]);
      ok(searchRes.status === 200 && matches.length === 1 && firstMatch.relPath === 'nested/sub/note.txt',
        '[开放目录 search 失败]');

      const delRes = await h.injectJson(fastifyInst, {
        method: 'DELETE', url: '/api/shares/rw/delete?path=nested/sub/note.txt', remoteAddress: '192.168.3.106',
      });
      ok(delRes.status === 200 && delRes.body.deleted === true, '[开放目录 delete 失败]');


      // 5. 校验只读写删拒 403、停用目录拒 403、路径越界与符号链接逃逸拦截及关闭免令牌切换
      const roWrite = await h.injectJson(fastifyInst, {
        method: 'POST', url: '/api/shares/ro/write', remoteAddress: '192.168.3.106',
        payload: { path: 'deny.txt', content: 'x' },
      });
      const roDel = await h.injectJson(fastifyInst, {
        method: 'DELETE', url: '/api/shares/ro/delete?path=readme.txt', remoteAddress: '192.168.3.106',
      });
      const offList = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares/off/list', remoteAddress: '192.168.3.106',
      });
      ok(roWrite.status === 403 && roDel.status === 403 && offList.status === 403, '[只读或停用目录权限拦截失效]');

      for (const evil of ['../outside-secret.txt', 'a/../../outside-secret.txt', 'bad%00name.txt']) {
        const res = await h.injectJson(fastifyInst, {
          method: 'GET', url: `/api/shares/rw/read?path=${evil}`, remoteAddress: '192.168.3.106',
        });
        ok(res.status === 400 || res.status === 403, `[开放目录越界路径未拦截] ${evil} -> ${String(res.status)}`);
        h.assertNoHostPathLeak(errors, `evil share read ${evil}`, res.raw);
      }
      if (symCreated) {
        const symRes = await h.injectJson(fastifyInst, {
          method: 'GET', url: '/api/shares/rw/read?path=escape-link.txt', remoteAddress: '192.168.3.106',
        });
        ok(symRes.status === 403, `[开放目录符号链接逃逸未拦截] status=${String(symRes.status)}`);
      }

      const disableLan = await h.injectJson(fastifyInst, {
        method: 'PUT', url: '/api/settings/shares',
        payload: {
          lanNoToken: false,
          items: [{ id: 'ro', name: '只读测试仓', path: roDir, enabled: true, read: true, write: false, delete: false }],
        },
      });
      ok(disableLan.status === 200 && disableLan.body.lanNoToken === false, '[关闭局域网免令牌失败]');
      const lanDeny = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares', remoteAddress: '192.168.3.106',
      });
      const lanBearerOk = await h.injectJson(fastifyInst, {
        method: 'GET', url: '/api/shares', remoteAddress: '192.168.3.106',
        headers: { authorization: 'Bearer share-probe-secret-token' },
      });
      ok(lanDeny.status === 401 && lanBearerOk.status === 200, '[关闭免令牌后 Bearer 鉴权切换异常]');
    } finally {
      await app.close();
    }
  });
}
