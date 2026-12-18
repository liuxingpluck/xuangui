/**
 * 桌面屏幕透明导读微引擎（`xgai-screen-guide.exe`）按需生命周期与截图落盘托管模块：
 * 1. 按 `XGAI_SCREEN_GUIDE_BIN` -> `<dataDir>/d3runtime/screen-guide/` -> `<runtimeDir>/d3runtime/screen-guide/`
 *    -> `../DeskDive/bin/` 优先级解析微引擎路径；
 * 2. 仅在 `win32` 首次实际调用且未配置 `XGAI_SCREEN_GUIDE_URL` 时静默无窗拉起（`windowsHide: true`），空闲 900s 自退；
 * 3. 支持 `XGAI_SCREEN_GUIDE_URL` 离线回环注入、截图滚动保存至 `<logsDir>/screen-guide/` 与 `dispose()` 优雅关停；
 * 4. 上游调用方：`src/plugins/screen-guide/Index.ts`；下游依赖：`node:child_process`、`node:net`。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 1. 运行时路径常量与截图落盘限制 =======================================

const ENGINE_EXE_NAME = 'xgai-screen-guide.exe';
const ENGINE_IDLE_EXIT_SEC = 900;
const ENGINE_BOOT_WAIT_MS = 3_600;
const ENGINE_BOOT_POLL_MS = 120;
const ENGINE_HTTP_TIMEOUT_MS = 12_000;
const ENGINE_HEALTH_TIMEOUT_MS = 800;
const ENGINE_SHUTDOWN_TIMEOUT_MS = 1_500;
const MAX_SHOT_FILES = 40;
const MAX_SHOT_BYTES = 12 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 20 * 1024 * 1024;

/** 屏幕导读引擎路径解析上下文。 */
export interface ScreenGuideBinOptions {
  readonly dataDir: string;       /** 运行时数据根目录 */
  readonly runtimeDir: string;    /** 可执行文件所在运行目录 */
}

/** 屏幕导读内部运行时构造配置。 */
export interface ScreenGuideRuntimeOptions {
  readonly getDataDir: () => string;    /** 动态读取当前数据根目录 */
  readonly getLogsDir: () => string;    /** 动态读取当前日志根目录 */
  readonly runtimeDir?: string;         /** 可选覆盖运行目录 */
}

/** 截图落盘回执。 */
export interface SavedObserveShot {
  readonly savedPath: string;     /** 落盘后的绝对文件路径 */
  readonly byteLength: number;    /** 图片文件字节数 */
}


// ======================================= 2. 二进制解析、空闲端口探测与安全响应解析 =======================================

/** 按优先级解析桌面屏幕导读微引擎可执行文件路径（环境变量 -> dataDir -> runtimeDir -> 开发仓）。 */
export function resolveScreenGuideBinPath(opts: ScreenGuideBinOptions): string {
  const envBin = (process.env.XGAI_SCREEN_GUIDE_BIN ?? '').trim();
  if (envBin.length > 0) return envBin;
  const relSub = path.join('d3runtime', 'screen-guide', ENGINE_EXE_NAME);
  const candidates = [
    path.join(opts.dataDir, relSub),
    path.join(opts.runtimeDir, relSub),
    path.resolve(opts.dataDir, '..', 'runtimeS8', relSub),
    path.resolve(process.cwd(), '..', 'DeskDive', 'bin', ENGINE_EXE_NAME),
    path.resolve(import.meta.dirname, '..', '..', '..', '..', 'DeskDive', 'bin', ENGINE_EXE_NAME),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

/** 申请一个立即可用的本地回环空闲 TCP 端口。 */
async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr !== null && typeof addr !== 'string' ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (port > 0) resolve(port);
        else reject(new Error('无法分配本地回环端口'));
      });
    });
  });
}

/** 有界读取上游 JSON 对象，防止畸形响应或超大响应撑爆内存。 */
async function readBoundedJsonObject(resp: Response, maxBytes: number): Promise<Record<string, unknown>> {
  const raw = await resp.text();
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new Error('屏幕导读微引擎响应体积超过安全上限');
  }
  if (raw.trim().length === 0) return {};
  try {
    return recordUtils.toPlainObject(JSON.parse(raw) as unknown);
  } catch {
    return { rawError: raw.slice(0, 300) };
  }
}


// ======================================= 3. ScreenGuideRuntime 按需子进程与截图生命周期管理 =======================================

/** 管理 `xgai-screen-guide.exe` 按需静默拉起、HTTP 转发、截图落盘与停机回收。 */
export class ScreenGuideRuntime {
  private readonly getDataDir: () => string;
  private readonly getLogsDir: () => string;
  private readonly runtimeDir: string;
  private child: childProcess.ChildProcess | undefined;
  private boundPort: number | undefined;
  private startingPromise: Promise<string> | undefined;
  private overrideContacted = false;
  private disposed = false;

  /** 创建屏幕导读微引擎运行时管理器（构造期绝不启动任何子进程）。 */
  constructor(opts: ScreenGuideRuntimeOptions) {
    this.getDataDir = opts.getDataDir;
    this.getLogsDir = opts.getLogsDir;
    this.runtimeDir = opts.runtimeDir?.trim() || path.dirname(process.execPath);
  }

  /** 读取测试或外部覆盖基址（`XGAI_SCREEN_GUIDE_URL`）。 */
  getOverrideUrl(): string {
    return (process.env.XGAI_SCREEN_GUIDE_URL ?? '').trim().replace(/\/+$/u, '');
  }

  /** 判断托管子进程当前是否仍处于存活状态。 */
  isChildAlive(): boolean {
    if (this.child === undefined || this.boundPort === undefined) return false;
    return this.child.exitCode === null && !this.child.killed;
  }

  /** 探测给定基址 `/api/health` 是否健康在线。 */
  private async probeHealth(baseUrl: string): Promise<Record<string, unknown> | undefined> {
    try {
      const resp = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(ENGINE_HEALTH_TIMEOUT_MS), redirect: 'error',
      });
      if (!resp.ok) return undefined;
      const body = await readBoundedJsonObject(resp, 512 * 1024);
      return body.ok === true ? body : undefined;
    } catch {
      return undefined;
    }
  }

  /** 按需静默拉起本机 `xgai-screen-guide.exe` 并等待回环端口就绪。 */
  private async spawnAndAwaitReady(): Promise<string> {
    const binPath = resolveScreenGuideBinPath({ dataDir: this.getDataDir(), runtimeDir: this.runtimeDir });
    if (!fs.existsSync(binPath)) {
      throw new Error(`未找到桌面屏幕导读引擎可执行文件：${binPath}`);
    }
    const port = await allocateLoopbackPort();
    const child = childProcess.spawn(
      binPath, ['--port', String(port), '--idle-exit-sec', String(ENGINE_IDLE_EXIT_SEC)],
      { windowsHide: true, detached: false, stdio: 'ignore' },
    );
    let exitedBeforeReady = false;
    child.once('exit', () => {
      exitedBeforeReady = true;
      if (this.child === child) {
        this.child = undefined;
        this.boundPort = undefined;
      }
    });
    child.once('error', () => {
      exitedBeforeReady = true;
      if (this.child === child) {
        this.child = undefined;
        this.boundPort = undefined;
      }
    });
    this.child = child;
    this.boundPort = port;

    const baseUrl = `http://127.0.0.1:${String(port)}`;
    const deadline = Date.now() + ENGINE_BOOT_WAIT_MS;
    while (Date.now() < deadline && !exitedBeforeReady && !this.disposed) {
      const okHealth = await this.probeHealth(baseUrl);
      if (okHealth !== undefined) return baseUrl;
      await new Promise<void>((resolve) => { setTimeout(resolve, ENGINE_BOOT_POLL_MS); });
    }
    try { child.kill(); } catch { /* 忽略清理失败 */ }
    if (this.child === child) {
      this.child = undefined;
      this.boundPort = undefined;
    }
    throw new Error('桌面屏幕导读引擎静默拉起超时，未能通过本机健康检查');
  }

  /** 解析当前可用引擎基址，必要时在 Windows 上按需静默拉起子进程。 */
  async ensureBaseUrl(): Promise<string> {
    if (this.disposed) throw new Error('screen-guide 插件已卸载停机');
    const overrideUrl = this.getOverrideUrl();
    if (overrideUrl.length > 0) {
      this.overrideContacted = true;
      return overrideUrl;
    }
    if (process.platform !== 'win32') {
      throw new Error('桌面透明导读微引擎仅支持 Windows 本机桌面环境');
    }
    if (this.isChildAlive() && this.boundPort !== undefined) {
      const currentBase = `http://127.0.0.1:${String(this.boundPort)}`;
      const healthy = await this.probeHealth(currentBase);
      if (healthy !== undefined) return currentBase;
      this.child = undefined;
      this.boundPort = undefined;
    }
    if (this.startingPromise !== undefined) return this.startingPromise;
    this.startingPromise = this.spawnAndAwaitReady().finally(() => {
      this.startingPromise = undefined;
    });
    return this.startingPromise;
  }

  /** 查询引擎实时运行状态（非 Windows 未配置测试覆盖时安全返回静默不可用对象）。 */
  async getStatus(): Promise<Record<string, unknown>> {
    const overrideUrl = this.getOverrideUrl();
    if (overrideUrl.length === 0 && process.platform !== 'win32') {
      return {
        ok: true, available: false, running: false, platform: process.platform,
        activeShapesCount: 0, reason: '桌面透明导读微引擎仅在 Windows 环境按需启用',
      };
    }
    const baseUrl = await this.ensureBaseUrl();
    const health = await this.probeHealth(baseUrl);
    if (health === undefined) {
      throw new Error('桌面屏幕导读引擎健康检查失败');
    }
    return {
      ...health, ok: true, available: true, running: true,
      mode: overrideUrl.length > 0 ? 'override' : 'on-demand',
    };
  }

  /** 若引擎当前未启动且非覆盖模式，则无需拉起直接返回已清屏回执；否则转发清屏指令。 */
  async clearOverlay(): Promise<Record<string, unknown>> {
    const overrideUrl = this.getOverrideUrl();
    if (overrideUrl.length === 0 && process.platform !== 'win32') {
      return { ok: true, activeShapesCount: 0, running: false, platform: process.platform };
    }
    if (overrideUrl.length === 0 && !this.isChildAlive()) {
      return { ok: true, activeShapesCount: 0, running: false };
    }
    return this.postJson('/api/clear', {});
  }

  /** 向已就绪的屏幕导读引擎发送 `POST` JSON 指令并返回解析结果。 */
  async postJson(relPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const baseUrl = await this.ensureBaseUrl();
    let resp: Response;
    try {
      resp = await fetch(`${baseUrl}${relPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(ENGINE_HTTP_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (err) {
      throw new Error(`调用桌面屏幕导读引擎失败（${relPath}）：${recordUtils.getErrorMessage(err)}`, { cause: err });
    }
    const body = await readBoundedJsonObject(resp, MAX_JSON_RESPONSE_BYTES);
    if (!resp.ok) {
      const errText = recordUtils.readStringField({ record: body, keys: ['error', 'rawError'] });
      throw new Error(`桌面屏幕导读引擎返回异常（HTTP ${String(resp.status)}）：${errText || '调用失败'}`);
    }
    return body;
  }

  /** 将 `observe` 返回的 Base64 截图安全落盘至 `<logsDir>/screen-guide/` 并滚动清理旧文件。 */
  saveObserveScreenshot(input: {
    readonly imageBase64: string;    /** 不含前缀的 Base64 图片字节流 */
    readonly format: string;         /** 图片格式（jpeg / png） */
  }): SavedObserveShot {
    const clean = input.imageBase64.trim();
    if (clean.length === 0 || clean.length > MAX_SHOT_BYTES * 4 / 3) {
      throw new Error('桌面观测截图 Base64 数据大小超出限制');
    }
    const buf = Buffer.from(clean, 'base64');
    if (buf.length === 0 || buf.length > MAX_SHOT_BYTES) {
      throw new Error('桌面观测截图解码字节大小超出允许范围');
    }
    const ext = input.format.toLowerCase() === 'png' ? 'png' : 'jpg';
    const shotDir = path.join(this.getLogsDir(), 'screen-guide');
    fs.mkdirSync(shotDir, { recursive: true });
    const savedPath = path.join(shotDir, `observe_${String(Date.now())}.${ext}`);
    fs.writeFileSync(savedPath, buf);
    try {
      const files = fs.readdirSync(shotDir).filter((f) => f.endsWith('.jpg') || f.endsWith('.png')).sort();
      for (let i = 0; i < files.length - MAX_SHOT_FILES; i += 1) {
        const stale = files[i];
        if (stale) fs.unlinkSync(path.join(shotDir, stale));
      }
    } catch { /* 清理历史截图失败不影响主返回 */ }
    return { savedPath, byteLength: buf.length };
  }

  /** 停机卸载：向活跃引擎或已接触的覆盖地址发送 `/api/shutdown` 并回收托管子进程。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.startingPromise !== undefined) {
      try { await this.startingPromise; } catch { /* 忽略启动中异常 */ }
    }
    const overrideUrl = this.getOverrideUrl();
    const activeChild = this.child;
    const activePort = this.boundPort;
    let targetBase = '';
    if (overrideUrl.length > 0 && this.overrideContacted) targetBase = overrideUrl;
    else if (activePort !== undefined && this.isChildAlive()) targetBase = `http://127.0.0.1:${String(activePort)}`;

    if (targetBase.length > 0) {
      try {
        await fetch(`${targetBase}/api/shutdown`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: '{}', signal: AbortSignal.timeout(ENGINE_SHUTDOWN_TIMEOUT_MS), redirect: 'error',
        });
      } catch { /* 停机通知允许对端已提前关闭 */ }
    }

    if (activeChild !== undefined && activeChild.exitCode === null && !activeChild.killed) {
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 600);
        activeChild.once('exit', () => { clearTimeout(timer); resolve(true); });
      });
      if (!exited) {
        try { activeChild.kill(); } catch { /* 忽略强杀异常 */ }
      }
    }
    this.child = undefined;
    this.boundPort = undefined;
    this.overrideContacted = false;
  }
}
