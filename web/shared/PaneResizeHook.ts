/**
 * 积木 AI 通用侧栏、详情面板与执行轨迹抽屉拖拽改宽辅助模块（`PaneResizeHook`）。
 * 1. 核心职责：统一提供 `localStorage` 宽度读写、指针拖拽改宽、双击复位、视口缩放安全钳位与一键大屏放大模式。
 * 2. 多键记宽：支持动态切换 `storageKey`（例如执行轨迹的时间轨迹与链路矩阵各自独立记忆宽度）。
 * 3. 调用方：`BotsChatView.tsx`、`WorkspacesView.tsx`、`ChecklistView.tsx`、`MapInspector.tsx`、`SessionLogDrawer.tsx`。
 */
import * as react from 'react';
import * as storageUtils from '../utils/CommonUtils.ts';


// ======================================= 布局尺寸默认/边界常量与 Hook 契约 =======================================

export const DEFAULT_SIDEBAR_WIDTH = 250;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 500;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'jb:layout:sidebar-width:v2';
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
  readonly handleKeyDown: (ev: react.KeyboardEvent<HTMLDivElement>) => void;
  readonly min: number;
  readonly max: number;
}


// ======================================= 宽度钳位、本地读写工具与 usePaneResize Hook =======================================

function clampPaneWidth(rawWidth: number, minWidth: number, maxWidth: number): number {
  return Math.min(Math.max(0, Math.round(maxWidth)), Math.max(minWidth, Math.round(rawWidth)));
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

/** 侧栏与顶部菜单使用同一断点，保证任一时刻仅挂载一份业务侧栏。 */
export function useCompactSidebar(): boolean {
  const query = react.useMemo(() => window.matchMedia('(max-width: 820px)'), []);
  return react.useSyncExternalStore((notify) => {
    query.addEventListener('change', notify);
    return () => query.removeEventListener('change', notify);
  }, () => query.matches);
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

  react.useEffect(() => () => cleanupRef.current?.(), [input.storageKey, input.disabled]);

  const handlePointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (input.disabled === true || ev.button !== 0 || cleanupRef.current) return;
    ev.preventDefault();
    ev.stopPropagation();
    const { pointerId, clientX: startX } = ev;
    const targetKey = input.storageKey;
    const { userSelect, cursor } = document.body.style;
    let latestWidth = activeWidth;
    let moved = false;
    const handleMove = (moveEv: PointerEvent): void => {
      if (moveEv.pointerId !== pointerId) return;
      const delta = input.edge === 'right' ? moveEv.clientX - startX : startX - moveEv.clientX;
      if (!moved) {
        if (Math.abs(delta) < 4) return;
        moved = true;
        if (input.expanded) input.onExitExpanded?.();
        setIsResizing(true);
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'col-resize';
      }
      latestWidth = clampPaneWidth(activeWidth + delta, input.minWidth, input.getMaxWidth());
      setWidthsByKey((prev) => ({ ...prev, [targetKey]: latestWidth }));
    };
    const cleanup = (event?: Event): void => {
      if (event instanceof PointerEvent && event.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      cleanupRef.current = undefined;
      if (!moved) return;
      document.body.style.userSelect = userSelect;
      document.body.style.cursor = cursor;
      setIsResizing(false);
      if (event?.type === 'pointerup') {
        saveStoredPaneWidth(targetKey, latestWidth);
      } else {
        setWidthsByKey((prev) => ({ ...prev, [targetKey]: storedWidth }));
      }
    };

    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('blur', cleanup);
  };

  const handleKeyDown = (ev: react.KeyboardEvent<HTMLDivElement>): void => {
    if (ev.nativeEvent.isComposing || ev.currentTarget !== ev.target || input.disabled) return;
    const step = input.edge === 'right' ? 16 : -16;
    const widths: Record<string, number> = {
      ArrowLeft: activeWidth - step, ArrowRight: activeWidth + step, Home: input.minWidth, End: maxAllowed,
    };
    const requested = widths[ev.key];
    if (typeof requested !== 'number') return;
    ev.preventDefault();
    ev.stopPropagation();
    input.onExitExpanded?.();
    const next = clampPaneWidth(requested, input.minWidth, maxAllowed);
    setWidthsByKey((prev) => ({ ...prev, [input.storageKey]: next }));
    saveStoredPaneWidth(input.storageKey, next);
  };

  const handleResetWidth = (): void => {
    input.onExitExpanded?.();
    const resetVal = clampPaneWidth(input.defaultWidth, input.minWidth, input.getMaxWidth());
    setWidthsByKey((prev) => ({ ...prev, [input.storageKey]: resetVal }));
    saveStoredPaneWidth(input.storageKey, resetVal);
  };

  return {
    width: activeWidth, isResizing, handlePointerDown, handleResetWidth, handleKeyDown,
    min: Math.min(input.minWidth, maxAllowed), max: maxAllowed,
  };
}

/** 构造侧栏/抽屉拖拽分隔条统一属性对象（消除各视图重复的 role/aria/title/事件绑定样板）。 */
export function buildPaneResizerProps(
  resize: UsePaneResizeResult, edge: 'left' | 'right', label: string,
): {
  readonly className: string; readonly role: 'separator'; readonly 'aria-orientation': 'vertical';
  readonly tabIndex: number; readonly onKeyDown: UsePaneResizeResult['handleKeyDown'];
  readonly 'aria-valuenow': number; readonly 'aria-valuemin': number; readonly 'aria-valuemax': number;
  readonly 'aria-label': string; readonly title: string;
  readonly onPointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void; readonly onDoubleClick: () => void;
} {
  const base = `jb-pane-resizer jb-pane-resizer--${edge}`;
  return {
    className: resize.isResizing ? `${base} is-active` : base,
    role: 'separator', 'aria-orientation': 'vertical', 'aria-label': label, title: label,
    tabIndex: 0, onKeyDown: resize.handleKeyDown,
    'aria-valuenow': resize.width, 'aria-valuemin': resize.min, 'aria-valuemax': resize.max,
    onPointerDown: resize.handlePointerDown, onDoubleClick: resize.handleResetWidth,
  };
}
