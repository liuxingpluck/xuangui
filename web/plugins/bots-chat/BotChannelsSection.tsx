/**
 * 积木 AI 机器人渠道、外置中继与 Webhook 配置管理区块组件（BotChannelsSection）：
 * 1. 展示该机器人绑定的飞书应用状态（启用标记、脱敏 App ID 与实时长连接状态）；
 * 2. 支持编辑外置中继 Worker 名称（relayWorker）与出站 Webhook 列表（新增/启停/删除）；
 * 3. 与基础配置共享底部「保存配置」写回 config.yaml；
 * 4. 挂载方：web/plugins/bots-chat/BotModals.tsx、web/mobile/views/bots/MobileBotAdminDrawer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as types from '../../types/Types.ts';
import * as deepLinkUtils from '../../utils/CommonUtils.ts';

//==========================================================
// 1. 常量、属性契约与校验纯函数
//==========================================================

/** 渠道与 Webhook 说明文档在知识库中的直达节点 ID。 */
const CHANNELS_GUIDE_KB_DOC_ID = 'tg_20261208042205999000';
/** 外置中继 Worker 悬停说明文案。 */
const RELAY_TIP = '把消息放进本机收件箱，由正在运行的外部 AI 会话（如本机萧何 XiaoHe、132 周小灵 Claude）'
  + '主动长轮询拉取并回复。想用上方默认模型直接回复请留空。';
/** 出站 Webhook 悬停说明文案。 */
const WEBHOOK_TIP = '收到消息或群内被 @ 时，自动 POST 推送到对方提供的 HTTP 回调地址（如 QBot / Grok Bot），'
  + '支持配置 Clash 代理（http://127.0.0.1:7892）与 Bearer 令牌。';

/** 渠道与 Webhook 管理区块组件属性契约。 */
export interface BotChannelsSectionProps {
  readonly botId: string;                                                           /** 当前管理的机器人唯一 ID */
  readonly feishuBinding?: types.BotFeishuBinding;                                  /** 飞书绑定脱敏摘要（可选） */
  readonly feishuApps: readonly types.FeishuAppStatus[];                            /** 在线飞书应用列表 */
  readonly relayWorker: string;                                                     /** 外置中继 Worker 名称草稿 */
  readonly webhooks: readonly types.BotWebhookConfig[];                             /** Webhook 列表草稿 */
  readonly feishuOpenIds?: readonly string[];                                       /** 飞书 OpenID/群 ChatID 草稿 */
  readonly onChangeRelayWorker: (nextVal: string) => void;                          /** 更新外置中继 Worker 回调 */
  /** 更新 Webhook 列表回调。 */
  readonly onChangeWebhooks: (nextList: readonly types.BotWebhookConfig[]) => void;
  readonly onChangeFeishuOpenIds?: (nextIds: readonly string[]) => void;            /** 更新飞书 OpenID 列表回调 */
}

/** 校验 HTTP(S) Webhook 回调地址格式与主机名有效性。 */
export function isValidHttpUrl(rawUrl: string): boolean {
  if (!/^https?:\/\//iu.test(rawUrl)) return false;
  try { return new URL(rawUrl).hostname.length > 0; } catch { return false; }
}

/** 清洗并去重飞书 OpenID / 群 ChatID 列表，非法项通过可选回调提示。 */
export function sanitizeFeishuOpenIds(rawValues: readonly unknown[], onInvalid?: (bad: string) => void): string[] {
  const cleanIds: string[] = [];
  for (const raw of rawValues) {
    const trimmed = String(raw).trim();
    if (trimmed.length === 0) continue;
    if (!/^[A-Za-z0-9_-]{3,96}$/u.test(trimmed)) { onInvalid?.(trimmed); continue; }
    if (!cleanIds.includes(trimmed)) cleanIds.push(trimmed);
  }
  return cleanIds;
}

//==========================================================
// 2. 渠道与 Webhook 配置管理主区块组件
//==========================================================

/** 渲染飞书应用只读连接状态、外置中继 Worker 输入与 Webhook 列表编辑区。 */
export function BotChannelsSection(props: BotChannelsSectionProps): react.JSX.Element {
  // 1. 维护新增 Webhook 表单草稿并解析当前机器人关联的飞书运行态
  const { message: antdMsg } = antd.App.useApp();
  const [draft, setDraft] = react.useState({ name: '', url: '', proxy: '', token: '' });
  const [addFormOpen, setAddFormOpen] = react.useState<boolean>(false);

  const handleOpenGuide = (): void => {
    const url = deepLinkUtils.buildKnowledgeDocUrl(CHANNELS_GUIDE_KB_DOC_ID);
    if (!deepLinkUtils.tryNavigateInternalDeepLink(url)) {
      uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'knowledge' });
    }
  };

  const emptyDraft = { name: '', url: '', proxy: '', token: '' };
  react.useEffect(() => { setAddFormOpen(false); setDraft(emptyDraft); }, [props.botId]);

  const matchedApps = props.feishuApps.filter((app) => app.botId === props.botId);
  const firstApp = matchedApps.find((a) => a.connected) ?? matchedApps.find((a) => a.enabled) ?? matchedApps[0];
  const feishuEnabled = firstApp?.enabled ?? props.feishuBinding?.enabled ?? false;
  const feishuAppId = props.feishuBinding?.appIdMasked || firstApp?.appIdPrefix || '';


  // 2. 校验并增删改 Webhook 配置项
  const handleAddWebhook = (): void => {
    const cleanName = draft.name.trim();
    const cleanUrl = draft.url.trim();
    if (cleanName.length === 0) { void antdMsg.warning('请填写 Webhook 名称'); return; }
    if (!isValidHttpUrl(cleanUrl)) { void antdMsg.warning('Webhook URL 必须为合法的 http:// 或 https:// 地址'); return; }
    const nextItem: { id: string; name: string; url: string; enabled: boolean; proxy?: string; token?: string } = {
      id: `wh-${String(Date.now())}-${Math.random().toString(36).slice(2, 7)}`,
      name: cleanName, url: cleanUrl, enabled: true,
    };
    if (draft.proxy.trim().length > 0) nextItem.proxy = draft.proxy.trim();
    if (draft.token.trim().length > 0) nextItem.token = draft.token.trim();
    props.onChangeWebhooks([...props.webhooks, nextItem]);
    setDraft({ name: '', url: '', proxy: '', token: '' }); setAddFormOpen(false);
  };

  const patchWh = (id: string, patch: Partial<Pick<types.BotWebhookConfig, 'enabled' | 'name' | 'url'>>): void => {
    props.onChangeWebhooks(props.webhooks.map((item) => {
      if (item.id !== id) return item;
      return { ...item, ...patch };
    }));
  };


  // 3. 派生飞书徽标文案并渲染飞书纳管、中继与 Webhook 列表
  let feishuStatusColor = feishuEnabled ? 'processing' : 'default';
  let feishuStatusText = feishuEnabled ? '已启用' : '已停用';
  if (firstApp !== undefined && firstApp.connected) { feishuStatusColor = 'success'; feishuStatusText = '长连接在线'; }
  const hasDirectFeishuApp = feishuAppId.length > 0 || firstApp !== undefined;
  const boundOpenIdCount = props.feishuOpenIds?.length ?? 0;
  const whFields: readonly (readonly [keyof typeof draft, string, string, boolean])[] = [
    ['name', 'Webhook 名称', '例如：QBot / Grok Bot 回调', false],
    ['url', '回调地址（URL）', 'https://example.com/webhook', false],
    ['proxy', 'HTTP 代理（可选）', '如 http://127.0.0.1:7892（走 Clash 节点）', false],
    ['token', 'Bearer Token（可选）', '对方要求鉴权时填写', true],];

  return (
    <section className="jb-bot-cfg-section" aria-label="渠道与 Webhook 管理">
      <div className="jb-bot-cfg-section__head">
        <span className="jb-bot-cfg-section__title">
          <antdIcons.ApiOutlined className="jb-icon-cyan" /><span>渠道与 Webhook</span></span>
        <antd.Tooltip title="在知识库中查看「外置中继 Worker」与「出站 Webhook」的通俗说明">
          <button type="button" className="jb-bot-guide-link" onClick={handleOpenGuide}>
            <antdIcons.BookOutlined /><span>知识库详解</span></button></antd.Tooltip></div>

      <div className="jb-bot-feishu-card">
        <div className="jb-bot-feishu-card__row">
          <span className="jb-bot-feishu-card__label">飞书渠道与 OpenID 纳管</span>
          {!hasDirectFeishuApp && boundOpenIdCount === 0 && <antd.Tag className="jb-tag-tight">未绑定</antd.Tag>}
          {!hasDirectFeishuApp && boundOpenIdCount > 0 && (
            <antd.Tag color="processing" className="jb-tag-tight">飞书分流 ({String(boundOpenIdCount)})</antd.Tag>)}
          {hasDirectFeishuApp && (
            <antd.Tag color={feishuStatusColor} className="jb-tag-tight">{feishuStatusText}</antd.Tag>)}
        </div>
        {hasDirectFeishuApp && (
          <div className="jb-bot-feishu-card__meta">
            {feishuAppId.length > 0 && <span className="jb-mono-chip">AppID: {feishuAppId}</span>}
            {firstApp !== undefined && <span className="jb-mono-chip">已处理: {String(firstApp.processedCount)}</span>}
          </div>)}
        {props.onChangeFeishuOpenIds !== undefined && (
          <div className="jb-bot-cfg-field" style={{ marginTop: 8 }}>
            <label className="jb-bot-cfg-label">关联飞书 OpenID / 群 ChatID（支持多个）</label>
            <antd.Select
              size="small" mode="tags" className="jb-full-width" tokenSeparators={[',', ' ', '\n', '，', ';']}
              value={[...(props.feishuOpenIds ?? [])]} placeholder="输入或粘贴 ou_xxx（个人）或 oc_xxx（群聊），回车添加"
              onChange={(vals) => {
                if (!Array.isArray(vals)) return;
                const clean = sanitizeFeishuOpenIds(vals, (b) => void antdMsg.warning(`忽略非法飞书 ID：${b}`));
                props.onChangeFeishuOpenIds?.(clean);
              }} />
            <div className="jb-bot-feishu-card__hint" style={{ marginTop: 4 }}>
              命中以上个人 ou_xxx 或群聊 oc_xxx 的飞书消息，将自动分流归入本机器人独立对话与审计。</div></div>)}</div>

      <div className="jb-bot-cfg-field">
        <label className="jb-bot-cfg-label">
          <span>外置中继 Worker（relayWorker）</span>
          <antd.Tooltip title={RELAY_TIP}>
            <antdIcons.QuestionCircleOutlined className="jb-help-tip-icon" /></antd.Tooltip>
        </label>
        <antd.Input
          size="small" allowClear placeholder="可选，如 XiaoHe（留空则走上方默认模型）" value={props.relayWorker}
          onChange={(ev) => props.onChangeRelayWorker(ev.target.value)} /></div>

      <div className="jb-bot-wh-head">
        <span className="jb-bot-cfg-label">
          <span>出站 Webhook ({String(props.webhooks.length)})</span>
          <antd.Tooltip title={WEBHOOK_TIP}>
            <antdIcons.QuestionCircleOutlined className="jb-help-tip-icon" /></antd.Tooltip>
        </span>
        <antd.Button
          size="small" type="dashed" icon={<antdIcons.PlusOutlined />}
          onClick={() => setAddFormOpen((p) => !p)}>添加 Webhook</antd.Button></div>

      {addFormOpen && (
        <div className="jb-bot-sched-form">
          {whFields.map(([key, label, ph, isPwd]) => {
            const Cmp = isPwd ? antd.Input.Password : antd.Input;
            return (
              <div key={key} className="jb-bot-cfg-field">
                <label className="jb-bot-cfg-label">{label}</label>
                <Cmp
                  size="small" placeholder={ph} value={draft[key]}
                  onChange={(ev) => setDraft((p) => ({ ...p, [key]: ev.target.value }))} /></div>);
          })}
          <div className="jb-bot-sched-form__foot">
            <antd.Button size="small" onClick={() => setAddFormOpen(false)}>取消</antd.Button>
            <antd.Button size="small" type="primary" onClick={handleAddWebhook}>加入列表</antd.Button></div></div>)}

      {props.webhooks.length === 0 && !addFormOpen && (
        <div className="jb-bot-cfg-empty">暂无 Webhook 配置，可点击右上角添加。</div>)}

      <div className="jb-bot-wh-list">
        {props.webhooks.map((wh) => {
          const proxyTxt = (wh.proxy ?? '').trim();
          const tokenTxt = (wh.token ?? '').trim();
          return (
            <div key={wh.id} className="jb-bot-wh-item" data-disabled={!wh.enabled}>
              <div className="jb-bot-wh-item__top">
                <antd.Input
                  size="small" placeholder="Webhook 名称" value={wh.name}
                  onChange={(ev) => patchWh(wh.id, { name: ev.target.value })} />
                <antd.Switch
                  size="small" checked={wh.enabled} aria-label={`切换 Webhook ${wh.name} 启停`}
                  onChange={(checked) => patchWh(wh.id, { enabled: checked })} />
                <antd.Button
                  size="small" danger type="text" icon={<antdIcons.DeleteOutlined />}
                  aria-label={`删除 Webhook ${wh.name}`}
                  onClick={() => props.onChangeWebhooks(props.webhooks.filter((item) => item.id !== wh.id))} /></div>
              <antd.Input
                size="small" placeholder="https://..." value={wh.url}
                onChange={(ev) => patchWh(wh.id, { url: ev.target.value })} />
              {(proxyTxt.length > 0 || tokenTxt.length > 0) && (
                <div className="jb-bot-feishu-card__meta">
                  {proxyTxt.length > 0 && <span className="jb-mono-chip">代理: {proxyTxt}</span>}
                  {tokenTxt.length > 0 && <span className="jb-mono-chip">Token 已配置</span>}</div>)}</div>);
        })}</div></section>);
}
