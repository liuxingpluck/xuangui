/** Web B3 · 加载实时画布，处理刷新、回放只读和编辑回执。 */
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import * as httpBase from '../core/HttpBase.ts';
import type * as domainTypes from '../types/DomainTypes.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import {
  type FocusBoardState, type FocusCardItem, type FocusCausalRolePatch, type FocusTurnSnapshotItem,
  type FocusedCardRef, type FocusViewportEvent,
  resolveReferencedKnowledgeNodes, createEmptyFocusBoard, deleteFocusSubtask, patchFocusSubtaskRole,
  patchSubtaskRoleInTree, removeSubtaskInTree, requestFocusBoard, parseSocketRec, replaceItemById,
  toggleSubtaskInTree, updateFocusSubtaskNote,
} from '../plugins/bots-chat/FocusStageHelpers.ts';


/** 统一管理聚焦画布数据拉取、Socket.IO 实时同步、忙碌锁、卡片操作与右侧抽屉选中状态。 */
export function useFocusBoardState(input: {
  readonly botId: string; readonly focusedCardId?: string;
  readonly replay?: boolean;
  readonly silentErrors?: boolean; readonly notifyToast?: boolean;
  readonly onSelectFocusedCard?: (card: FocusedCardRef | null) => void;
  readonly onViewportCommand?: (cmd: FocusViewportEvent) => void;
}) {
  const { message: antdMsg } = antd.App.useApp();
  const [board, setBoard] = react.useState<FocusBoardState>(() => createEmptyFocusBoard(input.botId));
  const [snapshots, setSnapshots] = react.useState<readonly FocusTurnSnapshotItem[]>([]);
  const [knowledgeNodes, setKnowledgeNodes] = react.useState<readonly domainTypes.ThinkingNodeItem[]>([]);
  const [checklistItems, setChecklistItems] = react.useState<readonly domainTypes.ChecklistItem[]>([]);
  const [loading, setLoading] = react.useState<boolean>(false);
  const [loadError, setLoadError] = react.useState<string>('');
  const [busyKeys, setBusyKeys] = react.useState<ReadonlySet<string>>(() => new Set());
  const [drawerSel, setDrawerSel] = react.useState({ cardId: '', knowledgeId: '' });
  const loadSeqRef = react.useRef<number>(0);
  const activeBotIdRef = react.useRef<string>(input.botId);
  activeBotIdRef.current = input.botId;
  const onViewportRef = react.useRef(input.onViewportCommand);
  onViewportRef.current = input.onViewportCommand;

  const loadStageData = react.useCallback(async (opts?: { readonly silent?: boolean }): Promise<void> => {
    const cleanId = input.botId.trim();
    if (activeBotIdRef.current !== input.botId) return;
    if (!cleanId) {
      setBoard(createEmptyFocusBoard('')); setSnapshots([]); setKnowledgeNodes([]); setChecklistItems([]); return;
    }
    const mySeq = ++loadSeqRef.current;
    const isSilent = opts?.silent === true || input.silentErrors === true;
    if (!isSilent) setLoading(true);
    setLoadError('');
    try {
      const [boardRes, checklistRes, graphRes] = await Promise.all([
        requestFocusBoard(cleanId, { reason: '拉取机器人聚焦画布状态', silent: isSilent }),
        apiClient.fetchChecklistItems({ status: 'all', silent: isSilent }),
        apiClient.fetchThinkingGraph({ botId: cleanId, silent: true }),
      ]);
      if (activeBotIdRef.current !== input.botId || mySeq !== loadSeqRef.current) return;
      setBoard(boardRes.board);
      setSnapshots(boardRes.snapshots ?? []);
      setChecklistItems(checklistRes.items);
      setKnowledgeNodes(graphRes.nodes);
    } catch (err: unknown) {
      if (mySeq !== loadSeqRef.current || activeBotIdRef.current !== input.botId || input.silentErrors) return;
      setLoadError(commonUtils.extractErrorMessage({ err, fallback: '拉取聚焦画布状态失败' }));
    } finally { if (mySeq === loadSeqRef.current) setLoading(false); }
  }, [input.botId, input.silentErrors]);

  react.useEffect(() => {
    activeBotIdRef.current = input.botId;
    setDrawerSel({ cardId: '', knowledgeId: '' });
    setBoard(createEmptyFocusBoard(input.botId));
    setSnapshots([]);
    setKnowledgeNodes([]);
    setChecklistItems([]);
    void loadStageData({ silent: input.silentErrors });
    return () => {
      activeBotIdRef.current = '';
      loadSeqRef.current += 1;
    };
  }, [input.botId, loadStageData, input.silentErrors]);

  react.useEffect(() => {
    const cleanId = input.botId.trim();
    if (!cleanId) return undefined;
    return httpBase.subscribeSocketTopic({
      topic: 'focus',
      events: {
        'focus:changed': (raw) => {
          const parsed = parseSocketRec(raw);
          let target = '';
          if (parsed) target = httpBase.asTrim(parsed.scopeId) || httpBase.asTrim(parsed.botId);
          if (target && target !== cleanId) return;
          void loadStageData({ silent: true });
        },
        'focus:viewport': (raw) => {
          if (!onViewportRef.current) return;
          const parsed = parseSocketRec(raw) as Partial<FocusViewportEvent> | null;
          if (!parsed) return;
          const target = httpBase.asTrim(parsed.scopeId);
          if (target && target !== cleanId) return;
          let zoom: number | undefined;
          if (typeof parsed.zoom === 'number' && Number.isFinite(parsed.zoom)) zoom = parsed.zoom;
          onViewportRef.current({
            scopeId: target || cleanId, zoom, zoomAction: parsed.zoomAction,
            centerCardId: httpBase.asTrim(parsed.centerCardId) || undefined,
            centerTitle: httpBase.asTrim(parsed.centerTitle) || undefined,
            at: httpBase.asNum(parsed.at) || Date.now(),
          });
        },
      },
    });
  }, [input.botId, loadStageData]);

  const knowledgeById = react.useMemo(() => new Map(knowledgeNodes.map((n) => [n.id, n])), [knowledgeNodes]);
  const checklistById = react.useMemo(() => new Map(checklistItems.map((c) => [c.id, c])), [checklistItems]);

  // 回放期间连乐观更新也不能写入实时看板，旧回调同样检查当前视图。
  const replay = react.useRef(input.replay);
  replay.current = input.replay;
  const runBusy = react.useCallback(async (busyKey: string, task: () => Promise<void>): Promise<void> => {
    if (replay.current) return;
    setBusyKeys((prev) => new Set(prev).add(busyKey));
    try { await task(); }
    finally { setBusyKeys((prev) => { const n = new Set(prev); n.delete(busyKey); return n; }); }
  }, []);

  const notifyFocusedCard = react.useCallback((card: FocusCardItem | null): void => {
    const cb = input.onSelectFocusedCard;
    if (!cb) return;
    if (card) cb({ id: card.id, title: card.title, checklistItemId: card.checklistItemId });
    else cb(null);
  }, [input.onSelectFocusedCard]);

  const runBoardMutation = react.useCallback(async (opts: {
    readonly busyKey: string;
    readonly errorFallback: string;
    readonly exec: (targetBotId: string) => Promise<{
      readonly board: FocusBoardState;
      readonly snapshots?: readonly FocusTurnSnapshotItem[];
    }>;
    readonly onSuccess?: () => void;
  }): Promise<boolean> => {
    const targetBotId = input.botId.trim();
    if (!targetBotId || activeBotIdRef.current !== input.botId) return false;
    let ok = false;
    await runBusy(opts.busyKey, async () => {
      try {
        const boardRes = await opts.exec(targetBotId);
        if (targetBotId !== activeBotIdRef.current.trim()) return;
        // 比本次写入更早的读取不能把已更新的卡片覆盖回去。
        loadSeqRef.current += 1;
        setLoading(false);
        setBoard(boardRes.board);
        if (boardRes.snapshots !== undefined) setSnapshots(boardRes.snapshots);
        ok = true;
        if (!replay.current) opts.onSuccess?.();
      } catch (err: unknown) {
        if (targetBotId === activeBotIdRef.current.trim() && !input.silentErrors) {
          void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: opts.errorFallback }));
        }
      }
    });
    return ok;
  }, [input.botId, input.silentErrors, runBusy, antdMsg]);

  const patchBoardAction = react.useCallback(async (opts: {
    readonly busyKey: string; readonly body: Readonly<Record<string, unknown>>;
    readonly reason: string; readonly errorFallback: string; readonly onSuccess?: () => void;
  }): Promise<boolean> => runBoardMutation({
    busyKey: opts.busyKey,
    errorFallback: opts.errorFallback,
    exec: (targetBotId) => requestFocusBoard(targetBotId, { method: 'PATCH', body: opts.body, reason: opts.reason }),
    onSuccess: opts.onSuccess,
  }), [runBoardMutation]);

  const handleHideCard = react.useCallback(async (cardId: string): Promise<void> => {
    await patchBoardAction({
      busyKey: `hide:${cardId}`, body: { action: 'hide', cardId },
      reason: `取消聚焦并隐藏工作卡 ${cardId}`, errorFallback: '隐藏聚焦卡失败',
      onSuccess: () => {
        setDrawerSel((prev) => (prev.cardId === cardId ? { cardId: '', knowledgeId: '' } : prev));
        if (input.focusedCardId === cardId) notifyFocusedCard(null);
        if (input.notifyToast) void antdMsg.success('已隐藏至左侧未聚焦池（随时可点回）');
      },
    });
  }, [patchBoardAction, input.focusedCardId, input.notifyToast, notifyFocusedCard, antdMsg]);

  const handleToggleSubtask = react.useCallback(async (args: {
    readonly cardId: string; readonly subtaskId: string;
  }): Promise<void> => {
    if (replay.current || input.botId !== activeBotIdRef.current) return;
    setBoard((prev) => ({
      ...prev,
      activeCards: prev.activeCards.map((c) => {
        if (c.id !== args.cardId) return c;
        const nextSub = toggleSubtaskInTree(c.subtasks, args.subtaskId);
        return nextSub.changed ? { ...c, subtasks: nextSub.items } : c;
      }),
    }));
    const ok = await patchBoardAction({
      busyKey: `sub:${args.cardId}:${args.subtaskId}`,
      body: { action: 'toggle_subtask', cardId: args.cardId, subtaskId: args.subtaskId },
      reason: `切换聚焦卡子任务状态 ${args.subtaskId}`, errorFallback: '更新子任务状态失败',
    });
    if (!ok && input.botId === activeBotIdRef.current && !replay.current) {
      void loadStageData({ silent: true });
    }
  }, [input.botId, patchBoardAction, loadStageData]);

  const handleToggleChecklistDone = react.useCallback(async (item: domainTypes.ChecklistItem): Promise<void> => {
    await runBusy(`chk:${item.id}`, async () => {
      const nextDone = !item.done;
      setChecklistItems((p) => replaceItemById(p, item.id, { ...item, done: nextDone }));
      try {
        const u = await apiClient.updateChecklistItem({ id: item.id, done: nextDone });
        setChecklistItems((p) => replaceItemById(p, item.id, u));
      } catch (err: unknown) {
        setChecklistItems((p) => replaceItemById(p, item.id, item));
        void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '更新工作清单状态失败' }));
      }
    });
  }, [runBusy, antdMsg]);

  const handleSaveCardNotes = react.useCallback(async (args: {
    readonly cardId: string; readonly aiDetail: string; readonly userNote: string;
  }): Promise<boolean> => {
    return patchBoardAction({
      busyKey: `notes:card:${args.cardId}`,
      body: {
        action: 'update_card',
        cardId: args.cardId,
        aiDetail: args.aiDetail,
        userNote: args.userNote,
        patch: { aiDetail: args.aiDetail, userNote: args.userNote },
      },
      reason: `保存聚焦卡双栏内容 ${args.cardId}`,
      errorFallback: '保存聚焦卡内容失败',
      onSuccess: () => { if (input.notifyToast) void antdMsg.success('已保存并归档至当前时间轴节点'); },
    });
  }, [patchBoardAction, input.notifyToast, antdMsg]);

  const handleSaveSubtaskNotes = react.useCallback(async (args: {
    readonly cardId: string; readonly subtaskId: string; readonly title: string;
    readonly detail: string; readonly userNote: string; readonly causalRole?: FocusCausalRolePatch;
  }): Promise<boolean> => {
    return runBoardMutation({
      busyKey: `notes:sub:${args.cardId}:${args.subtaskId}`,
      errorFallback: '保存子节点内容失败',
      exec: (targetBotId) => updateFocusSubtaskNote({
        botId: targetBotId, cardId: args.cardId, subtaskId: args.subtaskId,
        title: args.title, detail: args.detail, userNote: args.userNote,
        ...(args.causalRole !== undefined ? { causalRole: args.causalRole } : {}),
      }),
      onSuccess: () => { if (input.notifyToast) void antdMsg.success('已保存并归档至当前时间轴节点'); },
    });
  }, [runBoardMutation, input.notifyToast, antdMsg]);

  const handlePatchSubtaskRole = react.useCallback(async (args: {
    readonly cardId: string; readonly subtaskId: string; readonly causalRole: FocusCausalRolePatch;
  }): Promise<boolean> => {
    if (replay.current || input.botId !== activeBotIdRef.current) return false;
    setBoard((prev) => ({
      ...prev,
      activeCards: prev.activeCards.map((c) => {
        if (c.id !== args.cardId) return c;
        const nextSub = patchSubtaskRoleInTree(c.subtasks, args.subtaskId, args.causalRole);
        return nextSub.changed ? { ...c, subtasks: nextSub.items } : c;
      }),
    }));
    const ok = await runBoardMutation({
      busyKey: `role:${args.cardId}:${args.subtaskId}`,
      errorFallback: '切换因果极性失败',
      exec: (targetBotId) => patchFocusSubtaskRole({
        botId: targetBotId, cardId: args.cardId, subtaskId: args.subtaskId, causalRole: args.causalRole,
      }),
    });
    if (!ok && input.botId === activeBotIdRef.current && !replay.current) {
      void loadStageData({ silent: true });
    }
    return ok;
  }, [input.botId, runBoardMutation, loadStageData]);

  const handleDeleteSubtask = react.useCallback(async (args: {
    readonly cardId: string; readonly subtaskId: string;
  }): Promise<boolean> => {
    if (replay.current || input.botId !== activeBotIdRef.current) return false;
    setBoard((prev) => ({
      ...prev,
      activeCards: prev.activeCards.map((c) => {
        if (c.id !== args.cardId) return c;
        const nextSub = removeSubtaskInTree(c.subtasks, args.subtaskId);
        return nextSub.changed ? { ...c, subtasks: nextSub.items } : c;
      }),
    }));
    const ok = await runBoardMutation({
      busyKey: `delsub:${args.cardId}:${args.subtaskId}`,
      errorFallback: '移除因素失败',
      exec: (targetBotId) => deleteFocusSubtask({
        botId: targetBotId, cardId: args.cardId, subtaskId: args.subtaskId,
      }),
      onSuccess: () => {
        if (input.notifyToast) void antdMsg.success('已移除该因素，AI 下一轮将按最新画布思考');
      },
    });
    if (!ok && input.botId === activeBotIdRef.current && !replay.current) {
      void loadStageData({ silent: true });
    }
    return ok;
  }, [input.botId, input.notifyToast, runBoardMutation, loadStageData, antdMsg]);

  const selectedCard = board.activeCards.find((c) => c.id === drawerSel.cardId);
  const selectedCardRefs = react.useMemo(() => {
    if (!selectedCard) return [];
    return resolveReferencedKnowledgeNodes(selectedCard.knowledgeIds, knowledgeById);
  }, [selectedCard, knowledgeById]);
  const chkId = selectedCard?.checklistItemId ?? '';

  return {
    board, snapshots, checklistItems, knowledgeById, checklistById, loading, loadError, busyKeys, drawerSel,
    setDrawerSel, loadStageData, notifyFocusedCard, patchBoardAction, handleHideCard, handleToggleSubtask,
    handleToggleChecklistDone, handleSaveCardNotes, handleSaveSubtaskNotes, handlePatchSubtaskRole,
    handleDeleteSubtask,
    drawerProps: {
      card: selectedCard, referencedNodes: selectedCardRefs,
      linkedChecklistItem: chkId ? checklistById.get(chkId) : undefined,
      knowledgeNode: knowledgeById.get(drawerSel.knowledgeId), busyKeys,
      onClose: () => setDrawerSel({ cardId: '', knowledgeId: '' }),
      onBackToCard: () => setDrawerSel((prev) => ({ ...prev, knowledgeId: '' })),
      onOpenKnowledgeNode: (nodeId: string) => setDrawerSel((prev) => ({ ...prev, knowledgeId: nodeId })),
      onHideCard: handleHideCard, onToggleSubtask: handleToggleSubtask,
      onToggleChecklistDone: handleToggleChecklistDone,
      onSaveCardNotes: handleSaveCardNotes, onSaveSubtaskNotes: handleSaveSubtaskNotes,
      onPatchSubtaskRole: handlePatchSubtaskRole, onDeleteSubtask: handleDeleteSubtask,
      onKnowledgeUpdated: (u: domainTypes.ThinkingNodeItem) => setKnowledgeNodes((p) => replaceItemById(p, u.id, u)),
    },
  };
}
