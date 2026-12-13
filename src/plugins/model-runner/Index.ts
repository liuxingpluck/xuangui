/**
 * 积木 AI 模型运行服务插件（Cordis Service: `model`，插件名 `model-runner`，v0.8.106）：
 * 1. 核心职责：监听 `session/call-model` 路由请求至上游 OpenAI 兼容 HTTP 接口或本地 `agy-cli` 子进程，
 *    回写 `request.answer` 后收口；支持 429/5xx 指数退避重试与 `reasoning_effort` 400 自动降级剥离；
 * 2. 核心导出：`ModelRunner`（提供 `completeSimple` 轻量单轮补全）、`buildOpenAiMessages`、`buildOpenAiTools`、
 *    `parseOpenAiResponse` 及 OpenAI 协议载荷接口；
 * 3. 上下游协作：依赖 `resources` 解析供应商凭据/代理/超时，被 `sessions`、`bots`（自动标题）与 `decision` 调用。
 */
import * as childProcess from 'node:child_process';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Bus } from '../../Bus.ts';
import type {
  ChatRequest,
  CompleteSimpleInput,
  ModelAnswer,
  ModuleManifest,
  ProviderConfig,
  ResolvedModelTarget,
  SessionMessage,
  ToolCall,
  ToolSummary,
} from '../../types/Types.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as acpRunner from './AcpRunner.ts';

//==========================================================
//  0. 超时、重试与 OpenAI 协议数据结构常量
//==========================================================

/** 常规多轮对话单次上游模型请求默认超时时间（毫秒）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** 轻量单轮补全（`completeSimple`，如自动标题/语音决策）总超时时间（毫秒）。 */
const COMPLETE_SIMPLE_TIMEOUT_MS = 15_000;
/** 瞬态 HTTP 错误（429/502/503/504）最大自动重试次数。 */
const MAX_RETRY_COUNT = 2;
/** 指数退避重试基础等待时间（毫秒）。 */
const BASE_RETRY_DELAY_MS = 1000;
/** 退避重试单次最长等待封顶时间（毫秒）。 */
const MAX_RETRY_DELAY_MS = 8000;
/** 触发自动退避重试的瞬态 HTTP 状态码白名单。 */
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
/** 上游触发配额耗尽或鉴权失败后的自动冷却时长（毫秒，15 分钟）。 */
const FAILOVER_COOLDOWN_MS = 15 * 60_000;
/** 禁止触发备用切流的调用参数/响应格式错误特征正则（确保 400 快败与响应校验探针语义不变）。 */
const NON_FAILOVER_ERR_RE = /\bHTTP\s+400\b|参数 JSON 解析失败|返回空 choices|缺少有效的 choice\.message/iu;
/** 触发 15 分钟冷却池的配额/鉴权错误特征正则。 */
const COOLDOWN_ERR_RE = /\bHTTP\s+(?:401|402|403|429)\b|quota|exhausted|rate[\s_-]*limit|revoked|unauthenticated|unauthorized/iu;
/** 内部思考强度档位向 OpenAI `reasoning_effort` 字段的映射表。 */
const REASONING_EFFORT_MAP: Record<string, string> = {
  none: 'none', off: 'none', low: 'low', medium: 'medium',
  high: 'high', xhigh: 'xhigh', max: 'max', ultra: 'ultra',
};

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

//==========================================================
//  1. OpenAI Chat Completions 协议编解码
//==========================================================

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
      const serializedCalls: OpenAiToolCallPayload[] = item.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
      result.push({ role: 'assistant', content: item.text, tool_calls: serializedCalls });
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
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters ?? { type: 'object', properties: {}, required: [] },
    },
  }));
}

/** 解析上游 OpenAI Chat Completions 响应 JSON 为标准 `ModelAnswer`（严格校验 tool_calls 参数 JSON）。 */
export function parseOpenAiResponse(rawJson: unknown): ModelAnswer {
  // 1. 校验顶层响应结构与 choices[0].message 完整性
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


  // 2. 逐条解析并校验工具调用参数（拦截被截断或非 JSON 对象的 arguments）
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
      try {
        decoded = JSON.parse(rawArgsText);
      } catch (parseError) {
        const msg = recordUtils.getErrorMessage(parseError);
        throw new Error(`模型返回的工具调用 ${toolName} 参数 JSON 解析失败（可能被截断）：${msg}`, {
          cause: parseError,
        });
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

//==========================================================
//  2. 本地 Antigravity CLI（agy-cli）桥接运行器
//==========================================================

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
  // 1. 浅拷贝宿主环境并剥离所有残留代理变量，避免全局环境变量干扰供应商级代理配置
  const nextEnv: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined) nextEnv[key] = val;
  }
  delete nextEnv.HTTP_PROXY;
  delete nextEnv.HTTPS_PROXY;
  delete nextEnv.ALL_PROXY;
  delete nextEnv.http_proxy;
  delete nextEnv.https_proxy;
  delete nextEnv.all_proxy;
  delete nextEnv.AGY_DIRECT_PROXY;


  // 2. 若显式声明直连则下发直连标记，否则按合法 HTTP(S) 供应商代理注入专属代理与回环豁免
  const trimmed = typeof rawProxy === 'string' ? rawProxy.trim() : '';
  if (/^(?:direct|none)$/iu.test(trimmed)) {
    nextEnv.AGY_DIRECT_PROXY = '1';
    return nextEnv;
  }
  const proxyUrl = resolveProviderProxy(rawProxy);
  if (proxyUrl !== undefined) {
    nextEnv.HTTP_PROXY = proxyUrl;
    nextEnv.HTTPS_PROXY = proxyUrl;
    nextEnv.NO_PROXY = 'localhost,127.0.0.1';
  }
  return nextEnv;
}

/** 组装传给 `agy -p` 的纯文本提示词（已有 `conversation_id` 时仅传最新用户消息）。 */
function buildAgyCliPrompt(
  systemPrompts: readonly string[],
  messages: readonly SessionMessage[],
  hasConversation: boolean,
  reviewFeedback?: string,
): string {
  // 1. 续聊模式：仅提取最新一条非空用户消息传给底层会话
  if (hasConversation) {
    const lastUser = [...messages].reverse().find((msg) => msg.role === 'user' && msg.text.trim().length > 0);
    if (lastUser !== undefined) {
      const text = lastUser.text.trim();
      return reviewFeedback ? text + '\n\n【本轮审查意见】' + reviewFeedback : text;
    }
  }


  // 2. 首轮模式：拼装系统指令段与全部带角色标签的历史消息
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
  return blocks.join('\n\n');
}

/** 解析 `agy -p --output-format json` 标准输出末尾 JSON 对象（回退原文输出）。 */
function parseAgyJsonOutput(rawStdout: string): {
  readonly responseText: string;      /** 回复正文 */
  readonly conversationId: string;    /** 多轮会话 ID */
} {
  const cleanOut = rawStdout.trim();
  if (cleanOut.length === 0) return { responseText: '', conversationId: '' };
  const lines = cleanOut.split(/\r?\n/gu);
  for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
    const trimmedLine = (lines[idx] ?? '').trim();
    if (!trimmedLine.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = recordUtils.toPlainObject(JSON.parse(trimmedLine) as unknown);
    } catch {
      continue;
    }
    let responseText = typeof obj.response === 'string' ? obj.response : '';
    if (responseText.length === 0) {
      responseText = recordUtils.readStringField({ record: obj, keys: ['text', 'message'] });
    }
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
    // 1. 启动按供应商代理隔离的隐藏窗口子进程并绑定超时定时器与 AbortSignal 强杀监听
    let settled = false;
    let timedOut = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const child = childProcess.spawn(input.executablePath, [...input.args], {
      env: buildAgyChildEnv(input.proxy), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onAbort = (): void => {
      try { child.kill(); } catch { /* 忽略已退出进程异常 */ }
    };
    const timer = setTimeout(() => { timedOut = true; onAbort(); }, input.timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
    };
    input.signal.addEventListener('abort', onAbort, { once: true });


    // 2. 收集 stdout/stderr 分片并在进程出错或关闭时按中止/超时/退出码收敛结果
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
function readAgyExecConfig(provider: ProviderConfig): {
  readonly executablePath: string;    /** 可执行路径 */
  readonly timeoutMs: number;         /** 超时毫秒数 */
} {
  let executablePath = resolveDefaultAgyPath();
  if (provider.baseUrl.trim().length > 0) executablePath = provider.baseUrl.trim();
  return { executablePath, timeoutMs: resolveRequestTimeoutMs(provider) };
}

/** 为积木 AI 会话发起一次 `agy-cli` 多轮续聊或首轮推理。 */
async function callAgyCliSession(
  provider: ProviderConfig, modelId: string, request: ChatRequest,
): Promise<ModelAnswer> {
  const execConfig = readAgyExecConfig(provider);
  const rawConvId = request.session.读取扩展数据('agyConversationId');
  const existingConvId = typeof rawConvId === 'string' ? rawConvId.trim() : '';
  const promptText = buildAgyCliPrompt(
    request.system, request.messages, existingConvId.length > 0, request.reviewFeedback,
  );
  const cliArgs = ['-p', promptText, '--output-format', 'json', '--model', modelId];
  if (existingConvId.length > 0) cliArgs.push('--conversation', existingConvId);
  const outcome = await runAgySubprocess({
    executablePath: execConfig.executablePath,
    args: cliArgs,
    timeoutMs: execConfig.timeoutMs,
    proxy: provider.proxy,
    signal: request.signal,
  });
  if (outcome.conversationId.length > 0) {
    request.session.写入扩展数据({ key: 'agyConversationId', value: outcome.conversationId });
  }
  return { text: outcome.responseText, toolCalls: [] };
}

//==========================================================
//  3. OpenAI 兼容 HTTP 上游请求与退避重试
//==========================================================

/** 计算重试前等待毫秒数（优先 Retry-After，回退指数退避封顶 8s）。 */
function computeRetryDelayMs(retryAfterHeader: string | null, attempt: number): number {
  if (retryAfterHeader !== null && retryAfterHeader.trim().length > 0) {
    const clean = retryAfterHeader.trim();
    const numericSeconds = Number(clean);
    if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(numericSeconds * 1000));
    }
    const targetEpochMs = Date.parse(clean);
    if (Number.isFinite(targetEpochMs)) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, targetEpochMs - Date.now()));
    }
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
  if (trimmed.length === 0) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'direct' || lower === 'none') return undefined;
  if (lower.startsWith('socks5://') || lower.startsWith('socks5h://')) {
    throw new Error('暂不支持 socks5 代理协议，请改用 Clash mixed-port 的 http:// 代理地址');
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    throw new Error('无效的供应商代理协议，仅支持 http:// 或 https://');
  }
  return trimmed;
}

/** 构造 OpenAI Chat Completions 完整请求端点与标准 HTTP 请求头。 */
function buildOpenAiEndpointAndHeaders(provider: ProviderConfig): {
  readonly endpoint: string;                    /** 完整请求 URL */
  readonly headers: Record<string, string>;     /** HTTP 请求头 */
} {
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
}): Promise<{
  readonly ok: boolean;                         /** 是否 2xx 成功 */
  readonly status: number;                      /** HTTP 状态码 */
  readonly retryAfter: string | null;           /** Retry-After 响应头 */
  readonly text: string;                        /** 响应正文 */
}> {
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  const mergedSignal = AbortSignal.any([input.signal, timeoutSignal]);
  const fetchInit: RequestInit & { proxy?: string } = {
    method: 'POST', headers: input.headers, body: input.bodyJson, signal: mergedSignal,
  };
  if (input.proxyUrl !== undefined) fetchInit.proxy = input.proxyUrl;
  try {
    const response = await fetch(input.endpoint, fetchInit);
    const text = await response.text();
    return { ok: response.ok, status: response.status, retryAfter: response.headers.get('retry-after'), text };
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
  // 1. 组装请求端点、消息/工具体与可选 reasoning_effort 参数
  const { endpoint, headers } = buildOpenAiEndpointAndHeaders(provider);
  const bodyPayload: Record<string, unknown> = {
    model: modelId,
    messages: buildOpenAiMessages({ systemPrompts: request.system, messages: request.messages }),
    stream: false,
  };
  if (request.tools.length > 0) bodyPayload.tools = buildOpenAiTools(request.tools);
  const rawEffort = request.session.读取扩展数据('thinkingEffort') ?? request.thinkingEffort;
  const effort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
  if (effort !== 'default' && REASONING_EFFORT_MAP[effort] !== undefined) {
    bodyPayload.reasoning_effort = REASONING_EFFORT_MAP[effort];
  }


  // 2. 循环发起请求：成功解析返回，遇到 400 reasoning_effort 降级剥离，429/5xx 按退避策略重试
  const timeoutMs = resolveRequestTimeoutMs(provider);
  const proxyUrl = resolveProviderProxy(provider.proxy);
  let currentBodyJson = JSON.stringify(bodyPayload);
  let reasoningStripped = false;
  let transientAttempts = 0;

  for (;;) {
    const res = await sendSingleModelRequest({
      endpoint, headers, bodyJson: currentBodyJson, timeoutMs, proxyUrl, signal: request.signal,
    });
    if (res.ok) {
      const parsedJson: unknown = JSON.parse(res.text);
      return parseOpenAiResponse(parsedJson);
    }

    const lowerErr = res.text.toLowerCase();
    const isUnsupportedEffort = res.status === 400
      && (lowerErr.includes('reasoning_effort') || lowerErr.includes('unknown field') || lowerErr.includes('invalid'));
    const canStripEffort = Object.hasOwn(bodyPayload, 'reasoning_effort')
      && !reasoningStripped && !request.signal.aborted && isUnsupportedEffort;
    if (canStripEffort) {
      delete bodyPayload.reasoning_effort;
      reasoningStripped = true;
      currentBodyJson = JSON.stringify(bodyPayload);
      continue;
    }

    const canRetry = RETRYABLE_HTTP_STATUSES.has(res.status)
      && transientAttempts < MAX_RETRY_COUNT
      && !request.signal.aborted;
    if (!canRetry) {
      const scrubbed = recordUtils.scrubSecretText({ text: res.text }).slice(0, 300);
      throw new Error(`上游模型接口报错（HTTP ${String(res.status)}）：${scrubbed}`);
    }
    const delayMs = computeRetryDelayMs(res.retryAfter, transientAttempts);
    transientAttempts += 1;
    await sleepWithAbort(delayMs, request.signal);
  }
}

//==========================================================
//  4. Cordis ModelRunner 服务类
//==========================================================

/** Cordis 模型运行服务：响应 `session/call-model` 事件并对外提供轻量单轮补全能力。 */
export class ModelRunner extends cordis.Service {
  /** 声明前置依赖 `resources`。 */
  static inject = ['resources'];

  /** 插件自声明能力清单。 */
  static manifest: ModuleManifest = {
    name: 'model-runner',
    serviceKey: 'model',
    summary: '监听 session/call-model 调用上游大模型，并提供轻量单轮 completeSimple 接口',
    inject: ['resources'],
    emits: [],
    listens: [
      {
        event: 'session/call-model',
        handler: '调用模型并写回回答',
        description: '解析上游供应商并调用 OpenAI 兼容接口，回写 answer 后收口',
      },
    ],
    exports: [
      { name: 'completeSimple', kind: 'method', description: '轻量单轮文本补全（15 秒总超时、不重试）' },
    ],
  };

  /** 强类型总线门面引用。 */
  private readonly bus: Bus;
  /** 常驻 Antigravity ACP（agy-acp）协议连接池与会话管理器。 */
  private readonly acpManager: acpRunner.AcpRunnerManager;
  /** 上游模型/账号配额或鉴权故障后的冷却截止时间戳表（冷却键 -> 截止毫秒时间戳）。 */
  private readonly cooldownUntil = new Map<string, number>();

  /** 构造并挂载模型运行服务。 */
  constructor(ctx: cordis.Context, config: { readonly bus: Bus }) {
    super(ctx, 'model');
    this.bus = config.bus;
    this.acpManager = new acpRunner.AcpRunnerManager({
      bus: this.bus,
      resolveExecConfig: readAgyExecConfig,
      buildChildEnv: buildAgyChildEnv,
      buildPrompt: buildAgyCliPrompt,
    });
    this.ctx.effect(() => () => {
      this.acpManager.disposeAll();
    });
    this.bus.On({
      module: 'model-runner',
      event: 'session/call-model',
      handlerName: '调用模型并写回回答',
      reason: '监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer',
      handler: (request) => this.调用模型并写回回答(request),
    });
  }

  /** 解析并校验目标模型对应的上游供应商与纯模型名。 */
  private resolveAndValidateModel(fullModel: string): ResolvedModelTarget {
    const target = this.bus.CallFn({
      from: 'model-runner', plugin: 'resources', fn: 'resolveModel', args: [fullModel],
      reason: '按 provider/model 解析上游供应商配置与纯模型名',
    });
    if (target === undefined) {
      throw new Error(`在 config.yaml 的 providers 中找不到模型对应的供应商：${fullModel}`);
    }
    const isAgyApi = target.provider.api === 'agy-cli' || target.provider.api === 'agy-acp';
    if (!isAgyApi && target.provider.baseUrl.length === 0) {
      throw new Error(`供应商 ${target.provider.id} 缺少 base_url 配置`);
    }
    return target;
  }

  /** 计算故障转移冷却键：agy-acp / agy-cli 按账号供应商粒度冷却，聚合网关按完整模型粒度冷却。 */
  private getCooldownKey(target: ResolvedModelTarget): string {
    const isAgyApi = target.provider.api === 'agy-cli' || target.provider.api === 'agy-acp';
    return isAgyApi ? target.provider.id : target.fullModel;
  }

  /** 解析首选模型及其供应商声明的 `fallback_providers` / `fallback_models` 候选链，并按冷却池健康度稳定排序。 */
  private buildFailoverCandidates(primaryTarget: ResolvedModelTarget): ResolvedModelTarget[] {
    const candidates: ResolvedModelTarget[] = [primaryTarget];
    const seen = new Set<string>([primaryTarget.fullModel]);
    const cfg = this.bus.ReadVal({
      from: 'model-runner', plugin: 'resources', key: 'config',
      reason: '读取供应商备用账号与备用模型链配置',
    });
    const rawProviders = recordUtils.isPlainObject(cfg.raw.providers) ? cfg.raw.providers : undefined;
    const rawProv = rawProviders !== undefined && recordUtils.isPlainObject(rawProviders[primaryTarget.provider.id])
      ? rawProviders[primaryTarget.provider.id] as Record<string, unknown>
      : undefined;

    const tryAdd = (rawModelRef: string): void => {
      const clean = rawModelRef.trim();
      if (clean.length === 0) return;
      const attemptRefs = [clean];
      if (!clean.startsWith(`${primaryTarget.provider.id}/`)) {
        attemptRefs.push(`${primaryTarget.provider.id}/${clean}`);
      }
      for (const ref of attemptRefs) {
        try {
          const resolved = this.resolveAndValidateModel(ref);
          if (!seen.has(resolved.fullModel)) {
            seen.add(resolved.fullModel);
            candidates.push(resolved);
          }
          return;
        } catch {
          // 忽略配置中拼写异常或未定义的备用项，继续尝试下一个候选。
        }
      }
    };

    if (rawProv !== undefined) {
      if (Array.isArray(rawProv.fallback_providers)) {
        for (const item of rawProv.fallback_providers) {
          if (typeof item === 'string' && item.trim().length > 0) {
            tryAdd(`${item.trim()}/${primaryTarget.modelId}`);
          }
        }
      }
      if (Array.isArray(rawProv.fallback_models)) {
        for (const item of rawProv.fallback_models) {
          if (typeof item === 'string' && item.trim().length > 0) tryAdd(item);
        }
      }
    }
    if (candidates.length <= 1) return candidates;

    const nowMs = Date.now();
    const healthy: ResolvedModelTarget[] = [];
    const cooled: ResolvedModelTarget[] = [];
    for (const item of candidates) {
      const until = this.cooldownUntil.get(this.getCooldownKey(item)) ?? 0;
      if (until <= nowMs) healthy.push(item);
      else cooled.push(item);
    }
    return [...healthy, ...cooled];
  }

  /** 判定单次上游异常是否允许自动转移至下一个备用候选，以及是否需写入 15 分钟冷却池。 */
  private classifyFailoverError(err: unknown, signal: AbortSignal): {
    readonly canFailover: boolean;       /** 是否允许切换到下一个备用候选 */
    readonly shouldCooldown: boolean;    /** 是否应将当前候选写入 15 分钟冷却池 */
  } {
    if (signal.aborted) return { canFailover: false, shouldCooldown: false };
    const msg = recordUtils.getErrorMessage(err);
    if (NON_FAILOVER_ERR_RE.test(msg)) return { canFailover: false, shouldCooldown: false };
    return { canFailover: true, shouldCooldown: COOLDOWN_ERR_RE.test(msg) };
  }

  /** 按健康候选链顺序执行上游模型调用，故障时自动写入冷却池并无感切流至下一个备用账号或模型。 */
  private async executeWithFailover<T>(input: {
    readonly primaryTarget: ResolvedModelTarget;                         /** 首选解析目标 */
    readonly signal: AbortSignal;                                        /** 本轮请求中止信号 */
    readonly runCandidate: (target: ResolvedModelTarget) => Promise<T>;  /** 单个候选执行器 */
  }): Promise<T> {
    const candidates = this.buildFailoverCandidates(input.primaryTarget);
    let lastErr: unknown;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (candidate === undefined) continue;
      const coolKey = this.getCooldownKey(candidate);
      try {
        const result = await input.runCandidate(candidate);
        this.cooldownUntil.delete(coolKey);
        if (candidate.fullModel !== input.primaryTarget.fullModel) {
          console.warn(
            `[model-runner] 上游故障自动切流成功：${input.primaryTarget.fullModel} -> ${candidate.fullModel}`,
          );
        }
        return result;
      } catch (err: unknown) {
        lastErr = err;
        const { canFailover, shouldCooldown } = this.classifyFailoverError(err, input.signal);
        if (shouldCooldown) this.cooldownUntil.set(coolKey, Date.now() + FAILOVER_COOLDOWN_MS);
        const hasNext = idx + 1 < candidates.length;
        if (!canFailover || !hasNext) throw err;
        console.warn(
          `[model-runner] 候选 ${candidate.fullModel} 调用失败，尝试备用切流：${recordUtils.getErrorMessage(err).slice(0, 160)}`,
        );
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('上游模型调用失败');
  }

  /** 执行单个候选目标的轻量单轮纯文本补全。 */
  private async runSingleCompleteSimple(
    target: ResolvedModelTarget,
    input: CompleteSimpleInput,
    signal: AbortSignal,
  ): Promise<string> {
    if (target.provider.api === 'agy-acp') {
      const execConfig = readAgyExecConfig(target.provider);
      return this.acpManager.completeSimple({
        provider: target.provider,
        modelId: target.modelId,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        timeoutMs: Math.min(execConfig.timeoutMs, COMPLETE_SIMPLE_TIMEOUT_MS),
        signal,
      });
    }
    if (target.provider.api === 'agy-cli') {
      const execConfig = readAgyExecConfig(target.provider);
      const promptText = buildAgyCliPrompt(
        [input.systemPrompt],
        [{ role: 'user', text: input.userPrompt, timestamp: Date.now() }],
        false,
      );
      const cliArgs = ['-p', promptText, '--output-format', 'json', '--model', target.modelId];
      const outcome = await runAgySubprocess({
        executablePath: execConfig.executablePath,
        args: cliArgs,
        timeoutMs: Math.min(execConfig.timeoutMs, COMPLETE_SIMPLE_TIMEOUT_MS),
        proxy: target.provider.proxy,
        signal,
      });
      return outcome.responseText;
    }

    const { endpoint, headers } = buildOpenAiEndpointAndHeaders(target.provider);
    const bodyPayload: Record<string, unknown> = {
      model: target.modelId,
      messages: buildOpenAiMessages({
        systemPrompts: [input.systemPrompt],
        messages: [{ role: 'user', text: input.userPrompt, timestamp: Date.now() }],
      }),
      stream: false,
    };
    if (typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens) && input.maxTokens > 0) {
      bodyPayload.max_tokens = Math.floor(input.maxTokens);
    }
    const res = await sendSingleModelRequest({
      endpoint,
      headers,
      bodyJson: JSON.stringify(bodyPayload),
      timeoutMs: COMPLETE_SIMPLE_TIMEOUT_MS,
      proxyUrl: resolveProviderProxy(target.provider.proxy),
      signal,
    });
    if (!res.ok) {
      const scrubbed = recordUtils.scrubSecretText({ text: res.text }).slice(0, 300);
      throw new Error(`轻量模型请求报错（HTTP ${String(res.status)}）：${scrubbed}`);
    }
    const parsedJson: unknown = JSON.parse(res.text);
    return parseOpenAiResponse(parsedJson).text;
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
    const primaryTarget = this.resolveAndValidateModel(input.model.trim());
    const signal = input.signal ?? new AbortController().signal;
    return this.executeWithFailover({
      primaryTarget,
      signal,
      runCandidate: (target) => this.runSingleCompleteSimple(target, input, signal),
    });
  }

  /** 沿用插件已提供的回答，否则按供应商与故障转移设置调用模型。建议英文：handleCallModel */
  private async 调用模型并写回回答(request: ChatRequest): Promise<boolean> {
    if (request.answer !== undefined || request.stop !== undefined) return true;
    const primaryTarget = this.resolveAndValidateModel(request.model);
    request.answer = await this.executeWithFailover({
      primaryTarget,
      signal: request.signal,
      runCandidate: (target) => {
        if (target.provider.api === 'agy-acp') {
          return this.acpManager.callSession({
            provider: target.provider, modelId: target.modelId, request,
          });
        }
        if (target.provider.api === 'agy-cli') {
          return callAgyCliSession(target.provider, target.modelId, request);
        }
        return callOpenAiCompatible(target.provider, target.modelId, request);
      },
    });
    return true;
  }
}
