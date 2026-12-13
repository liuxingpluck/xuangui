/**
 * 积木 AI 通用侧栏、详情面板与执行轨迹抽屉拖拽改宽辅助模块（`PaneResizeHook`）。
 * 1. 核心职责：统一提供 `localStorage` 宽度读写、指针拖拽改宽、双击复位、视口缩放安全钳位与一键大屏放大模式。
 * 2. 多键记宽：支持动态切换 `storageKey`（例如执行轨迹的时间轨迹与链路矩阵各自独立记忆宽度）。
 * 3. 调用方：`BotsChatView.tsx`、`WorkspacesView.tsx`、`ChecklistView.tsx`、`MapInspector.tsx`、`SessionLogDrawer.tsx`。
 */
import * as react from 'react';
import * as storageUtils from '../utils/CommonUtils.ts';

//==========================================================
// 布局尺寸默认/边界常量与 Hook 契约
//==========================================================

/** 侧边栏、详情面板与放大模式布局宽度默认/极限与存储键常量。 */
export const DEFAULT_SIDEBAR_WIDTH = 288;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 420;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'jb:layout:sidebar-width';
export const DEFAULT_INSPECTOR_WIDTH = 410;
export const MIN_INSPECTOR_WIDTH = 320;
export const MAX_INSPECTOR_VIEWPORT_RATIO = 0.68;
export const INSPECTOR_WIDTH_STORAGE_KEY = 'jb:layout:inspector-width';
const DEFAULT_EXPANDED_VIEWPORT_RATIO = 0.85;

/** 面板拖拽 Hook 入参契约。 */
export interface UsePaneResizeInput {
  readonly storageKey: string;              /** localStorage 持久化键名 */
  readonly defaultWidth: number;            /** 默认与双击还原宽度（像素） */
  readonly minWidth: number;                /** 允许拖拽的最小像素宽度 */
  readonly getMaxWidth: () => number;       /** 动态计算允许拖拽的最大像素宽度回调 */
  readonly edge: 'left' | 'right';          /** 拖拽把手所在边缘 */
  readonly disabled?: boolean;              /** 是否禁用拖拽 */
  readonly expanded?: boolean;              /** 是否处于一键大屏放大模式 */
  readonly expandedViewportRatio?: number;  /** 放大模式占视口宽度比例（默认 0.85） */
  readonly onExitExpanded?: () => void;     /** 拖拽或双击复位时自动退出放大模式回调 */
}

/** 面板拖拽 Hook 返回控制集合。 */
export interface UsePaneResizeResult {
  readonly width: number;                                               /** 当前实际渲染生效像素宽度 */
  readonly isResizing: boolean;                                         /** 是否正处于指针拖动中 */
  readonly handlePointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void; /** 拖拽把手按下处理器 */
  readonly handleResetWidth: () => void;                                /** 双击还原默认宽度回调 */
}

//==========================================================
// 宽度钳位、本地读写工具与 usePaneResize Hook
//==========================================================

/**
 * 将候选宽度安全钳位到 [min, max] 整数像素区间内。
 * @param input 原始宽度与上下限约束。
 * @returns 钳位后的整数像素宽度。
 */
export function clampPaneWidth(input: {
  readonly rawWidth: number; /** 原始待钳位像素宽度 */
  readonly minWidth: number; /** 允许的最小像素宽度 */
  readonly maxWidth: number; /** 允许的最大像素宽度 */
}): number {
  const safeMax = Math.max(input.minWidth, Math.round(input.maxWidth));
  return Math.max(input.minWidth, Math.min(safeMax, Math.round(input.rawWidth)));
}

/**
 * 从 localStorage 安全读取持久化分栏宽度，缺省或非法时回落默认值。
 * @param input 存储键名、默认宽度与有效上下限。
 * @returns 合法范围内的分栏像素宽度。
 */
export function readStoredPaneWidth(input: {
  readonly storageKey: string; /** localStorage 存储键名 */
  readonly fallback: number;   /** 缺省或非法时的回落宽度 */
  readonly minWidth: number;   /** 最小合法像素宽度 */
  readonly maxWidth: number;   /** 最大合法像素宽度 */
}): number {
  const raw = storageUtils.readStorageString({ key: input.storageKey });
  const parsed = raw.length > 0 ? Number(raw) : Number.NaN;
  const target = Number.isFinite(parsed) && parsed > 0 ? parsed : input.fallback;
  return clampPaneWidth({ rawWidth: target, minWidth: input.minWidth, maxWidth: input.maxWidth });
}

/**
 * 将用户拖拽后的分栏宽度静默持久化到 localStorage。
 * @param input 存储键名与目标像素宽度。
 */
export function saveStoredPaneWidth(input: {
  readonly storageKey: string; /** localStorage 存储键名 */
  readonly width: number;      /** 目标持久化像素宽度 */
}): void {
  storageUtils.writeStorageString({ key: input.storageKey, value: String(Math.round(input.width)) });
}

/**
 * 为侧边栏、详情面板或右侧执行轨迹抽屉挂载统一指针拖拽改宽、双击复位与一键大屏放大模式能力。
 * @param input 存储键、默认宽度、约束回调、把手边缘与可选放大模式配置。
 * @returns 当前生效像素宽度、拖拽态及事件绑定句柄。
 */
export function usePaneResize(input: UsePaneResizeInput): UsePaneResizeResult {
  // 1. 初始化多 storageKey 宽度字典与视口宽度监听，确保切换键或卸载时状态安全
  const [widthsByKey, setWidthsByKey] = react.useState<Readonly<Record<string, number>>>(() => ({
    [input.storageKey]: readStoredPaneWidth({
      storageKey: input.storageKey, fallback: input.defaultWidth,
      minWidth: input.minWidth, maxWidth: input.getMaxWidth(),
    }),
  }));
  const [viewportWidth, setViewportWidth] = react.useState<number>(
    () => (typeof window !== 'undefined' ? window.innerWidth : 1440),
  );
  const [isResizing, setIsResizing] = react.useState<boolean>(false);
  const cleanupRef = react.useRef<(() => void) | undefined>(undefined);

  react.useEffect(() => {
    setWidthsByKey((prev) => {
      if (prev[input.storageKey] !== undefined) return prev;
      const loaded = readStoredPaneWidth({
        storageKey: input.storageKey, fallback: input.defaultWidth,
        minWidth: input.minWidth, maxWidth: input.getMaxWidth(),
      });
      return { ...prev, [input.storageKey]: loaded };
    });
  }, [input.storageKey, input.defaultWidth, input.minWidth]);

  react.useEffect(() => {
    const handleWindowResize = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', handleWindowResize);
    return () => {
      window.removeEventListener('resize', handleWindowResize);
      cleanupRef.current?.();
    };
  }, []);


  // 2. 计算当前实际渲染生效像素宽度（普通模式钳位，大屏放大态按视口比例覆盖）
  const maxAllowed = input.getMaxWidth();
  const storedWidth = widthsByKey[input.storageKey] ?? readStoredPaneWidth({
    storageKey: input.storageKey, fallback: input.defaultWidth, minWidth: input.minWidth, maxWidth: maxAllowed,
  });

  let activeWidth = clampPaneWidth({ rawWidth: storedWidth, minWidth: input.minWidth, maxWidth: maxAllowed });
  if (input.expanded === true) {
    let ratio = DEFAULT_EXPANDED_VIEWPORT_RATIO;
    if (input.expandedViewportRatio && input.expandedViewportRatio > 0) ratio = input.expandedViewportRatio;
    activeWidth = clampPaneWidth({
      rawWidth: Math.floor(viewportWidth * ratio), minWidth: input.minWidth, maxWidth: maxAllowed,
    });
  }


  // 3. 绑定指针按下拖拽与双击复位回调，并在松手后自动持久化
  /** 按下拖拽把手后监听全局指针移动并实时更新宽度，松手后持久化写入对应 storageKey。 */
  const handlePointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (input.disabled === true || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    cleanupRef.current?.();

    const startX = ev.clientX;
    const startWidth = activeWidth;
    const targetKey = input.storageKey;
    let latestWidth = startWidth;

    if (input.expanded === true) input.onExitExpanded?.();
    setIsResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const handleMove = (moveEv: PointerEvent): void => {
      const delta = input.edge === 'right' ? moveEv.clientX - startX : startX - moveEv.clientX;
      latestWidth = clampPaneWidth({
        rawWidth: startWidth + delta, minWidth: input.minWidth, maxWidth: input.getMaxWidth(),
      });
      setWidthsByKey((prev) => ({ ...prev, [targetKey]: latestWidth }));
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setIsResizing(false);
      saveStoredPaneWidth({ storageKey: targetKey, width: latestWidth });
      cleanupRef.current = undefined;
    };

    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  /** 双击分隔把手立即恢复默认宽度、退出大屏放大态并写入持久化存储。 */
  const handleResetWidth = (): void => {
    input.onExitExpanded?.();
    const resetVal = clampPaneWidth({
      rawWidth: input.defaultWidth, minWidth: input.minWidth, maxWidth: input.getMaxWidth(),
    });
    setWidthsByKey((prev) => ({ ...prev, [input.storageKey]: resetVal }));
    saveStoredPaneWidth({ storageKey: input.storageKey, width: resetVal });
  };

  return { width: activeWidth, isResizing, handlePointerDown, handleResetWidth };
}
