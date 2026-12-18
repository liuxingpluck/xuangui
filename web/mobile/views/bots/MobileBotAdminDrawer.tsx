/**
 * 积木 AI 独立手机端机器人全屏管理抽屉组件（`MobileBotAdminDrawer`）。
 * 1. 核心职责：集中提供机器人基础配置（名称/模型/工作区/系统提示词与 prompts 目录）、定时任务与飞书/中继/Webhook 渠道管理。
 * 2. 保存与同步：底部安全区提供「还原改动」与「保存配置」，写回 `config.yaml` 并立即刷新 `BotStore`。
 * 3. 挂载方：`web/mobile/views/bots/MobileBotsView.tsx`，复用 `BotSchedulerSection` 与 `BotChannelsSection`。
 */
import * as I from '@ant-design/icons';
import { App as AntdApp, Button, Input, Tag } from 'antd';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { fetchFeishuStatus, patchBotConfig } from '../../../core/ApiClient.ts';
import { BotChannelsSection } from '../../../plugins/bots-chat/BotChannelsSection.tsx';
import { BotSchedulerSection } from '../../../plugins/bots-chat/BotSchedulerSection.tsx';
import { useBotStore } from '../../../stores/BotStore.ts';
import { useWorkspaceStore } from '../../../stores/WorkspaceStore.ts';
import type { BotProfile, BotWebhookConfig, FeishuAppStatus } from '../../../types/Types.ts';
import { buildModelSelectOptions } from '../../../utils/DomainUtils.ts';
import {
  copyWithToast, getAvatarChar, MobileField, MobileFullDrawer, MobileIconBtn, MobileSelect, onEv, runWithToast,
} from '../../shared/MobileSharedParts.tsx';


// ======================================= 草稿数据结构、默认常量与选项构造辅助 =======================================

/** 机器人基础配置可编辑草稿结构与默认值。 */
interface BotAdminDraft {
  /** 机器人展示名称 */
  readonly name: string;
  /** 机器人默认绑定模型标识 */
  readonly model: string;
  /** 机器人默认工作区 ID */
  readonly workspace: string;
  /** 机器人附加系统提示词正文 */
  readonly systemPrompt: string;
  /** 关联的外置中继 Worker 标识 */
  readonly relayWorker: string;
  /** 配置的外部 Webhook 回调列表 */
  readonly webhooks: readonly BotWebhookConfig[];
}
const EMPTY_DRAFT: BotAdminDraft = {
  name: '', model: '', workspace: 'default', systemPrompt: '', relayWorker: '', webhooks: [],
};
const DEFAULT_PROMPT_FILES: readonly string[] = ['prompts/01_dsh_base.md', 'prompts/02_jimu_override.md'];

/** 校验并标准化机器人基础配置快照字段。 */
function buildInitialDraft(bot: BotProfile): BotAdminDraft {
  const webhooks: readonly BotWebhookConfig[] = bot.webhooks ? bot.webhooks.map((w) => ({ ...w })) : [];
  return {
    name: bot.name, model: bot.model, workspace: bot.workspace.trim() || 'default',
    systemPrompt: typeof bot.systemPrompt === 'string' ? bot.systemPrompt : '',
    relayWorker: typeof bot.relayWorker === 'string' ? bot.relayWorker : '', webhooks,
  };
}

/** 组装默认工作区下拉选项（确保当前值与 default 始终可选）。 */
function buildWorkspaceOptions(
  workspaces: readonly { readonly id: string; readonly name: string }[], current: string,
): Array<{ readonly value: string; readonly label: string }> {
  const opts: Array<{ readonly value: string; readonly label: string }> = []; const seen = new Set<string>();
  for (const ws of workspaces) {
    if (!seen.has(ws.id)) { seen.add(ws.id); opts.push({ value: ws.id, label: `${ws.name} (${ws.id})` }); }
  }
  const cur = current.trim();
  if (cur && !seen.has(cur)) { seen.add(cur); opts.unshift({ value: cur, label: `${cur} (当前配置)` }); }
  if (!seen.has('default')) opts.push({ value: 'default', label: '默认工作区 (default)' });
  return opts;
}


// ======================================= 机器人全屏配置与渠道管理抽屉主组件 =======================================

/** 渲染手机端全屏机器人配置、定时任务与渠道管理抽屉。 */
export function MobileBotAdminDrawer(p: { readonly open: boolean; readonly onClose: () => void }): JSX.Element {
  // 1. 订阅机器人与工作区列表，初始化配置草稿并在抽屉打开时同步飞书渠道状态
  const { message: antdMsg } = AntdApp.useApp();
  const { bots, models, selectedBotId, loadBots, upsertBotProfile } = useBotStore();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const loadWorkspaces = useWorkspaceStore((s) => s.loadWorkspaces);
  const bot = useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  const [draft, setDraft] = useState<BotAdminDraft>(EMPTY_DRAFT); const [saving, setSaving] = useState(false);
  const [feishuApps, setFeishuApps] = useState<readonly FeishuAppStatus[]>([]);
  const patch = (next: Partial<BotAdminDraft>): void => setDraft((prev) => ({ ...prev, ...next }));

  const initialized = useRef('');
  useEffect(() => {
    if (!p.open || !bot) {
      initialized.current = '';
      return;
    }
    if (initialized.current === bot.id) return;
    initialized.current = bot.id;
    setDraft(buildInitialDraft(bot));
  }, [p.open, bot]);
  useEffect(() => {
    if (!p.open) return;
    if (workspaces.length === 0) void loadWorkspaces({ silent: true });
    void fetchFeishuStatus({ silent: true }).then((snap) => setFeishuApps(snap.apps), () => setFeishuApps([]));
  }, [p.open, selectedBotId, workspaces.length, loadWorkspaces]);

  if (!p.open || bot === undefined) return <MobileFullDrawer open={false} onClose={p.onClose} />;


  // 2. 计算脏状态与下拉选项，校验 Webhook 规则并提交保存配置
  const base = buildInitialDraft(bot);
  const isDirty = draft.name !== base.name || draft.model !== base.model || draft.workspace !== base.workspace
    || draft.systemPrompt !== base.systemPrompt || draft.relayWorker !== base.relayWorker
    || JSON.stringify(draft.webhooks) !== JSON.stringify(base.webhooks);
  const modelOpts = buildModelSelectOptions({ models, defaultModel: bot.model, preferredModel: draft.model });
  const wsOpts = buildWorkspaceOptions(workspaces, draft.workspace);
  const promptDir = bot.promptDir?.trim() || 'prompts/';
  const promptFiles = bot.promptFiles?.length ? bot.promptFiles : DEFAULT_PROMPT_FILES;

  const handleSave = async (): Promise<void> => {
    const name = draft.name.trim();
    if (!name) { void antdMsg.warning('机器人显示名称不能为空'); return; }
    const webhooks: BotWebhookConfig[] = [];
    for (const item of draft.webhooks) {
      const whName = item.name.trim(); const whUrl = item.url.trim();
      if (!whName) { void antdMsg.warning('请填写所有 Webhook 名称，或删除空行'); return; }
      if (!whUrl.startsWith('http://') && !whUrl.startsWith('https://')) {
        void antdMsg.warning(`Webhook「${whName}」的 URL 必须以 http:// 或 https:// 开头`); return;
      }
      webhooks.push({ ...item, name: whName, url: whUrl });
    }
    await runWithToast(antdMsg, async () => {
      const res = await patchBotConfig({
        botId: bot.id, name, model: draft.model.trim(), workspace: draft.workspace.trim() || 'default',
        systemPrompt: draft.systemPrompt, relayWorker: draft.relayWorker.trim(), webhooks,
      });
      if (useBotStore.getState().selectedBotId === bot.id) {
        setDraft((current) => current === draft ? buildInitialDraft(res.bot) : current);
      }
      upsertBotProfile({ bot: res.bot });
      await loadBots({ silent: true });
    }, { ok: '机器人配置已保存生效', fallback: '保存机器人配置失败', setBusy: setSaving });
  };


  // 3. 渲染全屏管理抽屉（头部、基础配置、定时任务/渠道子块与底部保存栏）
  return (
    <MobileFullDrawer open onClose={p.onClose}>
      <div className="jb-m-admin-drawer">
        <header className="jb-m-admin-drawer__head">
          <MobileIconBtn label="返回机器人对话" onClick={p.onClose} icon={<I.LeftOutlined />} />
          <div className="jb-m-admin-drawer__title-wrap">
            <span className="jb-m-admin-drawer__avatar" aria-hidden="true">{getAvatarChar(bot.name)}</span>
            <div className="jb-m-admin-drawer__titles">
              <span className="jb-m-admin-drawer__title">{bot.name}</span>
              <span className="jb-m-admin-drawer__sub">配置 · 定时任务 · 渠道管理</span></div>
            {isDirty && <Tag color="warning" className="jb-tag-tight">未保存</Tag>}</div>
          <MobileIconBtn label="关闭管理抽屉" onClick={p.onClose} icon={<I.CloseOutlined />} />
        </header>
        <div className="jb-m-admin-drawer__body">
          <section className="jb-bot-cfg-section" aria-label="机器人基础配置">
            <div className="jb-bot-cfg-section__head">
              <span className="jb-bot-cfg-section__title">
                <I.SettingOutlined className="jb-icon-cyan" /><span>基础配置</span></span>
              <span className="jb-bot-cfg-section__tip">写回 config.yaml</span></div>
            <MobileField label="Bot ID（只读）">
              <div className="jb-bot-cfg-id-row"><code className="jb-bot-cfg-id-code">{bot.id}</code>
                <Button size="small" type="text" icon={<I.CopyOutlined />} aria-label="复制 Bot ID"
                  onClick={() => copyWithToast(antdMsg, bot.id, '已复制 Bot ID')} /></div></MobileField>
            <MobileField label="显示名称">
              <Input value={draft.name} placeholder="输入机器人展示名称…" onChange={onEv((name) => patch({ name }))} />
            </MobileField>
            <MobileField label="默认模型">
              <MobileSelect searchable value={draft.model} options={modelOpts} placeholder="选择默认模型…"
                onChange={(model) => patch({ model })} /></MobileField>
            <MobileField label="默认工作区">
              <MobileSelect searchable value={draft.workspace} options={wsOpts} placeholder="选择默认工作区…"
                onChange={(workspace) => patch({ workspace })} /></MobileField>
            <MobileField label="系统提示词（systemPrompt）">
              <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} value={draft.systemPrompt}
                placeholder="填写该机器人的专属系统提示词指令…"
                onChange={onEv((systemPrompt) => patch({ systemPrompt }))} /></MobileField>
            <div className="jb-bot-prompt-files">
              <div className="jb-bot-prompt-files__dir">
                <I.FolderOpenOutlined className="jb-icon-cyan" /><span>提示词目录：</span><code>{promptDir}</code></div>
              <div className="jb-bot-prompt-files__list">
                {promptFiles.map((f) => (
                  <span key={f} className="jb-bot-prompt-file-chip"><I.FileMarkdownOutlined /><span>{f}</span></span>
                ))}</div>
            </div>
          </section>
          <BotSchedulerSection key={bot.id} botId={bot.id} defaultWorkspace={draft.workspace} workspaces={workspaces}
            onAfterJump={p.onClose} />
          <BotChannelsSection botId={bot.id} feishuBinding={bot.feishu} feishuApps={feishuApps}
            relayWorker={draft.relayWorker} webhooks={draft.webhooks}
            onChangeRelayWorker={(relayWorker) => patch({ relayWorker })}
            onChangeWebhooks={(webhooks) => patch({ webhooks })} />
        </div>
        <footer className="jb-m-admin-drawer__footer">
          <Button size="large" disabled={!isDirty || saving} onClick={() => setDraft(buildInitialDraft(bot))}>
            还原改动</Button>
          <Button size="large" type="primary" icon={<I.SaveOutlined />} loading={saving}
            onClick={() => void handleSave()}>保存配置</Button>
        </footer>
      </div>
    </MobileFullDrawer>
  );
}
