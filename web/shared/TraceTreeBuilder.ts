/**
 * 积木 AI 执行轨迹解析、N 层调用树与「插件 × 步骤」二维矩阵构建器。
 * 1. 文本解析：兼容解析新版定宽对齐竖线日志与历史单行日志（`parseTraceTimeline`），按事件名精准挂接 `[HANDLE]` 子节点。
 * 2. 结构化树构建：优先消费后端 `StructuredTraceStep[]` 组装真 N 层嵌套调用树（`buildTraceTree`），缺失时平滑回退文本解析。
 * 3. 展示策略与矩阵：提供关键主干默认展开策略、树统计及二维链路矩阵构建（`buildTraceMatrix`）。
 * 4. 调用方：`web/shared/SessionLogDrawer.tsx`、`web/shared/TraceStepCards.tsx`、`web/mobile/shared/MobileTraceOverlay.tsx`。
 */
import type * as types from '../types/Types.ts';

//==========================================================
// 轨迹节点、N 层调用树与二维矩阵类型契约
//==========================================================

/** 可点击查看完整 JSON 快照的引用描述符。 */
export type TracePayloadRef = types.TracePayloadRef;

/** 结构化单步执行轨迹节点（顶层节点可挂接缩进子步骤）。 */
export interface TraceStepNode {
  readonly id: string;                   /** 唯一渲染键 */
  readonly lineNo: number;               /** 原日志 1 基行号 */
  readonly time: string;                 /** 触发时钟 HH:mm:ss.SSS */
  readonly tag: string;                  /** 类别标签（ENTRY / CALL / EMIT / HANDLE / HTTP / READ / MOUNT） */
  readonly target: string;               /** 调用链或路由主体 */
  readonly reason: string;               /** 中文业务说明 */
  readonly location: string;             /** 相对 src/ 的源码文件与行号 */
  readonly durationMs: string;           /** 耗时文本（如 0.2ms） */
  readonly entryEndpoint?: string;       /** 入口 API 或事件标识（仅 ENTRY / HTTP 步骤） */
  readonly callChain?: readonly string[];/** 入站经过的函数调用链（仅 ENTRY 步骤） */
  readonly emittedEvent?: string;        /** [EMIT] 节点派发的事件标识 */
  readonly handledEvent?: string;        /** [HANDLE] 节点响应的事件标识 */
  detail: string;                        /** 缩略载荷或非 void 返回值摘要 */
  payloadRef?: TracePayloadRef;          /** 可选完整脱敏 JSON 快照引用 */
  readonly isError: boolean;             /** 是否包含失败或异常标记 */
  readonly raw: string;                  /** 原始完整行文本 */
  readonly children: TraceStepNode[];    /** 归属该事件的缩进 [HANDLE] 子步骤列表 */
}

/** 统一 N 层树形轨迹渲染节点模型。 */
export interface TraceTreeNode {
  readonly id: string;                    /** 节点渲染唯一 ID */
  readonly spanId: string;                /** 调用跨度唯一 ID */
  readonly parentSpanId: string;          /** 父跨度唯一 ID（根为空串） */
  depth: number;                          /** 实际嵌套渲染深度（0 为根层） */
  readonly time: string;                  /** 触发时钟 HH:mm:ss.SSS */
  readonly tag: string;                   /** 类别标签（ENTRY / CALL / EMIT / HANDLE / HTTP / READ / ERROR） */
  readonly from: string;                  /** 发起调用来源插件或模块名 */
  readonly target: string;                /** 目标函数或事件主体 */
  readonly source: string;                /** 相对 src/ 的源码文件与行号定位 */
  readonly reason: string;                /** 中文业务原因说明 */
  readonly durationText: string;          /** 格式化后的耗时文本 */
  readonly summary: string;               /** 附加返回值或参数摘要 */
  readonly handledEvent?: string;         /** [HANDLE] 响应的事件标识 */
  readonly entryEndpoint?: string;        /** 入口 HTTP API 标识（文本回退模式使用） */
  readonly callChain?: readonly string[]; /** 入口经过函数链（文本回退模式使用） */
  readonly payloadRef?: TracePayloadRef;  /** 可选完整脱敏 JSON 快照文件引用 */
  readonly template?: types.TraceStepTemplate; /** 可选预设精简模板载荷 */
  readonly isError: boolean;              /** 是否存在错误或异常标记 */
  readonly rawStep?: unknown;             /** 可选原始结构化步骤载荷（供移动端步骤 JSON 弹层直查） */
  readonly children: TraceTreeNode[];     /** 有序子节点列表（真 N 层嵌套） */
}

/** 树形调用链结构统计信息。 */
export interface TraceTreeStats {
  readonly totalCount: number;            /** 全部节点总数 */
  readonly maxDepth: number;              /** 最大嵌套深度（0 起） */
  readonly branchIds: readonly string[];  /** 所有拥有子节点的分支 ID 列表 */
}

/** 矩阵单元格内的单条插件动作描述。 */
export interface MatrixCellEntry {
  readonly id: string;                    /** 唯一渲染键 */
  readonly tag: string;                   /** 类别标签 */
  readonly action: string;                /** 关键动作摘要 */
  readonly handledEvent?: string;         /** [HANDLE] 响应的事件标识 */
  readonly reason: string;                /** 中文业务说明 */
  readonly preview: string;               /** 关键参数、返回值或落库摘要预览 */
  readonly callChain?: readonly string[]; /** 入站经过的函数调用链（仅 ENTRY 步骤） */
  readonly durationMs: string;            /** 耗时文本 */
  readonly location: string;              /** 相对 src/ 的源码文件与行号 */
  readonly payloadRef?: TracePayloadRef;  /** 可选完整脱敏 JSON 快照引用 */
  readonly isError: boolean;              /** 是否存在报错标记 */
}

/** 矩阵横轴逻辑步骤列描述。 */
export interface MatrixStepColumn {
  readonly key: string;                   /** 列唯一键 */
  readonly stepNo: number;                /** 逻辑步骤序号（0 为入口受理，1 起为执行步骤） */
  readonly title: string;                 /** 步骤中文名称 */
  readonly phase: string;                 /** 步骤阶段编码 */
  readonly totalDurationLabel: string;    /** 本步累计耗时标签 */
  readonly startTime: string;             /** 本步起始时钟 */
}

/** 完整的「插件 × 步骤」二维执行链路矩阵模型。 */
export interface TraceMatrixModel {
  readonly columns: readonly MatrixStepColumn[]; /** 逻辑步骤列集合 */
  readonly plugins: readonly string[];           /** 参与插件行顺序列表 */
  readonly cells: Readonly<Record<string, Readonly<Record<string, readonly MatrixCellEntry[]>>>>; /** 二维单元格映射 */
}

//==========================================================
// 正则匹配常量与阶段标题映射表
//==========================================================

/** 竖线轨迹与快照路径解析正则集合。 */
const TOP_LINE_RE = /^[│|]\s*(\d{2}:\d{2}:\d{2}\.\d{3})\s+\[([A-Z]+)\]\s+(.*)$/u;
const CHILD_LINE_RE = /^[│|]\s+└─\s+\[([A-Z]+)\]\s+(.*)$/u;
const DETAIL_LINE_RE = /^[│|]\s+├─\s+详情：(.*)$/u;
const LEADING_LOC_RE = /^([A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+)\s+(.*)$/u;
const STANDALONE_LOC_RE = /^([A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+)(?:\s+->\s+(.*))?$/u;
const REASON_PREFIX_RE = /^(说明|初始化|响应|监听|请求)：\s*/u;
const HANDLED_EVENT_RE = /^响应\s*=\s*([A-Za-z0-9_./:-]+)$/u;
const DURATION_RE = /^耗时\s+([\d.]+ms)(?:\s+->\s+(.*))?$/u;
const JSON_REF_RE = /JSON:\s*(?:\.\.\/)?payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)/u;
const PAYLOAD_PATH_RE = /payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)/u;

/** 逻辑执行阶段编码到中文列标题查表。 */
const PHASE_TITLES: Readonly<Record<string, string>> = {
  ingress: '入口受理', prompt: '组装提示词', model: '调用模型', tool: '工具执行', persist: '持久化落盘',
};

//==========================================================
// 1. 纯文本竖线日志解析（parseTraceTimeline）
//==========================================================

/**
 * 将毫秒数值或耗时字符串规整为紧凑展示标签。
 * @param raw 原始毫秒数或耗时文本。
 * @returns 格式化耗时文本或空串。
 */
function formatTraceDuration(raw: number | string | undefined): string {
  if (raw === undefined) return '';
  if (typeof raw === 'string') return raw.trim();
  if (!Number.isFinite(raw) || raw < 0) return '';
  if (raw < 10) return `${raw.toFixed(1)}ms`;
  if (raw < 1000) return `${String(Math.round(raw))}ms`;
  return `${(raw / 1000).toFixed(2)}s`;
}

/**
 * 从 [EMIT] 节点的调用目标中提取标准事件标识。
 * @param target 节点目标调用链文本。
 * @returns 规范化事件标识，无法提取返回 undefined。
 */
function extractEmittedEvent(target: string): string | undefined {
  let rawEvent = target.trim();
  const arrowIdx = rawEvent.indexOf(' -> ');
  if (arrowIdx >= 0) rawEvent = rawEvent.slice(arrowIdx + 4).trim();
  const cleanEvent = rawEvent.replace(/\s+\[[^\]]+\]$/u, '').trim();
  return cleanEvent.length > 0 ? cleanEvent : undefined;
}

/**
 * 在已有顶层节点中从后往前查找最近一条派发指定事件的 [EMIT] 父节点。
 * @param roots 已有顶层轨迹节点列表。
 * @param eventName 目标响应事件标识。
 * @returns 匹配到的最近 [EMIT] 节点或 undefined。
 */
function findMatchingEmitParent(roots: readonly TraceStepNode[], eventName: string): TraceStepNode | undefined {
  for (let idx = roots.length - 1; idx >= 0; idx -= 1) {
    const candidate = roots[idx];
    if (candidate !== undefined && candidate.tag === 'EMIT' && candidate.emittedEvent === eventName) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * 解析单行正文分段，同时兼容新版（路径前置与 响应=<event>）与旧版（路径后置）格式。
 * @param input 行号、时钟、标签、标签后正文与完整原始行。
 * @returns 结构化轨迹节点。
 */
function parseStructuredSegments(input: {
  readonly lineNo: number; /** 1 基日志行号 */
  readonly time: string;   /** 触发时钟字符串 */
  readonly tag: string;    /** 日志标签字符串 */
  readonly body: string;   /** 标签之后的正文文本 */
  readonly raw: string;    /** 原始日志行全文 */
}): TraceStepNode {
  // 1. 拆分管道分段并提取首段前置源码位置、调用目标与入口/事件元信息
  const rawSegments = input.body.split(' | ');
  const firstSegment = (rawSegments[0] ?? '').trim();
  let location = '';
  let target = firstSegment;
  const leadingLoc = LEADING_LOC_RE.exec(firstSegment);
  if (leadingLoc !== null) {
    location = leadingLoc[1] ?? '';
    target = (leadingLoc[2] ?? '').trim();
  }

  let entryEndpoint: string | undefined;
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') {
    const arrowIdx = target.indexOf(' -> ');
    if (arrowIdx > 0) entryEndpoint = target.slice(0, arrowIdx).trim();
    else if (target.length > 0) entryEndpoint = target;
  }
  const emittedEvent = input.tag === 'EMIT' ? extractEmittedEvent(target) : undefined;


  // 2. 逐段分类解析响应事件、中文业务说明、入站调用链、耗时返回值与独立源码位点
  let reason = '';
  let durationMs = '';
  let handledEvent: string | undefined;
  const detailParts: string[] = [];
  const callChain: string[] = [];

  for (let index = 1; index < rawSegments.length; index += 1) {
    const seg = (rawSegments[index] ?? '').trim();
    if (seg.length === 0) continue;

    const handledMatch = HANDLED_EVENT_RE.exec(seg);
    if (handledMatch !== null) {
      handledEvent = (handledMatch[1] ?? '').trim() || handledEvent;
      continue;
    }
    if (reason.length === 0 && REASON_PREFIX_RE.test(seg)) {
      reason = seg.replace(REASON_PREFIX_RE, '').trim();
      continue;
    }
    if (seg.startsWith('链路：')) {
      const hops = seg.slice('链路：'.length).trim().split(/\s*(?:->|→)\s*/u)
        .map((hop) => hop.trim()).filter((hop) => hop.length > 0);
      callChain.push(...hops);
      continue;
    }
    const durMatch = DURATION_RE.exec(seg);
    if (durMatch !== null) {
      durationMs = durMatch[1] ?? '';
      const arrowOut = (durMatch[2] ?? '').trim();
      if (arrowOut.length > 0 && arrowOut !== 'void' && arrowOut !== 'undefined') {
        detailParts.push(`返回 -> ${arrowOut}`);
      }
      continue;
    }
    const locMatch = STANDALONE_LOC_RE.exec(seg);
    if (locMatch !== null && location.length === 0) {
      location = locMatch[1] ?? '';
      const readVal = (locMatch[2] ?? '').trim();
      if (readVal.length > 0) detailParts.push(`值 -> ${readVal}`);
      continue;
    }
    if (reason.length === 0 && index === 1) {
      reason = seg;
      continue;
    }
    detailParts.push(seg);
  }


  // 3. 判定报错标记并组装结构化单步轨迹节点
  const lowerRaw = input.raw.toLowerCase();
  const isError = input.tag === 'ERROR' || lowerRaw.includes('fail ') || input.raw.includes('失败');
  return {
    id: `step-${String(input.lineNo)}`, lineNo: input.lineNo, time: input.time, tag: input.tag,
    target, reason, location, durationMs, entryEndpoint,
    callChain: callChain.length > 0 ? callChain : undefined,
    emittedEvent, handledEvent, detail: detailParts.join('  |  '), isError, raw: input.raw, children: [],
  };
}

/**
 * 将紧随主行下方的「├─ 详情：...」折行挂载回最近一个父节点并提取 JSON 快照链接。
 * @param parent 目标挂接父轨迹节点。
 * @param detailBody 折行详情正文内容。
 */
function attachDetailLine(parent: TraceStepNode, detailBody: string): void {
  const jsonMatch = JSON_REF_RE.exec(detailBody);
  let cleanDetail = detailBody.trim();
  if (jsonMatch !== null) {
    const datePart = jsonMatch[1] ?? '';
    const filePart = jsonMatch[2] ?? '';
    if (datePart.length === 8 && filePart.length > 0) {
      parent.payloadRef = { date: datePart, file: filePart, relPath: `../payloads/${datePart}/${filePart}` };
    }
    cleanDetail = cleanDetail.replace(/\s*\|\s*JSON:\s*\S+/u, '').replace(/^JSON:\s*\S+/u, '').trim();
  }
  if (cleanDetail.length === 0) return;
  parent.detail = parent.detail.length === 0 ? cleanDetail : `${parent.detail}  |  ${cleanDetail}`;
}

/**
 * 将单会话原始日志行数组解析为带父子缩进关系的「时间轨迹堆栈」节点列表。
 * 调用方：web/shared/SessionLogDrawer.tsx、web/shared/TraceTreeBuilder.ts。
 * @param input 包含原始日志行数组的参数对象。
 * @returns 顶层轨迹节点数组（自动合并折行详情并按事件名精准挂接 [HANDLE] 子节点）。
 */
export function parseTraceTimeline(input: {
  readonly lines: readonly string[]; /** 单会话切片原始日志行只读数组 */
}): TraceStepNode[] {
  // 1. 初始化根节点列表与最近父节点指针，逐行扫描日志
  const roots: TraceStepNode[] = [];
  let lastParent: TraceStepNode | undefined;

  for (let idx = 0; idx < input.lines.length; idx += 1) {
    const raw = input.lines[idx] ?? '';
    if (raw.trim().length === 0) continue;

    const detailMatch = DETAIL_LINE_RE.exec(raw);
    if (detailMatch !== null && lastParent !== undefined) {
      attachDetailLine(lastParent, detailMatch[1] ?? '');
      continue;
    }


    // 2. 匹配缩进子节点（按事件名精准挂接至对应 EMIT 节点）或顶层时间戳节点
    const lineNo = idx + 1;
    const childMatch = CHILD_LINE_RE.exec(raw);
    if (childMatch !== null) {
      const childNode = parseStructuredSegments({
        lineNo, time: '', tag: childMatch[1] ?? 'HANDLE', body: childMatch[2] ?? '', raw,
      });
      let hostParent = lastParent;
      if (childNode.handledEvent) {
        hostParent = findMatchingEmitParent(roots, childNode.handledEvent) ?? lastParent;
      }
      if (hostParent !== undefined) hostParent.children.push(childNode);
      else roots.push(childNode);
      continue;
    }

    const topMatch = TOP_LINE_RE.exec(raw);
    if (topMatch !== null) {
      const topNode = parseStructuredSegments({
        lineNo, time: topMatch[1] ?? '', tag: topMatch[2] ?? 'LOG', body: topMatch[3] ?? '', raw,
      });
      roots.push(topNode);
      lastParent = topNode;
      continue;
    }


    // 3. 未命中结构化前缀的行降级为普通 LOG 顶层节点
    const fallbackNode: TraceStepNode = {
      id: `step-${String(lineNo)}`, lineNo, time: '', tag: 'LOG',
      target: raw.replace(/^[│|]\s*/u, ''), reason: '', location: '', durationMs: '',
      detail: '', isError: false, raw, children: [],
    };
    roots.push(fallbackNode);
    lastParent = fallbackNode;
  }
  return roots;
}

//==========================================================
// 2. 结构化 N 层调用树构建与主干展开策略
//==========================================================

/**
 * 解析结构化或字符串形式 payloadRef 为标准 TracePayloadRef 引用对象。
 * @param raw 原始 payloadRef 值。
 * @returns 规范化载荷引用或 undefined。
 */
function parseStructuredPayloadRef(raw: unknown): TracePayloadRef | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.date !== 'string' || typeof rec.file !== 'string') return undefined;
    if (rec.date.length !== 8 || rec.file.length === 0) return undefined;
    let relPath = `../payloads/${rec.date}/${rec.file}`;
    if (typeof rec.relPath === 'string' && rec.relPath.length > 0) relPath = rec.relPath;
    return { date: rec.date, file: rec.file, relPath };
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const match = PAYLOAD_PATH_RE.exec(raw.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { date: match[1], file: match[2], relPath: `../payloads/${match[1]}/${match[2]}` };
    }
  }
  return undefined;
}

/**
 * 判定预设模板是否指向错误状态（tool_exec 报错或状态迁移至 failed）。
 * @param tpl 可选精简模板对象。
 * @returns 是否错误标记。
 */
function isTemplateError(tpl: types.TraceStepTemplate | undefined): boolean {
  if (tpl === undefined) return false;
  const rec = tpl as unknown as Record<string, unknown>;
  return rec.isError === true || rec.toState === 'failed';
}

/**
 * 递归规范化树节点最终展示深度（根为 0，每下钻一级加 1）。
 * @param node 当前节点。
 * @param depth 当前实际深度。
 */
function normalizeTreeDepth(node: TraceTreeNode, depth: number): void {
  node.depth = depth;
  for (const child of node.children) normalizeTreeDepth(child, depth + 1);
}

/**
 * 安全读取未知字段的字符串值，非字符串返回空串。
 * @param val 候选值。
 * @returns 字符串文本。
 */
function asStr(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

/**
 * 由后端结构化 treeSteps 组装真 N 层嵌套调用树（优先按 parentSpanId，缺失时按 depth 栈兜底）。
 * @param steps 后端返回的结构化轨迹步骤数组。
 * @returns 顶层根节点列表。
 */
function buildFromStructuredSteps(steps: readonly types.StructuredTraceStep[]): TraceTreeNode[] {
  // 1. 按 seq 升序排序并初始化全部 TraceTreeNode 节点与 spanId 索引
  const sorted = [...steps].sort((a, b) => a.seq - b.seq);
  const bySpanId = new Map<string, TraceTreeNode>();
  const orderedNodes: Array<{
    readonly node: TraceTreeNode; /** 渲染树节点 */
    readonly rawDepth: number;    /** 原始深度 */
  }> = [];

  for (let idx = 0; idx < sorted.length; idx += 1) {
    const step = sorted[idx];
    if (step === undefined) continue;
    const cleanSpanId = asStr(step.spanId).trim();
    const cleanParentId = asStr(step.parentSpanId).trim();
    const rawKind = asStr(step.kind).trim();
    const cleanTag = rawKind.length > 0 ? rawKind.toUpperCase() : 'LOG';
    const nodeId = cleanSpanId.length > 0 ? cleanSpanId : `span-${String(step.seq)}-${String(idx)}`;
    let rawDepth = 0;
    if (typeof step.depth === 'number' && Number.isFinite(step.depth) && step.depth > 0) {
      rawDepth = Math.floor(step.depth);
    }

    const node: TraceTreeNode = {
      id: nodeId, spanId: cleanSpanId, parentSpanId: cleanParentId, depth: rawDepth,
      time: asStr(step.time), tag: cleanTag, from: asStr(step.from), target: asStr(step.target),
      source: asStr(step.source), reason: asStr(step.reason), durationText: formatTraceDuration(step.durationMs),
      summary: asStr(step.summary), payloadRef: parseStructuredPayloadRef(step.payloadRef),
      template: step.template, isError: cleanTag === 'ERROR' || isTemplateError(step.template),
      rawStep: step, children: [],
    };
    if (cleanSpanId.length > 0 && !bySpanId.has(cleanSpanId)) bySpanId.set(cleanSpanId, node);
    orderedNodes.push({ node, rawDepth });
  }


  // 2. 优先按 parentSpanId 挂载父子关系，缺失时利用单调深度栈回退挂载
  const roots: TraceTreeNode[] = [];
  const depthStack: Array<{
    readonly depth: number;       /** 节点深度 */
    readonly node: TraceTreeNode; /** 对应树节点 */
  }> = [];

  for (const { node, rawDepth } of orderedNodes) {
    let parentNode: TraceTreeNode | undefined;
    if (node.parentSpanId.length > 0 && node.parentSpanId !== node.spanId) {
      parentNode = bySpanId.get(node.parentSpanId);
    }
    if (parentNode !== undefined) {
      parentNode.children.push(node);
      depthStack.push({ depth: rawDepth, node });
      continue;
    }
    while (rawDepth > 0 && (depthStack[depthStack.length - 1]?.depth ?? -1) >= rawDepth) {
      depthStack.pop();
    }
    const ancestor = rawDepth > 0 ? depthStack[depthStack.length - 1] : undefined;
    if (ancestor !== undefined) ancestor.node.children.push(node);
    else roots.push(node);
    depthStack.push({ depth: rawDepth, node });
  }


  // 3. 递归重算整棵树的实际渲染深度并返回根节点列表
  for (const root of roots) normalizeTreeDepth(root, 0);
  return roots;
}

/**
 * 将纯文本解析得到的 TraceStepNode 递归转换为统一 TraceTreeNode 树（回退兼容）。
 * @param step 文本解析轨迹节点。
 * @param depth 当前递归深度。
 * @returns 统一树节点。
 */
function convertParsedStep(step: TraceStepNode, depth: number): TraceTreeNode {
  return {
    id: step.id, spanId: step.id, parentSpanId: '', depth, time: step.time, tag: step.tag,
    from: '', target: step.target, source: step.location, reason: step.reason, durationText: step.durationMs,
    summary: step.detail, handledEvent: step.handledEvent, entryEndpoint: step.entryEndpoint,
    callChain: step.callChain, payloadRef: step.payloadRef, isError: step.isError, rawStep: step,
    children: step.children.map((child) => convertParsedStep(child, depth + 1)),
  };
}

/**
 * 优先由 treeSteps 构造 N 层调用树，无结构化数据时平滑回退解析纯文本竖线日志。
 * 调用方：web/shared/SessionLogDrawer.tsx、web/mobile/shared/MobileTraceOverlay.tsx。
 * @param input 结构化步骤数组与纯文本原始日志行数组。
 * @returns N 层嵌套调用树根节点数组。
 */
export function buildTraceTree(input: {
  readonly treeSteps: readonly types.StructuredTraceStep[]; /** 后端结构化树形轨迹步骤列表 */
  readonly lines: readonly string[];                        /** 单会话切片原始日志行列表 */
}): TraceTreeNode[] {
  if (input.treeSteps.length > 0) return buildFromStructuredSteps(input.treeSteps);
  return parseTraceTimeline({ lines: input.lines }).map((item) => convertParsedStep(item, 0));
}

/**
 * 递归判定节点分支是否需要默认展开（主干深度 <= 1 或子树含关键模板/报错则自动展开）。
 * @param node 当前树节点。
 * @param outMap 输出默认展开分支 ID 字典。
 * @returns 该节点或任意子孙是否含关键模板或错误标记。
 */
function collectMainlineBranchRecursive(node: TraceTreeNode, outMap: Record<string, true>): boolean {
  let hasHighlightDescendant = node.template !== undefined || node.isError;
  for (const child of node.children) {
    if (collectMainlineBranchRecursive(child, outMap)) hasHighlightDescendant = true;
  }
  if (node.children.length > 0 && (node.depth <= 1 || hasHighlightDescendant)) outMap[node.id] = true;
  return hasHighlightDescendant;
}

/**
 * 计算初始化默认展开的关键主干分支集合，确保开屏一目了然又不被细枝淹没。
 * 调用方：web/shared/SessionLogDrawer.tsx、web/mobile/shared/MobileTraceOverlay.tsx。
 * @param input 树根节点数组。
 * @returns 需要默认展开的子分支 ID 集合。
 */
export function collectDefaultExpandedBranchIds(input: {
  readonly roots: readonly TraceTreeNode[]; /** N 层调用树根节点列表 */
}): Record<string, true> {
  const expanded: Record<string, true> = {};
  for (const root of input.roots) collectMainlineBranchRecursive(root, expanded);
  return expanded;
}

/**
 * 统计整棵调用树的节点总数、最大深度与可折叠分支 ID 清单。
 * 调用方：web/shared/SessionLogDrawer.tsx、web/mobile/shared/MobileTraceOverlay.tsx。
 * @param input 树根节点列表。
 * @returns 节点统计与全部分支 ID 列表。
 */
export function computeTreeStats(input: {
  readonly roots: readonly TraceTreeNode[]; /** N 层调用树根节点列表 */
}): TraceTreeStats {
  let totalCount = 0;
  let maxDepth = 0;
  const branchIds: string[] = [];
  const walk = (node: TraceTreeNode): void => {
    totalCount += 1;
    if (node.depth > maxDepth) maxDepth = node.depth;
    if (node.children.length > 0) branchIds.push(node.id);
    for (const child of node.children) walk(child);
  };
  for (const root of input.roots) walk(root);
  return { totalCount, maxDepth, branchIds };
}

//==========================================================
// 3. 「插件 × 逻辑步骤」二维执行链路矩阵构建器
//==========================================================

/**
 * 将 N 层 TraceTreeNode 拍平为兼容 TraceMatrixView 的两层 TraceStepNode（供仅存在 treeSteps 时兜底）。
 * 调用方：web/shared/SessionLogDrawer.tsx。
 * @param input 树根节点列表。
 * @returns 兼容矩阵视图的轨迹节点数组。
 */
export function convertTreeToMatrixNodes(input: {
  readonly roots: readonly TraceTreeNode[]; /** N 层调用树根节点列表 */
}): TraceStepNode[] {
  const toStep = (node: TraceTreeNode, lineNo: number, children: TraceStepNode[]): TraceStepNode => ({
    id: node.id, lineNo, time: node.time, tag: node.tag, target: node.target, reason: node.reason,
    location: node.source, durationMs: node.durationText, entryEndpoint: node.entryEndpoint,
    callChain: node.callChain, handledEvent: node.handledEvent, detail: node.summary,
    payloadRef: node.payloadRef, isError: node.isError, raw: '', children,
  });
  const collectFlat = (node: TraceTreeNode): TraceStepNode[] => {
    const out: TraceStepNode[] = [];
    for (const child of node.children) {
      out.push(toStep(child, 0, []));
      out.push(...collectFlat(child));
    }
    return out;
  };
  return input.roots.map((root, idx) => toStep(root, idx + 1, collectFlat(root)));
}

/**
 * 解析轨迹节点对应的触发插件名与展示动作摘要（供二维矩阵使用）。
 * @param node 单个时间轨迹节点。
 * @returns 插件名称与动作摘要对象。
 */
function parsePluginAndAction(node: TraceStepNode): {
  readonly plugin: string; /** 归属插件名称 */
  readonly action: string; /** 提炼后的动作摘要文本 */
} {
  const clean = node.target.trim();
  const arrowIdx = clean.indexOf(' -> ');
  if ((node.tag === 'ENTRY' || node.tag === 'HTTP') && arrowIdx > 0) {
    return { plugin: clean.slice(arrowIdx + 4).trim(), action: clean.slice(0, arrowIdx).trim() };
  }
  if ((node.tag === 'CALL' || node.tag === 'READ' || node.tag === 'EMIT') && arrowIdx > 0) {
    return { plugin: clean.slice(0, arrowIdx).trim(), action: clean.slice(arrowIdx + 4).trim() };
  }
  const dotIdx = clean.indexOf('.');
  if (node.tag === 'HANDLE' && dotIdx > 0) {
    return { plugin: clean.slice(0, dotIdx).trim(), action: clean.slice(dotIdx + 1).trim() };
  }
  if (node.location.startsWith('plugins/')) {
    const rest = node.location.slice('plugins/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0) return { plugin: rest.slice(0, slashIdx), action: clean };
  }
  if (node.location.startsWith('Sessions.js')) return { plugin: 'sessions', action: clean };
  if (node.location.startsWith('Tools.js')) return { plugin: 'tools', action: clean };
  if (node.location.startsWith('Resources.js')) return { plugin: 'resources', action: clean };
  return { plugin: 'core', action: clean };
}

/**
 * 解析耗时文本（如 "1.2ms"）为非负毫秒数。
 * @param text 原始耗时文本。
 * @returns 非负毫秒数值。
 */
function parseMs(text: string): number {
  if (!text.endsWith('ms')) return 0;
  const num = Number(text.slice(0, -2));
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * 判定单个顶层轨迹节点的逻辑阶段归属与是否需要开启新步骤列。
 * @param node 当前顶层轨迹节点。
 * @param currentPhase 上一逻辑步骤列的阶段编码。
 * @param hasBeforeModel 上一阶段是否已包含 before-model 事件。
 * @returns 阶段编码与是否强制开新列标记。
 */
function classifyPhase(node: TraceStepNode, currentPhase: string, hasBeforeModel: boolean): {
  readonly phase: string;         /** 归一化后的阶段编码 */
  readonly forceNewStep: boolean; /** 是否强制切分新逻辑步骤列 */
} {
  const { tag, target } = node;
  if (tag === 'ENTRY' || tag === 'HTTP' || target.includes('bots.receiveMessage')
    || target.includes('sessions.create')) {
    return { phase: 'ingress', forceNewStep: false };
  }
  if (target.includes('tools.listForKind')) {
    return { phase: 'prompt', forceNewStep: currentPhase === 'prompt' && hasBeforeModel };
  }
  if (target.includes('session/before-model')) return { phase: 'prompt', forceNewStep: false };
  if (target.includes('session/call-model') || target.includes('session/after-model')) {
    return { phase: 'model', forceNewStep: false };
  }
  if (target.includes('tools.execute') || target.includes('before-tool') || target.includes('after-tool')) {
    return { phase: 'tool', forceNewStep: false };
  }
  if (target.includes('session/new-message') || target.includes('session/change') || target.includes('sessionStore.')) {
    return { phase: 'persist', forceNewStep: false };
  }
  return { phase: currentPhase.length > 0 ? currentPhase : 'other', forceNewStep: false };
}

/**
 * 将时间轨迹节点树解析为「插件 × 逻辑步骤」二维链路矩阵数据。
 * 调用方：web/shared/TraceStepCards.tsx。
 * @param input 顶层轨迹节点数组。
 * @returns 可直接渲染的二维矩阵模型。
 */
export function buildTraceMatrix(input: {
  readonly nodes: readonly TraceStepNode[]; /** 解析后的顶层轨迹节点数组 */
}): TraceMatrixModel {
  // 1. 初始化参与插件有序集合、单元格矩阵与单条目写入辅助函数
  const plugins: string[] = [];
  const seenPlugins = new Set<string>();
  const cells: Record<string, Record<string, MatrixCellEntry[]>> = {};
  const buckets: Array<{
    readonly key: string;    /** 列唯一键 */
    readonly phase: string;  /** 阶段编码 */
    startTime: string;       /** 本步起始时间 */
    totalMs: number;         /** 本步累计毫秒 */
    hasBeforeModel: boolean; /** 是否已含 before-model */
  }> = [];

  const pushCell = (node: TraceStepNode, stepKey: string): void => {
    const { plugin, action } = parsePluginAndAction(node);
    if (!seenPlugins.has(plugin)) {
      seenPlugins.add(plugin);
      plugins.push(plugin);
    }
    let rowMap = cells[plugin];
    if (rowMap === undefined) {
      rowMap = {};
      cells[plugin] = rowMap;
    }
    let list = rowMap[stepKey];
    if (list === undefined) {
      list = [];
      rowMap[stepKey] = list;
    }
    list.push({
      id: node.id, tag: node.tag, action, handledEvent: node.handledEvent, reason: node.reason,
      preview: node.detail, callChain: node.callChain, durationMs: node.durationMs,
      location: node.location, payloadRef: node.payloadRef, isError: node.isError,
    });
  };


  // 2. 遍历顶层节点按逻辑阶段分桶并归并父子节点耗时与动作记录
  for (const topNode of input.nodes) {
    const prev = buckets[buckets.length - 1];
    const currentPhase = prev !== undefined ? prev.phase : '';
    const hasBeforeModel = prev !== undefined ? prev.hasBeforeModel : false;
    const classified = classifyPhase(topNode, currentPhase, hasBeforeModel);
    let bucket = prev;
    if (bucket === undefined || classified.phase !== currentPhase || classified.forceNewStep) {
      bucket = {
        key: `step-${String(buckets.length)}`, phase: classified.phase,
        startTime: topNode.time, totalMs: 0, hasBeforeModel: false,
      };
      buckets.push(bucket);
    }
    if (topNode.target.includes('session/before-model')) bucket.hasBeforeModel = true;
    if (bucket.startTime.length === 0 && topNode.time.length > 0) bucket.startTime = topNode.time;

    pushCell(topNode, bucket.key);
    const topMs = parseMs(topNode.durationMs);
    if (topMs > 0) bucket.totalMs += topMs;
    let childMs = 0;
    for (const child of topNode.children) {
      pushCell(child, bucket.key);
      childMs += parseMs(child.durationMs);
    }
    if (topMs === 0 && childMs > 0) bucket.totalMs += childMs;
  }


  // 3. 为各逻辑步骤列分配连续步骤编号与累计耗时展示标签
  let nextStepNo = 1;
  let usedStepZero = false;
  const columns: MatrixStepColumn[] = buckets.map((item) => {
    let stepNo = nextStepNo;
    if (item.phase === 'ingress' && !usedStepZero) {
      stepNo = 0;
      usedStepZero = true;
    } else {
      nextStepNo += 1;
    }
    const title = PHASE_TITLES[item.phase] ?? '执行步骤';
    const totalDurationLabel = item.totalMs > 0 ? formatTraceDuration(item.totalMs) : '';
    return { key: item.key, stepNo, title, phase: item.phase, totalDurationLabel, startTime: item.startTime };
  });

  return { columns, plugins, cells };
}
