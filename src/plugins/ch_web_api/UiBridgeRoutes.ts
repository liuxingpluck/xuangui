/**
 * 玄圭 AI 专属前后端实时界面感知、截图与键鼠操控桥接路由及 `xgai_ui` 内建工具（归属 `ch_web_api`）。
 * 1. 通过 `GET /api/ui/events`（SSE）与 `POST /api/ui/sync` 实时追踪所有已连接的 PC 与手机前端标签页；
 * 2. 通过 `POST /api/ui/reply` 接收前端执行回执，并将截图 PNG 落盘至 `<logsDir>/ui-screenshots/`（自动保留 40 张）；
 * 3. 注册仅主人会话可用的 `xgai_ui` 内建工具与 `POST /api/ui/action` 调试入口，支持 clients/inspect/screenshot/click/mouse/type/key。
 */
import * as fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Bus } from '../../Bus.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 桥接类型与运行时常量 =======================================

const UI_TOOL_NAME = 'xgai_ui';
const UI_ACTION_TIMEOUT_MS = 15_000;
const MAX_SCREENSHOT_FILES = 40;
const MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024;
const ALLOWED_UI_ACTIONS = new Set(['clients', 'inspect', 'screenshot', 'click', 'mouse', 'type', 'key']);

interface LiveUiClient {
  readonly clientId: string;                      /** 浏览器标签页唯一客户端标识 */
  readonly platform: 'pc' | 'mobile';             /** 客户端形态（桌面端或手机端） */
  readonly res: ServerResponse;                   /** 底层 SSE 响应流对象 */
  readonly connectedAt: number;                   /** 建连毫秒时间戳 */
  lastSeenAt: number;                             /** 最近活跃毫秒时间戳 */
  title: string;                                  /** 当前页面标题 */
  urlPath: string;                                /** 当前页面路径 */
  viewport: { width: number; height: number };    /** 当前视口尺寸 */
}

interface PendingUiRequest {
  readonly platform: 'pc' | 'mobile';                          /** 目标客户端形态 */
  readonly timer: ReturnType<typeof setTimeout>;               /** 超时定时器 */
  readonly resolve: (val: Record<string, unknown>) => void;    /** 完成回调 */
  readonly reject: (err: Error) => void;                       /** 失败回调 */
}


// ======================================= 2. 截图落盘与目标端筛选助手 =======================================

/** 将前端回传的 Base64 PNG 数据流安全落盘至 `<logsDir>/ui-screenshots/` 并按上限滚动清理旧图。 */
function saveUiScreenshot(bus: Bus, dataUrl: string, platform: 'pc' | 'mobile') {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) throw new Error('前端回传截图格式非法（需为 PNG DataURL）');
  const buf = Buffer.from(dataUrl.slice(prefix.length), 'base64');
  if (buf.length === 0 || buf.length > MAX_SCREENSHOT_BYTES) throw new Error('前端截图大小超出允许范围');
  const logsDir = httpCore.getRuntimeDir(bus, 'logs', '定位前端实时截图落盘目录');
  const shotDir = path.join(logsDir, 'ui-screenshots');
  fs.mkdirSync(shotDir, { recursive: true });
  const fileName = `ui_${String(Date.now())}_${platform}.png`;
  const savedPath = path.join(shotDir, fileName);
  fs.writeFileSync(savedPath, buf);
  try {
    const pngs = fs.readdirSync(shotDir).filter((f) => f.endsWith('.png')).sort();
    for (let i = 0; i < pngs.length - MAX_SCREENSHOT_FILES; i += 1) {
      const stale = pngs[i];
      if (stale) fs.unlinkSync(path.join(shotDir, stale));
    }
  } catch { /* 清理旧截图异常不影响主流程 */ }
  return { savedPath, byteLength: buf.length };
}

/** 序列化当前全部在线前端标签页摘要（按最近活跃时间倒序）。 */
function summarizeClients(clients: Map<string, LiveUiClient>) {
  return [...clients.values()]
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .map((c) => ({
      clientId: c.clientId, platform: c.platform, title: c.title, urlPath: c.urlPath,
      viewport: c.viewport, connectedAt: c.connectedAt, lastSeenAt: c.lastSeenAt,
    }));
}

/** 按 `target`（`auto` / `pc` / `mobile` / 精确 clientId）选择目标在线前端标签页。 */
function pickTargetClient(clients: Map<string, LiveUiClient>, target: string, preferMobile: boolean): LiveUiClient {
  const alive = [...clients.values()].filter((c) => !c.res.writableEnded && !c.res.destroyed);
  if (alive.length === 0) throw new Error('当前无已连接的玄圭 AI 前端页面（请保持桌面端或手机端网页打开）');
  const clean = target.trim();
  if (clean && clean !== 'auto' && clean !== 'pc' && clean !== 'mobile') {
    const exact = alive.find((c) => c.clientId === clean);
    if (exact !== undefined) return exact;
    throw new Error(`未找到指定的前端客户端：${clean}`);
  }
  const sorted = alive.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  if (clean === 'pc' || clean === 'mobile') {
    const hit = sorted.find((c) => c.platform === clean);
    if (hit !== undefined) return hit;
    throw new Error(`当前无在线的 ${clean} 端玄圭界面（在线数：${String(sorted.length)}）`);
  }
  if (preferMobile) {
    const mob = sorted.find((c) => c.platform === 'mobile');
    if (mob !== undefined) return mob;
  }
  return sorted[0];
}


// ======================================= 3. 路由与 xgai_ui 工具总装 =======================================

/** 向 Fastify 注册实时前端桥接 SSE/回执/调试路由，并向 tools 骨架登记 `xgai_ui` 主人专用工具。 */
export function registerUiBridgeRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
}): void {
  const { app, bus } = deps;
  const auth = httpCore.createAuthRouter(app, bus);
  const clients = new Map<string, LiveUiClient>();
  const pending = new Map<string, PendingUiRequest>();
  let seq = 0;

  /** 向目标前端发送单条操控指令并等待回执（超时自动中止）。 */
  const dispatchAction = async (args: Record<string, unknown>, preferMobile = false) => {
    const action = recordUtils.readStringField({ record: args, keys: ['action'] }).toLowerCase();
    if (!ALLOWED_UI_ACTIONS.has(action)) {
      throw new Error('action 必须为 clients / inspect / screenshot / click / mouse / type / key 之一');
    }
    if (action === 'clients') {
      const list = summarizeClients(clients);
      return { ok: true, count: list.length, clients: list };
    }
    const target = recordUtils.readStringField({ record: args, keys: ['target'] }) || 'auto';
    const client = pickTargetClient(clients, target, preferMobile);
    seq += 1;
    const requestId = `ui_${String(Date.now())}_${String(seq)}`;
    const cmdPayload = { ...args, action, requestId };
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`前端界面指令 ${action} 执行超时（>${String(UI_ACTION_TIMEOUT_MS / 1000)}s）`));
      }, UI_ACTION_TIMEOUT_MS);
      pending.set(requestId, { platform: client.platform, timer, resolve, reject });
      try {
        client.res.write(`event: ui_cmd\ndata: ${JSON.stringify(cmdPayload)}\n\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(requestId);
        clients.delete(client.clientId);
        reject(new Error(`向前端发送指令失败：${recordUtils.getErrorMessage(err)}`));
      }
    });
  };

  auth.get('/api/ui/events', (req, reply) => {
    const q = recordUtils.toPlainObject(req.query);
    const rawId = recordUtils.readStringField({ record: q, keys: ['clientId'] });
    const clientId = rawId || `ui_${String(Date.now())}_${String(seq += 1)}`;
    const rawPlat = recordUtils.readStringField({ record: q, keys: ['platform'] });
    const platform: 'pc' | 'mobile' = rawPlat === 'mobile' ? 'mobile' : 'pc';
    const res = reply.raw;
    reply.hijack();
    if (res.writableEnded || res.destroyed || req.raw.destroyed) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    const now = Date.now();
    const prev = clients.get(clientId);
    if (prev !== undefined) { try { prev.res.end(); } catch { prev.res.destroy(); } }
    clients.set(clientId, {
      clientId, platform, res, connectedAt: now, lastSeenAt: now,
      title: '', urlPath: '', viewport: { width: 0, height: 0 },
    });
    const drop = (): void => { if (clients.get(clientId)?.res === res) clients.delete(clientId); };
    res.once('close', drop);
    res.once('error', drop);
    res.write(`event: ui_ready\ndata: ${JSON.stringify({ ok: true, clientId, platform })}\n\n`);
  });

  auth.post('/api/ui/sync', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (body === undefined) return;
    const clientId = recordUtils.readStringField({ record: body, keys: ['clientId'] });
    const entry = clients.get(clientId);
    if (entry === undefined) { await reply.send({ ok: true, registered: false }); return; }
    entry.lastSeenAt = Date.now();
    entry.title = recordUtils.readStringField({ record: body, keys: ['title'] }) || entry.title;
    entry.urlPath = recordUtils.readStringField({ record: body, keys: ['urlPath'] }) || entry.urlPath;
    const vp = recordUtils.toPlainObject(body.viewport);
    if (typeof vp.width === 'number' && typeof vp.height === 'number') {
      entry.viewport = { width: Math.round(vp.width), height: Math.round(vp.height) };
    }
    await reply.send({ ok: true, registered: true });
  });

  auth.post('/api/ui/reply', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (body === undefined) return;
    const requestId = recordUtils.readStringField({ record: body, keys: ['requestId'] });
    const waiter = pending.get(requestId);
    if (waiter === undefined) { await reply.send({ ok: true, matched: false }); return; }
    pending.delete(requestId);
    clearTimeout(waiter.timer);
    if (body.ok !== true) {
      const msg = recordUtils.readStringField({ record: body, keys: ['error'] }) || '前端执行界面指令失败';
      waiter.reject(new Error(msg));
      await reply.send({ ok: true, matched: true });
      return;
    }
    const resultObj = recordUtils.toPlainObject(body.result);
    const shotData = recordUtils.readStringField({ record: body, keys: ['screenshotDataUrl'] });
    try {
      const out: Record<string, unknown> = { ok: true, ...resultObj };
      if (shotData.length > 0) Object.assign(out, saveUiScreenshot(bus, shotData, waiter.platform));
      waiter.resolve(out);
    } catch (err) {
      waiter.reject(new Error(recordUtils.getErrorMessage(err)));
    }
    await reply.send({ ok: true, matched: true });
  });

  auth.post('/api/ui/action', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (body === undefined) return;
    try {
      const result = await dispatchAction(body, false);
      await reply.send(result);
    } catch (err) {
      await httpCore.fail(reply, 400, recordUtils.getErrorMessage(err));
    }
  });

  app.addHook('preClose', async () => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('服务停机，前端界面指令已中止'));
    }
    pending.clear();
    for (const c of clients.values()) { try { c.res.end(); } catch { c.res.destroy(); } }
    clients.clear();
  });

  const { objSchema, pStr, pNum, pBool, pArr } = recordUtils;
  bus.CallFn({
    from: 'ch_web_api', plugin: 'tools', fn: 'register',
    args: [{
      name: UI_TOOL_NAME, owner: 'ch_web_api', sessionKinds: ['front', 'work'], requiredParams: ['action'],
      description: '玄圭 AI 专属实时界面自省、截图与键鼠操控工具（支持桌面 PC 与手机 /m/ 双端，仅主人会话可用）：'
        + 'clients 列出在线前端；inspect 扫描当前界面可见按钮/输入框及 e1..eN 引用与坐标；'
        + 'screenshot 捕获当前界面 PNG 截图落盘（可配合 read_file 看图）；'
        + 'click/mouse/type/key 触发真实点击、滚轮、React 输入与键盘事件。',
      parameters: objSchema({
        action: pStr('执行动作', ['clients', 'inspect', 'screenshot', 'click', 'mouse', 'type', 'key']),
        target: pStr('目标前端：auto（默认）/ pc / mobile 或具体 clientId'),
        ref: pStr('由 inspect 返回的元素引用编号，如 e12'),
        selector: pStr('可选 CSS 选择器，未传 ref 时使用'),
        x: pNum('视口 X 坐标（click/mouse 使用）'), y: pNum('视口 Y 坐标（click/mouse 使用）'),
        button: pStr('鼠标按键', ['left', 'right']), doubleClick: pBool('是否双击'),
        mouseAction: pStr('鼠标事件类型', ['move', 'down', 'up', 'hover', 'wheel']),
        deltaX: pNum('滚轮水平位移'), deltaY: pNum('滚轮垂直位移'),
        text: pStr('type 输入文本内容'), clear: pBool('type 前是否先清空'),
        submit: pBool('type 后是否触发回车提交'), key: pStr('key 动作的按键名（如 Enter / Escape / Tab）'),
        modifiers: pArr('组合修饰键（ctrl / shift / alt / meta）'),
      }, ['action']),
      run: async (input) => {
        if (boardUtils.isExternalCustomerSession(input.session)) {
          throw new Error('权限拦截：外部客户沙箱会话禁止调用 xgai_ui 操控前端界面');
        }
        const config = httpCore.readConfig(bus, '校验 xgai_ui 工具主人权限');
        const metaBot = input.session.row.meta.botId;
        let botId = input.session.row.currentBotId;
        if (typeof metaBot === 'string' && metaBot.trim().length > 0) botId = metaBot.trim();
        if (boardUtils.isNonMasterSession({ config, session: input.session, botId })) {
          throw new Error('权限拦截：仅主人会话允许调用 xgai_ui 感知或操控前端界面');
        }
        const preferMobile = input.session.读取扩展数据('mobile') === true;
        const result = await dispatchAction(input.args, preferMobile);
        return JSON.stringify(result);
      },
    }],
    reason: '初始化：登记玄圭 AI 专属前后端实时界面自省、截图与键鼠操控工具 xgai_ui',
  });
}
