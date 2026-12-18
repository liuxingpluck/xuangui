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
export const MAX_FOCUS_SUBTASK_DEPTH = 4;
export const MAX_FOCUS_TURN_SNAPSHOTS = 50;
export const GROUP_ROOMS_PREF_KEY = 'group_rooms_config';
export const DEFAULT_MAX_AI_HOPS = 2;
const WEBHOOK_TIMEOUT_MS = 25_000;
const TYPING_TTL_MS = 90_000;
const FOCUS_TITLE_MAX_UNITS = 8;
const TRACE_FOCUS_TITLE_MAX_UNITS = 16;
const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const TOPIC_PUNCT_OR_SPACE_RE = /^[\p{P}\p{S}\s]+$/u;
const LEADING_TITLE_INDEX_RE = /^(?:(?:步骤|step)\s*\d+[\s.:：、-]*|\(?\d+(?:\.\d+)*\)?[.)、:：\s-]+|[①-⑳⑴-⒇•·▪▫-]\s*)+/iu;
const SYNTHETIC_FOCUS_HEADER_RE = /^\[当前画布聚焦工作卡：[^\n\]]*\]\s*/u;
const SYNTHETIC_REPLY_HEADER_RE = /^【回复的消息：[^\n】]*】\s*/u;
const SYNTHETIC_REPLY_MULTILINE_HEADER_RE = /^【回复的消息：[^】]{0,1200}】\s*/u;
const SYNTHETIC_BARE_REPLY_HEADER_RE = /^(?:回复的消息|引用消息)[：:][^\n]*(?:\n|$)/u;
const ALLOWED_CAUSAL_ROLES = new Set<NonNullable<FocusSubtask['causalRole']>>([
  'root', 'cause_pos', 'cause_neg', 'axiom', 'gap',
]);
const ORAL_TITLE_PREFIX_RE = new RegExp(
  '^(?:(?:首先是我该怎么去?|首先是我|首先是|首先|我看到那个|我看到|我想问一下|我想问|请问一下|请问|请帮我|帮我|麻烦'
    + '|那个|就是说|就是|然后呢|然后|嗯+|呃+|额+|啊+)[，,、。\\s]*)+',
  'u',
);
export const EXTERNAL_SAFE_TOOLS = new Set<string>(['submit_reply', 'read_file', 'list_dir', 'search_files']);

/** 聚焦画布子任务条目结构（支持递归 1 -> 1.1 -> 1.1.1 多级树）。 */
export interface FocusSubtask {
  readonly id: string;                                                           /** 子任务唯一标识 */
  readonly title: string;                                                        /** 子任务短标题（严格 <= 8 核心字） */
  readonly done: boolean;                                                        /** 是否已完成 */
  readonly detail?: string;                                                      /** 可选详细说明（点击展开） */
  readonly userNote?: string;                                                    /** 可选人类备注/批注 */
  readonly kind?: 'task' | 'tool' | 'pivot';                                     /** 可选节点类型：任务/工具/拐点 */
  readonly status?: 'pending' | 'running' | 'done' | 'error';                    /** 可选执行状态 */
  readonly causalRole?: 'root' | 'cause_pos' | 'cause_neg' | 'axiom' | 'gap';    /** 可选因果因素角色 */
  readonly dispatcherSessionId?: string;                                         /** 可选关联分配对话会话 ID */
  readonly children?: readonly FocusSubtask[];                                   /** 可选下级子节点树（最多 4 层） */
}

/** 聚焦画布按轮次记录的历史快照结构。 */
export interface FocusTurnSnapshot {
  readonly turnKey: string;                       /** 轮次唯一键（同键覆盖更新） */
  readonly sessionId: string;                     /** 关联会话 ID */
  readonly messageId?: string;                    /** 可选关联消息 ID */
  readonly at: number;                            /** 快照毫秒时间戳 */
  readonly label: string;                         /** 轮次展示标签 */
  readonly activeCards: readonly FocusCard[];     /** 该轮次对应的聚焦卡片列表 */
}

/** 单张聚焦工作卡片结构。 */
export interface FocusCard {
  readonly id: string;                           /** 卡片主键 */
  readonly title: string;                        /** 卡片主题标题 */
  readonly summary: string;                      /** 卡片摘要说明 */
  readonly cardKind?: 'focus' | 'trace';         /** 卡片类型：重点聚焦卡或本轮执行轨迹卡 */
  readonly aiDetail?: string;                    /** 可选 AI 详细分析/执行正文（双栏笔记块之一） */
  readonly userNote?: string;                    /** 可选人类备注/批注（双栏笔记块之二，AI 更新时永久保留） */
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

/** 单渠道聚焦画布概览项。 */
export interface ChannelFocusBoardEntry {
  readonly channelId: string;          /** 渠道（机器人）ID */
  readonly channelName: string;        /** 渠道显示名称 */
  readonly activeCount: number;        /** 当前亮起聚焦卡数量 */
  readonly hiddenCount: number;        /** 待聚焦隐藏池卡片数量 */
  readonly updatedAt: number;          /** 最近更新时间戳 */
  readonly board: FocusBoardState;     /** 渠道完整聚焦画布状态 */
}

/** 跨渠道聚焦检索命中的单张卡片记录。 */
export interface MatchedChannelFocusCard {
  readonly channelId: string;               /** 归属渠道（机器人）ID */
  readonly channelName: string;             /** 归属渠道显示名称 */
  readonly scope: 'active' | 'hidden';      /** 卡片当前所在区域 */
  readonly card: FocusCard;                 /** 命中的聚焦工作卡片 */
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

/** `ui_control` 支持的一级导航页签联合类型。 */
export type UiControlNav = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'model-tree' | 'settings' | 'downloads';

/** `ui_control` 悬浮透明引导气泡的预设视口锚点方位。 */
export type UiGuideBubbleAnchor =
  | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center-top' | 'center-bottom';

/** `ui_control` 悬浮透明引导气泡动作类型。 */
export type UiControlGuideAction = 'show_guide_bubble' | 'clear_guide_bubbles';

/** `ui_control` 展示悬浮透明引导气泡载荷（`show_guide_bubble`）。 */
export interface UiGuideBubblePayload {
  readonly id: string;                      /** 气泡唯一标识（同 ID 覆盖刷新） */
  readonly title: string;                   /** 气泡短标题（<= 12 字） */
  readonly text: string;                    /** 气泡正文说明 */
  readonly anchorSelector?: string;         /** 可选目标元素 CSS 选择器 */
  readonly anchor?: UiGuideBubbleAnchor;    /** 可选预设视口锚点方位 */
  readonly autoDismissMs?: number;          /** 可选自动淡出毫秒数 */
}

/** AI 前后台会话统一操控前端界面的声明式指令。 */
export interface UiControlCommand {
  readonly nav?: UiControlNav;                              /** 切换一级主导航页签 */
  readonly settingsCategory?: string;                       /** 可选跳转的设置子分类 */
  readonly selectBotId?: string;                            /** 可选切换激活的机器人/群 ID */
  readonly workspaceView?: 'chat' | 'focus';                /** 可选切换对话态或聚焦画布态 */
  readonly dockCollapsed?: boolean;                         /** 可选收起或展开画布左侧对话栏 */
  readonly sidebarCollapsed?: boolean;                      /** 可选收起或展开机器人列表侧栏 */
  readonly topicColumnOpen?: boolean;                       /** 可选展开或收起渠道右侧主题竖栏 */
  readonly topicSessionId?: string;                         /** 可选切换到指定话题会话 ID */
  readonly checklistView?: 'quadrant' | 'grid' | 'tree';    /** 可选工作清单视图模式 */
  readonly theme?: 'dark-tech' | 'light';                   /** 可选切换暗黑或护眼浅绿主题 */
  readonly zoom?: number;                                   /** 可选画布目标缩放倍率 */
  readonly zoomAction?: 'in' | 'out' | 'fit' | 'reset';     /** 可选画布相对缩放动作 */
  readonly centerCardId?: string;                           /** 可选画布居中卡片 ID */
  readonly centerTitle?: string;                            /** 可选画布按标题居中卡片 */
  readonly openCardId?: string;                             /** 可选展开右侧详情抽屉的卡片 ID */
  readonly openKnowledgeId?: string;                        /** 可选展开右侧详情抽屉的知识节点 ID */
  readonly checklistSearch?: string;                        /** 可选工作清单关键词过滤 */
  readonly checklistItemId?: string;                        /** 可选选中高亮的工作清单条目 ID */
  readonly knowledgeSearch?: string;                        /** 可选知识库检索关键词 */
  readonly knowledgeDocId?: string;                         /** 可选打开的知识库文档 ID */
  readonly openSessionTraceId?: string;                     /** 可选在工作区打开的 20 位会话轨迹 ID */
  readonly action?: UiControlGuideAction;                   /** 可选悬浮透明引导气泡动作 */
  readonly guideBubble?: UiGuideBubblePayload;              /** 可选展示的悬浮引导气泡载荷 */
  readonly clearGuideBubbleId?: string;                     /** 可选待清除的单条气泡 ID（空串清全部） */
  readonly at: number;                                      /** 派发毫秒时间戳 */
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

/** 构造指定机器人在 web_preferences 表中的聚焦轮次快照键名。 */
export function buildFocusSnapshotsPrefKey(botId: string): string {
  return `focus_snapshots:${cleanText(botId, 'default')}`;
}

/** 规范化单行会话标题：去除换行与冗余空白，最多保留 30 字符（供手动标题与外部客户标识使用）。 */
export function normalizeSessionTitle(rawTitle: string, maxChars = 30): string {
  if (typeof rawTitle !== 'string') return '';
  const singleLine = rawTitle.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return singleLine.slice(0, maxChars).trim();
}

/** 按字形簇统计非标点空白核心字符数，超限时平滑截断并去尾标点（默认对话/主题最多 10 核心字）。 */
export function clampTopicTitleNoPunct(rawTitle: string, maxCoreChars = 10): string {
  if (typeof rawTitle !== 'string') return '';
  const limit = Number.isInteger(maxCoreChars) && maxCoreChars > 0 ? maxCoreChars : 10;
  const flat = rawTitle.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
  if (flat.length === 0) return '';
  let coreCount = 0;
  let out = '';
  for (const { segment } of GRAPHEME_SEGMENTER.segment(flat)) {
    if (TOPIC_PUNCT_OR_SPACE_RE.test(segment)) {
      if (coreCount === 0) continue;
      if (coreCount >= limit) break;
      out += segment;
      continue;
    }
    if (coreCount >= limit) break;
    out += segment;
    coreCount += 1;
  }
  return out.replace(/[\p{P}\p{S}\s]+$/gu, '').trim();
}

/** 当正文非空时，循环剥离开头注入的聚焦工作卡上下文与引用回复系统前缀（含裸前缀）。 */
export function stripLeadingSyntheticHeaders(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  let rest = rawText.trimStart();
  if (rest.length === 0) return '';
  while (rest.length > 0) {
    const next = rest
      .replace(SYNTHETIC_FOCUS_HEADER_RE, '')
      .replace(SYNTHETIC_REPLY_HEADER_RE, '')
      .replace(SYNTHETIC_REPLY_MULTILINE_HEADER_RE, '')
      .replace(SYNTHETIC_BARE_REPLY_HEADER_RE, '')
      .trimStart();
    if (next === rest) break;
    rest = next;
  }
  return rest.trim();
}

/** 剥离常见 Markdown 语法符号（链接/加粗/斜体/代码/删除线/标题与引用前缀），保留纯人话文本。 */
export function stripMarkdownPlain(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  let text = rawText.replace(/\r\n?/gu, '\n').trim();
  if (text.length === 0) return '';
  text = text
    .replace(/\[([^\]]+)\]\([^)\n]*\)/gu, '$1')
    .replace(/\*\*|__|`|~~/gu, '')
    .replace(/\*/gu, '');
  let prev = '';
  while (text !== prev) {
    prev = text;
    text = text.replace(/^[ \t]*(?:#+\s*|>\s*)/gmu, '');
  }
  return text.replace(/^[ \t]+/gmu, '').replace(/[ \t]{2,}/gu, ' ').trim();
}

/** 组合剥离系统合成引用头与 Markdown 语法标记。 */
function cleanPlainCanvasText(rawText: string): string {
  return stripLeadingSyntheticHeaders(stripMarkdownPlain(stripLeadingSyntheticHeaders(rawText)));
}

/** 剥离标题开头常见的口语起手词与语气填充词。 */
export function stripLeadingOralFillers(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  return rawText.replace(ORAL_TITLE_PREFIX_RE, '').trim();
}

/** 判断聚焦卡是否属于本轮 AI 执行步骤轨迹卡（不挤占 5 张重点聚焦卡槽位）。 */
export function isTraceFocusCard(card: Pick<FocusCard, 'id' | 'cardKind'>): boolean {
  return card.cardKind === 'trace' || card.id.startsWith('exec_');
}

/** 先剥离行内 Markdown 标记与前导序号，再按字形簇保留非标点核心字（默认 8 字，轨迹卡可传 16）。 */
export function shortenFocusTitle(rawTitle: string, maxUnits = FOCUS_TITLE_MAX_UNITS): {
  readonly shortTitle: string;     /** 规整后的短标题 */
  readonly overflowed: boolean;    /** 原标题是否超限被截断 */
} {
  const limit = Number.isInteger(maxUnits) && maxUnits > 0 ? maxUnits : FOCUS_TITLE_MAX_UNITS;
  const trimmed = typeof rawTitle === 'string' ? rawTitle.replace(/\s+/gu, ' ').trim() : '';
  const noMarkdown = stripMarkdownPlain(trimmed);
  const stripped = noMarkdown.replace(LEADING_TITLE_INDEX_RE, '').trim();
  const clean = stripped.length > 0 ? stripped : noMarkdown;
  const shortTitle = clampTopicTitleNoPunct(clean, limit);
  const core = clean.replace(/[\p{P}\p{S}\s]/gu, '');
  const overflowed = Array.from(GRAPHEME_SEGMENTER.segment(core)).length > limit;
  return { shortTitle, overflowed };
}

/** 合并原长标题与既有 detail（去重不丢信息）。 */
function mergeSubtaskDetail(rawTitle: string, rawDetail: string): string {
  if (rawDetail.length === 0) return rawTitle;
  if (rawDetail.includes(rawTitle)) return rawDetail;
  return `${rawTitle}\n${rawDetail}`;
}

/** 尝试将超长单行子任务按 `；` / `、` / `|` 拆分为 2~5 项短子句。 */
function splitOverflowTitleIntoParts(rawTitle: string): {
  readonly parentSeed: string;          /** 拆分后的父节点标题种子 */
  readonly parts: readonly string[];    /** 拆出的短子句列表 */
} | undefined {
  const clean = rawTitle.replace(/\s+/gu, ' ').trim().replace(LEADING_TITLE_INDEX_RE, '').trim();
  const colonMatch = /^([^：:]{1,20})[：:](.+)$/u.exec(clean);
  const body = colonMatch !== null ? (colonMatch[2] ?? '').trim() : clean;
  const parts = body.split(/[；;、|｜]+/u).map((seg) => seg.trim()).filter((seg) => seg.length > 0);
  if (parts.length < 2 || parts.length > 5) return undefined;
  let parentSeed = parts[0] ?? clean;
  if (colonMatch !== null) parentSeed = (colonMatch[1] ?? '').trim();
  return { parentSeed, parts };
}

/** 递归规整单条聚焦子任务节点（最多 4 层深，标题严格 <= 8 字且绝不丢失详情）。 */
function normalizeFocusSubtask(
  raw: unknown, idPrefix: string, index: number, depth: number,
): FocusSubtask | undefined {
  const fallbackId = `${idPrefix}_${String(index + 1)}`;
  let id = fallbackId;
  let rawTitle = '';
  let done = false;
  let rawDetail = '';
  let userNote = '';
  let kind: FocusSubtask['kind'];
  let status: FocusSubtask['status'];
  let causalRole: FocusSubtask['causalRole'];
  let dispatcherSessionId = '';
  let rawChildren: unknown[] = [];

  if (typeof raw === 'string') {
    rawTitle = raw.trim();
  } else if (recordUtils.isPlainObject(raw)) {
    id = str(raw, ['id']) || fallbackId;
    rawTitle = str(raw, ['title', 'text']);
    rawDetail = str(raw, ['detail', 'details', 'description', 'note']);
    userNote = str(raw, ['userNote', 'user_note']);
    const rawKind = str(raw, ['kind']).toLowerCase();
    if (rawKind === 'task' || rawKind === 'tool' || rawKind === 'pivot') kind = rawKind;
    const rawStatus = str(raw, ['status']).toLowerCase();
    if (rawStatus === 'pending' || rawStatus === 'running' || rawStatus === 'done' || rawStatus === 'error') {
      status = rawStatus;
    }
    const rawCausalRole = str(raw, ['causalRole', 'causal_role']).toLowerCase();
    if (ALLOWED_CAUSAL_ROLES.has(rawCausalRole as NonNullable<FocusSubtask['causalRole']>)) {
      causalRole = rawCausalRole as NonNullable<FocusSubtask['causalRole']>;
    }
    done = raw.done === true || status === 'done';
    dispatcherSessionId = str(raw, ['dispatcherSessionId']);
    if (Array.isArray(raw.children)) rawChildren = raw.children;
    else if (Array.isArray(raw.subtasks)) rawChildren = raw.subtasks;
  }
  const plainRawTitle = stripMarkdownPlain(rawTitle);
  if (plainRawTitle.length === 0) return undefined;

  let children: FocusSubtask[] = [];
  if (depth < MAX_FOCUS_SUBTASK_DEPTH && rawChildren.length > 0) {
    for (let i = 0; i < rawChildren.length; i += 1) {
      const child = normalizeFocusSubtask(rawChildren[i], id, i, depth + 1);
      if (child !== undefined) children.push(child);
    }
  }

  const shortened = shortenFocusTitle(plainRawTitle);
  let title = stripMarkdownPlain(shortened.shortTitle);
  let detail = rawDetail;

  if (shortened.overflowed) {
    let split: ReturnType<typeof splitOverflowTitleIntoParts>;
    if (children.length === 0 && depth < MAX_FOCUS_SUBTASK_DEPTH) split = splitOverflowTitleIntoParts(plainRawTitle);
    if (split !== undefined) {
      title = stripMarkdownPlain(shortenFocusTitle(split.parentSeed).shortTitle) || title;
      children = split.parts
        .map((part, idx) => normalizeFocusSubtask(part, id, idx, depth + 1))
        .filter((item): item is FocusSubtask => item !== undefined);
    } else {
      detail = mergeSubtaskDetail(plainRawTitle, rawDetail);
    }
  }

  return {
    id, title, done,
    ...(detail.length > 0 ? { detail } : {}),
    ...(userNote.length > 0 ? { userNote } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(causalRole !== undefined ? { causalRole } : {}),
    ...(dispatcherSessionId.length > 0 ? { dispatcherSessionId } : {}),
    ...(children.length > 0 ? { children } : {}),
  };
}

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

/** 规整单张聚焦工作卡片对象（补齐默认 ID、识别轨迹卡并规整标题与子任务树、去重知识库 ID 与标签）。 */
export function normalizeSingleFocusCard(raw: unknown, defaultSource: 'ai' | 'user'): FocusCard | undefined {
  if (!recordUtils.isPlainObject(raw)) return undefined;
  const rawTitle = cleanPlainCanvasText(str(raw, ['title']));
  if (rawTitle.length === 0) return undefined;
  const checklistItemId = str(raw, ['checklistItemId', 'checklist_item_id']);
  const id = str(raw, ['id']) || checklistItemId || `focus_${recordUtils.generateId20()}`;
  const isTrace = raw.cardKind === 'trace' || raw.card_kind === 'trace' || id.startsWith('exec_');
  const cardKind: 'focus' | 'trace' = isTrace ? 'trace' : 'focus';
  const isOverflowBucket = raw.isOverflowBucket === true || rawTitle === '混杂';
  let title = rawTitle;
  let summary = cleanPlainCanvasText(str(raw, ['summary', 'description']));
  if (!isOverflowBucket && rawTitle !== '混杂') {
    const maxUnits = isTrace ? TRACE_FOCUS_TITLE_MAX_UNITS : FOCUS_TITLE_MAX_UNITS;
    const shortened = shortenFocusTitle(rawTitle, maxUnits);
    title = stripMarkdownPlain(shortened.shortTitle);
    if (shortened.overflowed && !summary.includes(rawTitle)) {
      summary = summary.length > 0 ? `${rawTitle}：${summary}` : rawTitle;
    }
  }
  const subtasks: FocusSubtask[] = [];
  const rawSubs = Array.isArray(raw.subtasks) ? raw.subtasks : [];
  for (let i = 0; i < rawSubs.length; i += 1) {
    const normSub = normalizeFocusSubtask(rawSubs[i], 'sub', i, 1);
    if (normSub !== undefined) subtasks.push(normSub);
  }
  const aiDetail = str(raw, ['aiDetail', 'ai_detail']);
  const userNote = str(raw, ['userNote', 'user_note']);
  const source = raw.source === 'user' || raw.source === 'ai' ? raw.source : defaultSource;
  const cleanTags = [...new Set(
    recordUtils.规整去重标识列表({ rawList: raw.tags })
      .map((tag) => stripMarkdownPlain(stripLeadingSyntheticHeaders(tag)))
      .filter((tag) => tag.length > 0 && !tag.includes('回复的消息') && !tag.includes('引用消息')),
  )];
  return {
    id, title, summary, cardKind,
    ...(aiDetail.length > 0 ? { aiDetail } : {}),
    ...(userNote.length > 0 ? { userNote } : {}),
    isOverflowBucket, checklistItemId, subtasks,
    knowledgeIds: recordUtils.规整去重标识列表({ rawList: raw.knowledgeIds }),
    tags: cleanTags,
    source, updatedAt: finiteNum(raw.updatedAt, Date.now()),
  };
}

/** 递归收集旧子任务树中全部节点（按 id 建表，同时保留按标题回退表）。 */
function indexSubtasksById(
  items: readonly FocusSubtask[],
  byId: Map<string, FocusSubtask>,
  byTitle: Map<string, FocusSubtask>,
): void {
  for (const item of items) {
    if (item.id.length > 0 && !byId.has(item.id)) byId.set(item.id, item);
    if (item.title.length > 0 && !byTitle.has(item.title)) byTitle.set(item.title, item);
    if (item.children && item.children.length > 0) indexSubtasksById(item.children, byId, byTitle);
  }
}

/** 递归保留既有子任务上的人类批注 `userNote`（AI 更新绝不抹除人工笔记）。 */
export function preserveSubtaskNotes(
  nextSubtasks: readonly FocusSubtask[],
  prevSubtasks: readonly FocusSubtask[],
  opts?: { readonly forcePreserveUserNote?: boolean },
): readonly FocusSubtask[] {
  if (nextSubtasks.length === 0 || prevSubtasks.length === 0) return nextSubtasks;
  const byId = new Map<string, FocusSubtask>();
  const byTitle = new Map<string, FocusSubtask>();
  indexSubtasksById(prevSubtasks, byId, byTitle);
  const forceUser = opts?.forcePreserveUserNote === true;

  const walk = (nodes: readonly FocusSubtask[]): readonly FocusSubtask[] => nodes.map((node) => {
    const prev = byId.get(node.id) ?? byTitle.get(node.title);
    const nextChildren = node.children && node.children.length > 0 ? walk(node.children) : node.children;
    const prevUserNote = prev?.userNote;
    let nextUserNote = node.userNote;
    if (prevUserNote && (forceUser || nextUserNote === undefined)) nextUserNote = prevUserNote;
    if (nextUserNote === node.userNote && nextChildren === node.children) return node;
    return {
      ...node,
      ...(nextUserNote !== undefined && nextUserNote.length > 0 ? { userNote: nextUserNote } : {}),
      ...(nextChildren !== undefined ? { children: nextChildren } : {}),
    };
  });
  return walk(nextSubtasks);
}

/** 保留单张聚焦卡及其子任务树既有的人类 `userNote` 与未显式覆盖的 `aiDetail`。 */
export function preserveFocusCardNotes(
  nextCard: FocusCard,
  existingCards: readonly FocusCard[],
  opts?: { readonly forcePreserveUserNote?: boolean },
): FocusCard {
  if (existingCards.length === 0) return nextCard;
  let prevCard = existingCards.find((c) => c.id === nextCard.id);
  if (prevCard === undefined && nextCard.checklistItemId.length > 0) {
    prevCard = existingCards.find((c) => c.checklistItemId === nextCard.checklistItemId);
  }
  if (prevCard === undefined && !isTraceFocusCard(nextCard)) {
    prevCard = existingCards.find((c) => !c.isOverflowBucket && !isTraceFocusCard(c) && c.title === nextCard.title);
  }
  if (prevCard === undefined) return nextCard;
  const forceUser = opts?.forcePreserveUserNote === true || nextCard.source === 'ai';
  let nextUserNote = nextCard.userNote;
  if (prevCard.userNote && (forceUser || nextUserNote === undefined)) nextUserNote = prevCard.userNote;
  const nextAiDetail = nextCard.aiDetail ?? prevCard.aiDetail;
  const nextSubtasks = preserveSubtaskNotes(nextCard.subtasks, prevCard.subtasks, { forcePreserveUserNote: forceUser });
  return {
    ...nextCard,
    ...(nextAiDetail !== undefined && nextAiDetail.length > 0 ? { aiDetail: nextAiDetail } : {}),
    ...(nextUserNote !== undefined && nextUserNote.length > 0 ? { userNote: nextUserNote } : {}),
    subtasks: nextSubtasks,
  };
}

/** 批量为聚焦卡片列表保留既有 `userNote` 与未覆盖的 `aiDetail`。 */
export function preserveFocusCardsNotes(
  nextCards: readonly FocusCard[],
  existingCards: readonly FocusCard[],
  opts?: { readonly forcePreserveUserNote?: boolean },
): readonly FocusCard[] {
  if (nextCards.length === 0 || existingCards.length === 0) return nextCards;
  return nextCards.map((card) => preserveFocusCardNotes(card, existingCards, opts));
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
    id: 'focus_overflow_misc', title: '混杂', cardKind: 'focus',
    summary: `本轮涉及 ${String(clean.length)} 个事项，已将以下 ${String(rest.length)} 项零散事项归入混杂卡，建议先收口核心主题。`,
    isOverflowBucket: true, checklistItemId: '', subtasks: mergedSubtasks,
    knowledgeIds: [...mergedKnowledge], tags: [...mergedTags], source: 'ai', updatedAt: Date.now(),
  };
  return {
    activeCards: [...primary, miscCard], overloadWarning: true,
    overloadMessage: `提醒：您当前关注的事情过多（本轮共 ${String(clean.length)} 项），已保留前 4 个核心主题，其余归入「混杂」卡。`,
  };
}

/** 保留轨迹卡并仅对非轨迹重点聚焦卡执行 5 卡上限合并（轨迹卡永不挤占 5 张重点卡槽位）。 */
export function enforceFocusSlotsPreservingTrace(rawList: readonly (FocusCard | undefined)[]): {
  readonly activeCards: readonly FocusCard[];    /** 轨迹卡前置且重点卡最多 5 张的亮起列表 */
  readonly overloadWarning: boolean;             /** 重点聚焦卡是否触发过载提醒 */
  readonly overloadMessage: string;              /** 过载提醒文案 */
} {
  const traceCards: FocusCard[] = [];
  const focusCards: FocusCard[] = [];
  const seenIds = new Set<string>();
  for (const card of rawList) {
    if (card === undefined || seenIds.has(card.id)) continue;
    seenIds.add(card.id);
    if (isTraceFocusCard(card)) traceCards.push(card);
    else focusCards.push(card);
  }
  const capped = enforceMaxFiveFocusCards(focusCards);
  return {
    activeCards: [...traceCards, ...capped.activeCards],
    overloadWarning: capped.overloadWarning,
    overloadMessage: capped.overloadMessage,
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

/** 读取指定机器人的聚焦画布按轮次历史快照（最近 50 条，离线或损坏时返回空数组）。 */
export function readFocusTurnSnapshots(input: {
  readonly bus: Bus;         /** 总线门面 */
  readonly from: string;     /** 调用源插件 */
  readonly botId: string;    /** 目标机器人 ID */
}): readonly FocusTurnSnapshot[] {
  const cleanBotId = recordUtils.readNonEmptyText({ value: input.botId, fallback: 'default' });
  const rawJson = readWebPrefJson(
    input.bus, input.from, buildFocusSnapshotsPrefKey(cleanBotId), '读取机器人聚焦画布轮次历史快照',
  );
  if (rawJson === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const out: FocusTurnSnapshot[] = [];
    for (const item of parsed) {
      if (!recordUtils.isPlainObject(item)) continue;
      const turnKey = str(item, ['turnKey']);
      const sessionId = str(item, ['sessionId']) || turnKey;
      if (turnKey.length === 0 || sessionId.length === 0) continue;
      const rawCards = Array.isArray(item.activeCards) ? item.activeCards : [];
      const activeCards = rawCards
        .map((c) => normalizeSingleFocusCard(c, 'ai'))
        .filter((c): c is FocusCard => c !== undefined);
      const messageId = str(item, ['messageId']);
      out.push({
        turnKey, sessionId,
        ...(messageId.length > 0 ? { messageId } : {}),
        at: finiteNum(item.at, 0),
        label: str(item, ['label']) || activeCards[0]?.title || '历史快照',
        activeCards,
      });
    }
    return out.slice(-MAX_FOCUS_TURN_SNAPSHOTS);
  } catch { return []; }
}

/** 记录或按 turnKey 覆盖更新指定机器人的单轮次聚焦画布快照（自动截断保留最近 50 条）。 */
export function recordFocusTurnSnapshot(input: {
  readonly bus: Bus;                             /** 总线门面 */
  readonly from: string;                         /** 调用源插件 */
  readonly botId: string;                        /** 目标机器人 ID */
  readonly sessionId: string;                    /** 关联会话 ID */
  readonly messageId?: string;                   /** 可选关联消息 ID */
  readonly label: string;                        /** 轮次展示标签 */
  readonly activeCards: readonly FocusCard[];    /** 本轮亮起卡片列表 */
  readonly turnKey?: string;                     /** 可选轮次唯一键（默认回退 sessionId） */
  readonly at?: number;                          /** 可选快照时间戳 */
}): void {
  const cleanBotId = recordUtils.readNonEmptyText({ value: input.botId, fallback: 'default' });
  const cleanSessionId = cleanText(input.sessionId);
  const turnKey = cleanText(input.turnKey, cleanSessionId);
  if (turnKey.length === 0) return;
  const cleanMessageId = cleanText(input.messageId);
  const label = cleanText(input.label, input.activeCards[0]?.title || '聚焦快照').slice(0, 32);
  const nextSnap: FocusTurnSnapshot = {
    turnKey, sessionId: cleanSessionId || turnKey,
    ...(cleanMessageId.length > 0 ? { messageId: cleanMessageId } : {}),
    at: finiteNum(input.at, Date.now()),
    label, activeCards: input.activeCards,
  };
  const existing = [...readFocusTurnSnapshots({ bus: input.bus, from: input.from, botId: cleanBotId })];
  const hitIdx = existing.findIndex((item) => item.turnKey === turnKey);
  if (hitIdx >= 0) existing[hitIdx] = nextSnap;
  else existing.push(nextSnap);
  upsertWebPrefJson(
    input.bus, input.from, buildFocusSnapshotsPrefKey(cleanBotId),
    existing.slice(-MAX_FOCUS_TURN_SNAPSHOTS), '持久化机器人聚焦画布轮次演变快照',
  );
}

/** 持久化写入聚焦画布状态，同步记录轮次快照、镜像物理 focus.json 并向 SSE 订阅方广播变更。 */
export function writeFocusBoardState(input: {
  readonly bus: Bus;                                /** 总线门面 */
  readonly from: string;                            /** 调用源插件 */
  readonly state: FocusBoardState;                  /** 待写入的聚焦画布状态 */
  readonly skipSnapshot?: boolean;                  /** 可选跳过写入轮次快照 */
  readonly snapshotCards?: readonly FocusCard[];    /** 可选自定义快照卡片列表 */
  readonly snapshotTurnKey?: string;                /** 可选自定义轮次快照唯一键 */
  readonly snapshotMessageId?: string;              /** 可选轮次关联消息 ID */
  readonly snapshotLabel?: string;                  /** 可选轮次快照展示标签 */
}): void {
  const cleanBotId = recordUtils.readNonEmptyText({ value: input.state.botId, fallback: 'default' });
  const state = cleanBotId === input.state.botId ? input.state : { ...input.state, botId: cleanBotId };
  if (!upsertWebPrefJson(input.bus, input.from, buildFocusPrefKey(cleanBotId), state, '持久化机器人聚焦画布亮起与隐藏卡片状态')) return;
  if (state.turnSessionId.length > 0 && input.skipSnapshot !== true) {
    const snapCards = input.snapshotCards ?? state.activeCards;
    recordFocusTurnSnapshot({
      bus: input.bus, from: input.from, botId: cleanBotId,
      sessionId: state.turnSessionId, messageId: input.snapshotMessageId,
      label: cleanText(input.snapshotLabel, snapCards[0]?.title || '聚焦快照'),
      activeCards: snapCards, turnKey: input.snapshotTurnKey ?? state.turnSessionId,
      at: state.updatedAt || Date.now(),
    });
  }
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
  readonly messageId?: string;                 /** 可选本轮关联消息 ID */
  readonly turnLabel?: string;                 /** 可选本轮快照展示标签 */
  readonly snapshotTurnKey?: string;           /** 可选自定义轮次快照唯一键 */
}): FocusBoardState {
  const prev = readFocusBoardState({ bus: input.bus, from: input.from, botId: input.botId });
  const existingPool = [...prev.activeCards, ...prev.hiddenCards];
  const preservedNextCards = preserveFocusCardsNotes(input.nextCards, existingPool);
  const capped = enforceMaxFiveFocusCards(preservedNextCards);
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
  writeFocusBoardState({
    bus: input.bus, from: input.from, state: nextState,
    snapshotTurnKey: input.snapshotTurnKey, snapshotMessageId: input.messageId, snapshotLabel: input.turnLabel,
  });
  return nextState;
}

/** 递归检测子任务树中是否包含目标关键词（忽略大小写）。 */
function matchesSubtaskTreeKeyword(items: readonly FocusSubtask[], kw: string): boolean {
  for (const item of items) {
    if (item.title.toLowerCase().includes(kw)) return true;
    if (typeof item.detail === 'string' && item.detail.toLowerCase().includes(kw)) return true;
    if (typeof item.userNote === 'string' && item.userNote.toLowerCase().includes(kw)) return true;
    if (item.children && item.children.length > 0 && matchesSubtaskTreeKeyword(item.children, kw)) return true;
  }
  return false;
}

/** 检测单张聚焦工作卡是否命中检索关键词（匹配标题、摘要、双栏笔记、标签及递归子任务树）。 */
function matchesFocusCardKeyword(card: FocusCard, kw: string): boolean {
  if (kw.length === 0) return true;
  if (card.title.toLowerCase().includes(kw) || card.summary.toLowerCase().includes(kw)) return true;
  if (typeof card.aiDetail === 'string' && card.aiDetail.toLowerCase().includes(kw)) return true;
  if (typeof card.userNote === 'string' && card.userNote.toLowerCase().includes(kw)) return true;
  if (card.tags.some((tag) => tag.toLowerCase().includes(kw))) return true;
  return matchesSubtaskTreeKeyword(card.subtasks, kw);
}

/** 扫描全部已配置渠道（含 default）读取聚焦画布状态，支持按关键词跨渠道检索聚焦卡。 */
export function listAllChannelFocusBoards(input: {
  readonly bus: Bus;                   /** 总线门面 */
  readonly from: string;               /** 调用源插件 */
  readonly query?: string;             /** 可选检索关键词（忽略大小写） */
  readonly includeHidden?: boolean;    /** 是否包含待聚焦隐藏池卡片 */
}): {
  readonly channels: readonly ChannelFocusBoardEntry[];         /** 全渠道聚焦画布概览列表 */
  readonly matchedCards: readonly MatchedChannelFocusCard[];    /** 命中的聚焦工作卡片集合 */
} {
  let bots: readonly BotConfig[] = [];
  try {
    const cfg = input.bus.ReadVal({
      from: input.from, plugin: 'resources', key: 'config', reason: '扫描全部已配置渠道的聚焦画布状态',
    });
    if (Array.isArray(cfg?.bots)) bots = cfg.bots;
  } catch { /* 配置未就绪时仅扫描 default 渠道 */ }

  const targets: Array<{ readonly id: string; readonly name: string }> = [];
  const seen = new Set<string>();
  for (const bot of bots) {
    const id = cleanText(bot.id);
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    targets.push({ id, name: cleanText(bot.name, id) });
  }
  if (!seen.has('default')) targets.push({ id: 'default', name: '默认渠道' });

  const kw = cleanText(input.query).toLowerCase();
  const includeHidden = input.includeHidden === true;
  const channels: ChannelFocusBoardEntry[] = [];
  const matchedCards: MatchedChannelFocusCard[] = [];

  for (const target of targets) {
    const board = readFocusBoardState({ bus: input.bus, from: input.from, botId: target.id });
    channels.push({
      channelId: target.id, channelName: target.name,
      activeCount: board.activeCards.length, hiddenCount: board.hiddenCards.length,
      updatedAt: board.updatedAt, board,
    });
    for (const card of board.activeCards) {
      if (matchesFocusCardKeyword(card, kw)) {
        matchedCards.push({ channelId: target.id, channelName: target.name, scope: 'active', card });
      }
    }
    if (!includeHidden) continue;
    for (const card of board.hiddenCards) {
      if (matchesFocusCardKeyword(card, kw)) {
        matchedCards.push({ channelId: target.id, channelName: target.name, scope: 'hidden', card });
      }
    }
  }
  return { channels, matchedCards };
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
    workspace: base.workspace ?? opt(['workspace']),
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
