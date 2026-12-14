/**
 * 积木 AI 聊天内嵌交互画布协议解析与自动排版引擎。
 * 1. 协议解析：安全解析并规范化 Markdown 围栏代码块（`jimu-canvas` / `mindmap` / `flowchart`）JSON，永不抛错。
 * 2. 自动排版：提供思维导图居中向下树状排版，以及流程图 DFS 回边检测 + Kahn 拓扑分层 + 重心法减交叉排版。
 * 3. 自适应尺寸：提供内嵌画布卡片高度（300px ~ 50vh）纯函数计算。
 * 4. 调用方：`web/shared/MarkdownBody.tsx`、`web/shared/ChatCanvasCard.tsx`。
 */
import type * as canvasTypes from '../types/DomainTypes.ts';


// ======================================= 常量定义与基础对象/文本测量工具 =======================================

const CANVAS_CODE_LANGUAGES: ReadonlySet<string> = new Set(['jimu-canvas', 'mindmap', 'flowchart']);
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

/**
 * 解析并校验围栏代码块中的交互画布 JSON 协议（永不抛错）。
 * 调用方：MarkdownBody.tsx 渲染自定义代码块时触发。
 * @param input 原始代码文本与代码块语言标识。
 * @returns 带错误原因的可判别联合解析结果。
 */
export function parseChatCanvasSpec(input: {
  readonly rawCode: string; readonly lang: string;
}): canvasTypes.ChatCanvasParseResult {
  // 1. 解析顶层 JSON 并按显式 type / 代码块语言 / 结构特征推导画布类型
  const trimmed = input.rawCode.trim();
  if (!trimmed) return { ok: false, reason: '代码块内容为空' };
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch {
    return { ok: false, reason: 'JSON 语法格式不合法（可能缺少引号、括号或包含尾逗号）' };
  }
  if (!isRec(parsed)) return { ok: false, reason: '画布协议顶层必须是 JSON 对象' };

  const rawLang = input.lang.trim().toLowerCase();
  const explicit = readStr(parsed, ['type']).toLowerCase();
  let kind: canvasTypes.ChatCanvasKind | '' = '';
  if (explicit === 'mindmap' || explicit === 'flowchart') kind = explicit;
  else if (rawLang === 'mindmap' || rawLang === 'flowchart') kind = rawLang;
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
  if (kind !== 'flowchart') return { ok: false, reason: '无法识别画布类型，请声明 type 为 mindmap 或 flowchart' };


  // 3. 解析并去重校验流程图 nodes 与合法 edges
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
    const rawK = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
    let fKind: canvasTypes.FlowNodeKind = 'step';
    if (VALID_FLOW_KINDS.has(rawK)) fKind = rawK as canvasTypes.FlowNodeKind;
    idSet.add(id);
    nodes.push({ id, label, kind: fKind });
  }
  if (nodes.length === 0) return { ok: false, reason: '流程图 nodes 中未找到有效 id 与 label' };

  const edges: canvasTypes.FlowchartEdgeSpec[] = [];
  const rawEdges = Array.isArray(parsed.edges) ? (parsed.edges as readonly unknown[]) : [];
  for (const e of rawEdges) {
    if (!isRec(e)) continue;
    const from = readStr(e, ['from', 'source']);
    const to = readStr(e, ['to', 'target']);
    if (from && to && idSet.has(from) && idSet.has(to)) {
      edges.push({ from, to, label: readStr(e, ['label', 'text']) });
    }
  }
  return { ok: true, spec: { type: 'flowchart', title: readStr(parsed, ['title', 'name']) || '流程图', nodes, edges } };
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
    }));
  });
  const maxR = layoutNodes.reduce((m, i) => Math.max(m, i.x + i.width), WORLD_PAD + maxW);
  const maxB = layoutNodes.reduce((m, i) => Math.max(m, i.y + i.height), Math.max(WORLD_PAD + 80, cy - 66));
  return {
    kind: 'flowchart', title: spec.title, nodes: layoutNodes, edges,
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
  readonly title: string;
  readonly kind: canvasTypes.ChatCanvasKind;
  readonly spec: canvasTypes.ChatCanvasSpec;
  readonly rawCode: string;
  readonly timestamp: number;
}

const CANVAS_FENCE_RE = /```(jimu-canvas|mindmap|flowchart)[ \t]*\r?\n([\s\S]*?)```/giu;

/** 扫描当前机器人对话流中的思维导图/流程图围栏代码块，供主画布直接展开渲染。 */
export function extractCanvasSpecsFromEntries(
  entries: readonly { readonly id: string; readonly role: string; readonly text: string; readonly timestamp: number }[],
): readonly ExtractedChatDiagram[] {
  const found: ExtractedChatDiagram[] = [];
  for (const entry of entries) {
    if ((entry.role !== 'assistant' && entry.role !== 'running-turn') || !entry.text.includes('```')) continue;
    CANVAS_FENCE_RE.lastIndex = 0;
    let idx = 0;
    let m: RegExpExecArray | null = CANVAS_FENCE_RE.exec(entry.text);
    while (m !== null) {
      const lang = m[1] ?? 'jimu-canvas';
      const rawCode = (m[2] ?? '').trim();
      const parsed = parseChatCanvasSpec({ rawCode, lang });
      if (parsed.ok) {
        found.push({
          id: `${entry.id}:diag:${String(idx)}`, title: parsed.spec.title, kind: parsed.spec.type,
          spec: parsed.spec, rawCode, timestamp: entry.timestamp,
        });
      }
      idx += 1;
      m = CANVAS_FENCE_RE.exec(entry.text);
    }
  }
  return found.slice(-12);
}
