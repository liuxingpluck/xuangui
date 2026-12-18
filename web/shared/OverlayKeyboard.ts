/** 自绘浮层共用的键盘栈。只允许最上层消费退出键，模态层约束 Tab 并在关闭时归还焦点。 */
import * as react from 'react';


const layers: HTMLElement[] = [];
const focusable = 'a[href], button:enabled, input:enabled, textarea:enabled, select:enabled, [tabindex="0"]';


/** 在 Portal 已提交后登记浮层。非模态抽屉保留原输入焦点，允许用户继续操作画布。 */
export function useOverlayKeyboard(input: {
  readonly open: boolean;
  readonly ref: react.RefObject<HTMLElement | null>;
  readonly onClose: () => void;
  readonly modal?: boolean;
}): void {
  const { open, ref, modal = true } = input;
  const close = react.useRef(input.onClose);
  close.current = input.onClose;

  react.useLayoutEffect(() => {
    const panel = ref.current;
    if (!open || !panel) return;
    const trigger = document.activeElement;
    layers.push(panel);
    const controls = (): HTMLElement[] => Array.from(panel.querySelectorAll<HTMLElement>(focusable))
      .filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
    if (modal) {
      panel.tabIndex = -1;
      (controls()[0] ?? panel).focus({ preventScroll: true });
    }

    const onKey = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.defaultPrevented || layers.at(-1) !== panel) return;
      const target = ev.target;
      if (target instanceof Element && !panel.contains(target) && target.closest('.ant-modal, .ant-drawer')) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        close.current();
        return;
      }
      if (!modal || ev.key !== 'Tab') return;
      const items = controls();
      const first = items[0] ?? panel;
      const last = items.at(-1) ?? panel;
      const boundary = ev.shiftKey ? first : last;
      if (document.activeElement !== boundary && items.some((el) => el === document.activeElement)) return;
      ev.preventDefault();
      (ev.shiftKey ? last : first).focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const top = layers.at(-1) === panel;
      layers.splice(layers.indexOf(panel), 1);
      const restore = modal || panel.contains(document.activeElement) || document.activeElement === document.body;
      if (top && restore && trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open, ref, modal]);
}
