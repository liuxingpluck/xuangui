/**
 * 积木 AI 前端业务领域强类型契约集合（聚合会话地图/思考图、多工作区、工作清单与内嵌画布协议）。
 * 仅单向引用 `web/types/Types.ts`。
 */
import type * as types from './Types.ts';


// ======================================= 1. 会话地图与思考图 / 知识库领域契约 =======================================

export type WorkspaceViewMode = 'chat' | 'focus';
type SessionMapEdgeKind = 'fork' | 'sequence';
export type ThinkingNodeType = 'topic' | 'constraint' | 'execution' | 'knowledge' | 'tool';
export type ThinkingCheckStatus = 'used' | 'traversed' | 'followed' | 'waived' | 'pending';

/** 思考图 / 知识库节点、演进历史、台账检查与列表快照。 */
interface ThinkingNodeRevision {
  readonly version: number; readonly sessionId: string; readonly title: string; readonly summary: string;
  readonly tags: readonly string[]; readonly actor: string; readonly atMs: number;
}
export interface ThinkingNodeItem {
  readonly id: string; readonly botId: string; readonly parentId: string; readonly nodeType: ThinkingNodeType;
  readonly category?: string; readonly sourceUrl?: string; readonly title: string; readonly summary: string;
  readonly mandatory: boolean; readonly sortOrder: number; readonly sessionIds: readonly string[];
  readonly tags: readonly string[]; readonly links: readonly string[]; readonly toolName: string;
  readonly revisions: readonly ThinkingNodeRevision[]; readonly createdAt: number; readonly updatedAt: number;
}
export interface ThinkingCheckItem {
  readonly id: string; readonly botId: string; readonly nodeId: string; readonly sessionId: string;
  readonly actor: string; readonly status: ThinkingCheckStatus; readonly orderIndex: number;
  readonly usageKind: string; readonly note: string; readonly createdAt: number; readonly updatedAt: number;
}
export interface ThinkingGraphSnapshot {
  readonly ok: boolean; readonly botId: string;
  readonly nodes: readonly ThinkingNodeItem[]; readonly checks: readonly ThinkingCheckItem[];
}
export interface KbDocsListResponse {
  readonly ok: boolean; readonly count: number; readonly vaultRelDir: string;
  readonly categories: readonly string[]; readonly tags: readonly string[]; readonly items: readonly ThinkingNodeItem[];
}

/** 二维世界坐标点、按作用域手动坐标字典与会话地图节点/边/快照。 */
export interface MapPosition { readonly x: number; readonly y: number; }
export type ScopedManualPositionsMap = Readonly<Record<string, Readonly<Record<string, MapPosition>>>>;
export interface SessionMapNode {
  readonly id: string; readonly botId: string; readonly botName: string; readonly originBotId: string;
  readonly currentBotId: string; readonly handledBotIds: readonly string[]; readonly kind: string;
  readonly state: types.SessionState; readonly steps: number; readonly model: string;
  readonly thinkingEffort?: types.ThinkingEffort; readonly createdAt: number; readonly updatedAt: number;
  readonly elapsedMs: number; readonly promptPreview: string; readonly replyPreview: string;
  readonly messageCount: number; readonly toolCallCount: number; readonly forkFromSessionId: string | null;
  readonly parentSessionId?: string | null; readonly title?: string; readonly titleSource?: 'auto' | 'manual';
  readonly note?: string; readonly struck?: boolean; readonly struckReason?: string;
  readonly aiPosition?: MapPosition; readonly archived?: boolean; readonly archivedAt?: number;
  readonly concurrentGroup: string; readonly graphRole?: 'session' | ThinkingNodeType;
  readonly mandatory?: boolean; readonly linkedSessionIds?: readonly string[];
  readonly checkStats?: { readonly followed: number; readonly waived: number; readonly pending: number };
  readonly sessionRole?: string; readonly dispatcherSessionId?: string;
  readonly dispatcherTargetSessionId?: string; readonly dispatcherAction?: string;
}
export interface SessionMapEdge {
  readonly id: string; readonly source: string; readonly target: string; readonly kind: SessionMapEdgeKind;
}
export interface SessionMapSnapshot {
  readonly ok: boolean; readonly botId: string; readonly count: number; readonly archivedCount?: number;
  readonly nodes: readonly SessionMapNode[]; readonly edges: readonly SessionMapEdge[]; readonly generatedAt: number;
}


// ======================================= 2. 多工作区（Workspaces）领域契约 =======================================

export interface WorkspaceSummary {
  readonly id: string; readonly name: string; readonly rootRelPath: string; readonly description: string;
  readonly defaultBotId: string; readonly sessionCount: number; readonly runningCount: number;
  readonly lastActiveAt: number; readonly createdAt: number; readonly updatedAt: number;
}
export interface WorkspaceFileEntry {
  readonly name: string; readonly relPath: string; readonly kind: 'dir' | 'file';
  readonly size: number; readonly updatedAt: number;
}
export interface WorkspaceFilesResult {
  readonly ok: boolean; readonly workspaceId: string; readonly path: string;
  readonly entries: readonly WorkspaceFileEntry[]; readonly truncated: boolean;
}
export interface CreateWorkspaceInput {
  readonly id: string; readonly name?: string; readonly description?: string; readonly defaultBotId?: string;
}
export interface StartWorkspaceSessionInput {
  readonly workspaceId: string; readonly text: string; readonly botId?: string; readonly model?: string;
  readonly thinkingEffort?: types.ThinkingEffort; readonly kind?: 'front' | 'work';
  readonly forkFromSessionId?: string;
}
export interface WorkspaceSessionStartResult {
  readonly ok: boolean; readonly accepted: boolean; readonly workspaceId: string; readonly sessionId: string;
  readonly kind: string; readonly botId: string; readonly botName: string; readonly model: string;
  readonly thinkingEffort?: types.ThinkingEffort; readonly forkFromSessionId?: string;
  readonly state: types.SessionState; readonly createdAt: number;
}
export interface WorkspaceSessionMapSnapshot {
  readonly ok: boolean; readonly workspaceId: string; readonly count: number; readonly archivedCount?: number;
  readonly nodes: readonly SessionMapNode[]; readonly edges: readonly SessionMapEdge[]; readonly generatedAt: number;
}


// ======================================= 3. 工作清单（Checklist）领域契约 =======================================

export type ChecklistStatusFilter = 'todo' | 'all' | 'done';
type ChecklistBlockAuthorRole = 'human' | 'ai';

export interface ChecklistBlock {
  readonly id: string; readonly type: string; readonly title: string; readonly author: string;
  readonly authorRole: ChecklistBlockAuthorRole; readonly content: string;
  readonly createdAt: number; readonly updatedAt: number;
}
export interface ChecklistItem {
  readonly id: string; readonly parentId: string | null; readonly title: string; readonly content: string;
  readonly tags: readonly string[]; readonly done: boolean; readonly sortOrder: number;
  readonly blocks: readonly ChecklistBlock[]; readonly createdAt: number; readonly updatedAt: number;
}
export interface FetchChecklistItemsInput {
  readonly status?: ChecklistStatusFilter; readonly tag?: string; readonly q?: string; readonly silent?: boolean;
}
export interface ChecklistItemsResponse {
  readonly ok: boolean; readonly count: number; readonly items: readonly ChecklistItem[];
}
export interface CreateChecklistItemInput {
  readonly title: string; readonly content?: string; readonly tags?: readonly string[]; readonly done?: boolean;
  readonly parentId?: string | null; readonly preserveSelection?: boolean; readonly openDetail?: boolean;
}
export interface UpdateChecklistItemInput {
  readonly id: string; readonly title?: string; readonly content?: string; readonly tags?: readonly string[];
  readonly done?: boolean; readonly parentId?: string | null; readonly sortOrder?: number;
}
export interface DeleteChecklistItemResult { readonly ok: boolean; readonly deleted: boolean; readonly id: string; }
export interface CreateChecklistBlockInput {
  readonly itemId: string; readonly type?: string; readonly title?: string;
  readonly author?: string; readonly authorRole?: ChecklistBlockAuthorRole; readonly content: string;
}
export interface CreateChecklistBlockResult {
  readonly ok: boolean; readonly item: ChecklistItem | undefined; readonly block: ChecklistBlock;
}
export interface UpdateChecklistBlockInput {
  readonly itemId: string; readonly blockId: string; readonly title?: string; readonly content?: string;
}
export interface UpdateChecklistBlockResult {
  readonly ok: boolean; readonly item: ChecklistItem | undefined; readonly block: ChecklistBlock | undefined;
}
export interface DeleteChecklistBlockInput { readonly itemId: string; readonly blockId: string; }
export interface DeleteChecklistBlockResult {
  readonly ok: boolean; readonly deleted: boolean; readonly item: ChecklistItem | undefined; readonly blockId: string;
}
export interface ChecklistTagCountItem { readonly tag: string; readonly count: number; }


// ======================================= 4. 聊天内嵌画布（ChatCanvas）领域契约 =======================================

export type ChatCanvasKind = 'mindmap' | 'flowchart' | 'causal';
export type FlowNodeKind = 'start' | 'decision' | 'step' | 'end';
export type CausalEdgePolarity = '+' | '-';

export interface MindmapNodeSpec {
  readonly id: string; readonly label: string; readonly depth: number;
  readonly branchIndex: number; readonly children: readonly MindmapNodeSpec[];
}
export interface FlowchartNodeSpec { readonly id: string; readonly label: string; readonly kind: FlowNodeKind; }
export interface FlowchartEdgeSpec {
  readonly from: string; readonly to: string; readonly label: string;
  readonly polarity?: CausalEdgePolarity;
}
export interface MindmapCanvasSpec {
  readonly type: 'mindmap'; readonly title: string; readonly root: MindmapNodeSpec;
}
export interface FlowchartCanvasSpec {
  readonly type: 'flowchart' | 'causal'; readonly title: string;
  readonly nodes: readonly FlowchartNodeSpec[]; readonly edges: readonly FlowchartEdgeSpec[];
}
export type ChatCanvasSpec = MindmapCanvasSpec | FlowchartCanvasSpec;
export type ChatCanvasParseResult =
  | { readonly ok: true; readonly spec: ChatCanvasSpec }
  | { readonly ok: false; readonly reason: string };

export interface NodeTextMeasureConfig {
  readonly fontSize: number; readonly lineHeight: number; readonly maxUnitsPerLine: number; readonly maxLines: number;
  readonly padX: number; readonly padY: number; readonly minWidth: number; readonly maxWidth: number;
}
export interface CanvasLayoutNode {
  readonly id: string; readonly label: string; readonly lines: readonly string[];
  readonly x: number; readonly y: number; readonly width: number; readonly height: number;
  readonly fontSize: number; readonly lineHeight: number;
  readonly variant: 'root' | 'branch' | 'sub' | 'leaf' | FlowNodeKind;
  readonly depth: number; readonly branchIndex: number;
}
export interface CanvasLayoutEdge {
  readonly id: string; readonly source: string; readonly target: string; readonly pathD: string;
  readonly startX: number; readonly startY: number; readonly endX: number; readonly endY: number;
  readonly hasArrow: boolean; readonly isBackEdge: boolean; readonly depth: number;
  readonly polarity?: CausalEdgePolarity;
  readonly label: string; readonly labelX: number; readonly labelY: number; readonly labelWidth: number;
}
export interface CanvasBounds { readonly width: number; readonly height: number; }
export interface ChatCanvasLayoutResult {
  readonly kind: ChatCanvasKind; readonly title: string; readonly nodes: readonly CanvasLayoutNode[];
  readonly edges: readonly CanvasLayoutEdge[]; readonly bounds: CanvasBounds;
  readonly nodeCount: number; readonly edgeCount: number;
}
