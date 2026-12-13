/**
 * 积木 AI 前端业务领域强类型契约集合（聚合会话地图/思考图、多工作区、工作清单与内嵌画布协议）。
 * 1. 核心职责：与后端 Map / Workspace / Checklist / ChatCanvas 协议保持严格字段对齐。
 * 2. 依赖关系：仅单向引用 `web/types/Types.ts`，供 `ApiClient`、`MapStore`、`WorkspaceStore`、`ChecklistStore` 及画布解析组件使用。
 */
import type * as types from './Types.ts';

//==========================================================
// 1. 会话地图与思考图 / 知识库领域契约
//==========================================================

/** 机器人工作区视图、地图筛选、思考节点与检查状态联合枚举。 */
export type WorkspaceViewMode = 'chat' | 'focus' | 'map';
export type SessionMapEdgeKind = 'fork' | 'sequence';
export type MapStateFilter = 'all' | 'running' | 'done' | 'stopped' | 'failed';
export type ThinkingNodeType = 'topic' | 'constraint' | 'execution' | 'knowledge' | 'tool';
export type ThinkingCheckStatus = 'used' | 'traversed' | 'followed' | 'waived' | 'pending';

/** 单条知识节点演进历史与会话副本快照记录。 */
export interface ThinkingNodeRevision {
  readonly version: number;          /** 版本递增序号 */
  readonly sessionId: string;        /** 触发该版本变更的 20 位会话编号 */
  readonly title: string;            /** 该版本标题快照 */
  readonly summary: string;          /** 该版本正文摘要快照 */
  readonly tags: readonly string[];  /** 该版本附带的标签列表 */
  readonly actor: string;            /** 变更操作方标识 */
  readonly atMs: number;             /** 变更落盘毫秒时间戳 */
}

/** 单条后端思考图 / 知识库节点记录。 */
export interface ThinkingNodeItem {
  readonly id: string;                              /** 思考/知识节点唯一编号 */
  readonly botId: string;                           /** 归属机器人 ID */
  readonly parentId: string;                        /** 父节点 ID（根节点为空串） */
  readonly nodeType: ThinkingNodeType;              /** 节点语义类别 */
  readonly category?: string;                       /** 可选自定义知识分类名称 */
  readonly sourceUrl?: string;                      /** 可选知识来源网址或引用路径 */
  readonly title: string;                           /** 节点标题 */
  readonly summary: string;                         /** 主题摘要、规则正文或工具说明 */
  readonly mandatory: boolean;                      /** 是否为强行检查约束节点 */
  readonly sortOrder: number;                       /** 同级展示排序权重 */
  readonly sessionIds: readonly string[];           /** 关联的 20 位会话编号列表 */
  readonly tags: readonly string[];                 /** Obsidian 语义标签列表 */
  readonly links: readonly string[];                /** 双向关联的其他知识节点 ID 列表 */
  readonly toolName: string;                        /** 绑定的工具目录名称 */
  readonly revisions: readonly ThinkingNodeRevision[]; /** 知识演进历史与会话副本列表 */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly updatedAt: number;                       /** 最近更新毫秒时间戳 */
}

/** 单条会话用法启发或强制约束遵守情况登记记录。 */
export interface ThinkingCheckItem {
  readonly id: string;                 /** 检查记录唯一编号 */
  readonly botId: string;              /** 归属机器人 ID */
  readonly nodeId: string;             /** 关联知识或约束节点 ID */
  readonly sessionId: string;          /** 关联 20 位会话编号 */
  readonly actor: string;              /** 登记执行方 */
  readonly status: ThinkingCheckStatus; /** 执行与使用状态 */
  readonly orderIndex: number;         /** 会话内使用顺序号 */
  readonly usageKind: string;          /** 使用类别说明标识 */
  readonly note: string;               /** 使用方法或未遵循原因说明 */
  readonly createdAt: number;          /** 创建毫秒时间戳 */
  readonly updatedAt: number;          /** 最近更新毫秒时间戳 */
}

/** 机器人思考图与知识库文档列表响应快照。 */
export interface ThinkingGraphSnapshot {
  readonly ok: boolean;                       /** 接口响应成功标记 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly nodes: readonly ThinkingNodeItem[]; /** 思考节点有序列表 */
  readonly checks: readonly ThinkingCheckItem[]; /** 强行约束检查登记记录列表 */
}
export interface KbDocsListResponse {
  readonly ok: boolean;                       /** 接口响应成功标记 */
  readonly count: number;                     /** 匹配返回的知识文档总数量 */
  readonly vaultRelDir: string;               /** 知识库 Vault 相对存储目录路径 */
  readonly categories: readonly string[];     /** 全量去重分类名称列表 */
  readonly tags: readonly string[];           /** 全量去重语义标签列表 */
  readonly items: readonly ThinkingNodeItem[]; /** 规整后的知识文档节点有序列表 */
}

/** 二维世界坐标点、画布视口与按作用域分组的手动节点坐标字典。 */
export interface MapPosition {
  readonly x: number; /** 画布世界横坐标（像素） */
  readonly y: number; /** 画布世界纵坐标（像素） */
}
export interface MapViewport {
  readonly x: number;     /** 视口 X 平移像素偏移 */
  readonly y: number;     /** 视口 Y 平移像素偏移 */
  readonly scale: number; /** 当前缩放倍率 */
}
export type ScopedManualPositionsMap = Readonly<Record<string, Readonly<Record<string, MapPosition>>>>;

/** 单个 20 位并发会话或思考图节点在画布中的快照数据。 */
export interface SessionMapNode {
  readonly id: string;                             /** 20 位时间有序会话编号 */
  readonly botId: string;                          /** 归属机器人 ID */
  readonly botName: string;                        /** 归属机器人展示名称 */
  readonly originBotId: string;                    /** 最初发起会话的来源机器人 ID */
  readonly currentBotId: string;                   /** 当前正在处理会话的机器人 ID */
  readonly handledBotIds: readonly string[];       /** 历史参与处理过的机器人 ID 列表 */
  readonly kind: string;                           /** 会话类型（front / work） */
  readonly state: types.SessionState;              /** 当前会话运行状态 */
  readonly steps: number;                          /** 累计模型推理步数 */
  readonly model: string;                          /** 当前或最近使用的模型标识 */
  readonly thinkingEffort?: types.ThinkingEffort;  /** 当前或最近使用的思考强度档位 */
  readonly createdAt: number;                      /** 会话创建毫秒时间戳 */
  readonly updatedAt: number;                      /** 会话最近更新毫秒时间戳 */
  readonly elapsedMs: number;                      /** 执行耗时毫秒数 */
  readonly promptPreview: string;                  /** 首条用户提问短预览 */
  readonly replyPreview: string;                   /** 最终回复短预览 */
  readonly messageCount: number;                   /** 会话消息总条数 */
  readonly toolCallCount: number;                  /** 工具调用总次数 */
  readonly forkFromSessionId: string | null;       /** 分叉或派生来源会话编号 */
  readonly parentSessionId?: string | null;        /** 可选直接父会话编号 */
  readonly title?: string;                         /** 会话简短展示标题 */
  readonly titleSource?: 'auto' | 'manual';        /** 会话标题来源 */
  readonly note?: string;                          /** 地图节点备注说明 */
  readonly struck?: boolean;                       /** 是否已划掉作废 */
  readonly struckReason?: string;                  /** 节点划掉作废原因说明 */
  readonly aiPosition?: MapPosition;               /** AI 决策模型指定坐标 */
  readonly archived?: boolean;                     /** 会话是否已归档隐藏 */
  readonly archivedAt?: number;                    /** 会话归档毫秒时间戳 */
  readonly concurrentGroup: string;                /** 并发波次分组标识 */
  readonly graphRole?: 'session' | ThinkingNodeType; /** 卡片角色 */
  readonly mandatory?: boolean;                    /** 是否为强行检查约束规则节点 */
  readonly linkedSessionIds?: readonly string[];   /** 思考节点关联的会话 ID 列表 */
  readonly checkStats?: {
    readonly followed: number; /** 已遵循次数 */
    readonly waived: number;   /** 说明原因豁免次数 */
    readonly pending: number;  /** 待检查次数 */
  };
}

/** 会话地图连线与完整图谱快照。 */
export interface SessionMapEdge {
  readonly id: string;              /** 边唯一标识符 */
  readonly source: string;          /** 起点会话编号 */
  readonly target: string;          /** 终点会话编号 */
  readonly kind: SessionMapEdgeKind; /** 连线类别 */
}
export interface SessionMapSnapshot {
  readonly ok: boolean;                      /** 接口响应成功标记 */
  readonly botId: string;                    /** 筛选的机器人 ID */
  readonly count: number;                    /** 节点总数量 */
  readonly archivedCount?: number;           /** 已归档隐藏会话总数量 */
  readonly nodes: readonly SessionMapNode[]; /** 按时间排序的会话节点列表 */
  readonly edges: readonly SessionMapEdge[]; /** 图谱边集合 */
  readonly generatedAt: number;              /** 服务端快照生成毫秒时间戳 */
}

//==========================================================
// 2. 多工作区（Workspaces）领域契约
//==========================================================

/** 工作区摘要、文件条目、新建与发起/分叉会话契约。 */
export interface WorkspaceSummary {
  readonly id: string;           /** 工作区安全短标识 */
  readonly name: string;         /** 工作区中文显示名 */
  readonly rootRelPath: string;  /** 相对工作区总根的安全相对路径 */
  readonly description: string;  /** 工作区用途中文描述 */
  readonly defaultBotId: string; /** 默认关联机器人 ID */
  readonly sessionCount: number; /** 关联会话总数量 */
  readonly runningCount: number; /** 当前运行中会话数量 */
  readonly lastActiveAt: number; /** 最近活跃会话毫秒时间戳 */
  readonly createdAt: number;    /** 工作区创建毫秒时间戳 */
  readonly updatedAt: number;    /** 工作区最近更新毫秒时间戳 */
}
export interface WorkspaceFileEntry {
  readonly name: string;          /** 文件或目录基名称 */
  readonly relPath: string;       /** 相对工作区根的正斜杠路径 */
  readonly kind: 'dir' | 'file';  /** 目录或文件类别 */
  readonly size: number;          /** 文件字节大小 */
  readonly updatedAt: number;     /** 最近修改毫秒时间戳 */
}
export interface WorkspaceFilesResult {
  readonly ok: boolean;                          /** 请求成功标记 */
  readonly workspaceId: string;                  /** 目标工作区 ID */
  readonly path: string;                         /** 当前所在相对路径 */
  readonly entries: readonly WorkspaceFileEntry[]; /** 文件与目录条目列表 */
  readonly truncated: boolean;                   /** 是否达到单次展示条数上限 */
}
export interface CreateWorkspaceInput {
  readonly id: string;           /** 工作区安全短标识 */
  readonly name?: string;        /** 可选中文显示名 */
  readonly description?: string; /** 可选工作区说明 */
  readonly defaultBotId?: string; /** 可选默认关联机器人 ID */
}
export interface StartWorkspaceSessionInput {
  readonly workspaceId: string;                   /** 目标工作区 ID */
  readonly text: string;                          /** 首条指令正文 */
  readonly botId?: string;                        /** 可选指定机器人 ID */
  readonly model?: string;                        /** 可选指定模型标识 */
  readonly thinkingEffort?: types.ThinkingEffort; /** 可选指定思考强度档位 */
  readonly kind?: 'front' | 'work';               /** 会话类型 */
  readonly forkFromSessionId?: string;            /** 可选分叉来源 20 位会话编号 */
}
export interface WorkspaceSessionStartResult {
  readonly ok: boolean;                           /** 受理成功标记 */
  readonly accepted: boolean;                     /** 异步启动标记 */
  readonly workspaceId: string;                   /** 所属工作区 ID */
  readonly sessionId: string;                     /** 新创建 20 位会话编号 */
  readonly kind: string;                          /** 会话类型标识 */
  readonly botId: string;                         /** 解析后的执行机器人 ID */
  readonly botName: string;                       /** 执行机器人展示名称 */
  readonly model: string;                         /** 生效模型标识 */
  readonly thinkingEffort?: types.ThinkingEffort; /** 生效思考强度档位 */
  readonly forkFromSessionId?: string;            /** 分叉来源会话编号 */
  readonly state: types.SessionState;             /** 会话运行状态 */
  readonly createdAt: number;                     /** 会话创建毫秒时间戳 */
}
export interface WorkspaceSessionMapSnapshot {
  readonly ok: boolean;                      /** 请求成功标记 */
  readonly workspaceId: string;              /** 所属工作区 ID */
  readonly count: number;                    /** 节点总数量 */
  readonly archivedCount?: number;           /** 已归档隐藏会话总数量 */
  readonly nodes: readonly SessionMapNode[]; /** 会话节点列表 */
  readonly edges: readonly SessionMapEdge[]; /** 分叉与主干边集合 */
  readonly generatedAt: number;              /** 快照生成毫秒时间戳 */
}

//==========================================================
// 3. 工作清单（Checklist）领域契约
//==========================================================

export type ChecklistStatusFilter = 'todo' | 'all' | 'done';
export type ChecklistBlockAuthorRole = 'human' | 'ai';

/** 单条任务进展记录块与任务卡片数据结构。 */
export interface ChecklistBlock {
  readonly id: string;                          /** 记录块全局唯一标识 */
  readonly type: string;                        /** 记录块内容类型标识 */
  readonly title: string;                       /** 可选记录块小标题 */
  readonly author: string;                      /** 署名作者名称 */
  readonly authorRole: ChecklistBlockAuthorRole; /** 署名作者角色类型 */
  readonly content: string;                     /** 记录块 Markdown 正文内容 */
  readonly createdAt: number;                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                   /** 最近更新毫秒时间戳 */
}
export interface ChecklistItem {
  readonly id: string;                        /** 任务条目唯一标识 */
  readonly parentId: string | null;           /** 可选父任务唯一标识 */
  readonly title: string;                     /** 任务简明标题 */
  readonly content: string;                   /** 任务 Markdown 详细说明正文 */
  readonly tags: readonly string[];           /** 任务标签数组 */
  readonly done: boolean;                     /** 任务是否已完成勾选状态 */
  readonly sortOrder: number;                 /** 列表展示排序权重数值 */
  readonly blocks: readonly ChecklistBlock[]; /** 任务下按顺序排列的全部进展记录块 */
  readonly createdAt: number;                 /** 创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 最近更新毫秒时间戳 */
}

/** 工作清单查询与 CRUD 请求/响应契约。 */
export interface FetchChecklistItemsInput {
  readonly status?: ChecklistStatusFilter; /** 可选按完成状态过滤 */
  readonly tag?: string;                   /** 可选按单个标签名过滤 */
  readonly q?: string;                     /** 可选按关键词模糊过滤 */
  readonly silent?: boolean;               /** 是否静默本次前端 HTTP 日志 */
}
export interface ChecklistItemsResponse {
  readonly ok: boolean;                      /** 接口请求是否成功 */
  readonly count: number;                    /** 返回任务条目总数量 */
  readonly items: readonly ChecklistItem[];  /** 规范化后的任务条目只读数组 */
}
export interface CreateChecklistItemInput {
  readonly title: string;              /** 新建任务的标题 */
  readonly content?: string;           /** 可选任务初始 Markdown 正文 */
  readonly tags?: readonly string[];   /** 可选初始标签数组 */
  readonly done?: boolean;             /** 可选初始完成状态 */
  readonly parentId?: string | null;   /** 可选父任务编号 */
  readonly preserveSelection?: boolean; /** 创建后是否保持当前详情选中项 */
  readonly openDetail?: boolean;       /** 移动端创建后是否立即跳入详情页 */
}
export interface UpdateChecklistItemInput {
  readonly id: string;               /** 目标任务唯一标识 */
  readonly title?: string;           /** 可选更新后的任务标题 */
  readonly content?: string;         /** 可选更新后的 Markdown 正文 */
  readonly tags?: readonly string[]; /** 可选全量替换后的标签列表 */
  readonly done?: boolean;           /** 可选切换后的完成勾选状态 */
  readonly parentId?: string | null; /** 可选调整后的父任务编号 */
  readonly sortOrder?: number;       /** 可选调整后的排序权重值 */
}
export interface DeleteChecklistItemResult {
  readonly ok: boolean;      /** 接口请求是否成功 */
  readonly deleted: boolean; /** 目标任务是否已被删除 */
  readonly id: string;       /** 已删除任务的唯一标识 */
}
export interface CreateChecklistBlockInput {
  readonly itemId: string;                       /** 所属目标任务唯一标识 */
  readonly type?: string;                        /** 记录块内容类型 */
  readonly title?: string;                       /** 可选记录块小标题 */
  readonly author?: string;                      /** 署名作者名称 */
  readonly authorRole?: ChecklistBlockAuthorRole; /** 署名作者身份角色 */
  readonly content: string;                      /** 记录块 Markdown 正文内容 */
}
export interface CreateChecklistBlockResult {
  readonly ok: boolean;                    /** 接口请求是否成功 */
  readonly item: ChecklistItem | undefined; /** 追加完成后的最新完整任务对象 */
  readonly block: ChecklistBlock;          /** 新建成功的进展记录块对象 */
}
export interface UpdateChecklistBlockInput {
  readonly itemId: string;  /** 所属目标任务唯一标识 */
  readonly blockId: string; /** 待修改记录块唯一标识 */
  readonly title?: string;  /** 可选更新后的小标题 */
  readonly content?: string; /** 可选更新后的正文 */
}
export interface UpdateChecklistBlockResult {
  readonly ok: boolean;                      /** 接口请求是否成功 */
  readonly item: ChecklistItem | undefined;  /** 更新后的完整任务对象 */
  readonly block: ChecklistBlock | undefined; /** 更新后的单个记录块对象 */
}
export interface DeleteChecklistBlockInput {
  readonly itemId: string;  /** 所属目标任务唯一标识 */
  readonly blockId: string; /** 待删除记录块唯一标识 */
}
export interface DeleteChecklistBlockResult {
  readonly ok: boolean;                    /** 接口请求是否成功 */
  readonly deleted: boolean;               /** 记录块是否确认已删除 */
  readonly item: ChecklistItem | undefined; /** 删除后的最新完整任务对象 */
  readonly blockId: string;                /** 已删除记录块的唯一标识 */
}
export interface ChecklistTagCountItem {
  readonly tag: string;  /** 归一化后的纯标签名称 */
  readonly count: number; /** 持有该标签的任务条数 */
}

//==========================================================
// 4. 聊天内嵌画布（ChatCanvas）领域契约
//==========================================================

export type ChatCanvasKind = 'mindmap' | 'flowchart';
export type FlowNodeKind = 'start' | 'decision' | 'step' | 'end';

export interface MindmapNodeSpec {
  readonly id: string;                        /** 自动生成的唯一节点标识 */
  readonly label: string;                     /** 节点展示文案 */
  readonly depth: number;                     /** 当前节点所属层级深度 */
  readonly branchIndex: number;               /** 归属一级分支索引 */
  readonly children: readonly MindmapNodeSpec[]; /** 子节点数组 */
}
export interface FlowchartNodeSpec {
  readonly id: string;        /** 节点唯一标识 */
  readonly label: string;     /** 节点展示文案 */
  readonly kind: FlowNodeKind; /** 节点视觉语义类别 */
}
export interface FlowchartEdgeSpec {
  readonly from: string;  /** 起点节点 ID */
  readonly to: string;    /** 终点节点 ID */
  readonly label: string; /** 可选连线条件或流转标签 */
}
export interface MindmapCanvasSpec {
  readonly type: 'mindmap';     /** 画布图形类型固定为 mindmap */
  readonly title: string;       /** 画布顶栏展示标题 */
  readonly root: MindmapNodeSpec; /** 思维导图中心根节点树 */
}
export interface FlowchartCanvasSpec {
  readonly type: 'flowchart';               /** 画布图形类型固定为 flowchart */
  readonly title: string;                   /** 画布顶栏展示标题 */
  readonly nodes: readonly FlowchartNodeSpec[]; /** 流程图全部节点定义列表 */
  readonly edges: readonly FlowchartEdgeSpec[]; /** 流程图全部有向连线定义列表 */
}
export type ChatCanvasSpec = MindmapCanvasSpec | FlowchartCanvasSpec;
export type ChatCanvasParseResult =
  | { readonly ok: true; readonly spec: ChatCanvasSpec }
  | { readonly ok: false; readonly reason: string };

export interface NodeTextMeasureConfig {
  readonly fontSize: number;        /** 文字字号（像素） */
  readonly lineHeight: number;      /** 单行行高（像素） */
  readonly maxUnitsPerLine: number; /** 每行最大视觉字符单位数 */
  readonly maxLines: number;        /** 允许折行的最大行数 */
  readonly padX: number;            /** 左右单侧水平内边距 */
  readonly padY: number;            /** 上下单侧垂直内边距 */
  readonly minWidth: number;        /** 节点最小宽度 */
  readonly maxWidth: number;        /** 节点最大宽度 */
}
export interface CanvasLayoutNode {
  readonly id: string;                                         /** 节点唯一标识 */
  readonly label: string;                                      /** 节点完整原始文案 */
  readonly lines: readonly string[];                           /** 折行后的多行文本数组 */
  readonly x: number;                                          /** 节点包围盒左上角横坐标 */
  readonly y: number;                                          /** 节点包围盒左上角纵坐标 */
  readonly width: number;                                      /** 节点包围盒像素宽度 */
  readonly height: number;                                     /** 节点包围盒像素高度 */
  readonly fontSize: number;                                   /** 节点文字字号 */
  readonly lineHeight: number;                                 /** 节点单行行高 */
  readonly variant: 'root' | 'branch' | 'sub' | 'leaf' | FlowNodeKind; /** 节点视觉变体标识 */
  readonly depth: number;                                      /** 节点所属深度 */
  readonly branchIndex: number;                                /** 思维导图一级分支序号 */
}
export interface CanvasLayoutEdge {
  readonly id: string;          /** 连线唯一渲染键 */
  readonly source: string;      /** 起点节点 ID */
  readonly target: string;      /** 终点节点 ID */
  readonly pathD: string;       /** SVG path 的 d 路径描述字符串 */
  readonly startX: number;      /** 起点锚点世界横坐标 */
  readonly startY: number;      /** 起点锚点世界纵坐标 */
  readonly endX: number;        /** 终点锚点世界横坐标 */
  readonly endY: number;        /** 终点锚点世界纵坐标 */
  readonly hasArrow: boolean;   /** 是否在终点绘制有向箭头标记 */
  readonly isBackEdge: boolean; /** 是否属于向上折返的回边连线 */
  readonly depth: number;       /** 连线所属层级深度 */
  readonly label: string;       /** 连线中点标签文案 */
  readonly labelX: number;      /** 标签徽章中心世界横坐标 */
  readonly labelY: number;      /** 标签徽章中心世界纵坐标 */
  readonly labelWidth: number;  /** 标签徽章估算像素宽度 */
}
export interface CanvasBounds {
  readonly width: number;  /** 整体包围盒像素宽度 */
  readonly height: number; /** 整体包围盒像素高度 */
}
export interface ChatCanvasLayoutResult {
  readonly kind: ChatCanvasKind;          /** 画布图形类型 */
  readonly title: string;                 /** 画布展示标题 */
  readonly nodes: readonly CanvasLayoutNode[]; /** 全部已定坐标的节点列表 */
  readonly edges: readonly CanvasLayoutEdge[]; /** 全部已定路径的连线列表 */
  readonly bounds: CanvasBounds;          /** 完整包围盒尺寸 */
  readonly nodeCount: number;             /** 节点总数统计 */
  readonly edgeCount: number;             /** 连线总数统计 */
}
export interface CanvasViewportState {
  readonly x: number;     /** 视口内容水平偏移像素 */
  readonly y: number;     /** 视口内容垂直偏移像素 */
  readonly scale: number; /** 当前缩放倍率 */
}
