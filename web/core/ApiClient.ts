/**
 * 积木 AI 前端统一业务接口客户端（聚合全站 10 组 HTTP API、SSE 热同步与附件/群聊/清单/知识库/轨迹接口）。
 * 1. 分层约束：所有类型单向引用 `web/types/`，底层复用 `HttpBase` 与 `Logger`，零反向依赖 `stores/` 或 `plugins/`。
 * 2. 能力范围：涵盖健康鉴权、机器人/模型/工具、连续聊天流、多工作区、定时任务、飞书、审批、附件、工作清单、思考图/知识库、群聊与配置 SSE。
 * 3. 调用方：全站 `web/stores/*`、`web/plugins/**`、`web/shared/*` 及 `web/mobile/**`。
 */
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as httpBase from './HttpBase.ts';
import * as logger from './Logger.ts';

/** 透传底层 Bearer 令牌读写与 401 全局监听订阅能力。 */
export const { getSavedAuthToken, saveAuthToken, onUnauthorized } = httpBase;

/** 透传已上传附件元信息类型。 */
export type UploadedAttachment = types.UploadedAttachment;

//==========================================================
// 1. 健康探活、鉴权偏好、机器人目录、会话读写与伴生程序
//==========================================================

/** 拉取服务端健康探针与能力清单（GET ./api/health）。 */
export function fetchHealth(input?: { readonly silent?: boolean }): Promise<types.HealthInfo> {
  return httpBase.requestJson({ path: './api/health', reason: '探测后端服务健康态与能力清单', silent: input?.silent });
}

/** 探测当前访问请求鉴权状态（GET ./api/auth/me）。 */
export function fetchAuthMe(input?: { readonly silent?: boolean }): Promise<types.AuthMeResponse> {
  return httpBase.requestJson({
    path: './api/auth/me', reason: '探测当前浏览器鉴权身份', silent: input?.silent, suppressAuthEvent: true,
  });
}

/** 读取前端持久化偏好设置（GET ./api/auth/preferences）。 */
export async function fetchPreferences(input?: { readonly silent?: boolean }): Promise<types.WebPreferences> {
  const res = await httpBase.requestJson<{ readonly preferences?: types.WebPreferences }>({
    path: './api/auth/preferences', reason: '加载主题与引导进度偏好', silent: input?.silent,
  });
  return res.preferences ?? {};
}

/** 增量保存前端持久化偏好设置（PATCH ./api/auth/preferences）。 */
export async function patchPreferences(
  input: { readonly preferences: types.WebPreferences },
): Promise<types.WebPreferences> {
  const res = await httpBase.requestJson<{ readonly preferences?: types.WebPreferences }>({
    path: './api/auth/preferences', method: 'PATCH', body: { preferences: input.preferences }, reason: '持久化界面偏好',
  });
  return res.preferences ?? input.preferences;
}

/** 拉取全量机器人配置列表（GET ./api/bots）。 */
export async function fetchBots(input?: { readonly silent?: boolean }): Promise<readonly types.BotProfile[]> {
  const res = await httpBase.requestJson<{ readonly bots?: readonly types.BotProfile[] }>({
    path: './api/bots', reason: '获取机器人列表', silent: input?.silent,
  });
  return res.bots ?? [];
}

/** 拉取可用脱敏模型目录与思考档位能力（GET ./api/models）。 */
export async function fetchModels(input?: { readonly silent?: boolean }): Promise<readonly types.ModelOptionItem[]> {
  const res = await httpBase.requestJson<{ readonly models?: readonly types.ModelOptionItem[] }>({
    path: './api/models', reason: '获取可用模型目录', silent: input?.silent,
  });
  return res.models ?? [];
}

/** 拉取服务端已注册工具目录清单（GET ./api/tools）。 */
export async function fetchTools(input?: { readonly silent?: boolean }): Promise<readonly types.ToolCatalogEntry[]> {
  const res = await httpBase.requestJson<{ readonly tools?: readonly types.ToolCatalogEntry[] }>({
    path: './api/tools', reason: '获取已注册工具清单', silent: input?.silent,
  });
  return res.tools ?? [];
}

/** 分机器人拉取统一连续聊天流消息（GET ./api/bots/:botId/messages）。 */
export async function fetchBotMessages(input: {
  readonly botId: string; readonly limit?: number; readonly silent?: boolean;
}): Promise<readonly types.BotChatMessage[]> {
  const path = httpBase.buildQueryPath(`./api/bots/${encodeURIComponent(input.botId.trim())}/messages`, [
    ['limit', input.limit && input.limit > 0 ? String(input.limit) : undefined],
  ]);
  const res = await httpBase.requestJson<{ readonly messages?: readonly types.BotChatMessage[] }>({
    path, reason: '拉取机器人连续聊天消息流', silent: input.silent,
  });
  return res.messages ?? [];
}

/** 拉取指定机器人的会话地图快照（GET ./api/sessions/map）。 */
export async function fetchSessionMap(input?: {
  readonly botId?: string; readonly limit?: number; readonly includeArchived?: boolean; readonly silent?: boolean;
}): Promise<domainTypes.SessionMapSnapshot> {
  const path = httpBase.buildQueryPath('./api/sessions/map', [
    ['botId', input?.botId?.trim()],
    ['limit', input?.limit && input.limit > 0 ? String(input.limit) : undefined],
    ['includeArchived', input?.includeArchived ? '1' : undefined],
  ]);
  const res = await httpBase.requestJson<Partial<domainTypes.SessionMapSnapshot>>({
    path, reason: '拉取会话地图快照', silent: input?.silent,
  });
  const nodes = Array.isArray(res.nodes) ? res.nodes : [];
  const edges = Array.isArray(res.edges) ? res.edges : [];
  let archivedCount: number | undefined;
  if (typeof res.archivedCount === 'number' && Number.isFinite(res.archivedCount)) archivedCount = res.archivedCount;
  return {
    ok: res.ok === true, botId: httpBase.asTrim(res.botId, 'all'), count: nodes.length, archivedCount,
    nodes, edges, generatedAt: httpBase.asNum(res.generatedAt, Date.now()),
  };
}

/** 拉取单会话详情与完整历史消息轨迹（GET ./api/sessions/:id）。 */
export async function fetchSessionDetail(input: {
  readonly sessionId: string; readonly silent?: boolean;
}): Promise<types.SessionDetail> {
  const res = await httpBase.requestJson<{ readonly session: types.SessionDetail }>({
    path: `./api/sessions/${encodeURIComponent(input.sessionId)}`, reason: '读取会话详情', silent: input.silent,
  });
  return res.session;
}

/** 异步提交对话消息并立即返回会话编号（POST ./api/message/async）。 */
export function sendMessageAsync(input: {
  readonly botId: string; readonly model?: string; readonly thinkingEffort?: types.ThinkingEffort;
  readonly executionMode?: 'auto' | 'approve'; readonly sessionId?: string;
  readonly forkFromSessionId?: string; readonly text: string;
}): Promise<types.SendMessageAsyncResult> {
  const body: Record<string, string> = { bot: input.botId, text: input.text };
  if (input.model?.trim()) body.model = input.model.trim();
  if (input.thinkingEffort?.trim()) body.thinkingEffort = input.thinkingEffort;
  if (input.executionMode === 'auto' || input.executionMode === 'approve') body.executionMode = input.executionMode;
  if (input.forkFromSessionId?.trim()) body.forkFromSessionId = input.forkFromSessionId.trim();
  else if (input.sessionId?.trim()) body.sessionId = input.sessionId.trim();
  return httpBase.requestJson({ path: './api/message/async', method: 'POST', body, reason: '提交异步对话消息' });
}

/** 向已有会话追加新一轮对话消息（POST ./api/sessions/:id/messages）。 */
export function appendSessionMessage(
  input: types.AppendSessionMessageInput,
): Promise<types.AppendSessionMessageResult> {
  const body: Record<string, string> = { text: input.text };
  if (input.model?.trim()) body.model = input.model.trim();
  if (input.thinkingEffort?.trim()) body.thinkingEffort = input.thinkingEffort;
  if (input.botId?.trim()) body.botId = input.botId.trim();
  return httpBase.requestJson({
    path: `./api/sessions/${encodeURIComponent(input.sessionId.trim())}/messages`, method: 'POST', body,
    reason: `向会话 ${input.sessionId.trim()} 追加消息`,
  });
}

/** 中止指定正在生成的会话任务（POST ./api/sessions/:id/stop）。 */
export function stopSession(input: { readonly sessionId: string }): Promise<types.StopSessionResult> {
  return httpBase.requestJson({
    path: `./api/sessions/${encodeURIComponent(input.sessionId)}/stop`, method: 'POST', body: {}, reason: '停止会话生成',
  });
}

/** 局部更新会话标题或归档状态（PATCH ./api/sessions/:id）。 */
export function patchSession(input: types.PatchSessionInput): Promise<types.PatchSessionResult> {
  const body: Record<string, unknown> = {};
  if (input.archived !== undefined) body.archived = input.archived;
  if (input.title !== undefined) body.title = input.title.trim();
  return httpBase.requestJson({
    path: `./api/sessions/${encodeURIComponent(input.sessionId.trim())}`, method: 'PATCH', body, reason: '更新会话元信息',
  });
}

/** 物理彻底删除整场会话及关联聊天流、磁盘归档与 VGR 记忆抽屉（DELETE ./api/sessions/:id）。 */
export function deleteSession(input: {
  readonly sessionId: string;
  readonly purgeVgr?: boolean;
  readonly purgeFiles?: boolean;
}): Promise<{
  readonly ok: boolean;
  readonly sessionId: string;
  readonly deleted: boolean;
  readonly deletedSessions: number;
  readonly deletedMessages: number;
  readonly deletedBotMessages: number;
  readonly removedFiles: number;
  readonly removedVgrSources: number;
}> {
  const path = httpBase.buildQueryPath(`./api/sessions/${encodeURIComponent(input.sessionId.trim())}`, [
    ['purgeVgr', input.purgeVgr === false ? 'false' : undefined],
    ['purgeFiles', input.purgeFiles === false ? 'false' : undefined],
  ]);
  return httpBase.requestJson({ path, method: 'DELETE', reason: '物理删除会话及关联记忆' });
}

/** 物理删除机器人连续聊天流中的单条消息（DELETE ./api/bots/:botId/messages/:messageId）。 */
export function deleteBotMessage(input: {
  readonly botId: string;
  readonly messageId: string;
  readonly purgeSession?: boolean;
}): Promise<{
  readonly ok: boolean;
  readonly botId: string;
  readonly messageId: string;
  readonly sessionId: string;
  readonly deleted: boolean;
  readonly deletedMessages: number;
}> {
  const path = httpBase.buildQueryPath(
    `./api/bots/${encodeURIComponent(input.botId.trim())}/messages/${encodeURIComponent(input.messageId.trim())}`,
    [['purgeSession', input.purgeSession === true ? 'true' : undefined]],
  );
  return httpBase.requestJson({ path, method: 'DELETE', reason: '物理删除机器人单条聊天消息' });
}

/** 读取脱敏服务端配置快照（GET ./api/settings）。 */
export async function fetchSettings(input?: { readonly silent?: boolean }): Promise<Record<string, unknown>> {
  const res = await httpBase.requestJson<{ readonly settings?: Record<string, unknown> }>({
    path: './api/settings', reason: '读取脱敏服务端配置快照', silent: input?.silent,
  });
  return res.settings ?? {};
}

/** 触发服务端重新读取 config.yaml 并返回最新脱敏配置（POST ./api/settings/reload）。 */
export async function reloadSettings(): Promise<Record<string, unknown>> {
  const res = await httpBase.requestJson<{ readonly settings?: Record<string, unknown> }>({
    path: './api/settings/reload', method: 'POST', body: {}, reason: '触发服务端重读 config.yaml',
  });
  return res.settings ?? {};
}

/** 拉取伴生插件服务（/ Magpie / VGR 等）的在线状态与探活摘要（GET ./api/programs）。 */
export async function fetchPrograms(
  input?: { readonly silent?: boolean },
): Promise<readonly types.ProgramStatusItem[]> {
  // 1. 请求后端伴生程序探活快照
  const res = await httpBase.requestJson<{ readonly programs?: readonly unknown[] }>({
    path: './api/programs', reason: '拉取伴生程序在线状态', silent: input?.silent,
  });
  if (!Array.isArray(res.programs)) return [];


  // 2. 逐条规整端口、延迟摘要与版本字段
  const out: types.ProgramStatusItem[] = [];
  for (const raw of res.programs) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const rec = httpBase.asRec(raw);
    const id = httpBase.asTrim(rec.id) || httpBase.asTrim(rec.name);
    const name = httpBase.asTrim(rec.title) || httpBase.asTrim(rec.name) || id;
    if (!id && !name) continue;
    let port = Math.floor(httpBase.asNum(rec.port));
    const rawUrl = httpBase.asTrim(rec.url);
    if (port <= 0 && rawUrl) {
      try {
        const p = Number(new URL(rawUrl).port);
        port = Number.isFinite(p) && p > 0 ? Math.floor(p) : 0;
      } catch {
        port = 0;
      }
    }
    let summary = httpBase.asTrim(rec.summary) || undefined;
    if (!summary && rawUrl) {
      const lat = httpBase.asNum(rec.latencyMs, -1);
      summary = lat >= 0 ? `${rawUrl} · 探测 ${String(Math.round(lat))}ms` : rawUrl;
    }
    out.push({
      id: id || name.toLowerCase(), name, port: Math.max(0, port), online: rec.online === true,
      version: httpBase.asTrim(rec.version) || undefined, summary,
    });
  }
  return out;
}

/** 查询第三方离线运行时（d3runtime）全部 5 类包状态清单（GET ./api/d3runtime/status）。 */
export async function fetchD3RuntimeStatus(
  input?: { readonly silent?: boolean },
): Promise<readonly types.D3RuntimeItem[]> {
  const res = await httpBase.requestJson<{ readonly items?: readonly types.D3RuntimeItem[] }>({
    path: './api/d3runtime/status', reason: '查询离线运行时 d3runtime 状态清单', silent: input?.silent,
  });
  return res.items ?? [];
}

/** 按指定线路（cn/global）启动离线运行时下载与安装（POST ./api/d3runtime/install）。 */
export async function installD3Runtime(input: {
  readonly id: types.D3RuntimeId; readonly region: types.D3NetworkRegion;
}): Promise<{ readonly ok: boolean; readonly started: boolean; readonly item?: types.D3RuntimeItem }> {
  return httpBase.requestJson({
    path: './api/d3runtime/install', method: 'POST', body: input, reason: `安装离线运行时 ${input.id}`,
  });
}

/** 取消正在下载中的离线运行时任务（POST ./api/d3runtime/cancel）。 */
export async function cancelD3Runtime(input: {
  readonly id: types.D3RuntimeId;
}): Promise<{ readonly ok: boolean; readonly cancelled: boolean }> {
  return httpBase.requestJson({
    path: './api/d3runtime/cancel', method: 'POST', body: input, reason: `取消安装离线运行时 ${input.id}`,
  });
}

/** 保存本地开发源码根目录与编辑器路径映射（PATCH ./api/settings/dev）。 */
export async function updateDevSettings(input: types.UpdateDevSettingsInput): Promise<types.UpdateDevSettingsResult> {
  const body: Record<string, string> = {};
  if (input.sourceDir !== undefined) body.sourceDir = input.sourceDir.trim();
  if (input.editorPath !== undefined) body.editorPath = input.editorPath.trim();
  const res = await httpBase.requestJson<Partial<types.UpdateDevSettingsResult>>({
    path: './api/settings/dev', method: 'PATCH', body, reason: '保存本地开发源码映射配置',
  });
  return { ok: res.ok === true, sourceAvailable: res.sourceAvailable, settings: res.settings };
}

/** 局域网开放目录单条配置项契约。 */
export interface SharedDirItem {
  readonly id: string;                                                /** 开放目录唯一标识 */
  readonly name: string;                                              /** 中文展示名称 */
  readonly path: string;                                              /** 宿主机本机目录路径 */
  readonly enabled: boolean;                                          /** 是否启用对外访问 */
  readonly read: boolean;                                             /** 是否允许读取与列举 */
  readonly write: boolean;                                            /** 是否允许写入与建目录 */
  readonly delete: boolean;                                           /** 是否允许删除条目 */
}

/** 局域网开放目录整体配置快照契约。 */
export interface SharedDirsSettings {
  readonly lanNoToken: boolean;                                       /** 是否允许私网局域网 IP 免令牌直连 */
  readonly items: readonly SharedDirItem[];                           /** 开放目录列表 */
}

/** 读取局域网开放目录配置（GET ./api/settings/shares）。 */
export async function fetchSharedDirsSettings(input?: {
  readonly silent?: boolean;                                          /** 是否静默前端日志 */
}): Promise<SharedDirsSettings> {
  const res = await httpBase.requestJson<{
    readonly lanNoToken?: boolean;                                    /** 局域网免令牌直连开关 */
    readonly items?: readonly SharedDirItem[];                        /** 开放目录列表 */
  }>({
    path: './api/settings/shares', reason: '读取局域网开放目录配置', silent: input?.silent === true,
  });
  return { lanNoToken: res.lanNoToken === true, items: Array.isArray(res.items) ? res.items : [] };
}

/** 保存局域网开放目录配置并立即热重载（PUT ./api/settings/shares）。 */
export async function saveSharedDirsSettings(input: SharedDirsSettings): Promise<SharedDirsSettings> {
  const res = await httpBase.requestJson<{
    readonly lanNoToken?: boolean;                                    /** 局域网免令牌直连开关 */
    readonly items?: readonly SharedDirItem[];                        /** 开放目录列表 */
  }>({
    path: './api/settings/shares', method: 'PUT', body: input, reason: '保存局域网开放目录配置',
  });
  return { lanNoToken: res.lanNoToken === true, items: Array.isArray(res.items) ? res.items : [] };
}

//==========================================================
// 2. 多工作区（Workspaces）接口
//==========================================================

/** 拉取全部工作区摘要列表与统计计数（GET ./api/workspaces）。 */
export async function fetchWorkspaces(
  input?: { readonly silent?: boolean },
): Promise<readonly domainTypes.WorkspaceSummary[]> {
  const res = await httpBase.requestJson<{ readonly workspaces?: readonly domainTypes.WorkspaceSummary[] }>({
    path: './api/workspaces', reason: '获取工作区列表与会话统计', silent: input?.silent === true,
  });
  return res.workspaces ?? [];
}

/** 安全创建新工作区（POST ./api/workspaces）。 */
export async function createWorkspace(input: domainTypes.CreateWorkspaceInput): Promise<domainTypes.WorkspaceSummary> {
  const body: Record<string, string> = { id: input.id.trim() };
  if (input.name?.trim()) body.name = input.name.trim();
  if (input.description?.trim()) body.description = input.description.trim();
  if (input.defaultBotId?.trim()) body.defaultBotId = input.defaultBotId.trim();
  const res = await httpBase.requestJson<{ readonly workspace: domainTypes.WorkspaceSummary }>({
    path: './api/workspaces', method: 'POST', body, reason: `创建新工作区 ${body.id}`,
  });
  return res.workspace;
}

/** 安全列出指定工作区下的相对文件与目录（GET ./api/workspaces/:id/files）。 */
export async function fetchWorkspaceFiles(input: {
  readonly workspaceId: string; readonly subPath?: string; readonly silent?: boolean;
}): Promise<domainTypes.WorkspaceFilesResult> {
  const safeWs = encodeURIComponent(input.workspaceId.trim());
  const path = httpBase.buildQueryPath(`./api/workspaces/${safeWs}/files`, [['path', input.subPath?.trim()]]);
  const res = await httpBase.requestJson<Partial<domainTypes.WorkspaceFilesResult>>({
    path, reason: '查看工作区相对文件清单', silent: input.silent === true,
  });
  return {
    ok: res.ok === true, workspaceId: httpBase.asTrim(res.workspaceId, input.workspaceId.trim()),
    path: httpBase.asStr(res.path) || '.', entries: Array.isArray(res.entries) ? res.entries : [],
    truncated: res.truncated === true,
  };
}

/** 拉取指定工作区的树形会话地图快照（GET ./api/workspaces/:id/sessions/map）。 */
export async function fetchWorkspaceSessionMap(input: {
  readonly workspaceId: string; readonly limit?: number; readonly includeArchived?: boolean; readonly silent?: boolean;
}): Promise<domainTypes.WorkspaceSessionMapSnapshot> {
  const safeWs = encodeURIComponent(input.workspaceId.trim());
  const path = httpBase.buildQueryPath(`./api/workspaces/${safeWs}/sessions/map`, [
    ['limit', input.limit && input.limit > 0 ? String(input.limit) : undefined],
    ['includeArchived', input.includeArchived ? '1' : undefined],
  ]);
  const res = await httpBase.requestJson<Partial<domainTypes.WorkspaceSessionMapSnapshot>>({
    path, reason: `拉取工作区 ${input.workspaceId} 会话树`, silent: input.silent === true,
  });
  const nodes = Array.isArray(res.nodes) ? res.nodes : [];
  const edges = Array.isArray(res.edges) ? res.edges : [];
  let archivedCount: number | undefined;
  if (typeof res.archivedCount === 'number' && Number.isFinite(res.archivedCount)) archivedCount = res.archivedCount;
  return {
    ok: res.ok === true, workspaceId: httpBase.asTrim(res.workspaceId, input.workspaceId.trim()),
    count: nodes.length, archivedCount, nodes, edges, generatedAt: httpBase.asNum(res.generatedAt, Date.now()),
  };
}

/** 在指定工作区内新建根会话或分叉子会话（POST ./api/workspaces/:id/sessions）。 */
export function startOrForkWorkspaceSession(
  input: domainTypes.StartWorkspaceSessionInput,
): Promise<domainTypes.WorkspaceSessionStartResult> {
  const body: Record<string, string> = { text: input.text };
  if (input.botId?.trim()) body.botId = input.botId.trim();
  if (input.model?.trim()) body.model = input.model.trim();
  if (input.thinkingEffort?.trim()) body.thinkingEffort = input.thinkingEffort;
  if (input.kind === 'front' || input.kind === 'work') body.kind = input.kind;
  if (input.forkFromSessionId?.trim()) body.forkFromSessionId = input.forkFromSessionId.trim();
  return httpBase.requestJson({
    path: `./api/workspaces/${encodeURIComponent(input.workspaceId.trim())}/sessions`,
    method: 'POST', body, reason: '在工作区发起或分叉会话',
  });
}

//==========================================================
// 3. 机器人管理、提示词文件、定时任务与飞书状态
//==========================================================

/** 新建机器人 / 接入外部 Agent 入参契约。 */
export interface CreateBotProfileInput {
  readonly name: string;                           /** 机器人名称 */
  readonly model?: string;                         /** 默认模型 */
  readonly workspace?: string;                     /** 默认工作区 */
  readonly systemPrompt?: string;                  /** 系统提示词 */
  readonly relayWorker?: string;                   /** 中继 Worker ID */
  readonly parentBotId?: string;                   /** 可选直属父级机器人 ID */
  readonly sharedMemberBotIds?: readonly string[]; /** 可选共同参与好友机器人 ID 列表 */
  readonly avatar?: string;                        /** 可选自定义头像地址 */
  readonly webhooks?: readonly types.BotWebhookConfig[]; /** 外置 Webhook 配置 */
  readonly feishuOpenIds?: readonly string[];      /** 纳管飞书 ID 列表 */
}

/** 新建机器人或接入外部 Agent 配置（POST ./api/bots）。 */
export function createBotProfile(
  input: CreateBotProfileInput,
): Promise<{ readonly ok: boolean; readonly bot: types.BotProfile }> {
  return httpBase.requestJson({ path: './api/bots', method: 'POST', body: input, reason: `新建机器人「${input.name}」` });
}

/** 增量更新指定机器人的模型、工作区、提示词或通道配置（PATCH ./api/bots/:id）。 */
export function patchBotConfig(
  input: types.PatchBotConfigInput,
): Promise<types.PatchBotConfigResult<types.BotProfile>> {
  const body = httpBase.pickDefined(input, [
    'name', 'model', 'workspace', 'systemPrompt', 'relayWorker',
    'parentBotId', 'sharedMemberBotIds', 'avatar', 'webhooks', 'feishuOpenIds',
  ]);
  return httpBase.requestJson({
    path: `./api/bots/${encodeURIComponent(input.botId.trim())}`, method: 'PATCH', body, reason: `更新机器人 ${input.botId}`,
  });
}

/** 读取 prompts/ 目录下指定提示词文件正文（GET ./api/prompts/file）。 */
export function readPromptFile(input: {
  readonly path: string;
}): Promise<{ readonly ok: boolean; readonly path: string; readonly content: string }> {
  return httpBase.requestJson({
    path: `./api/prompts/file?path=${encodeURIComponent(input.path)}`, reason: `读取提示词文件 ${input.path}`,
  });
}

/** 覆写保存 prompts/ 目录下指定提示词文件（PUT ./api/prompts/file）。 */
export function savePromptFile(input: {
  readonly path: string; readonly content: string;
}): Promise<{ readonly ok: boolean; readonly path: string; readonly size: number }> {
  return httpBase.requestJson({
    path: './api/prompts/file', method: 'PUT', body: input, reason: `保存提示词文件 ${input.path}`,
  });
}

/** 在本机文件管理器中打开 prompts/ 提示词目录（POST ./api/dev/open-prompts-dir）。 */
export async function openPromptsDirectory(): Promise<void> {
  await httpBase.requestJson({ path: './api/dev/open-prompts-dir', method: 'POST', body: {}, reason: '打开 prompts 目录' });
}

/** 查询后台定时扫描任务列表（GET ./api/scheduler/jobs）。 */
export async function listSchedulerJobs(input?: types.SchedulerListQuery): Promise<readonly types.ScheduledJob[]> {
  const path = httpBase.buildQueryPath('./api/scheduler/jobs', [
    ['enabled', input?.enabled !== undefined ? String(input.enabled) : undefined],
    ['workspaceId', input?.workspaceId?.trim()],
  ]);
  const res = await httpBase.requestJson<{ readonly jobs?: readonly types.ScheduledJob[] }>({
    path, reason: '查询定时任务列表', silent: input?.silent === true,
  });
  return res.jobs ?? [];
}

/** 新建后台定时扫描任务（POST ./api/scheduler/jobs）。 */
export async function createSchedulerJob(input: types.SchedulerCreateInput): Promise<types.ScheduledJob> {
  const body = httpBase.pickDefined(input, [
    'name', 'intervalMinutes', 'prompt', 'workspaceId', 'botId', 'model', 'createdFromSessionId', 'enabled',
  ]);
  const res = await httpBase.requestJson<{ readonly job: types.ScheduledJob }>({
    path: './api/scheduler/jobs', method: 'POST', body, reason: '新建后台定时任务',
  });
  return res.job;
}

/** 增量更新指定定时任务的配置或启停状态（PATCH ./api/scheduler/jobs/:id）。 */
export async function patchSchedulerJob(input: types.SchedulerUpdateInput): Promise<types.ScheduledJob> {
  const body = httpBase.pickDefined(input, [
    'name', 'intervalMinutes', 'prompt', 'workspaceId', 'botId', 'model', 'enabled',
  ]);
  const res = await httpBase.requestJson<{ readonly job: types.ScheduledJob }>({
    path: `./api/scheduler/jobs/${encodeURIComponent(input.id.trim())}`, method: 'PATCH', body,
    reason: `更新定时任务 ${input.id}`,
  });
  return res.job;
}

/** 删除指定后台定时任务（DELETE ./api/scheduler/jobs/:id）。 */
export function deleteSchedulerJob(input: { readonly id: string }): Promise<types.SchedulerDeleteResult> {
  return httpBase.requestJson({
    path: `./api/scheduler/jobs/${encodeURIComponent(input.id.trim())}`, method: 'DELETE', reason: `删除定时任务 ${input.id}`,
  });
}

/** 立即触发试跑一次指定后台定时任务（POST ./api/scheduler/jobs/:id/run）。 */
export function runSchedulerJob(input: { readonly id: string }): Promise<types.SchedulerTriggerResult> {
  return httpBase.requestJson({
    path: `./api/scheduler/jobs/${encodeURIComponent(input.id.trim())}/run`, method: 'POST', body: {},
    reason: `试跑定时任务 ${input.id}`,
  });
}

/** 查询飞书通道总开关与各应用在线状态快照（GET ./api/feishu/status）。 */
export async function fetchFeishuStatus(input?: { readonly silent?: boolean }): Promise<types.FeishuStatusSnapshot> {
  const res = await httpBase.requestJson<Partial<types.FeishuStatusSnapshot>>({
    path: './api/feishu/status', reason: '查询飞书状态快照', silent: input?.silent === true,
  });
  return {
    ok: res.ok === true, enabled: res.enabled === true, pingTimeoutSec: res.pingTimeoutSec,
    apps: Array.isArray(res.apps) ? res.apps : [],
  };
}

//==========================================================
// 4. 会话轨迹、审计 Markdown、载荷快照与 VSCode 跳转
//==========================================================

/** 读取单会话服务端执行轨迹日志（GET ./api/sessions/:id/log）。 */
export async function fetchSessionLog(input: {
  readonly sessionId: string; readonly silent?: boolean; readonly rawOnly?: boolean;
}): Promise<types.SessionLogResponse> {
  const res = await httpBase.requestJson<Partial<types.SessionLogResponse>>({
    path: `./api/sessions/${encodeURIComponent(input.sessionId)}/log` + (input.rawOnly ? '?view=raw' : ''),
    reason: '读取单会话执行轨迹日志', silent: input.silent === true,
  });
  return {
    ok: res.ok === true, sessionId: input.sessionId, logPath: httpBase.asStr(res.logPath),
    lines: Array.isArray(res.lines) ? res.lines : [],
    treeSteps: Array.isArray(res.treeSteps) ? res.treeSteps : undefined,
  };
}

/** 读取单会话可读审计 Markdown 与分步系统提示词快照（GET ./api/sessions/:id/readable-md）。 */
export async function fetchSessionReadableMd(input: {
  readonly sessionId: string; readonly silent?: boolean;
}): Promise<types.SessionReadableMdResponse> {
  // 1. 拉取后端可读审计文档及原始提示词快照列表
  const sid = input.sessionId.trim();
  const res = await httpBase.requestJson<Partial<types.SessionReadableMdResponse>>({
    path: `./api/sessions/${encodeURIComponent(sid)}/readable-md`,
    reason: '读取会话审计 Markdown', silent: input.silent === true,
  });


  // 2. 规整分步系统提示词快照条目（扁平循环，过滤非法记录）
  const promptSnapshots: types.SessionPromptSnapshotItem[] = [];
  const rawSnapshots = Array.isArray(res.promptSnapshots) ? res.promptSnapshots : [];
  for (const item of rawSnapshots) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const r = httpBase.asRec(item);
    const content = httpBase.asStr(r.content);
    promptSnapshots.push({
      step: httpBase.asNum(r.step), relPath: httpBase.asStr(r.relPath),
      charCount: httpBase.asNum(r.charCount, content.length), content,
    });
  }
  return {
    ok: res.ok === true, sessionId: httpBase.asTrim(res.sessionId, sid),
    relPath: httpBase.asStr(res.relPath), markdown: httpBase.asStr(res.markdown), promptSnapshots,
  };
}

/** 读取会话提示词快照或超长工具返回全文（GET ./api/sessions/:id/prompt-artifact）。 */
export async function fetchSessionPromptArtifact(input: {
  readonly sessionId: string; readonly file: string; readonly silent?: boolean;
}): Promise<types.SessionPromptArtifactResponse> {
  const sid = input.sessionId.trim();
  const file = input.file.trim();
  const res = await httpBase.requestJson<Partial<types.SessionPromptArtifactResponse> & { readonly text?: unknown }>({
    path: `./api/sessions/${encodeURIComponent(sid)}/prompt-artifact?file=${encodeURIComponent(file)}`,
    reason: '读取会话提示词或工具返回正文', silent: input.silent === true,
  });
  const content = httpBase.asStr(res.content) || httpBase.asStr(res.text);
  return {
    ok: res.ok === true, sessionId: sid, file: httpBase.asTrim(res.file, file),
    content, charCount: httpBase.asNum(res.charCount, content.length),
  };
}

/** 读取总线日志中指定日期与文件名的脱敏 JSON 载荷快照（GET ./api/logs/payload/:date/:file）。 */
export async function fetchLogPayload(input: { readonly date: string; readonly file: string }): Promise<unknown> {
  const res = await httpBase.requestJson<{ readonly data?: unknown }>({
    path: `./api/logs/payload/${encodeURIComponent(input.date)}/${encodeURIComponent(input.file)}`,
    reason: '查看总线脱敏 JSON 快照', silent: true,
  });
  return res.data;
}

/** 调用本机开发接口在 VSCode 中打开指定源码位置（POST ./api/dev/open-in-vscode）。 */
export function openInVscode(
  input: { readonly location: string },
): Promise<{ readonly ok: boolean; readonly opened: string }> {
  return httpBase.requestJson({
    path: './api/dev/open-in-vscode', method: 'POST', body: { location: input.location }, reason: '在 VSCode 打开源码位置',
  });
}

//==========================================================
// 5. CLI 命令审核卡片与任务栏闪烁
//==========================================================

/** 对话 CLI 执行模式枚举（逐条审核 / 自动放行）。 */
export type ExecutionMode = 'approve' | 'auto';

/** CLI 审核卡片用户裁决动作枚举。 */
export type ToolApprovalDecision = 'approve' | 'approve_all' | 'deny';

/** 挂起等待人工拍板的单条 CLI 审核卡片结构。 */
export interface ToolApprovalItem {
  readonly id: string;        /** 20 位审核卡片唯一 ID */
  readonly sessionId: string; /** 关联 20 位会话编号 */
  readonly botId: string;     /** 所属机器人 ID */
  readonly toolName: string;  /** 工具名称 */
  readonly command: string;   /** 待执行的完整 CLI 命令 */
  readonly cwd: string;       /** 相对工作区执行子目录 */
  readonly reason: string;    /** AI 说明的执行原因 */
  readonly status: 'pending'; /** 当前挂起态 */
  readonly createdAt: number; /** 创建毫秒时间戳 */
}

/** 查询当前挂起等待人工拍板的 CLI 审核卡片列表（GET ./api/approvals）。 */
export async function fetchPendingApprovals(input?: {
  readonly botId?: string; readonly sessionId?: string; readonly silent?: boolean;
}): Promise<readonly ToolApprovalItem[]> {
  const path = httpBase.buildQueryPath('./api/approvals', [
    ['botId', input?.botId?.trim()], ['sessionId', input?.sessionId?.trim()],
  ]);
  const res = await httpBase.requestJson<{ readonly items?: readonly ToolApprovalItem[] }>({
    path, reason: '查询待审核 CLI 命令列表', silent: input?.silent !== false,
  });
  return res.items ?? [];
}

/** 提交单条 CLI 审核卡片的用户裁决结果（POST ./api/approvals/:id/decide）。 */
export function decideToolApproval(input: {
  readonly id: string; readonly decision: ToolApprovalDecision; readonly note?: string;
}): Promise<{ readonly ok: boolean; readonly found?: boolean }> {
  const body: Record<string, string> = { decision: input.decision };
  if (input.note?.trim()) body.note = input.note.trim();
  return httpBase.requestJson({
    path: `./api/approvals/${encodeURIComponent(input.id.trim())}/decide`, method: 'POST', body,
    reason: `提交 CLI 审核裁决（${input.decision}）`,
  });
}

/** 触发桌面壳窗口任务栏闪烁提醒，接口失败时静默返回 false（POST ./api/shell/attention）。 */
export async function triggerShellAttention(): Promise<boolean> {
  try {
    const res = await httpBase.requestJson<{ readonly flashed?: boolean }>({
      path: './api/shell/attention', method: 'POST', body: {}, reason: '触发任务栏闪烁提醒', silent: true,
    });
    return res.flashed === true;
  } catch {
    return false;
  }
}

//==========================================================
// 6. 全站统一附件上传与鉴权 URL 解析
//==========================================================

/** 常见图片文件扩展名匹配正则。 */
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/iu;

/** 站内附件相对接口路径匹配正则。 */
const INTERNAL_ATTACHMENT_RE = /^(?:\.\/|\/(?:[^/?#]+\/)*)api\/attachments\/[^/?#]+/u;

/** 单文件上传大小硬上限（100 MiB）。 */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** 判断浏览器文件对象是否属于图片类型。 */
export function isImageFile(input: { readonly file: File }): boolean {
  return input.file.type.toLowerCase().startsWith('image/') || IMAGE_EXT_RE.test(input.file.name);
}

/** 判断给定地址是否为站内附件接口 URL。 */
export function isAttachmentApiUrl(input: { readonly rawUrl: string }): boolean {
  const clean = input.rawUrl.trim();
  if (clean.length === 0) return false;
  if (INTERNAL_ATTACHMENT_RE.test(clean)) return true;
  if (typeof window !== 'undefined' && /^https?:\/\//iu.test(clean)) {
    try {
      const parsed = new URL(clean);
      return parsed.origin === window.location.origin && /(?:^|\/)api\/attachments\/[^/?#]+/u.test(parsed.pathname);
    } catch {
      return false;
    }
  }
  return false;
}

/** 将本地 File 对象异步读取为纯 base64 字符串。 */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') { reject(new Error('读取文件内容失败')); return; }
      const idx = reader.result.indexOf(',');
      resolve(idx >= 0 ? reader.result.slice(idx + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error(`读取文件「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}

/**
 * 上传单个浏览器 File 文件到后端持久化附件存储（POST ./api/attachments）。
 * @param input 待上传文件对象及可选归属机器人/工作区 ID。
 * @returns 规整后的已上传附件元信息。
 */
export async function uploadAttachmentFile(input: {
  readonly file: File; readonly botId?: string; readonly workspaceId?: string;
}): Promise<types.UploadedAttachment> {
  // 1. 校验体积上限并异步读取文件为 Base64 载荷
  const { file } = input;
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`文件「${file.name}」超过 ${commonUtils.formatFileSize({ bytes: MAX_UPLOAD_BYTES })} 上限`);
  }
  const fileName = file.name.trim() || 'attachment';
  const mimeType = file.type.trim() || 'application/octet-stream';
  const dataBase64 = await readFileAsBase64(file);


  // 2. 组装请求体并提交至后端附件存储接口
  const body: Record<string, string> = { fileName, mimeType, dataBase64 };
  if (input.botId?.trim()) body.botId = input.botId.trim();
  if (input.workspaceId?.trim()) body.workspaceId = input.workspaceId.trim();
  const res = await httpBase.requestJson<{ readonly attachment?: unknown }>({
    path: './api/attachments', method: 'POST', body, reason: `上传附件「${fileName}」`,
  });


  // 3. 规整服务端返回的附件元信息与访问地址
  const rec = httpBase.asRec(res.attachment);
  const id = httpBase.asTrim(rec.id);
  const encId = encodeURIComponent(id);
  const url = httpBase.asTrim(rec.url) || (id ? `./api/attachments/${encId}` : '');
  if (!url) throw new Error('附件上传成功但服务端未返回有效访问地址');
  return {
    id, fileName: httpBase.asTrim(rec.fileName, fileName), mimeType: httpBase.asTrim(rec.mimeType, mimeType),
    size: Math.max(0, httpBase.asNum(rec.size, file.size)),
    isImage: typeof rec.isImage === 'boolean' ? rec.isImage : isImageFile({ file }),
    url, apiPath: httpBase.asTrim(rec.apiPath) || (id ? `/api/attachments/${encId}` : ''),
    createdAt: httpBase.asNum(rec.createdAt, Date.now()),
  };
}

/** 统一解析站内附件或图片 URL（兼容反代子路径，自动附带 Bearer token 与可选 download=1）。 */
export function resolveAttachmentHref(input: { readonly rawUrl: string; readonly download?: boolean }): string {
  const clean = input.rawUrl.trim();
  if (!clean || !isAttachmentApiUrl({ rawUrl: clean })) return clean;
  const prefixed = clean.startsWith('/api/attachments/') ? `.${clean}` : clean;
  const resolved = logger.resolveApiRequestPath(prefixed);
  const qIdx = resolved.indexOf('?');
  const pathPart = qIdx >= 0 ? resolved.slice(0, qIdx) : resolved;
  const params = new URLSearchParams(qIdx >= 0 ? resolved.slice(qIdx + 1) : '');
  if (input.download === true) params.set('download', '1');
  const token = httpBase.getSavedAuthToken();
  if (token.length > 0) params.set('token', token);
  const qs = params.toString();
  return qs.length > 0 ? `${pathPart}?${qs}` : pathPart;
}

/** 按统一规范将已上传附件格式化为 Markdown 图片或附件卡片链接语法。 */
export function formatAttachmentMarkdown(input: { readonly attachment: types.UploadedAttachment }): string {
  const att = input.attachment;
  const name = att.fileName.replace(/[\r\n]+/gu, ' ').replace(/[[\]]/gu, ' ').trim() || '附件';
  if (att.isImage) return `![${name}](${att.url})`;
  return `[📎 ${name} (${commonUtils.formatFileSize({ bytes: att.size })})](${att.url})`;
}

//==========================================================
// 7. 工作清单（Checklist）接口
//==========================================================

/** 规范化单条工作清单进展记录块对象。 */
function normBlock(raw: unknown): domainTypes.ChecklistBlock {
  const r = httpBase.asRec(raw);
  const createdAt = httpBase.asNum(r.createdAt);
  return {
    id: httpBase.asStr(r.id), type: httpBase.asTrim(r.type, 'markdown'), title: httpBase.asStr(r.title),
    author: httpBase.asTrim(r.author, '成员'), authorRole: r.authorRole === 'ai' ? 'ai' : 'human',
    content: httpBase.asStr(r.content), createdAt, updatedAt: httpBase.asNum(r.updatedAt, createdAt),
  };
}

/** 规范化单条工作清单任务及其嵌套进展记录块数组。 */
function normChecklistItem(raw: unknown): domainTypes.ChecklistItem {
  const r = httpBase.asRec(raw);
  const createdAt = httpBase.asNum(r.createdAt);
  return {
    id: httpBase.asStr(r.id), parentId: httpBase.asTrim(r.parentId) || null, title: httpBase.asStr(r.title),
    content: httpBase.asStr(r.content), tags: commonUtils.normalizeTagList({ raw: r.tags }),
    done: r.done === true, sortOrder: httpBase.asNum(r.sortOrder),
    blocks: Array.isArray(r.blocks) ? r.blocks.map(normBlock) : [],
    createdAt, updatedAt: httpBase.asNum(r.updatedAt, createdAt),
  };
}

/** 拉取工作清单任务列表（支持按状态、标签与关键字筛选，GET ./api/checklist/items）。 */
export async function fetchChecklistItems(
  input?: domainTypes.FetchChecklistItemsInput,
): Promise<domainTypes.ChecklistItemsResponse> {
  const tagParam = input?.tag?.trim() ? commonUtils.normalizeTagText({ raw: input.tag }) : undefined;
  const path = httpBase.buildQueryPath('./api/checklist/items', [
    ['status', input?.status], ['tag', tagParam], ['q', input?.q?.trim()],
  ]);
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly items?: readonly unknown[] }>({
    path, reason: '拉取工作清单任务列表', silent: input?.silent === true,
  });
  const rawItems = Array.isArray(res.items) ? res.items : [];
  const items = rawItems.map(normChecklistItem).filter((i) => i.id.length > 0);
  return { ok: res.ok === true, count: items.length, items };
}

/** 新建工作清单主任务或子任务（POST ./api/checklist/items）。 */
export async function createChecklistItem(
  input: domainTypes.CreateChecklistItemInput,
): Promise<domainTypes.ChecklistItem> {
  const body: Record<string, unknown> = {
    ...httpBase.pickDefined(input, ['content', 'done', 'parentId']), title: input.title.trim(),
  };
  if (input.tags !== undefined) body.tags = commonUtils.normalizeTagList({ raw: input.tags });
  const res = await httpBase.requestJson<{ readonly item?: unknown }>({
    path: './api/checklist/items', method: 'POST', body, reason: '新建工作清单任务',
  });
  return normChecklistItem(res.item);
}

/** 增量更新工作清单任务标题、正文、标签或完成态（PATCH ./api/checklist/items/:id）。 */
export async function updateChecklistItem(
  input: domainTypes.UpdateChecklistItemInput,
): Promise<domainTypes.ChecklistItem> {
  const body = httpBase.pickDefined(input, ['content', 'done', 'parentId', 'sortOrder']);
  if (input.title !== undefined) body.title = input.title.trim();
  if (input.tags !== undefined) body.tags = commonUtils.normalizeTagList({ raw: input.tags });
  const res = await httpBase.requestJson<{ readonly item?: unknown }>({
    path: `./api/checklist/items/${encodeURIComponent(input.id.trim())}`, method: 'PATCH', body,
    reason: `更新任务 ${input.id}`,
  });
  return normChecklistItem(res.item);
}

/** 删除指定工作清单任务（DELETE ./api/checklist/items/:id）。 */
export async function deleteChecklistItem(
  input: { readonly id: string },
): Promise<domainTypes.DeleteChecklistItemResult> {
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly deleted?: boolean; readonly id?: string }>({
    path: `./api/checklist/items/${encodeURIComponent(input.id.trim())}`, method: 'DELETE', reason: `删除任务 ${input.id}`,
  });
  return { ok: res.ok === true, deleted: res.deleted !== false, id: httpBase.asTrim(res.id, input.id.trim()) };
}

/** 为指定工作清单任务追加一条进展记录块（POST ./api/checklist/items/:id/blocks）。 */
export async function createChecklistBlock(
  input: domainTypes.CreateChecklistBlockInput,
): Promise<domainTypes.CreateChecklistBlockResult> {
  const body: Record<string, unknown> = {
    type: input.type?.trim() || 'markdown', authorRole: input.authorRole ?? 'human', content: input.content,
  };
  if (input.title?.trim()) body.title = input.title.trim();
  if (input.author?.trim()) body.author = input.author.trim();
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly item?: unknown; readonly block?: unknown }>({
    path: `./api/checklist/items/${encodeURIComponent(input.itemId.trim())}/blocks`, method: 'POST', body,
    reason: `为任务 ${input.itemId} 追加进展记录`,
  });
  const item = res.item ? normChecklistItem(res.item) : undefined;
  return { ok: res.ok === true, item, block: normBlock(res.block) };
}

/** 修改工作清单任务下的指定进展记录块（PATCH ./api/checklist/items/:id/blocks/:bid）。 */
export async function updateChecklistBlock(
  input: domainTypes.UpdateChecklistBlockInput,
): Promise<domainTypes.UpdateChecklistBlockResult> {
  const body: Record<string, unknown> = {};
  if (input.title !== undefined) body.title = input.title.trim();
  if (input.content !== undefined) body.content = input.content;
  const iid = encodeURIComponent(input.itemId.trim());
  const bid = encodeURIComponent(input.blockId.trim());
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly item?: unknown; readonly block?: unknown }>({
    path: `./api/checklist/items/${iid}/blocks/${bid}`, method: 'PATCH', body, reason: `更新进展记录 ${input.blockId}`,
  });
  return {
    ok: res.ok === true, item: res.item ? normChecklistItem(res.item) : undefined,
    block: res.block ? normBlock(res.block) : undefined,
  };
}

/** 删除工作清单任务下的指定进展记录块（DELETE ./api/checklist/items/:id/blocks/:bid）。 */
export async function deleteChecklistBlock(
  input: domainTypes.DeleteChecklistBlockInput,
): Promise<domainTypes.DeleteChecklistBlockResult> {
  const iid = encodeURIComponent(input.itemId.trim());
  const bid = encodeURIComponent(input.blockId.trim());
  type DelBlockRes = { readonly ok?: boolean; readonly deleted?: boolean; readonly item?: unknown };
  const res = await httpBase.requestJson<DelBlockRes>({
    path: `./api/checklist/items/${iid}/blocks/${bid}`, method: 'DELETE', reason: `删除进展记录 ${input.blockId}`,
  });
  return {
    ok: res.ok === true, deleted: res.deleted !== false,
    item: res.item ? normChecklistItem(res.item) : undefined, blockId: input.blockId.trim(),
  };
}

//==========================================================
// 8. 思考图与 Obsidian 双链知识库接口
//==========================================================

/** 合法思考/知识节点类别集合。 */
const VALID_NODE_TYPES = new Set<domainTypes.ThinkingNodeType>([
  'topic', 'constraint', 'execution', 'knowledge', 'tool',
]);

/** 合法思考/约束台账检查状态集合。 */
const VALID_CHECK_STATUSES = new Set<domainTypes.ThinkingCheckStatus>([
  'used', 'traversed', 'followed', 'waived', 'pending',
]);

/** 新建或更新思考图 / 知识库文档节点的通用请求载荷契约。 */
export interface UpsertThinkingNodePayload {
  readonly id?: string;                           /** 可选既有节点 ID */
  readonly botId: string;                         /** 归属机器人 ID */
  readonly parentId?: string;                     /** 父节点 ID */
  readonly nodeType?: domainTypes.ThinkingNodeType; /** 节点语义类别 */
  readonly category?: string;                     /** 可选自定义知识分类名称 */
  readonly sourceUrl?: string;                    /** 可选来源链接或引用路径 */
  readonly title: string;                         /** 节点标题 */
  readonly summary?: string;                      /** 正文摘要或说明 */
  readonly mandatory?: boolean;                   /** 是否为强行约束节点 */
  readonly sortOrder?: number;                    /** 同级排序序号 */
  readonly sessionIds?: readonly string[];        /** 可选全量会话 ID 列表 */
  readonly linkSessionId?: string;                /** 可选追加关联会话编号 */
  readonly unlinkSessionId?: string;              /** 可选解绑会话编号 */
  readonly tags?: readonly string[];              /** 可选全量标签列表 */
  readonly links?: readonly string[];             /** 可选全量双链目标节点 ID 列表 */
  readonly linkNodeId?: string;                   /** 可选追加双向关联节点 ID */
  readonly unlinkNodeId?: string;                 /** 可选解除双向关联节点 ID */
  readonly toolName?: string;                     /** 可选绑定的目录工具名称 */
  readonly actor?: string;                        /** 可选变更操作方标识 */
  readonly sessionId?: string;                    /** 可选触发演进变更的会话编号 */
}

/** 规范化单条思考图 / 知识库文档节点对象及其修订历史。 */
function normThinkingNode(raw: unknown): domainTypes.ThinkingNodeItem {
  const r = httpBase.asRec(raw);
  const rawType = r.nodeType as domainTypes.ThinkingNodeType | undefined;
  const nodeType = rawType !== undefined && VALID_NODE_TYPES.has(rawType) ? rawType : 'topic';
  const createdAt = httpBase.asNum(r.createdAt);
  const revisions: domainTypes.ThinkingNodeRevision[] = [];
  if (Array.isArray(r.revisions)) {
    r.revisions.forEach((item, idx) => {
      if (item && typeof item === 'object') {
        const rv = httpBase.asRec(item);
        const v = httpBase.asNum(rv.version);
        revisions.push({
          version: v > 0 ? Math.round(v) : idx + 1, sessionId: httpBase.asTrim(rv.sessionId),
          title: httpBase.asTrim(rv.title), summary: httpBase.asStr(rv.summary),
          tags: commonUtils.normalizeTagList({ raw: rv.tags }), actor: httpBase.asTrim(rv.actor),
          atMs: httpBase.asNum(rv.atMs),
        });
      }
    });
  }
  return {
    id: httpBase.asTrim(r.id), botId: httpBase.asTrim(r.botId), parentId: httpBase.asTrim(r.parentId), nodeType,
    category: httpBase.asTrim(r.category) || undefined, sourceUrl: httpBase.asTrim(r.sourceUrl) || undefined,
    title: httpBase.asStr(r.title), summary: httpBase.asStr(r.summary), mandatory: r.mandatory === true,
    sortOrder: httpBase.asNum(r.sortOrder), sessionIds: httpBase.asStrArr(r.sessionIds),
    tags: commonUtils.normalizeTagList({ raw: r.tags }), links: httpBase.asStrArr(r.links),
    toolName: httpBase.asTrim(r.toolName), revisions, createdAt, updatedAt: httpBase.asNum(r.updatedAt, createdAt),
  };
}

/** 规范化单条思考图约束与知识使用检查台账记录。 */
function normThinkingCheck(raw: unknown): domainTypes.ThinkingCheckItem {
  const r = httpBase.asRec(raw);
  const rawStatus = r.status as domainTypes.ThinkingCheckStatus | undefined;
  const status = rawStatus !== undefined && VALID_CHECK_STATUSES.has(rawStatus) ? rawStatus : 'pending';
  const createdAt = httpBase.asNum(r.createdAt);
  const rawOrder = httpBase.asNum(r.orderIndex);
  return {
    id: httpBase.asTrim(r.id), botId: httpBase.asTrim(r.botId), nodeId: httpBase.asTrim(r.nodeId),
    sessionId: httpBase.asTrim(r.sessionId), actor: httpBase.asTrim(r.actor), status,
    orderIndex: rawOrder > 0 ? Math.round(rawOrder) : 0, usageKind: httpBase.asTrim(r.usageKind),
    note: httpBase.asStr(r.note), createdAt, updatedAt: httpBase.asNum(r.updatedAt, createdAt),
  };
}

/** 拉取指定机器人的思考图节点与检查台账全量快照（GET ./api/thinking-graph）。 */
export async function fetchThinkingGraph(input: {
  readonly botId: string; readonly silent?: boolean;
}): Promise<domainTypes.ThinkingGraphSnapshot> {
  const path = httpBase.buildQueryPath('./api/thinking-graph', [['botId', input.botId.trim()]]);
  const raw = await httpBase.requestJson<Record<string, unknown>>({
    path, reason: '拉取思考图与知识双链快照', silent: input.silent === true,
  });
  const nodes = (Array.isArray(raw.nodes) ? raw.nodes : [])
    .filter((x) => x !== null && typeof x === 'object').map(normThinkingNode);
  const checks = (Array.isArray(raw.checks) ? raw.checks : [])
    .filter((x) => x !== null && typeof x === 'object').map(normThinkingCheck);
  return { ok: raw.ok === true, botId: httpBase.asTrim(raw.botId, input.botId.trim()), nodes, checks };
}

/** 新建或更新单个思考图双链节点（POST ./api/thinking-graph/nodes）。 */
export async function upsertThinkingNode(
  input: UpsertThinkingNodePayload,
): Promise<{ readonly ok: boolean; readonly node: domainTypes.ThinkingNodeItem }> {
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly node?: unknown }>({
    path: './api/thinking-graph/nodes', method: 'POST', body: input, reason: '新建或更新知识库双链节点',
  });
  return { ok: res.ok === true, node: normThinkingNode(res.node) };
}

/** 级联删除指定思考图节点及其子节点（DELETE ./api/thinking-graph/nodes/:id）。 */
export function deleteThinkingNode(input: {
  readonly nodeId: string;
}): Promise<{ readonly ok: boolean; readonly deletedIds: readonly string[] }> {
  return httpBase.requestJson({
    path: `./api/thinking-graph/nodes/${encodeURIComponent(input.nodeId.trim())}`,
    method: 'DELETE', reason: '级联删除知识库节点',
  });
}

/** 登记单条思考图知识引用或强约束检查记录（POST ./api/thinking-graph/checks）。 */
export async function registerThinkingCheck(input: {
  readonly botId: string; readonly nodeId: string; readonly sessionId?: string; readonly actor?: string;
  readonly status: domainTypes.ThinkingCheckStatus; readonly orderIndex?: number;
  readonly usageKind?: string; readonly note: string;
}): Promise<{ readonly ok: boolean; readonly check: domainTypes.ThinkingCheckItem }> {
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly check?: unknown }>({
    path: './api/thinking-graph/checks', method: 'POST', body: input, reason: '登记知识用法或约束台账',
  });
  return { ok: res.ok === true, check: normThinkingCheck(res.check) };
}

/** 按机器人、分类、标签与关键词查询知识库文档清单（GET ./api/kb/docs）。 */
export async function fetchKbDocs(input?: {
  readonly botId?: string; readonly parentId?: string; readonly category?: string;
  readonly tag?: string; readonly q?: string; readonly silent?: boolean;
}): Promise<domainTypes.KbDocsListResponse> {
  const path = httpBase.buildQueryPath('./api/kb/docs', [
    ['botId', input?.botId?.trim()],
    ['parentId', input?.parentId !== undefined ? input.parentId.trim() : undefined],
    ['category', input?.category?.trim()],
    ['tag', input?.tag?.trim() ? commonUtils.normalizeTagText({ raw: input.tag }) : undefined],
    ['q', input?.q?.trim()],
  ]);
  const raw = await httpBase.requestJson<Record<string, unknown>>({
    path, reason: '拉取知识库文档清单', silent: input?.silent === true,
  });
  let rawList: readonly unknown[] = [];
  if (Array.isArray(raw.items)) rawList = raw.items;
  else if (Array.isArray(raw.nodes)) rawList = raw.nodes;
  const items = rawList.filter((x) => x !== null && typeof x === 'object').map(normThinkingNode);
  return {
    ok: raw.ok === true, count: httpBase.asNum(raw.count, items.length), vaultRelDir: httpBase.asTrim(raw.vaultRelDir),
    categories: httpBase.asStrArr(raw.categories), tags: commonUtils.normalizeTagList({ raw: raw.tags }), items,
  };
}

/** 新建或保存单条知识库文档节点（POST ./api/kb/docs）。 */
export async function upsertKbDoc(input: UpsertThinkingNodePayload): Promise<{
  readonly ok: boolean; readonly doc: domainTypes.ThinkingNodeItem; readonly node: domainTypes.ThinkingNodeItem;
}> {
  const res = await httpBase.requestJson<{
    readonly ok?: boolean; readonly doc?: unknown; readonly node?: unknown; readonly item?: unknown;
  }>({ path: './api/kb/docs', method: 'POST', body: input, reason: '保存知识库文档节点' });
  const node = normThinkingNode(res.doc ?? res.node ?? res.item);
  return { ok: res.ok === true, doc: node, node };
}

/** 删除指定知识库文档及其级联子文档（DELETE ./api/kb/docs/:id）。 */
export async function deleteKbDoc(input: {
  readonly id: string;
}): Promise<{ readonly ok: boolean; readonly deletedIds: readonly string[] }> {
  const cleanId = input.id.trim();
  type DelKbRes = { readonly ok?: boolean; readonly id?: string; readonly deletedIds?: readonly unknown[] };
  const res = await httpBase.requestJson<DelKbRes>({
    path: `./api/kb/docs/${encodeURIComponent(cleanId)}`, method: 'DELETE', reason: '删除知识库文档',
  });
  let deletedIds = httpBase.asStrArr(res.deletedIds);
  if (deletedIds.length === 0) {
    const fb = httpBase.asTrim(res.id, cleanId);
    if (fb) deletedIds = [fb];
  }
  return { ok: res.ok === true, deletedIds };
}

//==========================================================
// 9. 多 AI 群聊（Group Rooms）接口
//==========================================================

/** 群聊成员接入模式枚举（内置机器人 / 中继 Worker / 外部 Webhook）。 */
export type GroupMemberMode = 'bot' | 'relay' | 'webhook';

/** 新建群聊默认的每轮 AI 互聊最大跳数。 */
export const DEFAULT_GROUP_MAX_AI_HOPS = 2;

export interface GroupMemberSpec {
  readonly id: string;            /** 成员唯一标识 */
  readonly botId?: string;        /** 可选关联的机器人唯一 ID */
  readonly name: string;          /** 成员展示名称 */
  readonly mode: GroupMemberMode; /** 接入模式（bot / relay / webhook） */
  readonly workerId: string;      /** relay 模式对应的 Worker 标识 */
  readonly webhookUrl: string;    /** webhook 模式对应的推送地址 */
  readonly webhookProxy: string;  /** 可选 HTTP 出网代理地址 */
  readonly webhookToken: string;  /** 可选 Bearer Token */
  readonly enabled: boolean;      /** 是否启用参与群聊广播 */
}
export interface GroupRoomItem {
  readonly id: string;                           /** 群聊 ID */
  readonly name: string;                         /** 群聊名称 */
  readonly members: readonly GroupMemberSpec[];  /** 群成员清单 */
  readonly maxAiHops: number;                    /** 每轮互聊上限 */
  readonly createdAt: number;                    /** 创建时间戳 */
  readonly updatedAt: number;                    /** 更新时间戳 */
  readonly lastMessageAt?: number;               /** 最近消息时间戳 */
  readonly lastMessagePreview?: string;          /** 最近消息预览 */
}
/** 创建多 AI 群聊请求入参契约。 */
export interface CreateGroupInput {
  /** 可选自定义群聊唯一标识 */
  readonly id?: string;
  /** 群聊展示名称 */
  readonly name: string;
  /** 初始群成员配置列表 */
  readonly members: readonly GroupMemberSpec[];
  /** 每轮 AI 互聊最大跳数 */
  readonly maxAiHops: number;
}

/** 更新多 AI 群聊配置请求入参契约。 */
export interface UpdateGroupInput {
  /** 目标群聊唯一标识 */
  readonly groupId: string;
  /** 可选新群聊展示名称 */
  readonly name?: string;
  /** 可选更新后的群成员列表 */
  readonly members?: readonly GroupMemberSpec[];
  /** 可选更新后的每轮 AI 互聊最大跳数 */
  readonly maxAiHops?: number;
}

/** 删除多 AI 群聊响应结果契约。 */
export interface DeleteGroupResult {
  /** 服务端是否处理成功 */
  readonly ok: boolean;
  /** 目标群聊是否已被删除 */
  readonly deleted: boolean;
}

/** 向群聊广播消息响应结果契约。 */
export interface SendGroupMessageResult {
  /** 广播请求是否成功 */
  readonly ok: boolean;
  /** 本次广播生成的会话编号 */
  readonly sessionId: string;
  /** 成功投递到的群成员数量 */
  readonly deliveredCount: number;
}

/** 清洗群聊或机器人显示名称，拦截控制字符与路径危险符。 */
export function sanitizeDisplayName(input: { readonly raw: string }): string {
  let noCtrl = '';
  for (const ch of input.raw) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) noCtrl += ch;
  }
  const cleaned = noCtrl.replace(/[\u200B-\u200D\uFEFF]/gu, '').replace(/[/\\:*?"<>|]/gu, '')
    .replace(/\s+/gu, ' ').replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '').trim().slice(0, 48);
  return cleaned.length > 0 && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
}

/** 规整单个群聊房间及其成员列表（缺失 ID 或名称时返回 undefined）。 */
function normGroupRoom(raw: unknown): GroupRoomItem | undefined {
  // 1. 校验房间基本标识字段
  if (raw === null || typeof raw !== 'object') return undefined;
  const r = httpBase.asRec(raw);
  const id = httpBase.asTrim(r.id);
  const name = httpBase.asTrim(r.name);
  if (!id || !name) return undefined;


  // 2. 扁平遍历并过滤合法群成员配置
  const members: GroupMemberSpec[] = [];
  const rawMembers = Array.isArray(r.members) ? r.members : [];
  for (const item of rawMembers) {
    if (item === null || typeof item !== 'object') continue;
    const m = httpBase.asRec(item);
    const mid = httpBase.asTrim(m.id);
    const mname = httpBase.asTrim(m.name);
    if (!mid || !mname) continue;
    const mode: GroupMemberMode = m.mode === 'webhook' || m.mode === 'bot' ? m.mode : 'relay';
    members.push({
      id: mid, botId: httpBase.asTrim(m.botId), name: mname, mode, workerId: httpBase.asTrim(m.workerId),
      webhookUrl: httpBase.asTrim(m.webhookUrl), webhookProxy: httpBase.asTrim(m.webhookProxy),
      webhookToken: httpBase.asTrim(m.webhookToken), enabled: m.enabled !== false,
    });
  }


  // 3. 规整互聊跳数上限与时间戳摘要
  const h = r.maxAiHops;
  const validHops = typeof h === 'number' && Number.isInteger(h) && h >= 0 && h <= 10;
  const createdAt = httpBase.asNum(r.createdAt);
  return {
    id, name, members, maxAiHops: validHops ? h : DEFAULT_GROUP_MAX_AI_HOPS, createdAt,
    updatedAt: httpBase.asNum(r.updatedAt, createdAt), lastMessageAt: httpBase.asNum(r.lastMessageAt),
    lastMessagePreview: httpBase.asTrim(r.lastMessagePreview),
  };
}

/** 拉取全部多 AI 群聊房间列表（GET ./api/groups）。 */
export async function fetchGroups(input?: { readonly silent?: boolean }): Promise<readonly GroupRoomItem[]> {
  const res = await httpBase.requestJson<{ readonly groups?: readonly unknown[] }>({
    path: './api/groups', reason: '拉取多 AI 群聊列表', silent: input?.silent === true,
  });
  const rawGroups = Array.isArray(res.groups) ? res.groups : [];
  return rawGroups.map(normGroupRoom).filter((g): g is GroupRoomItem => g !== undefined);
}

/** 创建新的多 AI 群聊房间（POST ./api/groups）。 */
export async function createGroup(input: CreateGroupInput): Promise<GroupRoomItem> {
  const body: Record<string, unknown> = { name: input.name.trim(), members: input.members, maxAiHops: input.maxAiHops };
  if (input.id?.trim()) body.id = input.id.trim();
  const res = await httpBase.requestJson<{ readonly group?: unknown }>({
    path: './api/groups', method: 'POST', body, reason: `创建群聊「${input.name.trim()}」`,
  });
  const room = normGroupRoom(res.group);
  if (!room) throw new Error('服务端返回的群聊配置无效');
  return room;
}

/** 增量更新多 AI 群聊名称、成员列表或互聊跳数上限（PATCH ./api/groups/:id）。 */
export async function updateGroup(input: UpdateGroupInput): Promise<GroupRoomItem> {
  const body = httpBase.pickDefined(input, ['members', 'maxAiHops']);
  if (input.name !== undefined) body.name = input.name.trim();
  const res = await httpBase.requestJson<{ readonly group?: unknown }>({
    path: `./api/groups/${encodeURIComponent(input.groupId.trim())}`, method: 'PATCH', body,
    reason: `更新群聊 ${input.groupId}`,
  });
  const room = normGroupRoom(res.group);
  if (!room) throw new Error('服务端返回的群聊更新结果无效');
  return room;
}

/** 删除指定多 AI 群聊房间（DELETE ./api/groups/:id）。 */
export async function deleteGroup(input: { readonly groupId: string }): Promise<DeleteGroupResult> {
  const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly deleted?: boolean }>({
    path: `./api/groups/${encodeURIComponent(input.groupId.trim())}`, method: 'DELETE', reason: `删除群聊 ${input.groupId}`,
  });
  return { ok: res.ok === true, deleted: res.deleted !== false };
}

/** 向指定多 AI 群聊房间广播一条人类消息（POST ./api/groups/:id/send）。 */
export async function sendGroupMessage(
  input: { readonly groupId: string; readonly text: string },
): Promise<SendGroupMessageResult> {
  type SendGroupRes = { readonly ok?: boolean; readonly sessionId?: string; readonly deliveredCount?: number };
  const res = await httpBase.requestJson<SendGroupRes>({
    path: `./api/groups/${encodeURIComponent(input.groupId.trim())}/send`, method: 'POST',
    body: { text: input.text.trim() }, reason: `向群聊 ${input.groupId} 广播消息`,
  });
  return {
    ok: res.ok === true, sessionId: httpBase.asTrim(res.sessionId),
    deliveredCount: httpBase.asNum(res.deliveredCount),
  };
}

//==========================================================
// 10. 系统设置双向热同步、SSE 订阅与快照解析
//==========================================================

/** 配置热同步 SSE 连接状态枚举。 */
export type SettingsSyncStatus = 'connecting' | 'synced' | 'reconnecting';

/** 脱敏系统配置快照及修订号响应结构。 */
export interface SettingsSnapshotResponse {
  /** 接口是否请求成功 */
  readonly ok: boolean;
  /** 服务端配置文件单调递增修订号 */
  readonly configRevision: number;
  /** 脱敏后的系统配置键值对对象 */
  readonly settings: Record<string, unknown>;
}

/** 修改系统通用配置请求载荷结构。 */
export interface GeneralSettingsPatch {
  /** 可选全局默认对话模型标识 */
  readonly defaultModel?: string;
  /** 可选全局语音默认指向机器人 ID（空串表示跟随置顶首位） */
  readonly voiceDefaultBot?: string;
  /** 可选飞书通道总开关状态 */
  readonly feishuEnabled?: boolean;
  /** 可选飞书心跳超时秒数 */
  readonly feishuPingTimeoutSec?: number;
}

/** 配置热同步 SSE 建连就绪事件载荷。 */
export interface SettingsReadyEvent {
  /** 建连时服务端当前配置修订号 */
  readonly revision: number;
}

/** 配置热同步 SSE 变更推送事件载荷。 */
export interface SettingsConfigChangedEvent {
  /** 变更后的最新配置修订号 */
  readonly revision: number;
  /** 配置变更服务端毫秒时间戳 */
  readonly updatedAt: number;
}

/** 配置热同步 SSE 事件订阅回调集合。 */
export interface SettingsEventsSubscription {
  /** SSE 建连就绪回调 */
  readonly onReady?: (evt: SettingsReadyEvent) => void;
  /** 服务端配置发生变更时的回调 */
  readonly onConfigChanged: (evt: SettingsConfigChangedEvent) => void;
  /** SSE 连接状态变化回调 */
  readonly onStatusChange?: (status: SettingsSyncStatus) => void;
}

/** 设置页模型供应商脱敏摘要结构。 */
export interface ProviderDigest {
  /** 供应商唯一标识 */
  readonly id: string;
  /** 协议类型（如 openai-completions） */
  readonly api: string;
  /** 供应商接口基础 URL */
  readonly baseUrl: string;
  /** 脱敏后的 API Key 或本地凭证展示文本 */
  readonly apiKey: string;
  /** 配置中声明的模型数量 */
  readonly modelCount: number;
  /** 可选代理地址展示文本 */
  readonly proxy: string;
}

/** Antigravity 单个额度时间窗口脱敏结构。 */
export interface AgyQuotaWindow {
  /** 剩余比例（0 ~ 1） */
  readonly remainingFraction: number | null;
  /** 剩余整数百分比（0 ~ 100） */
  readonly remainingPercent: number | null;
  /** 下次重置 ISO 时间戳 */
  readonly resetTime: string | null;
  /** 可选官方状态说明 */
  readonly note?: string;
}

/** Antigravity 单模型池（Claude / Gemini）额度结构。 */
export interface AgyPoolQuota {
  /** 5 小时滚动窗口额度 */
  readonly fiveHour: AgyQuotaWindow | null;
  /** 7 天周度窗口额度 */
  readonly weekly: AgyQuotaWindow | null;
}

/** Antigravity 单个物理账号实时额度脱敏卡片。 */
export interface AgyAccountQuotaCard {
  /** 物理账号短标识（如 acct1） */
  readonly accountId: string;
  /** 执行程序文件名（如 agy1.exe） */
  readonly executableName: string;
  /** 绑定的 ACP 供应商 ID 列表 */
  readonly acpProviders: readonly string[];
  /** 绑定的 CLI 供应商 ID 列表 */
  readonly cliProviders: readonly string[];
  /** 该账号下配置的模型列表 */
  readonly models: readonly string[];
  /** 脱敏代理展示文本（如 127.0.0.1:7892 或 直连） */
  readonly proxyLabel: string;
  /** 脱敏邮箱（如 ro***@gmail.com） */
  readonly maskedEmail: string;
  /** 订阅套餐名称（如 Google AI Ultra） */
  readonly planName: string;
  /** 探测状态 */
  readonly status: 'ok' | 'no_token' | 'auth_error' | 'network_error';
  /** 安全错误摘要（正常为空串） */
  readonly errorMessage: string;
  /** Claude 额度池 */
  readonly claude: AgyPoolQuota;
  /** Gemini 额度池 */
  readonly gemini: AgyPoolQuota;
  /** 账号刷新毫秒时间戳 */
  readonly updatedAt: number;
}

/** Antigravity 多账号实时额度汇总接口返回载荷。 */
export interface AgyQuotaSummaryResponse {
  /** 请求是否成功 */
  readonly ok: boolean;
  /** 去重后的物理账号总数 */
  readonly totalAccounts: number;
  /** ACP 常驻通道总数 */
  readonly totalAcpProviders: number;
  /** CLI 通道总数 */
  readonly totalCliProviders: number;
  /** 是否命中服务端 60 秒内存缓存 */
  readonly cached: boolean;
  /** 汇总刷新毫秒时间戳 */
  readonly fetchedAt: number;
  /** 各账号实时额度卡片列表 */
  readonly accounts: readonly AgyAccountQuotaCard[];
}

/** 设置页运行态健康探针展示摘要结构。 */
export interface HealthDisplayDigest {
  /** 服务监听端口展示文本 */
  readonly portText: string;
  /** 服务端版本号展示文本 */
  readonly versionText: string;
  /** 数据目录名称展示文本 */
  readonly dataDirText: string;
  /** SQLite 数据库路径展示文本 */
  readonly dbPathText: string;
  /** 日志目录展示文本 */
  readonly logDirText: string;
  /** 总线日志文件名展示文本 */
  readonly busLogText: string;
  /** 前端日志文件名展示文本 */
  readonly webLogText: string;
  /** 在线内核插件名称清单 */
  readonly backendPlugins: readonly string[];
  /** 本机源码目录是否可用 */
  readonly sourceAvailable: boolean;
}

/** 设置页左侧导航分类标识联合类型。 */
export type SettingsCategoryId =
  | 'general' | 'providers' | 'models' | 'bots' | 'channels' | 'scheduler' | 'plugins' | 'storage' | 'dev';

/** 设置页导航分类条目描述结构。 */
export interface SettingsCategoryItem {
  /** 分类唯一标识 */
  readonly id: SettingsCategoryId;
  /** 分类中文标题 */
  readonly label: string;
  /** 分类功能副标题说明 */
  readonly subtitle: string;
  /** 检索过滤用关键字拼接串 */
  readonly keywords: string;
}

const DEFAULT_PLUGIN_SERVICES = [
  { id: 'magpie', name: 'Magpie', port: 3425, summary: '模型网关代理与实时思考档位能力探测服务' },
  { id: 'vgr', name: 'VGR', port: 30188, summary: '向量记忆图谱与长期知识检索插件服务' },
] as const;

/** 按候选别名顺序读取首个非空字符串字段。 */
function readAlias(rec: Record<string, unknown>, keys: readonly string[], fb: string): string {
  for (const k of keys) {
    const v = httpBase.asTrim(rec[k]);
    if (v) return v;
  }
  return fb;
}

/** 解析单个额度时间窗口响应对象。 */
function parseAgyQuotaWindow(raw: unknown): AgyQuotaWindow | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const rec = httpBase.asRec(raw);
  const frac = typeof rec.remainingFraction === 'number' ? rec.remainingFraction : null;
  const pct = typeof rec.remainingPercent === 'number' ? rec.remainingPercent : null;
  let reset: string | null = null;
  if (typeof rec.resetTime === 'string' && rec.resetTime.trim().length > 0) reset = rec.resetTime.trim();
  const note = httpBase.asTrim(rec.note);
  if (frac === null && pct === null && reset === null) return null;
  return { remainingFraction: frac, remainingPercent: pct, resetTime: reset, ...(note ? { note } : {}) };
}

/** 解析单类模型池（Claude / Gemini）额度响应对象。 */
function parseAgyPoolQuota(raw: unknown): AgyPoolQuota {
  const rec = httpBase.asRec(raw);
  return { fiveHour: parseAgyQuotaWindow(rec.fiveHour), weekly: parseAgyQuotaWindow(rec.weekly) };
}

/** 解析单个 Antigravity 物理账号状态枚举。 */
function parseAgyStatus(raw: unknown): AgyAccountQuotaCard['status'] {
  if (raw === 'ok' || raw === 'no_token' || raw === 'auth_error' || raw === 'network_error') return raw;
  return 'network_error';
}

/** 拉取 Antigravity 多账号双池（Claude / Gemini）实时额度（GET ./api/providers/agy-quota）。 */
export async function fetchAgyQuota(
  input?: { readonly refresh?: boolean; readonly silent?: boolean },
): Promise<AgyQuotaSummaryResponse> {
  const query = input?.refresh === true ? '?refresh=1' : '';
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: `./api/providers/agy-quota${query}`,
    reason: '查询 Antigravity 多账号 Claude 与 Gemini 实时额度',
    silent: input?.silent,
  });
  const rawAccounts = Array.isArray(r.accounts) ? r.accounts : [];
  const accounts: AgyAccountQuotaCard[] = rawAccounts.map((item) => {
    const rec = httpBase.asRec(item);
    return {
      accountId: httpBase.asTrim(rec.accountId),
      executableName: httpBase.asTrim(rec.executableName),
      acpProviders: httpBase.asStrArr(rec.acpProviders),
      cliProviders: httpBase.asStrArr(rec.cliProviders),
      models: httpBase.asStrArr(rec.models),
      proxyLabel: httpBase.asTrim(rec.proxyLabel) || '直连',
      maskedEmail: httpBase.asTrim(rec.maskedEmail),
      planName: httpBase.asTrim(rec.planName),
      status: parseAgyStatus(rec.status),
      errorMessage: httpBase.asTrim(rec.errorMessage),
      claude: parseAgyPoolQuota(rec.claude),
      gemini: parseAgyPoolQuota(rec.gemini),
      updatedAt: httpBase.asNum(rec.updatedAt),
    };
  });
  return {
    ok: r.ok === true,
    totalAccounts: httpBase.asNum(r.totalAccounts, accounts.length),
    totalAcpProviders: httpBase.asNum(r.totalAcpProviders),
    totalCliProviders: httpBase.asNum(r.totalCliProviders),
    cached: r.cached === true,
    fetchedAt: httpBase.asNum(r.fetchedAt, Date.now()),
    accounts,
  };
}

/** 读取服务端脱敏系统配置快照与当前修订号（GET ./api/settings）。 */
export async function fetchSettingsWithRevision(
  input?: { readonly silent?: boolean },
): Promise<SettingsSnapshotResponse> {
  const r = await httpBase.requestJson<Partial<SettingsSnapshotResponse>>({
    path: './api/settings', reason: '读取配置快照与修订号', silent: input?.silent,
  });
  return { ok: r.ok === true, configRevision: httpBase.asNum(r.configRevision), settings: httpBase.asRec(r.settings) };
}

/** 增量修改系统通用配置并持久化写回 config.yaml（PATCH ./api/settings）。 */
export async function patchGeneralSettings(input: GeneralSettingsPatch): Promise<SettingsSnapshotResponse> {
  const r = await httpBase.requestJson<Partial<SettingsSnapshotResponse>>({
    path: './api/settings', method: 'PATCH', body: input, reason: '修改系统通用配置并写回 config.yaml',
  });
  return { ok: r.ok === true, configRevision: httpBase.asNum(r.configRevision), settings: httpBase.asRec(r.settings) };
}

/** 解析并分发单条 SSE 文本块。 */
function handleSseBlock(rawBlock: string, sub: SettingsEventsSubscription): void {
  let ev = 'message';
  const parts: string[] = [];
  for (const line of rawBlock.split(/\r?\n/u)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) ev = line.slice(6).trim();
    else if (line.startsWith('data:')) parts.push(line.slice(5).trimStart());
  }
  if (parts.length === 0) return;
  let payload: Record<string, unknown>;
  try { payload = httpBase.asRec(JSON.parse(parts.join('\n'))); } catch { payload = {}; }
  const revision = httpBase.asNum(payload.revision);
  if (ev === 'ready') { sub.onStatusChange?.('synced'); sub.onReady?.({ revision }); }
  else if (ev === 'config_changed') {
    sub.onStatusChange?.('synced');
    sub.onConfigChanged({ revision, updatedAt: httpBase.asNum(payload.updatedAt, Date.now()) });
  }
}

/**
 * 消费远端 fetch SSE 文本流直至服务端关闭或外部 AbortSignal 取消。
 * 调用方：subscribeSettingsEvents（带 Bearer 鉴权的远端重连分支）。
 */
async function consumeSseStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  sub: SettingsEventsSubscription,
): Promise<void> {
  // 1. 循环读取流分片并按空行切分完整 SSE 事件块
  const dec = new TextDecoder('utf-8');
  let buf = '';
  let ended = false;
  try {
    while (!signal.aborted) {
      const step = await reader.read();
      if (step.done) { ended = true; break; }
      buf += dec.decode(step.value, { stream: true });
      const blocks = buf.split(/\r?\n\r?\n/u);
      buf = blocks.pop() ?? '';
      blocks.forEach((b) => handleSseBlock(b, sub));
    }
  } finally {
    if (signal.aborted) void reader.cancel().catch(() => undefined);
  }


  // 2. 流自然结束时冲刷解码器尾字节并派发残余事件块
  if (!ended) return;
  buf += dec.decode();
  if (buf.trim()) handleSseBlock(buf, sub);
}

/**
 * 订阅零 CPU 配置热同步 SSE 流（本机免鉴权走原生 EventSource；远端带 Bearer 走指数退避 fetch 流）。
 * 调用方：SettingsView.tsx 生命周期副作用。
 * @param sub 就绪、配置变更与连接态变更回调集合。
 * @returns 清理取消订阅函数。
 */
export function subscribeSettingsEvents(sub: SettingsEventsSubscription): () => void {
  // 1. 环境检查与连接模式日志记录
  if (typeof window === 'undefined') return () => undefined;
  const token = httpBase.getSavedAuthToken();
  logger.logLine({
    tag: 'INFO', from: 'SettingsSyncApi', target: 'GET ./api/settings/events',
    reason: '建立零 CPU 配置热同步 SSE 订阅', detail: token ? 'auth-fetch' : 'event-source',
  });


  // 2. 本机免令牌场景：直接使用浏览器原生 EventSource 自动重连
  if (!token) {
    sub.onStatusChange?.('connecting');
    const es = new EventSource('./api/settings/events');
    const onR = (e: Event): void => {
      handleSseBlock(`event: ready\ndata: ${String((e as MessageEvent<string>).data ?? '')}`, sub);
    };
    const onC = (e: Event): void => {
      handleSseBlock(`event: config_changed\ndata: ${String((e as MessageEvent<string>).data ?? '')}`, sub);
    };
    es.addEventListener('ready', onR);
    es.addEventListener('config_changed', onC);
    es.onerror = () => sub.onStatusChange?.('reconnecting');
    return () => { es.removeEventListener('ready', onR); es.removeEventListener('config_changed', onC); es.close(); };
  }


  // 3. 远端带 Bearer 令牌场景：通过 fetch 可读流与指数退避重连维持热同步
  let closed = false;
  let backoff = 2_000;
  let timer: number | undefined;
  let ctrl: AbortController | undefined;
  const retry = (): void => {
    if (closed) return;
    sub.onStatusChange?.('reconnecting');
    const w = backoff;
    backoff = Math.min(15_000, Math.round(backoff * 1.6));
    timer = window.setTimeout(() => { timer = undefined; void open(); }, w);
  };
  const open = async (): Promise<void> => {
    if (closed) return;
    ctrl = new AbortController();
    sub.onStatusChange?.('connecting');
    try {
      const headers = new Headers({
        'x-jimubots-ui': '1', accept: 'text/event-stream', authorization: `Bearer ${token}`,
      });
      const res = await fetch('./api/settings/events', { method: 'GET', headers, signal: ctrl.signal });
      if (res.status === 401 || res.status === 403) { sub.onStatusChange?.('reconnecting'); return; }
      if (!res.ok || !res.body) { retry(); return; }
      backoff = 2_000;
      await consumeSseStream(res.body.getReader(), ctrl.signal, sub);
      retry();
    } catch {
      if (!closed) retry();
    }
  };
  void open();
  return () => {
    closed = true;
    if (timer !== undefined) window.clearTimeout(timer);
    ctrl?.abort();
  };
}

/** 从脱敏系统配置快照与飞书状态中提取全局常规配置项。 */
export function extractGeneralConfig(input: {
  readonly settings: Record<string, unknown> | undefined; readonly feishuStatus: types.FeishuStatusSnapshot | undefined;
}): {
  readonly defaultModel: string; readonly voiceDefaultBot: string;
  readonly feishuEnabled: boolean; readonly feishuPingTimeoutSec: number;
} {
  const root = httpBase.asRec(input.settings);
  const f = httpBase.asRec(httpBase.asRec(root.channels).feishu);
  let feishuEnabled = input.feishuStatus?.enabled === true;
  if (typeof f.enabled === 'boolean') feishuEnabled = f.enabled;
  const rawTimeout = f.pingTimeoutSec ?? f.ping_timeout_sec ?? input.feishuStatus?.pingTimeoutSec;
  return {
    defaultModel: readAlias(root, ['default_model', 'defaultModel'], ''),
    voiceDefaultBot: readAlias(root, ['voice_default_bot', 'voiceDefaultBot'], ''),
    feishuEnabled,
    feishuPingTimeoutSec: Math.round(httpBase.asNum(rawTimeout, 10)),
  };
}

/** 从脱敏配置快照中提取已配置的模型供应商摘要列表。 */
export function extractProviders(
  input: { readonly settings: Record<string, unknown> | undefined },
): readonly ProviderDigest[] {
  if (!input.settings) return [];
  return Object.entries(httpBase.asRec(input.settings.providers)).map(([id, raw]) => {
    const c = httpBase.asRec(raw);
    const api = readAlias(c, ['api'], 'openai-completions');
    const rawKey = readAlias(c, ['api_key', 'apiKey'], '');
    let apiKey = rawKey || '(未配置)';
    if (!rawKey && (api === 'agy-acp' || api === 'agy-cli')) apiKey = '本地 OAuth 凭证';
    else if (!rawKey && api === 'external-relay') apiKey = '长轮询中继';
    const modelCount = Array.isArray(c.models) ? c.models.length : 0;
    return {
      id, api, baseUrl: readAlias(c, ['base_url', 'baseUrl'], ''), apiKey, modelCount,
      proxy: readAlias(c, ['proxy'], ''),
    };
  });
}

/** 从脱敏配置快照中提取本机开发源码目录与编辑器路径配置。 */
export function extractDevFields(input: {
  readonly settings: Record<string, unknown> | undefined;
}): { readonly sourceDir: string; readonly editorPath: string } {
  const d = httpBase.asRec(input.settings?.dev);
  return {
    sourceDir: readAlias(d, ['source_dir', 'sourceDir'], ''),
    editorPath: readAlias(d, ['editor_path', 'editorPath'], ''),
  };
}

/** 将服务端健康探针信息格式化为设置页展示摘要对象。 */
export function extractHealthDigest(h: types.HealthInfo | undefined): HealthDisplayDigest {
  if (!h) {
    return {
      portText: '30186', versionText: '-', dataDirText: '-', dbPathText: '-', logDirText: 'logs',
      busLogText: '-', webLogText: '-', backendPlugins: [], sourceAvailable: false,
    };
  }
  return {
    portText: String(h.port), versionText: `V${h.version}`, dataDirText: h.dataDirName, dbPathText: h.dbPath,
    logDirText: h.logDir, busLogText: h.busLogFile, webLogText: h.webLogFile,
    backendPlugins: h.plugins, sourceAvailable: h.sourceAvailable === true,
  };
}

/** 将实时探测到的伴生插件服务状态与内置默认插件清单合并补齐。 */
export function mergePluginServices(
  input: { readonly liveList: readonly types.ProgramStatusItem[] },
): readonly types.ProgramStatusItem[] {
  const byKey = new Map(input.liveList.map((i) => [i.id.toLowerCase(), i]));
  const used = new Set<string>();
  const merged: types.ProgramStatusItem[] = DEFAULT_PLUGIN_SERVICES.map((def) => {
    const hit = byKey.get(def.id) ?? input.liveList.find((i) => i.port === def.port);
    if (!hit) return { id: def.id, name: def.name, port: def.port, online: false, summary: def.summary };
    used.add(hit.id.toLowerCase());
    return { ...hit, port: hit.port > 0 ? hit.port : def.port, summary: hit.summary || def.summary };
  });
  for (const extra of input.liveList) {
    if (!used.has(extra.id.toLowerCase())) merged.push(extra);
  }
  return merged;
}

/** 基于模型目录与当前选中值生成去重下拉选项数组。 */
export function buildModelSelectOptions(input: {
  readonly models: readonly types.ModelOptionItem[]; readonly currentValue: string;
}): Array<{ readonly value: string; readonly label: string }> {
  const seen = new Set<string>();
  const opts: Array<{ readonly value: string; readonly label: string }> = [];
  for (const m of input.models) {
    if (!seen.has(m.id)) { seen.add(m.id); opts.push({ value: m.id, label: m.id }); }
  }
  const cur = input.currentValue.trim();
  if (cur && !seen.has(cur)) opts.unshift({ value: cur, label: `${cur}（当前配置）` });
  return opts;
}

/** 按任务 ID 替换定时任务列表中的单个更新条目。 */
export function replaceScheduledJob(input: {
  readonly list: readonly types.ScheduledJob[]; readonly updated: types.ScheduledJob;
}): readonly types.ScheduledJob[] {
  return input.list.map((i) => (i.id === input.updated.id ? input.updated : i));
}

/** 模型树因果节点角色枚举。 */
export type ModelTreeCausalRole = 'root' | 'cause_pos' | 'cause_neg' | 'axiom' | 'gap';
/** 模型树节点证真状态枚举。 */
export type ModelTreeTruthState = 'hypothesis' | 'verified' | 'axiom' | 'refuted';
/** 模型树节点层级类别枚举。 */
export type ModelTreeNodeKind = 'tree' | 'model';

/** 前端模型树单节点结构。 */
export interface ModelTreeNodeItem {
  /** 节点唯一 ID */
  readonly id: string;
  /** 所属顶层树 ID（顶层树自身为空串） */
  readonly treeId: string;
  /** 父节点 ID */
  readonly parentId: string;
  /** 节点层级类别（tree / model） */
  readonly nodeKind: ModelTreeNodeKind;
  /** 节点标题 */
  readonly title: string;
  /** 因果语义角色 */
  readonly causalRole: ModelTreeCausalRole;
  /** 证真/掌握状态 */
  readonly truthState: ModelTreeTruthState;
  /** Markdown 正文 */
  readonly content: string;
  /** 画布是否折叠 */
  readonly collapsed: boolean;
  /** 同级排序权重 */
  readonly sortOrder: number;
  /** 创建时间 */
  readonly createdAt: number;
  /** 更新时间 */
  readonly updatedAt: number;
}

/** 前端模型树中转台碎片条目。 */
export interface ModelTreeClipItem {
  /** 碎片 ID */
  readonly id: string;
  /** 所属树 ID */
  readonly treeId: string;
  /** 原文碎片文本 */
  readonly text: string;
  /** 概念标记短词 */
  readonly concept: string;
  /** 创建时间 */
  readonly createdAt: number;
}

/** GET ./api/model-tree/snapshot 返回结构。 */
export interface ModelTreeSnapshotResponse {
  /** 请求是否成功 */
  readonly ok: boolean;
  /** 全部顶层树列表 */
  readonly trees: readonly ModelTreeNodeItem[];
  /** 模型节点列表 */
  readonly nodes: readonly ModelTreeNodeItem[];
  /** 中转台碎片列表 */
  readonly clips: readonly ModelTreeClipItem[];
  /** 认知积累统计摘要 */
  readonly stats: {
    /** 树总数 */
    readonly treeCount: number;
    /** 模型总数 */
    readonly modelCount: number;
    /** 已证真/公理数 */
    readonly verifiedCount: number;
    /** 问号缺口数 */
    readonly gapCount: number;
    /** 中转碎片数 */
    readonly clipCount: number;
  };
}

/** 规整单个模型树节点对象。 */
function parseModelTreeNode(raw: unknown): ModelTreeNodeItem {
  const r = httpBase.asRec(raw);
  const rawRole = httpBase.asTrim(r.causalRole);
  let causalRole: ModelTreeCausalRole = 'cause_pos';
  if (rawRole === 'root' || rawRole === 'cause_pos' || rawRole === 'cause_neg'
    || rawRole === 'axiom' || rawRole === 'gap') {
    causalRole = rawRole;
  }
  const rawTruth = httpBase.asTrim(r.truthState);
  let truthState: ModelTreeTruthState = 'hypothesis';
  if (rawTruth === 'hypothesis' || rawTruth === 'verified' || rawTruth === 'axiom' || rawTruth === 'refuted') {
    truthState = rawTruth;
  }
  let nodeKind: ModelTreeNodeKind = 'model';
  if (httpBase.asTrim(r.nodeKind) === 'tree') nodeKind = 'tree';
  return {
    id: httpBase.asTrim(r.id),
    treeId: httpBase.asTrim(r.treeId),
    parentId: httpBase.asTrim(r.parentId),
    nodeKind,
    title: httpBase.asStr(r.title),
    causalRole,
    truthState,
    content: httpBase.asStr(r.content),
    collapsed: r.collapsed === true,
    sortOrder: httpBase.asNum(r.sortOrder),
    createdAt: httpBase.asNum(r.createdAt),
    updatedAt: httpBase.asNum(r.updatedAt),
  };
}

/** 拉取模型树全量或单树快照（GET ./api/model-tree/snapshot）。 */
export async function fetchModelTreeSnapshot(input?: {
  readonly treeId?: string; readonly silent?: boolean;
}): Promise<ModelTreeSnapshotResponse> {
  const query = input?.treeId ? `?treeId=${encodeURIComponent(input.treeId)}` : '';
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: `./api/model-tree/snapshot${query}`, reason: '拉取独立模型树目录、因果节点与中转碎片',
    silent: input?.silent,
  });
  const rawTrees = Array.isArray(r.trees) ? r.trees : [];
  const rawNodes = Array.isArray(r.nodes) ? r.nodes : [];
  const rawClips = Array.isArray(r.clips) ? r.clips : [];
  const st = httpBase.asRec(r.stats);
  return {
    ok: r.ok === true,
    trees: rawTrees.map(parseModelTreeNode),
    nodes: rawNodes.map(parseModelTreeNode),
    clips: rawClips.map((item) => {
      const c = httpBase.asRec(item);
      return {
        id: httpBase.asTrim(c.id), treeId: httpBase.asTrim(c.treeId),
        text: httpBase.asStr(c.text), concept: httpBase.asTrim(c.concept), createdAt: httpBase.asNum(c.createdAt),
      };
    }),
    stats: {
      treeCount: httpBase.asNum(st.treeCount, rawTrees.length),
      modelCount: httpBase.asNum(st.modelCount, rawNodes.length),
      verifiedCount: httpBase.asNum(st.verifiedCount),
      gapCount: httpBase.asNum(st.gapCount),
      clipCount: httpBase.asNum(st.clipCount, rawClips.length),
    },
  };
}

/** 新建或更新模型树节点（POST ./api/model-tree/nodes）。 */
export async function saveModelTreeNode(input: {
  readonly id?: string; readonly treeId?: string; readonly parentId?: string;
  readonly nodeKind?: ModelTreeNodeKind; readonly title?: string; readonly causalRole?: ModelTreeCausalRole;
  readonly truthState?: ModelTreeTruthState; readonly content?: string; readonly collapsed?: boolean;
}): Promise<ModelTreeNodeItem> {
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: './api/model-tree/nodes', method: 'POST', body: input, reason: '保存或更新模型树因果节点',
  });
  return parseModelTreeNode(r.node);
}

/** 级联删除模型树节点或整棵树（DELETE ./api/model-tree/nodes/:id）。 */
export async function deleteModelTreeNode(input: { readonly id: string }): Promise<{ readonly deletedCount: number }> {
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: `./api/model-tree/nodes/${encodeURIComponent(input.id)}`, method: 'DELETE',
    reason: '删除模型树节点及其子孙节点',
  });
  return { deletedCount: httpBase.asNum(r.deletedCount) };
}

/** 向中转台写入一条经典句子或碎片（POST ./api/model-tree/clips）。 */
export async function addModelTreeClip(input: {
  readonly treeId: string; readonly text: string; readonly concept?: string;
}): Promise<ModelTreeClipItem> {
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: './api/model-tree/clips', method: 'POST', body: input, reason: '新增模型树中转台碎片',
  });
  const c = httpBase.asRec(r.clip);
  return {
    id: httpBase.asTrim(c.id), treeId: httpBase.asTrim(c.treeId),
    text: httpBase.asStr(c.text), concept: httpBase.asTrim(c.concept), createdAt: httpBase.asNum(c.createdAt),
  };
}

/** 删除中转台单条碎片（DELETE ./api/model-tree/clips/:id）。 */
export async function deleteModelTreeClip(input: { readonly id: string }): Promise<void> {
  await httpBase.requestJson<Record<string, unknown>>({
    path: `./api/model-tree/clips/${encodeURIComponent(input.id)}`, method: 'DELETE',
    reason: '删除模型树中转台碎片',
  });
}

/** 将中转台碎片一键提炼为指定父节点的因果子因（POST ./api/model-tree/clips）。 */
export async function promoteModelTreeClip(input: {
  readonly clipId: string; readonly parentId: string; readonly title?: string;
  readonly causalRole?: ModelTreeCausalRole;
}): Promise<ModelTreeNodeItem> {
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: './api/model-tree/clips', method: 'POST',
    body: { promoteClipId: input.clipId, parentId: input.parentId, title: input.title, causalRole: input.causalRole },
    reason: '将中转台碎片提炼为模型树子因',
  });
  return parseModelTreeNode(r.node);
}

/** 从现有知识库只读复制导入生成一棵模型树预览（POST ./api/model-tree/import-kb）。 */
export async function importKbToModelTree(input?: {
  readonly treeTitle?: string; readonly maxNodes?: number;
}): Promise<{ readonly tree: ModelTreeNodeItem; readonly importedCount: number }> {
  const r = await httpBase.requestJson<Record<string, unknown>>({
    path: './api/model-tree/import-kb', method: 'POST', body: input ?? {},
    reason: '从现有知识库只读复制导入预览模型树',
  });
  return { tree: parseModelTreeNode(r.tree), importedCount: httpBase.asNum(r.importedCount) };
}

/** 构造设置页左侧导航分类条目对象。 */
const mkCat = (id: SettingsCategoryId, label: string, subtitle: string, keywords: string): SettingsCategoryItem => ({
  id, label, subtitle, keywords,
});
export const DEFAULT_SETTINGS_CATEGORY: SettingsCategoryItem = mkCat(
  'general', '常规', '管理外观主题、全局默认模型、运行态摘要与远端访问令牌。', '常规 主题 外观 深色 护眼 浅绿 默认模型 令牌 token 运行 端口',
);
export const SETTINGS_CATEGORIES: readonly SettingsCategoryItem[] = [
  DEFAULT_SETTINGS_CATEGORY,
  mkCat(
    'providers', '供应商', '查看 Antigravity（ACP / CLI）多账号 Claude 与 Gemini 实时额度及全部上游供应商。',
    '供应商 provider antigravity agy acp cli 额度 quota claude gemini 百炼 magpie',
  ),
  mkCat('models', '模型', '切换全局默认模型，查看可用模型与思考档位支持。', '模型 供应商 provider 思考 档位'),
  mkCat('bots', '机器人', '编辑机器人名称、模型与工作区，保存即写回 config.yaml。', '机器人 bot 名称 工作区'),
  mkCat('channels', '渠道', '控制飞书总开关与心跳超时，查看多应用实时在线状态。', '渠道 飞书 feishu 开关 心跳'),
  mkCat('scheduler', '定时巡检', '监控主动陪伴静默巡检与全部定时任务，支持启停与试跑。', '定时 巡检 主动陪伴 试跑'),
  mkCat('plugins', '插件服务', '探活 Magpie、VGR 等外部插件服务与在线内核插件。', '插件 服务 magpie vgr'),
  mkCat('storage', '存储', '查看 6 大核心数据目录、SQLite 数据库与三轨日志路径。', '存储 目录 channels memory logs'),
  mkCat('dev', '开发', '配置本机源码根目录与编辑器命令，保存即写回 config.yaml。', '开发 源码 编辑器 vscode'),
];
