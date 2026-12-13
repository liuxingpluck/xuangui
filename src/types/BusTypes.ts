/**
 * 积木 AI Bus 总线原语入参及通用追踪扩展钩子类型定义（独立拆出以保持 `src/Bus.ts` 清爽易读，v0.8.106）：
 * 1. 核心职责：定义 Bus 五大原语入参（Mount / CallFn / ReadVal / Emit / On）、异步追踪上下文（Span / Entry）
 *    以及 7 类结构化轨迹卡片模板（`TraceStepTemplate`）与 `BusTraceSink` 接管器契约；
 * 2. 上游引用方：由 `src/Bus.ts` 统一重导出，并被 `src/trace/Tracer.ts`、`src/trace/TraceCodec.ts`、
 *    `src/sessions/SessionRuntime.ts` 及各业务插件共享。
 */
import type * as cordis from 'cordis';
import type {
  BusEventMap,
  BusEventName,
  EventDispatchMode,
  ModuleManifest,
  PromptSegmentRecord,
  ServiceFnKey,
  ServiceKey,
  ServiceMethod,
  ServiceValKey,
} from './Types.ts';

//==========================================================
// 一、Bus 构造与五大跨插件原语入参契约
//==========================================================

/** Bus 构造配置项。 */
export interface BusOptions {
  readonly dataDir?: string;                  /** 数据目录路径（用于推导默认 <dataDir>/logs） */
  readonly logDir?: string;                   /** 显式日志目录（传空串禁用写盘） */
  readonly consoleLog?: boolean;              /** 是否向控制台输出竖线时间轴（默认 true） */
  readonly enableLog?: boolean;               /** 是否开启竖线日志总开关（默认 true） */
  readonly onLog?: (line: string) => void;    /** 可选日志行观察回调（测试用） */
}

/** bus.Mount 挂载插件入参结构。 */
export interface MountParams<TConfig = undefined> {
  readonly plugin: cordis.Plugin<TConfig>;    /** Cordis 插件类或应用函数 */
  readonly config?: TConfig;                  /** 传递给插件的配置对象 */
  readonly manifest: ModuleManifest;          /** 插件自声明能力清单 */
  readonly reason: string;                    /** 挂载该插件的业务理由 */
  readonly __loc?: string;                    /** 可选编译期注入的相对 src/ 源码位置 */
}

/** bus.CallFn 跨插件调用方法入参结构。 */
export interface CallFnParams<P extends ServiceKey, K extends ServiceFnKey<P>> {
  readonly from: string;                             /** 发起调用的源插件名 */
  readonly plugin: P;                                /** 目标服务键名 */
  readonly fn: K;                                    /** 目标导出方法名 */
  readonly args: Parameters<ServiceMethod<P, K>>;    /** 强类型方法实参列表 */
  readonly reason: string;                           /** 本次跨插件调用的业务理由 */
  readonly __loc?: string;                           /** 可选编译期注入的相对 src/ 源码位置 */
}

/** bus.ReadVal 跨插件读取只读属性入参结构。 */
export interface ReadValParams<P extends ServiceKey, K extends ServiceValKey<P>> {
  readonly from: string;      /** 发起读取的源插件名 */
  readonly plugin: P;         /** 目标服务键名 */
  readonly key: K;            /** 目标导出只读属性名 */
  readonly reason: string;    /** 本次属性读取的业务理由 */
  readonly __loc?: string;    /** 可选编译期注入的相对 src/ 源码位置 */
}

/** bus.Emit 按事件契约派发事件入参结构。 */
export interface EmitParams<E extends BusEventName, M extends EventDispatchMode> {
  readonly from: string;                          /** 发出事件的源插件名 */
  readonly event: E;                              /** 标准事件名称 */
  readonly mode: M;                               /** 投递语义（emit / serial / first） */
  readonly payload: BusEventMap[E]['payload'];    /** 强类型事件载荷 */
  readonly reason: string;                        /** 发出该事件的业务理由 */
  readonly __loc?: string;                        /** 可选编译期注入的相对 src/ 源码位置 */
}

/** bus.On 注册事件监听入参结构。 */
export interface OnParams<E extends BusEventName> {
  readonly module: string;                                                               /** 注册监听的插件名称 */
  readonly event: E;                                                                     /** 监听的标准事件名 */
  readonly handlerName: string;                                                          /** 响应函数名称 */
  readonly reason: string;                                                               /** 监听该事件的业务理由 */
  readonly handler: (payload: BusEventMap[E]['payload']) => BusEventMap[E]['result'];    /** 强类型事件响应回调 */
  readonly __loc?: string;                                                               /** 可选编译期注入的相对 src/ 源码位置 */
}

//==========================================================
// 二、异步作用域、调用树 Span 与入口 ENTRY 上下文
//==========================================================

/** bus.RunWithScope 通用异步作用域执行入参。 */
export interface BusScopeRunParams<T> {
  readonly scopeId: string;    /** 当前异步调用链绑定的通用作用域标识 */
  readonly fn: () => T;        /** 在作用域内执行的同步或异步回调 */
}

/** bus.EmitCustomLine 输出自定义格式化竖线日志入参。 */
export interface BusCustomLineParams {
  readonly line: string;        /** 已格式化完毕的竖线日志文本 */
  readonly scopeId?: string;    /** 可选归属作用域标识（缺省自动读取当前异步作用域） */
}

/** bus.WriteDirectLine 向终端、观察回调与指定文件直写单行日志入参。 */
export interface BusDirectLineParams {
  readonly line: string;          /** 待输出的已格式化日志文本 */
  readonly targetFile: string;    /** 目标落盘文件绝对路径（空串表示仅控制台/回调不写盘） */
}

/** 总线追踪作用域推导回调入参。 */
export interface BusTraceScopeQuery {
  readonly activeScopeId: string;                        /** 当前 AsyncLocalStorage 作用域标识 */
  readonly kind: 'CALL' | 'READ' | 'EMIT' | 'HANDLE';    /** 本次追踪点类别 */
  readonly plugin?: string;                              /** 可选目标服务键名 */
  readonly member?: string;                              /** 可选目标方法或属性名 */
  readonly args?: readonly unknown[];                    /** 可选方法调用实参列表 */
  readonly result?: unknown;                             /** 可选方法调用返回值 */
  readonly payload?: unknown;                            /** 可选事件载荷 */
}

/** bus.RunTraceEntry 会话入口树形根上下文入参描述符。 */
export interface BusTraceEntryInput {
  readonly api: string;             /** 入口接口或渠道标识（如 POST /api/message/async） */
  readonly message?: string;        /** 可选用户发送的原始消息正文 */
  readonly botId?: string;          /** 可选目标机器人 ID */
  readonly model?: string;          /** 可选覆盖模型标识 */
  readonly workspaceId?: string;    /** 可选所属工作区 ID */
  readonly location?: string;       /** 可选相对 src/ 的入口源码位置 */
  readonly channel?: string;        /** 可选渠道插件名（默认 ch_web_api） */
  readonly scopeId?: string;        /** 可选已知会话 ID（如续聊入口） */
}

/** 挂接在根 AsyncLocalStorage 上下文中的延迟落盘 ENTRY 载体。 */
export interface BusRootEntryHolder {
  readonly spanId: string;                  /** 根 ENTRY 节点唯一 span ID */
  readonly time: string;                    /** 入口触发本地时钟文本 */
  readonly entry: BusTraceEntryInput;       /** 入口精简业务入参 */
  readonly flushedSessions: Set<string>;    /** 已写入 ENTRY 根节点的会话 ID 集合 */
}

/** Bus AsyncLocalStorage 调用树 span 上下文。 */
export interface BusSpanContext {
  readonly depth: number;                      /** 当前调用树嵌套深度（ENTRY 根层级为 0） */
  readonly spanId: string;                     /** 当前调用节点唯一 span ID */
  readonly rootEntry?: BusRootEntryHolder;     /** 可选关联的根 ENTRY 载体 */
}

/** bus.RunTraceEntry 在调用树根上下文中执行回调的入参。 */
export interface BusTraceEntryRunParams<T> {
  readonly entry: BusTraceEntryInput;    /** 会话入口受理信息 */
  readonly fn: () => T;                  /** 在树根上下文中执行的回调 */
}

//==========================================================
// 三、结构化轨迹 7 类精简模板与步骤数据结构
//==========================================================

/** 脱敏载荷 JSON 快照文件引用描述符。 */
export interface TracePayloadRef {
  readonly date: string;       /** 日期子目录（YYYYMMDD） */
  readonly file: string;       /** 快照 JSON 文件名 */
  readonly relPath: string;    /** 相对日志路径文本 */
}

/** 入口受理精简模板（template.type = 'entry'）。 */
export interface TraceEntryTemplate {
  readonly type: 'entry';          /** 模板类型标识 */
  readonly api: string;            /** 入口 HTTP API 或渠道标识 */
  readonly message: string;        /** 发送的消息正文预览 */
  readonly botId: string;          /** 目标受理机器人 ID */
  readonly model: string;          /** 目标或解析后的模型标识 */
  readonly workspaceId: string;    /** 归属工作区 ID */
}

/** 会话状态迁移精简模板（template.type = 'state_change'）。 */
export interface TraceStateChangeTemplate {
  readonly type: 'state_change';    /** 模板类型标识 */
  readonly fromState: string;       /** 变更前会话状态 */
  readonly toState: string;         /** 变更后新会话状态 */
  readonly steps: number;           /** 当前累计推理步数 */
  readonly model: string;           /** 当前绑定模型标识 */
}

/** 会话消息写入精简模板（template.type = 'message'）。 */
export interface TraceMessageTemplate {
  readonly type: 'message';    /** 模板类型标识 */
  readonly role: string;       /** 消息角色（user / assistant / toolResult） */
  readonly preview: string;    /** 裁剪后的消息正文预览 */
}

/** 可用工具清单声明精简模板（template.type = 'tools_list'）。 */
export interface TraceToolsListTemplate {
  readonly type: 'tools_list';          /** 模板类型标识 */
  readonly count: number;               /** 可用工具总数量 */
  readonly tools: readonly string[];    /** 完整可用工具名称列表 */
}

/** 单次工具实际执行精简模板（template.type = 'tool_exec'）。 */
export interface TraceToolExecTemplate {
  readonly type: 'tool_exec';        /** 模板类型标识 */
  readonly toolName: string;         /** 执行的目标工具名称 */
  readonly argsPreview: string;      /** 工具入参精简摘要 */
  readonly resultPreview: string;    /** 工具执行返回精简摘要 */
  readonly isError: boolean;         /** 工具执行是否发生报错 */
}

/** 系统提示词分段注入精简模板（template.type = 'prompt_inject'）。 */
export interface TracePromptInjectTemplate {
  readonly type: 'prompt_inject';                         /** 模板类型标识 */
  readonly promptDir: string;                             /** 生效提示词相对根目录（prompts/） */
  readonly segments: readonly PromptSegmentRecord[];      /** 按序注入的各段提示词路径与字数列表 */
}

/** 模型单次调用请求精简模板（template.type = 'model_call'）。 */
export interface TraceModelCallTemplate {
  readonly type: 'model_call';      /** 模板类型标识 */
  readonly model: string;           /** 调用的模型标识 */
  readonly messageCount: number;    /** 携带的上下文消息条数 */
}

/** 轨迹步骤附带的精简模板联合类型。 */
export type TraceStepTemplate =
  | TraceEntryTemplate
  | TraceStateChangeTemplate
  | TraceMessageTemplate
  | TraceToolsListTemplate
  | TraceToolExecTemplate
  | TracePromptInjectTemplate
  | TraceModelCallTemplate;

/** 写入 <sessionId>.trace.jsonl 与返回给前端的单条结构化树形轨迹步骤。 */
export interface StructuredTraceStep {
  readonly seq: number;                                 /** 递增步骤序号（1 起） */
  readonly spanId: string;                              /** 当前调用跨度唯一 ID */
  readonly parentSpanId: string;                        /** 父级调用跨度 ID（根层为空串） */
  readonly depth: number;                               /** 调用树嵌套深度（0 为根层） */
  readonly time: string;                                /** 触发时刻文本（HH:mm:ss.SSS） */
  readonly kind: string;                                /** 节点日志类别（ENTRY / CALL / EMIT / HANDLE 等） */
  readonly from: string;                                /** 发起调用的插件或来源标识 */
  readonly target: string;                              /** 目标函数、插件方法、事件或接口名称 */
  readonly source: string;                              /** 相对 src/ 的源码文件与行号位置 */
  readonly reason: string;                              /** 中文业务原因说明 */
  readonly durationMs?: string;                         /** 可选执行耗时（如 1.2ms） */
  readonly summary?: string;                            /** 可选执行摘要文本 */
  readonly payloadRef?: TracePayloadRef;                /** 可选脱敏 JSON 载荷快照引用 */
  readonly template?: TraceStepTemplate;                /** 可选预设精简展示模板数据 */
}

//==========================================================
// 四、追踪接管器（BusTraceSink）记录与扩展钩子
//==========================================================

/** 投递给外部追踪接管器的单条总线日志记录。 */
export interface BusTraceRecord {
  readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'HANDLE' | 'CUSTOM';    /** 日志记录类别 */
  readonly scopeId: string;                                                   /** 推导后的作用域标识 */
  readonly line: string;                                                      /** 已格式化的竖线日志文本 */
  readonly plugin?: string;                                                   /** 可选目标服务键名 */
  readonly member?: string;                                                   /** 可选目标方法、属性或事件/处理名 */
  readonly args?: readonly unknown[];                                         /** 可选原始调用实参列表 */
  readonly result?: unknown;                                                  /** 可选方法或处理函数返回值 */
  readonly payload?: unknown;                                                 /** 可选事件载荷 */
  readonly error?: string;                                                    /** 可选异常摘要文本 */
  readonly spanId?: string;                                                   /** 可选当前调用 span 标识 */
  readonly parentSpanId?: string;                                             /** 可选父级调用 span 标识 */
  readonly depth?: number;                                                    /** 可选调用树深度 */
  readonly time?: string;                                                     /** 可选本地时钟文本 */
  readonly from?: string;                                                     /** 可选调用源模块名 */
  readonly location?: string;                                                 /** 可选相对 src/ 源码位置 */
  readonly reason?: string;                                                   /** 可选中文调用理由 */
  readonly durationMs?: string;                                               /** 可选耗时数字文本 */
  readonly summary?: string;                                                  /** 可选单行摘要文本 */
  readonly event?: string;                                                    /** 可选 HANDLE 响应的事件名 */
  readonly mode?: EventDispatchMode;                                          /** 可选 EMIT 事件派发语义 */
  readonly rootEntry?: BusRootEntryHolder;                                    /** 可选关联根 ENTRY 载体 */
}

/** 总线通用追踪扩展钩子接口（可由 Sessions 等插件注册接管作用域推导与分片落盘）。 */
export interface BusTraceSink {
  resolveScopeId?(input: BusTraceScopeQuery): string;    /** 推导当前总线调用或事件归属的作用域标识 */
  writeRecord(record: BusTraceRecord): boolean;          /** 消费并路由该条日志；返回 true 表示已接管不再写总日志 */
}
