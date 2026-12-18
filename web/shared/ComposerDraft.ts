/** 输入框按机器人或工作区会话保存草稿。组件卸载后释放，不跨登录身份持久化。 */
import * as react from 'react';


/** setter 绑定本次渲染的作用域，使切换后的上传、发送回执只更新原草稿。 */
export function useScopedDraft<T>(
  scope: string, initial: T,
): [T, react.Dispatch<react.SetStateAction<T>>] {
  const [drafts, setDrafts] = react.useState(() => new Map<string, T>());
  const defaultValue = react.useRef(initial);
  const update = react.useCallback((action: react.SetStateAction<T>) => {
    setDrafts((prev) => {
      const current = prev.get(scope) ?? defaultValue.current;
      let next: T;
      if (typeof action === 'function') {
        next = (action as (value: T) => T)(current);
      } else {
        next = action;
      }
      if (Object.is(next, current)) return prev;
      return new Map(prev).set(scope, next);
    });
  }, [scope]);
  return [drafts.get(scope) ?? defaultValue.current, update];
}
