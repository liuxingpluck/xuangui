/**
 * 积木 AI 渠道路径归属、聚焦画布（Focus Board）与多 AI 群聊（Group Rooms）公共纯工具（归属 `src/utils/`）：
 * 1. 渠道归属：平铺 `channels/` 目录段清洗、飞书 OpenID/群 ID 绑定匹配与机器人记忆隔离域解析；
 * 2. 聚焦画布：复用 `web_preferences` 表管控最多 5 张聚焦卡、隐藏池与 `focus.json` 物理镜像；
 * 3. 多 AI 群聊：持久化群配置、实时输入状态/消息 SSE 事件广播、`@点名` 路由与代理 Webhook 推送。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Bus } from '../Bus.ts';
import type { BotConfig, ConfigSnapshot, FeishuSendFileInput, SessionInstance } from '../types/Types.ts';
import * as pathGuard from './PathGuard.ts';
import * as recordUtils from './RecordUtils.ts';


// ======================================= 0. 模块常量、数据结构接口与内存订阅池 =======================================

/** 渠道、聚焦画布与群聊核心常量。 */
export const SAFE_CHANNEL_SEGMENT_RE = /^[\p{L}\p{N}_-]{1,64}$/u;
export const MAX_FOCUS_ACTIVE_CARDS = 5;
export const GROUP_ROOMS_PREF_KEY = 'group_rooms_config';
export const DEFAULT_MAX_AI_HOPS = 2;
const WEBHOOK_TIMEOUT_MS = 25_000;
const TYPING_TTL_MS = 90_000;
export const EXTERNAL_SAFE_TOOLS = new Set<string>(['submit_reply', 'read_file', 'list_dir', 'search_files']);

/** 聚焦画布子任务条目结构。 */
export interface FocusSubtask {
  readonly id: string;       /** 子任务唯一标识 */
  readonly title: string;    /** 子任务标题 */
  readonly done: boolean;    /** 是否已完成 */
}

/** 单张聚焦工作卡片结构。 */
export interface FocusCard {
  readonly id: string;                           /** 卡片主键 */
  readonly title: string;                        /** 卡片主题标题 */
  readonly summary: string;                      /** 卡片摘要说明 */
  readonly isOverflowBucket: boolean;            /** 是否为超限收敛「混杂」桶 */
  readonly checklistItemId: string;              /** 关联工作清单条目 ID */
  readonly subtasks: readonly FocusSubtask[];    /** 子任务清单 */
  readonly knowledgeIds: readonly string[];      /** 显式关联的知识库文档 ID 列表 */
  readonly tags: readonly string[];              /** 去重标签数组 */
  readonly source: 'ai' | 'user';                /** 卡片创建来源 */
  readonly updatedAt: number;                    /** 最近更新时间戳 */
}

/** 机器人维度聚焦画布完整状态。 */
export interface FocusBoardState {
  readonly botId: string;                        /** 归属机器人或会话作用域 ID */
  readonly activeCards: readonly FocusCard[];    /** 当前居中亮起卡片（<= 5 张） */
  readonly hiddenCards: readonly FocusCard[];    /** 历史隐藏收纳池卡片（绝不删除） */
  readonly overloadWarning: boolean;             /** 是否触发过载提醒 */
  readonly overloadMessage: string;              /** 过载提醒文案 */
  readonly updatedAt: number;                    /** 最近更新时间戳 */
  readonly turnSessionId: string;                /** 触发本轮聚焦的会话 ID */
}

/** AI 派发给聚焦画布的实时视口缩放与居中指令。 */
export interface FocusViewportCommand {
  readonly scopeId: string;                                /** 目标机器人或会话画布作用域 ID */
  readonly zoom?: number;                                  /** 目标缩放倍率（0.45~1.6） */
  readonly zoomAction?: 'in' | 'out' | 'fit' | 'reset';    /** 相对缩放或自适应动作 */
  readonly centerCardId?: string;                          /** 需要居中对齐的目标卡片 ID */
  readonly centerTitle?: string;                           /** 需要模糊匹配居中的目标卡片标题 */
  readonly at: number;                                     /** 派发毫秒时间戳 */
}

/** AI 前后台会话统一操控前端界面的声明式指令。 */
export interface UiControlCommand {
  readonly nav?: 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'settings';    /** 切换一级主导航页签 */
  readonly settingsCategory?: string;                                              /** 可选跳转的设置子分类 */
  readonly selectBotId?: string;                                                   /** 可选切换激活的机器人/群 ID */
  readonly workspaceView?: 'chat' | 'focus';                                       /** 可选切换对话态或聚焦画布态 */
  readonly dockCollapsed?: boolean;                                                /** 可选收起或展开画布左侧对话栏 */
  readonly sidebarCollapsed?: boolean;                                             /** 可选收起或展开机器人列表侧栏 */
  readonly theme?: 'dark-tech' | 'light';                                          /** 可选切换暗黑或护眼浅绿主题 */
  readonly zoom?: number;                                                          /** 可选画布目标缩放倍率 */
  readonly zoomAction?: 'in' | 'out' | 'fit' | 'reset';                            /** 可选画布相对缩放动作 */
  readonly centerCardId?: string;                                                  /** 可选画布居中卡片 ID */
  readonly centerTitle?: string;                                                   /** 可选画布按标题居中卡片 */
  readonly openCardId?: string;                                                    /** 可选展开右侧详情抽屉的卡片 ID */
  readonly openKnowledgeId?: string;                                               /** 可选展开右侧详情抽屉的知识节点 ID */
  readonly checklistSearch?: string;                                               /** 可选工作清单关键词过滤 */
  readonly checklistItemId?: string;                                               /** 可选选中高亮的工作清单条目 ID */
  readonly knowledgeSearch?: string;                                               /** 可选知识库检索关键词 */
  readonly knowledgeDocId?: string;                                                /** 可选打开的知识库文档 ID */
  readonly openSessionTraceId?: string;                                            /** 可选在工作区打开的 20 位会话轨迹 ID */
  readonly at: number;                                                             /** 派发毫秒时间戳 */
}

/** 外部客户单轮同步推理的纯内存瞬态控制对象（绝不落盘至 SQLite sessions.meta_json）。 */
export interface ExternalTurnTransient {
  readonly turnId: string;                       /** 单轮唯一追踪号，防并发互相覆写或误删 */
  readonly maxTurnSteps: number;                 /** 本轮允许的最大推理步数 */
  readonly workspaceSystemPrompt: string;        /** 可选工作区 API 配置的专属系统提示词 */
  readonly transientSystemContext: string;       /** 本轮临时上下文 */
  readonly allowedTools: ReadonlySet<string>;    /** 本轮允许调用的工具白名单集合 */
  turnSteps: number;                             /** 本轮已执行模型推理步数 */
  finalized: boolean;                            /** 是否已完成本轮交卷或转人工终态收敛 */
  delivered: boolean;                            /** 是否已通过质检正式批准外发 */
  needHuman: boolean;                            /** 是否已标记需转人工处理 */
  deliveredReply: string;                        /** 正式批准外发给客户的纯净正文 */
  submitting: boolean;                           /** 是否正处于 submit_reply 单飞质检互斥中 */
}

/** 正在输入/处理中成员快照项。 */
export interface ActiveTyperMember {
  readonly id: string;           /** 成员唯一 ID */
  readonly name: string;         /** 成员显示名 */
  readonly sessionId: string;    /** 关联会话 ID */
}

/** 多 AI 群聊单个成员配置结构。 */
export interface GroupMember {
  readonly id: string;                           /** 成员唯一标识 */
  readonly botId: string;                        /** 关联机器人 ID */
  readonly name: string;                         /** 成员显示名称 */
  readonly mode: 'bot' | 'relay' | 'webhook';    /** 成员分发通道模式 */
  readonly workerId: string;                     /** 外置中继工作节点 ID */
  readonly webhookUrl: string;                   /** Webhook 推送地址 */
  readonly webhookProxy: string;                 /** 可选出网 HTTP 代理地址 */
  readonly webhookToken: string;                 /** 可选 Webhook 鉴权令牌 */
  readonly enabled: boolean;                     /** 是否启用该成员 */
}

/** 多 AI 群聊房间完整配置结构。 */
export interface GroupRoom {
  readonly id: string;                         /** 群聊唯一标识 */
  readonly name: string;                       /** 清洗后的群聊名称 */
  readonly members: readonly GroupMember[];    /** 去重后的成员列表 */
  readonly maxAiHops: number;                  /** AI 互聊最大接力轮数（0~10） */
  readonly createdAt: number;                  /** 创建时间戳 */
  readonly updatedAt: number;                  /** 最近更新时间戳 */
}

/** 内部正在输入成员记录（附带自动清理定时器）。 */
interface ActiveTyperEntry extends ActiveTyperMember {
  readonly expiresAt: number;                       /** 自动兜底过期时间戳 */
  readonly timer: ReturnType<typeof setTimeout>;    /** 过期清理定时器句柄 */
}

/** 聊天正在输入状态事件载荷。 */
export interface ChatTypingEvent {
  readonly botId: string;                            /** 目标机器人或群聊 ID */
  readonly members: readonly ActiveTyperMember[];    /** 当前活跃处理中成员列表 */
  readonly at: number;                               /** 发生时间戳 */
}

/** 创建轻量级内存事件主题（隔离单监听异常）。 */
function createTopic<T>() {
  const listeners = new Set<(payload: T) => void>();
  return {
    subscribe(fn: (payload: T) => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
    emit(payload: T): void { for (const fn of [...listeners]) { try { fn(payload); } catch { /* 忽略单端推送异常 */ } } },
    size: (): number => listeners.size,
  };
}

const focusChangeTopic = createTopic<{ readonly scopeId: string; readonly updatedAt: number }>();
const focusViewportTopic = createTopic<FocusViewportCommand>();
const uiControlTopic = createTopic<UiControlCommand>();
const chatMessageTopic = createTopic<{ readonly botId: string; readonly at: number }>();
const chatTypingTopic = createTopic<ChatTypingEvent>();
const activeTypersByBotId = new Map<string, Map<string, ActiveTyperEntry>>();
const externalTurnRegistry = new Map<string, ExternalTurnTransient>();

/** 从对象安全读取候选字符串字段。 */
function str(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 规范化任意值为 trim 后字符串（非字符串返回默认值）。 */
function cleanText(raw: unknown, fallback = ''): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s.length > 0 ? s : fallback;
}

/** 提取有限数值（非法时回退默认值）。 */
function finiteNum(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

/** 检测 store 插件是否挂载在线。 */
function isStoreOnline(bus: Bus, from: string, reason: string): boolean {
  return bus.CallFn({ from, plugin: 'resources', fn: 'isPluginOnline', args: ['store'], reason });
}


// ======================================= 1. 共享 web_preferences 读写与通道目录/飞书归属解析 =======================================

/** 通过 Bus 检测 store 在线并读取 web_preferences 中指定键的 value_json 文本。 */
function readWebPrefJson(bus: Bus, from: string, prefKey: string, reason: string): string | undefined {
  if (!isStoreOnline(bus, from, `${reason}前检测 store 是否在线`)) return undefined;
  const row = bus.CallFn({
    from, plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT value_json FROM web_preferences WHERE pref_key = ?', params: [prefKey] }], reason,
  });
  return row !== undefined && typeof row.value_json === 'string' ? row.value_json : undefined;
}

/** 通过 Bus 检测 store 在线并 upsert 写入 web_preferences 键值对。 */
function upsertWebPrefJson(bus: Bus, from: string, prefKey: string, payload: unknown, reason: string): boolean {
  if (!isStoreOnline(bus, from, `${reason}前检测 store 是否在线`)) return false;
  const sql = 'INSERT INTO web_preferences (pref_key, value_json, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;';
  bus.CallFn({
    from, plugin: 'store', fn: 'runSql',
    args: [{ sql, params: [prefKey, JSON.stringify(payload), Date.now()] }], reason,
  });
  return true;
}

/** 清洗任意名称为安全平铺目录段（含 .. 或路径分隔符直接返回空串）。 */
export function sanitizeChannelSegment(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed.length === 0 || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return '';
  const clean = trimmed.replace(/\s+/gu, '_');
  return SAFE_CHANNEL_SEGMENT_RE.test(clean) ? clean : '';
}

/** 按飞书入站 chatId（优先）或 senderOpenId 在配置机器人清单中定位显式纳管机器人。 */
export function resolveBoundFeishuBot(input: {
  readonly bots?: readonly BotConfig[];    /** 机器人配置清单 */
  readonly senderOpenId?: string;          /** 入站发信人个人 OpenID */
  readonly chatId?: string;                /** 入站飞书群聊/会话 ChatID */
}): BotConfig | undefined {
  const bots = input.bots ?? [];
  const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  const senderOpenId = typeof input.senderOpenId === 'string' ? input.senderOpenId.trim() : '';
  if (chatId.length > 0) {
    const byChat = bots.find((bot) => Array.isArray(bot.feishuOpenIds) && bot.feishuOpenIds.includes(chatId));
    if (byChat !== undefined) return byChat;
  }
  if (senderOpenId.length > 0) {
    return bots.find((bot) => Array.isArray(bot.feishuOpenIds) && bot.feishuOpenIds.includes(senderOpenId));
  }
  return undefined;
}

/** 判断指定机器人是否为绑定了外部飞书 OpenID / 群 ChatID 的独立纳管机器人。 */
export function isExternalFeishuBoundBot(input: {
  readonly config?: ConfigSnapshot;    /** 全局配置快照 */
  readonly botId?: string;             /** 目标机器人 ID */
}): boolean {
  const cleanId = typeof input.botId === 'string' ? input.botId.trim() : '';
  if (cleanId.length === 0 || input.config === undefined) return false;
  const matched = input.config.bots.find((bot) => bot.id === cleanId || bot.name === cleanId);
  return matched !== undefined && Array.isArray(matched.feishuOpenIds) && matched.feishuOpenIds.length > 0;
}

/** 按三层架构（通道主 Bot → 好友个人 → 飞书群）计算当前会话向下可读取的子会话 ID 集合。 */
export function listAccessibleSubBotIds(input: {
  readonly config?: ConfigSnapshot;    /** 全局配置快照 */
  readonly botId: string;              /** 当前会话归属机器人 ID */
  readonly isMaster: boolean;          /** 当前是否为主人审计身份 */
}): string[] {
  const cleanId = input.botId.trim();
  if (input.config === undefined || cleanId.length === 0) return [];
  const bots = input.config.bots;
  const byId = new Map(bots.map((b) => [b.id, b]));
  const result = new Set<string>();
  const isChildOf = (b: BotConfig, pid: string): boolean => (
    b.parentBotId === pid || (Array.isArray(b.sharedMemberBotIds) && b.sharedMemberBotIds.includes(pid))
  );
  if (input.isMaster) {
    const queue = [cleanId];
    const visited = new Set<string>([cleanId]);
    for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
      const nextIds = bots.filter((b) => !visited.has(b.id) && isChildOf(b, cur)).map((b) => b.id);
      for (const nid of nextIds) { visited.add(nid); result.add(nid); queue.push(nid); }
    }
    return [...result];
  }
  const selfBot = byId.get(cleanId);
  const parentBot = selfBot?.parentBotId ? byId.get(selfBot.parentBotId) : undefined;
  if (typeof parentBot?.parentBotId === 'string' && parentBot.parentBotId.trim().length > 0) return [];
  for (const b of bots) {
    if (b.id !== cleanId && isChildOf(b, cleanId)) result.add(b.id);
  }
  return [...result];
}

/** 登记单个外部会话当前回合的纯内存瞬态控制对象。 */
export function registerExternalTurn(sessionId: string, state: ExternalTurnTransient): void {
  externalTurnRegistry.set(sessionId, state);
}

/** 读取指定会话当前活跃的外部瞬态回合状态（未在外部回合内返回 undefined）。 */
export function getExternalTurn(sessionId: string): ExternalTurnTransient | undefined {
  return externalTurnRegistry.get(sessionId);
}

/** 仅当 turnId 匹配时清理指定会话的外部瞬态回合，防止旧请求误删新请求状态。 */
export function clearExternalTurn(sessionId: string, turnId: string): void {
  if (externalTurnRegistry.get(sessionId)?.turnId === turnId) externalTurnRegistry.delete(sessionId);
}

/** 判断指定会话当前是否正处于外部 API 自动回复推理回合中。 */
export function isExternalTurnRunning(sessionId: string): boolean { return externalTurnRegistry.has(sessionId); }

/** 判断会话是否属于外部不可信客户沙箱受众（工作区 API、异步外部客户或活跃外部回合）。 */
export function isExternalCustomerSession(session: SessionInstance | undefined): boolean {
  if (session === undefined) return false;
  return externalTurnRegistry.has(session.row.id)
    || session.读取扩展数据('sessionAudience') === 'external'
    || session.读取扩展数据('channel') === 'workspace-api';
}

/** 判断会话是否为非主人用户发起（外部客户、非主人飞书成员或外部绑定机器人）。 */
export function isNonMasterSession(input: {
  readonly config?: ConfigSnapshot;      /** 全局配置快照 */
  readonly session?: SessionInstance;    /** 可选会话实例 */
  readonly botId?: string;               /** 目标机器人 ID */
}): boolean {
  if (isExternalCustomerSession(input.session)) return true;
  if (input.session?.读取扩展数据('isOwner') === false) return true;
  return isExternalFeishuBoundBot({ config: input.config, botId: input.botId });
}

/** 解析当前机器人的长期记忆隔离目录名（绑定外部飞书 ID 隔离到 bot_<id>，其余归入 master）。 */
export function resolveMemoryScope(input: {
  readonly config?: ConfigSnapshot;    /** 全局配置快照 */
  readonly botId?: string;             /** 当前会话归属机器人 ID */
}): string {
  const cleanId = typeof input.botId === 'string' ? input.botId.trim() : '';
  if (isExternalFeishuBoundBot({ config: input.config, botId: cleanId })) {
    const safeBot = sanitizeChannelSegment(cleanId);
    if (safeBot.length > 0) return `bot_${safeBot}`;
  }
  return 'master';
}

/** 按会话受众与主人身份严格解析记忆隔离域：外部客户返回空串禁用记忆，非主人绝不落入 master。 */
export function resolveSessionMemoryScope(input: {
  readonly config?: ConfigSnapshot;      /** 全局配置快照 */
  readonly session?: SessionInstance;    /** 当前会话实例 */
  readonly botId?: string;               /** 当前会话归属机器人 ID */
}): string {
  if (isExternalCustomerSession(input.session)) return '';
  const cleanId = typeof input.botId === 'string' ? input.botId.trim() : '';
  if (isExternalFeishuBoundBot({ config: input.config, botId: cleanId })) {
    const safeBot = sanitizeChannelSegment(cleanId);
    return safeBot.length > 0 ? `bot_${safeBot}` : 'guest_external';
  }
  if (input.session?.读取扩展数据('isOwner') === false) {
    return `guest_${sanitizeChannelSegment(cleanId) || 'default'}`;
  }
  return 'master';
}

/** 解析平铺的 channels 一级子目录名（ch_feishu_<botId> / ch_bot_<botId> / sc_<botId> / ws_<wsId>）。 */
export function resolveChannelDirName(input: {
  readonly botId: string;           /** 机器人 ID */
  readonly channel?: string;        /** 来源渠道标识 */
  readonly workspaceId?: string;    /** 工作区标识 */
  readonly silent?: boolean;        /** 是否静默后台调度 */
}): string {
  const safeBot = sanitizeChannelSegment(input.botId);
  if (safeBot.length === 0) return '';
  const ch = typeof input.channel === 'string' ? input.channel.trim().toLowerCase() : 'web';
  if (input.silent === true || ch === 'scheduler') return `sc_${safeBot}`;
  if (ch === 'workspace') return `ws_${sanitizeChannelSegment(input.workspaceId || 'default') || 'default'}`;
  return ch === 'feishu' ? `ch_feishu_${safeBot}` : `ch_bot_${safeBot}`;
}


// ======================================= 2. 聚焦画布（Focus Board）读写、5 卡限流与物理镜像 =======================================

/** 订阅聚焦画布变更事件（返回取消订阅函数）。 */
export function subscribeFocusChanges(
  fn: (payload: { readonly scopeId: string; readonly updatedAt: number }) => void,
): () => void { return focusChangeTopic.subscribe(fn); }

/** 订阅聚焦画布视口缩放/居中指令事件。 */
export function subscribeFocusViewport(fn: (payload: FocusViewportCommand) => void): () => void {
  return focusViewportTopic.subscribe(fn);
}

/** 向前端实时广播聚焦画布视口缩放与焦点居中指令。 */
export function emitFocusViewportCommand(command: Omit<FocusViewportCommand, 'at'>): FocusViewportCommand {
  const payload: FocusViewportCommand = { ...command, at: Date.now() };
  focusViewportTopic.emit(payload);
  return payload;
}

/** 订阅前端全局界面自控指令事件。 */
export function subscribeUiControlCommands(fn: (payload: UiControlCommand) => void): () => void {
  return uiControlTopic.subscribe(fn);
}

/** 向前端广播界面自控指令。 */
export function emitUiControlCommand(command: Omit<UiControlCommand, 'at'>): UiControlCommand {
  const payload: UiControlCommand = { ...command, at: Date.now() };
  uiControlTopic.emit(payload);
  return payload;
}

/** 构造指定机器人在 web_preferences 表中的聚焦画布键名。 */
export function buildFocusPrefKey(botId: string): string { return `focus_board:${cleanText(botId, 'default')}`; }

/** 将聚焦画布同步镜像写入对应物理目录（失败不阻断 SQLite 主落盘，严格限制在 `channels/` 内）。 */
function mirrorFocusBoardToDisk(bus: Bus, from: string, state: FocusBoardState): void {
  const isSessionScope = state.botId.startsWith('session:');
  const safeSeg = sanitizeChannelSegment(isSessionScope ? state.botId.slice(8) : state.botId);
  if (safeSeg.length === 0) return;
  try {
    const channelsRoot = bus.CallFn({
      from, plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '解析 channels 根目录以镜像落盘聚焦画布 JSON',
    });
    let targetFile = path.join(channelsRoot, `ch_bot_${safeSeg}`, 'focus.json');
    if (isSessionScope) targetFile = path.join(channelsRoot, 'ws_default', `focus_${safeSeg}.json`);
    if (!pathGuard.严格位于目录内({ rootPath: channelsRoot, targetPath: targetFile, allowRoot: false })) return;
    const stat = pathGuard.安全读取链接状态({ targetPath: targetFile });
    if (stat !== undefined && (stat.isSymbolicLink() || stat.isDirectory())) return;
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch { /* 物理镜像失败不阻断 SQLite 主落盘 */ }
}

/** 规整单张聚焦工作卡片对象（补齐默认 ID、归一化子任务列表、去重知识库 ID 与标签）。 */
export function normalizeSingleFocusCard(raw: unknown, defaultSource: 'ai' | 'user'): FocusCard | undefined {
  if (!recordUtils.isPlainObject(raw)) return undefined;
  const title = str(raw, ['title']);
  if (title.length === 0) return undefined;
  const checklistItemId = str(raw, ['checklistItemId', 'checklist_item_id']);
  const id = str(raw, ['id']) || checklistItemId || `focus_${recordUtils.generateId20()}`;
  const subtasks: FocusSubtask[] = [];
  const rawSubs = Array.isArray(raw.subtasks) ? raw.subtasks : [];
  for (let i = 0; i < rawSubs.length; i += 1) {
    const sub: unknown = rawSubs[i];
    if (typeof sub === 'string' && sub.trim().length > 0) {
      subtasks.push({ id: `sub_${String(i + 1)}`, title: sub.trim(), done: false });
      continue;
    }
    if (!recordUtils.isPlainObject(sub)) continue;
    const subTitle = str(sub, ['title', 'text']);
    if (subTitle.length === 0) continue;
    subtasks.push({ id: str(sub, ['id']) || `sub_${String(i + 1)}`, title: subTitle, done: sub.done === true });
  }
  const source = raw.source === 'user' || raw.source === 'ai' ? raw.source : defaultSource;
  return {
    id, title, summary: str(raw, ['summary', 'description']),
    isOverflowBucket: raw.isOverflowBucket === true || title === '混杂',
    checklistItemId, subtasks,
    knowledgeIds: recordUtils.规整去重标识列表({ rawList: raw.knowledgeIds }),
    tags: recordUtils.规整去重标识列表({ rawList: raw.tags }),
    source, updatedAt: finiteNum(raw.updatedAt, Date.now()),
  };
}

/** 强约束最多 5 张聚焦卡：超过 5 张时保留前 4 张，其余收敛为第 5 张「混杂」卡并生成过载提醒。 */
export function enforceMaxFiveFocusCards(rawList: readonly (FocusCard | undefined)[]): {
  readonly activeCards: readonly FocusCard[];    /** 收敛后的最多 5 张聚焦卡 */
  readonly overloadWarning: boolean;             /** 是否触发过载提醒 */
  readonly overloadMessage: string;              /** 过载提醒文案 */
} {
  const clean: FocusCard[] = [];
  const seenIds = new Set<string>();
  for (const card of rawList) {
    if (card === undefined || seenIds.has(card.id)) continue;
    seenIds.add(card.id);
    clean.push(card);
  }
  if (clean.length <= MAX_FOCUS_ACTIVE_CARDS) {
    return { activeCards: clean, overloadWarning: false, overloadMessage: '' };
  }
  const primary = clean.slice(0, MAX_FOCUS_ACTIVE_CARDS - 1);
  const rest = clean.slice(MAX_FOCUS_ACTIVE_CARDS - 1);
  const mergedKnowledge = new Set<string>();
  const mergedTags = new Set<string>();
  const mergedSubtasks = rest.map((item, i) => {
    for (const kid of item.knowledgeIds) mergedKnowledge.add(kid);
    for (const tag of item.tags) mergedTags.add(tag);
    return { id: item.id || `misc_${String(i + 1)}`, title: item.title, done: false };
  });
  const miscCard: FocusCard = {
    id: 'focus_overflow_misc', title: '混杂',
    summary: `本轮涉及 ${String(clean.length)} 个事项，已将以下 ${String(rest.length)} 项零散事项归入混杂卡，建议先收口核心主题。`,
    isOverflowBucket: true, checklistItemId: '', subtasks: mergedSubtasks,
    knowledgeIds: [...mergedKnowledge], tags: [...mergedTags], source: 'ai', updatedAt: Date.now(),
  };
  return {
    activeCards: [...primary, miscCard], overloadWarning: true,
    overloadMessage: `提醒：您当前关注的事情过多（本轮共 ${String(clean.length)} 项），已保留前 4 个核心主题，其余归入「混杂」卡。`,
  };
}

/** 读取指定机器人的聚焦画布状态（离线或 JSON 损坏时安全返回空状态）。 */
export function readFocusBoardState(input: {
  readonly bus: Bus;         /** 总线门面 */
  readonly from: string;     /** 调用源插件 */
  readonly botId: string;    /** 目标机器人 ID */
}): FocusBoardState {
  const cleanBotId = recordUtils.readNonEmptyText({ value: input.botId, fallback: 'default' });
  const empty: FocusBoardState = {
    botId: cleanBotId, activeCards: [], hiddenCards: [],
    overloadWarning: false, overloadMessage: '', updatedAt: 0, turnSessionId: '',
  };
  const rawJson = readWebPrefJson(input.bus, input.from, buildFocusPrefKey(cleanBotId), '读取机器人聚焦画布持久化状态');
  if (rawJson === undefined) return empty;
  try {
    const parsed = recordUtils.toPlainObject(JSON.parse(rawJson));
    const normList = (arr: unknown): FocusCard[] => (Array.isArray(arr) ? arr : [])
      .map((item) => normalizeSingleFocusCard(item, 'ai')).filter((it): it is FocusCard => it !== undefined);
    return {
      botId: cleanBotId, activeCards: normList(parsed.activeCards), hiddenCards: normList(parsed.hiddenCards),
      overloadWarning: parsed.overloadWarning === true, overloadMessage: str(parsed, ['overloadMessage']),
      updatedAt: finiteNum(parsed.updatedAt, 0), turnSessionId: str(parsed, ['turnSessionId']),
    };
  } catch { return empty; }
}

/** 持久化写入聚焦画布状态，同步镜像物理 focus.json 并向 SSE 订阅方广播变更。 */
export function writeFocusBoardState(input: {
  readonly bus: Bus;                  /** 总线门面 */
  readonly from: string;              /** 调用源插件 */
  readonly state: FocusBoardState;    /** 待写入的聚焦画布状态 */
}): void {
  const cleanBotId = recordUtils.readNonEmptyText({ value: input.state.botId, fallback: 'default' });
  const state = cleanBotId === input.state.botId ? input.state : { ...input.state, botId: cleanBotId };
  if (!upsertWebPrefJson(input.bus, input.from, buildFocusPrefKey(cleanBotId), state, '持久化机器人聚焦画布亮起与隐藏卡片状态')) return;
  mirrorFocusBoardToDisk(input.bus, input.from, state);
  focusChangeTopic.emit({ scopeId: cleanBotId, updatedAt: state.updatedAt || Date.now() });
}

/** 切换新一轮聚焦卡片：前序旧卡自动隐藏进 hiddenCards（绝不删除）。 */
export function applyNextTurnFocus(input: {
  readonly bus: Bus;                           /** 总线门面 */
  readonly from: string;                       /** 调用源插件 */
  readonly botId: string;                      /** 目标机器人 ID */
  readonly nextCards: readonly FocusCard[];    /** 新一轮待亮起卡片 */
  readonly turnSessionId?: string;             /** 可选本轮会话 ID */
}): FocusBoardState {
  const prev = readFocusBoardState({ bus: input.bus, from: input.from, botId: input.botId });
  const capped = enforceMaxFiveFocusCards(input.nextCards);
  const nextActiveIds = new Set(capped.activeCards.map((c) => c.id));
  const nextActiveTitles = new Set(capped.activeCards.map((c) => c.title));
  const nextHidden: FocusCard[] = [];
  const seen = new Set<string>();
  for (const oldCard of [...prev.activeCards, ...prev.hiddenCards]) {
    const skip = oldCard.isOverflowBucket || nextActiveIds.has(oldCard.id)
      || nextActiveTitles.has(oldCard.title) || seen.has(oldCard.id);
    if (skip) continue;
    seen.add(oldCard.id);
    nextHidden.push(oldCard);
  }
  const nextState: FocusBoardState = {
    botId: prev.botId, activeCards: capped.activeCards, hiddenCards: nextHidden.slice(0, 60),
    overloadWarning: capped.overloadWarning, overloadMessage: capped.overloadMessage,
    updatedAt: Date.now(), turnSessionId: input.turnSessionId || '',
  };
  writeFocusBoardState({ bus: input.bus, from: input.from, state: nextState });
  return nextState;
}


// =================================== 3. 多 AI 群聊（Group Rooms）、实时状态事件与代理 Webhook 推送 ===================================

/** 清理指定会话中已超时的正在处理成员并返回当前有效清单。 */
export function readActiveTypers(input: { readonly botId: string /** 目标机器人或群聊 ID */ }): readonly ActiveTyperMember[] {
  const bucket = activeTypersByBotId.get(input.botId);
  if (bucket === undefined || bucket.size === 0) return [];
  const now = Date.now();
  const list: ActiveTyperMember[] = [];
  for (const [k, item] of bucket.entries()) {
    if (item.expiresAt <= now) { clearTimeout(item.timer); bucket.delete(k); continue; }
    list.push({ id: item.id, name: item.name, sessionId: item.sessionId });
  }
  if (bucket.size === 0) activeTypersByBotId.delete(input.botId);
  return list;
}

/** 读取全站所有会话当前正在处理成员快照（供 SSE 建连首帧同步）。 */
export function readAllActiveTypersSnapshot(): Record<string, readonly ActiveTyperMember[]> {
  const snap: Record<string, readonly ActiveTyperMember[]> = {};
  for (const botId of [...activeTypersByBotId.keys()]) {
    const members = readActiveTypers({ botId });
    if (members.length > 0) snap[botId] = members;
  }
  return snap;
}

/** 广播指定会话的正在处理成员清单变更。 */
function broadcastTypingChanged(botId: string): void {
  if (chatTypingTopic.size() > 0) chatTypingTopic.emit({ botId, members: readActiveTypers({ botId }), at: Date.now() });
}

/** 订阅全站「正在处理/敲键盘」状态变更事件。 */
export function subscribeChatTypingEvents(listener: (payload: ChatTypingEvent) => void): () => void {
  return chatTypingTopic.subscribe(listener);
}

/** 标记指定会话的某个 AI 成员开始处理消息（自动覆盖旧定时器）。 */
export function markChatTypingStarted(input: {
  readonly botId: string;         /** 目标机器人或群聊 ID */
  readonly memberId: string;      /** 成员 ID */
  readonly memberName: string;    /** 成员名称 */
  readonly sessionId?: string;    /** 可选关联会话 ID */
}): void {
  const botId = String(input.botId || '').trim();
  const name = String(input.memberName || input.memberId || '').trim();
  if (botId.length === 0 || name.length === 0) return;
  const key = String(input.memberId || name).trim().toLowerCase();
  let bucket = activeTypersByBotId.get(botId);
  if (bucket === undefined) { bucket = new Map(); activeTypersByBotId.set(botId, bucket); }
  const prev = bucket.get(key);
  if (prev !== undefined) clearTimeout(prev.timer);
  const expiresAt = Date.now() + TYPING_TTL_MS;
  const timer = setTimeout(() => {
    const curBucket = activeTypersByBotId.get(botId);
    const cur = curBucket?.get(key);
    if (cur !== undefined && cur.expiresAt <= Date.now()) {
      curBucket?.delete(key);
      if (curBucket !== undefined && curBucket.size === 0) activeTypersByBotId.delete(botId);
      broadcastTypingChanged(botId);
    }
  }, TYPING_TTL_MS + 200);
  if (typeof timer.unref === 'function') timer.unref();
  bucket.set(key, {
    id: String(input.memberId || name).trim(), name, sessionId: String(input.sessionId || '').trim(), expiresAt, timer,
  });
  broadcastTypingChanged(botId);
}

/** 清除指定会话某 AI 成员的正在处理状态并释放定时器。 */
export function markChatTypingCleared(input: {
  readonly botId: string;          /** 目标机器人或群聊 ID */
  readonly memberId?: string;      /** 可选成员 ID */
  readonly memberName?: string;    /** 可选成员名称 */
}): void {
  const botId = String(input.botId || '').trim();
  const bucket = activeTypersByBotId.get(botId);
  if (botId.length === 0 || bucket === undefined) return;
  const k1 = String(input.memberId || '').trim().toLowerCase();
  const k2 = String(input.memberName || '').trim().toLowerCase();
  let changed = false;
  for (const [k, item] of bucket.entries()) {
    const hitId = k1.length > 0 && (k === k1 || item.id.toLowerCase() === k1);
    const hitName = k2.length > 0 && item.name.toLowerCase() === k2;
    if (hitId || hitName) { clearTimeout(item.timer); bucket.delete(k); changed = true; }
  }
  if (bucket.size === 0) activeTypersByBotId.delete(botId);
  if (changed) broadcastTypingChanged(botId);
}

/** 订阅全站新聊天消息入库事件（返回取消订阅函数）。 */
export function subscribeChatMessageEvents(
  listener: (payload: { readonly botId: string; readonly at: number }) => void,
): () => void { return chatMessageTopic.subscribe(listener); }

/** 广播某机器人/群聊刚写入新聊天消息（触发前端实时刷新聊天流与侧栏排序）。 */
export function notifyChatMessageCreated(input: { readonly botId: string /** 目标机器人或群聊 ID */ }): void {
  if (chatMessageTopic.size() > 0) chatMessageTopic.emit({ botId: input.botId, at: Date.now() });
}

/** 清洗群聊/机器人显示名称，若不含任何真实中英文或数字字符则返回空串。 */
export function sanitizeGroupName(raw: string): string {
  if (typeof raw !== 'string') return '';
  let noCtrl = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || (code >= 0x200b && code <= 0x200d) || code === 0xfeff) continue;
    noCtrl += ch;
  }
  const cleaned = noCtrl.replace(/[/\\:*?"<>|]/gu, '').replace(/\s+/gu, ' ')
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '').trim().slice(0, 48);
  return cleaned.length > 0 && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
}

/** 生成带 6 位随机小写字母数字后缀的安全群聊 ID（如 group_k7m2px）。 */
function generateRandomGroupId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) suffix += alphabet[bytes[i] % alphabet.length];
  return `group_${suffix}`;
}

/** 校验并规整单个群聊成员配置（兼容 botId / workerId / webhook 多字段别名）。 */
export function normalizeGroupMember(raw: unknown): GroupMember | undefined {
  if (!recordUtils.isPlainObject(raw)) return undefined;
  const name = str(raw, ['name']);
  const botId = str(raw, ['botId', 'bot_id']);
  let id = str(raw, ['id']) || botId;
  if (id.length === 0 && name.length > 0) id = `m_${recordUtils.generateId20().slice(-8)}`;
  if (id.length === 0 || name.length === 0) return undefined;
  const rawMode = str(raw, ['mode']).toLowerCase();
  let mode: 'bot' | 'relay' | 'webhook' = 'relay';
  if (rawMode === 'webhook' || rawMode === 'bot') mode = rawMode;
  return {
    id, botId, name, mode,
    workerId: str(raw, ['workerId', 'worker_id']),
    webhookUrl: str(raw, ['webhookUrl', 'webhook_url', 'url']),
    webhookProxy: str(raw, ['webhookProxy', 'webhook_proxy', 'proxy']),
    webhookToken: str(raw, ['webhookToken', 'webhook_token', 'token']),
    enabled: raw.enabled !== false,
  };
}

/** 校验并规整单个群聊房间配置（清洗群名、去重成员并钳位 maxAiHops）。 */
export function normalizeGroupRoom(raw: unknown): GroupRoom | undefined {
  if (!recordUtils.isPlainObject(raw)) return undefined;
  const name = sanitizeGroupName(str(raw, ['name']));
  if (name.length === 0) return undefined;
  const id = str(raw, ['id']) || generateRandomGroupId();
  if (!/^[a-zA-Z0-9_\u4e00-\u9fa5-]{2,48}$/u.test(id)) return undefined;
  const members: GroupMember[] = [];
  const seenIds = new Set<string>();
  for (const item of Array.isArray(raw.members) ? raw.members : []) {
    const m = normalizeGroupMember(item);
    if (m === undefined || seenIds.has(m.id)) continue;
    seenIds.add(m.id);
    members.push(m);
  }
  let maxAiHops = DEFAULT_MAX_AI_HOPS;
  const rawHops = raw.maxAiHops;
  if (typeof rawHops === 'number' && Number.isInteger(rawHops) && rawHops >= 0 && rawHops <= 10) {
    maxAiHops = rawHops;
  }
  const nowMs = Date.now();
  return {
    id, name, members, maxAiHops,
    createdAt: finiteNum(raw.createdAt, nowMs), updatedAt: finiteNum(raw.updatedAt, nowMs),
  };
}

/** 对返回前端的群配置脱敏（遮蔽 webhookToken 原文，严禁外泄密钥）。 */
export function maskGroupRoomForClient(room: GroupRoom): GroupRoom {
  const members = room.members.map((m) => {
    const webhookToken = m.webhookToken.length > 0 ? '******' : '';
    return { ...m, webhookToken };
  });
  return { ...room, members };
}

/** 从 SQLite web_preferences 读取全部多 AI 群聊配置清单。 */
export function readGroupRooms(input: { readonly bus: Bus; readonly from: string }): readonly GroupRoom[] {
  const rawJson = readWebPrefJson(input.bus, input.from, GROUP_ROOMS_PREF_KEY, '读取多 AI 群聊持久化配置清单');
  if (rawJson === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => normalizeGroupRoom(item)).filter((it): it is GroupRoom => it !== undefined);
  } catch { return []; }
}

/** 持久化保存多 AI 群聊配置清单至 SQLite web_preferences。 */
export function writeGroupRooms(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly from: string;                   /** 调用源插件 */
  readonly rooms: readonly GroupRoom[];    /** 最新群聊配置列表 */
}): void {
  upsertWebPrefJson(input.bus, input.from, GROUP_ROOMS_PREF_KEY, input.rooms, '持久化多 AI 群聊配置至 web_preferences');
}

/** 判断某 AI 回复是否为静默跳过指令（[PASS] / SKIP 等），避免群聊灌水。 */
export function isPassReply(rawText: string): boolean {
  const trimmed = String(rawText || '').trim();
  return trimmed.length === 0 || /^\[?(PASS|SKIP|SILENT|无补充|暂不发言)\]?$/iu.test(trimmed);
}

/** 按 @点名 或全员广播规则解析本条群消息需要触达的目标成员列表。 */
export function resolveTargetMembers(input: {
  readonly room: GroupRoom;             /** 群聊配置对象 */
  readonly text: string;                /** 消息正文 */
  readonly excludeMemberId?: string;    /** 可选排除的发言成员 ID */
}): readonly GroupMember[] {
  const active = input.room.members.filter((m) => m.enabled && m.id !== input.excludeMemberId);
  if (active.length === 0) return [];
  const lowerText = typeof input.text === 'string' ? input.text.toLowerCase() : '';
  const hasMention = (token: string): boolean => {
    if (token.length === 0) return false;
    const needle = `@${token}`;
    const asciiTail = /[a-z0-9_-]$/u.test(token);
    let fromIdx = 0;
    while (fromIdx < lowerText.length) {
      const idx = lowerText.indexOf(needle, fromIdx);
      if (idx < 0) return false;
      const prevChar = idx > 0 ? lowerText[idx - 1] : '';
      const nextChar = lowerText[idx + needle.length] || '';
      const prevBlocked = prevChar.length > 0 && /[a-z0-9._-]/u.test(prevChar);
      const nextBlocked = asciiTail && /[a-z0-9_-]/u.test(nextChar);
      if (!prevBlocked && !nextBlocked) return true;
      fromIdx = idx + 1;
    }
    return false;
  };
  const mentioned = active.filter((m) => (
    hasMention(m.name.trim().toLowerCase())
    || hasMention(m.id.trim().toLowerCase())
    || hasMention(m.workerId.trim().toLowerCase())
  ));
  return mentioned.length > 0 ? mentioned : active;
}

/** 向外部 Webhook 成员发送 JSON 推送（原生支持 HTTP 代理，如 Clash `http://127.0.0.1:7892`）。 */
export async function dispatchWebhookWithProxy(input: {
  readonly url: string;                         /** Webhook 目标地址 */
  readonly proxy?: string;                      /** 可选代理地址 */
  readonly token?: string;                      /** 可选鉴权令牌 */
  readonly payload: Record<string, unknown>;    /** 推送 JSON 载荷 */
}): Promise<{
  readonly ok: boolean;          /** 推送是否成功 */
  readonly status: number;       /** HTTP 响应状态码 */
  readonly replyText: string;    /** 可选同步回复文本 */
  readonly error: string;        /** 脱敏后的错误摘要 */
}> {
  const cleanUrl = typeof input.url === 'string' ? input.url.trim() : '';
  if (!/^https?:\/\//iu.test(cleanUrl)) {
    return { ok: false, status: 0, replyText: '', error: 'webhookUrl 必须以 http:// 或 https:// 开头' };
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
  const cleanTok = typeof input.token === 'string' ? input.token.trim() : '';
  if (cleanTok.length > 0) {
    headers.Authorization = /^Bearer\s+/iu.test(cleanTok) ? cleanTok : `Bearer ${cleanTok}`;
  }
  const init: RequestInit & { proxy?: string } = {
    method: 'POST', headers, body: JSON.stringify(input.payload), signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  };
  const cleanProxy = typeof input.proxy === 'string' ? input.proxy.trim() : '';
  const lowerProxy = cleanProxy.toLowerCase();
  if (cleanProxy.length > 0 && lowerProxy !== 'direct' && lowerProxy !== 'none') {
    if (!/^https?:\/\//iu.test(cleanProxy)) {
      return { ok: false, status: 0, replyText: '', error: 'webhookProxy 仅支持 http:// 或 https:// 代理' };
    }
    init.proxy = cleanProxy;
  }
  let res: Response;
  let rawBody: string;
  try { res = await fetch(cleanUrl, init); rawBody = await res.text(); }
  catch (err) { return { ok: false, status: 0, replyText: '', error: recordUtils.getErrorMessage(err) }; }

  let replyText = '';
  if (res.ok && rawBody.trim().length > 0) {
    try { replyText = str(recordUtils.toPlainObject(JSON.parse(rawBody)), ['reply', 'text', 'message', 'content']); }
    catch { /* 非 JSON 回执视为投递确认 */ }
  }
  let detail = '';
  if (!res.ok && rawBody.trim().length > 0) {
    detail = `: ${recordUtils.scrubSecretText({ text: rawBody }).trim().slice(0, 160)}`;
  }
  const error = res.ok ? '' : `HTTP ${String(res.status)}${detail}`;
  return { ok: res.ok, status: res.status, replyText, error };
}

/** 统一从工具/HTTP/中继载荷中解析 `FeishuSendFileInput` 全媒体发送参数（消除多端字段解析重复）。 */
export function buildFeishuSendFileArgs(
  body: Record<string, unknown>,
  base: {
    readonly chatId: string;                     /** 目标飞书聊天或用户 ID */
    readonly appId?: string;                     /** 可选默认应用 ID */
    readonly botId?: string;                     /** 可选默认机器人 ID */
    readonly sessionId?: string;                 /** 可选会话 ID */
    readonly workspace?: string;                 /** 可选工作区名 */
    readonly replyToMessageId?: string;          /** 可选引用消息 ID */
    readonly defaultAsImage?: boolean;           /** 默认是否强制图片模式 */
    readonly allowTrustedLocalPath: boolean;     /** 是否允许读取受信任本地路径 */
    readonly defaultRecordToWeb: boolean;        /** 默认是否同步 Web 留痕 */
  },
): FeishuSendFileInput {
  const opt = (keys: readonly string[]): string | undefined => str(body, keys) || undefined;
  const rawType = str(body, ['msgType', 'msg_type']).toLowerCase();
  let msgType: FeishuSendFileInput['msgType'];
  if (rawType === 'auto' || rawType === 'image' || rawType === 'file'
    || rawType === 'audio' || rawType === 'media' || rawType === 'post') msgType = rawType;
  let content: string | undefined;
  for (const k of ['content', 'textContent', 'text_content']) {
    if (typeof body[k] === 'string' && body[k].length > 0) { content = body[k]; break; }
  }
  const rawDur = body.durationMs ?? body.duration_ms;
  let durationMs: number | undefined;
  if (typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0) durationMs = Math.trunc(rawDur);
  const rawAsImg = body.asImage ?? body.as_image;
  const rawAsFile = body.asFile ?? body.as_file;
  const rawRec = body.recordToWeb ?? body.record_to_web;
  return {
    chatId: base.chatId, msgType, content, durationMs,
    appId: base.appId ?? opt(['appId', 'app_id']),
    botId: base.botId ?? opt(['botId', 'bot_id']),
    sessionId: base.sessionId ?? opt(['sessionId', 'session_id']),
    replyToMessageId: base.replyToMessageId ?? opt(['replyToMessageId', 'reply_to_message_id']),
    fileName: opt(['fileName', 'file_name', 'filename']),
    filePath: opt(['filePath', 'file_path', 'path']),
    workspace: opt(['workspace']) ?? base.workspace,
    base64: opt(['base64', 'dataBase64', 'data_base64', 'contentBase64', 'content_base64', 'dataUrl', 'data_url']),
    attachmentId: opt(['attachmentId', 'attachment_id']),
    url: opt(['url', 'fileUrl', 'file_url', 'imageUrl', 'image_url']),
    asImage: typeof rawAsImg === 'boolean' ? rawAsImg : (base.defaultAsImage || undefined),
    asFile: typeof rawAsFile === 'boolean' ? rawAsFile : undefined,
    caption: opt(['caption', 'text']), title: opt(['title']),
    coverBase64: opt(['coverBase64', 'cover_base64']), coverPath: opt(['coverPath', 'cover_path']),
    allowTrustedLocalPath: base.allowTrustedLocalPath,
    recordToWeb: typeof rawRec === 'boolean' ? rawRec : base.defaultRecordToWeb,
  };
}

/** 单次查询 `bot_messages` 聚合出各单聊/群聊最近一条消息时间与预览摘要（零新表）。 */
export function readLastActivityByBotId(input: {
  readonly bus: Bus;        /** 总线门面 */
  readonly from: string;    /** 调用源插件 */
}): Map<string, { readonly lastMessageAt: number; readonly lastMessagePreview: string }> {
  const map = new Map<string, { readonly lastMessageAt: number; readonly lastMessagePreview: string }>();
  let rows: readonly Record<string, unknown>[];
  try {
    if (!isStoreOnline(input.bus, input.from, '读取最近消息活跃时间前检测 store 是否在线')) return map;
    rows = input.bus.CallFn({
      from: input.from, plugin: 'store', fn: 'queryAll',
      args: [{
        sql: 'SELECT m1.bot_id AS bot_id, MAX(m1.created_at) AS last_at, '
          + '(SELECT m2.content FROM bot_messages m2 WHERE m2.bot_id = m1.bot_id '
          + 'ORDER BY m2.created_at DESC, m2.id DESC LIMIT 1) AS last_content '
          + 'FROM bot_messages m1 GROUP BY m1.bot_id',
        params: [],
      }],
      reason: '聚合单聊与群聊最近一条消息时间与预览',
    });
  } catch { return map; }
  for (const row of rows) {
    const botId = str(row, ['bot_id']);
    const lastAt = Number(row.last_at) || 0;
    if (botId.length === 0 || lastAt <= 0) continue;
    const rawContent = typeof row.last_content === 'string' ? row.last_content : '';
    const preview = rawContent.replace(/[#*`>\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 60);
    map.set(botId, { lastMessageAt: lastAt, lastMessagePreview: preview });
  }
  return map;
}
