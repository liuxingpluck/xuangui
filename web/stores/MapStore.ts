/**
 * 积木 AI 机器人视图模式与画布坐标持久化工具（Zustand 5）。
 * 1. 核心职责：管理机器人主区域视图模式（chat/focus）与按作用域持久化的手动坐标工具函数。
 * 2. 调用方：机器人对话与聚焦画布、知识库圆点画布。
 */
import * as zustand from 'zustand';
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as canvas from '../shared/ChatCanvasParser.ts';
import * as commonUtils from '../utils/CommonUtils.ts';


// ======================================= 坐标存储与拖拽位置合并工具 =======================================

type ScopedCoordinates<T> = Readonly<Record<string, Readonly<Record<string, T>>>>;


/** 主卡使用 x/y，子叶使用 dx/dy。读取时校验两级键名、坐标结构和有限数值。 */
export function readScopedCoordinates<T>(input: {
  readonly storageKey: string;
  readonly axes: readonly [string, string];
  readonly build: (x: number, y: number) => T;
}): ScopedCoordinates<T> {
  const parsed = commonUtils.readStorageJsonObject({ key: input.storageKey });
  if (!parsed) return {};
  const out: Record<string, Record<string, T>> = {};
  for (const [scopeId, scopeMap] of Object.entries(parsed)) {
    const invalidScope = commonUtils.isReservedProtoKey({ key: scopeId })
      || !scopeMap || typeof scopeMap !== 'object' || Array.isArray(scopeMap);
    if (invalidScope) continue;
    const cleanScope: Record<string, T> = {};
    for (const [sid, rawPos] of Object.entries(scopeMap as Record<string, unknown>)) {
      const invalidPos = commonUtils.isReservedProtoKey({ key: sid })
        || !rawPos || typeof rawPos !== 'object' || Array.isArray(rawPos);
      if (invalidPos) continue;
      const point = rawPos as Record<string, unknown>;
      const x = point[input.axes[0]];
      const y = point[input.axes[1]];
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      cleanScope[sid] = input.build(Math.round(x), Math.round(y));
    }
    out[scopeId] = cleanScope;
  }
  return out;
}


/** 从本地存储还原主卡或知识图谱手动坐标。 */
export function loadScopedPositionsFromStorage(input: {
  readonly storageKey: string;
}): domainTypes.ScopedManualPositionsMap {
  return readScopedCoordinates({ ...input, axes: ['x', 'y'], build: (x, y) => ({ x, y }) });
}


/** 回写指定作用域内已取整的主卡位置或子叶偏移。 */
export function updateScopedPositionMap<T>(input: {
  readonly storageKey: string; readonly prevAll: ScopedCoordinates<T>;
  readonly scopeId: string; readonly sessionId: string; readonly position: T;
}): ScopedCoordinates<T> {
  if (
    commonUtils.isReservedProtoKey({ key: input.scopeId })
    || commonUtils.isReservedProtoKey({ key: input.sessionId })
  ) {
    return input.prevAll;
  }
  const nextScope = { ...input.prevAll[input.scopeId], [input.sessionId]: input.position };
  const nextAll = { ...input.prevAll, [input.scopeId]: nextScope };
  commonUtils.writeStorageJson({ key: input.storageKey, value: nextAll });
  return nextAll;
}

/** 清空指定作用域的全部手动覆盖坐标并回写持久化存储。 */
export function clearScopedPositionMap<T>(input: {
  readonly storageKey: string; readonly prevAll: ScopedCoordinates<T>; readonly scopeId: string;
}): ScopedCoordinates<T> {
  const nextAll = { ...input.prevAll };
  delete nextAll[input.scopeId];
  commonUtils.writeStorageJson({ key: input.storageKey, value: nextAll });
  return nextAll;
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


// ======================================= 机器人主区域视图状态契约与 Zustand 5 Store 实例 =======================================

/** 机器人视图状态切片契约。 */
export interface MapStoreState {
  readonly workspaceView: domainTypes.WorkspaceViewMode; /** 当前视图模式 */
  /** 切换视图和目标画布挂载之间，保留待展开的原始图表。 */
  readonly pendingDiagram?: { readonly botId: string; readonly diagram: canvas.ExtractedChatDiagram };
  /** 切换机器人主区域展示模式（聊天流 / 聚焦画布） */
  readonly setWorkspaceView: (input: { readonly view: domainTypes.WorkspaceViewMode }) => void;
}

/** 全局机器人视图模式 Zustand 5 Store 实例。 */
export const useMapStore = zustand.create<MapStoreState>((set, get) => ({
  workspaceView: 'chat',

  /** 切换机器人视图模式。 */
  setWorkspaceView(input): void {
    if (get().workspaceView !== input.view) set({ workspaceView: input.view, pendingDiagram: undefined });
  },
}));
