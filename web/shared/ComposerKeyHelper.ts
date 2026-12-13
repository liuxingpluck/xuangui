/**
 * 积木 AI 多行输入框 Enter 快捷提交键盘事件辅助模块。
 * 1. 核心职责：统一识别纯 Enter 提交手势，自动放行 `Shift+Enter` 换行与中文输入法 IME 组合选词态。
 * 2. 调用方：`ChatComposerAttachments.tsx`、`ChatPane.tsx`、`MapInspector.tsx`、`WorkspaceSessionComposer.tsx`。
 */
import type * as react from 'react';

//==========================================================
// 快捷提交按键拦截函数
//==========================================================

/**
 * 统一拦截多行输入框的 Enter 提交按键（排除 Shift+Enter 换行与输入法组字中状态）。
 * 调用方：ChatComposerAttachments.tsx、ChatPane.tsx、MapInspector.tsx、WorkspaceSessionComposer.tsx。
 * @param input 键盘事件对象与触发提交回调函数。
 * @returns 命中发送热键并已触发提交时返回 true，否则返回 false。
 */
export function handleEnterSubmitKeyDown(input: {
  readonly event: react.KeyboardEvent<HTMLTextAreaElement>; /** React 文本域按键事件对象 */
  readonly onSubmit: () => void;                            /** 命中提交热键时执行的发送回调 */
}): boolean {
  const ev = input.event;
  if (ev.key !== 'Enter' || ev.shiftKey || ev.nativeEvent.isComposing) return false;

  ev.preventDefault();
  input.onSubmit();
  return true;
}
