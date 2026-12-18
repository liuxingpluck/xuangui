/**
 * 玄圭 AI 纯内部独立屏幕导读插件（Cordis Service: `screenGuide`，插件名 `screen-guide`）：
 * 1. 零前端界面入口、零独立托盘、零全局键盘鼠标占用，仅注册唯一主人专用的 `screen_guide` 内建工具；
 * 2. 支持 6 类动作：`status`（就绪状态）、`observe`（无标注层多屏高清截图落盘）、`annotate`（透明穿透画框/箭头/圆圈/微软雅黑中文标签）、
 *    `clear`（一键清屏隐藏）、`focus_code`（VS Code 静默跳行联动与可选讲解标注）、`pointer_guide`（需显式 `allowPhysicalPointer: true` 的可控指针引导）；
 * 3. 上游调用方：`src/flow/A1_Main.ts`；下游依赖：`EngineRuntime.ts`、`Bus.ts`。
 */
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import type { ModuleManifest, ScreenGuideApi, SessionInstance } from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import { ScreenGuideRuntime } from './EngineRuntime.ts';


// ======================================= 1. 工具名称、动作白名单与严格参数校验辅助 =======================================

const TOOL_NAME = 'screen_guide';
const ALLOWED_ACTIONS = new Set([
  'status', 'observe', 'annotate', 'clear', 'focus_code', 'pointer_guide',
]);
const ALLOWED_SHAPE_TYPES = new Set(['box', 'arrow', 'circle', 'label']);
const ALLOWED_OBSERVE_FORMATS = new Set(['jpeg', 'png']);
const ALLOWED_POINTER_CLICKS = new Set(['none', 'left', 'double']);
const DEFAULT_ANNOTATE_DURATION_MS = 15_000;

/** 校验并提取可选矩形坐标对象（用于 `bounds` 与 `box`）。 */
function parseRectArg(raw: unknown, fieldName: string): Record<string, number> {
  if (!recordUtils.isPlainObject(raw)) throw new Error(`${fieldName} 必须为包含 x/y/width/height 的对象`);
  const x = raw.x;
  const y = raw.y;
  const width = raw.width;
  const height = raw.height;
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width) || width <= 0
    || typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
    throw new Error(`${fieldName} 必须包含有限 x/y 与正数 width/height`);
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** 校验 `durationMs` 参数并返回合法毫秒值（0 表示不自动消失）。 */
function parseDurationMs(raw: unknown, fallbackMs: number): number {
  if (raw === undefined) return fallbackMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 600_000) {
    throw new Error('durationMs 必须为 0~600000 之间的有限数字');
  }
  return Math.round(raw);
}

/** 校验标注图形数组 `shapes` 的基本结构合法性。 */
function validateShapesArg(rawShapes: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(rawShapes) || rawShapes.length > 64) {
    throw new Error('shapes 必须为长度不超过 64 的标注图形数组');
  }
  const out: Record<string, unknown>[] = [];
  for (let idx = 0; idx < rawShapes.length; idx += 1) {
    const item: unknown = rawShapes[idx];
    if (!recordUtils.isPlainObject(item)) throw new Error(`shapes[${String(idx)}] 必须为对象`);
    const kind = recordUtils.readStringField({ record: item, keys: ['type'] }).toLowerCase();
    const isLegacyNative = Object.hasOwn(item, 'circle') || Object.hasOwn(item, 'box')
      || Object.hasOwn(item, 'arrow') || Object.hasOwn(item, 'label');
    if (!isLegacyNative && !ALLOWED_SHAPE_TYPES.has(kind)) {
      throw new Error(`shapes[${String(idx)}].type 必须为 box/arrow/circle/label 之一`);
    }
    out.push(item);
  }
  return out;
}

/** 校验并组装 `observe` 请求载荷。 */
function buildObservePayload(args: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const monitorId = recordUtils.readStringField({ record: args, keys: ['monitorId'] });
  if (monitorId.length > 128) throw new Error('monitorId 长度不能超过 128');
  if (monitorId.length > 0) payload.monitorId = monitorId;

  if (args.maxWidth !== undefined) {
    if (typeof args.maxWidth !== 'number' || !Number.isInteger(args.maxWidth)
      || args.maxWidth < 0 || args.maxWidth > 7680) {
      throw new Error('maxWidth 必须为 0~7680 之间的整数');
    }
    payload.maxWidth = args.maxWidth;
  }

  const rawFormat = recordUtils.readStringField({ record: args, keys: ['format'] }).toLowerCase();
  if (rawFormat.length > 0) {
    const normFmt = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
    if (!ALLOWED_OBSERVE_FORMATS.has(normFmt)) throw new Error('format 仅支持 jpeg 或 png');
    payload.format = normFmt;
  } else {
    payload.format = 'jpeg';
  }
  return payload;
}

/** 校验并组装 `annotate` 请求载荷。 */
function buildAnnotatePayload(args: Record<string, unknown>): Record<string, unknown> {
  const shapes = validateShapesArg(args.shapes);
  const payload: Record<string, unknown> = {
    shapes,
    durationMs: parseDurationMs(args.durationMs, DEFAULT_ANNOTATE_DURATION_MS),
  };
  if (args.bounds !== undefined) payload.bounds = parseRectArg(args.bounds, 'bounds');
  return payload;
}

/** 校验并组装 `focus_code` 请求载荷。 */
function buildFocusCodePayload(args: Record<string, unknown>): Record<string, unknown> {
  const file = recordUtils.readStringField({ record: args, keys: ['file'] });
  if (file.length === 0 || file.length > 1024 || file.includes('\0')) {
    throw new Error('focus_code 必须提供有效的 file 路径');
  }
  let line = 1;
  if (args.line !== undefined) {
    if (typeof args.line !== 'number' || !Number.isInteger(args.line) || args.line < 1) {
      throw new Error('line 必须为正整数');
    }
    line = args.line;
  }
  const payload: Record<string, unknown> = {
    file,
    line,
    durationMs: parseDurationMs(args.durationMs, DEFAULT_ANNOTATE_DURATION_MS),
  };
  if (args.column !== undefined) {
    if (typeof args.column !== 'number' || !Number.isInteger(args.column) || args.column < 1) {
      throw new Error('column 必须为正整数');
    }
    payload.column = args.column;
  }
  if (args.endLine !== undefined) {
    if (typeof args.endLine !== 'number' || !Number.isInteger(args.endLine) || args.endLine < line) {
      throw new Error('endLine 必须为不小于 line 的正整数');
    }
    payload.endLine = args.endLine;
  }
  const title = recordUtils.readStringField({ record: args, keys: ['title'] });
  if (title.length > 0) payload.title = title.slice(0, 120);
  const note = recordUtils.readStringField({ record: args, keys: ['note'] });
  if (note.length > 0) payload.note = note.slice(0, 800);
  if (args.box !== undefined) payload.box = parseRectArg(args.box, 'box');
  if (args.arrow !== undefined) {
    if (!recordUtils.isPlainObject(args.arrow)) throw new Error('arrow 必须为对象');
    payload.arrow = args.arrow;
  }
  if (args.shapes !== undefined) payload.shapes = validateShapesArg(args.shapes);
  if (args.bringToFront !== undefined) {
    if (typeof args.bringToFront !== 'boolean') throw new Error('bringToFront 必须为布尔值');
    payload.bringToFront = args.bringToFront;
  }
  return payload;
}

/** 校验并组装 `pointer_guide` 请求载荷（强制显式授权 `allowPhysicalPointer: true`）。 */
function buildPointerGuidePayload(args: Record<string, unknown>): Record<string, unknown> {
  if (args.allowPhysicalPointer !== true) {
    throw new Error('安全拦截：pointer_guide 必须显式传入 allowPhysicalPointer: true 才允许移动物理指针');
  }
  const x = args.x;
  const y = args.y;
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
    throw new Error('pointer_guide 必须提供有限数字坐标 x 与 y');
  }
  const payload: Record<string, unknown> = { x, y };
  if (args.norm !== undefined) {
    if (typeof args.norm !== 'boolean') throw new Error('norm 必须为布尔值');
    payload.norm = args.norm;
  }
  const rawClick = recordUtils.readStringField({ record: args, keys: ['click'] }).toLowerCase();
  if (rawClick.length > 0) {
    if (!ALLOWED_POINTER_CLICKS.has(rawClick)) throw new Error('click 必须为 none / left / double 之一');
    payload.click = rawClick;
  }
  if (args.speedMs !== undefined) {
    if (typeof args.speedMs !== 'number' || !Number.isFinite(args.speedMs)
      || args.speedMs < 50 || args.speedMs > 5000) {
      throw new Error('speedMs 必须为 50~5000 之间的有限数字');
    }
    payload.speedMs = Math.round(args.speedMs);
  }
  return payload;
}


// ======================================= 2. Cordis ScreenGuide 独立内部插件服务类 =======================================

/** 纯内部独立屏幕导读 Cordis 服务（无多余 UI、按需静默拉起 `xgai-screen-guide.exe`）。 */
export class ScreenGuide extends cordis.Service implements ScreenGuideApi {
  static inject = ['resources', 'tools'];

  static manifest: ModuleManifest = {
    name: 'screen-guide',
    serviceKey: 'screenGuide',
    summary: '按需静默拉起桌面透明标注微引擎，提供无遮挡多屏截图、中文标注、VS Code 跳行与可控光标引导',
    inject: ['resources', 'tools'],
    emits: [],
    listens: [],
    exports: [
      { name: 'getStatus', kind: 'method', description: '探测屏幕导读微引擎在线与可用状态' },
      { name: 'executeAction', kind: 'method', description: '执行屏幕观测、透明标注、清屏、VS Code 跳行或受控光标引导' },
    ],
  };

  private readonly bus: Bus;
  private readonly runtime: ScreenGuideRuntime;

  /** 构造并注册内部唯一 `screen_guide` 工具与卸载回收钩子。 */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus /** 强类型总线门面 */ }) {
    super(ctx, 'screenGuide');
    this.bus = config.bus;
    this.runtime = new ScreenGuideRuntime({
      getDataDir: () => this.bus.ReadVal({
        from: 'screen-guide', plugin: 'resources', key: 'root', reason: '解析屏幕导读引擎数据目录路径',
      }),
      getLogsDir: () => this.bus.CallFn({
        from: 'screen-guide', plugin: 'resources', fn: 'getRuntimeDir',
        args: ['logs'], reason: '解析屏幕导读观测截图落盘目录',
      }),
    });
    this.ctx.effect(() => () => this.runtime.dispose());
    this.registerTool();
  }

  /** 查询桌面屏幕导读引擎当前就绪状态。 */
  getStatus(): Promise<Record<string, unknown>> {
    return this.runtime.getStatus();
  }

  /** 执行屏幕导读动作（含完整参数校验与 `observe` 截图自动落盘脱敏）。 */
  async executeAction(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = recordUtils.readStringField({ record: args, keys: ['action'] }).toLowerCase();
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new Error('action 必须为 status / observe / annotate / clear / focus_code / pointer_guide 之一');
    }
    if (action === 'status') return this.runtime.getStatus();
    if (action === 'clear') return this.runtime.clearOverlay();
    if (action === 'observe') {
      const payload = buildObservePayload(args);
      const res = await this.runtime.postJson('/api/observe', payload);
      const imgB64 = recordUtils.readStringField({ record: res, keys: ['imageBase64'] });
      if (imgB64.length > 0) {
        const fmt = recordUtils.readStringField({ record: res, keys: ['format'] }) || 'jpeg';
        const saved = this.runtime.saveObserveScreenshot({ imageBase64: imgB64, format: fmt });
        res.savedPath = saved.savedPath;
        res.byteLength = saved.byteLength;
        delete res.imageBase64;
      }
      return res;
    }
    if (action === 'annotate') return this.runtime.postJson('/api/annotate', buildAnnotatePayload(args));
    if (action === 'focus_code') return this.runtime.postJson('/api/focus-code', buildFocusCodePayload(args));
    return this.runtime.postJson('/api/pointer-guide', buildPointerGuidePayload(args));
  }

  /** 校验当前会话为主人私有会话（拒绝外部客户沙箱与非主人成员会话）。 */
  private assertOwnerSession(session: SessionInstance): void {
    if (boardUtils.isExternalCustomerSession(session)) {
      throw new Error('权限拦截：外部客户沙箱会话禁止调用 screen_guide');
    }
    const config = this.bus.ReadVal({
      from: 'screen-guide', plugin: 'resources', key: 'config', reason: '校验 screen_guide 工具主人权限',
    });
    const metaBot = session.row.meta.botId;
    let botId = session.row.currentBotId;
    if (typeof metaBot === 'string' && metaBot.trim().length > 0) botId = metaBot.trim();
    if (boardUtils.isNonMasterSession({ config, session, botId })) {
      throw new Error('权限拦截：仅主人会话允许调用 screen_guide');
    }
  }

  /** 向全局 tools 骨架登记主人专属 `screen_guide` 工具。 */
  private registerTool(): void {
    const { objSchema, pStr, pNum, pBool, pArr } = recordUtils;
    this.bus.CallFn({
      from: 'screen-guide', plugin: 'tools', fn: 'register',
      args: [{
        name: TOOL_NAME,
        owner: 'screen-guide',
        sessionKinds: ['front', 'work'],
        requiredParams: ['action'],
        description: '玄圭 AI 内部独立桌面透明标注与代码领读工具（仅主人会话可用，平时零驻留进程零界面）：'
          + 'status 查询引擎状态；observe 截取不含透明标注层的多屏桌面图并落盘（配合 read_file 看图）；'
          + 'annotate 在屏幕上绘制完全穿透鼠标的框/箭头/圆圈与微软雅黑高清中文讲解签（默认不移动鼠标）；'
          + 'clear 一键清屏隐藏叠加层；focus_code 静默置顶跳行打开 VS Code 并附带可选讲解标注；'
          + 'pointer_guide 仅在显式传入 allowPhysicalPointer=true 时执行可 10ms 人工接管中止的平滑光标引导。',
        parameters: objSchema({
          action: pStr('执行动作', ['status', 'observe', 'annotate', 'clear', 'focus_code', 'pointer_guide']),
          monitorId: pStr('可选显示器 ID 或 primary（observe 专用）'),
          maxWidth: pNum('可选截图最大宽度像素（0 表示原生分辨率，默认 1920，observe 专用）', true),
          format: pStr('截图编码格式（默认 jpeg，observe 专用）', ['jpeg', 'png']),
          shapes: pArr('透明标注图形数组（box/arrow/circle/label，annotate 与 focus_code 可选）'),
          bounds: objSchema({
            x: pNum('参考区域左上角 X', true), y: pNum('参考区域左上角 Y', true),
            width: pNum('参考区域宽度', true), height: pNum('参考区域高度', true),
          }),
          durationMs: pNum('标注持续毫秒数（0 表示常驻至 clear，默认 15000）', true),
          file: pStr('目标源码路径（focus_code 专用）'),
          line: pNum('目标行号（1 基正整数，focus_code 专用）', true),
          column: pNum('目标列号（1 基正整数，focus_code 可选）', true),
          endLine: pNum('目标结束行号（focus_code 可选）', true),
          title: pStr('讲解短标题（focus_code 可选）'),
          note: pStr('透明浮层中文讲解正文（focus_code 可选）'),
          box: objSchema({
            x: pNum('高亮框左上角 X', true), y: pNum('高亮框左上角 Y', true),
            width: pNum('高亮框宽度', true), height: pNum('高亮框高度', true),
          }),
          arrow: objSchema({
            x1: pNum('起点 X'), y1: pNum('起点 Y'), x2: pNum('终点 X'), y2: pNum('终点 Y'),
          }),
          bringToFront: pBool('是否置顶切换 VS Code 到目标行（focus_code 默认 true）'),
          allowPhysicalPointer: pBool('必须显式传 true 才允许 pointer_guide 移动物理鼠标（防误触）'),
          x: pNum('目标光标 X 坐标（pointer_guide 专用）'),
          y: pNum('目标光标 Y 坐标（pointer_guide 专用）'),
          norm: pBool('x/y 是否为 0~1 归一化虚拟桌面坐标（pointer_guide 可选）'),
          click: pStr('到达后可选点击方式（默认 none，pointer_guide 专用）', ['none', 'left', 'double']),
          speedMs: pNum('平滑缓动耗时毫秒数（50~5000，pointer_guide 可选）', true),
        }, ['action']),
        run: async (input) => {
          this.assertOwnerSession(input.session);
          const result = await this.executeAction(input.args);
          return JSON.stringify(result);
        },
      }],
      reason: '初始化：挂载纯内部独立桌面透明标注与代码领读工具 screen_guide',
    });
  }
}
