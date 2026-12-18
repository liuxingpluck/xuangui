/** B1 · 同一作用域内串行分配话题。模型超时或未返回有效候选时，按关键词和活跃时间判断。 */
import type * as busService from '../Bus.ts';
import type {
  FrontScopeTarget, ProviderConfig, SessionRow, StoredSessionSummary, ThinkingEffort,
} from '../types/Types.ts';
import { buildFrontScopeKey, normalizeFrontScope } from '../sessions/SessionDetails.ts';
import { withKeyLock } from '../utils/AsyncQueue.ts';
import {
  buildTopicContext, parseTopicDecision, TOPIC_SYSTEM_PROMPT, isShortChitchatMessage,
  type AutoChecklistOutcome, type ThreeSourceContext, type TopicCandidate, type TopicRouteDecision,
} from '../plugins/bots/TopicPrompt.ts';
import * as boardUtils from '../utils/BoardAndRoomUtils.ts';
import * as configUtils from '../utils/ConfigUtils.ts';
import * as recordUtils from '../utils/RecordUtils.ts';


// ======================================= 1. 常量、公共类型、串行锁与候选会话作用域匹配 =======================================

export const EXPLICIT_NEW_SESSION_RE = /^(?:(?:新开|另开|换个|重新开).{0,4}(?:话题|对话|会话|任务)|新任务(?:[:：\s]|$))/u;

const MAX_TOPIC_CANDIDATES = 8;
const SHORT_FOLLOWUP_MAX_CHARS = 10;
const SHORT_FOLLOWUP_WINDOW_MS = 90_000;
const RECENT_FALLBACK_WINDOW_MS = 30 * 60_000;
const FAST_MODEL_TIMEOUT_MS = 3_200;
const NON_DIRECT_APIS = new Set<string>(['agy-acp', 'agy-cli', 'external-relay', 'anthropic-messages']);
const STOP_WORDS = new Set<string>([
  '请问', '帮我', '一下', '这个', '那个', '怎么', '什么', '可以', '继续', '追问', '问题', '处理',
  '现在', '已经', '需要', '我们', '你们', '他们', '一个', '没有', '不是', '还是', '然后', '因为',
  '所以', '如果', '但是', '这里', '那里', '看看', '麻烦', '你好', '好的', '谢谢',
]);

const topicRouteQueues = new Map<string, Promise<void>>();

/** 仅同一前台作用域的常规追问需要按到达顺序路由。 */
export function enqueueTopicRouteScope<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
  return withKeyLock(topicRouteQueues, scopeKey, task);
}

export type { FrontScopeTarget } from '../types/Types.ts';
export type { AutoChecklistOutcome, TopicRouteDecision } from '../plugins/bots/TopicPrompt.ts';
export { isShortChitchatMessage } from '../plugins/bots/TopicPrompt.ts';

/** 核对候选会话状态行或持久化摘要是否与当前前台复用作用域严格一致（严格跳过 dispatcher 会话）。 */
export function matchesFrontScopeCandidate({ row, target }: {
  readonly row: SessionRow | StoredSessionSummary;    /** 内存会话或持久化摘要 */
  readonly target: FrontScopeTarget;                  /** 入站消息所属的前台范围 */
}): boolean {
  const { kind, state, archived, model, meta } = row;
  const stored = 'botId' in row;
  if (stored && row.sessionRole === 'dispatcher') return false;
  if (meta.sessionRole === 'dispatcher') return false;
  if (kind !== 'front' || archived === true || meta.archived === true) return false;
  if (meta.relay === true || recordUtils.readNonEmptyText({ value: meta.relayWorker }).length > 0) return false;
  if (model.startsWith('external/')) return false;
  const stateAllowed = state === 'done' || state === 'stopped' || (!stored && state === 'running');
  if (!stateAllowed) return false;
  const source = stored ? row : meta;
  const botId = recordUtils.readNonEmptyText({ value: source.botId, fallback: row.currentBotId || row.originBotId });
  if (recordUtils.readNonEmptyText({ value: meta.forkFromSessionId })) return false;
  const scope = normalizeFrontScope({
    model, botId, channel: source.channel,
    workspace: recordUtils.readNonEmptyText({ value: source.workspaceId }) || source.workspace,
    sender: meta.sender, scopeKey: meta.scopeKey, executionMode: meta.executionMode,
    isOwner: meta.isOwner, sessionAudience: meta.sessionAudience,
  });
  return buildFrontScopeKey(scope) === buildFrontScopeKey(target);
}

/** 收集同工作区同机器人最近最多 8 个未归档非失败非中继非分配前台历史候选（合并内存与磁盘）。 */
async function collectTopicCandidates(
  bus: busService.Bus, target: FrontScopeTarget,
): Promise<TopicCandidate[]> {
  const byId = new Map<string, TopicCandidate>();

  let memRows: SessionRow[] = [];
  try {
    memRows = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'list', args: [], reason: '话题路由：读取内存前台候选会话列表',
    });
  } catch { /* 忽略离线探针异常 */ }

  for (const row of memRows) {
    if (!matchesFrontScopeCandidate({ row, target })) continue;
    const { meta } = row;
    const inst = bus.CallFn({
      from: 'bots', plugin: 'sessions', fn: 'peek', args: [row.id], reason: '话题路由：只读查看内存候选会话摘要',
    });
    const title = recordUtils.readNonEmptyText({ value: meta.title });
    const firstUser = inst?.messages.find((m) => m.role === 'user')?.text ?? '';
    const lastMsg = inst?.messages.at(-1);
    const latestInput = inst?.messages.findLast((m) => m.role === 'user')?.text;
    const updatedAt = lastMsg?.timestamp ?? inst?.runStartedAt ?? 0;
    byId.set(row.id, {
      id: row.id,
      title,
      firstSummary: recordUtils.clipSingleLine({ text: firstUser, maxChars: 80 }),
      lastSummary: recordUtils.clipSingleLine({ text: row.reply || latestInput || lastMsg?.text || '', maxChars: 80 }),
      updatedAt,
    });
  }

  let storeOnline = false;
  try {
    storeOnline = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'],
      reason: '话题路由：检查 session-store 是否在线以补充历史候选',
    });
  } catch { /* 忽略 */ }

  if (storeOnline) {
    let summaries: StoredSessionSummary[] = [];
    try {
      summaries = await bus.CallFn({
        from: 'bots', plugin: 'sessionStore', fn: 'listRecentSessions',
        args: [{ frontScope: target, limit: MAX_TOPIC_CANDIDATES }],
        reason: '话题路由：读取磁盘最近未归档前台候选会话',
      });
    } catch { /* 忽略 */ }

    for (const item of summaries) {
      if (!matchesFrontScopeCandidate({ row: item, target })) continue;
      const { meta } = item;
      const existing = byId.get(item.id);
      const diskTitle = recordUtils.readNonEmptyText({
        value: item.title, fallback: recordUtils.readNonEmptyText({ value: meta.title }),
      });
      const diskReply = recordUtils.clipSingleLine({ text: item.reply, maxChars: 80 });
      byId.set(item.id, {
        id: item.id,
        title: existing?.title || diskTitle,
        firstSummary: existing?.firstSummary || diskTitle,
        lastSummary: existing?.lastSummary || diskReply,
        updatedAt: Math.max(existing?.updatedAt ?? 0, item.updatedAt || 0),
      });
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.updatedAt !== a.updatedAt ? b.updatedAt - a.updatedAt : b.id.localeCompare(a.id)))
    .slice(0, MAX_TOPIC_CANDIDATES);
}

/** 读取当前渠道活跃聚焦画布卡片摘要列表。 */
function readFocusCardsContext(bus: busService.Bus, botId: string): string[] {
  try {
    const board = boardUtils.readFocusBoardState({ bus, from: 'bots', botId });
    return board.activeCards
      .filter((c) => !c.isOverflowBucket)
      .slice(0, 5)
      .map((c, idx) => {
        const title = `${String(idx + 1)}. ${c.title}`;
        if (!c.summary) return title;
        return `${title}｜${recordUtils.clipSingleLine({ text: c.summary, maxChars: 48 })}`;
      });
  } catch {
    return [];
  }
}

/** 读取工作区最近 12 条未完成工作清单摘要（若 checklist 插件在线）。 */
function readTodoChecklistContext(bus: busService.Bus): string[] {
  try {
    const online = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['checklist'],
      reason: '话题路由：检查 checklist 插件是否在线以拉取未完成清单上下文',
    });
    if (!online) return [];
    const listed = bus.CallFn({
      from: 'bots', plugin: 'checklist', fn: 'listSummaries', args: [],
      reason: '话题路由：读取最近 12 条未完成工作清单作为分配上下文',
    });
    return listed.map((item, idx) => {
      const tagHint = item.tags.length > 0 ? ` [${item.tags.slice(0, 3).join(',')}]` : '';
      return `${String(idx + 1)}. #${item.id.slice(-8)} ${item.title}${tagHint}`;
    });
  } catch {
    return [];
  }
}

/** 判断当前入站作用域是否属于主人个人控制台/私聊（严禁将主人个人工作清单暴露或混入外部好友会话）。 */
export function isOwnerPersonalScope(target: {
  readonly channel?: string;            /** 入站渠道 */
  readonly isOwner?: boolean;           /** 是否为主人 */
  readonly workspace: string;           /** 工作区编号 */
  readonly sessionAudience?: string;    /** 会话受众 */
}): boolean {
  const ws = target.workspace.trim().toLowerCase();
  if (ws.startsWith('friend_')) return false;
  if (target.sessionAudience === 'external') return false;
  if (target.channel === 'web') return true;
  return target.isOwner === true;
}

/** 读取三源上下文（8 个历史主题 + 当前渠道活跃聚焦卡 + 仅主人作用域的 12 条未完成工作清单）。 */
async function collectThreeSourceContext(
  bus: busService.Bus, target: FrontScopeTarget, incomingText: string,
): Promise<ThreeSourceContext> {
  const cleanIncoming = boardUtils.stripLeadingSyntheticHeaders(incomingText);
  const candidates = await collectTopicCandidates(bus, target);
  const focusLines = isOwnerPersonalScope(target) ? readFocusCardsContext(bus, target.botId) : [];
  const checklistLines = isOwnerPersonalScope(target) ? readTodoChecklistContext(bus) : [];
  return buildTopicContext({ candidates, focusLines, checklistLines, incomingText: cleanIncoming });
}


// ======================================= 2. 全局默认分配模型选择、严格 JSON 语义路由与确定性兜底 =======================================

/** 判断供应商是否支持直连 HTTP OpenAI-compatible `/chat/completions`。 */
function isDirectOpenAiProvider(provider: ProviderConfig | undefined): provider is ProviderConfig {
  if (provider === undefined) return false;
  if (NON_DIRECT_APIS.has(provider.api)) return false;
  return /^https?:\/\//iu.test(provider.baseUrl) && provider.models.length > 0;
}

/** 选择分类用的模型名。请求协议、400 兼容和备用链都交给 model-runner。 */
function pickFastModel(rawConfig: Readonly<Record<string, unknown>>): string | undefined {
  const providers = configUtils.parseProviders(rawConfig.providers);
  const decision = recordUtils.toPlainObject(rawConfig.decision);
  const direct = Object.entries(providers).filter(([, provider]) => isDirectOpenAiProvider(provider));
  for (const keys of [['dispatcher_model', 'dispatcherModel'], ['fast_model', 'fastModel']]) {
    const name = recordUtils.readStringField({ record: decision, keys });
    if (!name) continue;
    const slash = name.indexOf('/');
    if (slash > 0 && isDirectOpenAiProvider(providers[name.slice(0, slash)]) && slash < name.length - 1) return name;
    const match = direct.find(([, provider]) => provider.models.includes(name));
    if (match) return `${match[0]}/${name}`;
  }
  const local = providers.v100_local;
  if (isDirectOpenAiProvider(local)) {
    const model = local.models.find((item) => item.trim());
    if (model) return `v100_local/${model}`;
  }
  const preferred = direct.find(([id]) => id === 'magpie');
  if (preferred) direct.unshift(preferred);
  for (const [id, provider] of direct) {
    const flash = provider.models.find((model) => model.toLowerCase().includes('flash'));
    if (flash) return `${id}/${flash}`;
  }
  return undefined;
}


/** 调用全局分配快模型执行三源上下文语义路由（3200ms 硬超时保护，失败无缝回退关键词兜底）。 */
async function classifyTopicWithFastModel(input: {
  bus: busService.Bus;               /** 总线实例 */
  model: string;                     /** 生效模型 */
  thinkingEffort: ThinkingEffort;    /** 思考档位 */
  incomingText: string;              /** 本批入站正文 */
  ctx: ThreeSourceContext;           /** 话题分类上下文 */
}): Promise<TopicRouteDecision | undefined> {
  const { bus, model, thinkingEffort, incomingText, ctx } = input;
  const startedAt = Date.now();
  const userPrompt = ctx.auditInputSummary;

  try {
    const signal = AbortSignal.timeout(FAST_MODEL_TIMEOUT_MS);
    const rawContent = await bus.CallFn({
      from: 'bots', plugin: 'model', fn: 'completeSimple',
      args: [{
        model, thinkingEffort, systemPrompt: TOPIC_SYSTEM_PROMPT, userPrompt, signal, maxTokens: 220, temperature: 0,
      }],
      reason: '按历史话题、聚焦卡和清单选择本条消息的去向',
    });
    return parseTopicDecision({ rawContent, model, thinkingEffort, incomingText, ctx, startedAt });
  } catch {
    return undefined;
  }
}

/** 拆出文本中的中文 2~4 字词片与英文/数字词，用于确定性关键词重合度兜底。 */
function extractTopicKeywords(rawText: string): Set<string> {
  const sample = rawText.slice(0, 260);
  const tokens = new Set<string>();
  for (const m of sample.matchAll(/[A-Za-z0-9]{2,24}/gu)) {
    tokens.add(m[0].toLowerCase());
  }
  for (const m of sample.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const seg = m[0];
    for (let len = 2; len <= 4; len += 1) {
      for (let i = 0; i + len <= seg.length; i += 1) {
        tokens.add(seg.slice(i, i + len));
      }
    }
  }
  for (const word of STOP_WORDS) tokens.delete(word);
  return tokens;
}

/** 确定性关键词重合度兜底路由：有明确主题命中则续接对应老话题，否则 30 分钟内续最近、超时开启新话题。 */
function fallbackKeywordRoute(
  incomingText: string, ctx: ThreeSourceContext, nowMs: number, startedAt: number, effort: string,
): TopicRouteDecision {
  const { candidates } = ctx;
  const incomingTokens = extractTopicKeywords(incomingText);
  let bestCandidate: TopicCandidate | undefined;
  let bestScore = 0;
  let bestHits: string[] = [];

  for (const cand of candidates) {
    const candTokens = extractTopicKeywords(`${cand.title} ${cand.firstSummary} ${cand.lastSummary}`);
    let score = 0;
    const hits: string[] = [];
    for (const tok of incomingTokens) {
      if (!candTokens.has(tok)) continue;
      const isAscii = /^[a-z0-9]+$/u.test(tok);
      score += isAscii || tok.length >= 3 ? 2 : 1;
      if (hits.length < 4 && !hits.some((h) => h.includes(tok))) hits.push(tok);
    }
    if (score > bestScore) {
      bestScore = score;
      bestCandidate = cand;
      bestHits = hits;
    }
  }

  const common = {
    dispatcherModel: 'router/heuristic',
    dispatcherThinkingEffort: effort,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    auditInputSummary: ctx.auditInputSummary,
    candidatesCount: candidates.length,
  };

  if (bestCandidate !== undefined && bestScore > 0) {
    const hitHint = bestHits.slice(0, 3).join('、');
    return {
      mode: 'append_topic',
      targetSessionId: bestCandidate.id,
      targetTitle: bestCandidate.title || '历史话题',
      reason: hitHint.length > 0 ? `关键词重合命中历史话题（${hitHint}）` : '关键词重合命中历史话题',
      ...common,
    };
  }

  const latest = candidates[0];
  if (latest !== undefined && latest.updatedAt > 0 && nowMs - latest.updatedAt <= RECENT_FALLBACK_WINDOW_MS) {
    return {
      mode: 'append_topic',
      targetSessionId: latest.id,
      targetTitle: latest.title || '最近话题',
      reason: '30分钟内连续对话，默认续接最近话题',
      ...common,
    };
  }

  return {
    mode: 'new_topic',
    targetSessionId: '',
    targetTitle: '',
    reason: '距上次对话超过30分钟且无主题词重合，开启新话题',
    ...common,
  };
}


// ======================================= 3. 自动工作清单联动与话题路由主入口 =======================================

/** 新任务主题或分配器给出非空清单标题时，幂等创建未完成工作清单条目并绑定目标会话（仅限主人作用域）。 */
export function ensureAutoChecklistForTopic(params: {
  readonly bus: busService.Bus;             /** 总线实例 */
  readonly workspace: string;               /** 工作区编号 */
  readonly botId: string;                   /** 机器人编号 */
  readonly targetSessionId: string;         /** 目标会话编号 */
  readonly incomingText: string;            /** 本批入站正文 */
  readonly finalTopicTitle: string;         /** 最终话题标题 */
  readonly decision: TopicRouteDecision;    /** 话题分配结果 */
  readonly isOwner?: boolean;               /** 是否为主人 */
  readonly sessionAudience?: string;        /** 隔离受众 */
  readonly channel?: string;                /** 入站渠道 */
}): AutoChecklistOutcome | undefined {
  const { bus, workspace, botId, targetSessionId, incomingText, finalTopicTitle, decision } = params;
  if (!isOwnerPersonalScope({ ...params, channel: params.channel ?? 'web' })) {
    return undefined;
  }
  const cleanIncoming = boardUtils.stripLeadingSyntheticHeaders(incomingText);
  if (isShortChitchatMessage(cleanIncoming)) return undefined;
  const explicitChecklist = decision.checklistTitle?.trim() ?? '';
  const shouldCreate = decision.mode === 'new_topic' || explicitChecklist.length > 0;
  if (!shouldCreate) return undefined;

  const rawTitle = explicitChecklist || boardUtils.stripLeadingSyntheticHeaders(finalTopicTitle);
  const cleanTitle = boardUtils.clampTopicTitleNoPunct(rawTitle, 20);
  if (cleanTitle.length === 0) return undefined;

  try {
    const online = bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['checklist'],
      reason: '话题自动联动清单前检查 checklist 插件是否在线',
    });
    if (!online) return undefined;
    const listed = bus.CallFn({
      from: 'bots', plugin: 'checklist', fn: 'listSummaries', args: [cleanTitle],
      reason: '自动创建工作清单前查重同名未完成项',
    });
    const existing = listed[0];
    if (existing !== undefined) {
      return { checklistItemId: existing.id, checklistTitle: existing.title, created: false };
    }
    const created = bus.CallFn({
      from: 'bots', plugin: 'checklist', fn: 'createItem',
      args: [{
        title: cleanTitle,
        content: [
          `- 工作区：${workspace}`,
          `- 机器人：${botId}`,
          `- 关联话题会话：${targetSessionId}`,
          '',
          `> 原始消息：${(cleanIncoming || incomingText.trim()).slice(0, 360)}`,
        ].join('\n'),
        tags: [],
      }],
      reason: '新任务话题自动生成工作清单条目并绑定会话',
    });
    if (created !== undefined && typeof created.id === 'string' && created.id.length > 0) {
      return { checklistItemId: created.id, checklistTitle: created.title, created: true };
    }
  } catch { /* 清单写入失败不阻断对话主链路 */ }
  return undefined;
}

/** 只选择目标话题。B1 在同一临界区内检查容量、创建或续接会话。 */
export async function decideTopicSessionRoute(params: {
  readonly bus: busService.Bus;                             /** 总线实例 */
  readonly target: FrontScopeTarget;                        /** 当前会话匹配条件 */
  readonly rawConfig: Readonly<Record<string, unknown>>;    /** 原始配置快照 */
  readonly incomingText: string;                            /** 本批入站正文 */
}): Promise<TopicRouteDecision> {
  const { bus, target, rawConfig, incomingText } = params;
  const startedAt = Date.now();
  const trimmed = boardUtils.stripLeadingSyntheticHeaders(incomingText);
  const rawDecision = recordUtils.toPlainObject(rawConfig.decision);
  const configuredEffort = recordUtils.normalizeThinkingEffort({
    value: rawDecision.dispatcher_thinking_effort ?? rawDecision.dispatcherThinkingEffort,
    fallback: 'low',
    allowDefault: false,
  });

  if (!isOwnerPersonalScope(target)) {
    const candidates = await collectTopicCandidates(bus, target);
    const latest = candidates[0];
    const commonFast = {
      dispatcherModel: 'router/direct-fastpath',
      dispatcherThinkingEffort: configuredEffort,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      candidatesCount: candidates.length,
    };
    if (latest !== undefined && !EXPLICIT_NEW_SESSION_RE.test(trimmed)) {
      return {
        mode: 'append_topic',
        targetSessionId: latest.id,
        targetTitle: latest.title || '好友持续对话',
        reason: '好友飞书会话按隔离范围直接续接',
        ...commonFast,
      };
    }
    return {
      mode: 'new_topic',
      targetSessionId: '',
      targetTitle: '',
      reason: candidates.length === 0 ? '好友首次飞书会话，直接新建' : '好友显式要求开启新话题',
      ...commonFast,
    };
  }

  const ctx = await collectThreeSourceContext(bus, target, trimmed);
  const { candidates } = ctx;
  if (candidates.length === 0) {
    return {
      mode: 'new_topic',
      targetSessionId: '',
      targetTitle: '',
      reason: '当前工作区暂无历史主题，开启新话题',
      dispatcherModel: 'router/heuristic',
      dispatcherThinkingEffort: configuredEffort,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      auditInputSummary: ctx.auditInputSummary,
      candidatesCount: 0,
    };
  }
  if (EXPLICIT_NEW_SESSION_RE.test(trimmed)) {
    return {
      mode: 'new_topic',
      targetSessionId: '',
      targetTitle: '',
      reason: '用户明确要求开启新话题',
      dispatcherModel: 'router/heuristic',
      dispatcherThinkingEffort: configuredEffort,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      auditInputSummary: ctx.auditInputSummary,
      candidatesCount: candidates.length,
    };
  }

  const nowMs = Date.now();
  // 近期短句仅对明确追问走捷径，其他输入仍需分类。
  const latest = candidates[0];
  if (
    latest !== undefined
    && trimmed.length <= SHORT_FOLLOWUP_MAX_CHARS
    && /^(?:继续|然后呢|还有呢|怎么样了|接着|上面|刚才|对了么|进度|好的|明白|收到)/u.test(trimmed)
    && latest.updatedAt > 0
    && nowMs - latest.updatedAt <= SHORT_FOLLOWUP_WINDOW_MS
  ) {
    return {
      mode: 'append_topic',
      targetSessionId: latest.id,
      targetTitle: latest.title || '最近话题',
      reason: '90秒内短句追问，自动续接刚聊完的话题',
      dispatcherModel: 'router/heuristic',
      dispatcherThinkingEffort: configuredEffort,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      auditInputSummary: ctx.auditInputSummary,
      candidatesCount: candidates.length,
    };
  }

  const model = pickFastModel(rawConfig);
  if (model) {
    const llmDecision = await classifyTopicWithFastModel({
      bus, model, thinkingEffort: configuredEffort, incomingText: trimmed, ctx,
    });
    if (llmDecision !== undefined) return llmDecision;
  }

  return fallbackKeywordRoute(trimmed, ctx, nowMs, startedAt, configuredEffort);
}
