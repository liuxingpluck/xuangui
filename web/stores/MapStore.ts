/**
 * 积木 AI 机器人会话地图全局状态切片（Zustand 5）。
 * 1. 核心职责：管理机器人视图模式（chat/focus/map）、会话图谱快照、按作用域持久化的手动坐标、画布视口与筛选条件。
 * 2. 实时合流：提供 `mergeSnapshotWithLiveTurns` 将 `ChatStore.runningTurns` 无延迟叠加至静态图谱快照。
 * 3. 调用方：机器人对话与地图工作台、地图缩放控件及 `ChatStore.switchActiveBot`。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as botStoreMod from './BotStore.ts';

//==========================================================
// 坐标存储常量、缩放边界与位置/实时节点合并工具
//==========================================================

/** 机器人会话地图手动拖拽坐标的 localStorage 键名。 */
const BOT_MAP_POSITIONS_KEY = 'jimubots.session-map.positions.v1';

/** 二维画布允许的最小与最大缩放倍率。 */
export const MAP_MIN_SCALE = 0.15;
export const MAP_MAX_SCALE = 1.8;

/** 从 localStorage 安全恢复按 scopeId 分组的手动节点坐标表（防原型链污染）。 */
export function loadScopedPositionsFromStorage(input: {
  readonly storageKey: string;
}): domainTypes.ScopedManualPositionsMap {
  const parsed = commonUtils.readStorageJsonObject({ key: input.storageKey });
  if (!parsed) return {};
  const out: Record<string, Record<string, domainTypes.MapPosition>> = {};
  for (const [scopeId, scopeMap] of Object.entries(parsed)) {
    const invalidScope = commonUtils.isReservedProtoKey({ key: scopeId })
      || !scopeMap || typeof scopeMap !== 'object' || Array.isArray(scopeMap);
    if (invalidScope) continue;
    const cleanScope: Record<string, domainTypes.MapPosition> = {};
    for (const [sid, rawPos] of Object.entries(scopeMap as Record<string, unknown>)) {
      const invalidPos = commonUtils.isReservedProtoKey({ key: sid })
        || !rawPos || typeof rawPos !== 'object' || Array.isArray(rawPos);
      if (invalidPos) continue;
      const p = rawPos as { readonly x?: unknown; readonly y?: unknown };
      if (typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        cleanScope[sid] = { x: Math.round(p.x), y: Math.round(p.y) };
      }
    }
    out[scopeId] = cleanScope;
  }
  return out;
}

/** 更新并持久化单个作用域下指定节点的手动覆盖坐标。 */
export function updateScopedPositionMap(input: {
  readonly storageKey: string; readonly prevAll: domainTypes.ScopedManualPositionsMap;
  readonly scopeId: string; readonly sessionId: string; readonly position: domainTypes.MapPosition;
}): domainTypes.ScopedManualPositionsMap {
  if (
    commonUtils.isReservedProtoKey({ key: input.scopeId })
    || commonUtils.isReservedProtoKey({ key: input.sessionId })
  ) {
    return input.prevAll;
  }
  const nextScope: Record<string, domainTypes.MapPosition> = {
    ...(input.prevAll[input.scopeId] ?? {}),
    [input.sessionId]: { x: Math.round(input.position.x), y: Math.round(input.position.y) },
  };
  const nextAll: domainTypes.ScopedManualPositionsMap = { ...input.prevAll, [input.scopeId]: nextScope };
  commonUtils.writeStorageJson({ key: input.storageKey, value: nextAll });
  return nextAll;
}

/** 清空指定作用域的全部手动覆盖坐标并回写持久化存储。 */
export function clearScopedPositionMap(input: {
  readonly storageKey: string; readonly prevAll: domainTypes.ScopedManualPositionsMap; readonly scopeId: string;
}): domainTypes.ScopedManualPositionsMap {
  const nextAll: Record<string, Readonly<Record<string, domainTypes.MapPosition>>> = {};
  for (const [k, v] of Object.entries(input.prevAll)) {
    if (k !== input.scopeId) nextAll[k] = v;
  }
  commonUtils.writeStorageJson({ key: input.storageKey, value: nextAll });
  return nextAll;
}

/** 以锚点像素坐标为中心计算缩放后的新视口状态。 */
export function computeZoomedViewport(input: {
  readonly prev: domainTypes.MapViewport; readonly nextScale: number;
  readonly anchorX: number; readonly anchorY: number;
}): domainTypes.MapViewport | undefined {
  const clamped = Math.max(MAP_MIN_SCALE, Math.min(MAP_MAX_SCALE, Number(input.nextScale.toFixed(3))));
  if (clamped === input.prev.scale) return undefined;
  const worldX = (input.anchorX - input.prev.x) / input.prev.scale;
  const worldY = (input.anchorY - input.prev.y) / input.prev.scale;
  return {
    x: Math.round(input.anchorX - worldX * clamped),
    y: Math.round(input.anchorY - worldY * clamped), scale: clamped,
  };
}

/** 合并持久化的手动坐标与拖拽中的临时坐标覆盖。 */
export function mergeManualAndDragPositions(input: {
  readonly manualPositionsByScope: domainTypes.ScopedManualPositionsMap;
  readonly scopeId: string;
  readonly dragOverride: { readonly sessionId: string; readonly position: domainTypes.MapPosition } | null;
}): Readonly<Record<string, domainTypes.MapPosition>> {
  const out: Record<string, domainTypes.MapPosition> = { ...(input.manualPositionsByScope[input.scopeId] ?? {}) };
  if (input.dragOverride) out[input.dragOverride.sessionId] = input.dragOverride.position;
  return out;
}

/** 将 ChatStore 实时 runningTurns 并发状态无延迟合并进机器人会话地图快照节点。 */
export function mergeSnapshotWithLiveTurns(input: {
  readonly snapshot: domainTypes.SessionMapSnapshot | undefined;
  readonly botId: string;
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
}): readonly domainTypes.SessionMapNode[] {
  const baseNodes = input.snapshot?.nodes ?? [];
  const liveById = new Map<string, types.RunningTurnMeta>();
  for (const turn of Object.values(input.runningTurns)) {
    if (turn.botId === input.botId) liveById.set(turn.sessionId, turn);
  }
  if (liveById.size === 0) return baseNodes;
  const nowMs = Date.now();
  const seen = new Set<string>();
  const merged: domainTypes.SessionMapNode[] = baseNodes.map((node) => {
    seen.add(node.id);
    const live = liveById.get(node.id);
    if (!live) return node;
    const nextReply = live.liveReplyPreview.trim().slice(0, 200) || node.replyPreview;
    return {
      ...node, state: live.state, steps: Math.max(node.steps, live.steps), replyPreview: nextReply,
      elapsedMs: Math.max(node.elapsedMs, Math.max(0, nowMs - live.startedAt)),
      updatedAt: Math.max(node.updatedAt, nowMs),
    };
  });
  let latestGroup = 'wave-1';
  const lastNode = merged[merged.length - 1];
  if (lastNode) {
    if (nowMs - lastNode.createdAt <= 15_000) latestGroup = lastNode.concurrentGroup;
    else latestGroup = `wave-live-${String(lastNode.createdAt)}`;
  }
  for (const live of liveById.values()) {
    if (seen.has(live.sessionId)) continue;
    merged.push({
      id: live.sessionId, botId: live.botId, botName: live.botName,
      originBotId: live.originBotId?.trim() || live.botId, currentBotId: live.currentBotId?.trim() || live.botId,
      handledBotIds: live.handledBotIds?.length ? live.handledBotIds : [live.botId],
      kind: live.kind?.trim() || 'front', state: live.state, steps: live.steps, model: live.model ?? '',
      createdAt: live.startedAt, updatedAt: nowMs, elapsedMs: Math.max(0, nowMs - live.startedAt),
      promptPreview: live.promptText.trim().slice(0, 160), replyPreview: live.liveReplyPreview.trim().slice(0, 200),
      messageCount: 1, toolCallCount: 0, forkFromSessionId: null, concurrentGroup: latestGroup,
    });
  }
  return merged;
}

//==========================================================
// 会话地图状态契约与 Zustand 5 Store 实例
//==========================================================

/** 会话地图状态切片契约。 */
export interface MapStoreState {
  readonly workspaceView: domainTypes.WorkspaceViewMode;               /** 当前视图模式 */
  readonly snapshot: domainTypes.SessionMapSnapshot | undefined;       /** 会话地图快照 */
  readonly loadingMap: boolean;                                        /** 是否正在拉取图谱快照 */
  readonly mapError: string;                                           /** 拉取地图失败提示 */
  readonly viewport: domainTypes.MapViewport;                          /** 二维画布视口 */
  readonly viewportInitializedScopeId: string;                         /** 已完成首屏镜头适配的作用域 ID */
  readonly selectedNodeId: string;                                     /** 当前选中的会话 ID */
  readonly stateFilter: domainTypes.MapStateFilter;                    /** 节点状态筛选条件 */
  readonly searchKeyword: string;                                      /** 关键词过滤文本 */
  readonly manualPositionsByScope: domainTypes.ScopedManualPositionsMap; /** 手动拖拽节点坐标字典 */
  /** 切换机器人主区域展示模式（聊天流 / 会话地图） */
  readonly setWorkspaceView: (input: { readonly view: domainTypes.WorkspaceViewMode }) => void;
  /** 拉取指定机器人的会话地图拓扑快照 */
  readonly loadMapSnapshot: (input: { readonly botId: string; readonly silent?: boolean }) => Promise<void>;
  /** 更新二维画布当前平移坐标与缩放比例 */
  readonly setViewport: (input: { readonly viewport: domainTypes.MapViewport }) => void;
  /** 记录已完成首屏自动居中的作用域 ID */
  readonly markViewportInitialized: (input: { readonly scopeId: string }) => void;
  /** 以指定屏幕锚点为中心平滑缩放画布视口 */
  readonly zoomAtPoint: (input: {
    readonly nextScale: number; readonly anchorX: number; readonly anchorY: number;
  }) => void;
  /** 选中指定会话节点以高亮详情 */
  readonly selectNode: (input: { readonly sessionId: string }) => void;
  /** 切换机器人时清空旧会话地图快照与选中态 */
  readonly clearForBotSwitch: () => void;
  /** 设置会话节点运行状态筛选条件 */
  readonly setStateFilter: (input: { readonly filter: domainTypes.MapStateFilter }) => void;
  /** 设置会话地图关键词过滤文本 */
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  /** 记录并持久化用户手动拖拽后的节点坐标 */
  readonly setNodeManualPosition: (input: {
    readonly scopeId: string; readonly sessionId: string; readonly position: domainTypes.MapPosition;
  }) => void;
  /** 重置指定作用域内全部手动拖拽坐标以恢复自动排版 */
  readonly resetManualPositions: (input: { readonly scopeId: string }) => void;
}

/** 防乱序递增请求序号与按 botId 计数的在途地图请求表。 */
let mapRequestSeq = 0;
const inFlightByBot = new Map<string, number>();

/** 全局机器人会话地图 Zustand 5 Store 实例。 */
export const useMapStore = zustand.create<MapStoreState>((set, get) => ({
  workspaceView: 'chat', snapshot: undefined, loadingMap: false, mapError: '', viewport: { x: 0, y: 0, scale: 1 },
  viewportInitializedScopeId: '', selectedNodeId: '', stateFilter: 'all', searchKeyword: '',
  manualPositionsByScope: loadScopedPositionsFromStorage({ storageKey: BOT_MAP_POSITIONS_KEY }),

  /** 切换机器人视图模式。 */
  setWorkspaceView(input): void { if (get().workspaceView !== input.view) set({ workspaceView: input.view }); },

  /** 按机器人拉取会话地图快照（支持在途去重与过期响应丢弃）。 */
  async loadMapSnapshot(input): Promise<void> {
    // 1. 静默后台标签页与重复在途请求守卫
    const botId = input.botId.trim();
    const silent = input.silent === true;
    if (!botId || (silent && typeof document !== 'undefined' && document.hidden)) return;
    const existing = inFlightByBot.get(botId) ?? 0;
    if (silent && existing > 0) return;


    // 2. 登记在途计数并发起会话地图快照请求，按请求序号防过期覆盖
    const mySeq = ++mapRequestSeq;
    inFlightByBot.set(botId, existing + 1);
    if (!silent) set({ loadingMap: true, mapError: '' });
    try {
      const data = await apiClient.fetchSessionMap({ botId, limit: 120, includeArchived: true, silent });
      if (mySeq !== mapRequestSeq) return;
      const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
      if (activeBotId && activeBotId !== botId) { set({ loadingMap: false }); return; }
      set({ snapshot: data, loadingMap: false, mapError: '' });
    } catch (err: unknown) {
      if (mySeq !== mapRequestSeq) return;
      const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
      if (activeBotId && activeBotId !== botId) { set({ loadingMap: false }); return; }
      set({ loadingMap: false, mapError: commonUtils.extractErrorMessage({ err, fallback: '拉取会话地图失败' }) });
    } finally {
      const cur = inFlightByBot.get(botId) ?? 0;
      if (cur > 1) inFlightByBot.set(botId, cur - 1);
      else inFlightByBot.delete(botId);
    }
  },

  /** 视口、选中、筛选与坐标持久化基础动作。 */
  setViewport(input): void { set({ viewport: input.viewport }); },
  markViewportInitialized(input): void { set({ viewportInitializedScopeId: input.scopeId }); },
  zoomAtPoint(input): void {
    const next = computeZoomedViewport({
      prev: get().viewport, nextScale: input.nextScale, anchorX: input.anchorX, anchorY: input.anchorY,
    });
    if (next) set({ viewport: next });
  },
  selectNode(input): void { set({ selectedNodeId: input.sessionId.trim() }); },
  clearForBotSwitch(): void {
    mapRequestSeq += 1;
    inFlightByBot.clear();
    set({ snapshot: undefined, loadingMap: false, mapError: '', viewportInitializedScopeId: '', selectedNodeId: '' });
  },
  setStateFilter(input): void { set({ stateFilter: input.filter }); },
  setSearchKeyword(input): void { set({ searchKeyword: input.keyword }); },
  setNodeManualPosition(input): void {
    set({
      manualPositionsByScope: updateScopedPositionMap({
        storageKey: BOT_MAP_POSITIONS_KEY, prevAll: get().manualPositionsByScope,
        scopeId: input.scopeId, sessionId: input.sessionId, position: input.position,
      }),
    });
  },
  resetManualPositions(input): void {
    set({
      manualPositionsByScope: clearScopedPositionMap({
        storageKey: BOT_MAP_POSITIONS_KEY, prevAll: get().manualPositionsByScope, scopeId: input.scopeId,
      }),
      viewportInitializedScopeId: '',
    });
  },
}));
