/**
 * 积木 AI 独立手机端纯 TypeScript 工具与跳转辅助模块。
 * 1. 通用交互工具：提供安全复制提示（`copyWithToast`）、异步 Toast 包装（`runWithToast`）与 AntD 回调适配器（`onStr`/`onEv`）。
 * 2. 跨视图跳转：提供 `jumpToWorkspaceSessionTrace`，支持从机器人流一键跳入工作区 20 位会话二级页与全屏轨迹弹层。
 * 3. 附件与文案：提供剪贴板文件提取、头像首字与消息+附件 Markdown 拼合纯函数。
 * 4. 调用方：`MobileSharedParts.tsx` 及 `web/mobile/views/**` 全部移动端视图。
 */
import type { MessageInstance } from 'antd/es/message/interface';
import type { ChangeEvent } from 'react';
import { formatAttachmentMarkdown, type UploadedAttachment } from '../../core/ApiClient.ts';
import { useBotStore } from '../../stores/BotStore.ts';
import { useSessionLogStore } from '../../stores/SessionLogStore.ts';
import { useUiStore } from '../../stores/UiStore.ts';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import { copyTextSafe, extractErrorMessage } from '../../utils/CommonUtils.ts';

//==========================================================
// 数据契约、事件适配器与统一 Toast 异步执行包装
//==========================================================

/** 聊天输入区待发送附件缓存条目结构。 */
export interface PendingComposerAttachment {
  /** 服务端返回的已上传附件元信息 */
  readonly attachment: UploadedAttachment;
  /** 附带鉴权查询参数的本地可预览地址 */
  readonly previewUrl: string;
}

/** 适配 AntD 下拉/分段控件的字符串值回调。 */
export const onStr = (fn: (v: string) => void) => (v: unknown): void => { if (typeof v === 'string') fn(v); };

/** 适配原生输入框与文本域的 ChangeEvent 文本值回调。 */
export const onEv = (fn: (v: string) => void) => (ev: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void => (
  fn(ev.target.value)
);

/** 提取机器人或群聊名称首字作为头像占位字符。 */
export const getAvatarChar = (name: string): string => name.trim().slice(0, 1) || '机';

/** 安全复制指定文本到剪贴板并弹出成功或失败 Toast 提示。 */
export function copyWithToast(msg: MessageInstance, text: string, okMsg: string, errMsg?: string): void {
  void copyTextSafe({ text }).then((ok) => {
    if (ok) void msg.success(okMsg); else if (errMsg !== undefined) void msg.error(errMsg);
  });
}

/** 统一执行异步操作并自动管理忙碌态、成功 Toast 与中文报错 Toast。 */
export async function runWithToast<T>(
  msg: MessageInstance, fn: () => Promise<T>,
  o?: {
    readonly ok?: string | ((r: T) => string); readonly fallback?: string; readonly errPrefix?: string;
    readonly setBusy?: (b: boolean) => void; readonly onError?: () => void;
  },
): Promise<T | undefined> {
  o?.setBusy?.(true);
  try {
    const res = await fn();
    const okMsg = typeof o?.ok === 'function' ? o.ok(res) : o?.ok;
    if (okMsg) void msg.success(okMsg);
    return res;
  } catch (err: unknown) {
    o?.onError?.();
    const errText = extractErrorMessage({ err, fallback: o?.fallback });
    void msg.error(o?.errPrefix ? `${o.errPrefix}${errText}` : errText);
    return undefined;
  } finally { o?.setBusy?.(false); }
}

//==========================================================
// 剪贴板附件提取、Markdown 拼合与跨视图轨迹直跳
//==========================================================

/** 从浏览器剪贴板事件对象中提取全部待上传图片或文件。 */
export function extractClipboardFiles(cb: DataTransfer | null): File[] {
  if (cb === null) return [];
  if (cb.files?.length) return Array.from(cb.files);
  return Array.from(cb.items ?? []).flatMap((it) => {
    const f = it.kind === 'file' ? it.getAsFile() : null; return f !== null ? [f] : [];
  });
}

/** 将人类输入正文与已上传待发附件列表拼合为最终 Markdown 消息文本。 */
export function composeMessageWithAttachments(text: string, atts: readonly PendingComposerAttachment[]): string {
  const blocks: string[] = text.trim() ? [text.trim()] : [];
  for (const item of atts) blocks.push(formatAttachmentMarkdown({ attachment: item.attachment }));
  return blocks.join('\n\n');
}

/** 跳转至工作区指定 20 位并发会话二级页面，并按需直达 5 层树形执行轨迹弹层。 */
export function jumpToWorkspaceSessionTrace(input: {
  readonly sessionId: string; readonly workspaceId?: string; readonly botId?: string;
  readonly model?: string; readonly isRunning?: boolean; readonly openTrace?: boolean;
}): void {
  const sid = input.sessionId.trim(); if (!sid) return;
  const ws = useWorkspaceStore.getState(); const bid = input.botId?.trim() ?? '';
  let wsId = input.workspaceId?.trim() ?? '';
  if (!wsId && bid) wsId = useBotStore.getState().bots.find((b) => b.id === bid)?.workspace.trim() ?? '';
  if (!wsId) wsId = ws.selectedWorkspaceId;
  useUiStore.getState().setActiveNav({ nav: 'workspace' });
  if (wsId && wsId !== ws.selectedWorkspaceId) ws.selectWorkspace({ workspaceId: wsId });
  ws.enterSessionView({ sessionId: sid });
  const resolved = useWorkspaceStore.getState().selectedWorkspaceId;
  if (resolved) void useWorkspaceStore.getState().loadWorkspaceMap({ workspaceId: resolved, silent: true });
  if (input.openTrace !== false) {
    void useSessionLogStore.getState().openSessionLog({
      sessionId: sid, viewMode: 'timeline', model: input.model, isRunning: input.isRunning,
    });
  }
}
