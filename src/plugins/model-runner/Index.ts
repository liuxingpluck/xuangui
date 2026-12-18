/**
 * 积木 AI 模型运行服务插件（Cordis Service: `model`，插件名 `model-runner`，v0.8.106）：
 * 1. 核心职责：监听 `session/call-model` 路由请求至上游 OpenAI 兼容 HTTP 接口或本地 `agy-cli` 子进程，
 *    回写 `request.answer` 后收口；支持 429/5xx 指数退避重试与 `reasoning_effort` 400 自动降级剥离；
 * 2. 核心导出：`ModelRunner`（提供 `completeSimple` 轻量单轮补全）、`buildOpenAiMessages`、`buildOpenAiTools`、
 *    `parseOpenAiResponse` 及 OpenAI 协议载荷接口；
 * 3. 上下游协作：依赖 `resources` 解析供应商凭据/代理/超时，被 `sessions`、`bots`（自动标题）与 `decision` 调用。
 */
import { ModelFlow } from '../../flow/B5_Model.ts';
import * as childProcess from 'node:child_process';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import type {
  ChatRequest, CompleteSimpleInput, ModelAnswer, ModuleManifest,
  ProviderConfig, ResolvedModelTarget, SessionMessage, ToolCall, ToolSummary,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as acpRunner from './AcpRunner.ts';


// ======================================= 0. 超时、重试与 OpenAI 协议数据结构常量 =======================================

/** 常规多轮对话单次上游模型请求默认超时时间（毫秒）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** 轻量单轮补全（`completeSimple`，如自动标题/语音决策）总超时时间（毫秒）。 */
const COMPLETE_SIMPLE_TIMEOUT_MS = 15_000;
/** 瞬态 HTTP 错误（429/502/503/504）最大自动重试次数。 */
const MAX_RETRY_COUNT = 2;
/** 指数退避重试基础等待时间与封顶时间（毫秒）。 */
const BASE_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 8000;
/** 触发自动退避重试的瞬态 HTTP 状态码白名单。 */
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

/** 内部思考强度档位向 OpenAI `reasoning_effort` 字段的映射表。 */
const REASONING_EFFORT_MAP: Record<string, string> = {
  none: 'none', off: 'none', low: 'low', medium: 'medium',
  high: 'high', xhigh: 'xhigh', max: 'max', ultra: 'ultra',
};

/** 判断上游供应商是否为 V100 本地推理服务（v100_local 或 :18080）。 */
function isV100LocalProvider(provider: ProviderConfig): boolean {
  return provider.id === 'v100_local' || provider.baseUrl.includes(':18080');
}

/** 按目标供应商与思考档位向请求体注入 `reasoning_effort`（V100 本地同时透传 `chat_template_kwargs`）。 */
function applyThinkingEffortPayload(
  bodyPayload: Record<string, unknown>,
  provider: ProviderConfig,
  rawEffort: unknown,
): void {
  const effort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
  if (effort === 'default' || REASONING_EFFORT_MAP[effort] === undefined) return;
  bodyPayload.reasoning_effort = REASONING_EFFORT_MAP[effort];
  if (isV100LocalProvider(provider)) {
    bodyPayload.chat_template_kwargs = { enable_thinking: effort !== 'none' && effort !== 'off' };
  }
}

/** 检测 HTTP 400 是否因上游不识别思考档位字段所致。 */
function isThinkingEffortRejected400(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  const lowerErr = bodyText.toLowerCase();
  return lowerErr.includes('reasoning_effort') || lowerErr.includes('chat_template_kwargs')
    || lowerErr.includes('unknown field') || lowerErr.includes('invalid');
}

/** OpenAI 兼容助手消息携带的单条工具调用结构。 */
export interface OpenAiToolCallPayload {
  readonly id: string;                           /** 工具调用唯一 ID */
  readonly type: 'function';                     /** 工具调用类型（固定为 function） */
  readonly function: {
    readonly name: string;                       /** 目标工具名称 */
    readonly arguments: string;                  /** JSON 序列化后的工具入参字符串 */
  };                                             /** 函数名称与入参结构 */
}

/** OpenAI 兼容聊天消息体结构。 */
export interface OpenAiMessagePayload {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';    /** 对话角色 */
  readonly content: string;                                   /** 消息正文文本 */
  readonly tool_calls?: readonly OpenAiToolCallPayload[];     /** 助手请求的工具调用清单 */
  readonly tool_call_id?: string;                             /** 工具输出关联的调用 ID */
}

/** OpenAI 兼容工具声明体结构。 */
export interface OpenAiToolPayload {
  readonly type: 'function';                     /** 工具类型（固定为 function） */
  readonly function: {
    readonly name: string;                           /** 工具唯一名称 */
    readonly description: string;                    /** 工具功能说明 */
    readonly parameters: Record<string, unknown>;    /** 工具入参 JSON Schema */
  };                                             /** 工具函数签名定义 */
}


// ======================================= 1. OpenAI Chat Completions 协议编解码 =======================================

/** 将积木 AI 会话消息列表与系统提示词转换为 OpenAI Chat Completions 消息数组。 */
export function buildOpenAiMessages(input: {
  readonly systemPrompts: readonly string[];       /** 系统提示词列表 */
  readonly messages: readonly SessionMessage[];    /** 会话历史消息列表 */
}): OpenAiMessagePayload[] {
  const result: OpenAiMessagePayload[] = [];
  const cleanPrompts = input.systemPrompts.map((line) => line.trim()).filter((line) => line.length > 0);
  if (cleanPrompts.length > 0) result.push({ role: 'system', content: cleanPrompts.join('\n\n') });

  for (const item of input.messages) {
    if (item.role === 'toolResult') {
      result.push({ role: 'tool', content: item.text, tool_call_id: item.toolCallId ?? '' });
      continue;
    }
    if (item.role === 'assistant' && item.toolCalls !== undefined && item.toolCalls.length > 0) {
      const toolCalls: OpenAiToolCallPayload[] = item.toolCalls.map((call) => ({
        id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
      result.push({ role: 'assistant', content: item.text, tool_calls: toolCalls });
      continue;
    }
    result.push({ role: item.role, content: item.text });
  }
  return result;
}

/** 将积木 AI 工具摘要清单转换为 OpenAI function tools 数组。 */
export function buildOpenAiTools(tools: readonly ToolSummary[]): OpenAiToolPayload[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name, description: tool.description,
      parameters: tool.parameters ?? { type: 'object', properties: {}, required: [] },
    },
  }));
}

/** 解析上游 OpenAI Chat Completions 响应 JSON 为标准 `ModelAnswer`（严格校验 tool_calls 参数 JSON）。 */
export function parseOpenAiResponse(rawJson: unknown): ModelAnswer {
  if (!recordUtils.isPlainObject(rawJson)) throw new Error('上游模型响应格式异常，预期 JSON 对象');
  if (!Array.isArray(rawJson.choices) || rawJson.choices.length === 0) {
    throw new Error('上游模型返回空 choices，缺少有效响应消息');
  }
  const firstChoice: unknown = rawJson.choices[0];
  if (!recordUtils.isPlainObject(firstChoice) || !recordUtils.isPlainObject(firstChoice.message)) {
    throw new Error('上游模型响应缺少有效的 choice.message 对象');
  }
  const message = firstChoice.message;
  const replyText = typeof message.content === 'string' ? message.content : '';
  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  const toolCalls: ToolCall[] = [];
  for (const rawItem of rawToolCalls) {
    if (typeof rawItem !== 'object' || rawItem === null) continue;
    const item = recordUtils.toPlainObject(rawItem);
    const fn = recordUtils.toPlainObject(item.function);
    const toolName = typeof fn.name === 'string' ? fn.name : '';
    if (toolName.length === 0) continue;

    const rawArgsText = typeof fn.arguments === 'string' ? fn.arguments.trim() : '';
    let decoded: unknown = {};
    if (rawArgsText.length > 0) {
      try { decoded = JSON.parse(rawArgsText); } catch (parseError) {
        const msg = recordUtils.getErrorMessage(parseError);
        throw new Error(`模型返回的工具调用 ${toolName} 参数 JSON 解析失败（可能被截断）：${msg}`, { cause: parseError });
      }
    }
    if (!recordUtils.isPlainObject(decoded)) {
      const detail = `模型返回的工具调用 ${toolName} 参数不是 JSON 对象`;
      throw new Error(`模型返回的工具调用 ${toolName} 参数 JSON 解析失败（可能被截断）：${detail}`);
    }
    let callId = `call_${String(toolCalls.length + 1)}`;
    if (typeof item.id === 'string' && item.id.length > 0) callId = item.id;
    toolCalls.push({ id: callId, name: toolName, arguments: decoded });
  }
  return { text: replyText, toolCalls };
}


// ======================================= 2. 本地 Antigravity CLI（agy-cli）桥接运行器 =======================================

/** 动态推导 Antigravity CLI 可执行路径。 */
function resolveDefaultAgyPath(): string {
  const envOverride = process.env.AGY_BIN_PATH;
  if (typeof envOverride === 'string' && envOverride.trim().length > 0) return envOverride.trim();
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData === 'string' && localAppData.trim().length > 0) {
    return path.join(localAppData.trim(), 'agy', 'bin', 'agy.exe');
  }
  return 'agy.exe';
}

/** 构造 agy CLI 子进程环境变量：先清理宿主残留代理，再按供应商配置注入专属 HTTP(S) 代理或直连标记。 */
export function buildAgyChildEnv(rawProxy: string | undefined): NodeJS.ProcessEnv {
  const trimmed = typeof rawProxy === 'string' ? rawProxy.trim() : '';
  if (/^(?:direct|none)$/iu.test(trimmed)) return recordUtils.buildProxyChildEnv(undefined, true);
  return recordUtils.buildProxyChildEnv(resolveProviderProxy(rawProxy), false);
}

/** 续聊时按写入顺序保留上次答复后的所有追问及审查反馈。 */
export function buildAgyCliPrompt(
  systemPrompts: readonly string[], messages: readonly SessionMessage[],
  hasConversation: boolean, reviewFeedback?: string,
): string {
  if (hasConversation) {
    const start = messages.findLastIndex((message) => message.role === 'assistant') + 1;
    const turns = messages.slice(start).filter((msg) => msg.role === 'user').map((msg) => msg.text.trim());
    if (reviewFeedback) turns.push(`【本轮审查意见】${reviewFeedback}`);
    if (turns.some(Boolean)) return turns.filter(Boolean).join('\n\n');
  }
  const sysLines = systemPrompts.map((s) => s.trim()).filter((s) => s.length > 0);
  const blocks: string[] = [];
  if (sysLines.length > 0) blocks.push(`[系统指令]\n${sysLines.join('\n\n')}`);
  for (const msg of messages) {
    const cleanText = msg.text.trim();
    if (cleanText.length === 0) continue;
    if (msg.role === 'user' && sysLines.length === 0 && messages.length === 1) {
      blocks.push(cleanText);
      continue;
    }
    blocks.push(`[${msg.role}]\n${cleanText}`);
  }
  if (reviewFeedback) blocks.push(`【本轮审查意见】${reviewFeedback}`);
  return blocks.join('\n\n');
}

/** 解析 `agy -p --output-format json` 标准输出末尾 JSON 对象（回退原文输出）。 */
function parseAgyJsonOutput(rawStdout: string) {
  const cleanOut = rawStdout.trim();
  if (cleanOut.length === 0) return { responseText: '', conversationId: '' };
  const lines = cleanOut.split(/\r?\n/gu);
  for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
    const trimmedLine = (lines[idx] ?? '').trim();
    if (!trimmedLine.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = recordUtils.toPlainObject(JSON.parse(trimmedLine) as unknown); } catch { continue; }
    const responseText = (typeof obj.response === 'string' ? obj.response : '')
      || recordUtils.readStringField({ record: obj, keys: ['text', 'message'] });
    const conversationId = recordUtils.readStringField({ record: obj, keys: ['conversation_id', 'conversationId'] });
    if (responseText.length > 0 || conversationId.length > 0) return { responseText, conversationId };
  }
  return { responseText: cleanOut, conversationId: '' };
}

/** 启动 `agy.exe` 子进程并等待结构化结果返回（支持 AbortSignal 与超时强杀）。 */
function runAgySubprocess(input: {
  readonly executablePath: string;     /** 可执行文件路径 */
  readonly args: readonly string[];    /** CLI 参数列表 */
  readonly timeoutMs: number;          /** 超时毫秒数 */
  readonly proxy?: string;             /** 可选供应商级代理配置 */
  readonly signal: AbortSignal;        /** 中止信号 */
}): Promise<{ readonly responseText: string; readonly conversationId: string }> {
  if (input.signal.aborted) return Promise.reject(new Error('上游模型请求已中止'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const child = childProcess.spawn(input.executablePath, [...input.args], {
      env: buildAgyChildEnv(input.proxy), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onAbort = (): void => { try { child.kill(); } catch { /* 忽略已退出进程异常 */ } };
    const timer = setTimeout(() => { timedOut = true; onAbort(); }, input.timeoutMs);
    const cleanup = (): void => { clearTimeout(timer); input.signal.removeEventListener('abort', onAbort); };
    input.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Uint8Array) => { stdoutChunks.push(Buffer.from(chunk)); });
    child.stderr?.on('data', (chunk: Uint8Array) => { stderrChunks.push(Buffer.from(chunk)); });
    child.on('error', (spawnErr) => {
      if (settled) return;
      settled = true; cleanup();
      reject(new Error(`启动 agy CLI 失败：${recordUtils.getErrorMessage(spawnErr)}`));
    });
    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true; cleanup();
      if (input.signal.aborted && !timedOut) { reject(new Error('上游模型请求已中止')); return; }
      if (timedOut) { reject(new Error(`agy CLI 请求超时（>${String(input.timeoutMs)}ms）`)); return; }
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (exitCode !== 0) {
        const scrubbed = recordUtils.scrubSecretText({ text: stderrText || stdoutText }).slice(0, 300);
        reject(new Error(`agy CLI 返回异常退出码 ${String(exitCode)}：${scrubbed}`));
        return;
      }
      resolve(parseAgyJsonOutput(stdoutText));
    });
  });
}

/** 解析供应商请求超时毫秒数（默认 120000，支持 provider.timeout_ms 覆盖）。 */
function resolveRequestTimeoutMs(provider: ProviderConfig): number {
  if (provider.timeout_ms !== undefined && Number.isFinite(provider.timeout_ms) && provider.timeout_ms > 0) {
    return Math.floor(provider.timeout_ms);
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

/** 解析供应商配置中的 agy 可执行路径与超时参数。 */
function readAgyExecConfig(provider: ProviderConfig) {
  const executablePath = provider.baseUrl.trim() || resolveDefaultAgyPath();
  return { executablePath, timeoutMs: resolveRequestTimeoutMs(provider) };
}

/** 为积木 AI 会话发起一次 `agy-cli` 多轮续聊或首轮推理。 */
async function callAgyCliSession(
  provider: ProviderConfig, modelId: string, request: ChatRequest,
): Promise<ModelAnswer> {
  const execConfig = readAgyExecConfig(provider);
  const existingConvId = acpRunner.readAgyBinding(request, provider.id);
  const promptText = buildAgyCliPrompt(
    request.system, request.messages, existingConvId.length > 0, request.reviewFeedback,
  );
  const cliArgs = ['-p', promptText, '--output-format', 'json', '--model', modelId];
  if (existingConvId.length > 0) cliArgs.push('--conversation', existingConvId);
  const outcome = await runAgySubprocess({
    executablePath: execConfig.executablePath, args: cliArgs,
    timeoutMs: execConfig.timeoutMs, proxy: provider.proxy, signal: request.signal,
  });
  if (outcome.conversationId.length > 0) {
    acpRunner.writeAgyBinding(request, provider.id, outcome.conversationId);
  }
  return { text: outcome.responseText, toolCalls: [] };
}


// ======================================= 3. OpenAI 兼容 HTTP 上游请求与退避重试 =======================================

/** 计算重试前等待毫秒数（优先 Retry-After，回退指数退避封顶 8s）。 */
function computeRetryDelayMs(retryAfterHeader: string | null, attempt: number): number {
  const clean = retryAfterHeader?.trim() ?? '';
  if (clean.length > 0) {
    const sec = Number(clean);
    if (Number.isFinite(sec) && sec >= 0) return Math.min(MAX_RETRY_DELAY_MS, Math.round(sec * 1000));
    const epochMs = Date.parse(clean);
    if (Number.isFinite(epochMs)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, epochMs - Date.now()));
  }
  const expDelay = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * (2 ** attempt));
  return Math.min(MAX_RETRY_DELAY_MS, expDelay + Math.floor(Math.random() * 200));
}

/** 支持中止信号的可取消休眠等待。 */
function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('上游模型请求已中止'));
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { clearTimeout(timer); reject(new Error('上游模型请求已中止')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 解析并校验供应商级 HTTP(S) 代理地址（拦截 socks5 并提示改用 Clash HTTP 端口）。 */
function resolveProviderProxy(rawProxy: string | undefined): string | undefined {
  if (typeof rawProxy !== 'string') return undefined;
  const trimmed = rawProxy.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed.length === 0 || lower === 'direct' || lower === 'none') return undefined;
  if (lower.startsWith('socks5://') || lower.startsWith('socks5h://')) {
    throw new Error('暂不支持 socks5 代理协议，请改用 Clash mixed-port 的 http:// 代理地址');
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    throw new Error('无效的供应商代理协议，仅支持 http:// 或 https://');
  }
  return trimmed;
}

/** 构造 OpenAI Chat Completions 完整请求端点与标准 HTTP 请求头。 */
function buildOpenAiEndpointAndHeaders(provider: ProviderConfig) {
  const cleanBase = provider.baseUrl.replace(/\/+$/u, '');
  const endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (provider.apiKey.length > 0) headers.authorization = `Bearer ${provider.apiKey}`;
  return { endpoint, headers };
}

/** 发起单次带超时、可选供应商代理与会话中止合成信号的 HTTP POST 请求。 */
async function sendSingleModelRequest(input: {
  readonly endpoint: string;                    /** 请求 URL */
  readonly headers: Record<string, string>;     /** HTTP 头 */
  readonly bodyJson: string;                    /** 请求体 JSON */
  readonly timeoutMs: number;                   /** 超时毫秒数 */
  readonly proxyUrl?: string;                   /** 可选代理地址 */
  readonly signal: AbortSignal;                 /** 中止信号 */
}) {
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  const fetchInit: RequestInit & { proxy?: string } = {
    method: 'POST', headers: input.headers, body: input.bodyJson,
    signal: AbortSignal.any([input.signal, timeoutSignal]),
  };
  if (input.proxyUrl !== undefined) fetchInit.proxy = input.proxyUrl;
  try {
    const response = await fetch(input.endpoint, fetchInit);
    return {
      ok: response.ok, status: response.status,
      retryAfter: response.headers.get('retry-after'), text: await response.text(),
    };
  } catch (fetchError) {
    if (timeoutSignal.aborted && !input.signal.aborted) {
      throw new Error(`上游模型接口请求超时（>${String(input.timeoutMs)}ms）`, { cause: fetchError });
    }
    throw fetchError;
  }
}

/** 向 OpenAI 兼容供应商发起非流式请求（含 `reasoning_effort` 400 自动剥离降级与瞬态退避重试）。 */
async function callOpenAiCompatible(
  provider: ProviderConfig, modelId: string, request: ChatRequest,
): Promise<ModelAnswer> {
  const { endpoint, headers } = buildOpenAiEndpointAndHeaders(provider);
  const bodyPayload: Record<string, unknown> = {
    model: modelId, stream: false,
    messages: buildOpenAiMessages({ systemPrompts: request.system, messages: request.messages }),
  };
  if (request.tools.length > 0) bodyPayload.tools = buildOpenAiTools(request.tools);
  applyThinkingEffortPayload(
    bodyPayload, provider, request.session.读取扩展数据('thinkingEffort') ?? request.thinkingEffort,
  );

  const timeoutMs = resolveRequestTimeoutMs(provider);
  const proxyUrl = resolveProviderProxy(provider.proxy);
  let currentBodyJson = JSON.stringify(bodyPayload);
  let reasoningStripped = false;
  let transientAttempts = 0;

  for (;;) {
    const res = await sendSingleModelRequest({
      endpoint, headers, bodyJson: currentBodyJson, timeoutMs, proxyUrl, signal: request.signal,
    });
    if (res.ok) return parseOpenAiResponse(JSON.parse(res.text) as unknown);

    const hasThinkingFields = Object.hasOwn(bodyPayload, 'reasoning_effort')
      || Object.hasOwn(bodyPayload, 'chat_template_kwargs');
    const canStrip = hasThinkingFields && !reasoningStripped && !request.signal.aborted;
    if (canStrip && isThinkingEffortRejected400(res.status, res.text)) {
      delete bodyPayload.reasoning_effort;
      delete bodyPayload.chat_template_kwargs;
      reasoningStripped = true;
      currentBodyJson = JSON.stringify(bodyPayload);
      continue;
    }
    if (!RETRYABLE_HTTP_STATUSES.has(res.status) || transientAttempts >= MAX_RETRY_COUNT || request.signal.aborted) {
      const scrubbed = recordUtils.scrubSecretText({ text: res.text }).slice(0, 300);
      throw new Error(`上游模型接口报错（HTTP ${String(res.status)}）：${scrubbed}`);
    }
    const delayMs = computeRetryDelayMs(res.retryAfter, transientAttempts);
    transientAttempts += 1;
    await sleepWithAbort(delayMs, request.signal);
  }
}


// ======================================= 4. Cordis ModelRunner 服务类 =======================================

/** Cordis 模型运行服务：响应 `session/call-model` 事件并对外提供轻量单轮补全能力。 */
export class ModelRunner extends cordis.Service {
  /** 声明前置依赖 `resources`。 */
  static inject = ['resources'];

  /** 插件自声明能力清单。 */
  static manifest: ModuleManifest = {
    name: 'model-runner', serviceKey: 'model',
    summary: '监听 session/call-model 调用上游大模型，并提供轻量单轮 completeSimple 接口',
    inject: ['resources'], emits: [],
    listens: [{
      event: 'session/call-model', handler: '调用模型并写回回答',
      description: '解析上游供应商并调用 OpenAI 兼容接口，回写 answer 后收口',
    }],
    exports: [{ name: 'completeSimple', kind: 'method', description: '轻量单轮文本补全（15 秒总超时、不重试）' }],
  };

  private readonly bus: Bus;
  private readonly acpManager: acpRunner.AcpRunnerManager;
  private readonly models: ModelFlow;

  /** 构造并挂载模型运行服务。 */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus }) {
    super(ctx, 'model');
    this.bus = config.bus;
    this.models = new ModelFlow(config.bus);
    this.acpManager = new acpRunner.AcpRunnerManager({
      bus: this.bus, resolveExecConfig: readAgyExecConfig,
      buildChildEnv: buildAgyChildEnv, buildPrompt: buildAgyCliPrompt,
    });
    this.ctx.effect(() => () => { this.acpManager.disposeAll(); });
    this.bus.On({
      module: 'model-runner', event: 'session/call-model', handlerName: '调用模型并写回回答',
      reason: '监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer',
      handler: (request) => this.调用模型并写回回答(request),
    });
  }

  /** 执行单个候选目标的轻量单轮纯文本补全。 */
  private async runSingleCompleteSimple(
    target: ResolvedModelTarget, input: CompleteSimpleInput, signal: AbortSignal,
  ): Promise<string> {
    if (target.provider.api === 'agy-acp') {
      const execConfig = readAgyExecConfig(target.provider);
      return this.acpManager.completeSimple({
        provider: target.provider, modelId: target.modelId, systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt, timeoutMs: Math.min(execConfig.timeoutMs, COMPLETE_SIMPLE_TIMEOUT_MS), signal,
      });
    }
    const userMsg: SessionMessage = { role: 'user', text: input.userPrompt, timestamp: Date.now() };
    if (target.provider.api === 'agy-cli') {
      const execConfig = readAgyExecConfig(target.provider);
      const promptText = buildAgyCliPrompt([input.systemPrompt], [userMsg], false);
      const outcome = await runAgySubprocess({
        executablePath: execConfig.executablePath,
        args: ['-p', promptText, '--output-format', 'json', '--model', target.modelId],
        timeoutMs: Math.min(execConfig.timeoutMs, COMPLETE_SIMPLE_TIMEOUT_MS), proxy: target.provider.proxy, signal,
      });
      return outcome.responseText;
    }

    const { endpoint, headers } = buildOpenAiEndpointAndHeaders(target.provider);
    const bodyPayload: Record<string, unknown> = {
      model: target.modelId, stream: false,
      messages: buildOpenAiMessages({ systemPrompts: [input.systemPrompt], messages: [userMsg] }),
    };
    if (typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens) && input.maxTokens > 0) {
      bodyPayload.max_tokens = Math.floor(input.maxTokens);
    }
    if (input.temperature !== undefined) bodyPayload.temperature = input.temperature;
    applyThinkingEffortPayload(bodyPayload, target.provider, input.thinkingEffort);
    const proxyUrl = resolveProviderProxy(target.provider.proxy);
    let res = await sendSingleModelRequest({
      endpoint, headers, bodyJson: JSON.stringify(bodyPayload),
      timeoutMs: COMPLETE_SIMPLE_TIMEOUT_MS, proxyUrl, signal,
    });
    const hasThinkingFields = Object.hasOwn(bodyPayload, 'reasoning_effort')
      || Object.hasOwn(bodyPayload, 'chat_template_kwargs');
    if (!res.ok && hasThinkingFields && !signal.aborted && isThinkingEffortRejected400(res.status, res.text)) {
      delete bodyPayload.reasoning_effort;
      delete bodyPayload.chat_template_kwargs;
      res = await sendSingleModelRequest({
        endpoint, headers, bodyJson: JSON.stringify(bodyPayload),
        timeoutMs: COMPLETE_SIMPLE_TIMEOUT_MS, proxyUrl, signal,
      });
    }
    if (!res.ok) {
      const scrubbed = recordUtils.scrubSecretText({ text: res.text }).slice(0, 300);
      throw new Error(`轻量模型请求报错（HTTP ${String(res.status)}）：${scrubbed}`);
    }
    return parseOpenAiResponse(JSON.parse(res.text) as unknown).text;
  }

  /** 轻量单轮纯文本补全：单次 HTTP POST、15 秒总超时、支持供应商备用链自动切流。 */
  async completeSimple(input: CompleteSimpleInput): Promise<string> {
    if (!recordUtils.isPlainObject(input)) throw new Error('completeSimple 入参必须为对象');
    if (typeof input.model !== 'string' || input.model.trim().length === 0) {
      throw new Error('completeSimple 必须提供非空 model 参数');
    }
    if (typeof input.systemPrompt !== 'string') throw new Error('completeSimple 必须提供字符串类型 systemPrompt');
    if (typeof input.userPrompt !== 'string' || input.userPrompt.trim().length === 0) {
      throw new Error('completeSimple 必须提供非空 userPrompt 参数');
    }
    const signal = input.signal ?? new AbortController().signal;
    return this.models.executeWithFailover({
      model: input.model.trim(), signal,
      runCandidate: (target) => this.runSingleCompleteSimple(target, input, signal),
    });
  }

  /** 沿用插件已提供的回答，否则按供应商与故障转移设置调用模型。建议英文：handleCallModel */
  private async 调用模型并写回回答(request: ChatRequest): Promise<boolean> {
    if (request.answer !== undefined || request.stop !== undefined) return true;
    request.answer = await this.models.executeWithFailover({
      model: request.model, signal: request.signal,
      runCandidate: (target) => {
        if (target.provider.api === 'agy-acp') {
          return this.acpManager.callSession({ provider: target.provider, modelId: target.modelId, request });
        }
        if (target.provider.api === 'agy-cli') return callAgyCliSession(target.provider, target.modelId, request);
        return callOpenAiCompatible(target.provider, target.modelId, request);
      },
    });
    return true;
  }
}
