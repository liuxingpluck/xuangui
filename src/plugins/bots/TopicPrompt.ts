/** 话题分配的提示词、模型响应解析及审计文本。 */
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

/** 话题自动分发路由决策结果（写入会话 `lastTopicRoute` 供画布首节点与审计对话可视化）。 */
export interface TopicRouteDecision {
  readonly mode: 'queued_running' | 'append_topic' | 'new_topic';    /** 话题去向 */
  readonly targetSessionId: string;                                  /** 目标会话编号 */
  readonly targetTitle: string;                                      /** 目标会话标题 */
  readonly suggestedNewTitle?: string;                               /** 新话题建议标题 */
  readonly canvasTitle?: string;                                     /** 画布短标题 */
  readonly checklistTitle?: string;                                  /** 工作清单标题 */
  readonly checklistItemId?: string;                                 /** 关联清单编号 */
  readonly dispatcherSessionId?: string;                             /** 分配审计会话编号 */
  readonly dispatcherModel?: string;                                 /** 分配模型 */
  readonly dispatcherThinkingEffort?: string;                        /** 分配模型思考档位 */
  readonly elapsedMs?: number;                                       /** 耗时毫秒数 */
  readonly auditInputSummary?: string;                               /** 路由依据摘要 */
  readonly reason: string;                                           /** 决策原因 */
  readonly candidatesCount: number;                                  /** 参与分配的话题数 */
}

/** 单个历史候选会话的精简话题摘要。 */
export interface TopicCandidate {
  readonly id: string;              /** 记录编号 */
  readonly title: string;           /** 显示标题 */
  readonly firstSummary: string;    /** 首条用户消息摘要 */
  readonly lastSummary: string;     /** 最近消息摘要 */
  readonly updatedAt: number;       /** 最后更新时间 */
}

/** 三源上下文聚合结果（历史话题 + 聚焦画布 + 未完成清单）。 */
export interface ThreeSourceContext {
  readonly candidates: readonly TopicCandidate[];    /** 候选会话 */
  readonly auditInputSummary: string;                /** 路由依据摘要 */
}

/** 自动创建工作清单结果。 */
export interface AutoChecklistOutcome {
  readonly checklistItemId: string;    /** 关联清单编号 */
  readonly checklistTitle: string;     /** 工作清单标题 */
  readonly created: boolean;           /** 是否新建 */
}

const CHITCHAT_ONLY_RE = new RegExp(
  '^(?:你好|您好|在吗|在不在|哈喽|嗨|早安|早上好|下午好|晚上好|晚安|谢谢|多谢|感谢|好的|好哒|收到|明白|了解|知道了'
    + '|ok|okay|hi|hello|hey|thanks|thx|嗯+|哦+|啊+|哈哈+|呵呵+|测试|ping)[!！。.~～?？\\s]*$', 'iu',
);

/** 判断消息正文是否属于简短寒暄/闲聊（剥离开头合成前缀后判断，无需自动建工作清单）。 */
export function isShortChitchatMessage(rawText: string): boolean {
  const trimmed = boardUtils.stripLeadingSyntheticHeaders(rawText).trim();
  if (trimmed.length === 0) return true;
  if (CHITCHAT_ONLY_RE.test(trimmed)) return true;
  const core = boardUtils.clampTopicTitleNoPunct(trimmed, 10);
  return core.length <= 2;
}

/** 历史话题、聚焦卡和待办的统一分配依据。 */
export function buildTopicContext(input: {
  candidates: readonly TopicCandidate[];    /** 历史候选 */
  focusLines: string[];                     /** 活跃聚焦卡 */
  checklistLines: string[];                 /** 待办摘要 */
  incomingText: string;                     /** 本批入站正文 */
}): ThreeSourceContext {
  const { candidates, focusLines, checklistLines, incomingText } = input;
  const cleanIncoming = boardUtils.stripLeadingSyntheticHeaders(incomingText);
  let candBlock;
  if (candidates.length > 0) {
    candBlock = candidates.map((c, idx) => (
      `${String(idx + 1)}. id=${c.id} | 标题=${c.title || '未命名'} | 首句=${c.firstSummary ||
        '-'} | 末摘要=${c.lastSummary || '-'}`
    )).join('\n');
  } else {
    candBlock = '（无历史主题候选）';
  }
  const focusBlock = focusLines.length > 0 ? focusLines.join('\n') : '（无活跃聚焦卡）';
  const checklistBlock = checklistLines.length > 0 ? checklistLines.join('\n') : '（无未完成工作清单）';
  const auditInputSummary = [
    `【用户新消息】\n${cleanIncoming.slice(0, 480)}`,
    `【同作用域历史话题（${String(candidates.length)}）】\n${candBlock}`,
    `【当前渠道活跃聚焦卡（${String(focusLines.length)}）】\n${focusBlock}`,
    `【未完成工作清单（${String(checklistLines.length)}）】\n${checklistBlock}`,
  ].join('\n\n');
  return { candidates, auditInputSummary };
}


/** 分配器仅允许输出受控的结构化路由结果。 */
export const TOPIC_SYSTEM_PROMPT = '你是玄圭 AI 对话主题分配器。结合历史话题、活跃聚焦卡和未完成工作清单，'
  + '判断用户新消息应续接哪条历史话题还是开启新话题。'
  + '只输出单行严格合法 JSON，禁止 Markdown 代码块或任何多余文字：'
  + '{"action":"append"|"new","targetSessionId":"20位ID或空","topicTitle":"去标点<=10字",'
    + '"canvasTitle":"6~14字清晰语义短语(如 系统使用指导：调思考速度，严禁照抄口语开头)",'
    + '"checklistTitle":"<=20字(闲聊或系统使用答疑留空)","reason":"<=36字"}';


/** 忽略无效动作与不在候选集合中的编号。 */
export function parseTopicDecision(input: {
  rawContent: string;          /** 原始模型回复 */
  model: string;               /** 分类模型 */
  thinkingEffort: string;      /** 思考强度 */
  incomingText: string;        /** 入站正文 */
  ctx: ThreeSourceContext;     /** 分类上下文 */
  startedAt: number;           /** 分类开始时间 */
}): TopicRouteDecision | undefined {
  const { rawContent, model, thinkingEffort, incomingText, ctx, startedAt } = input;
  const parsed = recordUtils.extractJsonObject(rawContent, false);
  if (!parsed) return undefined;
  const action = recordUtils.readNonEmptyText({ value: parsed.action }).toLowerCase();
  const targetId = recordUtils.readNonEmptyText({ value: parsed.targetSessionId });
  const rawTopicTitle = recordUtils.readStringField({ record: parsed, keys: ['topicTitle', 'shortTitle'] });
  const topicTitle = boardUtils.clampTopicTitleNoPunct(rawTopicTitle, 10);
  const rawCanvasTitle = recordUtils.readStringField({ record: parsed, keys: ['canvasTitle'] }) || topicTitle;
  const canvasTitle = boardUtils.shortenFocusTitle(rawCanvasTitle, 16).shortTitle;
  const rawChecklistTitle = recordUtils.readStringField({ record: parsed, keys: ['checklistTitle'] });
  const cleanIncoming = boardUtils.stripLeadingSyntheticHeaders(incomingText);
  let checklistTitle;
  if (!isShortChitchatMessage(cleanIncoming) && rawChecklistTitle.length > 0) {
    checklistTitle = boardUtils.clampTopicTitleNoPunct(rawChecklistTitle, 20);
  } else {
    checklistTitle = '';
  }
  const reason = recordUtils.readNonEmptyText({ value: parsed.reason }).slice(0, 36);
  const elapsedMs = Math.max(0, Date.now() - startedAt);

  const commonMeta = {
    ...(canvasTitle.length > 0 ? { canvasTitle } : {}),
    ...(checklistTitle.length > 0 ? { checklistTitle } : {}),
    dispatcherModel: model,
    dispatcherThinkingEffort: thinkingEffort,
    elapsedMs,
    auditInputSummary: ctx.auditInputSummary,
    candidatesCount: ctx.candidates.length,
  };

  if (action === 'append') {
    const hit = ctx.candidates.find((c) => c.id === targetId);
    if (hit === undefined) return undefined;
    return {
      mode: 'append_topic',
      targetSessionId: hit.id,
      targetTitle: boardUtils.clampTopicTitleNoPunct(hit.title || topicTitle || '历史话题', 10) || '历史话题',
      reason: reason || '语义归属命中历史话题',
      ...commonMeta,
    };
  }
  if (action === 'new') {
    return {
      mode: 'new_topic',
      targetSessionId: '',
      targetTitle: '',
      ...(topicTitle.length > 0 ? { suggestedNewTitle: topicTitle } : {}),
      reason: reason || '新消息属于独立主题，开启新话题',
      ...commonMeta,
    };
  }
  return undefined;
}


/** 构造话题分配审计对话的标题、问题与结论。 */
export function dispatcherReport(input: {
  targetSid: string;                         /** 目标会话 */
  incomingText: string;                      /** 入站正文 */
  finalTopicTitle: string;                   /** 最终标题 */
  decision: TopicRouteDecision;              /** 分配结论 */
  checklistResult?: AutoChecklistOutcome;    /** 自动清单结果 */
}) {
  const { targetSid, incomingText, finalTopicTitle, decision, checklistResult } = input;
  const cleanTopic = boardUtils.clampTopicTitleNoPunct(finalTopicTitle, 10) || '新对话任务';
  const dispatcherModel = decision.dispatcherModel?.trim() || 'router/heuristic';
  const dispatcherEffort = recordUtils.normalizeThinkingEffort({
    value: decision.dispatcherThinkingEffort, fallback: 'low', allowDefault: false,
  });
  let elapsedMs;
  if (typeof decision.elapsedMs === 'number' && Number.isFinite(decision.elapsedMs)) {
    elapsedMs = Math.max(0, Math.round(decision.elapsedMs));
  } else {
    elapsedMs = 0;
  }
  const auditTitle = boardUtils.clampTopicTitleNoPunct(`分配·${cleanTopic}`, 10) || '分配·新话题';

  let modeLabel;
  if (decision.mode === 'append_topic') {
    modeLabel = '续接历史主题（append_topic）';
  } else if (decision.mode === 'queued_running') {
    modeLabel = '并入运行中话题（queued_running）';
  } else {
    modeLabel = '开启新主题（new_topic）';
  }
  let checklistSummary = '未触发自动建清单';
  if (checklistResult !== undefined) {
    if (checklistResult.created) {
      checklistSummary = `已新建清单条目 \`#${checklistResult.checklistItemId}\`（${checklistResult.checklistTitle}）`;
    } else {
      checklistSummary = `已复用同名清单条目 \`#${checklistResult.checklistItemId}\`（${checklistResult.checklistTitle}）`;
    }
  }

  const cleanIncoming = boardUtils.stripLeadingSyntheticHeaders(incomingText);
  const userText = decision.auditInputSummary?.trim()
    || `【用户新消息】\n${cleanIncoming.slice(0, 480)}`;
  const assistantText = [
    '### 话题分配结论',
    `- **分配动作**：${modeLabel}`,
    `- **去向主题**：《${cleanTopic}》（会话 \`#${targetSid}\`）`,
    `- **分配理由**：${decision.reason || '自动话题路由决策'}`,
    `- **分配模型与档位**：\`${dispatcherModel}\` / \`${dispatcherEffort}\``,
    `- **路由耗时**：${String(elapsedMs)} ms`,
    `- **自动清单结果**：${checklistSummary}`,
  ].join('\n');

  return { cleanTopic, dispatcherModel, dispatcherEffort, auditTitle, userText, assistantText };
}
