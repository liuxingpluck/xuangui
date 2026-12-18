/**
 * 积木 AI 聊天内嵌交互画布协议解析与自动排版引擎。
 * 1. 协议解析：安全解析并规范化 Markdown 围栏代码块（`jimu-canvas` / `mindmap` / `flowchart`）JSON，永不抛错。
 * 2. 自动排版：提供思维导图居中向下树状排版，以及流程图 DFS 回边检测 + Kahn 拓扑分层 + 重心法减交叉排版。
 * 3. 自适应尺寸：提供内嵌画布卡片高度（300px ~ 50vh）纯函数计算。
 * 4. 调用方：`web/shared/MarkdownBody.tsx`、`web/shared/ChatCanvasCard.tsx`。
 */
import type * as canvasTypes from '../types/DomainTypes.ts';


// ======================================= 常量定义与基础对象/文本测量工具 =======================================

const CANVAS_CODE_LANGUAGES: ReadonlySet<string> = new Set([
  'jimu-canvas', 'mindmap', 'flowchart', 'causal', 'causal-loop', 'mermaid',
]);
export const CANVAS_MIN_SCALE = 0.2;
export const CANVAS_MAX_SCALE = 3.0;
const INLINE_MIN_H = 300;
const INLINE_HEAD_H = 44;
const WORLD_PAD = 36;
const VALID_FLOW_KINDS = new Set<string>(['start', 'decision', 'step', 'end']);

export function isChatCanvasLanguage(input: { readonly lang: string }): boolean {
  return CANVAS_CODE_LANGUAGES.has(input.lang.trim().toLowerCase());
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readStr(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function charUnits(ch: string): number {
  const c = ch.codePointAt(0);
  if (c === undefined) return 0.56;
  if (c > 0x2e80) return 1.0;
  return c >= 65 && c <= 90 ? 0.66 : 0.56;
}

function measureBox(
  label: string, cfg: canvasTypes.NodeTextMeasureConfig,
): { readonly lines: readonly string[]; readonly width: number; readonly height: number } {
  const lines: string[] = [];
  let truncated = false;
  for (const para of label.replace(/\r\n/gu, '\n').split('\n')) {
    const t = para.trim();
    if (!t) continue;
    if (lines.length >= cfg.maxLines) { truncated = true; break; }
    let cur = '';
    let u = 0;
    for (const ch of t) {
      const cu = charUnits(ch);
      const overflows = cur.length > 0 && u + cu > cfg.maxUnitsPerLine;
      if (overflows && lines.length + 1 >= cfg.maxLines) { truncated = true; break; }
      if (overflows) { lines.push(cur); cur = ch; u = cu; continue; }
      cur += ch;
      u += cu;
    }
    if (cur && lines.length < cfg.maxLines) lines.push(cur);
    if (truncated) break;
  }
  if (lines.length === 0) lines.push('未命名');
  if (truncated) {
    const last = Array.from(lines[lines.length - 1] ?? '');
    lines[lines.length - 1] = `${last.slice(0, Math.max(1, last.length - 1)).join('')}…`;
  }
  let maxU = 0;
  for (const l of lines) {
    let lu = 0;
    for (const ch of l) lu += charUnits(ch);
    if (lu > maxU) maxU = lu;
  }
  const width = Math.max(cfg.minWidth, Math.min(cfg.maxWidth, Math.ceil(maxU * cfg.fontSize * 1.04) + cfg.padX * 2));
  return { lines, width, height: lines.length * cfg.lineHeight + cfg.padY * 2 };
}


// ======================================= 画布协议 JSON 解析与规整（思维导图 / 流程图） =======================================

const NEG_EDGE_RE = /^-|^−|阻碍|调节|抑制|负/u;
const POS_EDGE_RE = /^\+|促进|增强|正/u;

function inferCausalEdgePolarity(
  rawPolarity: unknown, label: string,
): canvasTypes.CausalEdgePolarity | undefined {
  if (typeof rawPolarity === 'string') {
    const p = rawPolarity.trim().toLowerCase();
    if (p === '+' || p === 'pos' || p === 'positive' || p === '促进' || p === '增强' || p === '正') {
      return '+';
    }
    if (p === '-' || p === '−' || p === 'neg' || p === 'negative' || p === '阻碍' || p === '调节'
      || p === '抑制' || p === '负') {
      return '-';
    }
  }
  const clean = label.trim();
  if (clean.length === 0) return undefined;
  if (NEG_EDGE_RE.test(clean)) return '-';
  if (POS_EDGE_RE.test(clean)) return '+';
  return undefined;
}

function resolveFlowchartNodeKind(rawItem: Record<string, unknown>, isCausal: boolean): canvasTypes.FlowNodeKind {
  const rawK = typeof rawItem.kind === 'string' ? rawItem.kind.trim().toLowerCase() : '';
  if (VALID_FLOW_KINDS.has(rawK)) return rawK as canvasTypes.FlowNodeKind;
  if (isCausal) {
    const roleRaw = readStr(rawItem, ['causalRole', 'causal_role', 'role', 'kind']).toLowerCase();
    if (roleRaw === 'root' || roleRaw === 'goal') return 'start';
    if (roleRaw === 'gap' || roleRaw === 'cause_neg' || roleRaw === 'blocker') return 'decision';
  }
  return 'step';
}
/** 递归解析并规范化思维导图树节点。 */
function normMindmapNode(
  raw: unknown, depth: number, branchIndex: number, counter: { count: number },
): canvasTypes.MindmapNodeSpec | undefined {
  if (!isRec(raw) || depth > 24 || counter.count >= 240) return undefined;
  const label = readStr(raw, ['label', 'text', 'title', 'name']);
  if (!label) return undefined;
  const id = `mm-${String(++counter.count)}`;
  const children: canvasTypes.MindmapNodeSpec[] = [];
  if (Array.isArray(raw.children)) {
    raw.children.forEach((child, idx) => {
      const n = normMindmapNode(child, depth + 1, depth === 0 ? idx : branchIndex, counter);
      if (n) children.push(n);
    });
  }
  return { id, label, depth, branchIndex, children };
}

const MERMAID_SKIP_RE = /^(?:end\s*$|direction\s+|style\s+|classDef\s+|class\s+|linkStyle\s+|click\s+)/iu;
const MERMAID_SUBGRAPH_RE = /^subgraph\s+(?:[A-Za-z0-9_-]+\s*\[\s*"?([^"\]]+)"?\s*\]|"([^"]+)"|(.+))$/iu;
const MERMAID_FLOW_HEAD_RE = /^(?:flowchart|graph)(?:\s+(?:TD|TB|LR|RL|BT))?\s*$/iu;
const MERMAID_ARROW_PATTERNS: readonly { readonly re: RegExp; readonly hasLabel: boolean }[] = [
  { re: /^(?:-->|-\.->|==>|---)\s*\|([^|]*)\|/u, hasLabel: true },
  { re: /^--\s+([^\n]+?)\s+-->/u, hasLabel: true },
  { re: /^-\.\s+([^\n]+?)\s+\.->/u, hasLabel: true },
  { re: /^==\s+([^\n]+?)\s+==>/u, hasLabel: true },
  { re: /^(?:-->|-\.->|==>|---)/u, hasLabel: false },
];

function cleanMermaidLabel(raw: string): string {
  let text = raw.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text.replace(/<br\s*\/?>/giu, '\n').trim();
}

const MINDMAP_SHAPE_RE =
  /^(?:[A-Za-z0-9_-]+\s*)?(?:\(\(([\s\S]+)\)\)|\(\[([\s\S]+)\]\)|\{\{([\s\S]+)\}\}|\[([\s\S]+)\]|\(([\s\S]+)\))$/u;

function stripMindmapShape(raw: string): string {
  const t = raw.trim();
  const m = MINDMAP_SHAPE_RE.exec(t);
  if (m) return cleanMermaidLabel(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? t);
  return cleanMermaidLabel(t);
}

function parseMermaidMindmap(rawLines: readonly string[]): canvasTypes.ChatCanvasParseResult {
  type MutNode = { label: string; children: MutNode[] };
  const stack: { indent: number; node: MutNode }[] = [];
  let root: MutNode | undefined;
  let total = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('%%') || /^mindmap\s*$/iu.test(trimmed)) continue;
    const indent = rawLine.replace(/\t/gu, '  ').search(/\S/u);
    const label = stripMindmapShape(trimmed);
    if (!label || total >= 240) continue;
    total += 1;
    const node: MutNode = { label, children: [] };
    if (!root) {
      root = node;
      stack.push({ indent, node });
      continue;
    }
    while (stack.length > 1 && (stack[stack.length - 1]?.indent ?? 0) >= indent) stack.pop();
    stack[stack.length - 1]?.node.children.push(node);
    stack.push({ indent, node });
  }
  if (!root) return { ok: false, reason: 'Mermaid 思维导图缺少有效根节点' };

  const counter = { count: 0 };
  const buildSpec = (m: MutNode, depth: number, branchIndex: number): canvasTypes.MindmapNodeSpec => {
    const id = `mm-${String(++counter.count)}`;
    let children: canvasTypes.MindmapNodeSpec[] = [];
    if (depth < 24) {
      children = m.children.map((ch, idx) => {
        const nextBranch = depth === 0 ? idx : branchIndex;
        return buildSpec(ch, depth + 1, nextBranch);
      });
    }
    return { id, label: m.label, depth, branchIndex, children };
  };
  const specRoot = buildSpec(root, 0, -1);
  return { ok: true, spec: { type: 'mindmap', title: specRoot.label, root: specRoot } };
}

function parseMermaidNodeToken(raw: string): {
  readonly id: string; readonly label: string; readonly kind: canvasTypes.FlowNodeKind; readonly explicit: boolean;
} | undefined {
  const clean = raw.trim().replace(/;+$/u, '').trim();
  const idMatch = /^([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*([\s\S]*)$/u.exec(clean);
  if (!idMatch) return undefined;
  const id = idMatch[1] ?? '';
  const rest = (idMatch[2] ?? '').trim();
  if (!id) return undefined;
  if (!rest) return { id, label: id, kind: 'step', explicit: false };

  let inner = rest;
  let kind: canvasTypes.FlowNodeKind = 'step';
  if ((rest.startsWith('([') && rest.endsWith('])')) || (rest.startsWith('((') && rest.endsWith('))'))) {
    inner = rest.slice(2, -2);
    kind = 'start';
  } else if (rest.startsWith('{{') && rest.endsWith('}}')) {
    inner = rest.slice(2, -2);
    kind = 'decision';
  } else if (rest.startsWith('{') && rest.endsWith('}')) {
    inner = rest.slice(1, -1);
    kind = 'decision';
  } else if ((rest.startsWith('[') && rest.endsWith(']')) || (rest.startsWith('(') && rest.endsWith(')'))) {
    inner = rest.slice(1, -1);
  }
  return { id, label: cleanMermaidLabel(inner) || id, kind, explicit: true };
}

function matchMermaidArrow(tail: string): { readonly len: number; readonly label: string } | undefined {
  for (const pat of MERMAID_ARROW_PATTERNS) {
    const m = pat.re.exec(tail);
    if (m) return { len: m[0].length, label: pat.hasLabel ? cleanMermaidLabel(m[1] ?? '') : '' };
  }
  return undefined;
}

function scanMermaidChain(line: string): { readonly segments: readonly string[]; readonly labels: readonly string[] } {
  const segments: string[] = [];
  const labels: string[] = [];
  let inQuote = false;
  let depth = 0;
  let segStart = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    if (ch === '"' && line[i - 1] !== '\\') { inQuote = !inQuote; continue; }
    if (inQuote) continue;
    if (ch === '[' || ch === '(' || ch === '{') { depth += 1; continue; }
    if ((ch === ']' || ch === ')' || ch === '}') && depth > 0) { depth -= 1; continue; }
    if (depth > 0) continue;
    const hit = matchMermaidArrow(line.slice(i));
    if (!hit) continue;
    segments.push(line.slice(segStart, i).trim());
    labels.push(hit.label);
    i += hit.len - 1;
    segStart = i + 1;
  }
  segments.push(line.slice(segStart).trim());
  return { segments, labels };
}

function parseMermaidFlowchart(rawLines: readonly string[]): canvasTypes.ChatCanvasParseResult {
  const nodeMap = new Map<string, canvasTypes.FlowchartNodeSpec>();
  const nodeOrder: string[] = [];
  const edges: canvasTypes.FlowchartEdgeSpec[] = [];
  let title = '';

  const upsertNode = (rawSeg: string): string => {
    const tok = parseMermaidNodeToken(rawSeg);
    if (!tok) return '';
    const existing = nodeMap.get(tok.id);
    if (existing) {
      if (tok.explicit) nodeMap.set(tok.id, { id: tok.id, label: tok.label, kind: tok.kind });
      return tok.id;
    }
    if (nodeOrder.length >= 160) return '';
    nodeOrder.push(tok.id);
    nodeMap.set(tok.id, { id: tok.id, label: tok.label, kind: tok.kind });
    return tok.id;
  };

  for (const rawLine of rawLines) {
    const line = rawLine.trim().replace(/;+$/u, '').trim();
    if (!line || line.startsWith('%%') || MERMAID_FLOW_HEAD_RE.test(line) || MERMAID_SKIP_RE.test(line)) continue;
    const subM = MERMAID_SUBGRAPH_RE.exec(line);
    if (subM) {
      if (!title) title = cleanMermaidLabel(subM[1] ?? subM[2] ?? subM[3] ?? '');
      continue;
    }
    const chain = scanMermaidChain(line);
    if (chain.segments.length === 1) { upsertNode(chain.segments[0] ?? ''); continue; }
    for (let k = 0; k < chain.segments.length - 1; k += 1) {
      const fromId = upsertNode(chain.segments[k] ?? '');
      const toId = upsertNode(chain.segments[k + 1] ?? '');
      const edgeLabel = chain.labels[k] ?? '';
      const polarity = inferCausalEdgePolarity(undefined, edgeLabel);
      if (fromId && toId) {
        edges.push({ from: fromId, to: toId, label: edgeLabel, ...(polarity ? { polarity } : {}) });
      }
    }
  }
  const nodes = nodeOrder.map((id) => nodeMap.get(id)).filter((n): n is canvasTypes.FlowchartNodeSpec => Boolean(n));
  if (nodes.length === 0) return { ok: false, reason: 'Mermaid 流程图未解析到有效节点' };
  return { ok: true, spec: { type: 'flowchart', title: title || '流程图', nodes, edges } };
}

function parseMermaidSpec(trimmed: string, rawLang: string): canvasTypes.ChatCanvasParseResult {
  const rawLines = trimmed.replace(/\r\n/gu, '\n').split('\n');
  const firstLine = rawLines.map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith('%%')) ?? '';
  if (/^mindmap\b/iu.test(firstLine) || (rawLang === 'mindmap' && !/^(?:flowchart|graph)\b/iu.test(firstLine))) {
    return parseMermaidMindmap(rawLines);
  }
  if (/^(?:flowchart|graph)\b/iu.test(firstLine) || rawLang === 'flowchart' || rawLang === 'mermaid') {
    return parseMermaidFlowchart(rawLines);
  }
  return { ok: false, reason: 'JSON 语法格式不合法（可能缺少引号、括号或包含尾逗号）' };
}

/**
 * 解析并校验围栏代码块中的交互画布协议（支持 JSON 与 Mermaid flowchart/graph/mindmap，永不抛错）。
 * 调用方：MarkdownBody.tsx 渲染自定义代码块时触发。
 * @param input 原始代码文本与代码块语言标识。
 * @returns 带错误原因的可判别联合解析结果。
 */
export function parseChatCanvasSpec(input: {
  readonly rawCode: string; readonly lang: string;
}): canvasTypes.ChatCanvasParseResult {
  // 1. 解析顶层 JSON 或 Mermaid 文本并推导画布类型
  const trimmed = input.rawCode.trim();
  if (!trimmed) return { ok: false, reason: '代码块内容为空' };
  const rawLang = input.lang.trim().toLowerCase();
  if (!trimmed.startsWith('{')) return parseMermaidSpec(trimmed, rawLang);
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch {
    return { ok: false, reason: 'JSON 语法格式不合法（可能缺少引号、括号或包含尾逗号）' };
  }
  if (!isRec(parsed)) return { ok: false, reason: '画布协议顶层必须是 JSON 对象' };

  const explicit = readStr(parsed, ['type']).toLowerCase();
  let kind: canvasTypes.ChatCanvasKind | '' = '';
  if (explicit === 'mindmap' || explicit === 'flowchart' || explicit === 'causal') kind = explicit;
  else if (explicit === 'causal-loop' || explicit === 'causal_loop') kind = 'causal';
  else if (rawLang === 'mindmap' || rawLang === 'flowchart' || rawLang === 'causal') kind = rawLang;
  else if (rawLang === 'causal-loop') kind = 'causal';
  else if (isRec(parsed.root)) kind = 'mindmap';
  else if (Array.isArray(parsed.nodes)) kind = 'flowchart';


  // 2. 优先处理思维导图结构并提前返回，保持下方流程图解析平坦在顶层缩进
  if (kind === 'mindmap') {
    let rawRoot: unknown = parsed.root;
    if (!isRec(rawRoot) && rawLang === 'mindmap' && typeof parsed.label === 'string') rawRoot = parsed;
    const root = normMindmapNode(rawRoot, 0, -1, { count: 0 });
    if (!root) return { ok: false, reason: '思维导图缺少有效的 root.label 根节点定义' };
    return { ok: true, spec: { type: 'mindmap', title: readStr(parsed, ['title', 'name']) || root.label, root } };
  }
  if (kind !== 'flowchart' && kind !== 'causal') {
    return { ok: false, reason: '无法识别画布类型，请声明 type 为 mindmap、flowchart 或 causal' };
  }
  const isCausal = kind === 'causal';


  // 3. 解析并去重校验流程图/因果回路图 nodes 与合法 edges
  if (!Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
    return { ok: false, reason: '流程图缺少非空 nodes 节点数组' };
  }
  const nodes: canvasTypes.FlowchartNodeSpec[] = [];
  const idSet = new Set<string>();
  for (const item of parsed.nodes as readonly unknown[]) {
    if (nodes.length >= 160 || !isRec(item)) continue;
    const id = readStr(item, ['id']);
    const label = readStr(item, ['label', 'text', 'title', 'name']);
    if (!id || !label || idSet.has(id)) continue;
    idSet.add(id);
    nodes.push({ id, label, kind: resolveFlowchartNodeKind(item, isCausal) });
  }
  if (nodes.length === 0) return { ok: false, reason: '流程图 nodes 中未找到有效 id 与 label' };

  const edges: canvasTypes.FlowchartEdgeSpec[] = [];
  const rawEdges = Array.isArray(parsed.edges) ? (parsed.edges as readonly unknown[]) : [];
  for (const e of rawEdges) {
    if (!isRec(e)) continue;
    const from = readStr(e, ['from', 'source']);
    const to = readStr(e, ['to', 'target']);
    if (from && to && idSet.has(from) && idSet.has(to)) {
      const label = readStr(e, ['label', 'text']);
      const polarity = inferCausalEdgePolarity(e.polarity, label);
      edges.push({ from, to, label, ...(polarity !== undefined ? { polarity } : {}) });
    }
  }
  const defaultTitle = isCausal ? '商业因果回路图' : '流程图';
  return { ok: true, spec: { type: kind, title: readStr(parsed, ['title', 'name']) || defaultTitle, nodes, edges } };
}


// ======================================= 思维导图与流程图自动排版引擎 =======================================

const MINDMAP_CFGS: readonly canvasTypes.NodeTextMeasureConfig[] = [
  {
    fontSize: 14.5, lineHeight: 21, maxUnitsPerLine: 14, maxLines: 3,
    padX: 22, padY: 13, minWidth: 136, maxWidth: 264,
  },
  {
    fontSize: 13, lineHeight: 19, maxUnitsPerLine: 13, maxLines: 3,
    padX: 16, padY: 10, minWidth: 104, maxWidth: 220,
  },
  {
    fontSize: 12.5, lineHeight: 18, maxUnitsPerLine: 12, maxLines: 4,
    padX: 14, padY: 9, minWidth: 92, maxWidth: 204,
  },
];
const FLOW_CFGS: Record<'decision' | 'terminal' | 'step', canvasTypes.NodeTextMeasureConfig> = {
  decision: {
    fontSize: 13, lineHeight: 19, maxUnitsPerLine: 11.5, maxLines: 3,
    padX: 28, padY: 12, minWidth: 140, maxWidth: 256,
  },
  terminal: {
    fontSize: 13, lineHeight: 19, maxUnitsPerLine: 12.5, maxLines: 2,
    padX: 24, padY: 10, minWidth: 112, maxWidth: 224,
  },
  step: {
    fontSize: 13, lineHeight: 19, maxUnitsPerLine: 14, maxLines: 4,
    padX: 16, padY: 11, minWidth: 128, maxWidth: 248,
  },
};
const MM_VARIANTS = ['root', 'branch', 'sub', 'leaf'] as const;

function makeLayoutEdge(input: {
  id: string; source: string; target: string; hasArrow: boolean; isBackEdge: boolean; depth: number; label: string;
  polarity?: canvasTypes.CausalEdgePolarity;
}): canvasTypes.CanvasLayoutEdge {
  return { ...input, pathD: '', startX: 0, startY: 0, endX: 0, endY: 0, labelX: 0, labelY: 0, labelWidth: 0 };
}

/** 思维导图自顶向下居中树状排版。 */
function layoutMindmap(spec: canvasTypes.MindmapCanvasSpec): canvasTypes.ChatCanvasLayoutResult {
  type MNode = {
    readonly spec: canvasTypes.MindmapNodeSpec; readonly lines: readonly string[];
    readonly width: number; readonly height: number; readonly fontSize: number; readonly lineHeight: number;
    readonly children: readonly MNode[]; readonly subtreeW: number; readonly childrenW: number;
    x: number; y: number;
  };
  const measure = (s: canvasTypes.MindmapNodeSpec): MNode => {
    const cfg = MINDMAP_CFGS[Math.min(2, s.depth)]!;
    const box = measureBox(s.label, cfg);
    const children = s.children.map(measure);
    const childrenW = children.reduce((acc, c, i) => acc + c.subtreeW + (i > 0 ? 24 : 0), 0);
    return {
      spec: s, lines: box.lines, width: box.width, height: box.height, fontSize: cfg.fontSize,
      lineHeight: cfg.lineHeight, children, subtreeW: Math.max(box.width, childrenW), childrenW, x: 0, y: 0,
    };
  };

  const nodes: canvasTypes.CanvasLayoutNode[] = [];
  const edges: canvasTypes.CanvasLayoutEdge[] = [];
  const place = (n: MNode, leftX: number, topY: number): void => {
    n.x = Math.round(leftX + n.subtreeW / 2 - n.width / 2);
    n.y = Math.round(topY);
    nodes.push({
      id: n.spec.id, label: n.spec.label, lines: n.lines, x: n.x, y: n.y, width: n.width, height: n.height,
      fontSize: n.fontSize, lineHeight: n.lineHeight, variant: MM_VARIANTS[Math.min(3, n.spec.depth)]!,
      depth: n.spec.depth, branchIndex: n.spec.branchIndex,
    });
    let cx = leftX + (n.subtreeW - n.childrenW) / 2;
    const cy = n.y + n.height + 54;
    for (const ch of n.children) {
      place(ch, cx, cy);
      edges.push(makeLayoutEdge({
        id: `${n.spec.id}->${ch.spec.id}`, source: n.spec.id, target: ch.spec.id,
        hasArrow: false, isBackEdge: false, depth: n.spec.depth, label: '',
      }));
      cx += ch.subtreeW + 24;
    }
  };
  place(measure(spec.root), WORLD_PAD, WORLD_PAD);
  const maxX = nodes.reduce((m, i) => Math.max(m, i.x + i.width), 0);
  const maxY = nodes.reduce((m, i) => Math.max(m, i.y + i.height), 0);
  return {
    kind: 'mindmap', title: spec.title, nodes, edges,
    bounds: { width: Math.max(200, maxX + WORLD_PAD), height: Math.max(140, maxY + WORLD_PAD) },
    nodeCount: nodes.length, edgeCount: edges.length,
  };
}

/** 流程图 DFS 回边检测、Kahn 拓扑分层、重心排序与居中摆放。 */
function layoutFlowchart(spec: canvasTypes.FlowchartCanvasSpec): canvasTypes.ChatCanvasLayoutResult {
  const outEdges = new Map<string, number[]>(spec.nodes.map((n) => [n.id, []]));
  const inDeg = new Map<string, number>(spec.nodes.map((n) => [n.id, 0]));
  spec.edges.forEach((e, i) => { outEdges.get(e.from)?.push(i); inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1); });
  const prio = (n: canvasTypes.FlowchartNodeSpec): number => {
    if (n.kind === 'start') return 0;
    return (inDeg.get(n.id) ?? 0) === 0 ? 1 : 2;
  };
  const visited = new Set<string>();
  const onStack = new Set<string>();
  const backSet = new Set<number>();
  const dfs = (id: string): void => {
    visited.add(id);
    onStack.add(id);
    for (const ei of outEdges.get(id) ?? []) {
      const to = spec.edges[ei]?.to;
      if (!to) continue;
      if (onStack.has(to)) backSet.add(ei);
      else if (!visited.has(to)) dfs(to);
    }
    onStack.delete(id);
  };
  for (const n of [...spec.nodes].sort((a, b) => prio(a) - prio(b))) if (!visited.has(n.id)) dfs(n.id);

  const orderMap = new Map(spec.nodes.map((n, i) => [n.id, i]));
  const fwdOut = new Map<string, string[]>(spec.nodes.map((n) => [n.id, []]));
  const fwdIn = new Map<string, string[]>(spec.nodes.map((n) => [n.id, []]));
  const remIn = new Map<string, number>(spec.nodes.map((n) => [n.id, 0]));
  const layerMap = new Map<string, number>(spec.nodes.map((n) => [n.id, 0]));
  spec.edges.forEach((e, i) => {
    if (backSet.has(i)) return;
    fwdOut.get(e.from)?.push(e.to);
    fwdIn.get(e.to)?.push(e.from);
    remIn.set(e.to, (remIn.get(e.to) ?? 0) + 1);
  });
  const queue = spec.nodes.filter((n) => (remIn.get(n.id) ?? 0) === 0).map((n) => n.id);
  for (let h = 0; h < queue.length; h += 1) {
    const id = queue[h];
    if (!id) continue;
    const baseLv = layerMap.get(id) ?? 0;
    for (const nxt of fwdOut.get(id) ?? []) {
      layerMap.set(nxt, Math.max(layerMap.get(nxt) ?? 0, baseLv + 1));
      const left = (remIn.get(nxt) ?? 1) - 1;
      remIn.set(nxt, left);
      if (left === 0) queue.push(nxt);
    }
  }
  const layerCount = Math.max(0, ...layerMap.values()) + 1;
  const layers: canvasTypes.FlowchartNodeSpec[][] = Array.from({ length: layerCount }, () => []);
  for (const n of spec.nodes) layers[layerMap.get(n.id) ?? 0]?.push(n);
  const slotMap = new Map<string, number>();
  const bary = (id: string): number => {
    const ps = (fwdIn.get(id) ?? []).map((p) => slotMap.get(p)).filter((v): v is number => v !== undefined);
    if (ps.length === 0) return orderMap.get(id) ?? 0;
    return ps.reduce((a, b) => a + b, 0) / ps.length;
  };
  layers.forEach((bucket, lv) => {
    if (lv > 0) {
      bucket.sort((a, b) => {
        const diff = bary(a.id) - bary(b.id);
        if (Math.abs(diff) > 0.001) return diff;
        return (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0);
      });
    }
    bucket.forEach((n, slot) => slotMap.set(n.id, slot));
  });

  const boxes = new Map(spec.nodes.map((n) => {
    let cfg = FLOW_CFGS.step;
    if (n.kind === 'decision') cfg = FLOW_CFGS.decision;
    else if (n.kind === 'start' || n.kind === 'end') cfg = FLOW_CFGS.terminal;
    return [n.id, { ...measureBox(n.label, cfg), fontSize: cfg.fontSize, lineHeight: cfg.lineHeight }] as const;
  }));
  const rowSizes = layers.map((b) => ({
    w: b.reduce((a, n, i) => a + (boxes.get(n.id)?.width ?? 0) + (i > 0 ? 48 : 0), 0),
    h: b.reduce((a, n) => Math.max(a, boxes.get(n.id)?.height ?? 0), 0),
  }));
  const maxW = Math.max(0, ...rowSizes.map((r) => r.w));
  const layoutNodes: canvasTypes.CanvasLayoutNode[] = [];
  const byId = new Map<string, canvasTypes.CanvasLayoutNode>();
  let cy = WORLD_PAD;
  layers.forEach((b, lv) => {
    const rs = rowSizes[lv];
    if (!rs || b.length === 0) return;
    let cx = WORLD_PAD + maxW / 2 - rs.w / 2;
    for (const n of b) {
      const box = boxes.get(n.id);
      if (!box) continue;
      const placed: canvasTypes.CanvasLayoutNode = {
        id: n.id, label: n.label, lines: box.lines, x: Math.round(cx), y: Math.round(cy + (rs.h - box.height) / 2),
        width: box.width, height: box.height, fontSize: box.fontSize, lineHeight: box.lineHeight,
        variant: n.kind, depth: lv, branchIndex: -1,
      };
      layoutNodes.push(placed);
      byId.set(n.id, placed);
      cx += box.width + 48;
    }
    cy += rs.h + 66;
  });
  const edges: canvasTypes.CanvasLayoutEdge[] = [];
  spec.edges.forEach((e, idx) => {
    const src = byId.get(e.from);
    const dst = byId.get(e.to);
    if (!src || !dst) return;
    edges.push(makeLayoutEdge({
      id: `flow-edge-${String(idx)}-${src.id}-${dst.id}`, source: src.id, target: dst.id, hasArrow: true,
      isBackEdge: backSet.has(idx) || dst.depth < src.depth, depth: src.depth, label: e.label ?? '',
      ...(e.polarity !== undefined ? { polarity: e.polarity } : {}),
    }));
  });
  const maxR = layoutNodes.reduce((m, i) => Math.max(m, i.x + i.width), WORLD_PAD + maxW);
  const maxB = layoutNodes.reduce((m, i) => Math.max(m, i.y + i.height), Math.max(WORLD_PAD + 80, cy - 66));
  return {
    kind: spec.type, title: spec.title, nodes: layoutNodes, edges,
    bounds: { width: Math.max(220, maxR + WORLD_PAD), height: Math.max(140, maxB + WORLD_PAD) },
    nodeCount: layoutNodes.length, edgeCount: edges.length,
  };
}


// ======================================= 对外排版入口与卡片自适应高度计算 =======================================

/** 纯函数排版统一入口：按画布协议类型分派至思维导图或流程图自动排版算法。 */
export function computeChatCanvasLayout(input: {
  readonly spec: canvasTypes.ChatCanvasSpec;
}): canvasTypes.ChatCanvasLayoutResult {
  return input.spec.type === 'mindmap' ? layoutMindmap(input.spec) : layoutFlowchart(input.spec);
}

/** 计算聊天内嵌画布卡片的自适应高度（严格锁定在 300px ~ 50vh 之间）。 */
export function computeInlineCardHeightPx(input: {
  readonly bounds: canvasTypes.CanvasBounds; readonly containerWidth: number; readonly viewportHeight: number;
}): number {
  const maxHalf = Math.max(INLINE_MIN_H, Math.floor(input.viewportHeight * 0.5));
  const rawScale = (Math.max(280, input.containerWidth) - 28) / Math.max(1, input.bounds.width);
  const scale = Math.min(1, Math.max(CANVAS_MIN_SCALE, rawScale));
  const h = Math.round(input.bounds.height * scale + 32) + INLINE_HEAD_H;
  return Math.max(INLINE_MIN_H, Math.min(maxHalf, h));
}

/** 从对话时间线提取出的有效思维导图/流程图结构。 */
export interface ExtractedChatDiagram {
  readonly id: string;
  readonly entryId?: string;
  readonly sessionId?: string;
  readonly title: string;
  readonly kind: canvasTypes.ChatCanvasKind;
  readonly spec: canvasTypes.ChatCanvasSpec;
  readonly rawCode: string;
  readonly timestamp: number;
}

const CANVAS_FENCE_RE = /```(jimu-canvas|mindmap|flowchart|causal|causal-loop|mermaid)[ \t]*\r?\n([\s\S]*?)```/giu;

// 消息更新时替换条目对象，未改动条目沿用解析结果，离开对话后由 WeakMap 释放。
const diagramsByEntry = new WeakMap<object, readonly ExtractedChatDiagram[]>();


/** 只解析新增或正文版本变化的消息。回放按原消息查找，实时视图自行限制展示数量。 */
export function extractCanvasSpecsFromEntries(
  entries: readonly {
    readonly id: string; readonly sessionId?: string; readonly role: string;
    readonly text: string; readonly timestamp: number;
  }[],
): readonly ExtractedChatDiagram[] {
  const found: ExtractedChatDiagram[] = [];
  for (const entry of entries) {
    if (entry.role !== 'assistant' && entry.role !== 'running-turn') continue;
    const cached = diagramsByEntry.get(entry);
    if (cached) {
      found.push(...cached);
      continue;
    }
    const diagrams: ExtractedChatDiagram[] = [];
    CANVAS_FENCE_RE.lastIndex = 0;
    let idx = 0;
    let m: RegExpExecArray | null = CANVAS_FENCE_RE.exec(entry.text);
    while (m !== null) {
      const lang = m[1] ?? 'jimu-canvas';
      const rawCode = (m[2] ?? '').trim();
      const parsed = parseChatCanvasSpec({ rawCode, lang });
      if (parsed.ok) {
        diagrams.push({
          id: `${entry.id}:diag:${String(idx)}`, entryId: entry.id, sessionId: entry.sessionId ?? '',
          title: parsed.spec.title, kind: parsed.spec.type, spec: parsed.spec, rawCode, timestamp: entry.timestamp,
        });
      }
      idx += 1;
      m = CANVAS_FENCE_RE.exec(entry.text);
    }
    diagramsByEntry.set(entry, diagrams);
    found.push(...diagrams);
  }
  return found;
}
