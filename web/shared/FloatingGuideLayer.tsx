/**
 * AI 自由透明悬浮引导气泡覆盖层（方案 C · FloatingGuideLayer）：
 * 1. 全屏零遮罩透明容器（position: fixed; inset: 0; pointer-events: none），绝不拦截页面按钮与输入交互；
 * 2. 监听共享 `ui_control` 派发的 `show_guide_bubble` / `clear_guide_bubbles` 指令，实时展示或清除柔和气泡；
 * 3. 支持 CSS 选择器（anchorSelector）或视口方位（anchor）智能定位与四边防碰撞钳制，支持自动淡出与手动关闭。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import {
  UI_COMMAND_EVENT,
  type FloatingGuideAnchor,
  type FloatingGuideBubblePayload,
  type UiControlCommandPayload,
} from '../plugins/bots-chat/FocusStageHelpers.ts';


// ======================================= 1. 常量、状态结构与视口防碰撞定位计算 =======================================

const EDGE = 12;
const GAP = 10;
const MAX_ACTIVE_BUBBLES = 6;
const FADE_OUT_MS = 200;

interface ActiveGuideBubble extends FloatingGuideBubblePayload {
  readonly exiting: boolean;
}


interface BubbleRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}


/** 可滚动祖先可能比视口更早裁掉锚点。离开可见区域后暂时隐藏指示。 */
function visibleAnchor(element: Element, rect: DOMRect): boolean {
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(window.innerWidth, rect.right);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  for (let parent = element.parentElement; parent && left < right && top < bottom; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const clip = parent.getBoundingClientRect();
    if (style.overflowX !== 'visible') {
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    if (style.overflowY !== 'visible') {
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
  }
  return right - left >= 2 && bottom - top >= 2;
}


/** 优先从目标下方或预设方位开始排，空间不足时改用上方。不同组也不能相互覆盖。 */
function findPosition(input: {
  width: number; height: number; anchor: FloatingGuideAnchor; rect?: DOMRect;
  offset: number; occupied: readonly BubbleRect[];
}): BubbleRect | undefined {
  const { width, height, anchor, rect, offset, occupied } = input;
  const maxLeft = window.innerWidth - EDGE - width;
  const maxTop = window.innerHeight - EDGE - height;
  let left = maxLeft;
  if (anchor.endsWith('left')) left = EDGE + 64;
  if (anchor.startsWith('center')) left = (window.innerWidth - width) / 2;
  if (rect) left = rect.left + (rect.width - width) / 2;
  left = Math.max(EDGE, Math.min(maxLeft, Math.round(left)));

  const upward = !rect && anchor.includes('bottom');
  const below = rect ? rect.bottom + GAP : EDGE + 54;
  const above = rect ? rect.top - GAP - height : maxTop - 16;
  const preferred = upward ? above - offset : below + offset;
  const candidates = [preferred, above - offset, below, above];
  for (const other of occupied) {
    candidates.push(other.top + other.height + GAP, other.top - GAP - height);
  }
  if (!rect) candidates.push(EDGE, maxTop);
  for (const candidate of candidates) {
    const top = Math.round(candidate);
    if (top < EDGE || top > maxTop) continue;
    if (rect && top < rect.bottom && top + height > rect.top) continue;
    const collides = occupied.some((other) => (
      left < other.left + other.width + GAP && left + width + GAP > other.left
      && top < other.top + other.height + GAP && top + height + GAP > other.top
    ));
    if (!collides) return { left, top, width, height };
  }
  return undefined;
}


/** 同一帧按选择器查找一次，按真实元素测量一次。先完成读布局，再集中写坐标。 */
function layoutBubbles(layer: HTMLElement, bubbles: readonly ActiveGuideBubble[]): Iterable<Element> {
  const targets = new Map<string, Element | null>();
  const rects = new Map<Element, DOMRect | null>();
  const offsets = new Map<Element | string, number>();
  const occupied: BubbleRect[] = [];
  const placements = bubbles.map((bubble, index) => {
    const card = layer.children[index];
    if (!(card instanceof HTMLElement)) return;
    const selector = bubble.anchorSelector?.trim();
    if (selector && !targets.has(selector)) {
      try {
        targets.set(selector, document.querySelector(selector));
      } catch {
        targets.set(selector, null);
      }
    }
    const element = selector && targets.get(selector);
    if (element && !rects.has(element)) {
      const bounds = element.getBoundingClientRect();
      rects.set(element, visibleAnchor(element, bounds) ? bounds : null);
    }
    const rect = element ? rects.get(element) : undefined;
    if (rect === null) return { card };
    const anchor = bubble.anchor ?? 'top-right';
    const key = element || anchor;
    const offset = offsets.get(key) ?? 0;
    const position = findPosition({
      width: card.offsetWidth, height: card.offsetHeight, rect, anchor, offset, occupied,
    });
    if (position) {
      occupied.push(position);
      offsets.set(key, offset + position.height + GAP);
    }
    return { card, position };
  });
  for (const item of placements) {
    if (!item) continue;
    const { card, position } = item;
    card.style.visibility = position ? 'visible' : 'hidden';
    if (!position) continue;
    card.style.left = `${String(position.left)}px`;
    card.style.top = `${String(position.top)}px`;
  }
  return rects.keys();
}


// ======================================= 气泡入场、跟随布局与退出清理 =======================================

/** 挂载于应用顶层的全透明无遮罩 AI 引导气泡层。 */
export function FloatingGuideLayer(): react.JSX.Element | null {
  const [bubbles, setBubbles] = react.useState<readonly ActiveGuideBubble[]>([]);
  const layerRef = react.useRef<HTMLDivElement>(null);
  const lastFocus = react.useRef<HTMLElement | null>(null);
  const dismissTimersRef = react.useRef<Map<string, number>>(new Map());
  const removeTimersRef = react.useRef<Map<string, number>>(new Map());

  const clearTimerMap = (map: Map<string, number>, id?: string): void => {
    if (id !== undefined) {
      const timer = map.get(id);
      if (timer !== undefined) { window.clearTimeout(timer); map.delete(id); }
      return;
    }
    for (const timer of map.values()) window.clearTimeout(timer);
    map.clear();
  };

  const dismissBubble = react.useCallback((id: string): void => {
    clearTimerMap(dismissTimersRef.current, id);
    const focused = document.activeElement?.closest<HTMLElement>('.jb-guide-bubble');
    if (focused?.dataset.id === id) lastFocus.current?.focus({ preventScroll: true });
    setBubbles((prev) => prev.map((b) => (b.id === id ? { ...b, exiting: true } : b)));
    clearTimerMap(removeTimersRef.current, id);
    const removeId = window.setTimeout(() => {
      removeTimersRef.current.delete(id);
      setBubbles((prev) => prev.filter((b) => b.id !== id));
    }, FADE_OUT_MS);
    removeTimersRef.current.set(id, removeId);
  }, []);

  const clearAllBubbles = react.useCallback((): void => {
    clearTimerMap(dismissTimersRef.current);
    clearTimerMap(removeTimersRef.current);
    setBubbles([]);
  }, []);

  react.useEffect(() => () => {
    clearTimerMap(dismissTimersRef.current);
    clearTimerMap(removeTimersRef.current);
  }, []);

  react.useEffect(() => {
    const onUiCmd = (ev: Event): void => {
      const cmd = (ev as CustomEvent<UiControlCommandPayload>).detail;
      if (!cmd) return;
      if (cmd.action === 'clear_guide_bubbles') {
        const targetId = cmd.clearGuideBubbleId?.trim() ?? '';
        if (targetId.length > 0) dismissBubble(targetId);
        else clearAllBubbles();
        return;
      }
      if (cmd.action !== 'show_guide_bubble' || !cmd.guideBubble) return;
      const spec = cmd.guideBubble;
      const id = spec.id.trim();
      if (!id) return;
      clearTimerMap(dismissTimersRef.current, id);
      clearTimerMap(removeTimersRef.current, id);
      const nextItem: ActiveGuideBubble = { ...spec, id, exiting: false };
      setBubbles((prev) => {
        const rest = prev.filter((b) => b.id !== id);
        return [...rest.slice(-(MAX_ACTIVE_BUBBLES - 1)), nextItem];
      });
      if (typeof spec.autoDismissMs === 'number' && spec.autoDismissMs > 0) {
        const tId = window.setTimeout(() => { dismissBubble(id); }, spec.autoDismissMs);
        dismissTimersRef.current.set(id, tId);
      }
    };
    window.addEventListener(UI_COMMAND_EVENT, onUiCmd);
    return () => window.removeEventListener(UI_COMMAND_EVENT, onUiCmd);
  }, [dismissBubble, clearAllBubbles]);

  react.useLayoutEffect(() => {
    const layer = layerRef.current;
    const active = new Set(bubbles.map((bubble) => bubble.id));
    for (const timers of [dismissTimersRef.current, removeTimersRef.current]) {
      for (const id of timers.keys()) {
        if (!active.has(id)) clearTimerMap(timers, id);
      }
    }
    if (!layer) return;

    let frame: number | undefined;
    let watched = new Set<Element>();
    const measure = (): void => {
      frame = undefined;
      const next = new Set(layoutBubbles(layer, bubbles));
      for (const target of watched) {
        if (!next.has(target)) resize.unobserve(target);
      }
      for (const target of next) {
        if (!watched.has(target)) resize.observe(target);
      }
      watched = next;
    };
    const schedule = (): void => {
      frame ??= window.requestAnimationFrame(measure);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape' || ev.isComposing || ev.defaultPrevented || ev.repeat) return;
      if (document.querySelector('.jb-lightbox-backdrop, .jb-canvas-fullscreen-portal')) return;
      if (ev.target instanceof Element && ev.target.closest('input, textarea, [contenteditable="true"]')) return;
      const top = Array.from(layer.children).reverse().find((el) => el instanceof HTMLElement
        && el.style.visibility === 'visible' && el.dataset.exiting !== 'true');
      if (!(top instanceof HTMLElement) || !top.dataset.id) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      dismissBubble(top.dataset.id);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(document.documentElement);
    for (const card of layer.children) resize.observe(card);
    const observer = new MutationObserver((changes) => {
      if (changes.some((change) => !layer.contains(change.target))) schedule();
    });
    if (bubbles.some((bubble) => bubble.anchorSelector)) {
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    measure();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('transitionend', schedule, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('transitionend', schedule, true);
      window.removeEventListener('keydown', onKey, true);
      resize.disconnect();
      observer.disconnect();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [bubbles, dismissBubble]);

  if (!bubbles.length) return null;
  return (
    <div ref={layerRef} className="jb-guide-layer" aria-label="AI 引导提示"
      onFocusCapture={(ev) => {
        const previous = ev.relatedTarget;
        if (previous instanceof HTMLElement && !ev.currentTarget.contains(previous)) lastFocus.current = previous;
      }}>
      {bubbles.map((bubble) => (
        <div key={bubble.id} className="jb-guide-bubble" data-id={bubble.id} data-exiting={bubble.exiting}>
          <div role="status" aria-live="polite">
            <div className="jb-guide-bubble__head">
              <span className="jb-guide-bubble__dot" aria-hidden="true" />
              <span className="jb-guide-bubble__title">{bubble.title}</span>
            </div>
            {bubble.text && <div className="jb-guide-bubble__text">{bubble.text}</div>}
          </div>
          <button type="button" className="jb-guide-bubble__close" aria-label="关闭引导提示"
            disabled={bubble.exiting} onClick={() => dismissBubble(bubble.id)}>
            <antdIcons.CloseOutlined />
          </button>
        </div>
      ))}
    </div>
  );
}
