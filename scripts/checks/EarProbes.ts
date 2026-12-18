/** 随听无需外部设备、外部模型与调度进程的离线探针。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import fastify from 'fastify';
import type { Bus } from '../../src/Bus.ts';
import * as httpCore from '../../src/plugins/ch_web_api/HttpCore.ts';
import { registerEarSyncRoutes } from '../../src/plugins/ch_web_api/EarSyncRoutes.ts';
import { pruneAudioOverQuota } from '../../src/plugins/ch_web_api/EarArchive.ts';
import { scrubSecretText } from '../../src/utils/RecordUtils.ts';
import * as h from './ProbeHarness.ts';


async function verifyScanner(ok: ReturnType<typeof h.mkOk>) {
  let online = false;
  const bus = {
    ReadVal: () => ({ raw: {} }),
    CallFn: ({ fn }: { fn: string }) => {
      if (fn === 'isPluginOnline') return online;
      if (fn === 'listJobs') return { jobs: [{ id: 'scan', name: '随听知识库自动提炼清单' }] };
      if (fn === 'triggerJobNow') return { sessionId: 'scanner-session' };
      throw new Error('未预期的调度调用 ' + fn);
    },
  } as unknown as Bus;
  const app = fastify();
  try {
    registerEarSyncRoutes({ app, bus });
    const api = h.mkApi(app);
    const off = await api.post('/api/ear/scan-now');
    online = true;
    const on = await api.post('/api/ear/scan-now');
    ok(off.status === 503 && on.status === 200 && on.body.sessionId === 'scanner-session', '[随听手动扫描状态异常]');
  } finally {
    await app.close();
  }
}

async function verifyFailedPrune(root: string, ok: ReturnType<typeof h.mkOk>) {
  const file = path.join(root, 'quota.m4a');
  fs.writeFileSync(file, '');
  const size = 11 * 1024 * 1024;
  fs.truncateSync(file, size);
  const total = await pruneAudioOverQuota(root, 10, async () => {
    throw new Error('离线验证文件删除失败');
  });
  ok(total === size && fs.existsSync(file), '[音频删除失败后提前扣减了配额]');
}


/** 校验随听配对授权、压缩音频校验、断点回放和配额。 */
export async function 检查随听安全({ errors, getFastify }: h.ProbeInput): Promise<void> {
  const ok = h.mkOk(errors);
  await verifyScanner(ok);
  await h.withTempDir('ear-quota-', (tempDir) => verifyFailedPrune(tempDir, ok));
  await h.withProbeApp({ prefix: 'ear-pairings-', getFastify, withWeb: true }, async ({ fastify: server }) => {
    const api = h.mkApi(server!);
    const code = 'XG-LEON-01';
    const uid = 'ear-demo';
    const settings = '/api/ear/pairings';
    const ingest = (audioBase64: string) => api.proxied('POST', '/api/ear/ingest', {
      extra: { payload: {
        code, transcripts: [{ uid, timestampMs: Date.UTC(2026, 11, 17), text: '今日随听', audioBase64 }],
      } },
    });
    const missing = await api.get(settings);
    const blocked = await ingest('');
    ok(h.toObjList(missing.body.items).length === 0 && blocked.status === 401, '[未配置时对接码可用]');
    await api.put(settings, { items: [{ code }] });
    const invalid = await ingest(Buffer.from('invalid mp4').toString('base64'));
    const large = await ingest(Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64'));
    ok(invalid.status === 400 && large.status === 413, '[随听错误容器或超大录音未阻断]');
    const clip = Buffer.from('00000014667479704d3441200000000069736f6d', 'hex');
    const accepted = await ingest(clip.toString('base64'));
    ok(accepted.status === 200 && accepted.body.audioSaved === 1, '[显式启用对接码后录音写入异常]');
    const url = '/api/ear/audio/' + code + '/2026-12-17/' + uid + '.m4a?code=' + code;
    const range = (value: string) => api.proxied('GET', url, { extra: { headers: { range: value } } });
    const suffix = await range('bytes=-4');
    const invalidRange = await range('bytes=999999-');
    ok(suffix.status === 206 && suffix.raw === 'isom' && invalidRange.status === 416
      && invalidRange.headers['content-range'] === 'bytes */20', '[录音 Range 处理异常]');
    ok(!httpCore.脱敏请求网址(url).includes(code) && !scrubSecretText({ text: url }).includes(code), '[随听码未脱敏]');
    await api.put(settings, { items: [{ code, enabled: false, acceptAudio: false }] });
    const edit = await api.put(settings, { items: [{ code, label: '只改名称' }] });
    const rule = h.toObjList(edit.body.items)[0];
    const deniedWrite = await ingest('');
    const deniedRead = await range('bytes=-4');
    ok(rule?.enabled === false && rule.acceptAudio === false && deniedWrite.status === 401 && deniedRead.status === 401,
      '[修改标签后静默恢复了停用码或录音权限]');
  });
}
