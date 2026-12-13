/**
 * 积木 AI AOBB 多开浏览器控制插件（Cordis Service: `aobb`，插件名 `aobb`，v0.8.106）：
 * 1. 核心职责：解析本地 AOBB 控制台基础地址、执行超时与 `AbortSignal` 双重受控 JSON 请求、按需 `ensure` 实例，
 *    并向 `tools` 骨架登记 6 个标准浏览器自动化工具（供 `front` / `work` 会话调用）；
 * 2. 安全边界：导航强校验 `http(s)://` 协议，关闭标签页硬锁 `keepAtLeastOne: true` 防止误杀整个实例；
 * 3. 核心导出：`AOBB_TOOL_NAMES`、`resolveAobbBaseUrl`、`AobbPlugin`（含静态能力清单 `AobbPlugin.manifest`）；
 * 4. 上下游协作：由启动方通过 extraPlugins 显式选装，依赖 `resources` 读取配置、`tools` 登记工具。
 */
import * as cordis from 'cordis';
import type { Bus } from '../../src/Bus.ts';
import type { ExtraPluginSpec, ModuleManifest, ToolSpec } from '../../src/types/Types.ts';
import * as recordUtils from '../../src/utils/RecordUtils.ts';

//==========================================================
// 一、AOBB 默认地址常量与基础 HTTP 通信辅助
//==========================================================

/** 默认 AOBB 控制台基础地址（本机回环默认端口）。 */
const DEFAULT_AOBB_BASE_URL = 'http://127.0.0.1:30098';
/** 单次 AOBB HTTP 自动化请求默认超时时间（毫秒）。 */
const AOBB_REQUEST_TIMEOUT_MS = 15_000;

/** 本插件注册的 6 个 AOBB 工具唯一名称清单。 */
export const AOBB_TOOL_NAMES: readonly string[] = [
  'aobb_status',
  'aobb_list_pages',
  'aobb_navigate',
  'aobb_snapshot',
  'aobb_act',
  'aobb_close_pages',
];

/** 从全局配置快照推导当前生效的 AOBB 控制台基础地址（支持 `aobb.base_url` 或 `programs[aobb-console].url`）。 */
export function resolveAobbBaseUrl(input: { readonly bus: Bus }): string {
  // 1. 优先读取 config.yaml 顶层 aobb 段的显式地址
  const cfg = input.bus.ReadVal({
    from: 'aobb', plugin: 'resources', key: 'config', reason: '读取配置快照解析 AOBB 控制台 HTTP 基础地址',
  });
  const aobbRaw = recordUtils.toPlainObject(cfg.raw.aobb);
  const directUrl = recordUtils.readStringField({ record: aobbRaw, keys: ['base_url', 'baseUrl', 'url'] });
  if (/^https?:\/\//iu.test(directUrl)) return directUrl.replace(/\/+$/u, '');


  // 2. 兼容回退 programs 列表中名为 aobb-console / aobb-dock 的地址，最后回退本机默认地址
  const rawPrograms = Array.isArray(cfg.raw.programs) ? cfg.raw.programs : [];
  for (const rawProg of rawPrograms) {
    if (!recordUtils.isPlainObject(rawProg)) continue;
    const progName = recordUtils.readStringField({ record: rawProg, keys: ['name'] });
    if (progName !== 'aobb-console' && progName !== 'aobb-dock') continue;
    const progUrl = recordUtils.readStringField({ record: rawProg, keys: ['url'] });
    if (/^https?:\/\//iu.test(progUrl)) return progUrl.replace(/\/+$/u, '');
  }
  return DEFAULT_AOBB_BASE_URL;
}

/** 向 AOBB HTTP 服务发起 JSON 请求，受单次超时定时器与会话 `AbortSignal` 双重联动中止控制。 */
async function requestAobbJson(input: {
  readonly baseUrl: string;                   /** AOBB 服务基址 */
  readonly routePath: string;                 /** 请求路径 */
  readonly method: 'GET' | 'POST';            /** HTTP 方法 */
  readonly body?: Record<string, unknown>;    /** 可选 JSON 请求体 */
  readonly signal?: AbortSignal;              /** 可选会话中止信号 */
  readonly timeoutMs?: number;                /** 可选超时毫秒数 */
}): Promise<Record<string, unknown>> {
  // 1. 建立受超时与父级会话中止信号联动的 AbortController
  const controller = new AbortController();
  let timeoutMs = AOBB_REQUEST_TIMEOUT_MS;
  if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutMs = Math.floor(input.timeoutMs);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onParentAbort = (): void => { controller.abort(); };
  if (input.signal !== undefined) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      throw new Error('AOBB 请求已被会话中止');
    }
    input.signal.addEventListener('abort', onParentAbort, { once: true });
  }


  // 2. 发起 HTTP JSON 请求、校验状态码并解析响应体，finally 释放定时器与事件监听
  try {
    const headers: Record<string, string> = {};
    let encodedBody: string | undefined;
    if (input.body !== undefined) {
      headers['content-type'] = 'application/json';
      encodedBody = JSON.stringify(input.body);
    }
    const resp = await fetch(`${input.baseUrl}${input.routePath}`, {
      method: input.method, headers, body: encodedBody, signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`AOBB HTTP ${String(resp.status)}: ${text.slice(0, 240)}`);
    if (text.trim().length === 0) return {};
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new Error(`AOBB 响应非合法 JSON：${text.slice(0, 120)}`); }
    return recordUtils.isPlainObject(parsed) ? parsed : { data: parsed };
  } catch (err) {
    if (timedOut && (input.signal === undefined || !input.signal.aborted)) {
      throw new Error(`AOBB 请求超时（${String(timeoutMs)}ms）：${input.routePath}`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (input.signal !== undefined) input.signal.removeEventListener('abort', onParentAbort);
  }
}

/** 从 AOBB 实例列表响应中提取全部运行中实例 ID 并去重。 */
function extractInstanceIds(payload: Record<string, unknown>): string[] {
  let rawList = payload.instances;
  if (!Array.isArray(rawList) && Array.isArray(payload.data)) rawList = payload.data;
  if (!Array.isArray(rawList)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    let candidate = '';
    if (typeof item === 'string') {
      candidate = item.trim();
    } else if (recordUtils.isPlainObject(item) && item.running !== false) {
      candidate = recordUtils.readStringField({ record: item, keys: ['id', 'instanceId'] });
    }
    if (candidate.length > 0 && !seen.has(candidate)) {
      seen.add(candidate);
      ids.push(candidate);
    }
  }
  return ids;
}

/** 解析目标 AOBB 实例 ID；若需拉起或未显式指定则调用 `ensure` 并回退查询运行实例清单。 */
async function resolveTargetInstanceId(input: {
  readonly baseUrl: string;          /** AOBB 服务基址 */
  readonly explicitId?: string;      /** 可选显式实例 ID */
  readonly forceEnsure?: boolean;    /** 是否强制 ensure */
  readonly signal?: AbortSignal;     /** 可选会话中止信号 */
}): Promise<string> {
  // 1. 非强制 ensure 且显式传入实例 ID 时直接返回
  const cleanId = (input.explicitId ?? '').trim();
  if (cleanId.length > 0 && input.forceEnsure !== true) return cleanId;


  // 2. 调用 /api/v1/ai/ensure 拉起或确认实例在线，若未返回 ID 则回退列举运行实例
  const ensureBody: Record<string, unknown> = {};
  if (cleanId.length > 0) { ensureBody.id = cleanId; ensureBody.instanceId = cleanId; }
  const ensured = await requestAobbJson({
    baseUrl: input.baseUrl, routePath: '/api/v1/ai/ensure', method: 'POST', body: ensureBody, signal: input.signal,
  });
  let ensuredId = recordUtils.readStringField({ record: ensured, keys: ['instanceId', 'id'] });
  if (ensuredId.length === 0 && recordUtils.isPlainObject(ensured.instance)) {
    ensuredId = recordUtils.readStringField({ record: ensured.instance, keys: ['id', 'instanceId'] });
  }
  if (ensuredId.length > 0) return ensuredId;
  if (cleanId.length > 0) return cleanId;
  const listPayload = await requestAobbJson({
    baseUrl: input.baseUrl, routePath: '/api/v1/ai/instances', method: 'GET', signal: input.signal,
  });
  const ids = extractInstanceIds(listPayload);
  if (ids.length > 0 && ids[0] !== undefined) return ids[0];
  throw new Error('未能获取到可用的 AOBB 浏览器实例 ID');
}

//==========================================================
// 二、向 Tools 骨架批量注册 6 个浏览器自动化工具
//==========================================================

/** 向 Tools 骨架登记全部 6 个 AOBB 浏览器控制工具。 */
function registerAobbTools(bus: Bus): void {
  // 1. 构造工具注册辅助函数，并登记状态探针与标签页列举工具（aobb_status / aobb_list_pages）
  const { objSchema, pStr, pNum, pBool, pArr } = recordUtils;
  const addTool = (spec: Omit<ToolSpec, 'owner' | 'sessionKinds'>): void => {
    bus.CallFn({
      from: 'aobb',
      plugin: 'tools',
      fn: 'register',
      args: [{ ...spec, owner: 'aobb', sessionKinds: ['front', 'work'] }],
      reason: `登记 AOBB 浏览器工具 ${spec.name}`,
    });
  };

  addTool({
    name: 'aobb_status',
    description: '检查本地 AOBB 多开浏览器健康状态及当前运行实例列表',
    parameters: { type: 'object', properties: {} },
    run: async (toolInput) => {
      const baseUrl = resolveAobbBaseUrl({ bus });
      try {
        const [health, instances] = await Promise.all([
          requestAobbJson({
            baseUrl, routePath: '/api/v1/health', method: 'GET', signal: toolInput.signal, timeoutMs: 5000,
          }),
          requestAobbJson({
            baseUrl, routePath: '/api/v1/ai/instances', method: 'GET', signal: toolInput.signal, timeoutMs: 5000,
          }),
        ]);
        return JSON.stringify({ ok: true, online: true, baseUrl, health, instances });
      } catch (err) {
        return JSON.stringify({
          ok: false, online: false, baseUrl, error: recordUtils.getErrorMessage(err), instances: [],
        });
      }
    },
  });

  addTool({
    name: 'aobb_list_pages',
    description: '列出指定或全部运行中 AOBB 浏览器实例当前打开的页面标签列表',
    parameters: objSchema({ instanceId: pStr('可选浏览器实例 ID（缺省列举全部实例）') }),
    run: async (toolInput) => {
      const baseUrl = resolveAobbBaseUrl({ bus });
      const explicitId = recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] });
      if (explicitId.length > 0) {
        const pages = await requestAobbJson({
          baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(explicitId)}/pages`,
          method: 'GET', signal: toolInput.signal,
        });
        return JSON.stringify({ ok: true, instanceId: explicitId, ...pages });
      }
      const instPayload = await requestAobbJson({
        baseUrl, routePath: '/api/v1/ai/instances', method: 'GET', signal: toolInput.signal,
      });
      const ids = extractInstanceIds(instPayload);
      const settled = await Promise.allSettled(ids.map(async (id) => {
        const pageRes = await requestAobbJson({
          baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(id)}/pages`,
          method: 'GET', signal: toolInput.signal,
        });
        return { instanceId: id, ...pageRes };
      }));
      const results = settled.map((item, idx) => {
        if (item.status === 'fulfilled') return item.value;
        return { instanceId: ids[idx], ok: false, error: recordUtils.getErrorMessage(item.reason) };
      });
      return JSON.stringify({ ok: true, count: results.length, instances: results });
    },
  });


  // 2. 登记页面导航与 DOM 文本快照抓取工具（aobb_navigate / aobb_snapshot）
  addTool({
    name: 'aobb_navigate',
    description: '确保 AOBB 浏览器实例在线并导航打开目标 URL（默认复用自身标签页）',
    requiredParams: ['url'],
    parameters: objSchema({
      instanceId: pStr('可选目标浏览器实例 ID'), url: pStr('目标页面 HTTP(S) URL 地址'),
      reuseOwnTab: pBool('是否复用自身标签页（默认 true）'),
    }, ['url']),
    run: async (toolInput) => {
      const baseUrl = resolveAobbBaseUrl({ bus });
      const targetUrl = recordUtils.readStringField({ record: toolInput.args, keys: ['url'] });
      if (targetUrl.length === 0) throw new Error('url 不能为空');
      if (!/^https?:\/\//iu.test(targetUrl)) throw new Error('url 必须以 http:// 或 https:// 开头');
      let reuseOwnTab = true;
      if (typeof toolInput.args.reuseOwnTab === 'boolean') reuseOwnTab = toolInput.args.reuseOwnTab;
      const instanceId = await resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        forceEnsure: true,
        signal: toolInput.signal,
      });
      const navRes = await requestAobbJson({
        baseUrl,
        routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/navigate`,
        method: 'POST',
        body: { url: targetUrl, reuseOwnTab },
        signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, ...navRes });
    },
  });

  addTool({
    name: 'aobb_snapshot',
    description: '抓取 AOBB 指定页面的可交互元素引用与文本快照',
    parameters: objSchema({
      instanceId: pStr('可选目标浏览器实例 ID'), pageId: pStr('可选目标页面 ID'),
      maxElements: pNum('可选最大返回元素数量'), maxTextChars: pNum('可选最大文本字符数上限'),
    }),
    run: async (toolInput) => {
      const baseUrl = resolveAobbBaseUrl({ bus });
      const instanceId = await resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        signal: toolInput.signal,
      });
      const body: Record<string, unknown> = {};
      const pageId = recordUtils.readOptionalText({ record: toolInput.args, key: 'pageId', trim: true });
      if (pageId !== undefined) body.pageId = pageId;
      const maxEl = toolInput.args.maxElements;
      if (typeof maxEl === 'number' && Number.isFinite(maxEl) && maxEl > 0) body.maxElements = Math.floor(maxEl);
      const maxTxt = toolInput.args.maxTextChars;
      if (typeof maxTxt === 'number' && Number.isFinite(maxTxt) && maxTxt > 0) body.maxTextChars = Math.floor(maxTxt);
      const snap = await requestAobbJson({
        baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/snapshot`,
        method: 'POST', body, signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, ...snap });
    },
  });


  // 3. 登记页面交互动作与标签页关闭工具（aobb_act / aobb_close_pages）
  addTool({
    name: 'aobb_act',
    description: '在 AOBB 指定页面上执行点击、输入、按键、滚动或脚本求值交互动作',
    requiredParams: ['action'],
    parameters: objSchema({
      instanceId: pStr('可选目标浏览器实例 ID'), pageId: pStr('可选目标页面 ID'),
      action: pStr('交互动作名（click / type / press / scroll / eval 等）'), ref: pStr('可选元素快照引用标识'),
      text: pStr('可选输入文本内容'), key: pStr('可选按键名'), deltaY: pNum('可选纵向滚动像素增量'),
      expression: pStr('可选求值表达式'), humanize: pBool('可选拟人化操作开关'),
    }, ['action']),
    run: async (toolInput) => {
      const baseUrl = resolveAobbBaseUrl({ bus });
      const action = recordUtils.readStringField({ record: toolInput.args, keys: ['action'] });
      if (action.length === 0) throw new Error('action 不能为空');
      const instanceId = await resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        signal: toolInput.signal,
      });
      const body: Record<string, unknown> = { action };
      for (const strKey of ['pageId', 'ref', 'key']) {
        const val = recordUtils.readOptionalText({ record: toolInput.args, key: strKey, trim: true });
        if (val !== undefined) body[strKey] = val;
      }
      const exprVal = recordUtils.readOptionalText({ record: toolInput.args, key: 'expression', trim: false });
      if (exprVal !== undefined) body.expression = exprVal;
      const rawText = toolInput.args.text;
      if (typeof rawText === 'string' && (rawText.length > 0 || action === 'type' || action === 'fill')) {
        body.text = rawText;
      }
      const rawDeltaY = toolInput.args.deltaY;
      if (typeof rawDeltaY === 'number' && Number.isFinite(rawDeltaY)) body.deltaY = rawDeltaY;
      if (typeof toolInput.args.humanize === 'boolean') body.humanize = toolInput.args.humanize;
      const actRes = await requestAobbJson({
        baseUrl, routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/act`,
        method: 'POST', body, signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, ...actRes });
    },
  });

  addTool({
    name: 'aobb_close_pages',
    description: '关闭指定 AOBB 浏览器实例的若干标签页（强制至少保留一个标签页）',
    requiredParams: ['pageIds'],
    parameters: objSchema({
      instanceId: pStr('可选目标浏览器实例 ID'), pageIds: pArr('待关闭页面 ID 列表'),
      keepAtLeastOne: pBool('强制保留至少一个标签页（恒为 true）'),
    }, ['pageIds']),
    run: async (toolInput) => {
      const baseUrl = resolveAobbBaseUrl({ bus });
      if (!Array.isArray(toolInput.args.pageIds)) throw new Error('pageIds 必须为字符串数组');
      const pageIds = toolInput.args.pageIds
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim());
      if (pageIds.length === 0) throw new Error('pageIds 不能为空');
      const instanceId = await resolveTargetInstanceId({
        baseUrl,
        explicitId: recordUtils.readStringField({ record: toolInput.args, keys: ['instanceId'] }),
        signal: toolInput.signal,
      });
      const closeRes = await requestAobbJson({
        baseUrl,
        routePath: `/api/v1/ai/instances/${encodeURIComponent(instanceId)}/pages/close`,
        method: 'POST',
        body: { pageIds, keepAtLeastOne: true },
        signal: toolInput.signal,
      });
      return JSON.stringify({ ok: true, instanceId, keepAtLeastOne: true, ...closeRes });
    },
  });
}

//==========================================================
// 三、AOBB 插件服务类定义
//==========================================================

/** Cordis AOBB 多开浏览器控制插件服务。 */
export class AobbPlugin extends cordis.Service {
  /** 声明前置依赖 `resources` 与 `tools`。 */
  static inject = ['resources', 'tools'];

  /** 插件自声明能力清单。 */
  static manifest: ModuleManifest = {
    name: 'aobb',
    serviceKey: 'aobb',
    summary: '对接本地 AOBB 多开浏览器控制面，提供 6 个浏览器自动化控制工具',
    inject: ['resources', 'tools'],
    emits: [],
    listens: [],
    exports: [
      { name: 'baseUrl', kind: 'readonly', description: '当前解析生效的 AOBB 控制台基础地址' },
      { name: 'listRegisteredToolNames', kind: 'method', description: '列出本插件注册的全部 AOBB 工具名称' },
    ],
  };

  /** 强类型总线门面引用。 */
  private readonly bus: Bus;
  /** 启动时解析生效的 AOBB 控制台基础 URL。 */
  readonly baseUrl: string;

  /** 构造 AOBB 插件并向 Tools 骨架登记全部 6 个浏览器工具。 */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus }) {
    super(ctx, 'aobb');
    this.bus = config.bus;
    this.baseUrl = resolveAobbBaseUrl({ bus: this.bus });
    registerAobbTools(this.bus);
  }

  /** 列出本插件注册的全部 AOBB 浏览器工具名称清单。 */
  listRegisteredToolNames(): readonly string[] {
    return [...AOBB_TOOL_NAMES];
  }
}

/** AOBB 多开浏览器控制插件对外暴露的服务接口。 */
export interface AobbApi {
  readonly baseUrl: string;                        /** 当前解析生效的 AOBB 控制台基础地址 */
  listRegisteredToolNames(): readonly string[];    /** 列出本插件注册的全部 AOBB 工具名称 */
}

declare module '../../src/types/Types.ts' {
  interface BusServiceMap {
    readonly aobb: AobbApi;  /** 仅在选装本插件时可用 */
  }
}


declare module 'cordis' {
  interface Context {
    aobb: AobbApi;  /** 外部控制台适配服务 */
  }
}


/** 仅由明确需要低层浏览器能力的宿主加入 extraPlugins。 建议英文：mountAobb */
export function 挂载浏览器扩展(bus: Bus): ExtraPluginSpec {
  return {
    plugin: AobbPlugin, config: { bus }, manifest: AobbPlugin.manifest,
    reason: '显式启用外部浏览器适配器',
  };
}
