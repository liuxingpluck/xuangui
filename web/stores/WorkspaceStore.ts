/**
 * 积木 AI 多工作区导航页全局状态切片（Zustand 5）。
 * 1. 核心职责：管理工作区摘要列表、全工作区树形会话快照字典 `mapsByWorkspaceId`、归档开关与右侧文件抽屉清单。
 * 2. 跨视图跳转：导出 `jumpToWorkspaceSessionTrace`，支持从机器人聊天流、会话地图或定时任务直跳指定工作区会话与轨迹抽屉。
 * 3. 调用方：`App.tsx`、桌面端 `WorkspacesView`、移动端工作区视图及全站轨迹跳转入口。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as domainTypes from '../types/DomainTypes.ts';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as botStoreMod from './BotStore.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as uiStoreMod from './UiStore.ts';

//==========================================================
// 存储键常量、状态契约与并发防乱序控制变量
//==========================================================

/** 当前选中工作区 ID 的 localStorage 持久化键名。 */
const SELECTED_WORKSPACE_KEY = 'jimubots.web.selectedWorkspace';

/** 工作区全局 Zustand 5 状态切片与动作契约。 */
export interface WorkspaceStoreState {
  readonly workspaces: readonly domainTypes.WorkspaceSummary[];                                 /** 全部工作区摘要列表 */
  readonly selectedWorkspaceId: string;                                                         /** 当前选中工作区 ID */
  readonly loadingWorkspaces: boolean;                                                          /** 是否正在拉取工作区列表 */
  readonly mapSnapshot: domainTypes.WorkspaceSessionMapSnapshot | undefined;                    /** 当前工作区树形快照 */
  readonly mapsByWorkspaceId: Readonly<Record<string, domainTypes.WorkspaceSessionMapSnapshot>>; /** 全量会话快照字典 */
  readonly loadingMap: boolean;                                                                 /** 是否正在拉取会话目录 */
  readonly mapError: string;                                                                    /** 会话树拉取中文报错 */
  readonly selectedNodeId: string;                                                              /** 当前选中 20 位会话 ID */
  readonly inSessionView: boolean;                                                              /** 移动端全屏会话页标记 */
  readonly searchKeyword: string;                                                               /** 全局工作区搜索关键词 */
  readonly includeArchived: boolean;                                                            /** 全局是否显示已删除开关 */
  readonly filesDrawerOpen: boolean;                                                            /** 右侧文件抽屉开关 */
  readonly filesPath: string;                                                                   /** 当前文件浏览相对路径 */
  readonly filesEntries: readonly domainTypes.WorkspaceFileEntry[];                             /** 当前目录文件条目列表 */
  readonly filesTruncated: boolean;                                                             /** 是否达到截断上限 */
  readonly loadingFiles: boolean;                                                               /** 是否正在拉取文件清单 */
  readonly filesError: string;                                                                  /** 文件清单加载失败提示 */
  /** 拉取全部工作区摘要清单并返回默认选中 ID */
  readonly loadWorkspaces: (input?: { readonly silent?: boolean }) => Promise<string>;
  /** 切换当前选中的工作区 */
  readonly selectWorkspace: (input: { readonly workspaceId: string }) => void;
  /** 新建工作区并自动切换选中 */
  readonly createWorkspace: (input: domainTypes.CreateWorkspaceInput) => Promise<domainTypes.WorkspaceSummary>;
  /** 拉取指定工作区的会话树形地图快照 */
  readonly loadWorkspaceMap: (input: { readonly workspaceId: string; readonly silent?: boolean }) => Promise<void>;
  /** 并发拉取全部工作区的会话地图快照 */
  readonly loadAllWorkspaceMaps: (input?: {
    readonly includeArchived?: boolean; readonly silent?: boolean;
  }) => Promise<void>;
  /** 在工作区内发起新会话或从既有会话分叉派生 */
  readonly startOrForkSession: (
    input: domainTypes.StartWorkspaceSessionInput,
  ) => Promise<domainTypes.WorkspaceSessionStartResult>;
  /** 修改会话标题、归档状态或元信息 */
  readonly patchSession: (input: types.PatchSessionInput) => Promise<types.PatchSessionResult>;
  /** 展开右侧工作区文件浏览抽屉 */
  readonly openFilesDrawer: () => void;
  /** 收起右侧工作区文件浏览抽屉 */
  readonly closeFilesDrawer: () => void;
  /** 拉取指定工作区及子目录下的文件条目清单 */
  readonly loadWorkspaceFiles: (input: {
    readonly workspaceId: string; readonly subPath?: string; readonly silent?: boolean;
  }) => Promise<void>;
  /** 选中指定 20 位会话节点 */
  readonly selectNode: (input: { readonly sessionId: string }) => void;
  /** 进入移动端指定会话全屏对话视图 */
  readonly enterSessionView: (input: { readonly sessionId: string }) => void;
  /** 进入移动端新建空白会话全屏视图 */
  readonly enterNewSessionView: () => void;
  /** 退出移动端全屏会话视图并返回工作区列表 */
  readonly exitSessionView: () => void;
  /** 设置全局工作区会话搜索关键词 */
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  /** 切换全局是否显示已归档删除会话开关 */
  readonly setIncludeArchived: (input: { readonly includeArchived: boolean }) => void;
}

/** 各异步请求防乱序递增序号与在途地图请求复用表。 */
let wsListSeq = 0;
let wsMapSeq = 0;
let wsAllMapsSeq = 0;
let latestNonSilentAllSeq = 0;
let wsFilesSeq = 0;
const latestSeqByWsId = new Map<string, number>();
const inFlightMapByKey = new Map<string, { readonly seq: number; readonly promise: Promise<void> }>();

//==========================================================
// 乐观节点插入与会话补丁归并辅助
//==========================================================

/** 发起新会话或分叉后向工作区快照乐观插入新节点。 */
function insertOptimisticNode(
  snap: domainTypes.WorkspaceSessionMapSnapshot,
  started: domainTypes.WorkspaceSessionStartResult,
  promptText: string,
  thinkingEffort?: types.ThinkingEffort,
): domainTypes.WorkspaceSessionMapSnapshot {
  if (snap.nodes.some((n) => n.id === started.sessionId)) return snap;
  const node: domainTypes.SessionMapNode = {
    id: started.sessionId, botId: started.botId, botName: started.botName, originBotId: started.botId,
    currentBotId: started.botId, handledBotIds: [started.botId], kind: started.kind, state: started.state,
    steps: 0, model: started.model, thinkingEffort: started.thinkingEffort ?? thinkingEffort,
    createdAt: started.createdAt, updatedAt: started.createdAt, elapsedMs: 0,
    promptPreview: promptText.trim().slice(0, 160), replyPreview: '', messageCount: 1, toolCallCount: 0,
    forkFromSessionId: started.forkFromSessionId || null, concurrentGroup: 'wave-live',
  };
  const nextNodes = [...snap.nodes, node];
  return { ...snap, count: nextNodes.length, nodes: nextNodes };
}

/** 将会话标题或归档补丁响应应用到指定工作区快照。 */
function applyPatchToSnap(
  snap: domainTypes.WorkspaceSessionMapSnapshot,
  res: types.PatchSessionResult,
  archivedArg: boolean | undefined,
  includeArchived: boolean,
): { readonly snap: domainTypes.WorkspaceSessionMapSnapshot; readonly hit: boolean } {
  if (!snap.nodes.some((n) => n.id === res.sessionId)) return { snap, hit: false };
  let nextNodes = snap.nodes.map((node) => {
    if (node.id !== res.sessionId) return node;
    let nextState = node.state;
    if (res.archived) nextState = 'archived';
    else if (node.state === 'archived') nextState = 'done';
    return {
      ...node, title: res.title, titleSource: res.titleSource, archived: res.archived,
      archivedAt: res.archivedAt, state: nextState,
    };
  });
  if (!includeArchived && res.archived) nextNodes = nextNodes.filter((n) => n.id !== res.sessionId);
  let nextArchivedCount = snap.archivedCount;
  if (typeof nextArchivedCount === 'number') {
    if (archivedArg === true) nextArchivedCount += 1;
    if (archivedArg === false && nextArchivedCount > 0) nextArchivedCount -= 1;
  }
  return {
    hit: true, snap: { ...snap, count: nextNodes.length, archivedCount: nextArchivedCount, nodes: nextNodes },
  };
}

//==========================================================
// 工作区全局 Zustand 5 Store 实例
//==========================================================

/** 全局工作区 Zustand 5 Store 实例。 */
export const useWorkspaceStore = zustand.create<WorkspaceStoreState>((set, get) => ({
  workspaces: [], selectedWorkspaceId: commonUtils.readStorageString({ key: SELECTED_WORKSPACE_KEY }).trim(),
  loadingWorkspaces: false, mapSnapshot: undefined, mapsByWorkspaceId: {}, loadingMap: false, mapError: '',
  selectedNodeId: '', inSessionView: false, searchKeyword: '', includeArchived: false, filesDrawerOpen: false,
  filesPath: '.', filesEntries: [], filesTruncated: false, loadingFiles: false, filesError: '',

  /** 拉取全部工作区摘要列表并自动校准有效选中工作区编号。 */
  async loadWorkspaces(input): Promise<string> {
    const silent = input?.silent === true;
    const mySeq = ++wsListSeq;
    if (!silent) set({ loadingWorkspaces: true });
    try {
      const list = await apiClient.fetchWorkspaces({ silent });
      if (mySeq !== wsListSeq) return get().selectedWorkspaceId;
      const cur = get().selectedWorkspaceId;
      let resolvedId = list[0]?.id ?? '';
      if (cur && list.some((w) => w.id === cur)) resolvedId = cur;
      if (resolvedId) commonUtils.writeStorageString({ key: SELECTED_WORKSPACE_KEY, value: resolvedId });
      set({ workspaces: list, selectedWorkspaceId: resolvedId, loadingWorkspaces: false });
      return resolvedId;
    } catch {
      if (mySeq === wsListSeq) set({ loadingWorkspaces: false });
      return get().selectedWorkspaceId;
    }
  },

  /** 切换当前工作区上下文并复用缓存快照。 */
  selectWorkspace(input): void {
    const id = input.workspaceId.trim();
    if (!id || id === get().selectedWorkspaceId) return;
    commonUtils.writeStorageString({ key: SELECTED_WORKSPACE_KEY, value: id });
    wsFilesSeq += 1;
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({
      selectedWorkspaceId: id, selectedNodeId: '', inSessionView: false, mapSnapshot: get().mapsByWorkspaceId[id],
      loadingMap: false, mapError: '', filesPath: '.', filesEntries: [], filesTruncated: false,
      loadingFiles: false, filesError: '',
    });
    if (get().filesDrawerOpen) void get().loadWorkspaceFiles({ workspaceId: id, subPath: '.' });
  },

  /** 新建隔离工作区、刷新列表并立即切换进入。 */
  async createWorkspace(input): Promise<domainTypes.WorkspaceSummary> {
    const created = await apiClient.createWorkspace(input);
    logger.logLine({
      tag: 'ACTION', from: 'WorkspaceStore', target: 'createWorkspace', reason: '新建工作区', detail: created.id,
    });
    await get().loadWorkspaces({ silent: true });
    get().selectWorkspace({ workspaceId: created.id });
    return created;
  },

  /** 拉取指定工作区的树形会话快照（按工作区+归档维度复用在途请求并防乱序覆盖）。 */
  async loadWorkspaceMap(input): Promise<void> {
    // 1. 静默后台页守卫与在途同键 Promise 复用
    const cleanId = input.workspaceId.trim();
    const silent = input.silent === true;
    if (!cleanId || (silent && typeof document !== 'undefined' && document.hidden)) return;
    const includeArchived = get().includeArchived;
    const flightKey = `${cleanId}::${includeArchived ? '1' : '0'}`;
    const existing = inFlightMapByKey.get(flightKey);
    if (existing) return existing.promise;


    // 2. 分配请求序号并执行快照拉取，过期响应仅复位 loading 不污染新数据
    const mySeq = ++wsMapSeq;
    latestSeqByWsId.set(cleanId, mySeq);
    if (!silent && cleanId === get().selectedWorkspaceId) set({ loadingMap: true, mapError: '' });
    const promise = (async (): Promise<void> => {
      try {
        const data = await apiClient.fetchWorkspaceSessionMap({
          workspaceId: cleanId, limit: 200, includeArchived, silent,
        });
        const isStale = latestSeqByWsId.get(cleanId) !== mySeq || get().includeArchived !== includeArchived;
        if (isStale && !silent && cleanId === get().selectedWorkspaceId) set({ loadingMap: false });
        if (isStale) return;
        set((s) => {
          const nextMaps = { ...s.mapsByWorkspaceId, [cleanId]: data };
          if (cleanId === s.selectedWorkspaceId || !s.selectedWorkspaceId) {
            return { mapsByWorkspaceId: nextMaps, mapSnapshot: data, loadingMap: false, mapError: '' };
          }
          return { mapsByWorkspaceId: nextMaps };
        });
      } catch (err: unknown) {
        const isStale = latestSeqByWsId.get(cleanId) !== mySeq || get().includeArchived !== includeArchived;
        if (isStale && !silent && cleanId === get().selectedWorkspaceId) set({ loadingMap: false });
        if (isStale) return;
        if (cleanId === get().selectedWorkspaceId) {
          const mapError = commonUtils.extractErrorMessage({ err, fallback: '拉取工作区会话目录失败' });
          set({ loadingMap: false, mapError });
        }
      } finally {
        if (inFlightMapByKey.get(flightKey)?.seq === mySeq) inFlightMapByKey.delete(flightKey);
      }
    })();
    inFlightMapByKey.set(flightKey, { seq: mySeq, promise });
    return promise;
  },

  /** 并行批量拉取全部工作区的会话树快照。 */
  async loadAllWorkspaceMaps(input): Promise<void> {
    const silent = input?.silent === true;
    const wsList = get().workspaces;
    if (wsList.length === 0 || (silent && typeof document !== 'undefined' && document.hidden)) return;
    const includeArch = input?.includeArchived ?? get().includeArchived;
    const mySeq = ++wsAllMapsSeq;
    if (!silent) { latestNonSilentAllSeq = mySeq; set({ loadingMap: true, mapError: '' }); }
    const results = await Promise.all(wsList.map(async (ws) => {
      try {
        const snap = await apiClient.fetchWorkspaceSessionMap({
          workspaceId: ws.id, limit: 200, includeArchived: includeArch, silent,
        });
        return { wsId: ws.id, snap, errorMsg: '' };
      } catch (err: unknown) {
        const errorMsg = commonUtils.extractErrorMessage({ err, fallback: '拉取工作区会话目录失败' });
        return { wsId: ws.id, snap: undefined, errorMsg };
      }
    }));
    if (mySeq !== wsAllMapsSeq || get().includeArchived !== includeArch) {
      if (mySeq === latestNonSilentAllSeq) set({ loadingMap: false });
      return;
    }
    set((s) => {
      const nextMaps: Record<string, domainTypes.WorkspaceSessionMapSnapshot> = { ...s.mapsByWorkspaceId };
      let selectedErr = '';
      for (const r of results) {
        if (r.snap) nextMaps[r.wsId] = r.snap;
        else if (r.wsId === s.selectedWorkspaceId && r.errorMsg) selectedErr = r.errorMsg;
      }
      return {
        mapsByWorkspaceId: nextMaps, mapSnapshot: nextMaps[s.selectedWorkspaceId] ?? s.mapSnapshot,
        loadingMap: false, mapError: selectedErr,
      };
    });
  },

  /** 在指定工作区内新建根会话或分叉子会话。 */
  async startOrForkSession(input): Promise<domainTypes.WorkspaceSessionStartResult> {
    const started = await apiClient.startOrForkWorkspaceSession(input);
    const ws = input.workspaceId.trim();
    logger.logLine({
      tag: 'ACTION', from: 'WorkspaceStore', target: 'startOrForkSession',
      reason: '在工作区发起或分叉会话', detail: `ws=${ws} session=${started.sessionId}`,
    });
    set((s) => {
      const existing = s.mapsByWorkspaceId[ws];
      const source = existing ?? (s.selectedWorkspaceId === ws ? s.mapSnapshot : undefined);
      let nextMaps = s.mapsByWorkspaceId;
      let nextSel = s.mapSnapshot;
      if (source) {
        const updated = insertOptimisticNode(source, started, input.text, input.thinkingEffort);
        if (existing) nextMaps = { ...s.mapsByWorkspaceId, [ws]: updated };
        if (s.selectedWorkspaceId === ws) nextSel = updated;
      }
      if (s.selectedWorkspaceId === ws) {
        return {
          selectedNodeId: started.sessionId, inSessionView: true,
          mapSnapshot: nextSel, mapsByWorkspaceId: nextMaps,
        };
      }
      return { mapsByWorkspaceId: nextMaps };
    });
    inFlightMapByKey.clear();
    await Promise.all([
      get().loadWorkspaces({ silent: true }), get().loadWorkspaceMap({ workspaceId: ws, silent: true }),
    ]);
    return started;
  },

  /** 局部更新任意工作区会话标题或归档状态并同步全部缓存快照。 */
  async patchSession(input): Promise<types.PatchSessionResult> {
    const cleanId = input.sessionId.trim();
    const res = await apiClient.patchSession({ sessionId: cleanId, archived: input.archived, title: input.title });
    logger.logLine({
      tag: 'ACTION', from: 'WorkspaceStore', target: 'patchSession',
      reason: '更新工作区会话标题或归档状态', detail: `session=${cleanId} archived=${String(res.archived)}`,
    });
    const curWsId = get().selectedWorkspaceId;
    const includeArch = get().includeArchived;
    const affected: string[] = [];
    set((s) => {
      const nextMaps: Record<string, domainTypes.WorkspaceSessionMapSnapshot> = { ...s.mapsByWorkspaceId };
      for (const [wsId, snap] of Object.entries(s.mapsByWorkspaceId)) {
        const p = applyPatchToSnap(snap, res, input.archived, includeArch);
        if (p.hit) { nextMaps[wsId] = p.snap; affected.push(wsId); }
      }
      let nextSel = s.mapSnapshot;
      if (curWsId && nextMaps[curWsId]) nextSel = nextMaps[curWsId];
      if (nextSel && nextSel === s.mapSnapshot) {
        const pCur = applyPatchToSnap(nextSel, res, input.archived, includeArch);
        if (pCur.hit) nextSel = pCur.snap;
      }
      const hideSelected = res.archived && !includeArch && s.selectedNodeId === cleanId;
      return {
        mapsByWorkspaceId: nextMaps, mapSnapshot: nextSel,
        selectedNodeId: hideSelected ? '' : s.selectedNodeId,
        inSessionView: hideSelected ? false : s.inSessionView,
      };
    });
    inFlightMapByKey.clear();
    for (const wsId of affected) void get().loadWorkspaceMap({ workspaceId: wsId, silent: true });
    if (affected.length === 0 && curWsId) void get().loadWorkspaceMap({ workspaceId: curWsId, silent: true });
    void get().loadWorkspaces({ silent: true });
    return res;
  },

  /** 文件抽屉与工作区节点导航动作。 */
  openFilesDrawer(): void {
    set({ filesDrawerOpen: true, filesError: '' });
    if (get().selectedWorkspaceId) {
      void get().loadWorkspaceFiles({ workspaceId: get().selectedWorkspaceId, subPath: get().filesPath });
    }
  },
  closeFilesDrawer(): void { set({ filesDrawerOpen: false }); },
  async loadWorkspaceFiles(input): Promise<void> {
    const id = input.workspaceId.trim();
    if (!id || (get().selectedWorkspaceId && get().selectedWorkspaceId !== id)) return;
    const mySeq = ++wsFilesSeq;
    set({ loadingFiles: true, filesError: '' });
    try {
      const res = await apiClient.fetchWorkspaceFiles({
        workspaceId: id, subPath: input.subPath, silent: input.silent,
      });
      const isStale = mySeq !== wsFilesSeq || get().selectedWorkspaceId !== id;
      if (isStale && mySeq === wsFilesSeq) set({ loadingFiles: false });
      if (isStale) return;
      set({
        filesPath: res.path, filesEntries: res.entries, filesTruncated: res.truncated,
        loadingFiles: false, filesError: '',
      });
    } catch (err: unknown) {
      if (mySeq !== wsFilesSeq || get().selectedWorkspaceId !== id) return;
      const filesError = commonUtils.extractErrorMessage({ err, fallback: '读取工作区文件清单失败' });
      set({ loadingFiles: false, filesError });
    }
  },
  selectNode(input): void {
    const id = input.sessionId.trim();
    const log = sessionLogStoreMod.useSessionLogStore.getState();
    if (log.open && (!id || log.targetSessionId !== id)) log.closeSessionLog();
    set({ selectedNodeId: id });
  },
  enterSessionView(input): void {
    const id = input.sessionId.trim();
    if (!id) return;
    const log = sessionLogStoreMod.useSessionLogStore.getState();
    if (log.open && log.targetSessionId !== id) log.closeSessionLog();
    set({ selectedNodeId: id, inSessionView: true });
  },
  enterNewSessionView(): void {
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({ selectedNodeId: '', inSessionView: true });
  },
  exitSessionView(): void {
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({ inSessionView: false });
  },
  setSearchKeyword(input): void { set({ searchKeyword: input.keyword }); },
  setIncludeArchived(input): void {
    if (get().includeArchived === input.includeArchived) return;
    wsMapSeq += 1;
    wsAllMapsSeq += 1;
    inFlightMapByKey.clear();
    set({ includeArchived: input.includeArchived });
    void get().loadAllWorkspaceMaps({ includeArchived: input.includeArchived, silent: false });
  },
}));

//==========================================================
// 跨视图直跳工作区会话与执行轨迹辅助入口
//==========================================================

/** 跨视图直跳工作区会话或执行轨迹单对象入参契约。 */
export interface JumpWorkspaceTraceInput {
  readonly sessionId: string;                   /** 目标 20 位并发会话唯一编号 */
  readonly workspaceId?: string;                /** 可选明确已知的工作区编号 */
  readonly fallbackWorkspaceId?: string;        /** 可选兜底工作区编号 */
  readonly botId?: string;                      /** 可选关联机器人编号 */
  readonly model?: string;                      /** 可选已知会话模型标识 */
  readonly isRunning?: boolean;                 /** 可选已知会话运行态标记 */
  readonly viewMode?: types.SessionLogViewMode; /** 可选执行轨迹抽屉初始视图页签 */
  readonly openTrace?: boolean;                 /** 选中后是否立即展开右侧执行轨迹抽屉 */
}

/**
 * 从任意视图（机器人聊天流、会话地图或定时任务）直跳对应「工作区 · 具体会话」并按需展开执行轨迹。
 * @param input 目标会话 ID、可选工作区/模型提示及是否自动打开轨迹抽屉。
 */
export async function jumpToWorkspaceSessionTrace(input: JumpWorkspaceTraceInput): Promise<void> {
  // 1. 依次从显式入参、本地当前工作区快照、服务端会话详情、机器人默认工作区回溯目标工作区 ID
  const sid = input.sessionId.trim();
  if (!sid) return;
  let model = input.model?.trim() ?? '';
  let isRunning = input.isRunning === true;
  let wsId = input.workspaceId?.trim() ?? '';
  if (!wsId) {
    const localSnap = useWorkspaceStore.getState().mapSnapshot;
    const localNode = localSnap?.nodes.find((n) => n.id === sid);
    if (localNode && localSnap?.workspaceId.trim()) {
      wsId = localSnap.workspaceId.trim();
      model = model || localNode.model.trim();
      isRunning = localNode.state === 'running';
    }
  }
  if (!wsId) {
    try {
      const d = await apiClient.fetchSessionDetail({ sessionId: sid, silent: true });
      const mWsId = typeof d.meta.workspaceId === 'string' ? d.meta.workspaceId.trim() : '';
      const mWs = typeof d.meta.workspace === 'string' ? d.meta.workspace.trim() : '';
      wsId = mWsId || mWs || d.workspace.trim();
      model = model || d.model.trim();
      isRunning = d.state === 'running';
    } catch {
      wsId = '';
    }
  }
  if (!wsId) wsId = input.fallbackWorkspaceId?.trim() ?? '';
  if (!wsId) {
    const bs = botStoreMod.useBotStore.getState();
    const tid = input.botId?.trim() || bs.selectedBotId;
    wsId = bs.bots.find((b) => b.id === tid)?.workspace.trim() || 'default';
  }


  // 2. 切换至工作区一级页签、确保工作区目录已加载并选中目标会话节点
  logger.logLine({
    tag: 'ACTION', from: 'WorkspaceStore', target: 'jumpToWorkspaceSessionTrace',
    reason: '跨视图直跳工作区会话与轨迹', detail: `ws=${wsId} session=${sid}`,
  });
  uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'workspace' });
  const wsBefore = useWorkspaceStore.getState();
  if (!wsBefore.workspaces.some((w) => w.id === wsId)) await wsBefore.loadWorkspaces({ silent: true });
  const wsNow = useWorkspaceStore.getState();
  if (wsNow.selectedWorkspaceId !== wsId) wsNow.selectWorkspace({ workspaceId: wsId });
  useWorkspaceStore.getState().selectNode({ sessionId: sid });
  void useWorkspaceStore.getState().loadWorkspaceMap({ workspaceId: wsId, silent: true });


  // 3. 按需展开右侧执行轨迹抽屉并定位到指定视图页签
  if (input.openTrace !== false) {
    await sessionLogStoreMod.useSessionLogStore.getState().openSessionLog({
      sessionId: sid, viewMode: input.viewMode, model, isRunning,
    });
  }
}
