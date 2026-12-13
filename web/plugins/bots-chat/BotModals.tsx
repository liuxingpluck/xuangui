/**
 * 玄圭 AI 机器人管理抽屉与新建/群聊弹窗聚合模块（BotModals）：
 * 1. BotConfigDrawer：点击顶栏机器人滑出的右侧按需管理面板（基础配置 + 提示词编辑 + 定时任务 + 渠道与 Webhook）；
 * 2. CreateBotModal：新建机器人 / 接入外部 Agent 弹窗（直连模型 / 外置中继 / 出站 Webhook 三模式）；
 * 3. GroupRoomModal：类微信勾选式多 AI 群聊新建与成员配置弹窗；
 * 4. 挂载方：web/plugins/bots-chat/BotsChatView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as modelSearchSelect from '../../shared/ModelSearchSelect.tsx';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as commonUtils from '../../utils/CommonUtils.ts';
import * as domainUtils from '../../utils/DomainUtils.ts';
import * as channelsSection from './BotChannelsSection.tsx';
import * as focusHelpers from './FocusStageHelpers.ts';
import * as schedulerSection from './BotSchedulerSection.tsx';

//==========================================================
// 1. 常量、通用表单原子与匹配/构造纯函数
//==========================================================

/** 新建机器人表单默认优先选用的推荐模型 ID。 */
const DEFAULT_PREFERRED_MODEL = 'agy_cli/gemini-4-neon-high';

/** 机器人右侧配置面板表单草稿结构。 */
interface BotConfigDraft {
  /** 机器人展示名称草稿。 */
  readonly name: string;
  /** 默认对话模型 ID 草稿。 */
  readonly model: string;
  /** 绑定的默认工作区编号草稿。 */
  readonly workspace: string;
  /** 专属角色定位与系统提示词草稿。 */
  readonly systemPrompt: string;
  /** 外置中继长轮询 Worker ID 草稿。 */
  readonly relayWorker: string;
  /** 可选自定义头像路径草稿（空串表示使用默认 Q 版动态头像）。 */
  readonly avatar: string;
  /** 出站 Webhook 推送配置列表草稿。 */
  readonly webhooks: readonly types.BotWebhookConfig[];
  /** 绑定的飞书个人 OpenID 或群 ChatID 列表草稿。 */
  readonly feishuOpenIds: readonly string[];
}

/** 通用表单字段外壳包装（支持配置面板与弹窗两套样式类名）。 */
function FormField(props: {
  readonly label: string; readonly variant: 'cfg' | 'modal'; readonly extraClass?: string;
  readonly children: react.ReactNode;
}): react.JSX.Element {
  const base = props.variant === 'cfg' ? 'jb-bot-cfg-field' : 'jb-group-modal__field';
  const lbl = props.variant === 'cfg' ? 'jb-bot-cfg-label' : 'jb-group-modal__label';
  const cls = props.extraClass ? `${base} ${props.extraClass}` : base;
  return <div className={cls}><label className={lbl}>{props.label}</label>{props.children}</div>;
}

/** 紧凑文本/密码/多行输入字段组件（减少表单重复包裹代码）。 */
function TextField(props: {
  readonly label: string; readonly variant: 'cfg' | 'modal'; readonly extraClass?: string;
  readonly value: string; readonly placeholder?: string; readonly maxLength?: number;
  readonly kind?: 'input' | 'password' | 'textarea';
  readonly autoSize?: { readonly minRows: number; readonly maxRows: number };
  readonly onChange: (val: string) => void;
}): react.JSX.Element {
  const base = {
    size: props.variant === 'cfg' ? ('small' as const) : undefined, value: props.value,
    placeholder: props.placeholder,
    onChange: (e: react.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => props.onChange(e.target.value),
  };
  let ctrl: react.JSX.Element;
  if (props.kind === 'textarea') ctrl = <antd.Input.TextArea {...base} autoSize={props.autoSize} />;
  else if (props.kind === 'password') ctrl = <antd.Input.Password {...base} />;
  else ctrl = <antd.Input {...base} maxLength={props.maxLength} />;
  return <FormField variant={props.variant} label={props.label} extraClass={props.extraClass}>{ctrl}</FormField>;
}

/** 校验并标准化机器人基础配置快照字段。 */
function buildInitialDraft(bot: types.BotProfile): BotConfigDraft {
  return {
    name: bot.name, model: bot.model, workspace: bot.workspace.trim() || 'default',
    systemPrompt: typeof bot.systemPrompt === 'string' ? bot.systemPrompt : '',
    relayWorker: typeof bot.relayWorker === 'string' ? bot.relayWorker : '',
    avatar: typeof bot.avatar === 'string' ? bot.avatar : '',
    webhooks: bot.webhooks !== undefined ? bot.webhooks.map((item) => ({ ...item })) : [],
    feishuOpenIds: bot.feishuOpenIds !== undefined ? [...bot.feishuOpenIds] : [],
  };
}

/** 组装默认工作区下拉选项（复用全站工作区列表并保留当前已有工作区兜底）。 */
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

/** 解析新建机器人表单的默认可用模型（优先推荐模型，缺失时回退列表首项）。 */
function resolveDefaultModelId(models: readonly types.ModelOptionItem[]): string {
  if (models.length === 0 || models.some((item) => item.id === DEFAULT_PREFERRED_MODEL)) return DEFAULT_PREFERRED_MODEL;
  return models[0]?.id ?? DEFAULT_PREFERRED_MODEL;
}

/** 计算机器人在群成员列表里的简短接入方式标签。 */
function describeBotChannelBadge(bot: types.BotProfile): string {
  if ((bot.webhooks ?? []).some((h) => h.enabled && h.url.trim().length > 0)) return 'Webhook';
  const relay = typeof bot.relayWorker === 'string' ? bot.relayWorker.trim() : '';
  if (relay.length > 0) return `中继 · ${relay}`;
  if (bot.model.startsWith('external/')) return `中继 · ${bot.model.slice('external/'.length)}`;
  if (bot.model.startsWith('agy_cli/')) return `agy_cli · ${bot.model.slice('agy_cli/'.length)}`;
  return bot.model;
}

/** 按 botId -> id -> name 优先级精确匹配机器人或历史群成员，防止重名串位。 */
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

/** 将机器人配置映射为群聊成员条目（保留已有旧配置以便无损兼容）。 */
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
  if (relayWid.length === 0 && bot.model.startsWith('external/')) relayWid = bot.model.slice('external/'.length).trim();
  if (relayWid.length > 0) return { ...base, mode: 'relay', workerId: relayWid };
  if (existing !== undefined && existing.workerId.length > 0) {
    return { ...existing, botId: bot.id, name: bot.name, enabled: true };
  }
  return { ...base, mode: 'bot' };
}

//==========================================================
// 2. 机器人专属配置管理抽屉（BotConfigDrawer）
//==========================================================

/** 渲染机器人区右侧专属按需管理面板（基础配置 + 定时任务 + 渠道与 Webhook）。 */
export function BotConfigDrawer(props: {
  readonly open: boolean; readonly onClose: () => void;
}): react.JSX.Element | null {
  // 1. 订阅机器人/模型/工作区 Store 并维护配置草稿与可拖宽面板尺寸
  const { message: antdMsg } = antd.App.useApp();
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const models = botStoreMod.useBotStore((s) => s.models);
  const selectedBotId = botStoreMod.useBotStore((s) => s.selectedBotId);
  const loadBots = botStoreMod.useBotStore((s) => s.loadBots);
  const workspaces = workspaceStoreMod.useWorkspaceStore((s) => s.workspaces);
  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((s) => s.loadWorkspaces);
  const selectedBot = react.useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);

  const [draft, setDraft] = react.useState<BotConfigDraft>({
    name: '', model: '', workspace: 'default', systemPrompt: '', relayWorker: '',
    avatar: '', webhooks: [], feishuOpenIds: [],
  });
  const setD = (patch: Partial<BotConfigDraft>): void => setDraft((p) => ({ ...p, ...patch }));
  const [saving, setSaving] = react.useState<boolean>(false);
  const [feishuApps, setFeishuApps] = react.useState<readonly types.FeishuAppStatus[]>([]);
  const [promptModal, setPromptModal] = react.useState({ path: '', text: '', loading: false, saving: false });
  const promptSeqRef = react.useRef<number>(0);
  const syncedRef = react.useRef({ open: false, botId: '' });

  const drawerResize = paneResize.usePaneResize({
    storageKey: 'jb:bot-config-pane:width', defaultWidth: 420, minWidth: 340,
    getMaxWidth: () => Math.max(560, Math.min(860, Math.floor(window.innerWidth * 0.65))), edge: 'left',});


  // 2. 提示词文件在线读写与抽屉打开/切机器人时的草稿回填同步

  const handleOpenPromptFile = async (relPath: string): Promise<void> => {
    const mySeq = ++promptSeqRef.current;
    setPromptModal({ path: relPath, text: '', loading: true, saving: false });
    try {
      const res = await apiClient.readPromptFile({ path: relPath });
      if (mySeq !== promptSeqRef.current) return;
      setPromptModal({ path: relPath, text: res.content, loading: false, saving: false });
    } catch (err: unknown) {
      if (mySeq !== promptSeqRef.current) return;
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: `无法读取 ${relPath}` }));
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
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '保存提示词文件失败' }));
      setPromptModal((p) => ({ ...p, saving: false }));
    }
  };

  // 仅在抽屉新打开或切换目标机器人时同步表单草稿，避免 SSE 静默刷新擦除用户输入
  react.useEffect(() => {
    if (!props.open || selectedBot === undefined) { syncedRef.current = { open: props.open, botId: '' }; return; }
    if (syncedRef.current.open && syncedRef.current.botId === selectedBot.id) return;
    syncedRef.current = { open: true, botId: selectedBot.id };
    setDraft(buildInitialDraft(selectedBot));
  }, [props.open, selectedBot]);

  react.useEffect(() => {
    if (!props.open) return undefined;
    let cancelled = false;
    if (workspaces.length === 0) void loadWorkspaces({ silent: true });
    void apiClient.fetchFeishuStatus({ silent: true }).then(
      (snap) => { if (!cancelled) setFeishuApps(snap.apps); },
      () => { if (!cancelled) setFeishuApps([]); },);
    return () => { cancelled = true; };
  }, [props.open, selectedBotId, workspaces.length, loadWorkspaces]);

  if (!props.open || selectedBot === undefined) return null;


  // 3. 脏改判定、下拉选项派生与配置校验保存写回 config.yaml

  const baseline = buildInitialDraft(selectedBot);
  const isDirty = draft.name !== baseline.name || draft.model !== baseline.model
    || draft.workspace !== baseline.workspace || draft.systemPrompt !== baseline.systemPrompt
    || draft.relayWorker !== baseline.relayWorker || draft.avatar !== baseline.avatar
    || JSON.stringify(draft.webhooks) !== JSON.stringify(baseline.webhooks)
    || JSON.stringify(draft.feishuOpenIds) !== JSON.stringify(baseline.feishuOpenIds);
  const modelOptions = domainUtils.buildModelSelectOptions({
    models, defaultModel: selectedBot.model, preferredModel: draft.model,});
  const workspaceOptions = buildWorkspaceOptions(workspaces, draft.workspace);
  const promptDirText = (typeof selectedBot.promptDir === 'string' && selectedBot.promptDir.trim()) || 'prompts/';
  let promptFilesList: readonly string[] = ['prompts/01_dsh_base.md', 'prompts/02_jimu_override.md'];
  if (Array.isArray(selectedBot.promptFiles) && selectedBot.promptFiles.length > 0) {
    promptFilesList = selectedBot.promptFiles;
  }

  /** 校验全部配置草稿（无损保留 Webhook proxy/token）并写回 config.yaml。 */
  const handleSaveConfig = async (): Promise<void> => {
    if (saving) return;
    const cleanName = draft.name.trim();
    if (cleanName.length === 0) { void antdMsg.warning('机器人显示名称不能为空'); return; }
    const sanitizedWebhooks: types.BotWebhookConfig[] = [];
    for (const item of draft.webhooks) {
      const whName = item.name.trim();
      const whUrl = item.url.trim();
      if (whName.length === 0) { void antdMsg.warning('请填写所有 Webhook 名称，或删除空行'); return; }
      if (!channelsSection.isValidHttpUrl(whUrl)) {
        void antdMsg.warning(`Webhook「${whName}」的 URL 必须为合法的 http:// 或 https:// 地址`); return;
      }
      const nextHook: { id: string; name: string; url: string; enabled: boolean; proxy?: string; token?: string } = {
        id: item.id, name: whName, url: whUrl, enabled: item.enabled,
      };
      if (typeof item.proxy === 'string' && item.proxy.trim().length > 0) nextHook.proxy = item.proxy.trim();
      if (typeof item.token === 'string' && item.token.trim().length > 0) nextHook.token = item.token.trim();
      sanitizedWebhooks.push(nextHook);
    }
    const cleanWs = draft.workspace.trim() || 'default';
    const cleanModel = draft.model.trim();
    const cleanRelay = draft.relayWorker.trim();
    const cleanAvatar = draft.avatar.trim();
    setSaving(true);
    try {
      await apiClient.patchBotConfig({
        botId: selectedBot.id, name: cleanName, model: cleanModel, workspace: cleanWs,
        systemPrompt: draft.systemPrompt, relayWorker: cleanRelay, avatar: cleanAvatar,
        webhooks: sanitizedWebhooks, feishuOpenIds: draft.feishuOpenIds,
      });
      setD({
        name: cleanName, model: cleanModel, workspace: cleanWs,
        relayWorker: cleanRelay, avatar: cleanAvatar, webhooks: sanitizedWebhooks,
      });
      await loadBots({ silent: true });
      void antdMsg.success('配置已保存生效');
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '保存机器人配置失败' }));
    } finally { setSaving(false); }
  };

  const paneClass = drawerResize.isResizing ? 'jb-bot-config-pane is-resizing' : 'jb-bot-config-pane';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--left';
  if (drawerResize.isResizing) resizerClass += ' is-active';


  // 4. 渲染可拖宽管理抽屉主体（基础配置 + 定时任务 + 渠道管理）与提示词编辑弹窗
  return (
    <aside
      className={paneClass} style={{ width: drawerResize.width, flexBasis: drawerResize.width }}
      aria-label="机器人专属配置与定时任务管理面板"
    >
      <div
        className={resizerClass} role="separator" aria-orientation="vertical"
        aria-label="向左拖动加宽配置面板（双击恢复默认宽度）" title="向左拖动调整宽度，双击恢复默认"
        onPointerDown={drawerResize.handlePointerDown} onDoubleClick={drawerResize.handleResetWidth} />
      <header className="jb-bot-config-pane__header">
        <div className="jb-bot-config-pane__title-wrap">
          <span className="jb-bot-config-pane__avatar" aria-hidden="true">
            <img
              className="jb-avatar-gif"
              src={focusHelpers.resolveBotAvatarUrl({ ...selectedBot, avatar: draft.avatar })}
              alt=""
            />
          </span>
          <div className="jb-bot-config-pane__titles">
            <span className="jb-bot-config-pane__title">{selectedBot.name}</span>
            <span className="jb-bot-config-pane__sub">配置 · 定时任务 · 渠道管理</span></div>
          {isDirty && <antd.Tag color="warning" className="jb-tag-tight">未保存</antd.Tag>}</div>
        <antd.Tooltip title="收起机器人管理面板">
          <antd.Button
            size="small" type="text" icon={<antdIcons.CloseOutlined />}
            aria-label="关闭机器人管理面板" onClick={props.onClose} /></antd.Tooltip></header>

      <div className="jb-bot-config-pane__body">
        <section className="jb-bot-cfg-section" aria-label="机器人基础配置">
          <div className="jb-bot-cfg-section__head">
            <span className="jb-bot-cfg-section__title">
              <antdIcons.SettingOutlined className="jb-icon-cyan" /><span>基础配置</span></span>
            <span className="jb-bot-cfg-section__tip">写回 config.yaml</span></div>
          <FormField variant="cfg" label="Bot ID（只读）">
            <div className="jb-bot-cfg-id-row">
              <code className="jb-bot-cfg-id-code">{selectedBot.id}</code>
              <antd.Tooltip title="复制 Bot ID">
                <antd.Button
                  size="small" type="text" icon={<antdIcons.CopyOutlined />} aria-label="复制 Bot ID"
                  onClick={() => void commonUtils.copyTextSafe({ text: selectedBot.id }).then((ok) => {
                    if (ok) void antdMsg.success('已复制 Bot ID');
                  })} /></antd.Tooltip></div></FormField>
          <TextField
            variant="cfg" label="显示名称" value={draft.name} placeholder="输入机器人展示名称…"
            onChange={(name) => setD({ name })} />
          <FormField variant="cfg" label="Q版动态头像（GIF）">
            <div className="jb-avatar-picker">
              {focusHelpers.PRESET_BOT_AVATARS.map((preset) => (
                <antd.Tooltip key={preset.id} title={preset.label}>
                  <button
                    type="button" className="jb-avatar-picker__item"
                    data-active={draft.avatar.trim() === preset.url}
                    aria-label={`选择头像：${preset.label}`}
                    onClick={() => setD({ avatar: preset.url })}
                  >
                    <img className="jb-avatar-gif" src={preset.url} alt={preset.label} />
                  </button>
                </antd.Tooltip>
              ))}
              <antd.Button size="small" type="text" onClick={() => setD({ avatar: '' })}>自动默认</antd.Button>
            </div>
            <antd.Input
              size="small" value={draft.avatar}
              placeholder="留空按人设自动匹配，或填 ./avatars/qbot-*.gif / https://..."
              onChange={(ev) => setD({ avatar: ev.target.value })}
            />
          </FormField>
          <FormField variant="cfg" label="默认模型">
            <modelSearchSelect.ModelSearchSelect
              size="small" className="jb-full-width" value={draft.model} options={modelOptions}
              placeholder="选择默认模型…" onChange={(v) => setD({ model: v })}
            /></FormField>
          <FormField variant="cfg" label="默认工作区">
            <antd.Select
              size="small" showSearch={{ optionFilterProp: 'label' }} className="jb-full-width"
              value={draft.workspace} options={workspaceOptions} placeholder="选择默认工作区…"
              onChange={(v) => { if (typeof v === 'string') setD({ workspace: v }); }} /></FormField>
          <TextField
            variant="cfg" kind="textarea" label="系统提示词（systemPrompt）" value={draft.systemPrompt}
            autoSize={{ minRows: 3, maxRows: 8 }} placeholder="填写该机器人的专属系统提示词指令…"
            onChange={(systemPrompt) => setD({ systemPrompt })} />
          <div className="jb-bot-prompt-files">
            <div className="jb-bot-prompt-files__dir">
              <antdIcons.FolderOpenOutlined className="jb-icon-cyan" /><span>提示词目录：</span>
              <antd.Tooltip title="点击在文件管理器中打开 prompts/ 文件夹">
                <button
                  type="button" className="jb-bot-prompt-dir-btn"
                  onClick={() => void apiClient.openPromptsDirectory().catch((err: unknown) => {
                    void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '打开 prompts 目录失败' }));
                  })}
                ><code>{promptDirText}</code></button></antd.Tooltip></div>
            <div className="jb-bot-prompt-files__list">
              {promptFilesList.map((filePath) => (
                <antd.Tooltip key={filePath} title="点击查看或编辑此提示词文件">
                  <button
                    type="button" className="jb-bot-prompt-file-chip jb-bot-prompt-file-chip--clickable"
                    onClick={() => void handleOpenPromptFile(filePath)}
                  ><antdIcons.FileMarkdownOutlined /><span>{filePath}</span></button></antd.Tooltip>
              ))}</div></div></section>

        <schedulerSection.BotSchedulerSection
          botId={selectedBot.id} defaultWorkspace={draft.workspace} workspaces={workspaces} />
        <channelsSection.BotChannelsSection
          botId={selectedBot.id} feishuBinding={selectedBot.feishu} feishuApps={feishuApps}
          relayWorker={draft.relayWorker} webhooks={draft.webhooks} feishuOpenIds={draft.feishuOpenIds}
          onChangeRelayWorker={(relayWorker) => setD({ relayWorker })}
          onChangeWebhooks={(webhooks) => setD({ webhooks })}
          onChangeFeishuOpenIds={(feishuOpenIds) => setD({ feishuOpenIds })} /></div>

      <footer className="jb-bot-config-pane__footer">
        <antd.Button
          size="small" disabled={!isDirty || saving} onClick={() => setDraft(buildInitialDraft(selectedBot))}
        >还原改动</antd.Button>
        <antd.Button
          size="small" type="primary" icon={<antdIcons.SaveOutlined />} loading={saving}
          onClick={() => void handleSaveConfig()}
        >保存配置</antd.Button></footer>

      <antd.Modal
        open={promptModal.path.length > 0} title={`提示词文件：${promptModal.path}`} width={680}
        okText="保存修改" cancelText="关闭" confirmLoading={promptModal.saving}
        okButtonProps={{ disabled: promptModal.loading }}
        onCancel={() => {
          promptSeqRef.current += 1; setPromptModal({ path: '', text: '', loading: false, saving: false });
        }}
        onOk={() => void handleSavePromptFile()}
      >
        {promptModal.loading && <antd.Spin size="small" />}
        {!promptModal.loading && (
          <antd.Input.TextArea
            value={promptModal.text} autoSize={{ minRows: 12, maxRows: 22 }}
            style={{ fontFamily: 'monospace', fontSize: 12.5 }}
            onChange={(ev) => setPromptModal((p) => ({ ...p, text: ev.target.value }))} />)}</antd.Modal></aside>);
}

//==========================================================
// 3. 新建机器人 / 接入外部 Agent 弹窗（CreateBotModal）
//==========================================================

/** 渲染新建机器人 / 接入外部 Agent 站内弹窗（支持直连模型 / 外置中继 / 出站 Webhook）。 */
export function CreateBotModal(props: {
  readonly open: boolean; readonly onClose: () => void;
  readonly onCreated: (input: { readonly bot: types.BotProfile }) => void;
}): react.JSX.Element {
  // 1. 维护新建表单草稿、提交态及弹窗打开时的字段重置同步
  const { message: antdMsg } = antd.App.useApp();
  const models = botStoreMod.useBotStore((s) => s.models);
  const [form, setForm] = react.useState({
    name: '', kind: 'model' as 'model' | 'relay' | 'webhook', model: resolveDefaultModelId(models),
    relayWorker: '', webhookUrl: '', webhookProxy: 'http://127.0.0.1:7892', webhookToken: '',
    systemPrompt: '', feishuOpenIds: [] as readonly string[],});
  const setF = (patch: Partial<typeof form>): void => setForm((p) => ({ ...p, ...patch }));
  const [submitting, setSubmitting] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (!props.open) return;
    setForm({
      name: '', kind: 'model', model: resolveDefaultModelId(botStoreMod.useBotStore.getState().models),
      relayWorker: '', webhookUrl: '', webhookProxy: 'http://127.0.0.1:7892', webhookToken: '',
      systemPrompt: '', feishuOpenIds: [],});
  }, [props.open]);

  const modelOptions = react.useMemo(() => models.map((item) => ({ value: item.id, label: item.id })), [models]);


  // 2. 按接入模式校验表单字段并提交创建机器人请求
  const handleSubmit = async (): Promise<void> => {
    if (submitting) return;
    const cleanName = apiClient.sanitizeDisplayName({ raw: form.name });
    if (cleanName.length === 0) {
      void antdMsg.warning('名称不能仅包含空白或无意义符号，请输入有效的中文、字母或数字'); return;
    }
    let finalModel = form.model.trim();
    let finalRelay = '';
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
      if (!channelsSection.isValidHttpUrl(cleanUrl)) {
        void antdMsg.warning('出站 Webhook 地址必须为合法的 http:// 或 https:// URL'); return;
      }
      finalWebhooks.push({
        id: `wh_${String(Date.now()).slice(-6)}`, name: `${cleanName} Webhook`, url: cleanUrl, enabled: true,
        proxy: form.webhookProxy.trim() || undefined, token: form.webhookToken.trim() || undefined,});
    }
    setSubmitting(true);
    try {
      const res = await apiClient.createBotProfile({
        name: cleanName, model: finalModel, workspace: 'default', systemPrompt: form.systemPrompt.trim(),
        relayWorker: finalRelay, webhooks: finalWebhooks, feishuOpenIds: form.feishuOpenIds,});
      void antdMsg.success(`已创建联系人「${cleanName}」，现在可直接单聊或拉入群聊`);
      props.onCreated({ bot: res.bot }); props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '创建机器人失败' }));
    } finally { setSubmitting(false); }
  };


  // 3. 渲染三模式切换的新建机器人与外部 Agent 接入弹窗表单
  return (
    <antd.Modal
      open={props.open} width={520} okText="创建并加入联系人" cancelText="取消" confirmLoading={submitting}
      onCancel={props.onClose} onOk={() => void handleSubmit()} destroyOnHidden
      title={
        <span className="jb-group-modal__title"><antdIcons.RobotOutlined /><span>新建机器人 / 接入外部 Agent</span></span>
      }
    >
      <div className="jb-group-modal__body">
        <TextField
          variant="modal" label="名称" value={form.name} maxLength={48}
          placeholder="例如：韩信、Qoder、Grok Bot、生财调研官" onChange={(name) => setF({ name })} />
        <FormField variant="modal" label="接入方式">
          <antd.Segmented
            block value={form.kind}
            options={[
              { label: '直连模型 / agy_cli', value: 'model' },
              { label: '外置中继 (长轮询)', value: 'relay' },
              { label: '出站 Webhook', value: 'webhook' },
            ]}
            onChange={(v) => { if (v === 'model' || v === 'relay' || v === 'webhook') setF({ kind: v }); }} />
        </FormField>
        {form.kind === 'model' && (
          <FormField variant="modal" label="默认模型">
            <modelSearchSelect.ModelSearchSelect
              className="jb-full-width" value={form.model} options={modelOptions}
              placeholder="选择默认模型…" onChange={(v) => setF({ model: v })}
            /></FormField>)}
        {form.kind === 'relay' && (
          <TextField
            variant="modal" label="外置中继 Worker ID" value={form.relayWorker}
            placeholder="例如：XiaoHe / Claude / Qoder（外部脚本按此 ID 长轮询拉取）"
            onChange={(relayWorker) => setF({ relayWorker })} />)}
        {form.kind === 'webhook' && (
          <>
            <TextField
              variant="modal" label="Webhook 推送地址" value={form.webhookUrl}
              placeholder="https://... 对方提供的入站 Webhook 地址" onChange={(webhookUrl) => setF({ webhookUrl })}
            />
            <TextField
              variant="modal" label="HTTP 代理（可选）" value={form.webhookProxy}
              placeholder="如 http://127.0.0.1:7892（走 Clash 节点，直连留空）"
              onChange={(webhookProxy) => setF({ webhookProxy })} />
            <TextField
              variant="modal" kind="password" label="Bearer Token（可选）" value={form.webhookToken}
              placeholder="对方要求鉴权时填写" onChange={(webhookToken) => setF({ webhookToken })} /></>)}
        <FormField variant="modal" label="关联飞书 OpenID / 群 ChatID（可选，支持多个）">
          <antd.Select
            mode="tags" className="jb-full-width" tokenSeparators={[',', ' ', '\n', '，', ';']}
            value={[...form.feishuOpenIds]}
            placeholder="输入 ou_xxx（个人）或 oc_xxx（群聊），回车添加，命中消息将归入本机器人"
            onChange={(vals) => {
              if (Array.isArray(vals)) setF({ feishuOpenIds: channelsSection.sanitizeFeishuOpenIds(vals) });
            }} /></FormField>
        <TextField
          variant="modal" kind="textarea" label="专属定位 / 系统提示词（可选）" value={form.systemPrompt}
          autoSize={{ minRows: 2, maxRows: 5 }}
          placeholder="例如：负责生财有术航海调研与复盘总结，结论先行、直接给可执行动作。"
          onChange={(systemPrompt) => setF({ systemPrompt })} /></div></antd.Modal>);
}

//==========================================================
// 4. 多 AI 群聊新建与成员配置弹窗（GroupRoomModal）
//==========================================================

/** 渲染纯联系人勾选式的多 AI 群聊新建/管理弹窗（复用各机器人单聊配置）。 */
export function GroupRoomModal(props: {
  readonly open: boolean; readonly editingGroup: apiClient.GroupRoomItem | null; readonly onClose: () => void;
  readonly onSaved: (input: { readonly group: apiClient.GroupRoomItem; readonly isNew: boolean }) => void;
  readonly onDeleted?: (input: { readonly groupId: string }) => void;
  readonly onRequestCreateBot?: () => void;
}): react.JSX.Element {
  // 1. 维护群名、AI 互聊上限、勾选成员 ID 列表与弹窗打开回填同步
  const { message: antdMsg } = antd.App.useApp();
  const bots = botStoreMod.useBotStore((s) => s.bots);
  const [groupName, setGroupName] = react.useState<string>('');
  const [maxAiHops, setMaxAiHops] = react.useState<number>(apiClient.DEFAULT_GROUP_MAX_AI_HOPS);
  const [selectedBotIds, setSelectedBotIds] = react.useState<readonly string[]>([]);
  const [searchText, setSearchText] = react.useState<string>('');
  const [saving, setSaving] = react.useState<boolean>(false);
  const [deleting, setDeleting] = react.useState<boolean>(false);
  const isEditing = props.editingGroup !== null;

  react.useEffect(() => {
    if (!props.open) return;
    const latestBots = botStoreMod.useBotStore.getState().bots;
    setSearchText('');
    if (props.editingGroup === null) {
      setGroupName(''); setMaxAiHops(apiClient.DEFAULT_GROUP_MAX_AI_HOPS); setSelectedBotIds([]);
      return;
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


  // 2. 过滤候选联系人并处理群聊保存/删除提交

  const filteredBots = react.useMemo(() => {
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
          groupId: props.editingGroup.id, name: cleanName, maxAiHops, members: nextMembers,});
        void antdMsg.success(`已更新群聊「${updated.name}」`);
        props.onSaved({ group: updated, isNew: false });
      } else {
        const created = await apiClient.createGroup({ name: cleanName, maxAiHops, members: nextMembers });
        void antdMsg.success(`已创建多 AI 群聊「${created.name}」`);
        props.onSaved({ group: created, isNew: true });
      }
      props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '保存群聊配置失败' }));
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
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '删除群聊失败' }));
    } finally { setDeleting(false); }
  };


  // 3. 渲染群聊配置与勾选式成员选择弹窗
  return (
    <antd.Modal
      open={props.open} width={540} onCancel={props.onClose} destroyOnHidden
      title={
        <span className="jb-group-modal__title">
          <antdIcons.TeamOutlined /><span>{isEditing ? '群聊设置与成员' : '发起多 AI 群聊'}</span>
        </span>
      }
      footer={
        <div className="jb-group-modal__footer">
          <div className="jb-group-modal__footer-left">
            {isEditing && (
              <antd.Popconfirm
                title="确认删除此群聊？" description="删除后仅移除群配置，历史消息归档仍保留在磁盘。"
                okText="确认删除" cancelText="取消" onConfirm={() => void handleDelete()}
              >
                <antd.Button
                  danger type="text" loading={deleting} disabled={saving} icon={<antdIcons.DeleteOutlined />}
                >删除群聊</antd.Button></antd.Popconfirm>)}</div>
          <div className="jb-group-modal__footer-right">
            <antd.Button disabled={saving || deleting} onClick={props.onClose}>取消</antd.Button>
            <antd.Button type="primary" loading={saving} disabled={deleting} onClick={() => void handleSave()}>
              {isEditing ? '保存修改' : '创建群聊'}
            </antd.Button></div></div>
      }
    >
      <div className="jb-group-modal__body">
        <div className="jb-group-modal__top-grid">
          <TextField
            variant="modal" extraClass="jb-group-modal__field--grow" label="群聊名称" value={groupName}
            maxLength={48} placeholder="例如：生财航海多AI群（不允许空或纯符号）" onChange={setGroupName} />
          <FormField variant="modal" extraClass="jb-group-modal__field--hops" label="AI 互聊上限（轮）">
            <antd.InputNumber
              min={0} max={10} value={maxAiHops} className="jb-full-width"
              onChange={(v) => {
                if (typeof v === 'number' && Number.isFinite(v)) {
                  setMaxAiHops(Math.max(0, Math.min(10, Math.trunc(v))));
                }
              }} /></FormField></div>
        <div className="jb-group-modal__picker-head">
          <span className="jb-group-modal__label">
            选择群成员（已选 {String(selectedBotIds.length)} / {String(bots.length)}）</span>
          {props.onRequestCreateBot !== undefined && (
            <button
              type="button" className="jb-bot-guide-link"
              onClick={() => { props.onClose(); props.onRequestCreateBot?.(); }}
            ><antdIcons.PlusOutlined /><span>新建机器人 / 外部 Agent</span></button>)}</div>
        <antd.Input
          size="small" allowClear prefix={<antdIcons.SearchOutlined />}
          placeholder="搜索已有机器人联系人（如 萧何、韩信、Qoder）"
          value={searchText} onChange={(ev) => setSearchText(ev.target.value)} />
        <div className="jb-group-picker-list" role="group" aria-label="机器人联系人选择列表">
          {filteredBots.map((bot) => {
            const checked = selectedBotIds.includes(bot.id);
            const badge = describeBotChannelBadge(bot);
            return (
              <button
                key={bot.id} type="button" className="jb-group-picker-row" data-selected={checked}
                onClick={() => setSelectedBotIds((prev) => (
                  prev.includes(bot.id) ? prev.filter((id) => id !== bot.id) : [...prev, bot.id]
                ))}
              >
                <antd.Checkbox checked={checked} />
                <span className="jb-group-picker-row__avatar" aria-hidden="true">
                  {bot.name.trim().slice(0, 1) || '玄'}</span>
                <span className="jb-group-picker-row__info">
                  <span className="jb-group-picker-row__name">{bot.name}</span>
                  <span className="jb-group-picker-row__badge" title={badge}>{badge}</span></span></button>);
          })}</div>
        <div className="jb-group-modal__hint">
          提示：群内直接复用各机器人在单聊设置中配好的模型 / agy_cli / 外置中继 / Webhook，无需在此重复填写。</div></div></antd.Modal>);
}
