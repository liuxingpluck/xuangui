/**
 * 玄圭 AI 专属前后端实时界面感知、截图与键鼠操控桥接路由及 `xgai_ui` 内建工具（归属 `ch_web_api`）。
 * 1. 通过共享 Socket.IO 的 `ui:sync` 事件实时追踪所有已连接的 PC 与手机前端标签页；
 * 2. 通过 `socket.timeout(...).emitWithAck('ui:cmd', ...)` 双向收发执行回执，并将截图 PNG 落盘至 `<logsDir>/ui-screenshots/`；
 * 3. 注册仅主人会话可用的 `xgai_ui` 内建工具与 `POST /api/ui/action` 调试入口，支持 clients/inspect/screenshot/click/mouse/type/key。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Server as SocketIOServer, Socket } from 'socket.io';
import type { Bus } from '../../Bus.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import { readUpstreamObject } from './UpstreamBody.ts';
import * as httpCore from './HttpCore.ts';


// ======================================= 1. 桥接类型与运行时常量 =======================================

const UI_TOOL_NAME = 'xgai_ui';
const UI_ACTION_TIMEOUT_MS = 15_000;
const DESKTOP_BRIDGE_BASE = 'http://127.0.0.1:30192';
const DESKTOP_ACTION_TIMEOUT_MS = 10_000;
const MAX_SCREENSHOT_FILES = 40;
const MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024;
const DESKTOP_ACTIONS = new Set([
  'desktop_windows', 'desktop_inspect', 'desktop_act', 'desktop_capture', 'desktop_pointer',
]);
const ALLOWED_UI_ACTIONS = new Set([
  'clients', 'inspect', 'screenshot', 'click', 'mouse', 'type', 'key',
  'desktop_windows', 'desktop_inspect', 'desktop_act', 'desktop_capture', 'desktop_pointer',
]);

interface LiveUiClient {
  readonly clientId: string;                      /** 浏览器标签页唯一客户端标识 */
  readonly platform: 'pc' | 'mobile';             /** 客户端形态（桌面端或手机端） */
  readonly socket: Socket;                        /** 底层共享 Socket.IO 连接 */
  readonly connectedAt: number;                   /** 建连毫秒时间戳 */
  lastSeenAt: number;                             /** 最近活跃毫秒时间戳 */
  title: string;                                  /** 当前页面标题 */
  urlPath: string;                                /** 当前页面路径 */
  viewport: { width: number; height: number };    /** 当前视口尺寸 */
}


// ======================================= 2. 截图落盘与目标端筛选助手 =======================================

/** 将前端回传的 Base64 PNG 数据流安全落盘至 `<logsDir>/ui-screenshots/` 并按上限滚动清理旧图。 */
function saveUiScreenshot(bus: Bus, dataUrl: string, platform: 'pc' | 'mobile') {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) throw new Error('前端回传截图格式非法（需为 PNG DataURL）');
  if (dataUrl.length > prefix.length + MAX_SCREENSHOT_BYTES * 4 / 3) throw new Error('前端截图过大');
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
  const alive = [...clients.values()].filter((c) => c.socket.connected);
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

/** 解析本机 AOBD 可执行文件路径（环境变量优先，其次按工作目录相对推导）。 */
function resolveAobdBinPath(): string {
  const envBin = (process.env.XGAI_AOBD_BIN ?? '').trim();
  if (envBin) return envBin;
  const candidates = [
    path.resolve(process.cwd(), '..', 'AOBD', 'bin', 'aobd.exe'),
    path.resolve(process.cwd(), '..', 'source', 'AOBD', 'bin', 'aobd.exe'),
    path.resolve(process.cwd(), '..', '..', 'source', 'AOBD', 'bin', 'aobd.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

/** 将跨机 AOBD 回传的 Base64 JPEG 桌面截图落盘至 `<logsDir>/ui-screenshots/` 并滚动清理旧图。 */
function saveDesktopJpegScreenshot(bus: Bus, jpegBase64: string) {
  if (jpegBase64.length > MAX_SCREENSHOT_BYTES * 4 / 3) throw new Error('桌面截图过大');
  const buf = Buffer.from(jpegBase64, 'base64');
  if (buf.length === 0 || buf.length > MAX_SCREENSHOT_BYTES) {
    throw new Error('桌面回传 JPEG 截图大小超出允许范围');
  }
  const logsDir = httpCore.getRuntimeDir(bus, 'logs', '定位跨机桌面截图落盘目录');
  const shotDir = path.join(logsDir, 'ui-screenshots');
  fs.mkdirSync(shotDir, { recursive: true });
  const savedPath = path.join(shotDir, `desktop_${String(Date.now())}.jpg`);
  fs.writeFileSync(savedPath, buf);
  try {
    const jpgs = fs.readdirSync(shotDir).filter((f) => f.endsWith('.jpg')).sort();
    for (let i = 0; i < jpgs.length - MAX_SCREENSHOT_FILES; i += 1) {
      const stale = jpgs[i];
      if (stale) fs.unlinkSync(path.join(shotDir, stale));
    }
  } catch { /* 清理旧桌面截图异常不影响主流程 */ }
  return { savedPath, byteLength: buf.length };
}

/** 静默无窗拉起本机 Windows AOBD 后台 UIA 桌面引擎并等待本地端口就绪。 */
async function ensureAobdRunning(baseUrl: string): Promise<void> {
  const binPath = resolveAobdBinPath();
  if (!fs.existsSync(binPath)) throw new Error(`本机 AOBD 桌面引擎未启动且未找到程序：${binPath}`);
  const child = childProcess.spawn(binPath, [], { windowsHide: true, detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((r) => { setTimeout(r, 200); });
    try {
      const probe = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(800) });
      if (probe.ok) return;
    } catch { /* 等待 AOBD 本地端口就绪 */ }
  }
  throw new Error('已静默拉起 AOBD 桌面引擎，但 127.0.0.1:30192 未在 2 秒内响应');
}

/** 校验动作别名，显式传入的值必须全部合法且一致。 */
function desktopOption(
  args: Record<string, unknown>, keys: string[], valid: string[], fallback: string,
): string {
  const supplied = keys.filter((key) => Object.hasOwn(args, key)).map((key) => args[key]);
  if (!supplied.length) return fallback;
  const value = supplied[0];
  if (typeof value !== 'string' || !valid.includes(value) || supplied.some((item) => item !== value)) {
    throw new Error('桌面动作字段无效或存在冲突：' + keys.join('/'));
  }
  return value;
}


/** 构造桌面桥接参数，指针模式始终由服务端锁定。 */
function desktopPayload(bus: Bus, action: string, args: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (action === 'desktop_windows') return payload;
  if (args.pid !== undefined) {
    if (typeof args.pid !== 'number' || !Number.isSafeInteger(args.pid) || args.pid < 1) throw new Error('pid 无效');
    payload.pid = args.pid;
  }
  if (args.app !== undefined) {
    if (typeof args.app !== 'string' || args.app.length > 256 || !args.app.trim()) throw new Error('app 无效');
    payload.app = args.app.trim();
  }
  if (action === 'desktop_inspect') return payload;
  if (action === 'desktop_capture') {
    const logsDir = httpCore.getRuntimeDir(bus, 'logs', '定位桌面截图落盘目录');
    payload.shotDir = path.join(logsDir, 'ui-screenshots');
    payload.includeBase64 = true;
    return payload;
  }
  for (const key of ['x', 'y', 'x2', 'y2', 'deltaX', 'deltaY']) {
    if (args[key] === undefined) continue;
    if (!Number.isFinite(args[key])) throw new Error('桌面坐标必须为有限数');
    if (action === 'desktop_pointer') payload[key] = args[key];
  }
  if (action === 'desktop_act') {
    const id = args.elementId;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('elementId 必须为正安全整数');
    payload.n = id;
    const fallback = typeof args.text === 'string' && args.text.length > 0 ? 'type' : 'press';
    payload.action = desktopOption(args, ['desktopAction', 'subAction'], ['press', 'focus', 'type'], fallback);
    if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') throw new Error('dryRun 必须为布尔值');
    if (args.dryRun !== undefined) payload.dryRun = args.dryRun;
    if (payload.action === 'type') {
      if (typeof args.text !== 'string' || args.text.length > 65536) throw new Error('输入文本无效');
      payload.text = args.text;
    }
    return payload;
  }
  desktopOption(args, ['pointerMode', 'mode', 'inputMode'], ['background'], 'background');
  payload.mode = 'background';
  const kinds = ['click', 'double', 'drag', 'scroll'];
  payload.kind = desktopOption(args, ['pointerKind', 'subAction', 'kind'], kinds, 'click');
  if (args.button !== undefined) payload.button = desktopOption(args, ['button'], ['left', 'right'], 'left');
  if (args.coordSpace !== undefined) {
    payload.coordSpace = desktopOption(args, ['coordSpace'], ['window', 'norm1000', 'screen'], 'window');
  }
  return payload;
}


/** 将 Windows 原生桌面 UIA/指针指令转发至本机或跨机回环隧道上的 AOBD 后台服务。 */
async function dispatchDesktopBridge(bus: Bus, action: string, args: Record<string, unknown>) {
  const baseUrl = (process.env.XGAI_AOBD_URL ?? '').trim() || DESKTOP_BRIDGE_BASE;
  const routeMap: Record<string, string> = {
    desktop_windows: '/api/windows', desktop_inspect: '/api/uia/inspect',
    desktop_act: '/api/act', desktop_capture: '/api/capture', desktop_pointer: '/api/pointer',
  };
  const relPath = routeMap[action];
  if (!relPath) throw new Error(`不支持的桌面操控动作：${action}`);
  const method = action === 'desktop_windows' ? 'GET' : 'POST';
  const payload = desktopPayload(bus, action, args);
  const invoke = async (): Promise<Response> => fetch(`${baseUrl}${relPath}`, {
    method,
    headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
    body: method === 'POST' ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(DESKTOP_ACTION_TIMEOUT_MS), redirect: 'error',
  });
  let resp: Response;
  try {
    resp = await invoke();
  } catch (err) {
    if (action === 'desktop_act' || action === 'desktop_pointer') {
      throw new Error('桌面动作执行结果未确认，请先检查当前界面', { cause: err });
    }
    if (process.platform !== 'win32' || process.env.XGAI_AOBD_URL?.trim()) {
      throw new Error(
        '未检测到已连接的 Windows AOBD 桌面桥接隧道（请确认本机 127.0.0.1:30192 反向隧道在线）',
        { cause: err },
      );
    }
    await ensureAobdRunning(baseUrl);
    resp = await invoke();
  }
  const body = await readUpstreamObject(resp, MAX_SCREENSHOT_BYTES * 4 / 3 + 512 * 1024);
  if (!resp.ok) throw new Error(`AOBD 桌面引擎响应异常（HTTP ${String(resp.status)}）`);
  if (action === 'desktop_capture') {
    const jpegB64 = typeof body.jpegBase64 === 'string' ? body.jpegBase64.trim() : '';
    if (jpegB64.length > MAX_SCREENSHOT_BYTES * 4 / 3) throw new Error('桌面截图超过限制');
    const origPath = typeof body.savedPath === 'string' ? body.savedPath.trim() : '';
    if (jpegB64.length > 0 && (!origPath || !fs.existsSync(origPath))) {
      const saved = saveDesktopJpegScreenshot(bus, jpegB64);
      body.savedPath = saved.savedPath;
      body.byteLength = saved.byteLength;
    }
    delete body.jpegBase64;
  }
  return body;
}


// ======================================= 3. 路由与 xgai_ui 工具总装 =======================================

/** 向 Fastify 注册实时前端桥接 Socket.IO 监听与调试路由，并向 tools 骨架登记 `xgai_ui` 主人专用工具。 */
export function registerUiBridgeRoutes(deps: {
  readonly app: FastifyInstance;    /** Fastify 实例 */
  readonly bus: Bus;                /** 强类型总线门面 */
  readonly io: SocketIOServer;      /** 共享 Socket.IO 实例 */
}): void {
  const { app, bus, io } = deps;
  const auth = httpCore.createRoleAuthRouter(app, bus, ['boss_admin']);
  const clients = new Map<string, LiveUiClient>();

  /** 向目标前端发送单条操控指令并经 Socket.IO Ack 等待回执（超时自动中止）。 */
  const dispatchAction = async (args: Record<string, unknown>, preferMobile = false) => {
    const action = recordUtils.readStringField({ record: args, keys: ['action'] }).toLowerCase();
    if (!ALLOWED_UI_ACTIONS.has(action)) {
      throw new Error('action 必须为 clients/inspect/screenshot/click/mouse/type/key 或 desktop_* 之一');
    }
    if (DESKTOP_ACTIONS.has(action)) return dispatchDesktopBridge(bus, action, args);
    if (action === 'clients') {
      const list = summarizeClients(clients);
      return { ok: true, count: list.length, clients: list };
    }
    const target = recordUtils.readStringField({ record: args, keys: ['target'] }) || 'auto';
    const client = pickTargetClient(clients, target, preferMobile);
    let replyRaw: unknown;
    try {
      replyRaw = await client.socket.timeout(UI_ACTION_TIMEOUT_MS).emitWithAck('ui:cmd', { ...args, action });
    } catch (err) {
      const msg = recordUtils.getErrorMessage(err);
      if (msg.toLowerCase().includes('timed out') || msg.toLowerCase().includes('timeout')) {
        throw new Error(`前端界面指令 ${action} 执行超时（>${String(UI_ACTION_TIMEOUT_MS / 1000)}s）`, { cause: err });
      }
      throw new Error(`向前端发送指令失败：${msg}`, { cause: err });
    }
    const body = recordUtils.toPlainObject(replyRaw);
    if (body.ok !== true) {
      throw new Error(recordUtils.readStringField({ record: body, keys: ['error'] }) || '前端执行界面指令失败');
    }
    const out: Record<string, unknown> = { ok: true, ...recordUtils.toPlainObject(body.result) };
    const shotData = recordUtils.readStringField({ record: body, keys: ['screenshotDataUrl'] });
    if (shotData.length > 0) Object.assign(out, saveUiScreenshot(bus, shotData, client.platform));
    return out;
  };

  io.on('connection', (socket) => {
    const principal = (socket.data as { auth?: httpCore.HttpAuthContext }).auth;
    if (principal?.role !== 'boss_admin') return;
    let boundClientId = '';
    socket.on('ui:sync', (rawBody: unknown) => {
      const body = recordUtils.toPlainObject(rawBody);
      const clientId = recordUtils.readStringField({ record: body, keys: ['clientId'] })
        || boundClientId || `ui_${socket.id}`;
      const rawPlat = recordUtils.readStringField({ record: body, keys: ['platform'] });
      const platform: 'pc' | 'mobile' = rawPlat === 'mobile' ? 'mobile' : 'pc';
      const now = Date.now();
      if (clientId.length > 128 || (boundClientId && boundClientId !== clientId)) return;
      const owner = clients.get(clientId)?.socket;
      if (owner && owner !== socket && owner.connected) return;
      boundClientId = clientId;
      let entry = clients.get(clientId);
      if (entry?.socket !== socket) {
        entry = {
          clientId, platform, socket, connectedAt: now, lastSeenAt: now,
          title: '', urlPath: '', viewport: { width: 0, height: 0 },
        };
        clients.set(clientId, entry);
      }
      entry.lastSeenAt = now;
      entry.title = recordUtils.readStringField({ record: body, keys: ['title'] }).slice(0, 256) || entry.title;
      entry.urlPath = recordUtils.readStringField({ record: body, keys: ['urlPath'] }).slice(0, 1024) || entry.urlPath;
      const vp = recordUtils.toPlainObject(body.viewport);
      if (typeof vp.width === 'number' && typeof vp.height === 'number'
        && vp.width > 0 && vp.height > 0 && vp.width <= 65535 && vp.height <= 65535) {
        entry.viewport = { width: Math.round(vp.width), height: Math.round(vp.height) };
      }
    });
    socket.on('disconnect', () => {
      if (boundClientId && clients.get(boundClientId)?.socket === socket) clients.delete(boundClientId);
    });
  });

  auth.post('/api/ui/action', async (req, reply) => {
    const body = await httpCore.requireJsonBody(req, reply);
    if (body === undefined) return;
    try {
      const result = await dispatchAction(body, false);
      await reply.send(result);
    } catch (err) {
      const cause = httpCore.createRouteError({ statusCode: 400, message: recordUtils.getErrorMessage(err) });
      const mapped = httpCore.mapPluginRouteError({ err: cause, fallbackMessage: '界面操作失败' });
      await httpCore.fail(reply, mapped.statusCode, mapped.errorText);
    }
  });

  app.addHook('preClose', async () => { clients.clear(); });

  const { objSchema, pStr, pNum, pBool, pArr } = recordUtils;
  bus.CallFn({
    from: 'ch_web_api', plugin: 'tools', fn: 'register',
    args: [{
      name: UI_TOOL_NAME, owner: 'ch_web_api', sessionKinds: ['front', 'work'], requiredParams: ['action'],
      description: '玄圭 AI 专属实时界面自省、截图与操控工具（支持 PC/手机前端与 AOBD 纯后台桌面，仅主人会话可用）：'
        + 'clients/inspect/screenshot/click/mouse/type/key 操控玄圭网页前端；'
        + 'desktop_windows/desktop_inspect/desktop_act/desktop_capture/desktop_pointer '
        + '经 AOBD 桥接纯后台操控原生 Windows 应用（绝不抢占物理键鼠）。',
      parameters: objSchema({
        action: pStr('执行动作', [
          'clients', 'inspect', 'screenshot', 'click', 'mouse', 'type', 'key',
          'desktop_windows', 'desktop_inspect', 'desktop_act', 'desktop_capture', 'desktop_pointer',
        ]),
        target: pStr('目标前端：auto（默认）/ pc / mobile 或具体 clientId'),
        app: pStr('Windows 目标应用名（如 notepad，desktop_* 专用）'),
        pid: pNum('Windows 目标进程 PID（desktop_* 专用）'),
        elementId: pNum('UIA 元素编号 1..N（desktop_act 专用）'),
        desktopAction: pStr('UIA 执行子动作（desktop_act 专用）', ['press', 'focus', 'type']),
        pointerKind: pStr('桌面指针动作（desktop_pointer 专用）', ['click', 'double', 'drag', 'scroll']),
        x2: pNum('拖拽终点 X 坐标（desktop_pointer drag 专用）'),
        y2: pNum('拖拽终点 Y 坐标（desktop_pointer drag 专用）'),
        coordSpace: pStr('桌面坐标空间（desktop_pointer 专用）', ['window', 'norm1000', 'screen']),
        pointerMode: pStr('桌面指针模式（仅允许纯后台 background，严禁物理键鼠）', ['background']),
        dryRun: pBool('仅安全校验与预演，不执行实际动作（desktop_act 专用）'),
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
