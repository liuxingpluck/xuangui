/**
 * 积木 AI 独立共享执行轨迹抽屉状态切片（Zustand 5）。
 * 1. 归属边界：服务于工作区与会话轨迹抽屉，管理分栏开关、目标 20 位会话、日志行、结构化树步骤与宽表放大态。
 * 2. 手动刷新与轮询共享状态、日志请求，切换会话后旧请求失效；没有变更时保留原数据。
 * 3. 调用方：`SessionLogDrawer.tsx`、`UiStore.ts`（切离工作区自动收起）及工作区详情视图。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';


// ======================================= 状态契约与在途请求去重集合 =======================================

interface SessionLogStoreState {
  readonly open: boolean; readonly targetSessionId: string; readonly sessionModel: string;
  readonly targetRunning: boolean; readonly viewMode: types.SessionLogViewMode;
  readonly lines: readonly string[]; readonly treeSteps: readonly types.StructuredTraceStep[];
  readonly loading: boolean; readonly error: string; readonly expanded: boolean;
  readonly openSessionLog: (input: {
    readonly sessionId: string; readonly viewMode?: types.SessionLogViewMode;
    readonly model?: string; readonly isRunning?: boolean;
  }) => Promise<void>;
  readonly setViewMode: (input: { readonly viewMode: types.SessionLogViewMode }) => void;
  readonly toggleExpanded: () => void;
  readonly setExpanded: (input: { readonly expanded: boolean }) => void;
  readonly refreshSessionLog: (input?: { readonly silent?: boolean }) => Promise<void>;
  readonly syncSessionStatus: (
    input: { readonly sessionId: string; readonly isRunning: boolean; readonly model?: string },
  ) => void;
  readonly closeSessionLog: () => void;
}

const pendingReads = new Map<string, Promise<void>>();
let generation = 0;


/** 同一个面板内的同类请求共享完成信号；旧操作结束时不能清掉新面板的请求。 */
function readOnce(key: string, read: () => Promise<void>): Promise<void> {
  const existing = pendingReads.get(key);
  if (existing) return existing;
  const request = read().finally(() => {
    if (pendingReads.get(key) === request) pendingReads.delete(key);
  });
  pendingReads.set(key, request);
  return request;
}


// ======================================= 执行轨迹抽屉 Zustand 5 Store 实例 =======================================

/** 独立共享执行轨迹抽屉 Zustand 5 Store 实例。 */
export const useSessionLogStore = zustand.create<SessionLogStoreState>((set, get) => {
  const reconcileRunning = async (cleanId: string): Promise<void> => {
    const version = generation;
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId: cleanId, silent: true });
      if (generation !== version || !get().targetRunning || get().targetSessionId !== cleanId) return;
      const isRunningNow = detail.state === 'running';
      const nextModel = detail.model.trim() || get().sessionModel;
      if (get().targetRunning !== isRunningNow || get().sessionModel !== nextModel) {
        set({ targetRunning: isRunningNow, sessionModel: nextModel });
      }
    } catch { /* 忽略静默核实异常 */ }
  };

  const readLog = async (cleanId: string, silent: boolean): Promise<void> => {
    const version = generation;
    const mode = get().viewMode;
    const current = (): boolean => version === generation && get().targetSessionId === cleanId
      && get().viewMode === mode && get().open;
    try {
      const res = await apiClient.fetchSessionLog({ sessionId: cleanId, silent, rawOnly: mode === 'raw' });
      if (!current()) return;
      const nextSteps: readonly types.StructuredTraceStep[] = res.treeSteps ?? [];
      const prevLines = get().lines;
      const prevSteps = get().treeSteps;
      const sameLen = prevLines.length === res.lines.length && prevSteps.length === nextSteps.length;
      if (sameLen && prevLines.every((line, i) => line === res.lines[i])
        && JSON.stringify(prevSteps) === JSON.stringify(nextSteps)) {
        if (get().loading || get().error) set({ loading: false, error: '' });
        return;
      }
      set({ lines: res.lines, treeSteps: nextSteps, loading: false, error: '' });
    } catch (err: unknown) {
      if (!current()) return;
      set({ loading: false, error: commonUtils.extractErrorMessage({ err, fallback: '加载会话执行轨迹失败' }) });
    }
  };

  const fetchAndApply = async (cleanId: string, silent: boolean): Promise<void> => {
    const mode = get().viewMode;
    if (mode === 'readable') {
      if (get().loading || get().error) set({ loading: false, error: '' });
      return;
    }
    const version = generation;
    const key = `${version}/${cleanId}/${mode}`;
    await readOnce(key, async () => {
      const wasRunning = get().targetRunning;
      await readLog(cleanId, silent);
      // 结束通知可能与旧日志请求合并，待上一包落地后再补齐终态日志。
      if (wasRunning && version === generation && !get().targetRunning) await readLog(cleanId, true);
    });
  };

  return {
    open: false, targetSessionId: '', sessionModel: '', targetRunning: false, viewMode: 'timeline',
    lines: [], treeSteps: [], loading: false, error: '', expanded: false,

    async openSessionLog(input): Promise<void> {
      const cleanId = input.sessionId.trim();
      if (!cleanId) return;
      const sameTarget = get().targetSessionId === cleanId;
      const nextViewMode = input.viewMode ?? 'timeline';
      const nextModel = input.model?.trim() || (sameTarget ? get().sessionModel : '');
      const nextRunning = input.isRunning ?? (sameTarget ? get().targetRunning : false);
      generation += 1;
      logger.logLine({
        tag: 'ACTION', from: 'SessionLogStore', target: 'openSessionLog',
        reason: '用户打开工作区会话执行轨迹分栏', detail: `${cleanId} (${nextViewMode})`,
      });
      set({
        open: true, targetSessionId: cleanId, sessionModel: nextModel, targetRunning: nextRunning,
        viewMode: nextViewMode, lines: [], treeSteps: [], loading: true, error: '',
      });
      await fetchAndApply(cleanId, false);
    },

    setViewMode(input): void {
      const { viewMode, targetSessionId, open } = get();
      if (viewMode === input.viewMode) return;
      generation += 1;
      set({ viewMode: input.viewMode, loading: open, error: '' });
      if (open && targetSessionId) void fetchAndApply(targetSessionId, false);
    },
    toggleExpanded(): void { set((prev) => ({ expanded: !prev.expanded })); },
    setExpanded(input): void { if (get().expanded !== input.expanded) set({ expanded: input.expanded }); },

    async refreshSessionLog(input): Promise<void> {
      const targetId = get().targetSessionId;
      if (!get().open || !targetId) return;
      const silent = input?.silent === true;
      if (!silent) set({ loading: true, error: '' });
      const version = generation;
      if (get().targetRunning) await readOnce(`${version}/status`, () => reconcileRunning(targetId));
      if (generation !== version || !get().open || get().targetSessionId !== targetId) return;
      await fetchAndApply(targetId, silent);
    },

    syncSessionStatus(input): void {
      const cleanId = input.sessionId.trim();
      if (!cleanId || get().targetSessionId !== cleanId) return;
      const nextModel = input.model?.trim() || get().sessionModel;
      if (get().targetRunning !== input.isRunning || get().sessionModel !== nextModel) {
        set({ targetRunning: input.isRunning, sessionModel: nextModel });
      }
    },
    closeSessionLog(): void {
      if (!get().open) return;
      generation += 1;
      pendingReads.clear();
      set({
        open: false, expanded: false, loading: false, error: '', targetSessionId: '', targetRunning: false,
        lines: [], treeSteps: [], sessionModel: '',
      });
    },
  };
});
