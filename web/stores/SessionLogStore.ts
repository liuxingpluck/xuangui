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

//==========================================================
// 状态契约与在途请求去重集合
//==========================================================

/** 独立执行轨迹抽屉 Zustand 5 状态与动作契约。 */
export interface SessionLogStoreState {
  readonly open: boolean;                                 /** 右侧执行轨迹抽屉是否展开 */
  readonly targetSessionId: string;                       /** 当前正在查看的 20 位会话编号 */
  readonly sessionModel: string;                          /** 当前查看会话关联的模型标识 */
  readonly targetRunning: boolean;                        /** 当前查看会话是否处于运行态 */
  readonly viewMode: types.SessionLogViewMode;            /** 当前执行轨迹展示视图模式 */
  readonly lines: readonly string[];                      /** 按行切分执行轨迹日志数组 */
  readonly treeSteps: readonly types.StructuredTraceStep[]; /** N 层结构化树形调用轨迹步骤 */
  readonly loading: boolean;                              /** 是否正在请求服务端执行轨迹日志 */
  readonly error: string;                                 /** 拉取失败的可读错误提示 */
  readonly expanded: boolean;                             /** 是否处于一键大屏宽表放大模式 */
  /** 打开指定会话的右侧执行轨迹抽屉并加载初始日志 */
  readonly openSessionLog: (input: {
    readonly sessionId: string; readonly viewMode?: types.SessionLogViewMode;
    readonly model?: string; readonly isRunning?: boolean;
  }) => Promise<void>;
  /** 切换执行轨迹抽屉当前视图模式 */
  readonly setViewMode: (input: { readonly viewMode: types.SessionLogViewMode }) => void;
  /** 切换抽屉大屏宽表放大与常规宽度模式 */
  readonly toggleExpanded: () => void;
  /** 显式设置抽屉是否处于大屏宽表放大模式 */
  readonly setExpanded: (input: { readonly expanded: boolean }) => void;
  /** 重新拉取当前打开会话的执行轨迹日志与树步骤 */
  readonly refreshSessionLog: (input?: { readonly silent?: boolean }) => Promise<void>;
  /** 同步目标会话的最新运行态与关联模型标识 */
  readonly syncSessionStatus: (input: {
    readonly sessionId: string; readonly isRunning: boolean; readonly model?: string;
  }) => void;
  /** 关闭右侧执行轨迹抽屉并重置目标会话状态 */
  readonly closeSessionLog: () => void;
}

/** 正在拉取日志切片的会话 ID 集合（防止轮询重入）。 */
const inFlightLogIds = new Set<string>();

/** 正在核实服务端运行态的会话 ID 集合（防止重复状态请求）。 */
const inFlightStatusIds = new Set<string>();

//==========================================================
// 执行轨迹抽屉 Zustand 5 Store 实例
//==========================================================

/** 独立共享执行轨迹抽屉 Zustand 5 Store 实例。 */
export const useSessionLogStore = zustand.create<SessionLogStoreState>((set, get) => {
  /** 静默核实服务端会话真实运行态，非 running 时立即止停抽屉轮询。 */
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
    } catch {
      return;
    } finally {
      inFlightStatusIds.delete(cleanId);
    }
  };

  /** 拉取指定会话的服务端切片执行轨迹日志并在尾部确有增量时更新状态。 */
  const fetchAndApply = async (cleanId: string, silent: boolean): Promise<void> => {
    // 1. 去重守卫并向服务端拉取执行轨迹日志与结构化步骤
    const mode = get().viewMode;
    if (mode === 'readable') {
      if (get().loading) set({ loading: false });
      return;
    }
    const key = cleanId + '/' + mode;
    if (!cleanId || inFlightLogIds.has(key)) return;
    inFlightLogIds.add(key);
    try {
      const res = await apiClient.fetchSessionLog({ sessionId: cleanId, silent, rawOnly: mode === 'raw' });
      if (get().targetSessionId !== cleanId || get().viewMode !== mode) return;


      // 2. 静默轮询场景比对末尾日志行与末尾步骤指纹，无变化时直接跳过 set 避免闪烁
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
    } finally {
      inFlightLogIds.delete(key);
    }
  };

  return {
    open: false, targetSessionId: '', sessionModel: '', targetRunning: false, viewMode: 'timeline',
    lines: [], treeSteps: [], loading: false, error: '', expanded: false,

    /** 打开右侧轨迹抽屉并拉取对应 20 位会话完整服务端执行轨迹。 */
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

    /** 切换执行轨迹展示视图模式与大屏宽表放大状态。 */
    setViewMode(input): void {
      const { viewMode, targetSessionId, open } = get();
      if (viewMode === input.viewMode) return;
      set({ viewMode: input.viewMode });
      if (open && targetSessionId) {
        void fetchAndApply(targetSessionId, false);
      }
    },
    toggleExpanded(): void {
      set((prev) => ({ expanded: !prev.expanded }));
    },
    setExpanded(input): void {
      if (get().expanded !== input.expanded) set({ expanded: input.expanded });
    },

    /** 刷新当前抽屉所查看会话的最新执行轨迹日志。 */
    async refreshSessionLog(input): Promise<void> {
      const targetId = get().targetSessionId;
      if (!get().open || !targetId) return;
      const silent = input?.silent === true;
      if (!silent) set({ loading: true, error: '' });
      if (get().targetRunning) await reconcileRunning(targetId);
      if (!get().open || get().targetSessionId !== targetId) return;
      await fetchAndApply(targetId, silent);
    },

    /** 同步当前查看会话的最新运行态与模型标识。 */
    syncSessionStatus(input): void {
      const cleanId = input.sessionId.trim();
      if (!cleanId || get().targetSessionId !== cleanId) return;
      const nextModel = input.model?.trim() || get().sessionModel;
      if (get().targetRunning !== input.isRunning || get().sessionModel !== nextModel) {
        set({ targetRunning: input.isRunning, sessionModel: nextModel });
      }
    },

    /** 主动收起右侧执行轨迹分栏并复位大屏放大状态。 */
    closeSessionLog(): void {
      if (get().open) set({ open: false, expanded: false });
    },
  };
});
