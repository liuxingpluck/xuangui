/**
 * 积木 AI「工作清单 / 工作台」全局状态切片（Zustand 5）。
 * 1. 核心职责：管理全量任务条目、当前选中任务、状态/多标签（AND/OR）/关键词筛选条件及子任务聚焦信号。
 * 2. 并发保护：通过递增请求序列号 `checklistLoadSeq` 防止慢请求乱序覆盖最新任务快照。
 * 3. 调用方：`App.tsx`、桌面端 `ChecklistView` 及移动端 `MobileChecklistView`。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as domainTypes from '../types/DomainTypes.ts';
import * as commonUtils from '../utils/CommonUtils.ts';

//==========================================================
// 常量、状态契约与列表归并辅助函数
//==========================================================

/** 工作清单接口请求失败时的默认中文兜底提示文案。 */
const CHECKLIST_ERR_FALLBACK = '工作清单请求失败，请稍后重试';

/** 多标签组合筛选逻辑模式（全部命中 / 任一命中）。 */
export type ChecklistTagMatchMode = 'and' | 'or';

/** 工作清单 Zustand 5 全局状态切片与动作契约。 */
export interface ChecklistStoreState {
  readonly items: readonly domainTypes.ChecklistItem[];         /** 全量任务列表 */
  readonly selectedItemId: string;                              /** 当前选中任务 ID */
  readonly statusFilter: domainTypes.ChecklistStatusFilter;     /** 状态筛选条件 */
  readonly selectedTags: readonly string[];                     /** 已选中的标签数组 */
  readonly tagMatchMode: ChecklistTagMatchMode;                 /** 多标签组合筛选逻辑 */
  readonly searchKeyword: string;                               /** 实时关键词搜索文本 */
  readonly loading: boolean;                                    /** 是否正在拉取任务列表 */
  readonly errorMessage: string;                                /** 列表拉取失败中文错误提示 */
  readonly lastLoadedAt: number;                                /** 最近一次成功拉取时间戳 */
  readonly subtaskFocusTargetId: string;                        /** 待自动聚焦子任务输入框的父任务 ID */
  readonly subtaskFocusTick: number;                            /** 子任务聚焦触发脉冲 */
  /** 从服务端拉取工作清单全量任务列表 */
  readonly loadItems: (input?: { readonly silent?: boolean }) => Promise<void>;
  /** 清空列表加载错误提示 */
  readonly clearError: () => void;
  /** 选中指定工作清单任务以展开详情面板 */
  readonly selectItem: (input: { readonly itemId: string }) => void;
  /** 关闭当前打开的任务详情面板 */
  readonly closeDetail: () => void;
  /** 请求自动聚焦指定父任务的子任务输入框 */
  readonly requestSubtaskFocus: (input: { readonly itemId: string }) => void;
  /** 设置任务状态筛选条件（全部 / 未完成 / 已完成） */
  readonly setStatusFilter: (input: { readonly status: domainTypes.ChecklistStatusFilter }) => void;
  /** 切换单个标签筛选条件的选中态 */
  readonly toggleTagFilter: (input: { readonly tag: string }) => void;
  /** 设置多标签组合匹配模式（AND / OR） */
  readonly setTagMatchMode: (input: { readonly mode: ChecklistTagMatchMode }) => void;
  /** 在 AND 与 OR 之间切换多标签匹配模式 */
  readonly toggleTagMatchMode: () => void;
  /** 一次性覆写选中的标签集合与可选匹配模式 */
  readonly applyTagFilter: (input: {
    readonly tags: readonly string[]; readonly tagMode?: ChecklistTagMatchMode;
  }) => void;
  /** 更新实时关键词搜索过滤文本 */
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  /** 重置状态、标签与关键词等全部筛选条件 */
  readonly clearAllFilters: () => void;
  /** 创建工作清单主任务或子任务并同步本地状态 */
  readonly createItem: (input: domainTypes.CreateChecklistItemInput) => Promise<domainTypes.ChecklistItem>;
  /** 更新指定工作清单任务并同步本地状态 */
  readonly updateItem: (input: domainTypes.UpdateChecklistItemInput) => Promise<domainTypes.ChecklistItem>;
  /** 快速切换指定任务的完成勾选状态 */
  readonly toggleItemDone: (input: {
    readonly id: string; readonly done: boolean;
  }) => Promise<domainTypes.ChecklistItem>;
  /** 删除指定工作清单任务并清理本地选中态 */
  readonly deleteItem: (input: { readonly id: string }) => Promise<void>;
  /** 为指定任务追加一条进展记录块 */
  readonly addBlock: (input: domainTypes.CreateChecklistBlockInput) => Promise<domainTypes.ChecklistBlock>;
  /** 更新指定任务下的某条进展记录块 */
  readonly updateBlock: (input: domainTypes.UpdateChecklistBlockInput) => Promise<void>;
  /** 删除指定任务下的某条进展记录块 */
  readonly deleteBlock: (input: domainTypes.DeleteChecklistBlockInput) => Promise<void>;
}

/** 防乱序覆盖的单调递增列表加载序列号。 */
let checklistLoadSeq = 0;

/** 在任务列表中原地替换已更新任务，不存在则前置插入。 */
function upsertItem(
  items: readonly domainTypes.ChecklistItem[],
  nextItem: domainTypes.ChecklistItem,
): readonly domainTypes.ChecklistItem[] {
  if (items.some((i) => i.id === nextItem.id)) {
    return items.map((i) => (i.id === nextItem.id ? nextItem : i));
  }
  return [nextItem, ...items];
}

/** 通用进展记录块变更同步辅助：优先应用服务端完整任务，否则本地原地更新。 */
function syncBlockChange(
  items: readonly domainTypes.ChecklistItem[],
  serverItem: domainTypes.ChecklistItem | undefined,
  itemId: string,
  mapBlocks: (blocks: readonly domainTypes.ChecklistBlock[]) => readonly domainTypes.ChecklistBlock[],
): readonly domainTypes.ChecklistItem[] {
  if (serverItem?.id) return upsertItem(items, serverItem);
  return items.map((item) => {
    if (item.id !== itemId) return item;
    return { ...item, blocks: mapBlocks(item.blocks), updatedAt: Date.now() };
  });
}

//==========================================================
// 工作清单全局 Zustand 5 Store 实例
//==========================================================

/** 工作清单全局 Zustand 5 Store 实例。 */
export const useChecklistStore = zustand.create<ChecklistStoreState>((set, get) => ({
  items: [], selectedItemId: '', statusFilter: 'todo', selectedTags: [], tagMatchMode: 'and',
  searchKeyword: '', loading: false, errorMessage: '', lastLoadedAt: 0, subtaskFocusTargetId: '', subtaskFocusTick: 0,

  /** 从后端拉取全量工作清单任务列表（带单调序列号防乱序覆盖）。 */
  async loadItems(input): Promise<void> {
    // 1. 分配本次请求序号并视静默开关进入加载态
    const silent = input?.silent === true;
    const mySeq = ++checklistLoadSeq;
    if (!silent) set({ loading: true, errorMessage: '' });


    // 2. 拉取全量任务并校验序号，同时保活仍然存在的当前选中任务 ID
    try {
      const res = await apiClient.fetchChecklistItems({ status: 'all', silent });
      if (mySeq !== checklistLoadSeq) return;
      const curSel = get().selectedItemId;
      const nextSelectedId = curSel && res.items.some((i) => i.id === curSel) ? curSel : '';
      set({
        items: res.items, selectedItemId: nextSelectedId, loading: false, errorMessage: '', lastLoadedAt: Date.now(),
      });
    } catch (err: unknown) {
      if (mySeq !== checklistLoadSeq) return;
      set({ loading: false, errorMessage: commonUtils.extractErrorMessage({ err, fallback: CHECKLIST_ERR_FALLBACK }) });
    }
  },

  /** 基础选中、筛选与清除状态动作。 */
  clearError(): void { if (get().errorMessage) set({ errorMessage: '' }); },
  selectItem(input): void {
    const id = input.itemId.trim();
    if (id !== get().selectedItemId) set({ selectedItemId: id });
  },
  closeDetail(): void { if (get().selectedItemId) set({ selectedItemId: '' }); },
  requestSubtaskFocus(input): void {
    const id = input.itemId.trim();
    if (id) set((p) => ({ selectedItemId: id, subtaskFocusTargetId: id, subtaskFocusTick: p.subtaskFocusTick + 1 }));
  },
  setStatusFilter(input): void { if (get().statusFilter !== input.status) set({ statusFilter: input.status }); },
  toggleTagFilter(input): void {
    const tag = commonUtils.normalizeTagText({ raw: input.tag });
    if (!tag) return;
    const cur = get().selectedTags;
    const nextTags = cur.includes(tag) ? cur.filter((i) => i !== tag) : [...cur, tag];
    set({ selectedTags: nextTags });
  },
  setTagMatchMode(input): void { if (get().tagMatchMode !== input.mode) set({ tagMatchMode: input.mode }); },
  toggleTagMatchMode(): void { set({ tagMatchMode: get().tagMatchMode === 'or' ? 'and' : 'or' }); },
  applyTagFilter(input): void {
    const selectedTags = commonUtils.normalizeTagList({ raw: input.tags });
    set(input.tagMode !== undefined ? { selectedTags, tagMatchMode: input.tagMode } : { selectedTags });
  },
  setSearchKeyword(input): void { if (get().searchKeyword !== input.keyword) set({ searchKeyword: input.keyword }); },
  clearAllFilters(): void { set({ statusFilter: 'todo', selectedTags: [], tagMatchMode: 'and', searchKeyword: '' }); },

  /** 新建、更新、切换完成与删除工作清单任务。 */
  async createItem(input): Promise<domainTypes.ChecklistItem> {
    const created = await apiClient.createChecklistItem(input);
    const keepSel = input.preserveSelection === true || input.openDetail === false;
    const nextSelectedId = keepSel ? get().selectedItemId : created.id;
    set({ items: upsertItem(get().items, created), selectedItemId: nextSelectedId, errorMessage: '' });
    logger.logLine({
      tag: 'ACTION', from: 'ChecklistStore', target: 'createItem',
      reason: '用户新建工作清单任务', detail: `${created.id} · ${created.title}`,
    });
    return created;
  },
  async updateItem(input): Promise<domainTypes.ChecklistItem> {
    const updated = await apiClient.updateChecklistItem(input);
    set({ items: upsertItem(get().items, updated) });
    return updated;
  },
  async toggleItemDone(input): Promise<domainTypes.ChecklistItem> {
    return get().updateItem({ id: input.id, done: input.done });
  },
  async deleteItem(input): Promise<void> {
    await apiClient.deleteChecklistItem({ id: input.id });
    const prev = get().items;
    const promotedParentId = prev.find((i) => i.id === input.id)?.parentId ?? null;
    const nextItems = prev.filter((i) => i.id !== input.id)
      .map((i) => (i.parentId === input.id ? { ...i, parentId: promotedParentId } : i));
    const nextSelectedId = get().selectedItemId === input.id ? '' : get().selectedItemId;
    set({ items: nextItems, selectedItemId: nextSelectedId });
    logger.logLine({ tag: 'ACTION', from: 'ChecklistStore', target: 'deleteItem', reason: '删除任务', detail: input.id });
  },

  /** 追加、修改与删除任务下的进展记录块。 */
  async addBlock(input): Promise<domainTypes.ChecklistBlock> {
    const res = await apiClient.createChecklistBlock(input);
    set({ items: syncBlockChange(get().items, res.item, input.itemId, (b) => [...b, res.block]) });
    return res.block;
  },
  async updateBlock(input): Promise<void> {
    const res = await apiClient.updateChecklistBlock(input);
    const mapBlocks = (
      blocks: readonly domainTypes.ChecklistBlock[],
    ): readonly domainTypes.ChecklistBlock[] => blocks.map((blk) => {
      if (blk.id !== input.blockId) return blk;
      if (res.block?.id) return res.block;
      return {
        ...blk, title: input.title ?? blk.title, content: input.content ?? blk.content, updatedAt: Date.now(),
      };
    });
    set({ items: syncBlockChange(get().items, res.item, input.itemId, mapBlocks) });
  },
  async deleteBlock(input): Promise<void> {
    const res = await apiClient.deleteChecklistBlock(input);
    const nextItems = syncBlockChange(
      get().items, res.item, input.itemId, (b) => b.filter((x) => x.id !== input.blockId),
    );
    set({ items: nextItems });
  },
}));
