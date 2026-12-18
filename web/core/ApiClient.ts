/**
 * 积木 AI 前端统一业务接口客户端（聚合全站 10 组 HTTP API、Socket.IO 热同步与附件/群聊/清单/知识库/轨迹接口）。
 * 1. 分层约束：所有类型单向引用 `web/types/`，底层复用 `HttpBase` 与 `Logger`，零反向依赖 `stores/` 或 `plugins/`。
 * 2. 能力范围：涵盖健康鉴权、机器人/模型/工具、连续聊天流、多工作区、定时任务、飞书、审批、附件、工作清单、思考图/知识库、群聊与配置实时同步。
 */
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as httpBase from './HttpBase.ts';
import * as logger from './Logger.ts';

/** 透传底层 Bearer 令牌读写、401 全局监听订阅能力与附件类型。 */
export const { getSavedAuthToken, saveAuthToken, getAuthEpoch, onUnauthorized } = httpBase;
export type UploadedAttachment = types.UploadedAttachment;

type OptSilent = { readonly silent?: boolean };
const { buildQueryPath: qPath, pickDefined, pickTrimmed, asNum, asRec, asTrim } = httpBase;
const enc = (s: string): string => encodeURIComponent(s.trim());
const optLim = (n?: number): string | undefined => (n && n > 0 ? String(n) : undefined);
const optFlag = (b?: boolean): string | undefined => (b ? '1' : undefined);
const optNum = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return undefined;
};

const get = <T>(path: string, reason: string, silent?: boolean): Promise<T> =>
  httpBase.requestJson({ path, reason, silent });
const send = <T>(method: string, path: string, body: unknown, reason: string): Promise<T> =>
  httpBase.requestJson({ path, method, body, reason });
const post = <T>(path: string, body: unknown, reason: string): Promise<T> => send('POST', path, body, reason);
const patch = <T>(path: string, body: unknown, reason: string): Promise<T> => send('PATCH', path, body, reason);
const del = <T>(path: string, reason: string): Promise<T> => httpBase.requestJson({ path, method: 'DELETE', reason });

async function getField<T>(path: string, field: string, fb: T, reason: string, silent?: boolean): Promise<T> {
  const res = await get<Record<string, T | undefined>>(path, reason, silent);
  return res[field] ?? fb;
}
async function sendField<T>(method: string, path: string, body: unknown, field: string, reason: string): Promise<T> {
  const res = await send<Record<string, T>>(method, path, body, reason);
  return res[field] as T;
}


// ======================================= 1. 健康探活、鉴权偏好、机器人目录、会话读写与伴生程序 =======================================

/** 共享匿名与控制台探活入口。缺少导航能力不代表该模块已经启用。 */
export async function fetchHealth(i?: OptSilent): Promise<types.HealthInfo> {
  const health = await get<types.HealthInfo>('./api/health', '探测后端服务健康态与能力清单', i?.silent);
  return {
    ...health, ok: health.ok === true,
    plugins: httpBase.asStrArr(health.plugins), enabledNavs: httpBase.asStrArr(health.enabledNavs),
    capabilities: health.capabilities ?? {},
  };
}


export const fetchAuthMe = (i?: OptSilent): Promise<types.AuthMeResponse> =>
  httpBase.requestJson({
    path: './api/auth/me', reason: '探测当前浏览器鉴权身份', silent: i?.silent, suppressAuthEvent: true,
  });
export const fetchPreferences = (i?: OptSilent): Promise<types.WebPreferences> =>
  getField('./api/auth/preferences', 'preferences', {}, '加载主题与引导进度偏好', i?.silent);
export const patchPreferences = (i: { readonly preferences: types.WebPreferences }): Promise<types.WebPreferences> =>
  patch<{ readonly preferences?: types.WebPreferences }>('./api/auth/preferences', i, '持久化界面偏好')
    .then((r) => r.preferences ?? i.preferences);

export const fetchBots = (i?: OptSilent): Promise<readonly types.BotProfile[]> =>
  getField('./api/bots', 'bots', [], '获取机器人列表', i?.silent);
export const fetchModels = (i?: OptSilent): Promise<readonly types.ModelOptionItem[]> =>
  getField('./api/models', 'models', [], '获取可用模型目录', i?.silent);
export const fetchTools = (i?: OptSilent): Promise<readonly types.ToolCatalogEntry[]> =>
  getField('./api/tools', 'tools', [], '获取已注册工具清单', i?.silent);
export const fetchBotMessages = (i: {
  readonly botId: string; readonly limit?: number; readonly silent?: boolean;
}): Promise<readonly types.BotChatMessage[]> => getField(
  qPath(`./api/bots/${enc(i.botId)}/messages`, [['limit', optLim(i.limit)]]),
  'messages', [], '拉取机器人聊天流', i.silent,
);

type RawMapBase = {
  readonly nodes?: readonly domainTypes.SessionMapNode[];
  readonly edges?: readonly domainTypes.SessionMapEdge[];
  readonly archivedCount?: number; readonly generatedAt?: number; readonly ok?: boolean;
};
async function fetchMapSnap<T extends RawMapBase>(
  path: string, reason: string, silent?: boolean,
): Promise<T & {
  readonly ok: boolean; readonly count: number; readonly archivedCount?: number;
  readonly nodes: readonly domainTypes.SessionMapNode[]; readonly edges: readonly domainTypes.SessionMapEdge[];
  readonly generatedAt: number;
}> {
  const r = await get<T>(path, reason, silent);
  const nodes = r.nodes ?? [];
  return {
    ...r, ok: r.ok === true, count: nodes.length, archivedCount: optNum(r.archivedCount),
    nodes, edges: r.edges ?? [], generatedAt: asNum(r.generatedAt, Date.now()),
  };
}

export const fetchSessionMap = (i?: {
  readonly botId?: string; readonly limit?: number; readonly includeArchived?: boolean; readonly silent?: boolean;
}): Promise<domainTypes.SessionMapSnapshot> => fetchMapSnap<Partial<domainTypes.SessionMapSnapshot>>(
  qPath('./api/sessions/map', [
    ['botId', i?.botId?.trim()], ['limit', optLim(i?.limit)], ['includeArchived', optFlag(i?.includeArchived)],
  ]), '拉取会话地图快照', i?.silent,
).then((r) => ({ ...r, botId: asTrim(r.botId, 'all') }));

export const fetchSessionDetail = (
  i: { readonly sessionId: string; readonly silent?: boolean },
): Promise<types.SessionDetail> => getField(
  `./api/sessions/${encodeURIComponent(i.sessionId)}`,
  'session', undefined as unknown as types.SessionDetail, '读取会话详情', i.silent,
);

const normSendAccepted = (r: types.SendMessageAsyncResult): types.SendMessageAsyncResult => ({
  ...r,
  baseTranscriptLen: asNum(r.baseTranscriptLen, 0),
});

export function sendMessageAsync(i: {
  readonly botId: string; readonly model?: string; readonly thinkingEffort?: types.ThinkingEffort;
  readonly executionMode?: 'auto' | 'approve'; readonly sessionId?: string;
  readonly forkFromSessionId?: string; readonly newSession?: boolean; readonly text: string;
}): Promise<types.SendMessageAsyncResult> {
  const body: Record<string, unknown> = { bot: i.botId, text: i.text, ...pickTrimmed(i, ['model', 'thinkingEffort']) };
  if (i.executionMode === 'auto' || i.executionMode === 'approve') body.executionMode = i.executionMode;
  if (i.forkFromSessionId?.trim()) body.forkFromSessionId = i.forkFromSessionId.trim();
  else if (i.sessionId?.trim()) body.sessionId = i.sessionId.trim();
  if (i.newSession === true) body.newSession = true;
  return post<types.SendMessageAsyncResult>('./api/message/async', body, '提交异步对话消息').then(normSendAccepted);
}

export const appendSessionMessage = (i: types.AppendSessionMessageInput): Promise<types.AppendSessionMessageResult> =>
  post(
    `./api/sessions/${enc(i.sessionId)}/messages`,
    { text: i.text, ...pickTrimmed(i, ['model', 'thinkingEffort', 'botId']) },
    `向会话 ${i.sessionId.trim()} 追加消息`,
  );
export const stopSession = (i: { readonly sessionId: string }): Promise<types.StopSessionResult> =>
  post(`./api/sessions/${encodeURIComponent(i.sessionId)}/stop`, {}, '停止会话生成');
export const patchSession = (i: types.PatchSessionInput): Promise<types.PatchSessionResult> => patch(
  `./api/sessions/${enc(i.sessionId)}`,
  { ...pickDefined(i, ['archived']), ...pickTrimmed(i, ['title']) }, '更新会话元信息',
);
export const reloadSettings = (): Promise<Record<string, unknown>> =>
  sendField<Record<string, unknown> | undefined>('POST', './api/settings/reload', {}, 'settings', '触发重读 config.yaml')
    .then((s) => s ?? {});

export async function fetchPrograms(i?: OptSilent): Promise<readonly types.ProgramStatusItem[]> {
  type RawProg = Partial<types.ProgramStatusItem> & {
    readonly title?: string; readonly url?: string; readonly latencyMs?: number;
  };
  const list = await getField<readonly RawProg[]>('./api/programs', 'programs', [], '拉取伴生程序在线状态', i?.silent);
  return list.flatMap((p) => {
    const id = (p.id ?? p.name ?? '').trim();
    const name = (p.title ?? p.name ?? id).trim();
    if (!id && !name) return [];
    let port = Math.max(0, Math.floor(p.port ?? 0));
    const rawUrl = (p.url ?? '').trim();
    if (port <= 0 && rawUrl) {
      try { port = Math.max(0, Math.floor(Number(new URL(rawUrl).port) || 0)); } catch { port = 0; }
    }
    let summary = p.summary?.trim() || undefined;
    if (!summary && rawUrl) {
      const lat = optNum(p.latencyMs);
      summary = lat !== undefined ? `${rawUrl} · 探测 ${String(Math.round(lat))}ms` : rawUrl;
    }
    return [{
      id: id || name.toLowerCase(), name, port, online: p.online === true, version: p.version?.trim(), summary,
    }];
  });
}

export const fetchD3RuntimeStatus = (i?: OptSilent): Promise<readonly types.D3RuntimeItem[]> =>
  getField('./api/d3runtime/status', 'items', [], '查询离线运行时 d3runtime 状态清单', i?.silent);
export const installD3Runtime = (i: {
  readonly id: types.D3RuntimeId; readonly region: types.D3NetworkRegion;
}): Promise<{ readonly ok: boolean; readonly started: boolean; readonly item?: types.D3RuntimeItem }> =>
  post('./api/d3runtime/install', i, `安装离线运行时 ${i.id}`);
export const cancelD3Runtime = (
  i: { readonly id: types.D3RuntimeId },
): Promise<{ readonly ok: boolean; readonly cancelled: boolean }> =>
  post('./api/d3runtime/cancel', i, `取消安装离线运行时 ${i.id}`);
export const updateDevSettings = (i: types.UpdateDevSettingsInput): Promise<types.UpdateDevSettingsResult> =>
  patch('./api/settings/dev', pickTrimmed(i, ['sourceDir', 'editorPath']), '保存本地开发源码映射配置');

export interface SharedDirItem {
  readonly id: string; readonly name: string; readonly path: string;
  readonly enabled: boolean; readonly read: boolean; readonly write: boolean; readonly delete: boolean;
}
type SharedDirsSettings = { readonly lanNoToken: boolean; readonly items: readonly SharedDirItem[] };
const normShares = (r: Partial<SharedDirsSettings>): SharedDirsSettings => ({
  lanNoToken: r.lanNoToken === true, items: r.items ?? [],
});
export const fetchSharedDirsSettings = (i?: OptSilent): Promise<SharedDirsSettings> =>
  get<Partial<SharedDirsSettings>>('./api/settings/shares', '读取局域网开放目录配置', i?.silent === true).then(normShares);
export const saveSharedDirsSettings = (i: SharedDirsSettings): Promise<SharedDirsSettings> =>
  send<Partial<SharedDirsSettings>>('PUT', './api/settings/shares', i, '保存局域网开放目录配置').then(normShares);


// ======================================= 2. 多工作区（Workspaces）接口 =======================================

export const fetchWorkspaces = (i?: OptSilent): Promise<readonly domainTypes.WorkspaceSummary[]> =>
  getField('./api/workspaces', 'workspaces', [], '获取工作区列表与会话统计', i?.silent === true);
export const createWorkspace = (i: domainTypes.CreateWorkspaceInput): Promise<domainTypes.WorkspaceSummary> =>
  sendField(
    'POST', './api/workspaces', { id: i.id.trim(), ...pickTrimmed(i, ['name', 'description', 'defaultBotId']) },
    'workspace', `创建新工作区 ${i.id.trim()}`,
  );
export const fetchWorkspaceFiles = (i: {
  readonly workspaceId: string; readonly subPath?: string; readonly silent?: boolean;
}): Promise<domainTypes.WorkspaceFilesResult> => get<Partial<domainTypes.WorkspaceFilesResult>>(
  qPath(`./api/workspaces/${enc(i.workspaceId)}/files`, [['path', i.subPath?.trim()]]),
  '查看工作区相对文件清单', i.silent === true,
).then((r) => ({
  ok: r.ok === true, workspaceId: asTrim(r.workspaceId, i.workspaceId.trim()),
  path: r.path || '.', entries: r.entries ?? [], truncated: r.truncated === true,
}));
export const fetchWorkspaceSessionMap = (i: {
  readonly workspaceId: string; readonly limit?: number; readonly includeArchived?: boolean; readonly silent?: boolean;
}): Promise<domainTypes.WorkspaceSessionMapSnapshot> => fetchMapSnap<Partial<domainTypes.WorkspaceSessionMapSnapshot>>(
  qPath(`./api/workspaces/${enc(i.workspaceId)}/sessions/map`, [
    ['limit', optLim(i.limit)], ['includeArchived', optFlag(i.includeArchived)],
  ]), `拉取工作区 ${i.workspaceId} 会话树`, i.silent === true,
).then((r) => ({ ...r, workspaceId: asTrim(r.workspaceId, i.workspaceId.trim()) }));

export function startOrForkWorkspaceSession(
  i: domainTypes.StartWorkspaceSessionInput,
): Promise<domainTypes.WorkspaceSessionStartResult> {
  const body: Record<string, string> = {
    text: i.text, ...pickTrimmed(i, ['botId', 'model', 'thinkingEffort', 'forkFromSessionId']),
  };
  if (i.kind === 'front' || i.kind === 'work') body.kind = i.kind;
  return post(`./api/workspaces/${enc(i.workspaceId)}/sessions`, body, '在工作区发起或分叉会话');
}


// ======================================= 3. 机器人管理、提示词文件、定时任务与飞书状态 =======================================

export const createBotProfile = (i: {
  readonly name: string; readonly model?: string; readonly workspace?: string; readonly systemPrompt?: string;
  readonly relayWorker?: string; readonly parentBotId?: string; readonly sharedMemberBotIds?: readonly string[];
  readonly avatar?: string; readonly webhooks?: readonly types.BotWebhookConfig[];
  readonly feishuOpenIds?: readonly string[];
}): Promise<{ readonly ok: boolean; readonly bot: types.BotProfile }> => post('./api/bots', i, `新建机器人「${i.name}」`);

export const patchBotConfig = (
  i: types.PatchBotConfigInput,
): Promise<types.PatchBotConfigResult<types.BotProfile>> => patch(
  `./api/bots/${enc(i.botId)}`,
  pickDefined(i, [
    'name', 'model', 'workspace', 'systemPrompt', 'relayWorker',
    'parentBotId', 'sharedMemberBotIds', 'avatar', 'webhooks', 'feishuOpenIds',
  ]), `更新机器人 ${i.botId}`,
);

export const readPromptFile = (i: {
  readonly path: string;
}): Promise<{ readonly ok: boolean; readonly path: string; readonly content: string }> =>
  get(`./api/prompts/file?path=${encodeURIComponent(i.path)}`, `读取提示词文件 ${i.path}`);
export const savePromptFile = (i: {
  readonly path: string; readonly content: string;
}): Promise<{ readonly ok: boolean; readonly path: string; readonly size: number }> =>
  send('PUT', './api/prompts/file', i, `保存提示词文件 ${i.path}`);
export const openPromptsDirectory = (): Promise<void> =>
  post<unknown>('./api/dev/open-prompts-dir', {}, '打开 prompts 目录').then(() => undefined);

export const listSchedulerJobs = (i?: types.SchedulerListQuery): Promise<readonly types.ScheduledJob[]> => {
  const en = i?.enabled !== undefined ? String(i.enabled) : undefined;
  return getField(
    qPath('./api/scheduler/jobs', [['enabled', en], ['workspaceId', i?.workspaceId?.trim()]]),
    'jobs', [], '查询定时任务列表', i?.silent === true,
  );
};
export const createSchedulerJob = (i: types.SchedulerCreateInput): Promise<types.ScheduledJob> => sendField(
  'POST', './api/scheduler/jobs',
  pickDefined(i, [
    'name', 'intervalMinutes', 'prompt', 'workspaceId', 'botId', 'model', 'createdFromSessionId', 'enabled',
  ]), 'job', '新建后台定时任务',
);
export const patchSchedulerJob = (i: types.SchedulerUpdateInput): Promise<types.ScheduledJob> => sendField(
  'PATCH', `./api/scheduler/jobs/${enc(i.id)}`,
  pickDefined(i, ['name', 'intervalMinutes', 'prompt', 'workspaceId', 'botId', 'model', 'enabled']),
  'job', `更新定时任务 ${i.id}`,
);
export const deleteSchedulerJob = (i: { readonly id: string }): Promise<types.SchedulerDeleteResult> =>
  del(`./api/scheduler/jobs/${enc(i.id)}`, `删除定时任务 ${i.id}`);
export const runSchedulerJob = (i: { readonly id: string }): Promise<types.SchedulerTriggerResult> =>
  post(`./api/scheduler/jobs/${enc(i.id)}/run`, {}, `试跑定时任务 ${i.id}`);
export const fetchFeishuStatus = (i?: OptSilent): Promise<types.FeishuStatusSnapshot> =>
  get<Partial<types.FeishuStatusSnapshot>>('./api/feishu/status', '查询飞书状态快照', i?.silent === true).then((r) => ({
    ok: r.ok === true, enabled: r.enabled === true, pingTimeoutSec: r.pingTimeoutSec, apps: r.apps ?? [],
  }));


// ======================================= 4. 会话轨迹、审计 Markdown、载荷快照与 VSCode 跳转 =======================================

export const fetchSessionLog = (i: {
  readonly sessionId: string; readonly silent?: boolean; readonly rawOnly?: boolean;
}): Promise<types.SessionLogResponse> => get<Partial<types.SessionLogResponse>>(
  `./api/sessions/${encodeURIComponent(i.sessionId)}/log${i.rawOnly ? '?view=raw' : ''}`,
  '读取单会话执行轨迹日志', i.silent === true,
).then((r) => ({
  ok: r.ok === true, sessionId: i.sessionId, logPath: r.logPath ?? '', lines: r.lines ?? [], treeSteps: r.treeSteps,
}));

export const fetchSessionReadableMd = (i: {
  readonly sessionId: string; readonly silent?: boolean;
}): Promise<types.SessionReadableMdResponse> => get<Partial<types.SessionReadableMdResponse>>(
  `./api/sessions/${enc(i.sessionId)}/readable-md`, '读取会话审计 Markdown', i.silent === true,
).then((r) => ({
  ok: r.ok === true, sessionId: r.sessionId?.trim() || i.sessionId.trim(),
  relPath: r.relPath ?? '', markdown: r.markdown ?? '', promptSnapshots: r.promptSnapshots ?? [],
}));

export const fetchSessionPromptArtifact = (i: {
  readonly sessionId: string; readonly file: string; readonly silent?: boolean;
}): Promise<types.SessionPromptArtifactResponse> => get<Partial<types.SessionPromptArtifactResponse> & {
  readonly text?: string;
}>(
  `./api/sessions/${enc(i.sessionId)}/prompt-artifact?file=${enc(i.file)}`,
  '读取会话提示词或工具返回正文', i.silent === true,
).then((r) => {
  const content = r.content || r.text || '';
  return {
    ok: r.ok === true, sessionId: i.sessionId.trim(), file: r.file?.trim() || i.file.trim(),
    content, charCount: r.charCount ?? content.length,
  };
});

export const fetchLogPayload = (i: { readonly date: string; readonly file: string }): Promise<unknown> => getField(
  `./api/logs/payload/${encodeURIComponent(i.date)}/${encodeURIComponent(i.file)}`, 'data', undefined, '查看总线快照', true,
);
export const openInVscode = (
  i: { readonly location: string },
): Promise<{ readonly ok: boolean; readonly opened: string }> =>
  post('./api/dev/open-in-vscode', { location: i.location }, '在 VSCode 打开源码位置');


// ======================================= 5. CLI 命令审核卡片与任务栏闪烁 =======================================

export type ExecutionMode = 'approve' | 'auto';
export type ToolApprovalDecision = 'approve' | 'approve_all' | 'deny';
export interface ToolApprovalItem {
  readonly id: string; readonly sessionId: string; readonly botId: string; readonly toolName: string;
  readonly command: string; readonly cwd: string; readonly reason: string;
  readonly status: 'pending'; readonly createdAt: number;
}

export const fetchPendingApprovals = (i?: {
  readonly botId?: string; readonly sessionId?: string; readonly silent?: boolean;
}): Promise<readonly ToolApprovalItem[]> => getField(
  qPath('./api/approvals', [['botId', i?.botId?.trim()], ['sessionId', i?.sessionId?.trim()]]),
  'items', [], '查询待审核 CLI 命令列表', i?.silent !== false,
);
export const decideToolApproval = (i: {
  readonly id: string; readonly decision: ToolApprovalDecision; readonly note?: string;
}): Promise<{ readonly ok: boolean; readonly found?: boolean }> => post(
  `./api/approvals/${enc(i.id)}/decide`, { decision: i.decision, ...pickTrimmed(i, ['note']) }, `CLI 审核（${i.decision}）`,
);
export const triggerShellAttention = (): Promise<boolean> =>
  httpBase.requestJson<{ readonly flashed?: boolean }>({
    path: './api/shell/attention', method: 'POST', body: {}, reason: '触发任务栏闪烁提醒', silent: true,
  }).then((r) => r.flashed === true, () => false);


// ======================================= 6. 全站统一附件上传与鉴权 URL 解析 =======================================

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/iu;
const INTERNAL_ATTACHMENT_RE = /^(?:\.\/|\/(?:[^/?#]+\/)*)api\/attachments\/[^/?#]+/u;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export const isImageFile = (i: { readonly file: File }): boolean =>
  i.file.type.toLowerCase().startsWith('image/') || IMAGE_EXT_RE.test(i.file.name);

export function isAttachmentApiUrl(i: { readonly rawUrl: string }): boolean {
  const clean = i.rawUrl.trim();
  if (!clean) return false;
  if (INTERNAL_ATTACHMENT_RE.test(clean)) return true;
  if (typeof window !== 'undefined' && /^https?:\/\//iu.test(clean)) {
    try {
      const parsed = new URL(clean);
      return parsed.origin === window.location.origin && /(?:^|\/)api\/attachments\/[^/?#]+/u.test(parsed.pathname);
    } catch { return false; }
  }
  return false;
}

const readFileAsBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result !== 'string') { reject(new Error('读取文件内容失败')); return; }
    const idx = reader.result.indexOf(',');
    resolve(idx >= 0 ? reader.result.slice(idx + 1) : reader.result);
  };
  reader.onerror = () => reject(new Error(`读取文件「${file.name}」失败`));
  reader.readAsDataURL(file);
});

export async function uploadAttachmentFile(i: {
  readonly file: File; readonly botId?: string; readonly workspaceId?: string;
}): Promise<types.UploadedAttachment> {
  const { file } = i;
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`文件「${file.name}」超过 ${commonUtils.formatFileSize({ bytes: MAX_UPLOAD_BYTES })} 上限`);
  }
  const fileName = file.name.trim() || 'attachment';
  const mimeType = file.type.trim() || 'application/octet-stream';
  const dataBase64 = await readFileAsBase64(file);
  const att = await sendField<Partial<types.UploadedAttachment>>(
    'POST', './api/attachments', { fileName, mimeType, dataBase64, ...pickTrimmed(i, ['botId', 'workspaceId']) },
    'attachment', `上传附件「${fileName}」`,
  );
  const id = att?.id?.trim() ?? '';
  const encId = encodeURIComponent(id);
  const url = att?.url?.trim() || (id ? `./api/attachments/${encId}` : '');
  if (!url) throw new Error('附件上传成功但服务端未返回有效访问地址');
  let apiPath = att?.apiPath?.trim() ?? '';
  if (!apiPath && id) apiPath = `/api/attachments/${encId}`;
  return {
    id, fileName: att?.fileName?.trim() || fileName, mimeType: att?.mimeType?.trim() || mimeType,
    size: Math.max(0, att?.size ?? file.size), isImage: att?.isImage ?? isImageFile({ file }),
    url, apiPath, createdAt: att?.createdAt ?? Date.now(),
  };
}

export function resolveAttachmentHref(i: { readonly rawUrl: string; readonly download?: boolean }): string {
  const clean = i.rawUrl.trim();
  if (!clean || !isAttachmentApiUrl({ rawUrl: clean })) return clean;
  if (typeof window === 'undefined') return clean;
  const url = new URL(logger.resolveApiRequestPath(clean), window.location.href);
  // URL 解析会折叠反斜线和相对路径，解析后再核对同源及附件路由，才可附上令牌。
  if (url.origin !== window.location.origin || !INTERNAL_ATTACHMENT_RE.test(url.pathname)) return clean;
  if (i.download === true) url.searchParams.set('download', '1');
  const token = httpBase.getSavedAuthToken();
  if (token) url.searchParams.set('token', token);
  return url.href;
}

export function formatAttachmentMarkdown(i: { readonly attachment: types.UploadedAttachment }): string {
  const att = i.attachment;
  const name = att.fileName.replace(/[\r\n]+/gu, ' ').replace(/[[\]]/gu, ' ').trim() || '附件';
  if (att.isImage) return `![${name}](${att.url})`;
  return `[📎 ${name} (${commonUtils.formatFileSize({ bytes: att.size })})](${att.url})`;
}


// ======================================= 7. 工作清单（Checklist）接口 =======================================

const normChk = (it: Partial<domainTypes.ChecklistItem>): domainTypes.ChecklistItem => ({
  id: it.id ?? '', parentId: it.parentId?.trim() || null, title: it.title ?? '', content: it.content ?? '',
  tags: commonUtils.normalizeTagList({ raw: it.tags }), done: it.done === true, sortOrder: it.sortOrder ?? 0,
  blocks: it.blocks ?? [], createdAt: it.createdAt ?? 0, updatedAt: it.updatedAt ?? it.createdAt ?? 0,
});

export const fetchChecklistItems = (
  i?: domainTypes.FetchChecklistItemsInput,
): Promise<domainTypes.ChecklistItemsResponse> => {
  const tag = i?.tag?.trim() ? commonUtils.normalizeTagText({ raw: i.tag }) : undefined;
  const path = qPath('./api/checklist/items', [['status', i?.status], ['tag', tag], ['q', i?.q?.trim()]]);
  return get<{ readonly ok?: boolean; readonly items?: readonly domainTypes.ChecklistItem[] }>(
    path, '拉取工作清单', i?.silent === true,
  ).then((r) => {
    const items = (r.items ?? []).map(normChk).filter((it) => it.id.length > 0);
    return { ok: r.ok === true, count: items.length, items };
  });
};

export const createChecklistItem = (i: domainTypes.CreateChecklistItemInput): Promise<domainTypes.ChecklistItem> => {
  const body: Record<string, unknown> = { ...pickDefined(i, ['content', 'done', 'parentId']), title: i.title.trim() };
  if (i.tags !== undefined) body.tags = commonUtils.normalizeTagList({ raw: i.tags });
  return sendField<domainTypes.ChecklistItem>('POST', './api/checklist/items', body, 'item', '新建工作清单任务').then(normChk);
};

export const updateChecklistItem = (i: domainTypes.UpdateChecklistItemInput): Promise<domainTypes.ChecklistItem> => {
  const body = pickDefined(i, ['content', 'done', 'parentId', 'sortOrder']);
  if (i.title !== undefined) body.title = i.title.trim();
  if (i.tags !== undefined) body.tags = commonUtils.normalizeTagList({ raw: i.tags });
  return sendField<domainTypes.ChecklistItem>(
    'PATCH', `./api/checklist/items/${enc(i.id)}`, body, 'item', `更新任务 ${i.id}`,
  ).then(normChk);
};

export const deleteChecklistItem = (
  i: { readonly id: string },
): Promise<domainTypes.DeleteChecklistItemResult> => del<Partial<domainTypes.DeleteChecklistItemResult>>(
  `./api/checklist/items/${enc(i.id)}`, `删除任务 ${i.id}`,
).then((r) => ({ ok: r.ok === true, deleted: r.deleted !== false, id: r.id?.trim() || i.id.trim() }));

export const createChecklistBlock = (
  i: domainTypes.CreateChecklistBlockInput,
): Promise<domainTypes.CreateChecklistBlockResult> => post<domainTypes.CreateChecklistBlockResult>(
  `./api/checklist/items/${enc(i.itemId)}/blocks`,
  {
    type: i.type?.trim() || 'markdown', authorRole: i.authorRole ?? 'human',
    content: i.content, ...pickTrimmed(i, ['title', 'author']),
  },
  `为任务 ${i.itemId} 追加进展记录`,
).then((r) => ({ ok: r.ok === true, item: r.item ? normChk(r.item) : undefined, block: r.block }));

export const updateChecklistBlock = (
  i: domainTypes.UpdateChecklistBlockInput,
): Promise<domainTypes.UpdateChecklistBlockResult> => patch<domainTypes.UpdateChecklistBlockResult>(
  `./api/checklist/items/${enc(i.itemId)}/blocks/${enc(i.blockId)}`,
  { ...pickDefined(i, ['content']), ...pickTrimmed(i, ['title']) }, `更新进展记录 ${i.blockId}`,
).then((r) => ({ ok: r.ok === true, item: r.item ? normChk(r.item) : undefined, block: r.block }));

export const deleteChecklistBlock = (
  i: domainTypes.DeleteChecklistBlockInput,
): Promise<domainTypes.DeleteChecklistBlockResult> => del<Partial<domainTypes.DeleteChecklistBlockResult>>(
  `./api/checklist/items/${enc(i.itemId)}/blocks/${enc(i.blockId)}`, `删除进展记录 ${i.blockId}`,
).then((r) => ({
  ok: r.ok === true, deleted: r.deleted !== false,
  item: r.item ? normChk(r.item) : undefined, blockId: i.blockId.trim(),
}));


// ======================================= 8. 思考图与 Obsidian 双链知识库接口 =======================================

export interface UpsertThinkingNodePayload {
  readonly id?: string; readonly botId: string; readonly parentId?: string;
  readonly nodeType?: domainTypes.ThinkingNodeType; readonly category?: string; readonly sourceUrl?: string;
  readonly title: string; readonly summary?: string; readonly mandatory?: boolean; readonly sortOrder?: number;
  readonly sessionIds?: readonly string[]; readonly linkSessionId?: string; readonly unlinkSessionId?: string;
  readonly tags?: readonly string[]; readonly links?: readonly string[]; readonly linkNodeId?: string;
  readonly unlinkNodeId?: string; readonly toolName?: string; readonly actor?: string; readonly sessionId?: string;
}

const normNode = (raw?: Partial<domainTypes.ThinkingNodeItem>): domainTypes.ThinkingNodeItem => {
  const r = raw ?? {};
  return {
    id: r.id?.trim() ?? '', botId: r.botId?.trim() ?? '', parentId: r.parentId?.trim() ?? '',
    nodeType: r.nodeType ?? 'topic', category: r.category?.trim() || undefined,
    sourceUrl: r.sourceUrl?.trim() || undefined, title: r.title ?? '', summary: r.summary ?? '',
    mandatory: r.mandatory === true, sortOrder: r.sortOrder ?? 0, sessionIds: r.sessionIds ?? [],
    tags: commonUtils.normalizeTagList({ raw: r.tags }), links: r.links ?? [],
    toolName: r.toolName?.trim() ?? '', revisions: r.revisions ?? [],
    createdAt: r.createdAt ?? 0, updatedAt: r.updatedAt ?? r.createdAt ?? 0,
  };
};

export const fetchThinkingGraph = (
  i: { readonly botId: string; readonly silent?: boolean },
): Promise<domainTypes.ThinkingGraphSnapshot> => get<Partial<domainTypes.ThinkingGraphSnapshot>>(
  qPath('./api/thinking-graph', [['botId', i.botId.trim()]]), '拉取思考图与知识双链快照', i.silent === true,
).then((r) => ({
  ok: r.ok === true, botId: r.botId?.trim() || i.botId.trim(),
  nodes: (r.nodes ?? []).map(normNode), checks: r.checks ?? [],
}));

export const upsertThinkingNode = (
  i: UpsertThinkingNodePayload,
): Promise<{ readonly ok: boolean; readonly node: domainTypes.ThinkingNodeItem }> =>
  post<{ readonly ok?: boolean; readonly node?: domainTypes.ThinkingNodeItem }>(
    './api/thinking-graph/nodes', i, '新建或更新知识库双链节点',
  ).then((r) => ({ ok: r.ok === true, node: normNode(r.node) }));

export const deleteThinkingNode = (
  i: { readonly nodeId: string },
): Promise<{ readonly ok: boolean; readonly deletedIds: readonly string[] }> =>
  del(`./api/thinking-graph/nodes/${enc(i.nodeId)}`, '级联删除知识库节点');

export const registerThinkingCheck = (i: {
  readonly botId: string; readonly nodeId: string; readonly sessionId?: string; readonly actor?: string;
  readonly status: domainTypes.ThinkingCheckStatus; readonly orderIndex?: number;
  readonly usageKind?: string; readonly note: string;
}): Promise<{ readonly ok: boolean; readonly check: domainTypes.ThinkingCheckItem }> =>
  post('./api/thinking-graph/checks', i, '登记知识用法或约束台账');

export async function fetchKbDocs(i?: {
  readonly botId?: string; readonly parentId?: string; readonly category?: string;
  readonly tag?: string; readonly q?: string; readonly silent?: boolean;
}): Promise<domainTypes.KbDocsListResponse> {
  const tag = i?.tag?.trim() ? commonUtils.normalizeTagText({ raw: i.tag }) : undefined;
  const path = qPath('./api/kb/docs', [
    ['botId', i?.botId?.trim()], ['parentId', i?.parentId?.trim()],
    ['category', i?.category?.trim()], ['tag', tag], ['q', i?.q?.trim()],
  ]);
  const raw = await get<Partial<domainTypes.KbDocsListResponse> & {
    readonly nodes?: readonly domainTypes.ThinkingNodeItem[];
  }>(path, '拉取知识库文档清单', i?.silent === true);
  const items = (raw.items ?? raw.nodes ?? []).map(normNode);
  return {
    ok: raw.ok === true, count: raw.count ?? items.length, vaultRelDir: raw.vaultRelDir?.trim() ?? '',
    categories: raw.categories ?? [], tags: commonUtils.normalizeTagList({ raw: raw.tags }), items,
  };
}

export const upsertKbDoc = (i: UpsertThinkingNodePayload): Promise<{
  readonly ok: boolean; readonly doc: domainTypes.ThinkingNodeItem; readonly node: domainTypes.ThinkingNodeItem;
}> => post<{
  readonly ok?: boolean; readonly doc?: domainTypes.ThinkingNodeItem;
  readonly node?: domainTypes.ThinkingNodeItem; readonly item?: domainTypes.ThinkingNodeItem;
}>('./api/kb/docs', i, '保存知识库文档节点').then((r) => {
  const node = normNode(r.doc ?? r.node ?? r.item);
  return { ok: r.ok === true, doc: node, node };
});

export const deleteKbDoc = (
  i: { readonly id: string },
): Promise<{ readonly ok: boolean; readonly deletedIds: readonly string[] }> => del<{
  readonly ok?: boolean; readonly id?: string; readonly deletedIds?: readonly string[];
}>(`./api/kb/docs/${enc(i.id)}`, '删除知识库文档').then((r) => {
  const fb = [r.id?.trim() || i.id.trim()].filter(Boolean);
  return { ok: r.ok === true, deletedIds: r.deletedIds?.length ? r.deletedIds : fb };
});


// ======================================= 9. 多 AI 群聊（Group Rooms）接口 =======================================

type GroupMemberMode = 'bot' | 'relay' | 'webhook';
export const DEFAULT_GROUP_MAX_AI_HOPS = 2;
export interface GroupMemberSpec {
  readonly id: string; readonly botId?: string; readonly name: string; readonly mode: GroupMemberMode;
  readonly workerId: string; readonly webhookUrl: string; readonly webhookProxy: string;
  readonly webhookToken: string; readonly enabled: boolean;
}
export interface GroupRoomItem {
  readonly id: string; readonly name: string; readonly members: readonly GroupMemberSpec[];
  readonly maxAiHops: number; readonly createdAt: number; readonly updatedAt: number;
  readonly lastMessageAt?: number; readonly lastMessagePreview?: string;
}

export function sanitizeDisplayName(i: { readonly raw: string }): string {
  let noCtrl = '';
  for (const ch of i.raw) { const c = ch.charCodeAt(0); if (c >= 0x20 && c !== 0x7f) noCtrl += ch; }
  const cleaned = noCtrl.replace(/[\u200B-\u200D\uFEFF]/gu, '').replace(/[/\\:*?"<>|]/gu, '')
    .replace(/\s+/gu, ' ').replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '').trim().slice(0, 48);
  return cleaned.length > 0 && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
}

export const fetchGroups = (i?: OptSilent): Promise<readonly GroupRoomItem[]> =>
  getField('./api/groups', 'groups', [], '拉取多 AI 群聊列表', i?.silent === true);
export const createGroup = (i: {
  readonly id?: string; readonly name: string; readonly members: readonly GroupMemberSpec[]; readonly maxAiHops: number;
}): Promise<GroupRoomItem> => sendField(
  'POST', './api/groups',
  { name: i.name.trim(), members: i.members, maxAiHops: i.maxAiHops, ...pickTrimmed(i, ['id']) },
  'group', `创建群聊「${i.name.trim()}」`,
);
export const updateGroup = (i: {
  readonly groupId: string; readonly name?: string;
  readonly members?: readonly GroupMemberSpec[]; readonly maxAiHops?: number;
}): Promise<GroupRoomItem> => sendField(
  'PATCH', `./api/groups/${enc(i.groupId)}`,
  { ...pickDefined(i, ['members', 'maxAiHops']), ...pickTrimmed(i, ['name']) }, 'group', `更新群聊 ${i.groupId}`,
);
export const deleteGroup = (i: { readonly groupId: string }): Promise<{
  readonly ok: boolean; readonly deleted: boolean;
}> => del<{ readonly ok?: boolean; readonly deleted?: boolean }>(`./api/groups/${enc(i.groupId)}`, `删除群聊 ${i.groupId}`)
  .then((r) => ({ ok: r.ok === true, deleted: r.deleted !== false }));
export const sendGroupMessage = (i: {
  readonly groupId: string; readonly text: string;
}): Promise<{ readonly ok: boolean; readonly sessionId: string; readonly deliveredCount: number }> => post<{
  readonly ok?: boolean; readonly sessionId?: string; readonly deliveredCount?: number;
}>(`./api/groups/${enc(i.groupId)}/send`, { text: i.text.trim() }, `向群聊 ${i.groupId} 广播消息`)
  .then((r) => ({ ok: r.ok === true, sessionId: r.sessionId?.trim() ?? '', deliveredCount: r.deliveredCount ?? 0 }));


// ======================================= 10. 系统设置双向热同步、Socket.IO 订阅与快照解析 =======================================

export type SettingsSyncStatus = 'connecting' | 'synced' | 'reconnecting';
type SettingsSnapshotResponse = {
  readonly ok: boolean; readonly configRevision: number; readonly settings: Record<string, unknown>;
};
export interface GeneralSettingsPatch {
  readonly defaultModel?: string; readonly dispatcherModel?: string;
  readonly dispatcherThinkingEffort?: types.ThinkingEffort; readonly voiceDefaultBot?: string;
  readonly feishuEnabled?: boolean; readonly feishuPingTimeoutSec?: number;
}
type SettingsEventsSubscription = {
  readonly onReady?: (evt: { readonly revision: number }) => void;
  readonly onConfigChanged: (evt: { readonly revision: number; readonly updatedAt: number }) => void;
  readonly onStatusChange?: (status: SettingsSyncStatus) => void;
};
export interface ProviderDigest {
  readonly id: string; readonly api: string; readonly baseUrl: string;
  readonly apiKey: string; readonly modelCount: number; readonly proxy: string;
}
export interface AgyQuotaWindow {
  readonly remainingFraction: number | null; readonly remainingPercent: number | null;
  readonly resetTime: string | null; readonly note?: string;
}
type AgyPoolQuota = { readonly fiveHour: AgyQuotaWindow | null; readonly weekly: AgyQuotaWindow | null };
type AgyAccountQuotaCard = {
  readonly accountId: string; readonly executableName: string; readonly acpProviders: readonly string[];
  readonly cliProviders: readonly string[]; readonly models: readonly string[]; readonly proxyLabel: string;
  readonly maskedEmail: string; readonly planName: string;
  readonly status: 'ok' | 'no_token' | 'auth_error' | 'network_error';
  readonly errorMessage: string; readonly claude: AgyPoolQuota;
  readonly gemini: AgyPoolQuota; readonly updatedAt: number;
};
export interface AgyQuotaSummaryResponse {
  readonly ok: boolean; readonly totalAccounts: number; readonly totalAcpProviders: number;
  readonly totalCliProviders: number; readonly cached: boolean; readonly fetchedAt: number;
  readonly accounts: readonly AgyAccountQuotaCard[];
}
export interface HealthDisplayDigest {
  readonly portText: string; readonly versionText: string; readonly dataDirText: string;
  readonly dbPathText: string; readonly logDirText: string; readonly busLogText: string;
  readonly webLogText: string; readonly backendPlugins: readonly string[]; readonly sourceAvailable: boolean;
}
export type SettingsCategoryId =
  | 'general' | 'providers' | 'models' | 'bots' | 'channels' | 'scheduler' | 'plugins' | 'storage' | 'dev';
type SettingsCategoryItem = {
  readonly id: SettingsCategoryId; readonly label: string; readonly subtitle: string; readonly keywords: string;
};

const DEFAULT_PLUGIN_SERVICES = [
  { id: 'magpie', name: 'Magpie', port: 3425, summary: '模型网关代理与实时思考档位能力探测服务' },
  { id: 'vgr', name: 'VGR', port: 30188, summary: '向量记忆图谱与长期知识检索插件服务' },
] as const;

const readAlias = (rec: Record<string, unknown>, keys: readonly string[], fb: string): string =>
  keys.map((k) => asTrim(rec[k])).find(Boolean) ?? fb;

export const fetchAgyQuota = (
  i?: { readonly refresh?: boolean; readonly silent?: boolean },
): Promise<AgyQuotaSummaryResponse> => get<Partial<AgyQuotaSummaryResponse>>(
  `./api/providers/agy-quota${i?.refresh ? '?refresh=1' : ''}`, '查询 AGY 实时额度', i?.silent,
).then((r) => {
  const emptyPool: AgyPoolQuota = { fiveHour: null, weekly: null };
  const accounts = (r.accounts ?? []).map((a) => ({
    ...a, proxyLabel: a.proxyLabel || '直连', claude: a.claude ?? emptyPool, gemini: a.gemini ?? emptyPool,
  }));
  return {
    ok: r.ok === true, totalAccounts: r.totalAccounts ?? accounts.length,
    totalAcpProviders: r.totalAcpProviders ?? 0, totalCliProviders: r.totalCliProviders ?? 0,
    cached: r.cached === true, fetchedAt: r.fetchedAt ?? Date.now(), accounts,
  };
});

const normSettingsSnap = (r: Partial<SettingsSnapshotResponse>): SettingsSnapshotResponse => ({
  ok: r.ok === true, configRevision: asNum(r.configRevision), settings: asRec(r.settings),
});
export const fetchSettingsWithRevision = (i?: OptSilent): Promise<SettingsSnapshotResponse> =>
  get<Partial<SettingsSnapshotResponse>>('./api/settings', '读取配置快照与修订号', i?.silent).then(normSettingsSnap);
export const patchGeneralSettings = (i: GeneralSettingsPatch): Promise<SettingsSnapshotResponse> =>
  patch<Partial<SettingsSnapshotResponse>>('./api/settings', i, '修改系统通用配置并写回 config.yaml').then(normSettingsSnap);

export function subscribeSettingsEvents(sub: SettingsEventsSubscription): () => void {
  if (typeof window === 'undefined') return () => undefined;
  logger.logLine({
    tag: 'INFO', from: 'SettingsSyncApi', target: 'SOCKET settings',
    reason: '建立共享 Socket.IO 配置热同步主题订阅', detail: 'socket.io',
  });
  const toRec = (raw: unknown): Record<string, unknown> => {
    if (typeof raw === 'string') { try { return asRec(JSON.parse(raw)); } catch { return {}; } }
    return asRec(raw);
  };
  return httpBase.subscribeSocketTopic({
    topic: 'settings',
    onStatusChange: (s) => sub.onStatusChange?.(s === 'connected' ? 'synced' : s),
    events: {
      'settings:ready': (raw) => {
        sub.onStatusChange?.('synced');
        sub.onReady?.({ revision: asNum(toRec(raw).revision) });
      },
      'settings:config_changed': (raw) => {
        const p = toRec(raw);
        sub.onStatusChange?.('synced');
        sub.onConfigChanged({ revision: asNum(p.revision), updatedAt: asNum(p.updatedAt, Date.now()) });
      },
    },
  });
}

export function extractGeneralConfig(i: {
  readonly settings: Record<string, unknown> | undefined; readonly feishuStatus: types.FeishuStatusSnapshot | undefined;
}): {
  readonly defaultModel: string; readonly dispatcherModel: string;
  readonly dispatcherThinkingEffort: types.ThinkingEffort; readonly voiceDefaultBot: string;
  readonly feishuEnabled: boolean; readonly feishuPingTimeoutSec: number;
} {
  const root = asRec(i.settings);
  const dec = asRec(root.decision);
  const gen = asRec(root.general);
  const f = asRec(asRec(root.channels).feishu);
  const feishuEnabled = typeof f.enabled === 'boolean' ? f.enabled : i.feishuStatus?.enabled === true;
  const rawTimeout = f.pingTimeoutSec ?? f.ping_timeout_sec ?? i.feishuStatus?.pingTimeoutSec;
  const dispatcherModel = readAlias(dec, ['dispatcher_model', 'dispatcherModel'], '')
    || readAlias(gen, ['dispatcher_model', 'dispatcherModel'], '')
    || readAlias(root, ['dispatcher_model', 'dispatcherModel'], '');
  const rawEffort = readAlias(dec, ['dispatcher_thinking_effort', 'dispatcherThinkingEffort'], '')
    || readAlias(gen, ['dispatcher_thinking_effort', 'dispatcherThinkingEffort'], '')
    || readAlias(root, ['dispatcher_thinking_effort', 'dispatcherThinkingEffort'], '');
  const normEffort = rawEffort.toLowerCase();
  let dispatcherThinkingEffort: types.ThinkingEffort = 'low';
  if (normEffort === 'none' || normEffort === 'off') dispatcherThinkingEffort = 'none';
  else if (normEffort === 'low' || normEffort === 'medium' || normEffort === 'high') {
    dispatcherThinkingEffort = normEffort;
  }
  return {
    defaultModel: readAlias(root, ['default_model', 'defaultModel'], ''),
    dispatcherModel,
    dispatcherThinkingEffort,
    voiceDefaultBot: readAlias(root, ['voice_default_bot', 'voiceDefaultBot'], ''),
    feishuEnabled, feishuPingTimeoutSec: Math.round(asNum(rawTimeout, 10)),
  };
}

export function extractProviders(
  i: { readonly settings: Record<string, unknown> | undefined },
): readonly ProviderDigest[] {
  if (!i.settings) return [];
  return Object.entries(asRec(i.settings.providers)).map(([id, raw]) => {
    const c = asRec(raw);
    const api = readAlias(c, ['api'], 'openai-completions');
    const rawKey = readAlias(c, ['api_key', 'apiKey'], '');
    let apiKey = rawKey || '(未配置)';
    if (!rawKey && (api === 'agy-acp' || api === 'agy-cli')) apiKey = '本地 OAuth 凭证';
    else if (!rawKey && api === 'external-relay') apiKey = '长轮询中继';
    return {
      id, api, baseUrl: readAlias(c, ['base_url', 'baseUrl'], ''), apiKey,
      modelCount: Array.isArray(c.models) ? c.models.length : 0, proxy: readAlias(c, ['proxy'], ''),
    };
  });
}

export function extractDevFields(i: {
  readonly settings: Record<string, unknown> | undefined;
}): { readonly sourceDir: string; readonly editorPath: string } {
  const d = asRec(i.settings?.dev);
  return {
    sourceDir: readAlias(d, ['source_dir', 'sourceDir'], ''),
    editorPath: readAlias(d, ['editor_path', 'editorPath'], ''),
  };
}

/** 未登录时使用空白展示值，不猜测后端端口、版本或路径。 */
export function extractHealthDigest(h: types.HealthInfo | undefined): HealthDisplayDigest {
  return {
    portText: h?.port ? String(h.port) : '-',
    versionText: h?.version ? `V${h.version}` : '-',
    dataDirText: h?.dataDirName || '-', dbPathText: h?.dbPath || '-', logDirText: h?.logDir || '-',
    busLogText: h?.busLogFile || '-', webLogText: h?.webLogFile || '-',
    backendPlugins: h?.plugins ?? [], sourceAvailable: h?.sourceAvailable === true,
  };
}

export function mergePluginServices(
  i: { readonly liveList: readonly types.ProgramStatusItem[] },
): readonly types.ProgramStatusItem[] {
  const byKey = new Map(i.liveList.map((p) => [p.id.toLowerCase(), p]));
  const used = new Set<string>();
  const merged: types.ProgramStatusItem[] = DEFAULT_PLUGIN_SERVICES.map((def) => {
    const hit = byKey.get(def.id) ?? i.liveList.find((p) => p.port === def.port);
    if (!hit) return { id: def.id, name: def.name, port: def.port, online: false, summary: def.summary };
    used.add(hit.id.toLowerCase());
    return { ...hit, port: hit.port > 0 ? hit.port : def.port, summary: hit.summary || def.summary };
  });
  for (const extra of i.liveList) if (!used.has(extra.id.toLowerCase())) merged.push(extra);
  return merged;
}

export function buildModelSelectOptions(i: {
  readonly models: readonly types.ModelOptionItem[]; readonly currentValue: string;
}): Array<{ readonly value: string; readonly label: string }> {
  const seen = new Set<string>();
  const opts: Array<{ readonly value: string; readonly label: string }> = [];
  for (const m of i.models) if (!seen.has(m.id)) { seen.add(m.id); opts.push({ value: m.id, label: m.id }); }
  const cur = i.currentValue.trim();
  if (cur && !seen.has(cur)) opts.unshift({ value: cur, label: `${cur}（当前配置）` });
  return opts;
}

export type ModelTreeCausalRole = 'root' | 'cause_pos' | 'cause_neg' | 'axiom' | 'gap';
export type ModelTreeTruthState = 'hypothesis' | 'verified' | 'axiom' | 'refuted';
type ModelTreeNodeKind = 'tree' | 'model';
export interface ModelTreeNodeItem {
  readonly id: string; readonly treeId: string; readonly parentId: string; readonly nodeKind: ModelTreeNodeKind;
  readonly title: string; readonly causalRole: ModelTreeCausalRole; readonly truthState: ModelTreeTruthState;
  readonly content: string; readonly collapsed: boolean; readonly sortOrder: number;
  readonly createdAt: number; readonly updatedAt: number;
}
export interface ModelTreeClipboardSubtree {
  readonly title: string; readonly causalRole: ModelTreeCausalRole; readonly truthState: ModelTreeTruthState;
  readonly content: string; readonly collapsed: boolean;
  readonly children: readonly ModelTreeClipboardSubtree[];
}
export interface ModelTreeClipItem {
  readonly id: string; readonly treeId: string; readonly text: string;
  readonly concept: string; readonly createdAt: number;
  readonly source?: string; readonly suggestedRole?: ModelTreeCausalRole;
  readonly status?: 'pending' | 'excluded'; readonly dedupeKey?: string;
}
export interface YucangOpenedThreadItem {
  readonly id: string; readonly customerName: string; readonly platform: string;
  readonly lastMessage: string; readonly lastMessageAt: number; readonly messageCount?: number;
}
export interface YucangOpenedThreadsResponse {
  readonly ok: boolean; readonly reachable: boolean;
  readonly threads: readonly YucangOpenedThreadItem[];
}
export interface ModelTreeSnapshotResponse {
  readonly ok: boolean; readonly trees: readonly ModelTreeNodeItem[];
  readonly nodes: readonly ModelTreeNodeItem[]; readonly clips: readonly ModelTreeClipItem[];
  readonly stats: {
    readonly treeCount: number; readonly modelCount: number;
    readonly verifiedCount: number; readonly gapCount: number; readonly clipCount: number;
  };
}

export const fetchModelTreeSnapshot = (i?: {
  readonly treeId?: string; readonly silent?: boolean;
}): Promise<ModelTreeSnapshotResponse> => get<Partial<ModelTreeSnapshotResponse>>(
  qPath('./api/model-tree/snapshot', [['treeId', i?.treeId]]), '拉取模型树快照', i?.silent,
).then((r) => {
  const trees = r.trees ?? [];
  const nodes = r.nodes ?? [];
  const clips = r.clips ?? [];
  const stats = r.stats ?? {
    treeCount: trees.length, modelCount: nodes.length, verifiedCount: 0, gapCount: 0, clipCount: clips.length,
  };
  return { ok: r.ok === true, trees, nodes, clips, stats };
});
export const saveModelTreeNode = (i: {
  readonly id?: string; readonly treeId?: string; readonly parentId?: string; readonly nodeKind?: ModelTreeNodeKind;
  readonly title?: string; readonly causalRole?: ModelTreeCausalRole; readonly truthState?: ModelTreeTruthState;
  readonly content?: string; readonly collapsed?: boolean;
}): Promise<ModelTreeNodeItem> => sendField('POST', './api/model-tree/nodes', i, 'node', '保存或更新模型树因果节点');
export const deleteModelTreeNode = (i: { readonly id: string }): Promise<{ readonly deletedCount: number }> =>
  del<{ readonly deletedCount?: number }>(`./api/model-tree/nodes/${encodeURIComponent(i.id)}`, '删除模型树节点')
    .then((r) => ({ deletedCount: r.deletedCount ?? 0 }));
export const moveModelTreeSubtree = (i: {
  readonly nodeId: string; readonly targetParentId: string; readonly targetIndex?: number;
}): Promise<{ readonly ok: boolean; readonly node: ModelTreeNodeItem; readonly movedCount: number }> =>
  post('./api/model-tree/nodes/move', i, '移动模型树子树节点');
export const pasteModelTreeSubtree = (i: {
  readonly targetParentId: string; readonly mode: 'copy' | 'cut';
  readonly sourceNodeId?: string; readonly targetIndex?: number; readonly subtree?: ModelTreeClipboardSubtree;
}): Promise<{
  readonly ok: boolean; readonly node: ModelTreeNodeItem;
  readonly pastedCount?: number; readonly movedCount?: number;
}> => post('./api/model-tree/nodes/paste', i, '粘贴模型树子树节点');
export const addModelTreeClip = (i: {
  readonly treeId: string; readonly text: string; readonly concept?: string;
  readonly source?: string; readonly suggestedRole?: ModelTreeCausalRole;
  readonly status?: 'pending' | 'excluded'; readonly dedupeKey?: string;
}): Promise<ModelTreeClipItem> => sendField('POST', './api/model-tree/clips', i, 'clip', '新增模型树收集拼图');
export const patchModelTreeClip = (input: {
  readonly id: string; readonly concept?: string; readonly text?: string;
  readonly source?: string; readonly suggestedRole?: ModelTreeCausalRole;
  readonly status?: 'pending' | 'excluded';
}): Promise<{ readonly ok: true; readonly clip: ModelTreeClipItem }> => post(
  './api/model-tree/clips',
  {
    patchClipId: input.id,
    ...pickDefined(input, ['concept', 'text', 'source', 'suggestedRole', 'status']),
  },
  '更新模型树收集拼图',
);
export const batchAddModelTreeClips = (input: {
  readonly treeId: string;
  readonly clips: ReadonlyArray<{
    readonly concept?: string; readonly text: string; readonly source?: string;
    readonly suggestedRole?: ModelTreeCausalRole; readonly status?: 'pending' | 'excluded';
    readonly dedupeKey?: string;
  }>;
}): Promise<{ readonly ok: true; readonly clips: readonly ModelTreeClipItem[] }> => post(
  './api/model-tree/clips',
  { treeId: input.treeId, clips: input.clips },
  '批量存入模型树收集拼图',
);
export const deleteModelTreeClip = (i: { readonly id: string }): Promise<void> =>
  del<unknown>(`./api/model-tree/clips/${encodeURIComponent(i.id)}`, '删除模型树收集拼图').then(() => undefined);
export const promoteModelTreeClip = (i: {
  readonly clipId: string; readonly parentId: string;
  readonly title?: string; readonly causalRole?: ModelTreeCausalRole;
}): Promise<ModelTreeNodeItem> => sendField(
  'POST', './api/model-tree/clips',
  { promoteClipId: i.clipId, parentId: i.parentId, title: i.title, causalRole: i.causalRole },
  'node', '将收集拼图提炼为模型树子因',
);
export const fetchYucangOpenedThreads = (i?: OptSilent): Promise<YucangOpenedThreadsResponse> =>
  get<Partial<YucangOpenedThreadsResponse>>(
    './api/model-tree/yucang-opened', '检查语舱 AI 已开会话', i?.silent,
  ).then((r) => ({
    ok: r.ok === true,
    reachable: r.reachable === true,
    threads: Array.isArray(r.threads) ? r.threads : [],
  }));
export const importKbToModelTree = (i?: {
  readonly treeTitle?: string; readonly maxNodes?: number;
}): Promise<{ readonly tree: ModelTreeNodeItem; readonly importedCount: number }> =>
  post('./api/model-tree/import-kb', i ?? {}, '从现有知识库只读复制导入预览模型树');

export interface EarPairingRuleItem {
  readonly code: string; readonly label: string; readonly enabled: boolean; readonly acceptAudio: boolean;
  readonly maxAudioMb: number; readonly receivedTextCount: number; readonly lastSyncAt: number | null;
  readonly rootDocId: string;
}
export interface EarPairingsResponse {
  readonly ok: boolean; readonly items: readonly EarPairingRuleItem[];
  readonly audioBytesByCode: Readonly<Record<string, number>>;
  readonly scannerJob: types.ScheduledJob | null;
}
export const fetchEarPairings = (o?: { readonly silent?: boolean }): Promise<EarPairingsResponse> =>
  get<EarPairingsResponse>('./api/ear/pairings', '读取玄圭随听多对接码配置与音频配额统计', o?.silent === true);
export const saveEarPairings = (items: readonly EarPairingRuleItem[]): Promise<EarPairingsResponse> =>
  send<EarPairingsResponse>('PUT', './api/ear/pairings', { items }, '保存玄圭随听多对接码配置');
export const triggerEarChecklistScan = (): Promise<{
  readonly ok: boolean; readonly jobId: string; readonly sessionId: string;
}> => post('./api/ear/scan-now', {}, '立即触发 AI 扫描随听知识库并提炼工作清单');

const mkCat = (id: SettingsCategoryId, label: string, subtitle: string, keywords: string): SettingsCategoryItem => ({
  id, label, subtitle, keywords,
});
export const DEFAULT_SETTINGS_CATEGORY: SettingsCategoryItem = mkCat(
  'general', '常规', '管理外观主题、全局默认模型、分配总控模型与运行态摘要。',
  '常规 主题 外观 深色 护眼 浅绿 默认模型 分配 总控 思考档位 令牌 token 运行 端口',
);
export const SETTINGS_CATEGORIES: readonly SettingsCategoryItem[] = [
  DEFAULT_SETTINGS_CATEGORY,
  mkCat(
    'providers', '供应商', '查看 Antigravity（ACP / CLI）多账号 Claude 与 Gemini 实时额度及全部上游供应商。',
    '供应商 provider antigravity agy acp cli 额度 quota claude gemini 百炼 magpie',
  ),
  mkCat('models', '模型', '切换全局默认模型，查看可用模型与思考档位支持。', '模型 供应商 provider 思考 档位'),
  mkCat('bots', '机器人', '编辑机器人名称、模型与工作区，保存即写回 config.yaml。', '机器人 bot 名称 工作区'),
  mkCat('channels', '渠道', '控制飞书渠道与玄圭随听 N 对 N 对接码（文字与压缩录音自动归档知识库）。', '渠道 飞书 feishu 随听 对接码 录音 归档 ear 开关 心跳'),
  mkCat('scheduler', '定时巡检', '监控主动陪伴静默巡检与全部定时任务，支持启停与试跑。', '定时 巡检 主动陪伴 试跑'),
  mkCat('plugins', '插件服务', '探活 Magpie、VGR 等外部插件服务与在线内核插件。', '插件 服务 magpie vgr'),
  mkCat('storage', '存储', '查看 6 大核心数据目录、SQLite 数据库与三轨日志路径。', '存储 目录 channels memory logs'),
  mkCat('dev', '开发', '配置本机源码根目录与编辑器命令，保存即写回 config.yaml。', '开发 源码 编辑器 vscode'),
];
