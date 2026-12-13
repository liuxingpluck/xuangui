/**
 * 积木 AI 飞书渠道全链路/安全/运行时探针与 590 安全护栏、并发互斥、索引分页及老库迁移探针套件：
 * 1. 基于离线内存 SDK 工厂验证飞书多应用 WS 启动、白名单、复合主键去重、媒体落盘与出站回执；
 * 2. 验证敏感路径写/改/删红队拦截、双循环并发互斥、队列防丢、合帧隔离与 `maxSteps` 钳位；
 * 3. 验证持久化索引分页、可配置编辑器路径、多 Bot 三列、老库在线迁移与已有会话冷恢复续聊；
 * 4. 核心导出：`检查飞书渠道探针`、`检查590安全与并发边界`、`检查590索引编辑器与多Bot迁移`。
 * 上游调用方：`CheckSuiteRegistry.ts`；下游依赖：`ProbeHarness.ts`、`ToolsAndTraceProbes.ts`、`scripts/Db_Upgrade.js`。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as larkSdk from '@larksuiteoapi/node-sdk';
import { Database } from 'bun:sqlite';
import type * as fastify from 'fastify';
import * as dbUpgrade from '../Db_Upgrade.js';
import type { JimuApp } from '../../src/Bus.ts';
import * as mainEntry from '../../src/Flow_A1_Main.ts';
import * as feishuRt from '../../src/plugins/ch_feishu/ClientRuntime.ts';
import * as feishuDedupe from '../../src/plugins/ch_feishu/DedupeStore.ts';
import * as httpAuth from '../../src/plugins/ch_web_api/HttpCore.ts';
import * as configParser from '../../src/utils/ConfigUtils.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';
import * as h from './ProbeHarness.ts';
import { makeFeishuEvent } from './ToolsAndTraceProbes.ts';

//==========================================================
//  1. 离线飞书探针常量与内存 SDK 桩工厂
//==========================================================

/** 离线探针用虚构飞书密钥（用于验证脱敏擦除无泄漏）。 */
const PROBE_SECRET = 'sec_feishu_offline_probe_token_xyz';
/** 离线探针默认飞书应用 ID。 */
const PROBE_APP_ID = 'cli_a99999probe';
/** 格式合规的模拟飞书应用 ID（用于配置校验边界测试）。 */
const VALID_APP_ID = 'cli_a1234567890abcdef';
/** 模拟主人 `open_id`。 */
const OWNER_OID = 'ou_boss_001';
/** 模拟非白名单访客 `open_id`。 */
const GUEST_OID = 'ou_guest_002';


/** 离线飞书 SDK 桩状态集合。 */
interface OfflineSdkState {
  readonly pingTimeouts: number[]; /** 记录的 WS 心跳超时 */
  readonly replies: Record<string, unknown>[]; /** reply 调用记录 */
  readonly creates: Record<string, unknown>[]; /** create 调用记录 */
  readonly uploadedImages: Record<string, unknown>[]; /** 上传图片记录 */
  readonly uploadedFiles: Record<string, unknown>[]; /** 上传文件记录 */
  readonly reactionsAdded: string[]; /** 新增表情 ID */
  readonly reactionsDeleted: string[]; /** 删除表情 ID */
  inboundHandler: ((d: unknown) => unknown) | undefined; /** 入站回调 */
  failNextReply: boolean; /** 下次 reply 失败开关 */
  failNextMedia: boolean; /** 下次媒体下载失败开关 */
}

/** 创建离线内存飞书 SDK 工厂与观测状态。 */
function createOfflineSdk(): {
  readonly state: OfflineSdkState; /** 观测状态 */
  readonly sdkFactory: feishuRt.FeishuSdkFactory; /** SDK 工厂 */
} {
  // 1. 初始化离线飞书 SDK 观测状态与消息/媒体/表情客户端桩实现
  const state: OfflineSdkState = { pingTimeouts: [], replies: [], creates: [], uploadedImages: [], uploadedFiles: [],
    reactionsAdded: [], reactionsDeleted: [], inboundHandler: undefined, failNextReply: false, failNextMedia: false };
  const pngBuf = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const pField = (obj: unknown, key: string): string =>
    recordUtils.readStringField({ record: h.obj(obj), keys: [key] });
  const clientStub = { request: async () => ({ bot: { open_id: 'ou_bot' } }), im: { v1: { message: {
          get: async (req: Record<string, unknown>) => {
            if (pField(req.path, 'message_id') === 'om_parent_ok') {
              return { data: { items: [{ chat_id: 'oc_p2p', msg_type: 'text', body: { content: '{"text":"引用原话"}' } }],
                } };
            }
            throw new Error('parent not found');
          }, reply: async (req: Record<string, unknown>) => {
            if (state.failNextReply) {
              state.failNextReply = false;
              throw new Error('reply api fallback');
            }
            state.replies.push(req);
            return { code: 0, data: { message_id: `om_rep_${String(state.replies.length)}` } };
          }, create: async (req: Record<string, unknown>) => { state.creates.push(req);
            return { code: 0, data: { message_id: `om_cre_${String(state.creates.length)}` } };
          } }, image: { create: async (req: Record<string, unknown>) => { state.uploadedImages.push(req);
            return { image_key: `img_up_${String(state.uploadedImages.length)}` };
          } }, file: { create: async (req: Record<string, unknown>) => { state.uploadedFiles.push(req);
            return { file_key: `file_up_${String(state.uploadedFiles.length)}` };
          } }, messageResource: { get: async () => {
            if (state.failNextMedia) {
              state.failNextMedia = false;
              throw new Error(`download failed ${PROBE_SECRET}`);
            }
            return { headers: { 'content-type': 'image/png' }, data: pngBuf };
          } }, messageReaction: { create: async (req: Record<string, unknown>) => {
            const rid = `rx_${pField(req.path, 'message_id')}`;
            state.reactionsAdded.push(rid);
            return { data: { reaction_id: rid } };
          }, delete: async (req: Record<string, unknown>) => {
            state.reactionsDeleted.push(pField(req.path, 'reaction_id'));
          } } } } };


  // 2. 组装离线 sdkFactory（Client / EventDispatcher / WSClient）并返回观测句柄
  const sdkFactory: feishuRt.FeishuSdkFactory = { createClient: async () => clientStub as unknown as larkSdk.Client,
    createDispatcher: async () => ({ register(hs) { state.inboundHandler = hs['im.message.receive_v1'];
      } }), createWsClient: async (opts) => {
      const wsCfg = h.obj(opts.wsConfig);
      if (typeof wsCfg.pingTimeout === 'number') state.pingTimeouts.push(wsCfg.pingTimeout);
      return { start: async () => {
          if (typeof opts.onReady === 'function') Reflect.apply(opts.onReady, undefined, []);
        }, close() {
          /* 离线释放 */
        } };
    } };
  return { state, sdkFactory };
}

//==========================================================
//  2. 飞书渠道全链路与安全边界探针
//==========================================================

/** 飞书渠道全链路离线探针（配置脱敏、解析去重、端到端收发媒体卡片、安全白名单流式防 OOM 与运行时看门狗）。 */
export async function 检查飞书渠道探针(input: {
  readonly errors: string[]; /** 错误数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance; /** Fastify 提取器 */
}): Promise<void> {
  const { errors, getFastify } = input;
  const ok = h.mkOk(errors);
  const probeYaml = [
    'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1] }',
    'bots:\n  - { id: demo-bot, name: 飞书助手, model: demo/m1, workspace: default }',
    `channels:\n  feishu:\n    enabled: true\n    ping_timeout_sec: 12\n    legacy_unused_param: drop_me\n    ` +
      `owner_open_ids: [${OWNER_OID}]`,
    `    apps:\n      - { app_id: ${PROBE_APP_ID}, app_secret: ${PROBE_SECRET}, bot_id: demo-bot,` +
      ` allowed_open_ids: [${GUEST_OID}] }`,
  ].join('\n');

  // 1. 配置解析、脱敏、pingTimeout 钳位与消息解析白名单
  const snap = configParser.parseConfigYaml(probeYaml);
  const fCfg = feishuRt.parseFeishuConfig({ config: snap });
  ok(fCfg.enabled && fCfg.pingTimeoutSec === 12 && fCfg.apps.length === 1 && fCfg.ownerOpenIds[0] === OWNER_OID,
    '[feishu 配置解析失败]');
  ok(fCfg.apps[0]?.botId === 'demo-bot' && !('legacy_unused_param' in fCfg), '[feishu 应用字段异常]');
  const maskedCfg = JSON.stringify(feishuRt.maskFeishuConfig({ feishuConfig: fCfg }));
  const maskedRaw = JSON.stringify(httpAuth.脱敏配置对象({ value: snap.raw }));
  ok(!maskedCfg.includes(PROBE_SECRET) && !maskedRaw.includes(PROBE_SECRET) && maskedCfg.includes('cli_a9****'),
    '[feishu 脱敏失败]');

  const appCfg = { enabled: true, appId: PROBE_APP_ID, appSecret: PROBE_SECRET, botId: 'demo-bot',
    allowedOpenIds: [GUEST_OID] };
  const wsDef = feishuRt.buildWsClientOptions({ app: appCfg, pingTimeoutSec: 0,
    logger: feishuRt.createSafeSdkLogger({ getSecrets: () => [PROBE_SECRET] }), onReady: () => undefined,
    onReconnecting: () => undefined, onReconnected: () => undefined, onError: () => undefined });
  ok(wsDef.wsConfig.pingTimeout >= 1, '[pingTimeout 钳位失败]');

  const postPayload = JSON.stringify({ zh_cn: { title: '标题', content: [[
          { tag: 'at', user_id: 'ou_bot', user_name: '飞书助手' }, { tag: 'text', text: ' 你好' },
          { tag: 'img', image_key: 'img_1' }]], files: [{ file_key: 'fk_1', file_name: '报表.pdf' }] } });
  const postRes = feishuRt.parseInboundEvent({ appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    botName: '飞书助手', event: makeFeishuEvent({ messageId: 'm1', chatId: 'oc_g1', chatType: 'group',
      senderOpenId: OWNER_OID, messageType: 'post', content: postPayload }) });
  ok(postRes.accepted && postRes.isOwner && postRes.scopeKey === 'feishu:group:oc_g1' &&
      postRes.mediaRefs.length === 2, '[feishu post 解析失败]');

  const guestTxt = feishuRt.parseInboundEvent({ appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    botName: '飞书助手', event: makeFeishuEvent({ messageId: 'm2', chatId: 'oc_g1', chatType: 'group',
      senderOpenId: GUEST_OID, messageType: 'text',
      content: JSON.stringify({ text: '<at user_id="ou_bot">@飞书助手</at> @_user_1 请帮忙' }),
      mentions: [{ key: '@_user_1', name: '张三', id: { open_id: 'ou_other' } }] }) });
  ok(guestTxt.accepted && guestTxt.scopeKey === 'feishu:group:oc_g1' && guestTxt.text.includes('@张三'),
    '[feishu 群聊@解析失败]');

  const denied = feishuRt.parseInboundEvent({ appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeFeishuEvent({ messageId: 'm3', chatId: 'oc_1', chatType: 'p2p', senderOpenId: 'ou_stranger',
      messageType: 'text', content: '{"text":"hi"}' }) });
  const selfLoop = feishuRt.parseInboundEvent({ appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: { sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot' } }, message: { message_id: 'm4',
        chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' } } });
  ok(!denied.accepted && denied.reason === 'not_allowed' && !selfLoop.accepted && selfLoop.reason === 'self_or_bot',
    '[feishu 白名单/自回环过滤失败]');

  // fail-closed 空名单、allow_all_users 与群聊未 @ 拦截
  const emptyApp = { enabled: true, appId: 'cli_a1', appSecret: PROBE_SECRET, botId: 'demo-bot', allowedOpenIds: [] };
  const ownerDm = feishuRt.parseInboundEvent({ appConfig: emptyApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeFeishuEvent({ messageId: 'md1', chatId: 'oc_1', chatType: 'p2p', senderOpenId: OWNER_OID,
      messageType: 'text', content: '{"text":"私聊"}' }) });
  const guestBlk = feishuRt.parseInboundEvent({ appConfig: emptyApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeFeishuEvent({ messageId: 'md2', chatId: 'oc_2', chatType: 'p2p', senderOpenId: GUEST_OID,
      messageType: 'text', content: '{"text":"拦截"}' }) });
  const allEmptyBlk = feishuRt.parseInboundEvent({ appConfig: emptyApp, ownerOpenIds: [], botOpenId: 'ou_bot',
    event: makeFeishuEvent({ messageId: 'md3', chatId: 'oc_3', chatType: 'p2p', senderOpenId: OWNER_OID,
      messageType: 'text', content: '{"text":"全空"}' }) });
  ok(ownerDm.accepted && ownerDm.scopeKey === '' && !guestBlk.accepted && !allEmptyBlk.accepted,
    '[fail-closed 白名单失败]');

  const allowAllCfg = feishuRt.parseFeishuConfig({ config: configParser.parseConfigYaml(
      `channels:\n  feishu:\n    enabled: true\n    allow_all_users: true\n    apps:\n      - { app_id: ` +
        `${VALID_APP_ID}, app_secret: ${PROBE_SECRET}, bot_id: demo-bot }`,
    ) });
  const allowAllApp = allowAllCfg.apps[0];
  ok(allowAllApp?.allowAllUsers === true, '[allow_all_users 解析失败]');
  if (allowAllApp !== undefined) {
    const okStranger = feishuRt.parseInboundEvent({ appConfig: allowAllApp, ownerOpenIds: [], botOpenId: 'ou_bot',
      event: makeFeishuEvent({ messageId: 'ma1', chatId: 'oc_4', chatType: 'p2p', senderOpenId: 'ou_stranger',
        messageType: 'text', content: '{"text":"ok"}' }) });
    ok(okStranger.accepted, '[allow_all_users=true 未放行]');
  }
  const unmentioned = feishuRt.parseInboundEvent({ appConfig: emptyApp, ownerOpenIds: [OWNER_OID],
    botOpenId: 'ou_bot', event: makeFeishuEvent({ messageId: 'mg1', chatId: 'oc_r', chatType: 'group',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"闲聊"}' }) });
  ok(!unmentioned.accepted && unmentioned.reason === 'not_mentioned', '[群聊未 @ 拦截失败]');


  // 2. DedupeStore 复合主键去重、releaseClaim 与流式 20MB 防 OOM 落盘
  await h.withProbeApp({ prefix: 'jimu-feishu-sec-' }, async ({ app, tempDir }) => {
    const dedupe = new feishuDedupe.FeishuDedupeStore({ bus: app.bus });
    const cols = h.busCall(app, 'store', 'queryAll', [{ sql: 'PRAGMA table_info(feishu_dedupe);' }]);
    ok(cols.some((c) => c.name === 'ext_json'), '[feishu_dedupe 缺 ext_json]');
    const now = Date.now();
    const c1 = dedupe.tryClaim({ messageId: 'om_dup', appId: 'cli_a', chatId: 'oc_1', nowMs: now });
    const c2 = dedupe.tryClaim({ messageId: 'om_dup', appId: 'cli_a', chatId: 'oc_1', nowMs: now });
    const c3 = dedupe.tryClaim({ messageId: 'om_dup', appId: 'cli_b', chatId: 'oc_1', nowMs: now });
    const rel = dedupe.releaseClaim({ appId: 'cli_a', messageId: 'om_dup' });
    const reClaim = dedupe.tryClaim({ messageId: 'om_dup', appId: 'cli_a', chatId: 'oc_1', nowMs: now });
    dedupe.tryClaim({ messageId: 'om_old', appId: 'cli_a', chatId: 'oc_1', nowMs: now - 10 * 86_400_000 });
    const cleaned = dedupe.cleanupExpired({ nowMs: now });
    ok(c1 && !c2 && c3 && rel && reClaim && cleaned === 1, '[feishu 复合主键去重/清理失败]');
    dedupe.stop();

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    let destroyCount = 0;
    let streamMode: 'ok' | 'oversize' = 'ok';
    const fakeClient = { im: { v1: { message: { get: async () => ({ data: {
                items: [{ chat_id: 'oc_curr', msg_type: 'text', body: { content: '{"text":"同群原话"}' } }] } }) },
          messageResource: { get: async () => ({ headers: { 'content-type': 'image/png' }, getReadableStream() {
                let idx = 0;
                const mode = streamMode;
                return { destroy() { destroyCount += 1;
                  }, async *[Symbol.asyncIterator]() {
                    if (mode === 'ok') {
                      yield pngBytes.subarray(0, 6);
                      yield pngBytes.subarray(6);
                      return;
                    }
                    while (idx < 21) {
                      idx += 1;
                      yield Buffer.alloc(1024 * 1024, 1);
                    }
                  } };
              } }) } } } } as unknown as larkSdk.Client;
    const quoted = await feishuRt.fetchQuotedParentSummary({ client: fakeClient, parentId: 'om_same' });
    ok(quoted === '【回复的消息：同群原话】', '[引用消息拉取失败]');
    const pMedia: feishuRt.ParsedFeishuInbound = { accepted: true, reason: 'ok', messageId: 'om_s1',
      chatId: 'oc_curr', chatType: 'p2p', senderOpenId: OWNER_OID, messageType: 'image', parentId: '', isOwner: true,
      scopeKey: '', mergeKey: 'mk', text: '[图片]', mediaRefs: [
        { kind: 'image', fileKey: 'fk_s', resourceType: 'image', fileName: 'stream.png', token: '[图片]' }] };
    const okMedia = await feishuRt.resolveInboundContent({ client: fakeClient, bus: app.bus, botId: 'demo-bot',
      parsed: pMedia, secrets: [PROBE_SECRET] });
    const savedFile = path.join(tempDir, String(h.obj(okMedia.attachments[0]).relPath));
    ok(fs.existsSync(savedFile) && fs.readFileSync(savedFile).equals(pngBytes), '[流式落盘内容不匹配]');
    streamMode = 'oversize';
    const overMedia = await feishuRt.resolveInboundContent({ client: fakeClient, bus: app.bus, botId: 'demo-bot',
      parsed: { ...pMedia, messageId: 'om_over' }, secrets: [PROBE_SECRET] });
    const tmpLeft = fs.readdirSync(path.dirname(savedFile)).filter((n) => n.startsWith('.tmp_'));
    ok(destroyCount > 0 && overMedia.text.includes('超出 20MB 上限') && tmpLeft.length === 0, '[流式超限中止失败]');
  });


  // 3. 未挂载退化 + 端到端收发合帧 + 出站 send-file/send-image/send-card
  await h.withProbeApp({ prefix: 'jimu-feishu-off-', withWeb: true, getFastify }, async ({ fastify: f }) => {
    const r = await h.req(f!, 'GET', '/api/feishu/status', undefined, { headers: { host: '127.0.0.1:30086' } });
    ok(r.status === 200 && r.body.enabled === false && Array.isArray(r.body.apps) && r.body.apps.length === 0,
      '[未挂载 feishu/status 异常]');
  });
  const offline = createOfflineSdk();
  const st = offline.state;
  await h.withProbeApp({ prefix: 'jimu-feishu-e2e-', configYaml: probeYaml, withWeb: true, getFastify,
      extra: { feishu: { autoConnect: true, sdkFactory: offline.sdkFactory } } },
    async ({ app, tempDir, fastify: f }) => {
      const ready = await h.waitUntil(() => st.inboundHandler !== undefined, 2000);
      ok(ready && st.pingTimeouts[0] === 12, '[ch_feishu 启动或 pingTimeout 异常]');
      const prompts: string[] = [];
      h.onModel(app, 'answerFeishuE2E', (req) => {
          const prompt = req.messages[req.messages.length - 1]?.text ?? '';
          prompts.push(prompt);
          if (prompt.includes('长文本触发')) {
            req.answer = { text: `${'长'.repeat(3550)}\n尾段`, toolCalls: [] };
            return;
          }
          req.answer = { text: `已收到:${prompt}`, toolCalls: [] };
        });
      const emit = st.inboundHandler!;
      emit(makeFeishuEvent({ messageId: 'om_b1', chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: OWNER_OID,
          messageType: 'image', parentId: 'om_parent_ok', content: '{"image_key":"ik_1"}' }));
      emit(makeFeishuEvent({ messageId: 'om_b1', chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: OWNER_OID,
          messageType: 'image', content: '{"image_key":"ik_1"}' }));
      emit(makeFeishuEvent({ messageId: 'om_b2', chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: OWNER_OID,
          messageType: 'text', content: '{"text":"看图"}' }));
      const mergedOk = await h.waitUntil(() => st.replies.length >= 1 && st.reactionsDeleted.length >= 2, 3500);
      ok(mergedOk && st.replies.length === 1 && prompts.length === 1, '[连发合并或尾条回复失败]');
      const p0 = prompts[0] ?? '';
      const savedRel = (/\[附件已保存: (channels\/[^\]]+)\]/u.exec(p0) ?? [])[1] ?? '';
      ok(p0.includes('【回复的消息：引用原话】') && p0.includes('看图') && !p0.includes(tempDir) &&
          savedRel.length > 0 && fs.existsSync(path.join(tempDir, savedRel)), '[飞书引用或媒体落盘异常]');

      st.failNextReply = true;
      st.failNextMedia = true;
      emit(makeFeishuEvent({ messageId: 'om_long', chatId: 'oc_p2p2', chatType: 'p2p', senderOpenId: GUEST_OID,
          messageType: 'post', content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: '长文本触发' },
                  { tag: 'img', image_key: 'ik_fail' }]] } }) }));
      const chunkOk = await h.waitUntil(() => st.creates.length >= 2 && st.reactionsDeleted.length >= 3, 3500);
      ok(chunkOk && st.creates.length >= 2, '[分片回退失败]');
      ok((prompts[1] ?? '').includes('[附件下载失败(image):') && !(prompts[1] ?? '').includes(PROBE_SECRET),
        '[下载降级或密钥擦除失败]');

      const hdrs = { host: '127.0.0.1:30086' };
      const sRes = await h.req(f!, 'GET', '/api/feishu/status', undefined, { headers: hdrs });
      const rRes = await h.req(f!, 'POST', '/api/feishu/reconnect', {}, { headers: hdrs });
      const cRes = await h.req(f!, 'GET', '/api/settings', undefined, { headers: hdrs });
      const app0 = h.obj(h.toObjList(sRes.body.apps)[0]);
      ok(sRes.status === 200 && rRes.status === 200 && cRes.status === 200 &&
          !sRes.raw.includes(PROBE_SECRET) && !rRes.raw.includes(PROBE_SECRET) && !cRes.raw.includes(PROBE_SECRET) &&
          app0.appIdPrefix === 'cli_a9****' && app0.connected === true, '[飞书 HTTP 控制端点异常或密钥泄漏]');

      // 出站 send-file / send-image / send-card 与敏感路径拦截
      const pngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).toString('base64');
      const imgR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-file', headers: hdrs,
        payload: { chatId: 'oc_p2p', base64: pngB64, fileName: 'chart.png' } });
      const imgSaved = h.field(imgR.body, 'savedRelPath');
      ok(imgR.status === 200 && imgR.body.msgType === 'image' && st.uploadedImages.length === 1 &&
          imgSaved.length > 0 && fs.existsSync(path.join(tempDir, imgSaved)), '[feishu send-file 图片发送失败]');
      const asF = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-file', headers: hdrs,
        payload: { chatId: 'oc_p2p', base64: pngB64, fileName: 'chart.png', asFile: true } });
      const mdR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-file', headers: hdrs,
        payload: { chatId: 'oc_p2p', content: '# 汇总\n完成', fileName: 'summary.md' } });
      const pdfR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-file', headers: hdrs, payload: {
          chatId: 'oc_p2p', base64: Buffer.from('%PDF-1.7\n').toString('base64'), fileName: 'report.pdf' } });
      const opR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-file', headers: hdrs,
        payload: { chatId: 'oc_p2p', base64: Buffer.from('OggS').toString('base64'), fileName: 'voice.opus' } });
      const fTypes = st.uploadedFiles.map((x) => h.field(h.obj(x.data), 'file_type'));
      ok(asF.status === 200 && mdR.status === 200 && pdfR.status === 200 && opR.status === 200 &&
          opR.body.msgType === 'audio' && fTypes.join(',') === 'stream,stream,pdf,opus',
            `[feishu 文件类型映射失败] ${fTypes.join(',')}`);
      const capR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-image', headers: hdrs,
        payload: { chatId: 'oc_p2p', base64: pngB64, fileName: 'preview.png', caption: '配图说明' } });
      ok(capR.status === 200 && capR.body.msgType === 'image' && Array.isArray(capR.body.messageIds) &&
          capR.body.messageIds.length === 2, '[feishu send-image 配图说明失败]');
      const badPathR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-file', headers: hdrs,
        payload: { chatId: 'oc_p2p', filePath: path.join(tempDir, 'config.yaml') } });
      ok(badPathR.status === 403 || badPathR.status === 400, '[feishu send-file 敏感文件未拦]');
      const cardR = await h.injectJson(f!, { method: 'POST', url: '/api/feishu/send-card', headers: hdrs,
        payload: { chatId: 'oc_p2p', title: '日报卡片', markdown: '**一切正常**', template: 'blue' } });
      const lastC = h.obj(h.obj(st.creates[st.creates.length - 1]).data);
      const lastCardBody = h.obj(JSON.parse(h.field(lastC, 'content')) as unknown);
      ok(cardR.status === 200 && lastC.msg_type === 'interactive' && lastCardBody.schema === '2.0',
        '[feishu send-card Card 2.0 失败]');
      const tR = await h.req(f!, 'GET', '/api/tools', undefined, { headers: hdrs });
      ok(tR.status === 200 && tR.raw.includes('feishu_send_file'), '[feishu_send_file 未暴露]');

      // 方案 C 三档智能自适应 Markdown 路由、中文加粗修复、代码围栏防劈裂与降级回退校验
      const plainPay = feishuRt.buildFeishuReplyPayload('晚上好，收发畅通');
      const mdSample = '### 二、最关键的回答\n**完全可以！ **\n审稿人认可的**“真实密码原语”**路线\n'
        + '1. **核心功能**: `Setup / GenPK`\n---';
      const postPay = feishuRt.buildFeishuReplyPayload(mdSample);
      const postJson = h.obj(JSON.parse(postPay.contentJson) as unknown);
      const postRawContent = h.obj(postJson.zh_cn).content;
      const postRow0 = Array.isArray(postRawContent) ? (postRawContent[0] as unknown) : undefined;
      const postMdText = h.field(h.obj(h.toObjList(postRow0)[0]), 'text');
      const tblSample = '| 方案 | 耗时 |\n| --- | --- |\n| 原型 | 12ms |';
      const tblPay = feishuRt.buildFeishuReplyPayload(tblSample);
      const tblJson = h.obj(JSON.parse(tblPay.contentJson) as unknown);
      const codeSample = '```python\nprint("ok")\n```';
      const codePay = feishuRt.buildFeishuReplyPayload(codeSample);
      const longFence = `\`\`\`ts\n${'const a = 1;\n'.repeat(20)}\`\`\``;
      const splitFence = feishuRt.splitReplyChunks({ text: longFence, maxChars: 120 });
      ok(plainPay.msgType === 'text', '[方案 C 纯文本分级失败]');
      ok(postPay.msgType === 'post' && !postMdText.includes('### ') && !postMdText.includes('！ **')
        && postMdText.includes('**完全可以！**') && postMdText.includes(' **“真实密码原语”** 路线')
        && postMdText.includes('────────────'),
        `[方案 C post 富文本适配失败] ${postMdText}`);
      ok(tblPay.msgType === 'interactive' && tblJson.schema === '2.0' && codePay.msgType === 'interactive',
        '[方案 C Card 2.0 表格/代码块升级失败]');
      ok(splitFence.length >= 2 && (splitFence[0] ?? '').endsWith('```')
        && (splitFence[1] ?? '').startsWith('```ts\n'), '[方案 C 超长围栏代码块自动闭合失败]');

      const sentModes: string[] = [];
      let rejectRichOnce = true;
      const modeClient = { im: { v1: { message: {
        reply: async (req: Record<string, unknown>) => {
          const mt = h.field(h.obj(req.data), 'msg_type');
          if (rejectRichOnce && mt === 'interactive') { rejectRichOnce = false; throw new Error('card fail'); }
          sentModes.push(mt);
          return { code: 0, data: { message_id: `om_m_${String(sentModes.length)}` } };
        },
        create: async (req: Record<string, unknown>) => {
          const mt = h.field(h.obj(req.data), 'msg_type');
          if (mt === 'interactive') throw new Error('card create fail');
          sentModes.push(mt);
          return { code: 0, data: { message_id: `om_c_${String(sentModes.length)}` } };
        },
      } } } } as unknown as larkSdk.Client;
      await feishuRt.sendReply({ client: modeClient, chatId: 'oc_p2p', text: mdSample, replyToMessageId: 'om_1' });
      await feishuRt.sendReply({ client: modeClient, chatId: 'oc_p2p', text: tblSample, replyToMessageId: 'om_2' });
      ok(sentModes[0] === 'post' && sentModes[1] === 'text',
        `[方案 C sendReply 路由或降级异常] ${sentModes.join(',')}`);
    });


  // 4. 真实 SDK WSClient 契约、看门狗断联同步、空名单告警与前置失败释放去重键
  const lark = await import('@larksuiteoapi/node-sdk');
  const realApp = { enabled: true, appId: VALID_APP_ID, appSecret: PROBE_SECRET, botId: 'demo-bot',
    allowedOpenIds: [GUEST_OID], allowAllUsers: false };
  const realWsOpts = feishuRt.buildWsClientOptions({ app: realApp, pingTimeoutSec: 15,
    logger: feishuRt.createSafeSdkLogger({ getSecrets: () => [PROBE_SECRET] }), onReady: () => undefined,
    onReconnecting: () => undefined, onReconnected: () => undefined, onError: () => undefined });
  const realWs = new lark.WSClient(realWsOpts as unknown as ConstructorParameters<typeof lark.WSClient>[0]);
  try {
    ok(realWs.getConnectionStatus().state === 'idle', '[真实 SDK WSClient 状态异常]');
  } finally { realWs.close({ force: true });
  }

  let sdkConnState = 'connected';
  let inboundCb: ((d: unknown) => unknown) | undefined;
  let wsClosed = false;
  let shouldThrowIn = false;
  let inCalls = 0;
  const rt = new feishuRt.FeishuClientRuntime({ feishuConfig: { enabled: true, ownerOpenIds: [OWNER_OID],
      allowAllUsers: false, pingTimeoutSec: 10, apps: [realApp] }, sdkFactory: { createClient: async () =>
        ({ request: async () => ({ bot: { open_id: 'ou_bot_probed' } }) }) as unknown as larkSdk.Client,
      createDispatcher: async () => ({ register(hs) { inboundCb = hs['im.message.receive_v1'];
        } }), createWsClient: async () => ({ start: async () => {}, close() { wsClosed = true;
        }, getConnectionStatus: () => ({ state: sdkConnState }) }) }, onInboundEvent: async () => {
      if (shouldThrowIn) throw new Error(`boom ${PROBE_SECRET}`);
      inCalls += 1;
    } });
  const entry = rt.resolveEntry({ appId: VALID_APP_ID });
  if (entry !== undefined) {
    await rt.startEntry({ entry });
    await new Promise((r) => setTimeout(r, 20));
    ok(entry.botOpenId === 'ou_bot_probed', '[startEntry 未探测 botOpenId]');
    shouldThrowIn = true;
    inboundCb?.({});
    await new Promise((r) => setTimeout(r, 20));
    ok(!entry.lastError.includes(PROBE_SECRET) && inCalls === 0, '[入站异常脱敏失效]');
    sdkConnState = 'failed';
    const snapFail = rt.getStatus();
    ok(snapFail.apps[0]?.connected === false && snapFail.apps[0]?.sdkState === 'failed', '[getStatus 未同步断联]');
    await rt.stopAll();
    ok(entry.wsClient === undefined && wsClosed, '[stopAll 未关闭 WSClient]');
  }

  // 空名单全拒告警 & 前置失败释放去重键
  const emptySdk = createOfflineSdk();
  const warnLines: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => { warnLines.push(a.map(String).join(' ')); };
  try {
    await h.withProbeApp({ prefix: 'jimu-feishu-emptywl-',
        configYaml: `providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k,` +
          ` models: [m1] }\nbots:\n  - { id: demo-bot, name: 助手, model: demo/m1, workspace: default }\nchannels:\n` +
            `  feishu:\n    enabled: true\n    owner_open_ids: []\n    apps:\n      - { app_id: ${VALID_APP_ID},` +
              ` app_secret: ${PROBE_SECRET}, bot_id: demo-bot }`,
        extra: { feishu: { autoConnect: true, sdkFactory: emptySdk.sdkFactory } } }, async ({ app }) => {
        await h.waitUntil(() => emptySdk.state.inboundHandler !== undefined, 2000);
        emptySdk.state.inboundHandler?.(makeFeishuEvent({ messageId: 'om_ewl', chatId: 'oc_e1', chatType: 'p2p',
            senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"试探"}' }));
        await new Promise((r) => setTimeout(r, 40));
        const sList = h.busCall(app, 'sessions', 'list', []);
        ok(warnLines.some((l) => l.includes('安全警告')) && warnLines.some((l) => l.includes('拒绝入站消息')) &&
            sList.length === 0, '[空名单全拒或告警缺失]');
      });
  } finally { console.warn = origWarn;
  }

  const preSdk = createOfflineSdk();
  await h.withProbeApp({ prefix: 'jimu-feishu-prefail-',
      configYaml: `providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k,` +
        ` models: [m1] }\nbots:\n  - { id: no-model-bot, name: 无模型, workspace: default }\nchannels:\n  feishu:\n  ` +
          `  enabled: true\n    owner_open_ids: [${OWNER_OID}]\n    apps:\n      - { app_id: ${VALID_APP_ID},` +
            ` app_secret: ${PROBE_SECRET}, bot_id: no-model-bot }`,
      extra: { feishu: { autoConnect: true, sdkFactory: preSdk.sdkFactory } } }, async ({ app }) => {
      await h.waitUntil(() => preSdk.state.inboundHandler !== undefined, 2000);
      preSdk.state.inboundHandler?.(makeFeishuEvent({ messageId: 'om_prefail_1', chatId: 'oc_p2p', chatType: 'p2p',
          senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"前置失败"}' }));
      const cleaned = await h.waitUntil(() => preSdk.state.reactionsDeleted.includes('rx_om_prefail_1'), 2000);
      const rows = h.busCall(app, 'store', 'queryAll',
        [{ sql: 'SELECT message_id FROM feishu_dedupe WHERE message_id = ?;', params: ['om_prefail_1'] }]);
      ok(cleaned && rows.length === 0, '[前置异常未释放去重键或未清 Typing]');
    });
}

//==========================================================
//  3. 590 安全护栏、并发互斥与合帧边界红队探针
//==========================================================

/** 串联执行 590 安全护栏、双循环互斥、队列防丢与合帧隔离红队回归探针。 */
export async function 检查590安全与并发边界(input: { readonly errors: string[] /** 错误数组 */ }): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  // 1. 敏感路径写/改/删拦截
  await h.withProbeApp({ prefix: 'jimu-audit-ws-' }, async ({ app }) => {
    const channelsRoot = h.busCall(app, 'resources', 'getRuntimeDir', ['channels']);
    const wsDir = path.join(channelsRoot, 'ws_default');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'owner-secret.txt'), 'secret-line', 'utf8');
    const sig = new AbortController().signal;
    const owner = h.createProbeSession(app, 'demo-bot', 'cli');
    owner.写入扩展数据({ key: 'workspace', value: 'default' });
    owner.row.state = 'running';
    const work = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot',
      workspace: 'default' } }]);
    work.row.state = 'running';
    const rOk = await h.busCall(app, 'tools', 'execute', [{
          call: { id: 'o_r', name: 'read_file', arguments: { path: 'owner-secret.txt' } }, session: owner,
          signal: sig }]);
    ok(!rOk.isError && rOk.text.includes('secret-line'), '[工作区读取异常]');
    for (const rel of ['.env', '.env.local', '.ssh/id_rsa', 'id_rsa.pub', 'server.key', 'ca.pem']) {
      for (const op of ['write_file', 'edit_file', 'delete_file']) {
        const args: Record<string, unknown> = { path: rel };
        if (op === 'write_file') args.content = 'tamper';
        if (op === 'edit_file') {
          args.oldText = 'a';
          args.newText = 'b';
        }
        const targetActor = op === 'delete_file' ? work : owner;
        const res = await h.busCall(app, 'tools', 'execute', [{ call: { id: `sen_${op}`, name: op, arguments: args },
          session: targetActor, signal: sig }]);
        ok(res.isError && res.text.includes('敏感'), `[敏感配置写穿漏] ${op} ${rel}`);
      }
    }
    owner.row.state = 'done';
    work.row.state = 'done';
  });


  // 2. 双循环互斥、stop 队列保留与 LRU 防驱逐
  await h.withProbeApp({ prefix: 'jimu-audit-mutex-' }, async ({ app }) => {
    let releaseTool = (): void => {};
    const toolGate = new Promise<void>((r) => { releaseTool = r; });
    try {
      let targetSid = '';
      let active = 0;
      let maxConc = 0;
      let entered = false;
      app.bus.On({ module: 'check-probe', event: 'session/before-tool', handlerName: 'holdSlowToolForStop',
        reason: '慢工具门闩', handler: async (gate) => {
          if (gate.session.row.id === targetSid && gate.call.id === 'tc_slow_1') {
            entered = true;
            await toolGate;
          }
        } });
      h.onModel(app, 'trackConcurrentRunLoops', (req) => {
          if (req.session.row.id !== targetSid) return;
          active += 1;
          maxConc = Math.max(maxConc, active);
          try {
            const last = req.messages[req.messages.length - 1]?.text ?? '';
            if (last === '首轮慢工具') {
              req.answer = { text: '', toolCalls: [{ id: 'tc_slow_1', name: 'list_dir', arguments: { path: '.' } },
                  { id: 'tc_skip_2', name: 'list_dir', arguments: { path: '.' } }] };
            } else { req.answer = { text: `二次收尾:${last}`, toolCalls: [] };
            }
          } finally { active -= 1;
          }
        });
      const sess = h.createProbeSession(app, 'demo-bot', 'cli');
      targetSid = sess.row.id;
      sess.appendMessage({ content: '首轮慢工具' });
      const p1 = sess.run();
      const okEnt = await h.waitUntil(() => entered, 2000);
      ok(okEnt, '[互斥探针超时]');
      sess.stop('外部打断');
      sess.appendMessage({ content: '立刻重跑请求' });
      const p2 = sess.run();
      await new Promise((r) => setTimeout(r, 20));
      releaseTool();
      await Promise.all([p1, p2]);
      ok(maxConc === 1 && sess.row.state === 'done' && sess.row.reply.includes('立刻重跑请求'), '[双循环互斥失效]');
      ok(sess.messages.find((m) => m.toolCallId === 'tc_skip_2')?.text.includes('未执行') === true, '[双循环补全异常]');

      const dropSess = h.createProbeSession(app, 'demo-bot', 'cli');
      dropSess.appendMessage({ content: '无重跑待保留消息' });
      dropSess.stop('直接停止');
      ok(dropSess.appendMessages.length === 0 && dropSess.messages.some((m) => m.text === '无重跑待保留消息'),
        '[stop 队列防丢失效]');

      const prot = h.createProbeSession(app, 'demo-bot', 'cli');
      prot.appendMessage({ content: '保护队列不驱逐' });
      for (let i = 0; i < 210; i += 1) h.createProbeSession(app, 'demo-bot', 'cli');
      ok(h.getProbeSession(app, prot.row.id) !== undefined, '[LRU 防丢失效]');
    } finally { releaseTool();
    }
  });


  // 3. 合帧边界隔离、保留元数据剥离与 maxSteps 1..40 钳位
  await h.withProbeApp({ prefix: 'jimu-audit-inbox-' }, async ({ app }) => { h.onModel(app, 'answerInboxAndWorkAudit',
    (req) => {
        const tail = req.messages[req.messages.length - 1]?.text ?? '';
        if (req.messages[0]?.text === '测试步数钳位') {
          req.answer = { text: '', toolCalls: [
              { id: `step_${String(req.session.row.steps)}`, name: 'list_dir', arguments: { path: '.' } }] };
          return;
        }
        req.answer = { text: `step-${String(req.session.row.steps)}:${tail}`, toolCalls: [] };
      });
    const recv = (arg: Record<string, unknown>) => app.bus.CallFn({ from: 'check', plugin: 'bots',
        fn: 'receiveMessage', args: [arg as never], reason: '合帧边界' });
    const [mA, mB, mC, mD, mE] = await Promise.all([recv({ channel: 'feishu', botId: 'demo-bot', sender: 's1',
        scopeKey: 'room:1', model: 'demo/m1', sessionKind: 'front', mergeKey: 'shared', text: 'A', metadata: {
          scopeKey: '', botId: 'bare-bot', channel: 'cli', forkFromSessionId: '20260101000000000000',
          originBotId: 'bare-bot', maxSteps: 999, customTag: 'safe-value' } }), recv({ channel: 'feishu',
        botId: 'demo-bot', sender: 's2', scopeKey: 'room:1', model: 'demo/m1', sessionKind: 'front',
        mergeKey: 'shared', text: 'B' }), recv({ channel: 'feishu', botId: 'demo-bot', sender: 's1',
        scopeKey: 'room:2', model: 'demo/m1', sessionKind: 'front', mergeKey: 'shared', text: 'C' }), recv({
        channel: 'feishu', botId: 'demo-bot', sender: 's1', scopeKey: 'room:1', model: 'demo/m2',
        sessionKind: 'front', mergeKey: 'shared', text: 'D' }), recv({ channel: 'feishu', botId: 'demo-bot',
        sender: 's1', scopeKey: 'room:1', model: 'demo/m1', sessionKind: 'work', mergeKey: 'shared', text: 'E' })]);
    await Promise.all([mA.turn.runResult, mB.turn.runResult, mC.turn.runResult, mD.turn.runResult, mE.turn.runResult,
    ]);
    const sA = mA.turn.session;
    ok(new Set([sA.row.id, mB.turn.session.row.id, mC.turn.session.row.id, mD.turn.session.row.id,
        mE.turn.session.row.id]).size === 5, '[合帧边界串并]');
    ok(sA.读取扩展数据('scopeKey') === 'room:1' && sA.读取扩展数据('botId') === 'demo-bot' &&
        sA.读取扩展数据('channel') === 'feishu' && sA.读取扩展数据('forkFromSessionId') === undefined &&
        sA.读取扩展数据('maxSteps') === undefined && sA.row.originBotId === 'demo-bot' &&
        sA.读取扩展数据('customTag') === 'safe-value', '[保留元数据篡改漏拦截]');
    const cLo = h.busCall(app, 'sessions', 'create', [{ model: 'demo/m1', meta: { botId: 'demo-bot',
      workspace: 'default', maxSteps: 0 } }]);
    cLo.appendMessage({ content: '测试步数钳位' });
    await cLo.run();
    const cHi = h.busCall(app, 'sessions', 'create', [{ model: 'demo/m1', meta: { botId: 'demo-bot',
      workspace: 'default', maxSteps: 999 } }]);
    cHi.appendMessage({ content: '测试步数钳位' });
    await cHi.run();
    ok(cLo.row.steps === 1 && cHi.row.steps === 40,
      `[maxSteps 钳位失效] ${String(cLo.row.steps)}/${String(cHi.row.steps)}`);
  });
}

//==========================================================
//  4. 索引分页、可配置编辑器路径与老库在线迁移探针
//==========================================================

/** 串联执行持久化索引分页、可配置编辑器路径、多 Bot 三列、老库在线迁移与已有会话续聊探针。 */
export async function 检查590索引编辑器与多Bot迁移(input: {
  readonly errors: string[]; /** 错误数组 */
}): Promise<void> {
  const { errors } = input;
  const ok = h.mkOk(errors);
  const edYaml = [
    'providers:\n  demo: { api: openai-completions, base_url: http://127.0.0.1:9/v1, api_key: k, models: [m1, m2] }',
    'bots:\n  - { id: demo-bot, name: 自检助手, model: demo/m1, workspace: default }',
    '  - { id: coder-bot, name: 研发助手, model: demo/m2, workspace: default }',
    `dev:\n  editor_path: ${JSON.stringify(process.execPath)}`].join('\n');
  ok(configParser.parseConfigYaml(edYaml).dev?.editorPath === process.execPath, '[editor_path 解析失败]');

  // 1. 复合索引、before 游标分页、/api/settings 脱敏与多 Bot 三列
  await h.withProbeApp({ prefix: 'jimu-audit-web-', configYaml: edYaml, withWeb: true }, async ({ app }) => {
    const f = h.getTestFastify(app.ctx);
    const idx = h.busCall(app, 'store', 'queryAll', [
        { sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_messages_bot_created';" }]);
    ok(idx.length === 1, '[索引升级缺失]');
    const baseTs = Date.now() - 10_000;
    const pSess = h.createProbeSession(app, 'demo-bot', 'web');
    for (let i = 1; i <= 5; i += 1)
      pSess.appendMessage({ content: `分页消息-${String(i)}`, createdAt: baseTs + i * 100 });
    pSess.stop('完成');
    const p1 = await h.busCall(app, 'sessionStore', 'listBotMessages', [{ botId: 'demo-bot', limit: 2 }]);
    ok(p1.length === 2 && p1[0]?.content === '分页消息-4' && p1[1]?.content === '分页消息-5', '[分页首页异常]');
    const p2 = await h.injectJson(f, { method: 'GET',
      url: `/api/bots/demo-bot/messages?limit=2&before=${encodeURIComponent(p1[0]?.id ?? '')}` });
    const p2Msgs = h.toObjList(p2.body.messages);
    ok(p2.status === 200 && p2Msgs.length === 2 && p2Msgs[0]?.content === '分页消息-2' &&
        p2Msgs[1]?.content === '分页消息-3', '[before 游标分页异常]');

    const sR = await h.req(f, 'GET', '/api/settings');
    const devS = h.obj(h.obj(sR.body.settings).dev);
    ok(sR.status === 200 && !sR.raw.includes(process.execPath) && devS.editorConfigured === true, '[设置路径泄漏或字段缺失]');
    const oR = await h.req(f, 'POST', '/api/dev/open-in-vscode', { location: 'Tools.ts:1' });
    ok(oR.status === 200 && !oR.raw.includes(process.execPath), '[开发跳转路由异常]');

    pSess.switchCurrentBot({ botId: 'coder-bot' });
    pSess.switchCurrentBot({ botId: 'review-bot' });
    pSess.switchCurrentBot({ botId: 'coder-bot' });
    ok(pSess.row.originBotId === 'demo-bot' && pSess.row.currentBotId === 'coder-bot' &&
        JSON.stringify(pSess.row.handledBotIds) === JSON.stringify(['demo-bot', 'coder-bot', 'review-bot']),
          '[多Bot切换异常]');
    const wb = h.busCall(app, 'sessions', 'create', [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot',
      forkFromSessionId: pSess.row.id } }]);
    wb.appendMessage({ content: '后台分支任务' });
    wb.stop('完成');
    const sum = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: pSess.row.id }]);
    ok(sum?.originBotId === 'demo-bot' && sum.currentBotId === 'coder-bot' && sum.handledBotIds.length === 3,
      '[多Bot持久化异常]');
    const mR = await h.req(f, 'GET', '/api/sessions/map?limit=50');
    const nodes = h.toObjList(mR.body.nodes);
    const pn = nodes.find((n) => n.id === pSess.row.id);
    const cn = nodes.find((n) => n.id === wb.row.id);
    ok(pn?.kind === 'front' && cn?.kind === 'work' && pn.originBotId === 'demo-bot' &&
        pn.currentBotId === 'coder-bot', '[地图多Bot节点异常]');
  });


  // 2. 老库在线迁移与 Db_Upgrade 脚本升级
  await h.withTempDir('jimu-legacy-mig-', async (rootDir) => {
    const legacySid = '20240101000000000001';
    const d1 = path.join(rootDir, 'online');
    const d2 = path.join(rootDir, 'script');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    for (const dir of [d1, d2]) {
      const db = new Database(path.join(dir, 'jimu.db'));
      try {
        db.exec(h.LEGACY_SESSIONS_DDL);
        db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [legacySid, 'demo-bot', '老机器人', 'default',
          'front', 'http', 'demo/m1', 'done', 1, '老回复', '{}', 1000, 1001]);
      } finally { db.close(true);
      }
    }
    const app = await mainEntry.createApp({ dataDir: d1, configYaml: '', logDir: '', consoleLog: false,
      enableLog: false });
    try {
      const det = await h.busCall(app, 'sessionStore', 'getSessionDetail', [{ sessionId: legacySid }]);
      ok(det?.originBotId === 'demo-bot' && det.handledBotIds[0] === 'demo-bot', '[老库在线迁移失败]');
    } finally {
      await app.close();
    }
    const sDb = path.join(d2, 'jimu.db');
    const dry = dbUpgrade.runDbUpgrade({ dbPath: sDb, dryRun: true });
    const apl = dbUpgrade.runDbUpgrade({ dbPath: sDb, dryRun: false });
    const rer = dbUpgrade.runDbUpgrade({ dbPath: sDb, dryRun: false });
    ok(dry.status === 'planned' && apl.status === 'upgraded' && rer.status === 'up-to-date', '[Db_Upgrade 状态异常]');
  });


  // 3. POST /api/sessions/:id/messages 热续聊切模型 + 跨重启冷恢复续聊 + 归档 409
  await h.withTempDir('jimu-append-route-', async (tempDir) => {
    const yaml = `server:\n  token: append-probe-token\n${edYaml}`;
    const mountEcho = (app: JimuApp): void => { h.onModel(app, 'echoAppendMultiTurn', (req) => {
          const n = req.messages.length;
          req.answer = {
            text: `model=${req.model}|bot=${req.session.row.currentBotId}|n=${String(
              n)}|first=${req.messages[0]?.text ?? ''}|last=${req.messages[n - 1]?.text ?? ''}`,
            toolCalls: [] };
        });
    };
    let sid = '';
    const app1 = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false } });
    try {
      mountEcho(app1);
      const f1 = h.getTestFastify(app1.ctx);
      const s1 = h.createProbeSession(app1, 'demo-bot', 'web');
      sid = s1.row.id;
      s1.send('首轮问题');
      await s1.run();
      const rej = await h.injectJson(f1, { method: 'POST', url: `/api/sessions/${sid}/messages`,
        remoteAddress: '10.20.30.40', payload: { text: '未授权' } });
      const emp = await h.req(f1, 'POST', `/api/sessions/${sid}/messages`, { text: ' ' });
      const nf = await h.req(f1, 'POST', '/api/sessions/20260101000000009999/messages', { text: '缺席' });
      const unk = await h.req(f1, 'POST', `/api/sessions/${sid}/messages`, { text: '切', botId: 'ghost-bot' });
      ok(rej.status === 401 && emp.status === 400 && nf.status === 404 && unk.status === 404, '[续聊边界校验失败]');
      const live = await h.req(f1, 'POST', `/api/sessions/${sid}/messages`,
        { text: '第二轮动态切模型', model: 'demo/m2', botId: 'coder-bot' });
      ok(live.status === 202 && live.body.ok === true && live.body.model === 'demo/m2', '[续聊 202 回执异常]');
      await h.waitUntil(() =>
          h.busCall(app1, 'sessions', 'peek', [sid])?.row
            .state !== 'running', 1500);
      const d1 = h.busCall(app1, 'sessions', 'peek', [sid]);
      ok(d1?.row.state === 'done' &&
          d1.row.reply.includes('model=demo/m2|bot=coder-bot|n=3|first=首轮问题|last=第二轮动态切模型'), '[内存续聊切模型失败]');
    } finally {
      await app1.close();
    }

    const app2 = await mainEntry.createApp({ dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false } });
    try {
      mountEcho(app2);
      const f2 = h.getTestFastify(app2.ctx);
      const cold = await h.req(f2, 'POST', `/api/sessions/${sid}/messages`, { text: '重启后第三轮追问', model: 'demo/m1' });
      ok(cold.status === 202 && cold.body.model === 'demo/m1', '[冷恢复 202 异常]');
      await h.waitUntil(() =>
          h.busCall(app2, 'sessions', 'peek', [sid])
            ?.row.state !== 'running', 1500);
      const d2 = h.busCall(app2, 'sessions', 'peek', [sid]);
      ok(d2?.row.state === 'done' &&
          d2.row.reply.includes('model=demo/m1|bot=coder-bot|n=5|first=首轮问题|last=重启后第三轮追问'), '[冷恢复上下文丢失]');
      const pMsgs = await h.busCall(app2, 'sessionStore', 'getSessionMessages', [{ sessionId: sid }]);
      ok(pMsgs.length === 6, `[冷恢复消息数异常] ${String(pMsgs.length)}`);
      if (d2 !== undefined) {
        d2.row.state = 'archived';
        const arch = await h.req(f2, 'POST', `/api/sessions/${sid}/messages`, { text: '归档拦截' });
        ok(arch.status === 409, '[归档会话未拦 409]');
      }
    } finally {
      await app2.close();
    }
  });
}
