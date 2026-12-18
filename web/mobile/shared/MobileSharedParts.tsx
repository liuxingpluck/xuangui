/**
 * 积木 AI 独立手机端共享基础 UI 组件与输入区附件 Hook（`MobileSharedParts`）。
 * 1. 基础原语：封装触控图标按钮、表单项、全宽下拉、运行胶囊动作、全屏抽屉、树形导轨、加载/空态与可见态轮询。
 * 2. 弹层与重命名：提供底部滑出抽屉（`MobileBottomSheet`）、快捷操作表（`MobileActionSheet`）与重命名弹窗。
 * 3. 附件与输入：提供 `useComposerAttachments` 附件上传 Hook 与纯文本/富文本双态输入区 `MobileComposerInput`。
 * 4. 调用方：`web/mobile/App.tsx` 及 `web/mobile/views/**` 全部移动端视图。
 */
import * as I from '@ant-design/icons';
import { App as AntdApp, Button, Drawer, Input, Modal, Select, Spin } from 'antd';
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type JSX, type MouseEvent, type ReactNode,
} from 'react';
import { resolveAttachmentHref, uploadAttachmentFile } from '../../core/ApiClient.ts';
import { AttachmentLightbox } from '../../shared/AttachmentLightbox.tsx';
import { extractDataTransferFiles } from '../../shared/ClipboardFiles.ts';
import { useScopedDraft } from '../../shared/ComposerDraft.ts';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import { extractErrorMessage, formatFileSize } from '../../utils/CommonUtils.ts';
import { onEv, onStr, runWithToast, type PendingComposerAttachment } from './MobileHelpers.ts';

export {
  composeMessageWithAttachments, copyWithToast, getAvatarChar, jumpToWorkspaceSessionTrace, onEv, onStr, runWithToast,
} from './MobileHelpers.ts';


// ======================================= 契约定义、可见态轮询与移动端通用基础原语 =======================================

/** 底部快捷操作表单个动作条目定义。 */
export interface MobileActionSheetItem {
  /** 动作条目唯一键 */
  readonly key: string;
  /** 动作按钮展示文案 */
  readonly label: string;
  /** 动作按钮左侧图标节点 */
  readonly icon: JSX.Element;
  /** 可选按钮视觉强调色（主操作或危险操作） */
  readonly tone?: 'primary' | 'danger';
  /** 点击触发回调 */
  readonly onClick: () => void;
}

/** 构造单个移动端底部操作表动作条目的简写工厂。 */
export const mkAction = (
  key: string, label: string, icon: JSX.Element, onClick: () => void, tone?: 'primary' | 'danger',
): MobileActionSheetItem => ({ key, label, icon, onClick, tone });

/** useComposerAttachments Hook 返回契约。 */
export interface UseComposerAttachmentsResult {
  /** 当前已上传待随消息发出的附件列表 */
  readonly pendingAttachments: readonly PendingComposerAttachment[];
  /** 正在进行中的并发文件上传数量 */
  readonly uploadingCount: number;
  /** 是否开启富文本编辑器模式 */
  readonly richTextMode: boolean;
  /** 切换纯文本与富文本输入模式 */
  readonly setRichTextMode: (next: boolean) => void;
  /** 串行上传选中的图片或普通文件列表 */
  readonly uploadFiles: (files: readonly File[]) => Promise<void>;
  /** 拦截输入框粘贴事件并提取剪贴板文件上传 */
  readonly handlePaste: (ev: ClipboardEvent) => void;
  /** 从待发附件条中移除指定 ID 的附件 */
  readonly removeAttachment: (id: string) => void;
  /** 发送完成时仅移除本次提交的附件 */
  readonly clearAttachments: () => void;
}

/** 仅在页面可见时触发定时静默轮询（供健康探活、工作区树刷新与实时轨迹追帧共用）。 */
export function useVisiblePoll(enabled: boolean, intervalMs: number, tick: () => void | Promise<void>): void {
  const ref = useRef(tick); ref.current = tick;
  useEffect(() => {
    if (!enabled) return undefined;
    let stopped = false;
    let id: number;
    const poll = async (): Promise<void> => {
      if (!document.hidden) await ref.current();
      if (!stopped) id = window.setTimeout(() => void poll(), intervalMs);
    };
    id = window.setTimeout(() => void poll(), intervalMs);
    return () => {
      stopped = true;
      window.clearTimeout(id);
    };
  }, [enabled, intervalMs]);
}

/** 渲染移动端通用触控图标按钮。 */
export const MobileIconBtn = (p: {
  readonly cls?: string; readonly label: string; readonly title?: string; readonly disabled?: boolean;
  readonly pressed?: boolean; readonly onClick: (ev: MouseEvent<HTMLButtonElement>) => void; readonly icon: ReactNode;
}): JSX.Element => (
  <button type="button" className={p.cls ?? 'jb-m-icon-btn'} aria-label={p.label} title={p.title}
    disabled={p.disabled} aria-pressed={p.pressed} onClick={p.onClick}>{p.icon}</button>
);

/** 渲染移动端统一标签与表单控件纵向字段容器。 */
export const MobileField = (p: { readonly label: string; readonly children: ReactNode }): JSX.Element => (
  <div className="jb-bot-cfg-field"><label className="jb-bot-cfg-label">{p.label}</label>{p.children}</div>
);

/** 渲染移动端全宽下拉选择器（支持可选关键字检索）。 */
export const MobileSelect = (p: {
  readonly value?: string; readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly placeholder?: string; readonly searchable?: boolean; readonly onChange: (v: string) => void;
}): JSX.Element => (
  <Select showSearch={p.searchable ? { optionFilterProp: 'label' } : false} className="jb-full-width"
    value={p.value} options={[...p.options]} placeholder={p.placeholder} onChange={onStr(p.onChange)} />
);

/** 渲染运行中并发回合胶囊右侧的实时轨迹与停止生成快捷按钮组。 */
export const MobileRunningActions = (p: {
  readonly stopping?: boolean; readonly onTrace: () => void; readonly onStop: () => void;
}): JSX.Element => (
  <>
    <MobileIconBtn cls="jb-running-turn__icon-btn" label="查看实时轨迹" icon={<I.ProfileOutlined />}
      onClick={(ev) => { ev.stopPropagation(); p.onTrace(); }} />
    <MobileIconBtn cls="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop" label="停止生成"
      disabled={p.stopping} icon={<span className="jb-running-turn__stop-sq" aria-hidden="true" />}
      onClick={(ev) => { ev.stopPropagation(); p.onStop(); }} />
  </>
);

/** 渲染移动端居中小型加载旋转指示器与提示文案。 */
export const MobileCenterSpin = (p: { readonly text: string }): JSX.Element => (
  <div className="jb-m-center-state"><Spin size="small" /><span>{p.text}</span></div>
);

/** 渲染移动端列表或画布空状态占位图标、说明与可选引导按钮。 */
export const MobileEmptyState = (p: {
  readonly icon: JSX.Element; readonly text: string; readonly action?: ReactNode;
}): JSX.Element => (
  <div className="jb-m-ws-empty">{p.icon}<p className="jb-m-ws-empty__text">{p.text}</p>{p.action}</div>
);

/** 渲染移动端统一宽度的表单确认弹窗容器。 */
export const MobileFormModal = (p: {
  readonly title: string; readonly open: boolean; readonly loading: boolean; readonly okText: string;
  readonly width?: string; readonly onCancel: () => void; readonly onOk: () => void; readonly children: ReactNode;
}): JSX.Element => (
  <Modal title={p.title} open={p.open} onCancel={p.onCancel} confirmLoading={p.loading} okText={p.okText}
    cancelText="取消" width={p.width ?? '92vw'} onOk={p.onOk}><div className="jb-m-modal-form">{p.children}</div></Modal>
);

/** 渲染移动端右侧全屏滑出二级详情抽屉容器。 */
export const MobileFullDrawer = (p: {
  readonly open: boolean; readonly onClose: () => void; readonly children?: ReactNode;
}): JSX.Element => (
  <Drawer placement="right" open={p.open} onClose={p.onClose} closable={!p.open} width="100vw"
    className={p.open ? 'jb-m-fullscreen-drawer' : undefined}
    styles={p.open ? { body: { padding: 0 } } : undefined}>{p.open ? p.children : null}</Drawer>
);

/** 渲染移动端树形缩进竖线与子节点折角导轨。 */
export const MobileTreeGuides = (p: {
  readonly id: string; readonly wrapClass: string; readonly slotClass: string; readonly elbowClass: string;
  readonly guideContinues: readonly boolean[]; readonly isLastChild: boolean;
}): JSX.Element => (
  <div className={p.wrapClass} aria-hidden="true">
    {p.guideContinues.map((c, i) => (
      <span key={`${p.id}-g-${String(i)}`} className={c ? `${p.slotClass} is-line` : p.slotClass} />
    ))}<span className={p.elbowClass} data-last={p.isLastChild} /></div>
);


// ======================================= 底部滑出抽屉、快捷操作表与会话重命名弹窗 =======================================

/** 渲染带安全区自适应高度的手机端底部滑出抽屉。 */
export const MobileBottomSheet = (p: {
  readonly open: boolean; readonly title: string; readonly subtitle?: string;
  readonly onClose: () => void; readonly children: ReactNode;
}): JSX.Element => (
  <Drawer placement="bottom" open={p.open} onClose={p.onClose} closable={false} height="auto"
    className="jb-m-bottom-sheet" styles={{ body: { padding: 0 }, wrapper: { height: 'auto', maxHeight: '82vh' } }}>
    <div className="jb-m-bottom-sheet__inner">
      <div className="jb-m-bottom-sheet__handle" aria-hidden="true" />
      <header className="jb-m-bottom-sheet__head">
        <div className="jb-m-bottom-sheet__titles"><h3 className="jb-m-bottom-sheet__title">{p.title}</h3>
          {p.subtitle && <span className="jb-m-bottom-sheet__sub">{p.subtitle}</span>}</div>
        <MobileIconBtn label="关闭抽屉" onClick={p.onClose} icon={<I.CloseOutlined />} />
      </header>
      <div className="jb-m-bottom-sheet__body">{p.children}</div>
    </div>
  </Drawer>
);

/** 渲染手机端底部快捷动作列表操作表。 */
export const MobileActionSheet = (p: {
  readonly open: boolean; readonly title: string; readonly subtitle?: string;
  readonly items: readonly MobileActionSheetItem[]; readonly onClose: () => void;
}): JSX.Element => (
  <MobileBottomSheet open={p.open} title={p.title} subtitle={p.subtitle} onClose={p.onClose}>
    <div className="jb-m-action-sheet">
      {p.items.map((it) => {
        const cls = it.tone ? `jb-m-action-sheet__btn is-${it.tone}` : 'jb-m-action-sheet__btn';
        return <button key={it.key} type="button" className={cls}
          onClick={it.onClick}>{it.icon}<span>{it.label}</span></button>;
      })}</div></MobileBottomSheet>);

/** 渲染手机端自托管工作区会话重命名确认弹窗。 */
export function MobileRenameSessionModal(p: {
  readonly target: { readonly id: string; readonly title: string } | null;
  readonly okTip?: string; readonly onClose: () => void;
}): JSX.Element {
  const { message: antdMsg } = AntdApp.useApp();
  const patchSession = useWorkspaceStore((s) => s.patchSession);
  const [draft, setDraft] = useState(''); const [saving, setSaving] = useState(false);
  const openTick = useRef(0);
  useLayoutEffect(() => {
    openTick.current += 1;
    setDraft(p.target?.title ?? '');
    setSaving(false);
    return () => { openTick.current += 1; };
  }, [p.target?.id]);
  const handleOk = async (): Promise<void> => {
    const t = p.target; const clean = draft.trim();
    if (t === null || saving) return;
    if (!clean) { void antdMsg.warning('会话标题不能为空'); return; }
    const tick = openTick.current;
    const ok = await runWithToast(antdMsg, () => patchSession({ sessionId: t.id, title: clean }), {
      ok: p.okTip ?? '已重命名会话', fallback: '重命名失败',
      setBusy: (busy) => { if (tick === openTick.current) setSaving(busy); },
    });
    if (ok !== undefined && tick === openTick.current) p.onClose();
  };
  return (
    <MobileFormModal title="重命名会话" open={p.target !== null} loading={saving} okText="保存标题" width="90vw"
      onCancel={p.onClose} onOk={() => void handleOk()}>
      <Input value={draft} disabled={saving} maxLength={80} placeholder="输入简短清晰的会话标题…" onChange={onEv(setDraft)} />
    </MobileFormModal>
  );
}


// ======================================= 聊天输入区附件管理 Hook 与纯文本/富文本双态输入组件 =======================================

/** 托管聊天输入区图片/文件上传、粘贴发图、待发列表与富文本模式切换的共享 Hook。 */
export function useComposerAttachments(
  disabled: boolean, scope: string, workspaceId?: string,
): UseComposerAttachmentsResult {
  // 1. 初始化待发送附件列表、并发上传计数、富文本模式开关与禁用引用
  const { message: antdMsg } = AntdApp.useApp();
  const [pendingAttachments, setPending] = useScopedDraft<readonly PendingComposerAttachment[]>(scope, []);
  const [uploadingCount, setUploading] = useScopedDraft(scope, 0);
  const [richTextMode, setRichTextMode] = useScopedDraft(scope, false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);


  // 2. 串行上传选中/粘贴文件（单文件失败仅提示不阻断其余文件），并提供移除与清空方法
  const uploadFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0 || disabled) return;
    const owner = workspaceId ? { workspaceId } : { botId: scope };
    setUploading((n) => n + files.length);
    try {
      for (const file of files) {
        if (!mounted.current) return;
        const attachment = await uploadAttachmentFile({ file, ...owner }).catch((err: unknown) => {
          void antdMsg.error(extractErrorMessage({ err, fallback: '附件上传失败' }));
          return undefined;
        });
        if (!mounted.current || !attachment) continue;
        setPending((prev) => [...prev, { attachment }]);
      }
    } finally { setUploading((n) => Math.max(0, n - files.length)); }
  }, [antdMsg, disabled, scope, workspaceId, setPending, setUploading]);
  const handlePaste = useCallback((ev: ClipboardEvent): void => {
    const files = extractDataTransferFiles(ev.clipboardData);
    if (files.length > 0) { ev.preventDefault(); void uploadFiles(files); }
  }, [uploadFiles]);
  const removeAttachment = (id: string): void => setPending((p) => p.filter((x) => x.attachment.id !== id));
  const clearAttachments = (): void => setPending((p) => p.filter((item) => !pendingAttachments.includes(item)));
  return {
    pendingAttachments, uploadingCount, richTextMode, setRichTextMode,
    uploadFiles, handlePaste, removeAttachment, clearAttachments,
  };
}

/** 渲染手机端统一的纯文本/富文本双态输入区（含待发附件条、图片预览灯箱与左侧上传工具栏）。 */
export function MobileComposerInput(p: {
  readonly att: UseComposerAttachmentsResult; readonly value: string; readonly disabled: boolean;
  readonly canSend: boolean; readonly sending?: boolean; readonly placeholder: string;
  readonly richPlaceholder?: string; readonly sendAriaLabel: string;
  readonly onChange: (val: string) => void; readonly onSubmit: () => void;
}): JSX.Element {
  // 1. 管理预览灯箱状态、隐藏文件选择框引用与文件上传回调
  const { att } = p;
  const [preview, setPreview] = useState<PendingComposerAttachment | null>(null);
  const imgRef = useRef<HTMLInputElement | null>(null); const fileRef = useRef<HTMLInputElement | null>(null);
  const onFile = (ev: ChangeEvent<HTMLInputElement>): void => {
    if (ev.target.files?.length) void att.uploadFiles(Array.from(ev.target.files)); ev.target.value = '';
  };
  let lightbox: { readonly rawSrc: string; readonly alt: string } | undefined;
  if (preview !== null) lightbox = { rawSrc: preview.attachment.url, alt: preview.attachment.fileName };
  const richCls = att.richTextMode ? 'jb-m-composer-tools__btn is-active' : 'jb-m-composer-tools__btn';


  // 2. 组装左侧上传/富文本切换工具栏与右侧发送主按钮节点
  const tools = (
    <div className="jb-m-composer-tools">
      <input ref={imgRef} type="file" accept="image/*" multiple hidden onChange={onFile} />
      <input ref={fileRef} type="file" multiple hidden onChange={onFile} />
      <MobileIconBtn cls="jb-m-composer-tools__btn" label="上传图片" title="拍照或选图上传" disabled={p.disabled}
        onClick={() => imgRef.current?.click()} icon={<I.PictureOutlined />} />
      <MobileIconBtn cls="jb-m-composer-tools__btn" label="挂载文件附件" title="选择文件挂附件" disabled={p.disabled}
        onClick={() => fileRef.current?.click()} icon={<I.PaperClipOutlined />} />
      <MobileIconBtn cls={richCls} label="切换富文本编辑器" title="切换富文本输入" pressed={att.richTextMode}
        disabled={p.disabled} onClick={() => att.setRichTextMode(!att.richTextMode)} icon={<I.FormOutlined />} />
    </div>
  );
  const sendBtn = (
    <Button type="primary" className="jb-m-composer__send" loading={p.sending} disabled={!p.canSend}
      icon={<I.SendOutlined />} aria-label={p.sendAriaLabel} onClick={p.onSubmit} />
  );


  // 3. 渲染待发附件托盘、图片灯箱以及纯文本/富文本双态输入框
  return (
    <>
      {(att.pendingAttachments.length > 0 || att.uploadingCount > 0) && (
        <div className="jb-m-attach-tray" role="list" aria-label="待发送图片与文件附件">
          {att.uploadingCount > 0 && (
            <div className="jb-m-attach-tray__status" role="status">
              <Spin size="small" /><span>上传中 ({String(att.uploadingCount)})</span></div>)}
          {att.pendingAttachments.map((item) => {
            const a = item.attachment; const kind = a.isImage ? '图片' : '文件';
            const rm = <MobileIconBtn cls="jb-m-attach-tray__remove" label={`移除${kind} ${a.fileName}`}
              onClick={() => att.removeAttachment(a.id)} icon={<I.CloseOutlined />} />;
            if (a.isImage) {
              return <div key={a.id} className="jb-m-attach-tray__img-chip" role="listitem">
                <button type="button" className="jb-m-attach-tray__thumb-btn"
                  aria-label={`预览待发图片 ${a.fileName}`} onClick={() => setPreview(item)}>
                  <img src={resolveAttachmentHref({ rawUrl: a.url })} alt={a.fileName} /></button>{rm}</div>;
            }
            return <div key={a.id} className="jb-m-attach-tray__file-chip" role="listitem"><I.PaperClipOutlined />
              <span className="jb-m-attach-tray__file-name" title={a.fileName}>{a.fileName}</span>
              <span className="jb-m-attach-tray__file-size">{formatFileSize({ bytes: a.size })}</span>{rm}</div>;
          })}</div>)}
      <AttachmentLightbox target={lightbox} onClose={() => setPreview(null)} />
      {!att.richTextMode && (
        <div className="jb-m-composer__row">{tools}
          <Input.TextArea className="jb-m-composer__input" disabled={p.disabled} value={p.value}
            autoSize={{ minRows: 1, maxRows: 5 }} placeholder={p.placeholder}
            onChange={onEv(p.onChange)} onPaste={att.handlePaste} onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing) return;
              if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); p.onSubmit(); }
            }} />{sendBtn}</div>)}
      {att.richTextMode && (
        <div className="jb-m-composer-rte-box">
          <RichTextEditor compact disabled={p.disabled} value={p.value}
            placeholder={p.richPlaceholder ?? p.placeholder} onChange={p.onChange} />
          <div className="jb-m-composer-rte-box__foot">{tools}{sendBtn}</div></div>)}
    </>
  );
}
