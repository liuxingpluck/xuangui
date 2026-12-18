/**
 * 玄圭 AI 对话执行轨迹实时上画布旁听器（归属 `ch_web_api` 插件目录）：
 * 1. 监听 `session/request-ready`、`session/after-tool`、`session/after-model`、`session/change` 四个总线事件；
 * 2. 仅追踪具备明确 `botId` 的非中继前台会话（跳过外部客户沙箱与 `meta.relay === true` / `relayWorker` 中继会话）；
 * 3. 实时在聚焦画布维护当前回合执行卡（`exec_<sessionId>_<turnIdx>`）、工具步骤节点、异常拐点分支与轮次快照；
 * 4. 核心导出：`mountTurnCanvasTracker`。
 */
import type { Bus } from '../../Bus.ts';
import type {
  AnsweredRequest, ChatRequest, SessionChangePayload, SessionInstance, ToolDone,
} from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 1. 常量定义、会话过滤与工具中文短名映射 =======================================

const MAX_ACTIVE_TRACKED_TURNS = 200;
const MAX_TURN_COUNTERS = 500;
const MAX_TOOL_DETAIL_CHARS = 1_000;
const MAX_ARGS_PREVIEW_CHARS = 320;
const MAX_RESULT_PREVIEW_CHARS = 580;
const TRACE_TITLE_MAX_UNITS = 16;
const GENERIC_TURN_TITLES = new Set<string>([
  '历史话题', '最近话题', '当前话题', '新对话任务', '好友持续对话', '本轮执行',
]);

const EXACT_TOOL_LABELS = new Map<string, string>([
  ['read_file', '读文件'],
  ['write_file', '写文件'],
  ['edit_file', '改代码'],
  ['patch_file', '改代码'],
  ['delete_file', '删文件'],
  ['list_dir', '列目录'],
  ['list_files', '列目录'],
  ['run_command', '跑命令'],
  ['exec', '跑命令'],
  ['bash', '跑命令'],
  ['shell', '跑命令'],
  ['search', '搜代码'],
  ['grep', '搜代码'],
  ['search_files', '搜代码'],
  ['find_files', '搜代码'],
  ['focus_board', '更画布'],
  ['focus_set', '更画布'],
  ['ui_control', '控界面'],
  ['push_message', '推消息'],
  ['read_channel_history', '查聊天'],
  ['create_work_session', '派子任务'],
  ['listrunningsessions', '查会话'],
  ['stopsession', '停会话'],
  ['web_search', '查网页'],
  ['web_fetch', '读网页'],
]);

/** 单轮前台对话执行画布的纯内存追踪状态。 */
interface TrackedTurnState {
  readonly sessionId: string;             /** 会话编号 */
  readonly botId: string;                 /** 机器人编号 */
  readonly turnIdx: number;               /** 会话内轮次 */
  readonly cardId: string;                /** 画布卡片编号 */
  readonly turnKey: string;               /** 轮次标识 */
  title: string;                          /** 显示标题 */
  titleFromFallback: boolean;             /** 标题是否来自兜底提取 */
  readonly rawPrompt: string;             /** 原始用户输入 */
  readonly topicTag?: string;             /** 话题标签 */
  subtasks: boardUtils.FocusSubtask[];    /** 子任务列表 */
  stepSeq: number;                        /** 当前步骤序号 */
  pendingRetryReason: string;             /** 等待重试原因 */
  finalized: boolean;                     /** 是否已收尾 */
}

/** 校验会话是否为需要自动上画布的非中继前台会话，并返回明确 `botId`。 */
function resolveTrackableBotId(session: SessionInstance): string | undefined {
  if (session.row.kind !== 'front') return undefined;
  if (session.读取扩展数据('sessionRole') === 'dispatcher') return undefined;
  if (boardUtils.isExternalCustomerSession(session)) return undefined;
  if (session.读取扩展数据('relay') === true) return undefined;
  const relayWorker = recordUtils.readNonEmptyText({ value: session.读取扩展数据('relayWorker') });
  if (relayWorker.length > 0 || session.row.model.startsWith('external/')) return undefined;
  const botId = recordUtils.readNonEmptyText({
    value: session.读取扩展数据('botId') ?? session.row.meta.botId ?? session.row.currentBotId,
  });
  if (botId.length === 0 || botId.startsWith('ws_')) return undefined;
  return botId;
}

/** 将任意工具名映射为严格 `<= 8` 字的中文短标签。 */
function mapToolToShortLabel(rawToolName: string): string {
  const lower = rawToolName.trim().toLowerCase();
  const exact = EXACT_TOOL_LABELS.get(lower);
  if (exact !== undefined) return exact;
  if (lower.startsWith('knowledge') || lower.includes('kb_')) return '查知识';
  if (lower.startsWith('memory')) return '查记忆';
  if (lower.startsWith('checklist')) return '管清单';
  if (lower.startsWith('feishu')) return '发飞书';
  if (lower.includes('search') || lower.includes('grep')) return '搜代码';
  if (lower.includes('read')) return '读文件';
  if (lower.includes('write')) return '写文件';
  if (lower.includes('edit') || lower.includes('patch')) return '改代码';
  if (lower.includes('exec') || lower.includes('bash') || lower.includes('cmd')) return '跑命令';
  if (lower.includes('focus')) return '更画布';
  const fallback = boardUtils.shortenFocusTitle(rawToolName.replace(/[_-]+/gu, ' ')).shortTitle;
  return fallback || '调工具';
}

/** 组合剥离合成引用头与 Markdown 语法标记，避免脏前缀或符号污染画布展示。 */
function cleanCanvasPlain(raw: string): string {
  const noHead = boardUtils.stripLeadingSyntheticHeaders(raw);
  const plain = boardUtils.stripMarkdownPlain(noHead);
  return boardUtils.stripLeadingSyntheticHeaders(plain);
}

/** 从最近一条用户消息中剥离合成前缀与口语起手词，提炼 `<= 16` 字的本轮执行轨迹卡标题。 */
function extractTurnCardTitle(userText: string): string {
  const cleanText = cleanCanvasPlain(userText);
  const firstLine = cleanText
    .replace(/\r/gu, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  if (firstLine.length === 0) return '本轮执行';
  let cleaned = firstLine.replace(/[*_`~#]+/gu, '').replace(/\s{2,}/gu, ' ').trim();
  cleaned = cleaned.replace(/^(?:你好|您好)[，,、。！!\s]+/u, '').trim();
  cleaned = boardUtils.stripLeadingOralFillers(cleaned) || firstLine;
  const { shortTitle } = boardUtils.shortenFocusTitle(cleaned, TRACE_TITLE_MAX_UNITS);
  return shortTitle || '本轮执行';
}

/** 规整候选语义标题并排除空值及泛化默认标题。 */
function normalizeCandidateSemanticTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const stripped = cleanCanvasPlain(raw).trim();
  if (stripped.length === 0 || GENERIC_TURN_TITLES.has(stripped)) return '';
  const { shortTitle } = boardUtils.shortenFocusTitle(stripped, TRACE_TITLE_MAX_UNITS);
  if (shortTitle.length === 0 || GENERIC_TURN_TITLES.has(shortTitle)) return '';
  return shortTitle;
}

/** 按「路由语义标题 → 会话目的标题 → 剥离口语首句兜底」优先级解析本轮执行轨迹卡标题。 */
function resolveSemanticTurnTitle(session: SessionInstance, lastUserText: string): {
  readonly title: string;            /** 规整后的执行轨迹卡标题 */
  readonly fromFallback: boolean;    /** 是否退回用户首句兜底提取 */
} {
  const rawRoute = session.读取扩展数据('lastTopicRoute');
  if (recordUtils.isPlainObject(rawRoute)) {
    for (const key of ['canvasTitle', 'checklistTitle', 'suggestedNewTitle', 'targetTitle'] as const) {
      const hit = normalizeCandidateSemanticTitle(rawRoute[key]);
      if (hit.length > 0) return { title: hit, fromFallback: false };
    }
  }
  const sessionTitle = normalizeCandidateSemanticTitle(session.读取扩展数据('title'));
  if (sessionTitle.length > 0) return { title: sessionTitle, fromFallback: false };
  return { title: extractTurnCardTitle(lastUserText), fromFallback: true };
}

/** 若此前使用兜底标题且会话目的标题已被提炼为非泛化语义标题，则自动刷新本轮执行卡标题。 */
function refreshFallbackTurnTitle(session: SessionInstance, state: TrackedTurnState): void {
  if (!state.titleFromFallback) return;
  const refined = normalizeCandidateSemanticTitle(session.读取扩展数据('title'));
  if (refined.length === 0) return;
  state.title = refined;
  state.titleFromFallback = false;
}

/** 安全序列化工具入参摘要（严格限长并防循环引用异常）。 */
function formatArgsSummary(args: Record<string, unknown>): string {
  try {
    const raw = JSON.stringify(args);
    return raw.length > MAX_ARGS_PREVIEW_CHARS ? `${raw.slice(0, MAX_ARGS_PREVIEW_CHARS)}...` : raw;
  } catch {
    return '{...}';
  }
}

/** 构造单次工具调用的可展开详情文本（总长严格 `<= 1000` 字）。 */
function buildToolDetail(call: ToolDone['call'], outcome: ToolDone['outcome'], retryReason: string): string {
  const argsPreview = formatArgsSummary(call.arguments);
  const resultRaw = (outcome.text || '').replace(/\r/gu, '').trim();
  let resultPreview;
  if (resultRaw.length > MAX_RESULT_PREVIEW_CHARS) {
    resultPreview = `${resultRaw.slice(0, MAX_RESULT_PREVIEW_CHARS)}...`;
  } else {
    resultPreview = (resultRaw || '（无输出）');
  }
  const lines = [
    ...(retryReason.length > 0 ? [`拐点原因：${retryReason.slice(0, 160)}`] : []),
    `工具：${call.name}`,
    `入参：${argsPreview}`,
    `返回：${resultPreview}`,
  ];
  return 限制工具详情长度(lines.join('\n'));
}

/** 工具记录和最终回复共用详情上限。建议英文 clipToolDetail。 */
function 限制工具详情长度(text: string): string {
  if (text.length <= MAX_TOOL_DETAIL_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_DETAIL_CHARS - 3)}...`;
}

/** 构造执行状态子树中全部 `running` 节点的收敛副本。 */
function settleRunningSubtasks(
  list: readonly boardUtils.FocusSubtask[], nextStatus: 'done' | 'error',
): boardUtils.FocusSubtask[] {
  return list.map((item) => {
    let nextChildren;
    if (item.children !== undefined && item.children.length > 0) {
      nextChildren = settleRunningSubtasks(item.children, nextStatus);
    } else {
      nextChildren = item.children;
    }
    if (item.status === 'running') {
      return {
        ...item, done: nextStatus === 'done', status: nextStatus,
        ...(nextChildren !== undefined ? { children: nextChildren } : {}),
      };
    }
    return nextChildren !== item.children ? { ...item, children: nextChildren } : item;
  });
}

/** 从会话扩展数据 `lastTopicRoute` 构建画布首节点（路由分发决策）与主题标签。 */
function buildTopicRouteNode(session: SessionInstance): {
  readonly routeNode: boardUtils.FocusSubtask;    /** 话题路由节点 */
  readonly topicTag?: string;                     /** 话题标签 */
} | undefined {
  const raw = session.读取扩展数据('lastTopicRoute');
  if (!recordUtils.isPlainObject(raw)) return undefined;
  const mode = recordUtils.readNonEmptyText({ value: raw.mode });
  if (mode !== 'append_topic' && mode !== 'queued_running' && mode !== 'new_topic') return undefined;
  const targetSessionId = recordUtils.readNonEmptyText({ value: raw.targetSessionId, fallback: session.row.id });
  const fallbackTitle = recordUtils.readNonEmptyText({
    value: raw.suggestedNewTitle,
    fallback: recordUtils.readNonEmptyText({ value: session.读取扩展数据('title'), fallback: '当前话题' }),
  });
  const rawTargetTitle = recordUtils.readNonEmptyText({ value: raw.targetTitle, fallback: fallbackTitle });
  const targetTitle = cleanCanvasPlain(rawTargetTitle) || '当前话题';
  const reason = recordUtils.readNonEmptyText({ value: raw.reason, fallback: '自动话题路由决策' });
  const rawCount = raw.candidatesCount;
  let candidatesCount;
  if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0) {
    candidatesCount = Math.floor(rawCount);
  } else {
    candidatesCount = 0;
  }
  const rawDispatcherSid = recordUtils.readNonEmptyText({ value: raw.dispatcherSessionId });
  const dispatcherSessionId = recordUtils.ID20_RE.test(rawDispatcherSid) ? rawDispatcherSid : '';
  const checklistItemId = recordUtils.readNonEmptyText({ value: raw.checklistItemId });
  const checklistTitle = recordUtils.readNonEmptyText({ value: raw.checklistTitle });
  const shortSid = targetSessionId.slice(-8);

  let title = '开启新话题';
  let destLine = `开启新话题《${targetTitle}》（会话 \`#${shortSid}\`）`;
  if (mode === 'append_topic') {
    title = '归入旧话题';
    destLine = `续接历史对话《${targetTitle}》（会话 \`#${shortSid}\`）`;
  } else if (mode === 'queued_running') {
    title = '并入运行中';
    destLine = `并入运行中对话《${targetTitle}》（会话 \`#${shortSid}\`）`;
  }

  const detailLines = [
    '### 话题自动分发决策',
    `- **分发去向**：${destLine}`,
    `- **判断依据**：${reason}`,
    `- **已比对历史话题**：${String(candidatesCount)} 个`,
  ];
  if (dispatcherSessionId.length > 0) {
    detailLines.push(`- **分配对话ID**：\`${dispatcherSessionId}\``);
  }
  if (checklistItemId.length > 0) {
    const clSuffix = checklistTitle.length > 0 ? `（${checklistTitle}）` : '';
    detailLines.push(`- **关联工作清单**：\`#${checklistItemId.slice(-8)}\`${clSuffix}`);
  }
  const detail = detailLines.join('\n');
  const tagSeed = cleanCanvasPlain(rawTargetTitle);
  const hasDirtyQuote = tagSeed.includes('回复的消息') || tagSeed.includes('引用消息');
  let shortTag = '';
  if (tagSeed.length > 0 && !hasDirtyQuote) {
    shortTag = boardUtils.shortenFocusTitle(tagSeed).shortTitle.replace(/\s+/gu, '');
  }
  const cleanedTopicTag = shortTag.length > 0 ? cleanCanvasPlain(`话题:${shortTag}`) : '';
  return {
    routeNode: {
      id: 'route_1', title, done: true, status: 'done', kind: 'task', detail,
      ...(dispatcherSessionId.length > 0 ? { dispatcherSessionId } : {}),
    },
    ...(cleanedTopicTag.length > 0 ? { topicTag: cleanedTopicTag } : {}),
  };
}

/** 将最新执行卡合并写入机器人聚焦画布并同步更新本轮 `FocusTurnSnapshot`。 */
function syncTrackedTurnToBoard(bus: Bus, state: TrackedTurnState): void {
  const prev = boardUtils.readFocusBoardState({ bus, from: 'ch_web_api', botId: state.botId });
  const cleanPrompt = cleanCanvasPlain(state.rawPrompt);
  let rawSummary;
  if (cleanPrompt.length > 0) {
    rawSummary = `${cleanPrompt.slice(0, 120)}${cleanPrompt.length > 120 ? '...' : ''}`;
  } else {
    rawSummary = 'AI 实时执行轨迹';
  }
  const tags = state.topicTag !== undefined ? ['执行轨迹', state.topicTag] : ['执行轨迹'];
  const rawExecCard = boardUtils.normalizeSingleFocusCard({
    id: state.cardId, title: state.title, summary: rawSummary, cardKind: 'trace',
    subtasks: state.subtasks, source: 'ai', tags, updatedAt: Date.now(),
  }, 'ai');
  if (rawExecCard === undefined) return;
  const execCard = boardUtils.preserveFocusCardNotes(
    rawExecCard, [...prev.activeCards, ...prev.hiddenCards], { forcePreserveUserNote: true },
  );

  const keptActive: boardUtils.FocusCard[] = [];
  const archivedOldExec: boardUtils.FocusCard[] = [];
  for (const card of prev.activeCards) {
    if (card.isOverflowBucket || card.id === execCard.id) continue;
    if (boardUtils.isTraceFocusCard(card)) archivedOldExec.push(card);
    else keptActive.push(card);
  }
  const capped = boardUtils.enforceMaxFiveFocusCards(keptActive);
  const activeCards = [execCard, ...capped.activeCards];
  const activeIds = new Set(activeCards.map((c) => c.id));
  const nextHidden: boardUtils.FocusCard[] = [];
  const seenHidden = new Set<string>();
  for (const card of [...archivedOldExec, ...prev.hiddenCards]) {
    if (card.isOverflowBucket || activeIds.has(card.id) || seenHidden.has(card.id)) continue;
    seenHidden.add(card.id);
    nextHidden.push(card);
  }
  const nextBoard: boardUtils.FocusBoardState = {
    botId: prev.botId,
    activeCards,
    hiddenCards: nextHidden.slice(0, 60),
    overloadWarning: capped.overloadWarning,
    overloadMessage: capped.overloadMessage,
    updatedAt: Date.now(),
    turnSessionId: state.sessionId,
  };
  boardUtils.writeFocusBoardState({
    bus, from: 'ch_web_api', state: nextBoard,
    snapshotCards: activeCards, snapshotTurnKey: state.turnKey, snapshotLabel: state.title,
  });
}


// ======================================= 2. 挂载实时执行画布跟踪器主入口 =======================================

/** 挂载 AI 执行步骤、工具调用与异常拐点实时自动上画布旁听器，返回卸载函数。 */
export function mountTurnCanvasTracker(bus: Bus): () => void {
  const activeTurns = new Map<string, TrackedTurnState>();
  const turnCounterBySession = new Map<string, number>();

  const offRequestReady = bus.On({
    module: 'ch_web_api', event: 'session/request-ready', handlerName: 'trackTurnRequestReady',
    reason: '首步上下文就绪进入模型前在聚焦画布建立本轮执行卡与初始理解规划节点',
    handler: (request: Readonly<ChatRequest>) => {
      try {
        const botId = resolveTrackableBotId(request.session);
        if (botId === undefined) return;
        const sessionId = request.session.row.id;
        const existing = activeTurns.get(sessionId);
        if (existing !== undefined && !existing.finalized) {
          if (typeof request.reviewFeedback === 'string' && request.reviewFeedback.trim().length > 0) {
            existing.pendingRetryReason = request.reviewFeedback.trim();
          }
          return;
        }
        const turnIdx = (turnCounterBySession.get(sessionId) ?? 0) + 1;
        recordUtils.setBoundedMap(turnCounterBySession, sessionId, turnIdx, MAX_TURN_COUNTERS);
        let lastUserText = '';
        for (let i = request.messages.length - 1; i >= 0; i -= 1) {
          const msg = request.messages[i];
          if (msg?.role === 'user' && msg.text.trim().length > 0) {
            lastUserText = msg.text.trim();
            break;
          }
        }
        const cleanUserText = boardUtils.stripLeadingSyntheticHeaders(lastUserText);
        const { title, fromFallback } = resolveSemanticTurnTitle(request.session, cleanUserText);
        const routeInfo = buildTopicRouteNode(request.session);
        const initialSubtask: boardUtils.FocusSubtask = {
          id: 's1', title: '理解规划', done: false, kind: 'task', status: 'running',
          ...(cleanUserText.length > 0 ? { detail: `用户指令：${cleanUserText.slice(0, 600)}` } : {}),
        };
        let initialSubtasks;
        if (routeInfo !== undefined) {
          initialSubtasks = [routeInfo.routeNode, initialSubtask];
        } else {
          initialSubtasks = [initialSubtask];
        }
        const state: TrackedTurnState = {
          sessionId, botId, turnIdx,
          cardId: `exec_${sessionId}_${String(turnIdx)}`,
          turnKey: `${sessionId}#${String(turnIdx)}`,
          title, titleFromFallback: fromFallback, rawPrompt: cleanUserText,
          ...(routeInfo?.topicTag !== undefined ? { topicTag: routeInfo.topicTag } : {}),
          subtasks: initialSubtasks, stepSeq: initialSubtasks.length, pendingRetryReason: '', finalized: false,
        };
        recordUtils.setBoundedMap(activeTurns, sessionId, state, MAX_ACTIVE_TRACKED_TURNS);
        syncTrackedTurnToBoard(bus, state);
      } catch { /* 画布旁听异常绝不阻断主推理流程 */ }
    },
  });

  const offAfterModel = bus.On({
    module: 'ch_web_api', event: 'session/after-model', handlerName: 'trackTurnAfterModel',
    reason: '模型输出被驳回重试时标记拐点原因，便于后续步骤挂接异常转向分支',
    handler: (answered: AnsweredRequest) => {
      try {
        const state = activeTurns.get(answered.session.row.id);
        if (state === undefined || state.finalized) return;
        if (typeof answered.retry === 'string' && answered.retry.trim().length > 0) {
          state.pendingRetryReason = answered.retry.trim();
        }
      } catch { /* 画布旁听异常绝不阻断主推理流程 */ }
    },
  });

  const offAfterTool = bus.On({
    module: 'ch_web_api', event: 'session/after-tool', handlerName: 'trackTurnAfterTool',
    reason: '工具调用完成后在聚焦画布实时追加步骤节点或异常拐点子节点并广播刷新',
    handler: (done: ToolDone) => {
      try {
        const state = activeTurns.get(done.session.row.id);
        if (state === undefined || state.finalized) return;
        state.subtasks = settleRunningSubtasks(state.subtasks, 'done');
        state.stepSeq += 1;
        const isError = done.outcome.isError === true;
        const hadRetry = state.pendingRetryReason.length > 0;
        const detail = buildToolDetail(done.call, done.outcome, state.pendingRetryReason);
        state.pendingRetryReason = '';

        if ((isError || hadRetry) && state.subtasks.length > 0) {
          const pivotNode: boardUtils.FocusSubtask = {
            id: `p_${String(state.stepSeq)}`,
            title: isError ? '报错修正' : '异常转向',
            done: !isError,
            kind: 'pivot',
            status: isError ? 'error' : 'done',
            detail,
          };
          const lastIdx = state.subtasks.length - 1;
          const prevLast = state.subtasks[lastIdx];
          if (prevLast !== undefined) {
            state.subtasks[lastIdx] = {
              ...prevLast,
              children: [...(prevLast.children ?? []), pivotNode],
            };
          }
        } else {
          state.subtasks.push({
            id: `s_${String(state.stepSeq)}`,
            title: mapToolToShortLabel(done.call.name),
            done: true,
            kind: 'tool',
            status: 'done',
            detail,
          });
        }
        refreshFallbackTurnTitle(done.session, state);
        syncTrackedTurnToBoard(bus, state);
      } catch { /* 画布旁听异常绝不阻断主推理流程 */ }
    },
  });

  const offSessionChange = bus.On({
    module: 'ch_web_api', event: 'session/change', handlerName: 'trackTurnSessionChange',
    reason: '会话进入 done/failed/stopped 终态时收口最后步骤并固化轮次快照',
    handler: (payload: SessionChangePayload) => {
      try {
        const nextState = payload.session.row.state;
        if (nextState !== 'done' && nextState !== 'failed' && nextState !== 'stopped') return;
        const sessionId = payload.session.row.id;
        const state = activeTurns.get(sessionId);
        if (state === undefined || state.finalized) return;
        state.finalized = true;
        const okDone = nextState === 'done';
        const finalStatus = okDone ? ('done' as const) : ('error' as const);
        state.subtasks = settleRunningSubtasks(state.subtasks, finalStatus);
        const replySummary = (payload.session.row.reply || '').replace(/\r/gu, '').trim().slice(0, 600);
        const lastIdx = state.subtasks.length - 1;
        if (lastIdx >= 0 && state.subtasks[lastIdx] !== undefined) {
          const lastNode = state.subtasks[lastIdx];
          let statusLabel;
          if (okDone) {
            statusLabel = '完成摘要';
          } else if (nextState === 'stopped') {
            statusLabel = '停止说明';
          } else {
            statusLabel = '失败说明';
          }
          let nextDetail = lastNode.detail ?? '';
          if (replySummary.length > 0) {
            const suffix = `${statusLabel}：${replySummary}`;
            nextDetail = 限制工具详情长度([nextDetail, suffix].filter(Boolean).join('\n'));
          }
          state.subtasks[lastIdx] = {
            ...lastNode,
            done: okDone,
            status: finalStatus,
            ...(nextDetail.length > 0 ? { detail: nextDetail } : {}),
          };
        }
        refreshFallbackTurnTitle(payload.session, state);
        syncTrackedTurnToBoard(bus, state);
        activeTurns.delete(sessionId);
      } catch { /* 画布旁听异常绝不阻断会话收尾 */ }
    },
  });

  return () => {
    offRequestReady();
    offAfterModel();
    offAfterTool();
    offSessionChange();
    activeTurns.clear();
    turnCounterBySession.clear();
  };
}
