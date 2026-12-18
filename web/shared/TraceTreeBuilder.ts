/**
 * 积木 AI 执行轨迹解析、N 层调用树与「插件 × 步骤」二维矩阵构建器。
 * 涵盖纯文本竖线日志解析、结构化 N 层调用树构建与「插件 × 步骤」二维链路矩阵。
 */
import type * as types from '../types/Types.ts';


// ======================================= 轨迹节点、N 层调用树与二维矩阵类型契约 =======================================

export type TracePayloadRef = types.TracePayloadRef;
export interface TraceStepNode {
  readonly id: string; readonly lineNo: number; readonly time: string; readonly tag: string;
  readonly target: string; readonly reason: string; readonly location: string;
  readonly durationMs?: number; /** 用于分栏统计的原始毫秒，缺失时不显示耗时 */
  readonly entryEndpoint?: string; readonly callChain?: readonly string[];
  readonly emittedEvent?: string; readonly handledEvent?: string;
  detail: string; payloadRef?: TracePayloadRef;
  readonly isError: boolean; readonly raw: string; readonly children: TraceStepNode[];
}
export interface TraceTreeNode {
  readonly id: string; readonly spanId: string; readonly parentSpanId: string; depth: number;
  readonly time: string; readonly tag: string; readonly from: string; readonly target: string;
  readonly source: string; readonly reason: string; readonly durationText: string; readonly summary: string;
  readonly durationMs?: number; /** 保留原始毫秒精度，避免显示秒数的四舍五入影响汇总 */
  readonly handledEvent?: string; readonly entryEndpoint?: string; readonly callChain?: readonly string[];
  readonly payloadRef?: TracePayloadRef; readonly template?: types.TraceStepTemplate;
  readonly isError: boolean; readonly rawStep?: unknown; readonly children: TraceTreeNode[];
}
interface TraceTreeStats {
  readonly totalCount: number; readonly maxDepth: number; readonly branchIds: readonly string[];
}
export interface MatrixCellEntry {
  readonly id: string; readonly tag: string; readonly action: string; readonly handledEvent?: string;
  readonly reason: string; readonly preview: string; readonly callChain?: readonly string[];
  readonly durationMs: string; readonly location: string;
  readonly payloadRef?: TracePayloadRef; readonly isError: boolean;
}
interface MatrixStepColumn {
  readonly key: string; readonly stepNo: number; readonly title: string;
  readonly phase: string; readonly totalDurationLabel: string; readonly startTime: string;
}
interface TraceMatrixModel {
  readonly columns: readonly MatrixStepColumn[]; readonly plugins: readonly string[];
  readonly cells: Readonly<Record<string, Readonly<Record<string, readonly MatrixCellEntry[]>>>>;
}


// ======================================= 正则匹配常量与阶段标题映射表 =======================================

const TOP_LINE_RE = /^[│|]\s*(\d{2}:\d{2}:\d{2}\.\d{3})\s+\[([A-Z]+)\]\s+(.*)$/u;
const CHILD_LINE_RE = /^[│|]\s+└─\s+\[([A-Z]+)\]\s+(.*)$/u;
const DETAIL_LINE_RE = /^[│|]\s+├─\s+详情：(.*)$/u;
const LEADING_LOC_RE = /^([A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+)\s+(.*)$/u;
const STANDALONE_LOC_RE = /^([A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+)(?:\s+->\s+(.*))?$/u;
const REASON_PREFIX_RE = /^(说明|初始化|响应|监听|请求)：\s*/u;
const HANDLED_EVENT_RE = /^响应\s*=\s*([A-Za-z0-9_./:-]+)$/u;
const DURATION_RE = /^耗时\s+([\d.]+m?s)(?:\s+->\s+(.*))?$/u;
const JSON_REF_RE = /JSON:\s*(?:\.\.\/)?payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)/u;
const PAYLOAD_PATH_RE = /payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)/u;
const PHASE_TITLES: Readonly<Record<string, string>> = {
  ingress: '入口受理', prompt: '组装提示词', model: '调用模型', tool: '工具执行', persist: '持久化落盘',
};


// ======================================= 1. 纯文本竖线日志解析（parseTraceTimeline） =======================================


/** 同时读取历史秒数、毫秒标签与结构化数值，内部统一使用毫秒。 */
function parseMs(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return value;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/iu.exec(value.trim());
  if (!match) return undefined;
  const multiplier = match[2]?.toLowerCase() === 's' ? 1000 : 1;
  const ms = Number(match[1]) * multiplier;
  return Number.isFinite(ms) ? ms : undefined;
}


function formatTraceDuration(raw: number | undefined): string {
  if (raw === undefined) return '';
  if (!Number.isFinite(raw) || raw < 0) return '';
  if (raw < 10) return `${raw.toFixed(1)}ms`;
  return raw < 1000 ? `${String(Math.round(raw))}ms` : `${(raw / 1000).toFixed(2)}s`;
}

function extractEmittedEvent(target: string): string | undefined {
  let raw = target.trim();
  const idx = raw.indexOf(' -> ');
  if (idx >= 0) raw = raw.slice(idx + 4).trim();
  return raw.replace(/\s+\[[^\]]+\]$/u, '').trim() || undefined;
}

function findMatchingEmitParent(roots: readonly TraceStepNode[], eventName: string): TraceStepNode | undefined {
  for (let i = roots.length - 1; i >= 0; i -= 1) {
    const c = roots[i];
    if (c?.tag === 'EMIT' && c.emittedEvent === eventName) return c;
  }
  return undefined;
}

function parseStructuredSegments(input: {
  readonly lineNo: number; readonly time: string; readonly tag: string; readonly body: string; readonly raw: string;
}): TraceStepNode {
  const segs = input.body.split(' | ');
  const first = (segs[0] ?? '').trim();
  let location = '';
  let target = first;
  const leadingLoc = LEADING_LOC_RE.exec(first);
  if (leadingLoc) { location = leadingLoc[1] ?? ''; target = (leadingLoc[2] ?? '').trim(); }

  let entryEndpoint: string | undefined;
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') {
    const arrowIdx = target.indexOf(' -> ');
    entryEndpoint = arrowIdx > 0 ? target.slice(0, arrowIdx).trim() : (target || undefined);
  }
  const emittedEvent = input.tag === 'EMIT' ? extractEmittedEvent(target) : undefined;

  let reason = '';
  let durationMs: number | undefined;
  let handledEvent: string | undefined;
  const detailParts: string[] = [];
  const callChain: string[] = [];

  for (let i = 1; i < segs.length; i += 1) {
    const seg = (segs[i] ?? '').trim();
    if (!seg) continue;
    const hm = HANDLED_EVENT_RE.exec(seg);
    if (hm) { handledEvent = (hm[1] ?? '').trim() || handledEvent; continue; }
    if (!reason && REASON_PREFIX_RE.test(seg)) { reason = seg.replace(REASON_PREFIX_RE, '').trim(); continue; }
    if (seg.startsWith('链路：')) {
      const hops = seg.slice(3).trim().split(/\s*(?:->|→)\s*/u).map((h) => h.trim()).filter(Boolean);
      callChain.push(...hops);
      continue;
    }
    const dm = DURATION_RE.exec(seg);
    if (dm) {
      durationMs = parseMs(dm[1]);
      const out = (dm[2] ?? '').trim();
      if (out && out !== 'void' && out !== 'undefined') detailParts.push(`返回 -> ${out}`);
      continue;
    }
    const lm = STANDALONE_LOC_RE.exec(seg);
    if (lm && !location) {
      location = lm[1] ?? '';
      const val = (lm[2] ?? '').trim();
      if (val) detailParts.push(`值 -> ${val}`);
      continue;
    }
    if (!reason && i === 1) { reason = seg; continue; }
    detailParts.push(seg);
  }

  const isError = input.tag === 'ERROR' || input.raw.toLowerCase().includes('fail ') || input.raw.includes('失败');
  return {
    id: `step-${String(input.lineNo)}`, lineNo: input.lineNo, time: input.time, tag: input.tag,
    target, reason, location, durationMs, entryEndpoint,
    callChain: callChain.length > 0 ? callChain : undefined,
    emittedEvent, handledEvent, detail: detailParts.join('  |  '), isError, raw: input.raw, children: [],
  };
}

function attachDetailLine(parent: TraceStepNode, detailBody: string): void {
  const m = JSON_REF_RE.exec(detailBody);
  let clean = detailBody.trim();
  if (m) {
    const date = m[1] ?? '';
    const file = m[2] ?? '';
    if (date.length === 8 && file) parent.payloadRef = { date, file, relPath: `../payloads/${date}/${file}` };
    clean = clean.replace(/\s*\|\s*JSON:\s*\S+/u, '').replace(/^JSON:\s*\S+/u, '').trim();
  }
  if (clean) parent.detail = parent.detail ? `${parent.detail}  |  ${clean}` : clean;
}

/** 将单会话原始日志行数组解析为带父子缩进关系的「时间轨迹堆栈」节点列表。 */
export function parseTraceTimeline(input: { readonly lines: readonly string[] }): TraceStepNode[] {
  const roots: TraceStepNode[] = [];
  let lastParent: TraceStepNode | undefined;
  for (let idx = 0; idx < input.lines.length; idx += 1) {
    const raw = input.lines[idx] ?? '';
    if (!raw.trim()) continue;
    const detailMatch = DETAIL_LINE_RE.exec(raw);
    if (detailMatch && lastParent) { attachDetailLine(lastParent, detailMatch[1] ?? ''); continue; }

    const lineNo = idx + 1;
    const childMatch = CHILD_LINE_RE.exec(raw);
    if (childMatch) {
      const child = parseStructuredSegments({
        lineNo, time: '', tag: childMatch[1] ?? 'HANDLE', body: childMatch[2] ?? '', raw,
      });
      let host = lastParent;
      if (child.handledEvent) host = findMatchingEmitParent(roots, child.handledEvent) ?? lastParent;
      if (host) host.children.push(child);
      else roots.push(child);
      continue;
    }
    const topMatch = TOP_LINE_RE.exec(raw);
    if (topMatch) {
      const top = parseStructuredSegments({
        lineNo, time: topMatch[1] ?? '', tag: topMatch[2] ?? 'LOG', body: topMatch[3] ?? '', raw,
      });
      roots.push(top);
      lastParent = top;
      continue;
    }
    const fallback: TraceStepNode = {
      id: `step-${String(lineNo)}`, lineNo, time: '', tag: 'LOG', target: raw.replace(/^[│|]\s*/u, ''),
      reason: '', location: '', detail: '', isError: false, raw, children: [],
    };
    roots.push(fallback);
    lastParent = fallback;
  }
  return roots;
}


// ======================================= 2. 结构化 N 层调用树构建与主干展开策略 =======================================

function parseStructuredPayloadRef(raw: unknown): TracePayloadRef | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    if (typeof r.date !== 'string' || typeof r.file !== 'string' || r.date.length !== 8 || !r.file) return undefined;
    let relPath = `../payloads/${r.date}/${r.file}`;
    if (typeof r.relPath === 'string' && r.relPath) relPath = r.relPath;
    return { date: r.date, file: r.file, relPath };
  }
  if (typeof raw === 'string' && raw.trim()) {
    const m = PAYLOAD_PATH_RE.exec(raw.trim());
    if (m?.[1] && m[2]) return { date: m[1], file: m[2], relPath: `../payloads/${m[1]}/${m[2]}` };
  }
  return undefined;
}

function isTemplateError(tpl: types.TraceStepTemplate | undefined): boolean {
  if (!tpl) return false;
  const r = tpl as unknown as Record<string, unknown>;
  return r.isError === true || r.toState === 'failed';
}

function normalizeTreeDepth(node: TraceTreeNode, depth: number): void {
  node.depth = depth;
  for (const child of node.children) normalizeTreeDepth(child, depth + 1);
}

const asStr = (val: unknown): string => (typeof val === 'string' ? val : '');

function buildFromStructuredSteps(steps: readonly types.StructuredTraceStep[]): TraceTreeNode[] {
  const sorted = [...steps].sort((a, b) => a.seq - b.seq);
  const bySpanId = new Map<string, TraceTreeNode>();
  const orderedNodes: Array<{ readonly node: TraceTreeNode; readonly rawDepth: number }> = [];
  sorted.forEach((step, idx) => {
    const spanId = asStr(step.spanId).trim();
    const parentSpanId = asStr(step.parentSpanId).trim();
    const tag = asStr(step.kind).trim().toUpperCase() || 'LOG';
    let rawDepth = 0;
    if (typeof step.depth === 'number' && Number.isFinite(step.depth) && step.depth > 0) {
      rawDepth = Math.floor(step.depth);
    }
    const durationMs = parseMs(step.durationMs);
    const node: TraceTreeNode = {
      id: spanId || `span-${String(step.seq)}-${String(idx)}`, spanId, parentSpanId, depth: rawDepth,
      time: asStr(step.time), tag, from: asStr(step.from), target: asStr(step.target),
      source: asStr(step.source), reason: asStr(step.reason), durationMs, durationText: formatTraceDuration(durationMs),
      summary: asStr(step.summary), payloadRef: parseStructuredPayloadRef(step.payloadRef),
      template: step.template, isError: tag === 'ERROR' || isTemplateError(step.template), rawStep: step, children: [],
    };
    if (spanId && !bySpanId.has(spanId)) bySpanId.set(spanId, node);
    orderedNodes.push({ node, rawDepth });
  });

  const roots: TraceTreeNode[] = [];
  const depthStack: Array<{ readonly depth: number; readonly node: TraceTreeNode }> = [];
  for (const { node, rawDepth } of orderedNodes) {
    let parentNode: TraceTreeNode | undefined;
    if (node.parentSpanId && node.parentSpanId !== node.spanId) parentNode = bySpanId.get(node.parentSpanId);
    if (parentNode) { parentNode.children.push(node); depthStack.push({ depth: rawDepth, node }); continue; }
    while (rawDepth > 0 && (depthStack[depthStack.length - 1]?.depth ?? -1) >= rawDepth) depthStack.pop();
    const ancestor = rawDepth > 0 ? depthStack[depthStack.length - 1] : undefined;
    if (ancestor) ancestor.node.children.push(node);
    else roots.push(node);
    depthStack.push({ depth: rawDepth, node });
  }
  for (const root of roots) normalizeTreeDepth(root, 0);
  return roots;
}

function convertParsedStep(step: TraceStepNode, depth: number): TraceTreeNode {
  return {
    id: step.id, spanId: step.id, parentSpanId: '', depth, time: step.time, tag: step.tag,
    from: '', target: step.target, source: step.location, reason: step.reason,
    durationMs: step.durationMs, durationText: formatTraceDuration(step.durationMs),
    summary: step.detail, handledEvent: step.handledEvent, entryEndpoint: step.entryEndpoint,
    callChain: step.callChain, payloadRef: step.payloadRef, isError: step.isError, rawStep: step,
    children: step.children.map((c) => convertParsedStep(c, depth + 1)),
  };
}

/** 优先由 treeSteps 构造 N 层调用树，无结构化数据时回退解析纯文本竖线日志。 */
export function buildTraceTree(input: {
  readonly treeSteps: readonly types.StructuredTraceStep[]; readonly lines: readonly string[];
}): TraceTreeNode[] {
  if (input.treeSteps.length > 0) return buildFromStructuredSteps(input.treeSteps);
  return parseTraceTimeline({ lines: input.lines }).map((item) => convertParsedStep(item, 0));
}

function collectMainlineBranchRecursive(node: TraceTreeNode, outMap: Record<string, true>): boolean {
  let hasHighlight = node.template !== undefined || node.isError;
  for (const child of node.children) {
    if (collectMainlineBranchRecursive(child, outMap)) hasHighlight = true;
  }
  if (node.children.length > 0 && (node.depth <= 1 || hasHighlight)) outMap[node.id] = true;
  return hasHighlight;
}

/** 计算初始化默认展开的关键主干分支集合。 */
export function collectDefaultExpandedBranchIds(input: {
  readonly roots: readonly TraceTreeNode[];
}): Record<string, true> {
  const expanded: Record<string, true> = {};
  for (const root of input.roots) collectMainlineBranchRecursive(root, expanded);
  return expanded;
}

/** 统计整棵调用树的节点总数、最大深度与可折叠分支 ID 清单。 */
export function computeTreeStats(input: { readonly roots: readonly TraceTreeNode[] }): TraceTreeStats {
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


// ======================================= 3. 「插件 × 逻辑步骤」二维执行链路矩阵构建器 =======================================

/** 将 N 层 TraceTreeNode 拍平为兼容 TraceMatrixView 的两层 TraceStepNode。 */
export function convertTreeToMatrixNodes(input: { readonly roots: readonly TraceTreeNode[] }): TraceStepNode[] {
  const toStep = (n: TraceTreeNode, lineNo: number, children: TraceStepNode[]): TraceStepNode => ({
    id: n.id, lineNo, time: n.time, tag: n.tag, target: n.target, reason: n.reason,
    location: n.source, durationMs: n.durationMs ?? parseMs(n.durationText), entryEndpoint: n.entryEndpoint,
    callChain: n.callChain, handledEvent: n.handledEvent, detail: n.summary,
    payloadRef: n.payloadRef, isError: n.isError, raw: '', children,
  });
  const collectFlat = (n: TraceTreeNode): TraceStepNode[] =>
    n.children.flatMap((c) => [toStep(c, 0, []), ...collectFlat(c)]);
  return input.roots.map((root, idx) => toStep(root, idx + 1, collectFlat(root)));
}

function parsePluginAndAction(node: TraceStepNode): { readonly plugin: string; readonly action: string } {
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
    const rest = node.location.slice(8);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0) return { plugin: rest.slice(0, slashIdx), action: clean };
  }
  if (node.location.startsWith('Sessions.js')) return { plugin: 'sessions', action: clean };
  if (node.location.startsWith('Tools.js')) return { plugin: 'tools', action: clean };
  if (node.location.startsWith('Resources.js')) return { plugin: 'resources', action: clean };
  return { plugin: 'core', action: clean };
}

function classifyPhase(
  node: TraceStepNode, currentPhase: string, hasBeforeModel: boolean,
): { readonly phase: string; readonly forceNewStep: boolean } {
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
  return { phase: currentPhase || 'other', forceNewStep: false };
}

/** 将时间轨迹节点树解析为「插件 × 逻辑步骤」二维链路矩阵数据。 */
export function buildTraceMatrix(input: { readonly nodes: readonly TraceStepNode[] }): TraceMatrixModel {
  const plugins: string[] = [];
  const seenPlugins = new Set<string>();
  const cells: Record<string, Record<string, MatrixCellEntry[]>> = {};
  const buckets: Array<{
    readonly key: string; readonly phase: string; startTime: string; totalMs: number; hasBeforeModel: boolean;
  }> = [];

  const pushCell = (node: TraceStepNode, stepKey: string): void => {
    const { plugin, action } = parsePluginAndAction(node);
    if (!seenPlugins.has(plugin)) { seenPlugins.add(plugin); plugins.push(plugin); }
    const rowMap = (cells[plugin] ??= {});
    const list = (rowMap[stepKey] ??= []);
    list.push({
      id: node.id, tag: node.tag, action, handledEvent: node.handledEvent, reason: node.reason,
      preview: node.detail, callChain: node.callChain, durationMs: formatTraceDuration(node.durationMs),
      location: node.location, payloadRef: node.payloadRef, isError: node.isError,
    });
  };

  for (const topNode of input.nodes) {
    const prev = buckets[buckets.length - 1];
    const currentPhase = prev?.phase ?? '';
    const classified = classifyPhase(topNode, currentPhase, prev?.hasBeforeModel === true);
    let bucket = prev;
    if (!bucket || classified.phase !== currentPhase || classified.forceNewStep) {
      bucket = {
        key: `step-${String(buckets.length)}`, phase: classified.phase,
        startTime: topNode.time, totalMs: 0, hasBeforeModel: false,
      };
      buckets.push(bucket);
    }
    if (topNode.target.includes('session/before-model')) bucket.hasBeforeModel = true;
    if (!bucket.startTime && topNode.time) bucket.startTime = topNode.time;
    pushCell(topNode, bucket.key);
    const topMs = topNode.durationMs ?? 0;
    if (topMs > 0) bucket.totalMs += topMs;
    let childMs = 0;
    for (const child of topNode.children) {
      pushCell(child, bucket.key);
      childMs += child.durationMs ?? 0;
    }
    if (topMs === 0 && childMs > 0) bucket.totalMs += childMs;
  }

  let nextStepNo = 1;
  let usedStepZero = false;
  const columns: MatrixStepColumn[] = buckets.map((item) => {
    let stepNo = nextStepNo;
    if (item.phase === 'ingress' && !usedStepZero) { stepNo = 0; usedStepZero = true; }
    else nextStepNo += 1;
    const totalDurationLabel = item.totalMs > 0 ? formatTraceDuration(item.totalMs) : '';
    return {
      key: item.key, stepNo, title: PHASE_TITLES[item.phase] ?? '执行步骤', phase: item.phase,
      totalDurationLabel, startTime: item.startTime,
    };
  });
  return { columns, plugins, cells };
}
