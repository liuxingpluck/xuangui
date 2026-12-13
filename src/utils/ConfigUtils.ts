/**
 * 积木 AI `config.yaml` 统一解析、校验、无损写回、原子落盘与零 CPU 监听工具集（归属 `src/utils/`，v0.8.106）：
 * 1. 无损解析：解析 `providers` / `bots` / `channels` / `dev`，保留完整 `raw` 字典与版本号/监听主机读取；
 * 2. 校验与无损写回：严格校验 Bot / Dev / 通用设置补丁，基于 `yaml.parseDocument` AST 原地保留注释与密钥；
 * 3. 零 CPU 监听：`fs.watch(parentDir)` + 1200ms 防抖与 `mtime:size` 指纹比对；
 * 4. 上游调用方：由 `src/Resources.ts` 与 `src/ServeCore.ts` 调用，借助 `PathGuard.ts` 与 `RecordUtils.ts` 执行安全校验。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import versionInfo from '../../version.json' with { type: 'json' };
import * as yaml from 'yaml';
import type {
  BotConfig,
  BotConfigPatch,
  BotWebhookConfig,
  ConfigSnapshot,
  DevConfig,
  ProviderConfig,
  UpdateDevConfigInput,
  UpdateGeneralConfigInput,
} from '../types/Types.ts';
import * as pathGuard from './PathGuard.ts';
import * as recordUtils from './RecordUtils.ts';

//==========================================================
//  0. 模块常量与校验错误类型
//==========================================================

/** 合法 HTTP 监听主机字符串校验正则（拒绝空白字符、斜杠、查询符、锚点与空字节）。 */
const SAFE_LISTEN_HOST_RE = /^[^\s/?#\0]+$/u;

/** 机器人配置允许写回的局部更新键集合。 */
const UPDATABLE_PATCH_KEYS = [
  'name', 'model', 'workspace', 'systemPrompt', 'relayWorker', 'webhooks', 'feishuOpenIds',
  'parentBotId', 'sharedMemberBotIds', 'avatar',
];

/** 校验机器人头像路径或 URL 合法性（允许内置相对路径 ./avatars/...、/api/attachments/... 或 http(s)://）。 */
function sanitizeAvatarUrl(raw: string): string {
  const clean = raw.trim();
  if (clean.length === 0) return '';
  if (clean.length > 240 || /[\0<>"]/u.test(clean) || /^javascript:/iu.test(clean)) return '';
  return clean;
}

/** 校验三层层级树深度与无环性（depth 0=顶级通道Bot，1=好友个人，2=飞书群；最大允许 depth=2）。 */
function computeBotTreeDepth(
  byId: ReadonlyMap<string, { readonly parentBotId?: string }>,
  startId: string,
): { readonly depth: number; readonly hasCycle: boolean } {
  const seen = new Set<string>([startId]);
  let cur = byId.get(startId)?.parentBotId;
  let depth = 0;
  while (cur !== undefined && cur.length > 0) {
    if (seen.has(cur)) return { depth, hasCycle: true };
    seen.add(cur);
    depth += 1;
    if (depth > 4) return { depth, hasCycle: true };
    cur = byId.get(cur)?.parentBotId;
  }
  return { depth, hasCycle: false };
}

/** 合法飞书 OpenID / 群 ChatID 格式白名单正则。 */
const FEISHU_TARGET_ID_RE = /^[A-Za-z0-9_-]{3,96}$/u;

/** 外置中继节点在 YAML 中可能采用的兼容别名列表。 */
const RELAY_YAML_KEYS = ['relay_worker', 'relayWorker', 'external_worker', 'externalWorker'];

/** 磁盘变更防抖等待毫秒数（兼容编辑器分步/原子保存）。 */
const WATCH_DEBOUNCE_MS = 1200;

/** 携带明确 HTTP 状态码的业务校验错误类型。 */
export type StatusError = Error & {
  statusCode: number;  /** 业务错误对应的 HTTP 状态码（400/404 等） */
};

//==========================================================
//  1. 通用校验错误与配置无损解析（原 ConfigParser）
//==========================================================

/** 构造携带明确 HTTP 状态码（400/404）的业务校验错误对象。 */
export function 创建带状态码错误(input: {
  readonly statusCode: number;    /** HTTP 状态码 */
  readonly message: string;       /** 安全错误说明 */
}): StatusError {
  const err = new Error(input.message) as StatusError;
  err.statusCode = input.statusCode;
  return err;
}

/** 从原始 config.yaml 对象中提取 providers 供应商配置表。 */
export function parseProviders(rawProviders: unknown): Record<string, ProviderConfig> {
  if (!recordUtils.isPlainObject(rawProviders)) return {};
  const providers: Record<string, ProviderConfig> = {};
  for (const [rawId, entry] of Object.entries(rawProviders)) {
    const providerId = rawId.trim();
    if (
      providerId.length === 0
      || recordUtils.RESERVED_PROTO_KEYS.has(providerId)
      || !recordUtils.isPlainObject(entry)
    ) {
      continue;
    }
    const apiType = recordUtils.readStringField({ record: entry, keys: ['api'] }) || 'openai-completions';
    const rawProxy = recordUtils.readStringField({ record: entry, keys: ['proxy'] });
    const rawTimeout = entry.timeout_ms ?? entry.timeoutMs;
    let timeoutMs: number | undefined;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      timeoutMs = Math.floor(rawTimeout);
    }
    providers[providerId] = {
      id: providerId,
      api: apiType,
      baseUrl: recordUtils.readStringField({ record: entry, keys: ['base_url', 'baseUrl'] }),
      apiKey: recordUtils.readStringField({ record: entry, keys: ['api_key', 'apiKey'] }),
      models: recordUtils.readStringList(entry.models),
      proxy: rawProxy.length > 0 ? rawProxy : undefined,
      timeout_ms: timeoutMs,
    };
  }
  return providers;
}

/** 从单个机器人原始配置对象中提取可选 webhooks 回调列表。 */
function parseBotWebhooks(rawWebhooks: unknown): BotWebhookConfig[] | undefined {
  if (!Array.isArray(rawWebhooks)) return undefined;
  const list: BotWebhookConfig[] = [];
  for (const item of rawWebhooks) {
    if (!recordUtils.isPlainObject(item)) continue;
    const name = recordUtils.readStringField({ record: item, keys: ['name'] });
    const rawUrl = recordUtils.readStringField({ record: item, keys: ['url'] });
    if (name.length === 0 || rawUrl.length === 0) continue;
    const id = recordUtils.readStringField({ record: item, keys: ['id'] }) || `wh_${String(list.length + 1)}`;
    const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
    const proxy = recordUtils.readStringField({ record: item, keys: ['proxy', 'webhook_proxy'] });
    const token = recordUtils.readStringField({ record: item, keys: ['token', 'webhook_token'] });
    list.push({
      id, name, url: rawUrl, enabled,
      ...(proxy.length > 0 ? { proxy } : {}),
      ...(token.length > 0 ? { token } : {}),
    });
  }
  return list;
}

/** 从原始 config.yaml 对象中提取 bots 机器人配置数组（过滤无效项与非法飞书 ID）。 */
export function parseBots(rawBots: unknown): BotConfig[] {
  if (!Array.isArray(rawBots)) return [];
  const bots: BotConfig[] = [];
  for (const item of rawBots) {
    if (!recordUtils.isPlainObject(item)) continue;
    const botName = recordUtils.readStringField({ record: item, keys: ['name', 'id'] });
    if (botName.length === 0) continue;
    const fallbacks = recordUtils.readStringList(item.fallbackModels ?? item.fallback_models);
    const botId = recordUtils.readStringField({ record: item, keys: ['id'] }) || botName;
    const workspace = recordUtils.readStringField({ record: item, keys: ['workspace'] }) || 'default';
    const rawRelay = recordUtils.readStringField({
      record: item,
      keys: ['relayWorker', 'relay_worker', 'externalWorker', 'external_worker'],
    });
    const rawFeishuIds = recordUtils.readStringList(item.feishu_open_ids ?? item.feishuOpenIds);
    const cleanFeishuIds = [...new Set(rawFeishuIds.filter((id) => FEISHU_TARGET_ID_RE.test(id)))];
    const rawParent = recordUtils.readStringField({ record: item, keys: ['parent_bot_id', 'parentBotId'] });
    const parentBotId = rawParent.length > 0 && rawParent !== botId ? rawParent : undefined;
    const rawShared = recordUtils.readStringList(item.shared_member_bot_ids ?? item.sharedMemberBotIds);
    const cleanShared = [...new Set(rawShared.filter((id) => id.length > 0 && id !== botId))];
    const rawAvatar = sanitizeAvatarUrl(recordUtils.readStringField({ record: item, keys: ['avatar'] }));
    bots.push({
      id: botId,
      name: botName,
      model: recordUtils.readStringField({ record: item, keys: ['model'] }),
      fallbackModels: fallbacks.length > 0 ? fallbacks : undefined,
      systemPrompt: recordUtils.readStringField({ record: item, keys: ['systemPrompt', 'system_prompt'] }),
      workspace,
      relayWorker: rawRelay.length > 0 ? rawRelay : undefined,
      webhooks: parseBotWebhooks(item.webhooks),
      feishuOpenIds: cleanFeishuIds.length > 0 ? cleanFeishuIds : undefined,
      parentBotId,
      sharedMemberBotIds: cleanShared.length > 0 ? cleanShared : undefined,
      avatar: rawAvatar.length > 0 ? rawAvatar : undefined,
    });
  }
  const byId = new Map(bots.map((b) => [b.id, b]));
  return bots.map((bot) => {
    if (bot.parentBotId === undefined) return bot;
    if (!byId.has(bot.parentBotId)) return { ...bot, parentBotId: undefined };
    const info = computeBotTreeDepth(byId, bot.id);
    if (info.hasCycle || info.depth > 2) return { ...bot, parentBotId: undefined };
    return bot;
  });
}

/** 从原始 config.yaml 对象中提取 channels 渠道配置字典并过滤原型保留键。 */
export function parseChannels(rawChannels: unknown): Record<string, unknown> {
  if (!recordUtils.isPlainObject(rawChannels)) return {};
  const channels: Record<string, unknown> = {};
  for (const [rawName, rawVal] of Object.entries(rawChannels)) {
    const channelName = rawName.trim();
    if (channelName.length === 0 || recordUtils.RESERVED_PROTO_KEYS.has(channelName)) continue;
    channels[channelName] = rawVal;
  }
  return channels;
}

/** 从原始 config.yaml 对象中提取 dev 本地开发配置（含可选 editor_path 与 source_dir）。 */
export function parseDevConfig(rawDev: unknown): DevConfig {
  if (!recordUtils.isPlainObject(rawDev)) return { editorPath: '', sourceDir: '' };
  return {
    editorPath: recordUtils.readStringField({ record: rawDev, keys: ['editor_path', 'editorPath'] }),
    sourceDir: recordUtils.readStringField({ record: rawDev, keys: ['source_dir', 'sourceDir'] }),
  };
}

/** 将 YAML 文本无损解析为 ConfigSnapshot（保留 raw 全量键值，不丢弃任何未用字段）。 */
export function parseConfigYaml(yamlText: string): ConfigSnapshot {
  const parsed: unknown = yaml.parse(yamlText);
  const rawRecord = recordUtils.toPlainObject(parsed);
  return {
    providers: parseProviders(rawRecord.providers),
    bots: parseBots(rawRecord.bots),
    channels: parseChannels(rawRecord.channels),
    dev: parseDevConfig(rawRecord.dev),
    raw: rawRecord,
  };
}

/** 命令行与健康接口共用展示版本，Bun 打包时嵌入仓根 version.json。 */
export function readPackageVersion(): string {
  return process.env.JIMUBOTS_PKG_VERSION?.trim() || versionInfo.appVersion;
}

/** 从磁盘 config.yaml 安全读取可选 server.host 监听主机地址（缺失或非法时返回 undefined）。 */
export function readServerHostFromConfig(configPath: string): string | undefined {
  try {
    if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) return undefined;
    const rawRecord = recordUtils.toPlainObject(yaml.parse(fs.readFileSync(configPath, 'utf8')));
    const serverObj = recordUtils.toPlainObject(rawRecord.server);
    const rawHost = recordUtils.readStringField({ record: serverObj, keys: ['host'] });
    if (rawHost.length === 0 || !SAFE_LISTEN_HOST_RE.test(rawHost)) return undefined;
    return rawHost;
  } catch {
    return undefined;
  }
}

//==========================================================
//  2. Bot / Dev / 通用配置补丁校验与无损 YAML 写回
//==========================================================

/** 校验并去重机器人纳管的飞书 OpenID / 群 ChatID 列表（允许空数组清空绑定）。 */
export function validateFeishuOpenIdsList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) {
    throw 创建带状态码错误({ statusCode: 400, message: '参数 feishuOpenIds 必须为字符串数组' });
  }
  const cleanIds: string[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item: unknown = rawList[i];
    if (typeof item !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: `feishuOpenIds[${String(i)}] 必须为字符串` });
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (!FEISHU_TARGET_ID_RE.test(trimmed)) {
      throw 创建带状态码错误({ statusCode: 400, message: `非法飞书 OpenID / 群 ChatID 格式：${trimmed}` });
    }
    if (!cleanIds.includes(trimmed)) cleanIds.push(trimmed);
  }
  return cleanIds;
}

/** 校验并规整单个 Webhook 配置列表（name 非空、url 为合法 http/https 且补齐唯一 id）。 */
function validateWebhooksList(rawWebhooks: unknown): BotWebhookConfig[] {
  // 1. 校验外层数组并逐项验证 name 与 HTTP(S) URL 合法性
  if (!Array.isArray(rawWebhooks)) {
    throw 创建带状态码错误({ statusCode: 400, message: '参数 webhooks 必须为数组' });
  }
  const cleanList: BotWebhookConfig[] = [];
  for (let index = 0; index < rawWebhooks.length; index += 1) {
    const rawItem: unknown = rawWebhooks[index];
    if (!recordUtils.isPlainObject(rawItem)) {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}] 必须为对象` });
    }
    if (typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0) {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].name 不能为空` });
    }
    if (typeof rawItem.url !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].url 必须为字符串` });
    }
    const cleanUrl = rawItem.url.trim();
    const lowerUrl = cleanUrl.toLowerCase();
    if (!lowerUrl.startsWith('http://') && !lowerUrl.startsWith('https://')) {
      throw 创建带状态码错误({
        statusCode: 400,
        message: `webhooks[${String(index)}].url 必须以 http:// 或 https:// 开头`,
      });
    }
    let hostname = '';
    try {
      hostname = new URL(cleanUrl).hostname;
    } catch {
      // 非法 URL 保持空串，交由下方统一抛出 400 校验错误。
    }
    if (hostname.length === 0) {
      throw 创建带状态码错误({
        statusCode: 400,
        message: `webhooks[${String(index)}].url 不是合法的 HTTP(S) URL`,
      });
    }


    // 2. 校验可选 enabled/id 字段并补齐默认标识、代理与鉴权令牌
    if (rawItem.enabled !== undefined && typeof rawItem.enabled !== 'boolean') {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].enabled 必须为布尔值` });
    }
    if (rawItem.id !== undefined && typeof rawItem.id !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].id 必须为字符串` });
    }
    const enabled = rawItem.enabled !== undefined ? rawItem.enabled : true;
    const rawIdText = typeof rawItem.id === 'string' ? rawItem.id.trim() : '';
    const cleanId = rawIdText.length > 0 ? rawIdText : `wh_${recordUtils.generateId20()}`;
    const proxy = recordUtils.readStringField({ record: rawItem, keys: ['proxy'] });
    const token = recordUtils.readStringField({ record: rawItem, keys: ['token'] });
    cleanList.push({
      id: cleanId, name: rawItem.name.trim(), url: cleanUrl, enabled,
      ...(proxy.length > 0 ? { proxy } : {}),
      ...(token.length > 0 ? { token } : {}),
    });
  }
  return cleanList;
}

/** 校验并规整 Bot 局部更新补丁，返回合并后的新 BotConfig 与规范化补丁对象。 */
export function 校验与规整Bot补丁(input: {
  readonly existingBot: BotConfig;             /** 更新前的机器人配置基准 */
  readonly patch: unknown;                     /** 待校验局部更新补丁 */
  readonly allBots?: readonly BotConfig[];     /** 可选全量机器人列表（用于单层父子关系校验） */
}): {
  readonly nextBot: BotConfig;                 /** 更新后的完整机器人配置 */
  readonly normalizedPatch: BotConfigPatch;    /** 规范化后的局部补丁 */
} {
  // 1. 校验补丁对象合法性及基础字段（name / model / workspace）
  if (!recordUtils.isPlainObject(input.patch)) {
    throw 创建带状态码错误({ statusCode: 400, message: '更新机器人配置 patch 必须为对象' });
  }
  const rawPatch = input.patch;
  if (!UPDATABLE_PATCH_KEYS.some((key) => rawPatch[key] !== undefined)) {
    throw 创建带状态码错误({ statusCode: 400, message: '至少需要提供一个可更新的机器人配置字段' });
  }
  const prev = input.existingBot;
  let nextName = prev.name;
  let patchName: string | undefined;
  if (rawPatch.name !== undefined) {
    if (typeof rawPatch.name !== 'string' || rawPatch.name.trim().length === 0) {
      throw 创建带状态码错误({ statusCode: 400, message: '机器人 name 不能为空' });
    }
    nextName = rawPatch.name.trim();
    patchName = nextName;
  }

  let nextModel = prev.model;
  let patchModel: string | undefined;
  if (rawPatch.model !== undefined) {
    if (typeof rawPatch.model !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 model 必须为字符串' });
    }
    nextModel = rawPatch.model.trim();
    patchModel = nextModel;
  }

  let nextWorkspace = prev.workspace;
  let patchWorkspace: string | undefined;
  if (rawPatch.workspace !== undefined) {
    if (typeof rawPatch.workspace !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 workspace 必须为字符串' });
    }
    const cleanWs = rawPatch.workspace.trim();
    const badWsName = !pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanWs) || pathGuard.RESERVED_DEVICE_RE.test(cleanWs);
    if (cleanWs.length > 0 && badWsName) {
      throw 创建带状态码错误({ statusCode: 400, message: `非法工作区名称（仅允许 1-48 位字母/数字/_/-）：${cleanWs}` });
    }
    nextWorkspace = cleanWs.length > 0 ? cleanWs : 'default';
    patchWorkspace = nextWorkspace;
  }


  // 2. 校验提示词、外置中继节点、Webhook 与飞书纳管清单并汇总返回
  let nextSystemPrompt = prev.systemPrompt;
  let patchSystemPrompt: string | undefined;
  if (rawPatch.systemPrompt !== undefined) {
    if (typeof rawPatch.systemPrompt !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 systemPrompt 必须为字符串' });
    }
    nextSystemPrompt = rawPatch.systemPrompt;
    patchSystemPrompt = nextSystemPrompt;
  }

  let nextRelayWorker = prev.relayWorker;
  let patchRelayWorker: string | undefined;
  if (rawPatch.relayWorker !== undefined) {
    if (typeof rawPatch.relayWorker !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 relayWorker 必须为字符串' });
    }
    const cleanRelay = rawPatch.relayWorker.trim();
    nextRelayWorker = cleanRelay.length > 0 ? cleanRelay : undefined;
    patchRelayWorker = cleanRelay;
  }

  let nextWebhooks = prev.webhooks;
  let patchWebhooks: readonly BotWebhookConfig[] | undefined;
  if (rawPatch.webhooks !== undefined) {
    const validatedHooks = validateWebhooksList(rawPatch.webhooks);
    nextWebhooks = validatedHooks;
    patchWebhooks = validatedHooks;
  }

  let nextFeishuOpenIds = prev.feishuOpenIds;
  let patchFeishuOpenIds: readonly string[] | undefined;
  if (rawPatch.feishuOpenIds !== undefined) {
    const validatedIds = validateFeishuOpenIdsList(rawPatch.feishuOpenIds);
    nextFeishuOpenIds = validatedIds.length > 0 ? validatedIds : undefined;
    patchFeishuOpenIds = validatedIds;
  }

  let nextParentBotId = prev.parentBotId;
  let patchParentBotId: string | undefined;
  if (rawPatch.parentBotId !== undefined) {
    if (typeof rawPatch.parentBotId !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 parentBotId 必须为字符串' });
    }
    const cleanParent = rawPatch.parentBotId.trim();
    if (cleanParent === prev.id) {
      throw 创建带状态码错误({ statusCode: 400, message: '机器人不能将自身设为上级节点' });
    }
    if (cleanParent.length > 0 && input.allBots !== undefined) {
      const targetParent = input.allBots.find((b) => b.id === cleanParent);
      if (targetParent === undefined) {
        throw 创建带状态码错误({ statusCode: 404, message: `指定的上级机器人不存在：${cleanParent}` });
      }
      const simMap = new Map<string, { readonly parentBotId?: string }>();
      for (const b of input.allBots) {
        const nextPid = b.id === prev.id ? cleanParent : b.parentBotId;
        simMap.set(b.id, { parentBotId: nextPid });
      }
      const treeInfos = [...simMap.keys()].map((nodeId) => computeBotTreeDepth(simMap, nodeId));
      if (treeInfos.some((info) => info.hasCycle)) {
        throw 创建带状态码错误({ statusCode: 400, message: '父子层级存在循环引用，已拒绝保存' });
      }
      if (treeInfos.some((info) => info.depth > 2)) {
        throw 创建带状态码错误({ statusCode: 400, message: '层级最多支持三层（通道主 Bot → 好友个人 → 飞书群）' });
      }
    }
    nextParentBotId = cleanParent.length > 0 ? cleanParent : undefined;
    patchParentBotId = cleanParent;
  }

  let nextSharedMembers = prev.sharedMemberBotIds;
  let patchSharedMembers: readonly string[] | undefined;
  if (rawPatch.sharedMemberBotIds !== undefined) {
    if (!Array.isArray(rawPatch.sharedMemberBotIds)) {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 sharedMemberBotIds 必须为数组' });
    }
    const cleanShared = [
      ...new Set(
        rawPatch.sharedMemberBotIds
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => v.length > 0 && v !== prev.id),
      ),
    ];
    nextSharedMembers = cleanShared.length > 0 ? cleanShared : undefined;
    patchSharedMembers = cleanShared;
  }

  let nextAvatar = prev.avatar;
  let patchAvatar: string | undefined;
  if (rawPatch.avatar !== undefined) {
    if (typeof rawPatch.avatar !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 avatar 必须为字符串' });
    }
    const rawAv = rawPatch.avatar.trim();
    const safeAv = sanitizeAvatarUrl(rawAv);
    if (rawAv.length > 0 && safeAv.length === 0) {
      throw 创建带状态码错误({ statusCode: 400, message: '非法的机器人头像路径或 URL' });
    }
    nextAvatar = safeAv.length > 0 ? safeAv : undefined;
    patchAvatar = safeAv;
  }

  return {
    nextBot: {
      id: prev.id, name: nextName, model: nextModel, fallbackModels: prev.fallbackModels,
      systemPrompt: nextSystemPrompt, workspace: nextWorkspace, relayWorker: nextRelayWorker,
      webhooks: nextWebhooks, feishuOpenIds: nextFeishuOpenIds, parentBotId: nextParentBotId,
      sharedMemberBotIds: nextSharedMembers, avatar: nextAvatar,
    },
    normalizedPatch: {
      name: patchName, model: patchModel, workspace: patchWorkspace, systemPrompt: patchSystemPrompt,
      relayWorker: patchRelayWorker, webhooks: patchWebhooks, feishuOpenIds: patchFeishuOpenIds,
      parentBotId: patchParentBotId, sharedMemberBotIds: patchSharedMembers, avatar: patchAvatar,
    },
  };
}

/** 在 YAMLMap 中原地更新标量字段（保留原行内注释与其余键值对）；若键不存在则新增节点。 */
function setScalarPreserveComment(input: {
  readonly doc: yaml.Document;    /** YAML 文档 AST */
  readonly map: yaml.YAMLMap;     /** 目标映射节点 */
  readonly key: string;           /** 字段键名 */
  readonly value: string;         /** 新字符串值 */
}): void {
  // 1. 优先命中已有键名原地更新标量值（多行文本自动切 BLOCK_LITERAL）
  const hasNewline = input.value.includes('\n');
  for (const pair of input.map.items) {
    if (!yaml.isScalar(pair.key) || pair.key.value !== input.key) continue;
    if (!yaml.isScalar(pair.value)) {
      const replacement = input.doc.createNode(input.value);
      if (yaml.isScalar(replacement) && hasNewline) replacement.type = yaml.Scalar.BLOCK_LITERAL;
      pair.value = replacement;
      return;
    }
    pair.value.value = input.value;
    if (hasNewline) {
      pair.value.type = yaml.Scalar.BLOCK_LITERAL;
    } else if (pair.value.type === yaml.Scalar.BLOCK_LITERAL) {
      pair.value.type = yaml.Scalar.PLAIN;
    }
    return;
  }


  // 2. 键不存在时创建新标量节点追加写入
  const node = input.doc.createNode(input.value);
  if (yaml.isScalar(node) && hasNewline) node.type = yaml.Scalar.BLOCK_LITERAL;
  input.map.set(input.key, node);
}

/** 原地替换 YAMLMap 中某键对应的复杂节点（保留原有注释与键序），不存在则新增。 */
function setNodePreservePair(map: yaml.YAMLMap, key: string, node: yaml.Node): void {
  for (const pair of map.items) {
    if (yaml.isScalar(pair.key) && pair.key.value === key) {
      pair.value = node;
      return;
    }
  }
  map.set(key, node);
}

/** 使用 yaml.parseDocument 无损定位目标机器人节点并写回局部字段，完整保留注释、密钥与其他段落。 */
export function 无损写回BotYaml(input: {
  readonly yamlText: string;         /** 原始 config.yaml 文本 */
  readonly targetBotId: string;      /** 目标机器人 ID */
  readonly nextBot: BotConfig;       /** 更新后的完整机器人配置 */
  readonly patch: BotConfigPatch;    /** 本次局部更新补丁 */
}): string {
  // 1. 解析 YAML AST 并按 id / name 定位目标机器人节点
  const doc = yaml.parseDocument(input.yamlText);
  const botsNode = doc.get('bots', true);
  if (!yaml.isSeq(botsNode)) {
    throw 创建带状态码错误({ statusCode: 404, message: `config.yaml 缺少 bots 配置，找不到机器人：${input.targetBotId}` });
  }
  let targetMap: yaml.YAMLMap | undefined;
  for (const item of botsNode.items) {
    if (!yaml.isMap(item)) continue;
    const rawId = item.get('id');
    const rawName = item.get('name');
    let itemId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : '';
    if (itemId.length === 0 && typeof rawName === 'string' && rawName.trim().length > 0) itemId = rawName.trim();
    if (itemId === input.targetBotId) {
      targetMap = item;
      break;
    }
  }
  if (targetMap === undefined) {
    throw 创建带状态码错误({ statusCode: 404, message: `config.yaml 中找不到机器人：${input.targetBotId}` });
  }


  // 2. 逐项无损回写基础标量字段（保留原键名风格与行内注释）
  const patch = input.patch;
  if (patch.name !== undefined) {
    setScalarPreserveComment({ doc, map: targetMap, key: 'name', value: input.nextBot.name });
  }
  if (patch.model !== undefined) {
    setScalarPreserveComment({ doc, map: targetMap, key: 'model', value: input.nextBot.model });
  }
  if (patch.workspace !== undefined) {
    setScalarPreserveComment({ doc, map: targetMap, key: 'workspace', value: input.nextBot.workspace });
  }
  if (patch.systemPrompt !== undefined) {
    let promptKey = 'system_prompt';
    if (targetMap.has('systemPrompt') && !targetMap.has('system_prompt')) promptKey = 'systemPrompt';
    setScalarPreserveComment({ doc, map: targetMap, key: promptKey, value: input.nextBot.systemPrompt });
  }


  // 3. 回写外置中继节点、Webhook 回调清单与飞书纳管 ID 列表
  if (patch.relayWorker === '') {
    for (const candidateKey of RELAY_YAML_KEYS) targetMap.delete(candidateKey);
  } else if (patch.relayWorker !== undefined) {
    const existingRelayKey = RELAY_YAML_KEYS.find((k) => targetMap.has(k)) ?? '';
    const targetKey = existingRelayKey.length > 0 ? existingRelayKey : 'relay_worker';
    setScalarPreserveComment({ doc, map: targetMap, key: targetKey, value: patch.relayWorker });
  }
  if (patch.webhooks !== undefined) {
    const plainHooks = patch.webhooks.map((hook) => ({
      id: hook.id, name: hook.name, url: hook.url, enabled: hook.enabled,
      ...(hook.proxy ? { proxy: hook.proxy } : {}),
      ...(hook.token ? { token: hook.token } : {}),
    }));
    setNodePreservePair(targetMap, 'webhooks', doc.createNode(plainHooks));
  }
  if (patch.feishuOpenIds !== undefined) {
    targetMap.delete('feishuOpenIds');
    if (patch.feishuOpenIds.length === 0) {
      targetMap.delete('feishu_open_ids');
    } else {
      setNodePreservePair(targetMap, 'feishu_open_ids', doc.createNode([...patch.feishuOpenIds]));
    }
  }
  if (patch.parentBotId !== undefined) {
    targetMap.delete('parentBotId');
    if (patch.parentBotId.length === 0) {
      targetMap.delete('parent_bot_id');
    } else {
      setScalarPreserveComment({ doc, map: targetMap, key: 'parent_bot_id', value: patch.parentBotId });
    }
  }
  if (patch.sharedMemberBotIds !== undefined) {
    targetMap.delete('sharedMemberBotIds');
    if (patch.sharedMemberBotIds.length === 0) {
      targetMap.delete('shared_member_bot_ids');
    } else {
      setNodePreservePair(targetMap, 'shared_member_bot_ids', doc.createNode([...patch.sharedMemberBotIds]));
    }
  }
  if (patch.avatar !== undefined) {
    if (patch.avatar.length === 0) targetMap.delete('avatar');
    else setScalarPreserveComment({ doc, map: targetMap, key: 'avatar', value: patch.avatar });
  }
  return doc.toString();
}

/** 通过同目录临时文件 + `renameSync` 原子写盘（防止进程中断造成半截损坏的 `config.yaml`）。 */
export function 原子写入文件(input: {
  readonly filePath: string;    /** 目标磁盘文件路径 */
  readonly content: string;     /** 待写入文本内容 */
}): void {
  const dirPath = path.dirname(input.filePath);
  fs.mkdirSync(dirPath, { recursive: true });
  const tempFileName = `.tmp-jimu-${String(process.pid)}-${String(Date.now())}-${path.basename(input.filePath)}`;
  const tempPath = path.join(dirPath, tempFileName);
  try {
    fs.writeFileSync(tempPath, input.content, 'utf8');
    fs.renameSync(tempPath, input.filePath);
  } catch (err) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 忽略清理临时文件时的二次错误。
    }
    throw err;
  }
}

/** 纯内存测试模式下无磁盘 config.yaml 时，同步更新 ConfigSnapshot 副本中的 bots 与 raw.bots。 */
export function 内存更新配置快照(input: {
  readonly config: ConfigSnapshot;    /** 当前配置快照 */
  readonly botId: string;             /** 目标机器人 ID */
  readonly nextBot: BotConfig;        /** 更新后机器人配置 */
}): ConfigSnapshot {
  const nextBots = input.config.bots.map((bot) => (bot.id === input.botId ? input.nextBot : bot));
  const nextRaw = { ...input.config.raw };
  if (Array.isArray(input.config.raw.bots)) {
    nextRaw.bots = input.config.raw.bots.map((rawItem: unknown) => {
      if (!recordUtils.isPlainObject(rawItem)) return rawItem;
      const itemId = recordUtils.readStringField({ record: rawItem, keys: ['id', 'name'] });
      if (itemId !== input.botId) return rawItem;
      const updatedRaw: Record<string, unknown> = {
        ...rawItem,
        id: input.nextBot.id, name: input.nextBot.name, model: input.nextBot.model,
        workspace: input.nextBot.workspace, system_prompt: input.nextBot.systemPrompt,
      };
      if (input.nextBot.relayWorker !== undefined && input.nextBot.relayWorker.length > 0) {
        updatedRaw.relay_worker = input.nextBot.relayWorker;
      } else {
        delete updatedRaw.relay_worker;
        delete updatedRaw.relayWorker;
      }
      if (input.nextBot.webhooks !== undefined) {
        updatedRaw.webhooks = input.nextBot.webhooks.map((hook) => ({ ...hook }));
      }
      delete updatedRaw.feishuOpenIds;
      if (input.nextBot.feishuOpenIds !== undefined && input.nextBot.feishuOpenIds.length > 0) {
        updatedRaw.feishu_open_ids = [...input.nextBot.feishuOpenIds];
      } else {
        delete updatedRaw.feishu_open_ids;
      }
      delete updatedRaw.parentBotId;
      if (input.nextBot.parentBotId !== undefined && input.nextBot.parentBotId.length > 0) {
        updatedRaw.parent_bot_id = input.nextBot.parentBotId;
      } else {
        delete updatedRaw.parent_bot_id;
      }
      delete updatedRaw.sharedMemberBotIds;
      if (input.nextBot.sharedMemberBotIds !== undefined && input.nextBot.sharedMemberBotIds.length > 0) {
        updatedRaw.shared_member_bot_ids = [...input.nextBot.sharedMemberBotIds];
      } else {
        delete updatedRaw.shared_member_bot_ids;
      }
      if (input.nextBot.avatar !== undefined && input.nextBot.avatar.length > 0) {
        updatedRaw.avatar = input.nextBot.avatar;
      } else {
        delete updatedRaw.avatar;
      }
      return updatedRaw;
    });
  }
  return {
    providers: input.config.providers, bots: nextBots, channels: input.config.channels,
    dev: input.config.dev, raw: nextRaw,
  };
}

/** 校验并规整本地开发配置更新入参（sourceDir 与 editorPath 至少提供一项）。 */
export function 校验与规整Dev配置(params: {
  readonly existingDev?: DevConfig;    /** 当前开发配置 */
  readonly input: unknown;             /** 局部更新请求对象 */
}): {
  readonly nextDev: DevConfig;              /** 规整后的完整开发配置 */
  readonly patch: UpdateDevConfigInput;     /** 规整后的局部补丁 */
} {
  if (!recordUtils.isPlainObject(params.input)) {
    throw 创建带状态码错误({ statusCode: 400, message: '更新开发配置参数必须为对象' });
  }
  const raw = params.input;
  const hasSource = raw.sourceDir !== undefined;
  const hasEditor = raw.editorPath !== undefined;
  if (!hasSource && !hasEditor) {
    throw 创建带状态码错误({ statusCode: 400, message: '至少需要提供 sourceDir 或 editorPath' });
  }
  let nextSource = params.existingDev !== undefined ? params.existingDev.sourceDir : '';
  let nextEditor = params.existingDev !== undefined ? params.existingDev.editorPath : '';
  let patchSource: string | undefined;
  if (hasSource) {
    if (typeof raw.sourceDir !== 'string' || raw.sourceDir.includes('\0')) {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 sourceDir 必须为合法字符串' });
    }
    nextSource = raw.sourceDir.trim();
    patchSource = nextSource;
  }
  let patchEditor: string | undefined;
  if (hasEditor) {
    if (typeof raw.editorPath !== 'string' || raw.editorPath.includes('\0')) {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 editorPath 必须为合法字符串' });
    }
    nextEditor = raw.editorPath.trim();
    patchEditor = nextEditor;
  }
  return {
    nextDev: { editorPath: nextEditor, sourceDir: nextSource },
    patch: { sourceDir: patchSource, editorPath: patchEditor },
  };
}

/** 使用 yaml.parseDocument 无损定位或创建 dev 节点并写回 source_dir / editor_path。 */
export function 无损写回DevYaml(input: {
  readonly yamlText: string;               /** 原始 config.yaml 文本 */
  readonly patch: UpdateDevConfigInput;    /** 开发配置补丁 */
}): string {
  const doc = yaml.parseDocument(input.yamlText);
  let devNode = doc.get('dev', true);
  if (!yaml.isMap(devNode)) {
    doc.set('dev', doc.createNode({}));
    devNode = doc.get('dev', true);
  }
  if (!yaml.isMap(devNode)) return doc.toString();
  if (input.patch.sourceDir !== undefined) {
    let sourceKey = 'source_dir';
    if (devNode.has('sourceDir') && !devNode.has('source_dir')) sourceKey = 'sourceDir';
    setScalarPreserveComment({ doc, map: devNode, key: sourceKey, value: input.patch.sourceDir });
  }
  if (input.patch.editorPath !== undefined) {
    let editorKey = 'editor_path';
    if (devNode.has('editorPath') && !devNode.has('editor_path')) editorKey = 'editorPath';
    setScalarPreserveComment({ doc, map: devNode, key: editorKey, value: input.patch.editorPath });
  }
  return doc.toString();
}

/** 纯内存测试模式下无磁盘 config.yaml 时，同步更新 ConfigSnapshot 副本中的 dev 与 raw.dev。 */
export function 内存更新Dev配置快照(input: {
  readonly config: ConfigSnapshot;         /** 当前配置快照 */
  readonly nextDev: DevConfig;             /** 更新后的开发配置 */
  readonly patch: UpdateDevConfigInput;    /** 开发配置补丁 */
}): ConfigSnapshot {
  const nextRaw = { ...input.config.raw };
  const devRaw = { ...recordUtils.toPlainObject(nextRaw.dev) };
  if (input.patch.sourceDir !== undefined) devRaw.source_dir = input.nextDev.sourceDir;
  if (input.patch.editorPath !== undefined) devRaw.editor_path = input.nextDev.editorPath;
  nextRaw.dev = devRaw;
  return {
    providers: input.config.providers, bots: input.config.bots,
    channels: input.config.channels, dev: input.nextDev, raw: nextRaw,
  };
}

//==========================================================
//  3. 零 CPU 磁盘监听与通用设置补丁写回（原 ConfigSyncHelper）
//==========================================================

/** 读取目标文件当前修改时间与字节大小指纹（失败返回空串）。 */
export function readFileFingerprint(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${String(Math.trunc(st.mtimeMs))}:${String(st.size)}`;
  } catch {
    return '';
  }
}

/** 启动零 CPU 占用的 config.yaml 外部变更监听器（由操作系统内核事件唤醒）。 */
export function startConfigFileWatcher(input: {
  readonly configPath: string;              /** 目标配置文件路径 */
  readonly shouldIgnore: () => boolean;     /** 自写忽略判定回调 */
  readonly onExternalChange: () => void;    /** 外部变更回调 */
}): {
  readonly stop: () => void;               /** 停止监听句柄 */
  readonly syncFingerprint: () => void;    /** 手动刷新指纹句柄 */
} {
  // 1. 初始化目标目录路径、初始文件指纹与防抖热重载检查函数
  const parentDir = path.dirname(input.configPath);
  const targetName = path.basename(input.configPath).toLowerCase();
  let lastFingerprint = readFileFingerprint(input.configPath);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: fs.FSWatcher | undefined;

  const triggerReloadCheck = (): void => {
    debounceTimer = undefined;
    if (input.shouldIgnore()) {
      lastFingerprint = readFileFingerprint(input.configPath);
      return;
    }
    const nextFingerprint = readFileFingerprint(input.configPath);
    if (nextFingerprint.length === 0 || nextFingerprint === lastFingerprint) return;
    lastFingerprint = nextFingerprint;
    try {
      input.onExternalChange();
    } catch (err) {
      console.warn(`[resources] 监听到 config.yaml 外部变更但解析失败，保持旧配置生效：${recordUtils.getErrorMessage(err)}`);
    }
  };


  // 2. 挂载操作系统内核目录监听器并配置防抖回调与错误兜底
  try {
    if (fs.existsSync(parentDir)) {
      watcher = fs.watch(parentDir, { persistent: false }, (_eventType, rawName) => {
        if (typeof rawName === 'string' && rawName.length > 0) {
          if (path.basename(rawName).toLowerCase() !== targetName) return;
        }
        if (debounceTimer !== undefined) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(triggerReloadCheck, WATCH_DEBOUNCE_MS);
        if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
      });
      watcher.on('error', () => {
        // 静默兜底：防止极少数虚拟文件系统异常导致主进程崩溃。
      });
    }
  } catch {
    watcher = undefined;
  }


  // 3. 返回指纹同步与停机关闭监听句柄
  return {
    syncFingerprint(): void {
      lastFingerprint = readFileFingerprint(input.configPath);
    },
    stop(): void {
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      if (watcher !== undefined) {
        try { watcher.close(); } catch { /* 忽略重复关闭 */ }
        watcher = undefined;
      }
    },
  };
}

/** 校验并规整通用设置补丁（全局默认模型、飞书总开关与飞书心跳秒数）。 */
export function validateGeneralSettingsPatch(rawInput: unknown): UpdateGeneralConfigInput {
  if (!recordUtils.isPlainObject(rawInput)) {
    throw 创建带状态码错误({ statusCode: 400, message: '通用设置补丁必须为对象' });
  }
  const hasDefaultModel = rawInput.defaultModel !== undefined;
  const hasFeishuEnabled = rawInput.feishuEnabled !== undefined;
  const hasFeishuPing = rawInput.feishuPingTimeoutSec !== undefined;
  const hasVoiceDefaultBot = rawInput.voiceDefaultBot !== undefined;
  if (!hasDefaultModel && !hasFeishuEnabled && !hasFeishuPing && !hasVoiceDefaultBot) {
    throw 创建带状态码错误({ statusCode: 400, message: '至少提供一个需要修改的设置项' });
  }
  let defaultModel: string | undefined;
  if (hasDefaultModel) {
    if (typeof rawInput.defaultModel !== 'string' || rawInput.defaultModel.includes('\0')) {
      throw 创建带状态码错误({ statusCode: 400, message: 'defaultModel 必须为合法字符串' });
    }
    defaultModel = rawInput.defaultModel.trim();
  }
  let feishuEnabled: boolean | undefined;
  if (hasFeishuEnabled) {
    if (typeof rawInput.feishuEnabled !== 'boolean') {
      throw 创建带状态码错误({ statusCode: 400, message: 'feishuEnabled 必须为布尔值' });
    }
    feishuEnabled = rawInput.feishuEnabled;
  }
  let feishuPingTimeoutSec: number | undefined;
  if (hasFeishuPing) {
    const num = Number(rawInput.feishuPingTimeoutSec);
    if (!Number.isInteger(num) || num < 3 || num > 120) {
      throw 创建带状态码错误({ statusCode: 400, message: 'feishuPingTimeoutSec 必须为 3~120 之间的整数' });
    }
    feishuPingTimeoutSec = num;
  }
  let voiceDefaultBot: string | undefined;
  if (hasVoiceDefaultBot) {
    if (typeof rawInput.voiceDefaultBot !== 'string' || rawInput.voiceDefaultBot.includes('\0')) {
      throw 创建带状态码错误({ statusCode: 400, message: 'voiceDefaultBot 必须为合法字符串' });
    }
    voiceDefaultBot = rawInput.voiceDefaultBot.trim();
  }
  return { defaultModel, feishuEnabled, feishuPingTimeoutSec, voiceDefaultBot };
}

/** 使用 yaml.parseDocument 无损写回通用配置字段（保留注释与密钥）。 */
export function patchGeneralConfigYaml(input: {
  readonly yamlText: string;                   /** 原始 YAML 文本 */
  readonly patch: UpdateGeneralConfigInput;    /** 通用设置补丁 */
}): string {
  const doc = yaml.parseDocument(input.yamlText);
  if (!yaml.isMap(doc.contents)) doc.set('default_model', input.patch.defaultModel ?? '');
  if (!yaml.isMap(doc.contents)) return doc.toString();
  if (input.patch.defaultModel !== undefined) {
    const key = doc.has('defaultModel') && !doc.has('default_model') ? 'defaultModel' : 'default_model';
    doc.set(key, input.patch.defaultModel);
  }
  if (input.patch.feishuEnabled !== undefined) {
    doc.setIn(['channels', 'feishu', 'enabled'], input.patch.feishuEnabled);
  }
  if (input.patch.feishuPingTimeoutSec !== undefined) {
    doc.setIn(['channels', 'feishu', 'ping_timeout_sec'], input.patch.feishuPingTimeoutSec);
  }
  if (input.patch.voiceDefaultBot !== undefined) {
    doc.delete('voiceDefaultBot');
    if (input.patch.voiceDefaultBot.length === 0) doc.delete('voice_default_bot');
    else doc.set('voice_default_bot', input.patch.voiceDefaultBot);
  }
  return doc.toString();
}

/** 纯内存模式下更新 ConfigSnapshot 副本中的通用配置字段。 */
export function applyGeneralConfigInMemory(input: {
  readonly config: ConfigSnapshot;             /** 当前配置快照 */
  readonly patch: UpdateGeneralConfigInput;    /** 通用设置补丁 */
}): ConfigSnapshot {
  const nextRaw = { ...input.config.raw };
  if (input.patch.defaultModel !== undefined) nextRaw.default_model = input.patch.defaultModel;
  if (input.patch.voiceDefaultBot !== undefined) {
    if (input.patch.voiceDefaultBot.length === 0) delete nextRaw.voice_default_bot;
    else nextRaw.voice_default_bot = input.patch.voiceDefaultBot;
  }
  if (input.patch.feishuEnabled !== undefined || input.patch.feishuPingTimeoutSec !== undefined) {
    const chObj = { ...recordUtils.toPlainObject(nextRaw.channels) };
    const fsObj = { ...recordUtils.toPlainObject(chObj.feishu) };
    if (input.patch.feishuEnabled !== undefined) fsObj.enabled = input.patch.feishuEnabled;
    if (input.patch.feishuPingTimeoutSec !== undefined) fsObj.ping_timeout_sec = input.patch.feishuPingTimeoutSec;
    chObj.feishu = fsObj;
    nextRaw.channels = chObj;
  }
  return {
    providers: input.config.providers,
    bots: input.config.bots,
    channels: recordUtils.toPlainObject(nextRaw.channels),
    dev: input.config.dev,
    raw: nextRaw,
  };
}

/** 按优先级统一解析目标机器人、默认工作区、生效模型与外置中继工作节点。 */
export function resolveBotAndModelFromSnapshot(params: {
  readonly config: ConfigSnapshot;                                                                      /** 当前配置快照 */
  readonly input: import('../types/Types.ts').ResolveBotAndModelInput;                                  /** 解析入参 */
  readonly pickBot: (botId?: string) => BotConfig | undefined;                                          /** 定位机器人回调 */
  readonly resolveModel: (m: string) => import('../types/Types.ts').ResolvedModelTarget | undefined;    /** 模型解析回调 */
}): import('../types/Types.ts').ResolvedBotAndModel {
  // 1. 按 explicitBotId > fallbackBotId > 系统首个默认 Bot 顺序定位目标机器人
  const { config, input, pickBot, resolveModel } = params;
  const explicitBotId = typeof input.botId === 'string' ? input.botId.trim() : '';
  const fallbackBotId = typeof input.fallbackBotId === 'string' ? input.fallbackBotId.trim() : '';
  let pickedBot: BotConfig | undefined;
  if (explicitBotId.length > 0) {
    pickedBot = pickBot(explicitBotId);
    if (pickedBot === undefined && input.strictBot === true) {
      throw 创建带状态码错误({ statusCode: 404, message: `指定的机器人不存在：${explicitBotId}` });
    }
  } else if (fallbackBotId.length > 0) {
    pickedBot = pickBot(fallbackBotId);
    if (pickedBot === undefined) console.warn(`[resources] 兜底机器人 ${fallbackBotId} 不存在，将回退系统默认 Bot`);
  }
  if (explicitBotId.length === 0 && pickedBot === undefined) pickedBot = pickBot(undefined);


  // 2. 按显式覆盖 > 机器人默认 > 全局 default_model > 外置中继兜底 推导生效模型与工作节点
  const matched = pickedBot !== undefined;
  const botId = pickedBot?.id ?? 'default';
  const botName = pickedBot?.name ?? '默认助手';
  const workspace = pickedBot?.workspace ?? 'default';
  let relayWorker = pickedBot?.relayWorker ?? '';
  let activeModel = pickedBot?.model ?? '';
  if (typeof input.model === 'string' && input.model.trim().length > 0) activeModel = input.model.trim();
  if (activeModel.length === 0) {
    activeModel = recordUtils.readStringField({ record: config.raw, keys: ['default_model', 'defaultModel'] });
  }
  if (activeModel.length === 0 && relayWorker.length > 0) activeModel = 'relay/external';
  if (activeModel.length === 0 && input.allowEmptyModel !== true) {
    throw 创建带状态码错误({ statusCode: 400, message: '未指定模型且机器人配置缺少 model 字段' });
  }
  const resolvedTarget = resolveModel(activeModel);
  if (resolvedTarget !== undefined && resolvedTarget.provider.api === 'external-relay') {
    relayWorker = resolvedTarget.modelId;
  } else if (resolvedTarget !== undefined && typeof input.model === 'string' && input.model.trim().length > 0) {
    relayWorker = '';
  }
  return { botId, botName, workspace, model: activeModel, relayWorker, matched };
}
