/**
 * 玄圭 AI 机器人管理弹窗与新建/群聊弹窗聚合模块（BotModals）：
 * 1. BotConfigDrawer：默认居中、可自由拖动的机器人管理弹框（基础配置 + 提示词编辑 + 定时任务 + 渠道与 Webhook）；
 * 2. CreateBotModal：新建机器人 / 接入外部 Agent 弹窗（直连模型 / 外置中继 / 出站 Webhook 三模式）；
 * 3. GroupRoomModal：类微信勾选式多 AI 群聊新建与成员配置弹窗。
 */
import * as I from '@ant-design/icons';
import {
  App, Button, Checkbox, Input, InputNumber, Modal, Popconfirm, Segmented, Select, Spin, Tag, Tooltip,
} from 'antd';
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ChangeEvent, type CSSProperties, type JSX, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import * as apiClient from '../../core/ApiClient.ts';
import { ModelSearchSelect } from '../../shared/ModelSearchSelect.tsx';
import { useBotStore } from '../../stores/BotStore.ts';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import { copyTextSafe, extractErrorMessage } from '../../utils/CommonUtils.ts';
import { buildModelSelectOptions } from '../../utils/DomainUtils.ts';
import { BotChannelsSection, isValidHttpUrl, sanitizeFeishuOpenIds } from './BotChannelsSection.tsx';
import { BotSchedulerSection } from './BotSchedulerSection.tsx';
import { PRESET_BOT_AVATARS, resolveBotAvatarUrl } from './FocusStageHelpers.ts';


// ======================================= 1. 常量、通用表单原子与匹配/构造纯函数 =======================================

const DEFAULT_MODEL = 'agy_cli/gemini-4-neon-high';

interface BotConfigDraft {
  readonly name: string; readonly model: string; readonly workspace: string;
  readonly systemPrompt: string; readonly relayWorker: string; readonly avatar: string;
  readonly webhooks: readonly types.BotWebhookConfig[]; readonly feishuOpenIds: readonly string[];
}

function FormField(props: {
  readonly label: string; readonly variant: 'cfg' | 'modal'; readonly extraClass?: string;
  readonly children: ReactNode;
}): JSX.Element {
  const base = props.variant === 'cfg' ? 'jb-bot-cfg-field' : 'jb-group-modal__field';
  const lbl = props.variant === 'cfg' ? 'jb-bot-cfg-label' : 'jb-group-modal__label';
  const cls = props.extraClass ? `${base} ${props.extraClass}` : base;
  return <div className={cls}><label className={lbl}>{props.label}</label>{props.children}</div>;
}

function TextField(props: {
  readonly label: string; readonly variant: 'cfg' | 'modal'; readonly extraClass?: string;
  readonly value: string; readonly placeholder?: string; readonly maxLength?: number;
  readonly kind?: 'input' | 'password' | 'textarea';
  readonly autoSize?: { readonly minRows: number; readonly maxRows: number };
  readonly onChange: (val: string) => void;
}): JSX.Element {
  const base = {
    size: props.variant === 'cfg' ? ('small' as const) : undefined,
    value: props.value, placeholder: props.placeholder,
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => props.onChange(e.target.value),
  };
  let ctrl: JSX.Element;
  if (props.kind === 'textarea') ctrl = <Input.TextArea {...base} autoSize={props.autoSize} />;
  else if (props.kind === 'password') ctrl = <Input.Password data-sensitive="true" {...base} />;
  else ctrl = <Input {...base} maxLength={props.maxLength} />;
  return <FormField variant={props.variant} label={props.label} extraClass={props.extraClass}>{ctrl}</FormField>;
}

const buildInitialDraft = (bot: types.BotProfile): BotConfigDraft => ({
  name: bot.name, model: bot.model, workspace: bot.workspace.trim() || 'default',
  systemPrompt: typeof bot.systemPrompt === 'string' ? bot.systemPrompt : '',
  relayWorker: typeof bot.relayWorker === 'string' ? bot.relayWorker : '',
  avatar: typeof bot.avatar === 'string' ? bot.avatar : '',
  webhooks: bot.webhooks !== undefined ? bot.webhooks.map((item) => ({ ...item })) : [],
  feishuOpenIds: bot.feishuOpenIds !== undefined ? [...bot.feishuOpenIds] : [],
});

function buildWorkspaceOptions(
  workspaces: readonly { readonly id: string; readonly name: string }[], currentWs: string,
): Array<{ readonly value: string; readonly label: string }> {
  const options: Array<{ readonly value: string; readonly label: string }> = [];
  const seen = new Set<string>();
  for (const ws of workspaces) {
    if (!seen.has(ws.id)) { seen.add(ws.id); options.push({ value: ws.id, label: `${ws.name} (${ws.id})` }); }
  }
  const cleanCur = currentWs.trim();
  if (cleanCur.length > 0 && !seen.has(cleanCur)) {
    seen.add(cleanCur); options.unshift({ value: cleanCur, label: `${cleanCur} (当前配置)` });
  }
  if (!seen.has('default')) options.push({ value: 'default', label: '默认工作区 (default)' });
  return options;
}

function resolveDefaultModelId(models: readonly types.ModelOptionItem[]): string {
  if (models.length === 0 || models.some((item) => item.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
  return models[0]?.id ?? DEFAULT_MODEL;
}

function describeBotChannelBadge(bot: types.BotProfile): string {
  if ((bot.webhooks ?? []).some((h) => h.enabled && h.url.trim().length > 0)) return 'Webhook';
  const relay = typeof bot.relayWorker === 'string' ? bot.relayWorker.trim() : '';
  if (relay.length > 0) return `中继 · ${relay}`;
  if (bot.model.startsWith('external/')) return `中继 · ${bot.model.slice(9)}`;
  if (bot.model.startsWith('agy_cli/')) return `agy_cli · ${bot.model.slice(8)}`;
  return bot.model;
}

function findMatchedByIdentity<T extends { readonly id: string; readonly name: string; readonly botId?: string }>(
  list: readonly T[], matcher: { readonly botId?: string; readonly id: string; readonly name: string },
): T | undefined {
  if (matcher.botId !== undefined && matcher.botId.length > 0) {
    const hit = list.find((item) => item.botId === matcher.botId || item.id === matcher.botId);
    if (hit !== undefined) return hit;
  }
  return list.find((item) => item.id === matcher.id || item.botId === matcher.id)
    ?? list.find((item) => item.name === matcher.name);
}

function buildMemberFromBot(bot: types.BotProfile, existing?: apiClient.GroupMemberSpec): apiClient.GroupMemberSpec {
  const base = {
    id: bot.id, botId: bot.id, name: bot.name, workerId: '', webhookUrl: '',
    webhookProxy: '', webhookToken: '', enabled: true,
  };
  const hook = (bot.webhooks ?? []).find((h) => h.enabled && h.url.trim().length > 0);
  if (hook !== undefined) {
    return {
      ...base, mode: 'webhook', webhookUrl: hook.url,
      webhookProxy: typeof hook.proxy === 'string' ? hook.proxy : '',
      webhookToken: typeof hook.token === 'string' ? hook.token : '',
    };
  }
  let relayWid = typeof bot.relayWorker === 'string' ? bot.relayWorker.trim() : '';
  if (relayWid.length === 0 && bot.model.startsWith('external/')) relayWid = bot.model.slice(9).trim();
  if (relayWid.length > 0) return { ...base, mode: 'relay', workerId: relayWid };
  if (existing !== undefined && existing.workerId.length > 0) {
    return { ...existing, botId: bot.id, name: bot.name, enabled: true };
  }
  return { ...base, mode: 'bot' };
}


// ======================================= 2. 机器人专属配置管理弹框（BotConfigDrawer） =======================================

const MODAL_EDGE_PAD = 10;

function clampCfgModalPos(
  x: number, y: number, w: number, h: number,
): { readonly x: number; readonly y: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const maxX = Math.max(MODAL_EDGE_PAD, vw - w - MODAL_EDGE_PAD);
  const maxY = Math.max(MODAL_EDGE_PAD, vh - h - MODAL_EDGE_PAD);
  return {
    x: Math.max(MODAL_EDGE_PAD, Math.min(maxX, Math.round(x))),
    y: Math.max(MODAL_EDGE_PAD, Math.min(maxY, Math.round(y))),
  };
}

function computeCenteredCfgModalPos(w: number, h: number): { readonly x: number; readonly y: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  return clampCfgModalPos(Math.round((vw - w) / 2), Math.round((vh - h) / 2), w, h);
}

/** 渲染默认居中、可自由拖动的机器人管理弹框（基础配置 + 定时任务 + 渠道与 Webhook）。 */
export function BotConfigDrawer(props: {
  readonly open: boolean; readonly onClose: () => void;
}): JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const { bots, models, selectedBotId, loadBots } = useBotStore();
  const { workspaces, loadWorkspaces } = useWorkspaceStore();
  const selectedBot = useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  const activeBotKey = selectedBot?.id ?? '';

  const [draft, setDraft] = useState<BotConfigDraft>({
    name: '', model: '', workspace: 'default', systemPrompt: '', relayWorker: '',
    avatar: '', webhooks: [], feishuOpenIds: [],
  });
  const setD = (patch: Partial<BotConfigDraft>): void => setDraft((p) => ({ ...p, ...patch }));
  const [saving, setSaving] = useState(false);
  const [feishuApps, setFeishuApps] = useState<readonly types.FeishuAppStatus[]>([]);
  const [promptModal, setPromptModal] = useState({ path: '', text: '', loading: false, saving: false });
  const [modalPos, setModalPos] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const promptSeqRef = useRef(0);
  const syncedRef = useRef({ open: false, botId: '' });
  const modalRef = useRef<HTMLElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const wasOpenRef = useRef(false);
  const promptPathRef = useRef('');
  promptPathRef.current = promptModal.path;
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  const measureModalSize = (): { readonly w: number; readonly h: number } => {
    const el = modalRef.current;
    if (!el) {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
      return { w: Math.min(580, vw - 28), h: Math.min(Math.round(vh * 0.84), 760) };
    }
    const rect = el.getBoundingClientRect();
    return {
      w: el.offsetWidth || Math.round(rect.width),
      h: el.offsetHeight || Math.round(rect.height),
    };
  };

  useLayoutEffect(() => {
    if (!props.open || activeBotKey.length === 0) {
      wasOpenRef.current = false;
      dragCleanupRef.current?.();
      setDragging(false);
      setModalPos(null);
      return undefined;
    }
    const el = modalRef.current;
    if (!el) return undefined;
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      const { w, h } = measureModalSize();
      setModalPos(computeCenteredCfgModalPos(w, h));
    }
    const reclamp = (): void => {
      const { w, h } = measureModalSize();
      setModalPos((prev) => {
        if (prev === null) return computeCenteredCfgModalPos(w, h);
        const clamped = clampCfgModalPos(prev.x, prev.y, w, h);
        if (clamped.x === prev.x && clamped.y === prev.y) return prev;
        return clamped;
      });
    };
    window.addEventListener('resize', reclamp);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(reclamp);
      ro.observe(el);
    }
    return () => {
      window.removeEventListener('resize', reclamp);
      ro?.disconnect();
    };
  }, [props.open, activeBotKey]);

  useEffect(() => {
    if (!props.open || activeBotKey.length === 0) return undefined;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape' || ev.isComposing || ev.defaultPrevented) return;
      if (promptPathRef.current.length > 0) return;
      ev.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [props.open, activeBotKey]);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const handleOpenPromptFile = async (relPath: string): Promise<void> => {
    const mySeq = ++promptSeqRef.current;
    setPromptModal({ path: relPath, text: '', loading: true, saving: false });
    try {
      const res = await apiClient.readPromptFile({ path: relPath });
      if (mySeq !== promptSeqRef.current) return;
      setPromptModal({ path: relPath, text: res.content, loading: false, saving: false });
    } catch (err: unknown) {
      if (mySeq !== promptSeqRef.current) return;
      void antdMsg.error(extractErrorMessage({ err, fallback: `无法读取 ${relPath}` }));
      setPromptModal({ path: '', text: '', loading: false, saving: false });
    }
  };

  const handleSavePromptFile = async (): Promise<void> => {
    if (promptModal.path.length === 0 || promptModal.loading || promptModal.saving) return;
    setPromptModal((p) => ({ ...p, saving: true }));
    try {
      await apiClient.savePromptFile({ path: promptModal.path, content: promptModal.text });
      void antdMsg.success(`已保存 ${promptModal.path}`);
      setPromptModal({ path: '', text: '', loading: false, saving: false });
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '保存提示词文件失败' }));
      setPromptModal((p) => ({ ...p, saving: false }));
    }
  };

  useEffect(() => {
    if (!props.open || selectedBot === undefined) { syncedRef.current = { open: props.open, botId: '' }; return; }
    if (syncedRef.current.open && syncedRef.current.botId === selectedBot.id) return;
    syncedRef.current = { open: true, botId: selectedBot.id };
    setDraft(buildInitialDraft(selectedBot));
  }, [props.open, selectedBot]);

  useEffect(() => {
    if (!props.open) return undefined;
    let cancelled = false;
    if (workspaces.length === 0) void loadWorkspaces({ silent: true });
    void apiClient.fetchFeishuStatus({ silent: true }).then(
      (snap) => { if (!cancelled) setFeishuApps(snap.apps); },
      () => { if (!cancelled) setFeishuApps([]); },
    );
    return () => { cancelled = true; };
  }, [props.open, selectedBotId, workspaces.length, loadWorkspaces]);

  if (!props.open || selectedBot === undefined) return null;

  const isDirty = JSON.stringify(draft) !== JSON.stringify(buildInitialDraft(selectedBot));
  const modelOptions = buildModelSelectOptions({
    models, defaultModel: selectedBot.model, preferredModel: draft.model,
  });
  const workspaceOptions = buildWorkspaceOptions(workspaces, draft.workspace);
  const promptDirText = (typeof selectedBot.promptDir === 'string' && selectedBot.promptDir.trim()) || 'prompts/';
  let promptFilesList: readonly string[] = ['prompts/01_dsh_base.md', 'prompts/02_jimu_override.md'];
  if (Array.isArray(selectedBot.promptFiles) && selectedBot.promptFiles.length > 0) {
    promptFilesList = selectedBot.promptFiles;
  }

  const handleSaveConfig = async (): Promise<void> => {
    if (saving) return;
    const cleanName = draft.name.trim();
    if (cleanName.length === 0) { void antdMsg.warning('机器人显示名称不能为空'); return; }
    const sanitizedWebhooks: types.BotWebhookConfig[] = [];
    for (const item of draft.webhooks) {
      const whName = item.name.trim(); const whUrl = item.url.trim();
      if (whName.length === 0) { void antdMsg.warning('请填写所有 Webhook 名称，或删除空行'); return; }
      if (!isValidHttpUrl(whUrl)) {
        void antdMsg.warning(`Webhook「${whName}」的 URL 必须为合法的 http:// 或 https:// 地址`); return;
      }
      const nextHook: { id: string; name: string; url: string; enabled: boolean; proxy?: string; token?: string } = {
        id: item.id, name: whName, url: whUrl, enabled: item.enabled,
      };
      if (typeof item.proxy === 'string' && item.proxy.trim().length > 0) nextHook.proxy = item.proxy.trim();
      if (typeof item.token === 'string' && item.token.trim().length > 0) nextHook.token = item.token.trim();
      sanitizedWebhooks.push(nextHook);
    }
    const clean = {
      name: cleanName, model: draft.model.trim(), workspace: draft.workspace.trim() || 'default',
      relayWorker: draft.relayWorker.trim(), avatar: draft.avatar.trim(), webhooks: sanitizedWebhooks,
    };
    setSaving(true);
    try {
      await apiClient.patchBotConfig({
        botId: selectedBot.id, ...clean, systemPrompt: draft.systemPrompt, feishuOpenIds: draft.feishuOpenIds,
      });
      if (useBotStore.getState().selectedBotId === selectedBot.id) {
        // 草稿对象每次编辑都换引用，只确认这次提交的快照。
        setDraft((current) => current === draft ? { ...current, ...clean } : current);
      }
      await loadBots({ silent: true });
      void antdMsg.success(`已保存 ${clean.name} 的配置`);
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '保存机器人配置失败' }));
    } finally { setSaving(false); }
  };

  const handleHeaderDoubleClick = (ev: ReactMouseEvent<HTMLElement>): void => {
    if ((ev.target as HTMLElement).closest('button, input, textarea, a') !== null) return;
    const { w, h } = measureModalSize();
    setModalPos(computeCenteredCfgModalPos(w, h));
  };

  const handleHeaderPointerDown = (ev: ReactPointerEvent<HTMLElement>): void => {
    if (ev.button !== 0 || dragCleanupRef.current !== null) return;
    if ((ev.target as HTMLElement).closest('button, input, textarea, a') !== null) return;
    const el = modalRef.current;
    if (!el) return;
    ev.preventDefault();
    const rect = el.getBoundingClientRect();
    const startLeft = modalPos?.x ?? Math.round(rect.left);
    const startTop = modalPos?.y ?? Math.round(rect.top);
    const startX = ev.clientX;
    const startY = ev.clientY;
    const modalW = el.offsetWidth || Math.round(rect.width);
    const modalH = el.offsetHeight || Math.round(rect.height);
    const { pointerId, currentTarget } = ev;
    currentTarget.setPointerCapture(pointerId);
    setDragging(true);
    const onMove = (moveEv: PointerEvent): void => {
      if (moveEv.pointerId !== pointerId) return;
      const next = clampCfgModalPos(
        startLeft + (moveEv.clientX - startX),
        startTop + (moveEv.clientY - startY),
        modalW,
        modalH,
      );
      setModalPos(next);
    };
    const finish = (event?: Event): void => {
      if (event instanceof PointerEvent && event.pointerId !== pointerId) return;
      dragCleanupRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      currentTarget.removeEventListener('lostpointercapture', finish);
      if (currentTarget.hasPointerCapture(pointerId)) currentTarget.releasePointerCapture(pointerId);
      setDragging(false);
    };
    dragCleanupRef.current = finish;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    currentTarget.addEventListener('lostpointercapture', finish);
  };

  if (typeof document === 'undefined') return null;

  const modalClass = dragging ? 'jb-bot-cfg-modal is-dragging' : 'jb-bot-cfg-modal';
  const headerClass = dragging ? 'jb-bot-cfg-modal__header is-dragging' : 'jb-bot-cfg-modal__header';
  let modalStyle: CSSProperties = { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' };
  if (modalPos !== null) modalStyle = { left: modalPos.x, top: modalPos.y };
  const avatarUrl = resolveBotAvatarUrl({ ...selectedBot, avatar: draft.avatar });

  return createPortal(
    <>
      <div className="jb-bot-cfg-backdrop" aria-hidden="true"
        onClick={(ev) => {
          if (ev.target === ev.currentTarget && !isDirty && !saving) props.onClose();
        }} />
      <section ref={modalRef} className={modalClass} style={modalStyle}
        role="dialog" aria-modal="true" aria-label="机器人专属配置与定时任务管理弹窗">
        <header className={headerClass} title="按住拖动弹框位置（双击恢复居中）"
          onPointerDown={handleHeaderPointerDown} onDoubleClick={handleHeaderDoubleClick}>
          <div className="jb-bot-config-pane__title-wrap">
            <I.HolderOutlined className="jb-bot-cfg-modal__grip" aria-hidden="true" />
            <span className="jb-bot-config-pane__avatar" aria-hidden="true">
              <img className="jb-avatar-gif" src={avatarUrl} alt="" />
            </span>
            <div className="jb-bot-config-pane__titles">
              <span className="jb-bot-config-pane__title">{selectedBot.name}</span>
              <span className="jb-bot-config-pane__sub">配置 · 定时任务 · 渠道管理</span></div>
            {isDirty && <Tag color="warning" className="jb-tag-tight">未保存</Tag>}</div>
          <Tooltip title="关闭机器人管理弹窗">
            <Button size="small" type="text" icon={<I.CloseOutlined />} aria-label="关闭机器人管理弹窗"
              onClick={props.onClose} /></Tooltip></header>

        <div className="jb-bot-cfg-modal__body">
        <section className="jb-bot-cfg-section" aria-label="机器人基础配置">
          <div className="jb-bot-cfg-section__head">
            <span className="jb-bot-cfg-section__title">
              <I.SettingOutlined className="jb-icon-cyan" /><span>基础配置</span></span>
            <span className="jb-bot-cfg-section__tip">写回 config.yaml</span></div>
          <FormField variant="cfg" label="Bot ID（只读）">
            <div className="jb-bot-cfg-id-row">
              <code className="jb-bot-cfg-id-code">{selectedBot.id}</code>
              <Tooltip title="复制 Bot ID">
                <Button size="small" type="text" icon={<I.CopyOutlined />} aria-label="复制 Bot ID"
                  onClick={() => void copyTextSafe({ text: selectedBot.id }).then((ok) => {
                    if (ok) void antdMsg.success('已复制 Bot ID');
                  })} /></Tooltip></div></FormField>
          <TextField variant="cfg" label="显示名称" value={draft.name} placeholder="输入机器人展示名称…"
            onChange={(name) => setD({ name })} />
          <FormField variant="cfg" label="Q版动态头像（GIF）">
            <div className="jb-avatar-picker">
              {PRESET_BOT_AVATARS.map((preset) => (
                <Tooltip key={preset.id} title={preset.label}>
                  <button type="button" className="jb-avatar-picker__item"
                    data-active={draft.avatar.trim() === preset.url} aria-label={`选择头像：${preset.label}`}
                    onClick={() => setD({ avatar: preset.url })}>
                    <img className="jb-avatar-gif" src={preset.url} alt={preset.label} /></button></Tooltip>
              ))}
              <Button size="small" type="text" onClick={() => setD({ avatar: '' })}>自动默认</Button></div>
            <Input size="small" value={draft.avatar}
              placeholder="留空按人设自动匹配，或填 ./avatars/qbot-*.gif / https://..."
              onChange={(ev) => setD({ avatar: ev.target.value })} /></FormField>
          <FormField variant="cfg" label="默认模型">
            <ModelSearchSelect size="small" className="jb-full-width" value={draft.model} options={modelOptions}
              placeholder="选择默认模型…" onChange={(model) => setD({ model })} /></FormField>
          <FormField variant="cfg" label="默认工作区">
            <Select size="small" showSearch={{ optionFilterProp: 'label' }} className="jb-full-width"
              value={draft.workspace} options={workspaceOptions} placeholder="选择默认工作区…"
              onChange={(v) => { if (typeof v === 'string') setD({ workspace: v }); }} /></FormField>
          <TextField variant="cfg" kind="textarea" label="系统提示词（systemPrompt）" value={draft.systemPrompt}
            autoSize={{ minRows: 3, maxRows: 8 }} placeholder="填写该机器人的专属系统提示词指令…"
            onChange={(systemPrompt) => setD({ systemPrompt })} />
          <div className="jb-bot-prompt-files">
            <div className="jb-bot-prompt-files__dir">
              <I.FolderOpenOutlined className="jb-icon-cyan" /><span>提示词目录：</span>
              <Tooltip title="点击在文件管理器中打开 prompts/ 文件夹">
                <button type="button" className="jb-bot-prompt-dir-btn"
                  onClick={() => void apiClient.openPromptsDirectory().catch((err: unknown) => {
                    void antdMsg.error(extractErrorMessage({ err, fallback: '打开 prompts 目录失败' }));
                  })}><code>{promptDirText}</code></button></Tooltip></div>
            <div className="jb-bot-prompt-files__list">
              {promptFilesList.map((filePath) => (
                <Tooltip key={filePath} title="点击查看或编辑此提示词文件">
                  <button type="button" className="jb-bot-prompt-file-chip jb-bot-prompt-file-chip--clickable"
                    onClick={() => void handleOpenPromptFile(filePath)}>
                    <I.FileMarkdownOutlined /><span>{filePath}</span></button></Tooltip>
              ))}</div></div></section>

        <BotSchedulerSection key={selectedBot.id} botId={selectedBot.id}
          defaultWorkspace={draft.workspace} workspaces={workspaces} />
        <BotChannelsSection botId={selectedBot.id} feishuBinding={selectedBot.feishu} feishuApps={feishuApps}
          relayWorker={draft.relayWorker} webhooks={draft.webhooks} feishuOpenIds={draft.feishuOpenIds}
          onChangeRelayWorker={(relayWorker) => setD({ relayWorker })}
          onChangeWebhooks={(webhooks) => setD({ webhooks })}
          onChangeFeishuOpenIds={(feishuOpenIds) => setD({ feishuOpenIds })} /></div>

        <footer className="jb-bot-cfg-modal__footer">
          <Button size="small" disabled={!isDirty || saving}
            onClick={() => setDraft(buildInitialDraft(selectedBot))}>还原改动</Button>
          <Button size="small" type="primary" icon={<I.SaveOutlined />} loading={saving}
            onClick={() => void handleSaveConfig()}>保存配置</Button></footer></section>

      <Modal open={promptModal.path.length > 0} title={`提示词文件：${promptModal.path}`} width={680}
        okText="保存修改" cancelText="关闭" confirmLoading={promptModal.saving}
        okButtonProps={{ disabled: promptModal.loading }}
        onCancel={() => {
          promptSeqRef.current += 1; setPromptModal({ path: '', text: '', loading: false, saving: false });
        }} onOk={() => void handleSavePromptFile()}>
        {promptModal.loading && <Spin size="small" />}
        {!promptModal.loading && (
          <Input.TextArea value={promptModal.text} autoSize={{ minRows: 12, maxRows: 22 }}
            style={{ fontFamily: 'monospace', fontSize: 12.5 }}
            onChange={(ev) => setPromptModal((p) => ({ ...p, text: ev.target.value }))} />)}</Modal>
    </>,
    document.body,
  );
}


// ===================================== 3. 新建机器人 / 接入外部 Agent 弹窗（CreateBotModal） =====================================

/** 渲染新建机器人 / 接入外部 Agent 站内弹窗（支持直连模型 / 外置中继 / 出站 Webhook）。 */
export function CreateBotModal(props: {
  readonly open: boolean; readonly onClose: () => void;
  readonly onCreated: (input: { readonly bot: types.BotProfile }) => void;
}): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const models = useBotStore((s) => s.models);
  const initForm = (list: readonly types.ModelOptionItem[]) => ({
    name: '', kind: 'model' as 'model' | 'relay' | 'webhook', model: resolveDefaultModelId(list),
    relayWorker: '', webhookUrl: '', webhookProxy: 'http://127.0.0.1:7892', webhookToken: '',
    systemPrompt: '', feishuOpenIds: [] as readonly string[],
  });
  const [form, setForm] = useState(() => initForm(models));
  const setF = (patch: Partial<typeof form>): void => setForm((p) => ({ ...p, ...patch }));
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => { if (props.open) setForm(initForm(useBotStore.getState().models)); }, [props.open]);
  const modelOptions = useMemo(() => models.map((item) => ({ value: item.id, label: item.id })), [models]);

  const handleSubmit = async (): Promise<void> => {
    if (submitting) return;
    const cleanName = apiClient.sanitizeDisplayName({ raw: form.name });
    if (cleanName.length === 0) {
      void antdMsg.warning('名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字'); return;
    }
    let finalModel = form.model.trim(); let finalRelay = '';
    const finalWebhooks: types.BotWebhookConfig[] = [];
    if (form.kind === 'model' && finalModel.length === 0) { void antdMsg.warning('请选择一个默认模型'); return; }
    if (form.kind === 'relay') {
      finalRelay = form.relayWorker.trim();
      if (finalRelay.length === 0) {
        void antdMsg.warning('外置中继模式请填写 Worker ID（如 XiaoHe / Claude / Qoder）'); return;
      }
      finalModel = `external/${finalRelay}`;
    }
    if (form.kind === 'webhook') {
      const cleanUrl = form.webhookUrl.trim();
      if (!isValidHttpUrl(cleanUrl)) {
        void antdMsg.warning('出站 Webhook 地址必须为合法的 http:// 或 https:// URL'); return;
      }
      finalWebhooks.push({
        id: `wh_${String(Date.now()).slice(-6)}`, name: `${cleanName} Webhook`, url: cleanUrl, enabled: true,
        proxy: form.webhookProxy.trim() || undefined, token: form.webhookToken.trim() || undefined,
      });
    }
    setSubmitting(true);
    try {
      const res = await apiClient.createBotProfile({
        name: cleanName, model: finalModel, workspace: 'default', systemPrompt: form.systemPrompt.trim(),
        relayWorker: finalRelay, webhooks: finalWebhooks, feishuOpenIds: form.feishuOpenIds,
      });
      void antdMsg.success(`已创建联系人「${cleanName}」，现在可直接单聊或拉入群聊`);
      props.onCreated({ bot: res.bot }); props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '创建机器人失败' }));
    } finally { setSubmitting(false); }
  };

  return (
    <Modal open={props.open} width={520} okText="创建并加入联系人" cancelText="取消" confirmLoading={submitting}
      onCancel={props.onClose} onOk={() => void handleSubmit()} destroyOnHidden
      title={<span className="jb-group-modal__title"><I.RobotOutlined /><span>新建机器人 / 接入外部 Agent</span></span>}>
      <div className="jb-group-modal__body">
        <TextField variant="modal" label="名称" value={form.name} maxLength={48}
          placeholder="例如：韩信、Qoder、Grok Bot、生财调研官" onChange={(name) => setF({ name })} />
        <FormField variant="modal" label="接入方式">
          <Segmented block value={form.kind} options={[
            { label: '直连模型 / agy_cli', value: 'model' },
            { label: '外置中继 (长轮询)', value: 'relay' },
            { label: '出站 Webhook', value: 'webhook' },
          ]} onChange={(v) => { if (v === 'model' || v === 'relay' || v === 'webhook') setF({ kind: v }); }} />
        </FormField>
        {form.kind === 'model' && (
          <FormField variant="modal" label="默认模型">
            <ModelSearchSelect className="jb-full-width" value={form.model} options={modelOptions}
              placeholder="选择默认模型…" onChange={(model) => setF({ model })} /></FormField>)}
        {form.kind === 'relay' && (
          <TextField variant="modal" label="外置中继 Worker ID" value={form.relayWorker}
            placeholder="例如：XiaoHe / Claude / Qoder（外部脚本按此 ID 长轮询拉取）"
            onChange={(relayWorker) => setF({ relayWorker })} />)}
        {form.kind === 'webhook' && (
          <>
            <TextField variant="modal" label="Webhook 推送地址" value={form.webhookUrl}
              placeholder="https://... 对方提供的入站 Webhook 地址" onChange={(webhookUrl) => setF({ webhookUrl })} />
            <TextField variant="modal" label="HTTP 代理（可选）" value={form.webhookProxy}
              placeholder="如 http://127.0.0.1:7892（走 Clash 节点，直连留空）"
              onChange={(webhookProxy) => setF({ webhookProxy })} />
            <TextField variant="modal" kind="password" label="Bearer Token（可选）" value={form.webhookToken}
              placeholder="对方要求鉴权时填写" onChange={(webhookToken) => setF({ webhookToken })} /></>)}
        <FormField variant="modal" label="关联飞书 OpenID / 群 ChatID（可选，支持多个）">
          <Select mode="tags" className="jb-full-width" tokenSeparators={[',', ' ', '\n', '，', ';']}
            value={[...form.feishuOpenIds]}
            placeholder="输入 ou_xxx（个人）或 oc_xxx（群聊），回车添加，命中消息将归入本机器人"
            onChange={(vals) => { if (Array.isArray(vals)) setF({ feishuOpenIds: sanitizeFeishuOpenIds(vals) }); }} />
        </FormField>
        <TextField variant="modal" kind="textarea" label="专属定位 / 系统提示词（可选）" value={form.systemPrompt}
          autoSize={{ minRows: 2, maxRows: 5 }}
          placeholder="例如：负责生财有术航海调研与复盘总结，结论先行、直接给可执行动作。"
          onChange={(systemPrompt) => setF({ systemPrompt })} /></div></Modal>
  );
}


// ======================================= 4. 多 AI 群聊新建与成员配置弹窗（GroupRoomModal） =======================================

/** 渲染纯联系人勾选式的多 AI 群聊新建/管理弹窗（复用各机器人单聊配置）。 */
export function GroupRoomModal(props: {
  readonly open: boolean; readonly editingGroup: apiClient.GroupRoomItem | null; readonly onClose: () => void;
  readonly onSaved: (input: { readonly group: apiClient.GroupRoomItem; readonly isNew: boolean }) => void;
  readonly onDeleted?: (input: { readonly groupId: string }) => void;
  readonly onRequestCreateBot?: () => void;
}): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const bots = useBotStore((s) => s.bots);
  const [groupName, setGroupName] = useState('');
  const [maxAiHops, setMaxAiHops] = useState<number>(apiClient.DEFAULT_GROUP_MAX_AI_HOPS);
  const [selectedBotIds, setSelectedBotIds] = useState<readonly string[]>([]);
  const [searchText, setSearchText] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const isEditing = props.editingGroup !== null;

  useEffect(() => {
    if (!props.open) return;
    const latestBots = useBotStore.getState().bots;
    setSearchText('');
    if (props.editingGroup === null) {
      setGroupName(''); setMaxAiHops(apiClient.DEFAULT_GROUP_MAX_AI_HOPS); setSelectedBotIds([]); return;
    }
    setGroupName(props.editingGroup.name); setMaxAiHops(props.editingGroup.maxAiHops);
    const matchedIds: string[] = [];
    for (const m of props.editingGroup.members) {
      if (!m.enabled) continue;
      const found = findMatchedByIdentity(latestBots, m);
      if (found !== undefined && !matchedIds.includes(found.id)) matchedIds.push(found.id);
    }
    setSelectedBotIds(matchedIds);
  }, [props.open, props.editingGroup]);

  const filteredBots = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (q.length === 0) return bots;
    return bots.filter((b) => b.name.toLowerCase().includes(q) || b.id.toLowerCase().includes(q));
  }, [bots, searchText]);

  const handleSave = async (): Promise<void> => {
    if (saving || deleting) return;
    const cleanName = apiClient.sanitizeDisplayName({ raw: groupName });
    if (cleanName.length === 0) {
      void antdMsg.warning('群聊名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字'); return;
    }
    if (selectedBotIds.length === 0) { void antdMsg.warning('请至少勾选 1 位机器人联系人加入群聊'); return; }
    const prevMembers = props.editingGroup?.members ?? [];
    const nextMembers: apiClient.GroupMemberSpec[] = [];
    for (const bid of selectedBotIds) {
      const bot = bots.find((b) => b.id === bid);
      if (bot === undefined) continue;
      const existing = findMatchedByIdentity(prevMembers, { botId: bot.id, id: bot.id, name: bot.name });
      nextMembers.push(buildMemberFromBot(bot, existing));
    }
    setSaving(true);
    try {
      if (props.editingGroup !== null) {
        const updated = await apiClient.updateGroup({
          groupId: props.editingGroup.id, name: cleanName, maxAiHops, members: nextMembers,
        });
        void antdMsg.success(`已更新群聊「${updated.name}」`); props.onSaved({ group: updated, isNew: false });
      } else {
        const created = await apiClient.createGroup({ name: cleanName, maxAiHops, members: nextMembers });
        void antdMsg.success(`已创建多 AI 群聊「${created.name}」`); props.onSaved({ group: created, isNew: true });
      }
      props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '保存群聊配置失败' }));
    } finally { setSaving(false); }
  };

  const handleDelete = async (): Promise<void> => {
    if (props.editingGroup === null || saving || deleting) return;
    const { id: targetId, name: targetName } = props.editingGroup;
    setDeleting(true);
    try {
      await apiClient.deleteGroup({ groupId: targetId });
      void antdMsg.success(`已删除群聊「${targetName}」`);
      props.onDeleted?.({ groupId: targetId }); props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '删除群聊失败' }));
    } finally { setDeleting(false); }
  };

  return (
    <Modal open={props.open} width={540} onCancel={props.onClose} destroyOnHidden
      title={<span className="jb-group-modal__title">
        <I.TeamOutlined /><span>{isEditing ? '群聊设置与成员' : '发起多 AI 群聊'}</span></span>}
      footer={
        <div className="jb-group-modal__footer">
          <div className="jb-group-modal__footer-left">
            {isEditing && (
              <Popconfirm title="确认删除此群聊？" description="删除后仅移除群配置，历史消息归档仍保留在磁盘。"
                okText="确认删除" cancelText="取消" onConfirm={() => void handleDelete()}>
                <Button danger type="text" loading={deleting} disabled={saving}
                  icon={<I.DeleteOutlined />}>删除群聊</Button></Popconfirm>)}</div>
          <div className="jb-group-modal__footer-right">
            <Button disabled={saving || deleting} onClick={props.onClose}>取消</Button>
            <Button type="primary" loading={saving} disabled={deleting} onClick={() => void handleSave()}>
              {isEditing ? '保存修改' : '创建群聊'}</Button></div></div>
      }>
      <div className="jb-group-modal__body">
        <div className="jb-group-modal__top-grid">
          <TextField variant="modal" extraClass="jb-group-modal__field--grow" label="群聊名称" value={groupName}
            maxLength={48} placeholder="例如：生财航海多AI群（不允许空或纯符号）" onChange={setGroupName} />
          <FormField variant="modal" extraClass="jb-group-modal__field--hops" label="AI 互聊上限（轮）">
            <InputNumber min={0} max={10} value={maxAiHops} className="jb-full-width" onChange={(v) => {
              if (typeof v === 'number' && Number.isFinite(v)) setMaxAiHops(Math.max(0, Math.min(10, Math.trunc(v))));
            }} /></FormField></div>
        <div className="jb-group-modal__picker-head">
          <span className="jb-group-modal__label">
            选择群成员（已选 {String(selectedBotIds.length)} / {String(bots.length)}）</span>
          {props.onRequestCreateBot !== undefined && (
            <button type="button" className="jb-bot-guide-link"
              onClick={() => { props.onClose(); props.onRequestCreateBot?.(); }}>
              <I.PlusOutlined /><span>新建机器人 / 外部 Agent</span></button>)}</div>
        <Input size="small" allowClear prefix={<I.SearchOutlined />}
          placeholder="搜索已有机器人联系人（如 萧何、韩信、Qoder）"
          value={searchText} onChange={(ev) => setSearchText(ev.target.value)} />
        <div className="jb-group-picker-list" role="group" aria-label="机器人联系人选择列表">
          {filteredBots.map((bot) => {
            const checked = selectedBotIds.includes(bot.id);
            const badge = describeBotChannelBadge(bot);
            return (
              <button key={bot.id} type="button" className="jb-group-picker-row" data-selected={checked}
                onClick={() => setSelectedBotIds((prev) => (
                  prev.includes(bot.id) ? prev.filter((id) => id !== bot.id) : [...prev, bot.id]
                ))}>
                <Checkbox checked={checked} />
                <span className="jb-group-picker-row__avatar" aria-hidden="true">
                  {bot.name.trim().slice(0, 1) || '玄'}</span>
                <span className="jb-group-picker-row__info">
                  <span className="jb-group-picker-row__name">{bot.name}</span>
                  <span className="jb-group-picker-row__badge" title={badge}>{badge}</span></span></button>
            );
          })}</div>
        <div className="jb-group-modal__hint">
          提示：群内直接复用各机器人在单聊设置中配好的模型 / agy_cli / 外置中继 / Webhook，无需在此重复填写。</div></div>
    </Modal>
  );
}
