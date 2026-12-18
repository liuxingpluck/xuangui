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


// ======================================= 存储键常量、状态契约与并发防乱序控制变量 =======================================

const SELECTED_WORKSPACE_KEY = 'jimubots.web.selectedWorkspace';

interface WorkspaceStoreState {
  readonly workspaces: readonly domainTypes.WorkspaceSummary[]; readonly selectedWorkspaceId: string;
  readonly loadingWorkspaces: boolean; readonly mapSnapshot: domainTypes.WorkspaceSessionMapSnapshot | undefined;
  readonly mapsByWorkspaceId: Readonly<Record<string, domainTypes.WorkspaceSessionMapSnapshot>>;
  readonly loadingMap: boolean; readonly mapError: string; readonly selectedNodeId: string;
  readonly inSessionView: boolean; readonly searchKeyword: string; readonly includeArchived: boolean;
  readonly navigationRevision: number; /** 每次选择或离开会话后递增，阻止旧回执覆盖新导航 */
  readonly filesDrawerOpen: boolean; readonly filesPath: string;
  readonly filesEntries: readonly domainTypes.WorkspaceFileEntry[];
  readonly filesTruncated: boolean; readonly loadingFiles: boolean; readonly filesError: string;
  readonly loadWorkspaces: (input?: { readonly silent?: boolean }) => Promise<string>;
  readonly selectWorkspace: (input: { readonly workspaceId: string }) => void;
  readonly createWorkspace: (input: domainTypes.CreateWorkspaceInput) => Promise<domainTypes.WorkspaceSummary>;
  readonly loadWorkspaceMap: (input: { readonly workspaceId: string; readonly silent?: boolean }) => Promise<void>;
  readonly loadAllWorkspaceMaps: (
    input?: { readonly includeArchived?: boolean; readonly silent?: boolean },
  ) => Promise<void>;
  readonly insertStartedSession: (input: {
    started: domainTypes.WorkspaceSessionStartResult; text: string; thinkingEffort?: types.ThinkingEffort;
  }) => void;
  readonly patchSession: (input: types.PatchSessionInput) => Promise<types.PatchSessionResult>;
  readonly openFilesDrawer: () => void; readonly closeFilesDrawer: () => void;
  readonly loadWorkspaceFiles: (input: {
    readonly workspaceId: string; readonly subPath?: string; readonly silent?: boolean;
  }) => Promise<void>;
  readonly selectNode: (input: { readonly sessionId: string }) => void;
  readonly enterSessionView: (input: { readonly sessionId: string }) => void;
  readonly enterNewSessionView: () => void; readonly exitSessionView: () => void;
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  readonly setIncludeArchived: (input: { readonly includeArchived: boolean }) => void;
}

let wsListSeq = 0;
let wsMapSeq = 0;
let wsFilesSeq = 0;
const latestSeqByWsId = new Map<string, number>();
const inFlightMapByKey = new Map<string, { readonly seq: number; readonly promise: Promise<void> }>();
const snapshotVersions = new WeakMap<domainTypes.WorkspaceSessionMapSnapshot, string>();


/** 生成时间每次都会变化，按实际树数据比较，复用旧快照时无需重新序列化。 */
function getSnapshotVersion(snapshot: domainTypes.WorkspaceSessionMapSnapshot): string {
  const known = snapshotVersions.get(snapshot);
  if (known !== undefined) return known;
  const { ok, workspaceId, count, archivedCount, nodes, edges } = snapshot;
  const version = JSON.stringify([ok, workspaceId, count, archivedCount, nodes, edges]);
  snapshotVersions.set(snapshot, version);
  return version;
}


/** 写成功后丢弃写前快照，不能让旧请求在新请求开始前覆盖乐观节点。 */
function invalidateMap(workspaceId: string): void {
  latestSeqByWsId.delete(workspaceId);
  inFlightMapByKey.delete(`${workspaceId}::1`);
  inFlightMapByKey.delete(`${workspaceId}::0`);
}

const closeLogIfDifferent = (keepSessionId?: string): void => {
  const log = sessionLogStoreMod.useSessionLogStore.getState();
  if (log.open && (!keepSessionId || log.targetSessionId !== keepSessionId)) log.closeSessionLog();
};


// ======================================= 乐观节点插入与会话补丁归并辅助 =======================================

function insertOptimisticNode(
  snap: domainTypes.WorkspaceSessionMapSnapshot, started: domainTypes.WorkspaceSessionStartResult,
  promptText: string, thinkingEffort?: types.ThinkingEffort,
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

function applyPatchToSnap(
  snap: domainTypes.WorkspaceSessionMapSnapshot, res: types.PatchSessionResult,
  archivedArg: boolean | undefined, includeArchived: boolean,
): { readonly snap: domainTypes.WorkspaceSessionMapSnapshot; readonly hit: boolean } {
  if (!snap.nodes.some((n) => n.id === res.sessionId)) return { snap, hit: false };
  let nextNodes = snap.nodes.map((node) => {
    if (node.id !== res.sessionId) return node;
    let nextState = node.state;
    if (res.archived) nextState = 'archived';
    else if (node.state === 'archived') nextState = 'done';
    return {
      ...node, title: res.title, titleSource: res.titleSource,
      archived: res.archived, archivedAt: res.archivedAt, state: nextState,
    };
  });
  if (!includeArchived && res.archived) nextNodes = nextNodes.filter((n) => n.id !== res.sessionId);
  let nextArchivedCount = snap.archivedCount;
  if (typeof nextArchivedCount === 'number') {
    if (archivedArg === true) nextArchivedCount += 1;
    if (archivedArg === false && nextArchivedCount > 0) nextArchivedCount -= 1;
  }
  return { hit: true, snap: { ...snap, count: nextNodes.length, archivedCount: nextArchivedCount, nodes: nextNodes } };
}


// ======================================= 工作区全局 Zustand 5 Store 实例 =======================================

/** 全局工作区 Zustand 5 Store 实例。 */
export const useWorkspaceStore = zustand.create<WorkspaceStoreState>((set, get) => ({
  workspaces: [], selectedWorkspaceId: commonUtils.readStorageString({ key: SELECTED_WORKSPACE_KEY }).trim(),
  loadingWorkspaces: false, mapSnapshot: undefined, mapsByWorkspaceId: {}, loadingMap: false, mapError: '',
  selectedNodeId: '', inSessionView: false, navigationRevision: 0, searchKeyword: '', includeArchived: false,
  filesDrawerOpen: false,
  filesPath: '.', filesEntries: [], filesTruncated: false, loadingFiles: false, filesError: '',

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
      if (cur !== resolvedId) get().selectWorkspace({ workspaceId: resolvedId });
      if (JSON.stringify(list) !== JSON.stringify(get().workspaces)) {
        set({ workspaces: list, loadingWorkspaces: false });
      } else if (get().loadingWorkspaces) {
        set({ loadingWorkspaces: false });
      }
      return resolvedId;
    } catch {
      if (mySeq === wsListSeq) set({ loadingWorkspaces: false });
      return get().selectedWorkspaceId;
    }
  },

  selectWorkspace(input): void {
    const id = input.workspaceId.trim();
    if (id === get().selectedWorkspaceId) return;
    commonUtils.writeStorageString({ key: SELECTED_WORKSPACE_KEY, value: id });
    wsFilesSeq += 1;
    closeLogIfDifferent();
    set({
      selectedWorkspaceId: id, selectedNodeId: '', inSessionView: false, mapSnapshot: get().mapsByWorkspaceId[id],
      navigationRevision: get().navigationRevision + 1, filesDrawerOpen: false,
      loadingMap: false, mapError: '', filesPath: '.', filesEntries: [], filesTruncated: false,
      loadingFiles: false, filesError: '',
    });
  },

  async createWorkspace(input): Promise<domainTypes.WorkspaceSummary> {
    const created = await apiClient.createWorkspace(input);
    logger.logLine({
      tag: 'ACTION', from: 'WorkspaceStore', target: 'createWorkspace', reason: '新建工作区', detail: created.id,
    });
    await get().loadWorkspaces({ silent: true });
    get().selectWorkspace({ workspaceId: created.id });
    return created;
  },

  async loadWorkspaceMap(input): Promise<void> {
    const cleanId = input.workspaceId.trim();
    const silent = input.silent === true;
    if (!cleanId || (silent && typeof document !== 'undefined' && document.hidden)) return;
    const includeArchived = get().includeArchived;
    const flightKey = `${cleanId}::${includeArchived ? '1' : '0'}`;
    const existing = inFlightMapByKey.get(flightKey);
    if (existing) return existing.promise;

    const mySeq = ++wsMapSeq;
    latestSeqByWsId.set(cleanId, mySeq);
    if (!silent && cleanId === get().selectedWorkspaceId) set({ loadingMap: true, mapError: '' });
    const checkStale = (): boolean => latestSeqByWsId.get(cleanId) !== mySeq
      || get().includeArchived !== includeArchived;
    const promise = (async (): Promise<void> => {
      try {
        const data = await apiClient.fetchWorkspaceSessionMap({
          workspaceId: cleanId, limit: 200, includeArchived, silent,
        });
        if (checkStale()) return;
        set((s) => {
          const prior = s.mapsByWorkspaceId[cleanId];
          if (prior && getSnapshotVersion(prior) === getSnapshotVersion(data)) {
            const busy = s.loadingMap || s.mapError.length > 0;
            if (cleanId === s.selectedWorkspaceId && busy) return { loadingMap: false, mapError: '' };
            return s;
          }
          const nextMaps = { ...s.mapsByWorkspaceId, [cleanId]: data };
          if (cleanId === s.selectedWorkspaceId) {
            return { mapsByWorkspaceId: nextMaps, mapSnapshot: data, loadingMap: false, mapError: '' };
          }
          return { mapsByWorkspaceId: nextMaps };
        });
      } catch (err: unknown) {
        if (checkStale()) return;
        if (cleanId === get().selectedWorkspaceId) {
          set({ loadingMap: false, mapError: commonUtils.extractErrorMessage({ err, fallback: '拉取工作区会话目录失败' }) });
        }
      } finally {
        if (inFlightMapByKey.get(flightKey)?.seq === mySeq) inFlightMapByKey.delete(flightKey);
      }
    })();
    inFlightMapByKey.set(flightKey, { seq: mySeq, promise });
    return promise;
  },

  async loadAllWorkspaceMaps(input): Promise<void> {
    const silent = input?.silent === true;
    const wsList = get().workspaces;
    if (wsList.length === 0 || (silent && typeof document !== 'undefined' && document.hidden)) return;
    if (input?.includeArchived !== undefined && input.includeArchived !== get().includeArchived) return;
    // 单区与批量共用在途请求，每个工作区完成时立即提交，不等待最慢的工作区。
    await Promise.all(wsList.map(({ id }) => get().loadWorkspaceMap({ workspaceId: id, silent })));
  },

  insertStartedSession({ started, text, thinkingEffort }) {
    const ws = started.workspaceId;
    invalidateMap(ws);
    set((s) => {
      const selected = s.selectedWorkspaceId === ws;
      const source = s.mapsByWorkspaceId[ws] ?? {
        workspaceId: ws, count: 0, generatedAt: started.createdAt, nodes: [], edges: [], ok: true,
      };
      const node = insertOptimisticNode(source, started, text, thinkingEffort);
      const mapsByWorkspaceId = { ...s.mapsByWorkspaceId, [ws]: node };
      if (!selected) return { mapsByWorkspaceId };
      return { mapSnapshot: node, mapsByWorkspaceId, loadingMap: false, mapError: '' };
    });
  },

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
      const nextMaps = { ...s.mapsByWorkspaceId };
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
        navigationRevision: hideSelected ? s.navigationRevision + 1 : s.navigationRevision,
      };
    });
    if (affected.length === 0 && curWsId) affected.push(curWsId);
    for (const wsId of affected) {
      invalidateMap(wsId);
      void get().loadWorkspaceMap({ workspaceId: wsId, silent: true });
    }
    void get().loadWorkspaces({ silent: true });
    return res;
  },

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
    closeLogIfDifferent(id);
    set({ selectedNodeId: id, navigationRevision: get().navigationRevision + 1 });
  },
  enterSessionView(input): void {
    const id = input.sessionId.trim();
    if (!id) return;
    closeLogIfDifferent(id);
    set({ selectedNodeId: id, inSessionView: true, navigationRevision: get().navigationRevision + 1 });
  },
  enterNewSessionView(): void {
    closeLogIfDifferent();
    set({ selectedNodeId: '', inSessionView: true, navigationRevision: get().navigationRevision + 1 });
  },
  exitSessionView(): void {
    closeLogIfDifferent();
    set({ inSessionView: false, navigationRevision: get().navigationRevision + 1 });
  },
  setSearchKeyword(input): void { set({ searchKeyword: input.keyword }); },
  setIncludeArchived(input): void {
    if (get().includeArchived === input.includeArchived) return;
    latestSeqByWsId.clear();
    inFlightMapByKey.clear();
    set({ includeArchived: input.includeArchived, loadingMap: false });
    void get().loadAllWorkspaceMaps({ includeArchived: input.includeArchived, silent: false });
  },
}));


// ======================================= 跨视图直跳工作区会话与执行轨迹辅助入口 =======================================

interface JumpWorkspaceTraceInput {
  readonly sessionId: string; readonly workspaceId?: string; readonly fallbackWorkspaceId?: string;
  readonly botId?: string; readonly model?: string; readonly isRunning?: boolean;
  readonly viewMode?: types.SessionLogViewMode; readonly openTrace?: boolean;
}

/** 从任意视图（机器人聊天流、会话地图或定时任务）直跳对应「工作区 · 具体会话」并按需展开执行轨迹。 */
export async function jumpToWorkspaceSessionTrace(input: JumpWorkspaceTraceInput): Promise<void> {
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
    } catch { wsId = ''; }
  }
  if (!wsId) wsId = input.fallbackWorkspaceId?.trim() ?? '';
  if (!wsId) {
    const bs = botStoreMod.useBotStore.getState();
    const tid = input.botId?.trim() || bs.selectedBotId;
    wsId = bs.bots.find((b) => b.id === tid)?.workspace.trim() || 'default';
  }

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

  if (input.openTrace !== false) {
    await sessionLogStoreMod.useSessionLogStore.getState().openSessionLog({
      sessionId: sid, viewMode: input.viewMode, model, isRunning,
    });
  }
}
