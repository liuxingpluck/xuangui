/**
 * 积木 AI 独立共享执行轨迹抽屉状态切片（Zustand 5）。
 * 1. 归属边界：服务于工作区与会话轨迹抽屉，管理分栏开关、目标 20 位会话、日志行、结构化树步骤与宽表放大态。
 * 2. 并发与去重：使用 `inFlightLogIds` / `inFlightStatusIds` 阻止同一会话重复轮询，并在静默刷新尾部无变化时跳过重绘。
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

const inFlightLogIds = new Set<string>();
const inFlightStatusIds = new Set<string>();


// ======================================= 执行轨迹抽屉 Zustand 5 Store 实例 =======================================

/** 独立共享执行轨迹抽屉 Zustand 5 Store 实例。 */
export const useSessionLogStore = zustand.create<SessionLogStoreState>((set, get) => {
  const reconcileRunning = async (cleanId: string): Promise<void> => {
    if (!cleanId || inFlightStatusIds.has(cleanId)) return;
    inFlightStatusIds.add(cleanId);
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId: cleanId, silent: true });
      if (get().targetSessionId !== cleanId) return;
      const isRunningNow = detail.state === 'running';
      const nextModel = detail.model.trim() || get().sessionModel;
      if (get().targetRunning !== isRunningNow || get().sessionModel !== nextModel) {
        set({ targetRunning: isRunningNow, sessionModel: nextModel });
      }
    } catch { /* 忽略静默核实异常 */ }
    finally { inFlightStatusIds.delete(cleanId); }
  };

  const fetchAndApply = async (cleanId: string, silent: boolean): Promise<void> => {
    const mode = get().viewMode;
    if (mode === 'readable') { if (get().loading) set({ loading: false }); return; }
    const key = `${cleanId}/${mode}`;
    if (!cleanId || inFlightLogIds.has(key)) return;
    inFlightLogIds.add(key);
    try {
      const res = await apiClient.fetchSessionLog({ sessionId: cleanId, silent, rawOnly: mode === 'raw' });
      if (get().targetSessionId !== cleanId || get().viewMode !== mode) return;
      const nextSteps: readonly types.StructuredTraceStep[] = res.treeSteps ?? [];
      const prevLines = get().lines;
      const prevSteps = get().treeSteps;
      const sameLen = prevLines.length === res.lines.length && prevSteps.length === nextSteps.length;
      const sameTail = prevLines[prevLines.length - 1] === res.lines[res.lines.length - 1];
      const pTail = prevSteps[prevSteps.length - 1];
      const nTail = nextSteps[nextSteps.length - 1];
      const sameStep = pTail?.seq === nTail?.seq && pTail?.spanId === nTail?.spanId;
      if (silent && (prevLines.length > 0 || prevSteps.length > 0) && sameLen && sameTail && sameStep) return;
      set({ lines: res.lines, treeSteps: nextSteps, loading: false, error: '' });
    } catch (err: unknown) {
      if (get().targetSessionId !== cleanId || get().viewMode !== mode) return;
      set({ loading: false, error: commonUtils.extractErrorMessage({ err, fallback: '加载会话执行轨迹失败' }) });
    } finally { inFlightLogIds.delete(key); }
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
      set({ viewMode: input.viewMode });
      if (open && targetSessionId) void fetchAndApply(targetSessionId, false);
    },
    toggleExpanded(): void { set((prev) => ({ expanded: !prev.expanded })); },
    setExpanded(input): void { if (get().expanded !== input.expanded) set({ expanded: input.expanded }); },

    async refreshSessionLog(input): Promise<void> {
      const targetId = get().targetSessionId;
      if (!get().open || !targetId) return;
      const silent = input?.silent === true;
      if (!silent) set({ loading: true, error: '' });
      if (get().targetRunning) await reconcileRunning(targetId);
      if (!get().open || get().targetSessionId !== targetId) return;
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
    closeSessionLog(): void { if (get().open) set({ open: false, expanded: false }); },
  };
});
