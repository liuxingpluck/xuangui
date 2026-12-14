/**
 * 积木 AI 通用侧栏、详情面板与执行轨迹抽屉拖拽改宽辅助模块（`PaneResizeHook`）。
 * 1. 核心职责：统一提供 `localStorage` 宽度读写、指针拖拽改宽、双击复位、视口缩放安全钳位与一键大屏放大模式。
 * 2. 多键记宽：支持动态切换 `storageKey`（例如执行轨迹的时间轨迹与链路矩阵各自独立记忆宽度）。
 * 3. 调用方：`BotsChatView.tsx`、`WorkspacesView.tsx`、`ChecklistView.tsx`、`MapInspector.tsx`、`SessionLogDrawer.tsx`。
 */
import * as react from 'react';
import * as storageUtils from '../utils/CommonUtils.ts';


// ======================================= 布局尺寸默认/边界常量与 Hook 契约 =======================================

export const DEFAULT_SIDEBAR_WIDTH = 288;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 420;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'jb:layout:sidebar-width';
const DEFAULT_EXPANDED_VIEWPORT_RATIO = 0.85;

interface UsePaneResizeInput {
  readonly storageKey: string; readonly defaultWidth: number; readonly minWidth: number;
  readonly getMaxWidth: () => number; readonly edge: 'left' | 'right';
  readonly disabled?: boolean; readonly expanded?: boolean;
  readonly expandedViewportRatio?: number; readonly onExitExpanded?: () => void;
}
interface UsePaneResizeResult {
  readonly width: number; readonly isResizing: boolean;
  readonly handlePointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void;
  readonly handleResetWidth: () => void;
}


// ======================================= 宽度钳位、本地读写工具与 usePaneResize Hook =======================================

function clampPaneWidth(rawWidth: number, minWidth: number, maxWidth: number): number {
  return Math.max(minWidth, Math.min(Math.max(minWidth, Math.round(maxWidth)), Math.round(rawWidth)));
}

function readStoredPaneWidth(storageKey: string, fallback: number, minWidth: number, maxWidth: number): number {
  const raw = storageUtils.readStorageString({ key: storageKey });
  const parsed = raw ? Number(raw) : Number.NaN;
  const target = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  return clampPaneWidth(target, minWidth, maxWidth);
}

function saveStoredPaneWidth(storageKey: string, width: number): void {
  storageUtils.writeStorageString({ key: storageKey, value: String(Math.round(width)) });
}

/** 为侧边栏、详情面板或右侧执行轨迹抽屉挂载统一指针拖拽改宽、双击复位与一键大屏放大模式能力。 */
export function usePaneResize(input: UsePaneResizeInput): UsePaneResizeResult {
  const [widthsByKey, setWidthsByKey] = react.useState<Readonly<Record<string, number>>>(() => ({
    [input.storageKey]: readStoredPaneWidth(input.storageKey, input.defaultWidth, input.minWidth, input.getMaxWidth()),
  }));
  const [viewportWidth, setViewportWidth] = react.useState(() => {
    if (typeof window !== 'undefined') return window.innerWidth;
    return 1440;
  });
  const [isResizing, setIsResizing] = react.useState(false);
  const cleanupRef = react.useRef<(() => void) | undefined>(undefined);

  react.useEffect(() => {
    setWidthsByKey((prev) => {
      if (prev[input.storageKey] !== undefined) return prev;
      const loaded = readStoredPaneWidth(input.storageKey, input.defaultWidth, input.minWidth, input.getMaxWidth());
      return { ...prev, [input.storageKey]: loaded };
    });
  }, [input.storageKey, input.defaultWidth, input.minWidth]);

  react.useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => { window.removeEventListener('resize', onResize); cleanupRef.current?.(); };
  }, []);

  const maxAllowed = input.getMaxWidth();
  const storedWidth = widthsByKey[input.storageKey]
    ?? readStoredPaneWidth(input.storageKey, input.defaultWidth, input.minWidth, maxAllowed);
  let activeWidth = clampPaneWidth(storedWidth, input.minWidth, maxAllowed);
  if (input.expanded === true) {
    let ratio = DEFAULT_EXPANDED_VIEWPORT_RATIO;
    if (input.expandedViewportRatio && input.expandedViewportRatio > 0) ratio = input.expandedViewportRatio;
    activeWidth = clampPaneWidth(Math.floor(viewportWidth * ratio), input.minWidth, maxAllowed);
  }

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
      latestWidth = clampPaneWidth(startWidth + delta, input.minWidth, input.getMaxWidth());
      setWidthsByKey((prev) => ({ ...prev, [targetKey]: latestWidth }));
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setIsResizing(false);
      saveStoredPaneWidth(targetKey, latestWidth);
      cleanupRef.current = undefined;
    };

    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const handleResetWidth = (): void => {
    input.onExitExpanded?.();
    const resetVal = clampPaneWidth(input.defaultWidth, input.minWidth, input.getMaxWidth());
    setWidthsByKey((prev) => ({ ...prev, [input.storageKey]: resetVal }));
    saveStoredPaneWidth(input.storageKey, resetVal);
  };

  return { width: activeWidth, isResizing, handlePointerDown, handleResetWidth };
}

/** 构造侧栏/抽屉拖拽分隔条统一属性对象（消除各视图重复的 role/aria/title/事件绑定样板）。 */
export function buildPaneResizerProps(
  resize: UsePaneResizeResult, edge: 'left' | 'right', label: string,
): {
  readonly className: string; readonly role: 'separator'; readonly 'aria-orientation': 'vertical';
  readonly 'aria-label': string; readonly title: string;
  readonly onPointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void; readonly onDoubleClick: () => void;
} {
  const base = `jb-pane-resizer jb-pane-resizer--${edge}`;
  return {
    className: resize.isResizing ? `${base} is-active` : base,
    role: 'separator', 'aria-orientation': 'vertical', 'aria-label': label, title: label,
    onPointerDown: resize.handlePointerDown, onDoubleClick: resize.handleResetWidth,
  };
}
