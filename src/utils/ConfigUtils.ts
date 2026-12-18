/**
 * 积木 AI `config.yaml` 统一解析、校验、无损写回、原子落盘与零 CPU 监听工具集（归属 `src/utils/`）：
 * 1. 无损解析：解析 `providers` / `bots` / `channels` / `dev`，保留完整 `raw` 字典与版本号读取；
 * 2. 校验与无损写回：严格校验 Bot / Dev / 通用设置补丁，基于 `yaml.parseDocument` AST 原地保留注释与密钥；
 * 3. 零 CPU 监听：`fs.watch(parentDir)` + 1200ms 防抖与 `mtime:size` 指纹比对。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import versionInfo from '../../version.json' with { type: 'json' };
import type {
  BotConfig, BotConfigPatch, BotWebhookConfig, ConfigSnapshot, DevConfig, ProviderConfig,
  ResolveBotAndModelInput, ResolvedBotAndModel, ResolvedModelTarget, UpdateDevConfigInput, UpdateGeneralConfigInput,
} from '../types/Types.ts';
import * as pathGuard from './PathGuard.ts';
import * as recordUtils from './RecordUtils.ts';


// ======================================= 0. 模块常量与校验错误类型 =======================================

/** 机器人配置允许写回的局部更新键集合与校验常量。 */
const UPDATABLE_PATCH_KEYS = [
  'name', 'model', 'workspace', 'systemPrompt', 'relayWorker', 'webhooks', 'feishuOpenIds',
  'parentBotId', 'sharedMemberBotIds', 'avatar',
];
const FEISHU_TARGET_ID_RE = /^[A-Za-z0-9_-]{3,96}$/u;
const RELAY_YAML_KEYS = ['relay_worker', 'relayWorker', 'external_worker', 'externalWorker'];
const WATCH_DEBOUNCE_MS = 1200;

/** 携带明确 HTTP 状态码的业务校验错误类型。 */
export type StatusError = Error & {
  statusCode: number; /** 业务错误对应的 HTTP 状态码（400/404 等） */
};

/** 从对象安全读取候选字符串字段。 */
function str(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 抛出带 HTTP 状态码的业务校验错误。 */
function failCfg(message: string, statusCode = 400): never {
  throw 创建带状态码错误({ statusCode, message });
}

/** 校验机器人头像路径或 URL 合法性。 */
function sanitizeAvatarUrl(raw: string): string {
  const clean = raw.trim();
  if (clean.length === 0 || clean.length > 240 || /[\0<>"]/u.test(clean) || /^javascript:/iu.test(clean)) return '';
  return clean;
}

/** 校验三层层级树深度与无环性（最大允许 depth=2）。 */
function computeBotTreeDepth(byId: ReadonlyMap<string, { readonly parentBotId?: string }>, startId: string) {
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


// ======================================= 1. 通用校验错误与配置无损解析 =======================================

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
    if (providerId.length === 0 || recordUtils.RESERVED_PROTO_KEYS.has(providerId)) continue;
    if (!recordUtils.isPlainObject(entry)) continue;
    const rawProxy = str(entry, ['proxy']);
    const rawTimeout = entry.timeout_ms ?? entry.timeoutMs;
    let timeoutMs: number | undefined;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      timeoutMs = Math.floor(rawTimeout);
    }
    providers[providerId] = {
      id: providerId, api: str(entry, ['api']) || 'openai-completions',
      baseUrl: str(entry, ['base_url', 'baseUrl']), apiKey: str(entry, ['api_key', 'apiKey']),
      models: recordUtils.readStringList(entry.models),
      proxy: rawProxy || undefined, timeout_ms: timeoutMs,
      planName: str(entry, ['planName', 'plan_name']) || undefined,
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
    const name = str(item, ['name']);
    const rawUrl = str(item, ['url']);
    if (name.length === 0 || rawUrl.length === 0) continue;
    const proxy = str(item, ['proxy', 'webhook_proxy']);
    const token = str(item, ['token', 'webhook_token']);
    list.push({
      id: str(item, ['id']) || `wh_${String(list.length + 1)}`, name, url: rawUrl,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
      ...(proxy.length > 0 ? { proxy } : {}), ...(token.length > 0 ? { token } : {}),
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
    const botName = str(item, ['name', 'id']);
    if (botName.length === 0) continue;
    const fallbacks = recordUtils.readStringList(item.fallbackModels ?? item.fallback_models);
    const botId = str(item, ['id']) || botName;
    const rawRelay = str(item, ['relayWorker', 'relay_worker', 'externalWorker', 'external_worker']);
    const rawFeishu = recordUtils.readStringList(item.feishu_open_ids ?? item.feishuOpenIds);
    const cleanFeishuIds = [...new Set(rawFeishu.filter((id) => FEISHU_TARGET_ID_RE.test(id)))];
    const rawParent = str(item, ['parent_bot_id', 'parentBotId']);
    const cleanShared = [...new Set(
      recordUtils.readStringList(item.shared_member_bot_ids ?? item.sharedMemberBotIds).filter((id) => id !== botId),
    )];
    const rawAvatar = sanitizeAvatarUrl(str(item, ['avatar']));
    bots.push({
      id: botId, name: botName, model: str(item, ['model']),
      fallbackModels: fallbacks.length > 0 ? fallbacks : undefined,
      systemPrompt: str(item, ['systemPrompt', 'system_prompt']),
      workspace: str(item, ['workspace']) || 'default',
      relayWorker: rawRelay || undefined,
      webhooks: parseBotWebhooks(item.webhooks),
      feishuOpenIds: cleanFeishuIds.length > 0 ? cleanFeishuIds : undefined,
      parentBotId: rawParent.length > 0 && rawParent !== botId ? rawParent : undefined,
      sharedMemberBotIds: cleanShared.length > 0 ? cleanShared : undefined,
      avatar: rawAvatar || undefined,
    });
  }
  const byId = new Map(bots.map((b) => [b.id, b]));
  return bots.map((bot) => {
    if (bot.parentBotId === undefined) return bot;
    if (!byId.has(bot.parentBotId)) return { ...bot, parentBotId: undefined };
    const info = computeBotTreeDepth(byId, bot.id);
    return info.hasCycle || info.depth > 2 ? { ...bot, parentBotId: undefined } : bot;
  });
}

/** 从原始 config.yaml 对象中提取 channels 渠道配置字典并过滤原型保留键。 */
export function parseChannels(rawChannels: unknown): Record<string, unknown> {
  if (!recordUtils.isPlainObject(rawChannels)) return {};
  const channels: Record<string, unknown> = {};
  for (const [rawName, rawVal] of Object.entries(rawChannels)) {
    const channelName = rawName.trim();
    if (channelName.length > 0 && !recordUtils.RESERVED_PROTO_KEYS.has(channelName)) channels[channelName] = rawVal;
  }
  return channels;
}

/** 从原始 config.yaml 对象中提取 dev 本地开发配置（含可选 editor_path 与 source_dir）。 */
export function parseDevConfig(rawDev: unknown): DevConfig {
  if (!recordUtils.isPlainObject(rawDev)) return { editorPath: '', sourceDir: '' };
  return {
    editorPath: str(rawDev, ['editor_path', 'editorPath']), sourceDir: str(rawDev, ['source_dir', 'sourceDir']),
  };
}

/** 将 YAML 文本无损解析为 ConfigSnapshot（保留 raw 全量键值，不丢弃任何未用字段）。 */
export function parseConfigYaml(yamlText: string): ConfigSnapshot {
  const raw = recordUtils.toPlainObject(yaml.parse(yamlText) as unknown);
  return {
    providers: parseProviders(raw.providers), bots: parseBots(raw.bots),
    channels: parseChannels(raw.channels), dev: parseDevConfig(raw.dev), raw,
  };
}

/** 命令行与健康接口共用展示版本，Bun 打包时嵌入仓根 version.json。 */
export function readPackageVersion(): string {
  return process.env.JIMUBOTS_PKG_VERSION?.trim() || versionInfo.appVersion;
}


// ======================================= 2. Bot / Dev / 通用配置补丁校验与无损 YAML 写回 =======================================

/** 校验并去重机器人纳管的飞书 OpenID / 群 ChatID 列表（允许空数组清空绑定）。 */
export function validateFeishuOpenIdsList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) failCfg('参数 feishuOpenIds 必须为字符串数组');
  const cleanIds: string[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item: unknown = rawList[i];
    if (typeof item !== 'string') failCfg(`feishuOpenIds[${String(i)}] 必须为字符串`);
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (!FEISHU_TARGET_ID_RE.test(trimmed)) failCfg(`非法飞书 OpenID / 群 ChatID 格式：${trimmed}`);
    if (!cleanIds.includes(trimmed)) cleanIds.push(trimmed);
  }
  return cleanIds;
}

/** 目标或代理变化后不向新地址传递旧密钥。 */
export function resolveWebhookToken(raw: Record<string, unknown>, old: unknown): string {
  const previous = recordUtils.toPlainObject(old);
  const tokenKeys = ['webhookToken', 'webhook_token', 'token'];
  const urlKeys = ['webhookUrl', 'webhook_url', 'url'];
  const proxyKeys = ['webhookProxy', 'webhook_proxy', 'proxy'];
  const token = str(raw, tokenKeys);
  const url = str(raw, urlKeys);
  const proxy = str(raw, proxyKeys);
  for (const target of [url, proxy]) {
    if (!target) continue;
    if (!/^https?:\/\//iu.test(target) || !URL.canParse(target)) failCfg('Webhook 地址或代理必须为合法 HTTP(S) 地址');
  }
  if (token !== '******') return token;
  if (!raw.id || raw.id !== previous.id || url !== str(previous, urlKeys) || proxy !== str(previous, proxyKeys)) {
    return '';
  }
  return str(previous, tokenKeys);
}

/** 校验并规整单个 Webhook 配置列表（name 非空、url 为合法 http/https 且补齐唯一 id）。 */
export function validateWebhooksList(rawWebhooks: unknown, creating = false): BotWebhookConfig[] {
  if (!Array.isArray(rawWebhooks)) failCfg('参数 webhooks 必须为数组');
  return rawWebhooks.map((rawItem, idx) => {
    const pfx = `webhooks[${String(idx)}]`;
    if (!recordUtils.isPlainObject(rawItem)) failCfg(`${pfx} 必须为对象`);
    if (creating && !rawItem.name) rawItem = { ...rawItem, name: 'Webhook' };
    if (!recordUtils.isPlainObject(rawItem)) failCfg('Webhook 必须为对象');
    if (typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0) failCfg(`${pfx}.name 不能为空`);
    if (typeof rawItem.url !== 'string') failCfg(`${pfx}.url 必须为字符串`);
    const cleanUrl = rawItem.url.trim();
    if (!/^https?:\/\//iu.test(cleanUrl)) failCfg(`${pfx}.url 必须以 http:// 或 https:// 开头`);
    let hostname = '';
    try { hostname = new URL(cleanUrl).hostname; } catch { /* 下方统一抛错 */ }
    if (hostname.length === 0) failCfg(`${pfx}.url 不是合法的 HTTP(S) URL`);
    if (rawItem.enabled !== undefined && typeof rawItem.enabled !== 'boolean') failCfg(`${pfx}.enabled 必须为布尔值`);
    if (rawItem.id !== undefined && typeof rawItem.id !== 'string') failCfg(`${pfx}.id 必须为字符串`);
    const rawId = typeof rawItem.id === 'string' ? rawItem.id.trim() : '';
    const cleanId = rawId || `wh_${recordUtils.generateId20()}`;
    const proxy = str(rawItem, ['proxy']);
    const token = resolveWebhookToken({ id: cleanId, url: cleanUrl, proxy, token: rawItem.token }, undefined);
    return {
      id: cleanId, name: rawItem.name.trim(), url: cleanUrl, enabled: rawItem.enabled ?? true,
      ...(proxy.length > 0 ? { proxy } : {}), ...(token.length > 0 ? { token } : {}),
    };
  });
}

/** 将类型全部字段变为可写（仅用于内部局部补丁构造）。 */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** 校验可选字符串字段无空字节并返回 trim 后文本（未传入时返回 undefined）。 */
function parseCleanStr(val: unknown, name: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || val.includes('\0')) failCfg(`${name} 必须为合法字符串`);
  return val.trim();
}

/** 校验并规整 Bot 局部更新补丁，返回合并后的新 BotConfig 与规范化补丁对象。 */
export function 校验与规整Bot补丁(input: {
  readonly existingBot: BotConfig;            /** 更新前的机器人配置基准 */
  readonly patch: unknown;                    /** 待校验局部更新补丁 */
  readonly allBots?: readonly BotConfig[];    /** 可选全量机器人列表 */
}): {
  readonly nextBot: BotConfig;                 /** 更新后的完整机器人配置 */
  readonly normalizedPatch: BotConfigPatch;    /** 规范化后的局部补丁 */
} {
  if (!recordUtils.isPlainObject(input.patch)) failCfg('更新机器人配置 patch 必须为对象');
  const rp = input.patch;
  if (!UPDATABLE_PATCH_KEYS.some((key) => rp[key] !== undefined)) failCfg('至少需要提供一个可更新的机器人配置字段');
  const prev = input.existingBot;
  const reqStr = (key: string): string => {
    if (typeof rp[key] !== 'string') failCfg(`参数 ${key} 必须为字符串`);
    return rp[key];
  };
  const nextBot: Mutable<BotConfig> = { ...prev };
  const patch: Mutable<BotConfigPatch> = {};
  const setBoth = <K extends keyof BotConfigPatch & keyof BotConfig>(
    key: K, botVal: BotConfig[K], patchVal: BotConfigPatch[K],
  ): void => {
    nextBot[key] = botVal;
    patch[key] = patchVal;
  };

  if (rp.name !== undefined) {
    const clean = reqStr('name').trim();
    if (clean.length === 0) failCfg('机器人 name 不能为空');
    setBoth('name', clean, clean);
  }
  if (rp.model !== undefined) { const m = reqStr('model').trim(); setBoth('model', m, m); }
  if (rp.workspace !== undefined) {
    const cleanWs = reqStr('workspace').trim();
    const badWs = !pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanWs) || pathGuard.RESERVED_DEVICE_RE.test(cleanWs);
    if (cleanWs.length > 0 && badWs) failCfg(`非法工作区名称（仅允许 1-48 位字母/数字/_/-）：${cleanWs}`);
    const ws = cleanWs || 'default';
    setBoth('workspace', ws, ws);
  }
  if (rp.systemPrompt !== undefined) { const sp = reqStr('systemPrompt'); setBoth('systemPrompt', sp, sp); }
  if (rp.relayWorker !== undefined) {
    const cleanRelay = reqStr('relayWorker').trim();
    setBoth('relayWorker', cleanRelay || undefined, cleanRelay);
  }
  if (rp.webhooks !== undefined) { const hooks = validateWebhooksList(rp.webhooks); setBoth('webhooks', hooks, hooks); }
  if (rp.feishuOpenIds !== undefined) {
    const ids = validateFeishuOpenIdsList(rp.feishuOpenIds);
    setBoth('feishuOpenIds', ids.length > 0 ? ids : undefined, ids);
  }
  if (rp.parentBotId !== undefined) {
    const cleanParent = reqStr('parentBotId').trim();
    if (cleanParent === prev.id) failCfg('机器人不能将自身设为上级节点');
    if (cleanParent.length > 0 && input.allBots !== undefined) {
      if (!input.allBots.some((b) => b.id === cleanParent)) failCfg(`指定的上级机器人不存在：${cleanParent}`, 404);
      const simMap = new Map(input.allBots.map((b) => {
        const parentBotId = b.id === prev.id ? cleanParent : b.parentBotId;
        return [b.id, { parentBotId }] as const;
      }));
      const infos = [...simMap.keys()].map((nodeId) => computeBotTreeDepth(simMap, nodeId));
      if (infos.some((info) => info.hasCycle)) failCfg('父子层级存在循环引用，已拒绝保存');
      if (infos.some((info) => info.depth > 2)) failCfg('层级最多支持三层（通道主 Bot → 好友个人 → 飞书群）');
    }
    setBoth('parentBotId', cleanParent || undefined, cleanParent);
  }
  if (rp.sharedMemberBotIds !== undefined) {
    if (!Array.isArray(rp.sharedMemberBotIds)) failCfg('参数 sharedMemberBotIds 必须为数组');
    const cleanShared = recordUtils.规整去重标识列表({ rawList: rp.sharedMemberBotIds }).filter((v) => v !== prev.id);
    setBoth('sharedMemberBotIds', cleanShared.length > 0 ? cleanShared : undefined, cleanShared);
  }
  if (rp.avatar !== undefined) {
    const rawAv = reqStr('avatar').trim();
    const safeAv = sanitizeAvatarUrl(rawAv);
    if (rawAv.length > 0 && safeAv.length === 0) failCfg('非法的机器人头像路径或 URL');
    setBoth('avatar', safeAv || undefined, safeAv);
  }
  return { nextBot, normalizedPatch: patch };
}

/** 在 YAMLMap 中原地更新标量字段（保留原行内注释与其余键值对）；若键不存在则新增节点。 */
function setScalarPreserveComment(doc: yaml.Document, map: yaml.YAMLMap, key: string, value: string): void {
  const hasNewline = value.includes('\n');
  for (const pair of map.items) {
    if (!yaml.isScalar(pair.key) || pair.key.value !== key) continue;
    if (!yaml.isScalar(pair.value)) {
      const replacement = doc.createNode(value);
      if (yaml.isScalar(replacement) && hasNewline) replacement.type = yaml.Scalar.BLOCK_LITERAL;
      pair.value = replacement;
      return;
    }
    pair.value.value = value;
    if (hasNewline) pair.value.type = yaml.Scalar.BLOCK_LITERAL;
    else if (pair.value.type === yaml.Scalar.BLOCK_LITERAL) pair.value.type = yaml.Scalar.PLAIN;
    return;
  }
  const node = doc.createNode(value);
  if (yaml.isScalar(node) && hasNewline) node.type = yaml.Scalar.BLOCK_LITERAL;
  map.set(key, node);
}

/** 原地替换 YAMLMap 中某键对应的复杂节点（保留原有注释与键序），不存在则新增。 */
function setNodePreservePair(map: yaml.YAMLMap, key: string, node: yaml.Node): void {
  for (const pair of map.items) {
    if (yaml.isScalar(pair.key) && pair.key.value === key) { pair.value = node; return; }
  }
  map.set(key, node);
}

/** 写回或清空 YAMLMap 中允许驼峰/下划线别名的可选字符串或数组字段。 */
function syncOptionalYamlField(
  doc: yaml.Document, map: yaml.YAMLMap, snakeKey: string,
  val: string | readonly string[] | undefined, camelKey?: string,
): void {
  if (val === undefined) return;
  if (camelKey !== undefined) map.delete(camelKey);
  if (val.length === 0) { map.delete(snakeKey); return; }
  if (typeof val === 'string') setScalarPreserveComment(doc, map, snakeKey, val);
  else setNodePreservePair(map, snakeKey, doc.createNode([...val]));
}

/** 优先保留已存在的驼峰键，否则写回标准下划线键。 */
function pickYamlKey(map: yaml.YAMLMap, snakeKey: string, camelKey: string): string {
  return map.has(camelKey) && !map.has(snakeKey) ? camelKey : snakeKey;
}

/** 使用 yaml.parseDocument 无损定位目标机器人节点并写回局部字段，完整保留注释、密钥与其他段落。 */
export function 无损写回BotYaml(input: {
  readonly yamlText: string;         /** 原始 config.yaml 文本 */
  readonly targetBotId: string;      /** 目标机器人 ID */
  readonly nextBot: BotConfig;       /** 更新后的完整机器人配置 */
  readonly patch: BotConfigPatch;    /** 本次局部更新补丁 */
}): string {
  const doc = yaml.parseDocument(input.yamlText);
  const botsNode = doc.get('bots', true);
  if (!yaml.isSeq(botsNode)) failCfg(`config.yaml 缺少 bots 配置，找不到机器人：${input.targetBotId}`, 404);
  const targetMap = botsNode.items.find((item): item is yaml.YAMLMap => {
    if (!yaml.isMap(item)) return false;
    const itemId = recordUtils.readNonEmptyText({ value: item.get('id') })
      || recordUtils.readNonEmptyText({ value: item.get('name') });
    return itemId === input.targetBotId;
  });
  if (targetMap === undefined) failCfg(`config.yaml 中找不到机器人：${input.targetBotId}`, 404);
  const { patch } = input;
  if (patch.name !== undefined) setScalarPreserveComment(doc, targetMap, 'name', input.nextBot.name);
  if (patch.model !== undefined) setScalarPreserveComment(doc, targetMap, 'model', input.nextBot.model);
  if (patch.workspace !== undefined) setScalarPreserveComment(doc, targetMap, 'workspace', input.nextBot.workspace);
  if (patch.systemPrompt !== undefined) {
    const pKey = pickYamlKey(targetMap, 'system_prompt', 'systemPrompt');
    setScalarPreserveComment(doc, targetMap, pKey, input.nextBot.systemPrompt);
  }
  if (patch.relayWorker === '') {
    for (const k of RELAY_YAML_KEYS) targetMap.delete(k);
  } else if (patch.relayWorker !== undefined) {
    const targetKey = RELAY_YAML_KEYS.find((k) => targetMap.has(k)) ?? 'relay_worker';
    setScalarPreserveComment(doc, targetMap, targetKey, patch.relayWorker);
  }
  if (patch.webhooks !== undefined) {
    const plainHooks = patch.webhooks.map((h) => ({
      id: h.id, name: h.name, url: h.url, enabled: h.enabled,
      ...(h.proxy ? { proxy: h.proxy } : {}), ...(h.token ? { token: h.token } : {}),
    }));
    setNodePreservePair(targetMap, 'webhooks', doc.createNode(plainHooks));
  }
  syncOptionalYamlField(doc, targetMap, 'feishu_open_ids', patch.feishuOpenIds, 'feishuOpenIds');
  syncOptionalYamlField(doc, targetMap, 'parent_bot_id', patch.parentBotId, 'parentBotId');
  syncOptionalYamlField(doc, targetMap, 'shared_member_bot_ids', patch.sharedMemberBotIds, 'sharedMemberBotIds');
  syncOptionalYamlField(doc, targetMap, 'avatar', patch.avatar);
  return doc.toString();
}

/** 通过同目录临时文件 + `renameSync` 原子写盘（防止进程中断造成半截损坏的 `config.yaml`）。 */
export function 原子写入文件(input: {
  readonly filePath: string;    /** 目标磁盘文件路径 */
  readonly content: string;     /** 待写入文本内容 */
}): void {
  const dirPath = path.dirname(input.filePath);
  fs.mkdirSync(dirPath, { recursive: true });
  const tmpName = `.tmp-jimu-${String(process.pid)}-${String(Date.now())}-${path.basename(input.filePath)}`;
  const tempPath = path.join(dirPath, tmpName);
  try {
    fs.writeFileSync(tempPath, input.content, 'utf8');
    fs.renameSync(tempPath, input.filePath);
  } catch (err) {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* 忽略清理临时文件失败 */ }
    throw err;
  }
}

/** 纯内存测试模式下无磁盘 config.yaml 时，同步更新 ConfigSnapshot 副本中的 bots 与 raw.bots。 */
export function 内存更新配置快照(input: {
  readonly config: ConfigSnapshot;    /** 当前配置快照 */
  readonly botId: string;             /** 目标机器人 ID */
  readonly nextBot: BotConfig;        /** 更新后机器人配置 */
}): ConfigSnapshot {
  const { config, botId, nextBot } = input;
  const nextRaw = { ...config.raw };
  if (Array.isArray(config.raw.bots)) {
    nextRaw.bots = config.raw.bots.map((rawItem: unknown) => {
      if (!recordUtils.isPlainObject(rawItem) || str(rawItem, ['id', 'name']) !== botId) return rawItem;
      const u: Record<string, unknown> = {
        ...rawItem, id: nextBot.id, name: nextBot.name, model: nextBot.model,
        workspace: nextBot.workspace, system_prompt: nextBot.systemPrompt,
      };
      for (const k of ['relayWorker', 'feishuOpenIds', 'parentBotId', 'sharedMemberBotIds']) delete u[k];
      const setOrDel = (k: string, val: unknown): void => { if (val !== undefined) u[k] = val; else delete u[k]; };
      const setOrList = (k: string, list: readonly string[] | undefined): void => {
        if (list !== undefined && list.length > 0) u[k] = [...list]; else delete u[k];
      };
      setOrDel('relay_worker', nextBot.relayWorker || undefined);
      if (nextBot.webhooks !== undefined) u.webhooks = nextBot.webhooks.map((hook) => ({ ...hook }));
      setOrList('feishu_open_ids', nextBot.feishuOpenIds);
      setOrDel('parent_bot_id', nextBot.parentBotId || undefined);
      setOrList('shared_member_bot_ids', nextBot.sharedMemberBotIds);
      setOrDel('avatar', nextBot.avatar || undefined);
      return u;
    });
  }
  return { ...config, bots: config.bots.map((b) => (b.id === botId ? nextBot : b)), raw: nextRaw };
}

/** 校验并规整本地开发配置更新入参（sourceDir 与 editorPath 至少提供一项）。 */
export function 校验与规整Dev配置(params: {
  readonly existingDev?: DevConfig;    /** 当前开发配置 */
  readonly input: unknown;             /** 局部更新请求对象 */
}): {
  readonly nextDev: DevConfig;             /** 规整后的完整开发配置 */
  readonly patch: UpdateDevConfigInput;    /** 规整后的局部补丁 */
} {
  if (!recordUtils.isPlainObject(params.input)) failCfg('更新开发配置参数必须为对象');
  const raw = params.input;
  if (raw.sourceDir === undefined && raw.editorPath === undefined) failCfg('至少需要提供 sourceDir 或 editorPath');
  const patchSource = parseCleanStr(raw.sourceDir, '参数 sourceDir');
  const patchEditor = parseCleanStr(raw.editorPath, '参数 editorPath');
  return {
    nextDev: {
      editorPath: patchEditor ?? params.existingDev?.editorPath ?? '',
      sourceDir: patchSource ?? params.existingDev?.sourceDir ?? '',
    },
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
  if (!yaml.isMap(devNode)) { doc.set('dev', doc.createNode({})); devNode = doc.get('dev', true); }
  if (!yaml.isMap(devNode)) return doc.toString();
  if (input.patch.sourceDir !== undefined) {
    setScalarPreserveComment(doc, devNode, pickYamlKey(devNode, 'source_dir', 'sourceDir'), input.patch.sourceDir);
  }
  if (input.patch.editorPath !== undefined) {
    setScalarPreserveComment(doc, devNode, pickYamlKey(devNode, 'editor_path', 'editorPath'), input.patch.editorPath);
  }
  return doc.toString();
}

/** 纯内存测试模式下无磁盘 config.yaml 时，同步更新 ConfigSnapshot 副本中的 dev 与 raw.dev。 */
export function 内存更新Dev配置快照(input: {
  readonly config: ConfigSnapshot;         /** 当前配置快照 */
  readonly nextDev: DevConfig;             /** 更新后的开发配置 */
  readonly patch: UpdateDevConfigInput;    /** 开发配置补丁 */
}): ConfigSnapshot {
  const devRaw = { ...recordUtils.toPlainObject(input.config.raw.dev) };
  if (input.patch.sourceDir !== undefined) devRaw.source_dir = input.nextDev.sourceDir;
  if (input.patch.editorPath !== undefined) devRaw.editor_path = input.nextDev.editorPath;
  return { ...input.config, dev: input.nextDev, raw: { ...input.config.raw, dev: devRaw } };
}


// ==================================== 3. 零 CPU 磁盘监听与通用设置补丁写回 ====================================

/** 读取目标文件当前修改时间与字节大小指纹（失败返回空串）。 */
export function readFileFingerprint(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${String(Math.trunc(st.mtimeMs))}:${String(st.size)}`;
  } catch { return ''; }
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
  const parentDir = path.dirname(input.configPath);
  const targetName = path.basename(input.configPath).toLowerCase();
  let lastFingerprint = readFileFingerprint(input.configPath);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: fs.FSWatcher | undefined;

  const triggerReloadCheck = (): void => {
    debounceTimer = undefined;
    if (input.shouldIgnore()) { lastFingerprint = readFileFingerprint(input.configPath); return; }
    const nextFp = readFileFingerprint(input.configPath);
    if (nextFp.length === 0 || nextFp === lastFingerprint) return;
    lastFingerprint = nextFp;
    try { input.onExternalChange(); }
    catch (err) {
      console.warn(`[resources] 监听到 config.yaml 外部变更但解析失败，保持旧配置生效：${recordUtils.getErrorMessage(err)}`);
    }
  };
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
      watcher.on('error', () => { /* 静默兜底 */ });
    }
  } catch { watcher = undefined; }
  return {
    syncFingerprint(): void { lastFingerprint = readFileFingerprint(input.configPath); },
    stop(): void {
      if (debounceTimer !== undefined) { clearTimeout(debounceTimer); debounceTimer = undefined; }
      if (watcher !== undefined) { try { watcher.close(); } catch { /* 忽略重复关闭 */ } watcher = undefined; }
    },
  };
}

/** 校验并规整通用设置补丁（全局默认模型、飞书总开关、飞书心跳秒数、语音默认机器人与分配模型/档位）。 */
export function validateGeneralSettingsPatch(rawInput: unknown): UpdateGeneralConfigInput {
  if (!recordUtils.isPlainObject(rawInput)) failCfg('通用设置补丁必须为对象');
  const {
    defaultModel: dm, feishuEnabled: fe, feishuPingTimeoutSec: fp, voiceDefaultBot: vb,
    dispatcherModel: dispM, dispatcherThinkingEffort: dispE,
  } = rawInput;
  if (dm === undefined && fe === undefined && fp === undefined && vb === undefined
    && dispM === undefined && dispE === undefined) {
    failCfg('至少提供一个需要修改的设置项');
  }
  const defaultModel = parseCleanStr(dm, 'defaultModel');
  if (fe !== undefined && typeof fe !== 'boolean') failCfg('feishuEnabled 必须为布尔值');
  let feishuPingTimeoutSec: number | undefined;
  if (fp !== undefined) {
    const num = Number(fp);
    if (!Number.isInteger(num) || num < 3 || num > 120) failCfg('feishuPingTimeoutSec 必须为 3~120 之间的整数');
    feishuPingTimeoutSec = num;
  }
  const voiceDefaultBot = parseCleanStr(vb, 'voiceDefaultBot');
  const dispatcherModel = parseCleanStr(dispM, 'dispatcherModel');
  let dispatcherThinkingEffort = parseCleanStr(dispE, 'dispatcherThinkingEffort');
  if (dispatcherThinkingEffort !== undefined && dispatcherThinkingEffort.length > 0) {
    const lower = dispatcherThinkingEffort.toLowerCase();
    const valid = recordUtils.THINKING_EFFORT_VALUES.some((v) => v === lower);
    if (!valid) failCfg(`dispatcherThinkingEffort 取值非法：${dispatcherThinkingEffort}`);
    dispatcherThinkingEffort = lower;
  }
  return {
    defaultModel, feishuEnabled: fe, feishuPingTimeoutSec, voiceDefaultBot,
    dispatcherModel, dispatcherThinkingEffort,
  };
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
  if (input.patch.feishuEnabled !== undefined) doc.setIn(['channels', 'feishu', 'enabled'], input.patch.feishuEnabled);
  if (input.patch.feishuPingTimeoutSec !== undefined) {
    doc.setIn(['channels', 'feishu', 'ping_timeout_sec'], input.patch.feishuPingTimeoutSec);
  }
  if (input.patch.voiceDefaultBot !== undefined) {
    doc.delete('voiceDefaultBot');
    if (input.patch.voiceDefaultBot.length === 0) doc.delete('voice_default_bot');
    else doc.set('voice_default_bot', input.patch.voiceDefaultBot);
  }
  if (input.patch.dispatcherModel !== undefined) {
    doc.deleteIn(['decision', 'dispatcherModel']);
    if (input.patch.dispatcherModel.length === 0) doc.deleteIn(['decision', 'dispatcher_model']);
    else doc.setIn(['decision', 'dispatcher_model'], input.patch.dispatcherModel);
  }
  if (input.patch.dispatcherThinkingEffort !== undefined) {
    doc.deleteIn(['decision', 'dispatcherThinkingEffort']);
    if (input.patch.dispatcherThinkingEffort.length === 0) {
      doc.deleteIn(['decision', 'dispatcher_thinking_effort']);
    } else {
      doc.setIn(['decision', 'dispatcher_thinking_effort'], input.patch.dispatcherThinkingEffort);
    }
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
  if (input.patch.dispatcherModel !== undefined || input.patch.dispatcherThinkingEffort !== undefined) {
    const decObj = { ...recordUtils.toPlainObject(nextRaw.decision) };
    if (input.patch.dispatcherModel !== undefined) {
      delete decObj.dispatcherModel;
      if (input.patch.dispatcherModel.length === 0) delete decObj.dispatcher_model;
      else decObj.dispatcher_model = input.patch.dispatcherModel;
    }
    if (input.patch.dispatcherThinkingEffort !== undefined) {
      delete decObj.dispatcherThinkingEffort;
      if (input.patch.dispatcherThinkingEffort.length === 0) delete decObj.dispatcher_thinking_effort;
      else decObj.dispatcher_thinking_effort = input.patch.dispatcherThinkingEffort;
    }
    nextRaw.decision = decObj;
  }
  return { ...input.config, channels: recordUtils.toPlainObject(nextRaw.channels), raw: nextRaw };
}

/** 按优先级统一解析目标机器人、默认工作区、生效模型与外置中继工作节点。 */
export function resolveBotAndModelFromSnapshot(params: {
  readonly config: ConfigSnapshot;                                          /** 当前配置快照 */
  readonly input: ResolveBotAndModelInput;                                  /** 解析入参 */
  readonly pickBot: (botId?: string) => BotConfig | undefined;              /** 定位机器人回调 */
  readonly resolveModel: (m: string) => ResolvedModelTarget | undefined;    /** 模型解析回调 */
}): ResolvedBotAndModel {
  const { config, input, pickBot, resolveModel } = params;
  const explicitBotId = typeof input.botId === 'string' ? input.botId.trim() : '';
  const fallbackBotId = typeof input.fallbackBotId === 'string' ? input.fallbackBotId.trim() : '';
  let pickedBot: BotConfig | undefined;
  if (explicitBotId.length > 0) {
    pickedBot = pickBot(explicitBotId);
    if (pickedBot === undefined && input.strictBot === true) failCfg(`指定的机器人不存在：${explicitBotId}`, 404);
  } else if (fallbackBotId.length > 0) {
    pickedBot = pickBot(fallbackBotId);
    if (pickedBot === undefined) console.warn(`[resources] 兜底机器人 ${fallbackBotId} 不存在，将回退系统默认 Bot`);
  }
  if (explicitBotId.length === 0 && pickedBot === undefined) pickedBot = pickBot(undefined);
  let relayWorker = pickedBot?.relayWorker ?? '';
  let activeModel = pickedBot?.model ?? '';
  const explicitModel = typeof input.model === 'string' ? input.model.trim() : '';
  if (explicitModel.length > 0) activeModel = explicitModel;
  if (activeModel.length === 0) activeModel = str(config.raw, ['default_model', 'defaultModel']);
  if (activeModel.length === 0 && relayWorker.length > 0) activeModel = 'relay/external';
  if (activeModel.length === 0 && input.allowEmptyModel !== true) failCfg('未指定模型且机器人配置缺少 model 字段');
  const resolvedTarget = resolveModel(activeModel);
  if (resolvedTarget?.provider.api === 'external-relay') relayWorker = resolvedTarget.modelId;
  else if (resolvedTarget !== undefined && explicitModel.length > 0) relayWorker = '';
  return {
    botId: pickedBot?.id ?? 'default', botName: pickedBot?.name ?? '默认助手',
    workspace: pickedBot?.workspace ?? 'default', model: activeModel, relayWorker, matched: pickedBot !== undefined,
  };
}
