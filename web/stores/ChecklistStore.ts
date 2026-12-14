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


// ======================================= 常量、状态契约与列表归并辅助函数 =======================================

const CHECKLIST_ERR_FALLBACK = '工作清单请求失败，请稍后重试';
type ChecklistTagMatchMode = 'and' | 'or';

interface ChecklistStoreState {
  readonly items: readonly domainTypes.ChecklistItem[]; readonly selectedItemId: string;
  readonly statusFilter: domainTypes.ChecklistStatusFilter; readonly selectedTags: readonly string[];
  readonly tagMatchMode: ChecklistTagMatchMode; readonly searchKeyword: string;
  readonly loading: boolean; readonly errorMessage: string; readonly lastLoadedAt: number;
  readonly subtaskFocusTargetId: string; readonly subtaskFocusTick: number;
  readonly loadItems: (input?: { readonly silent?: boolean }) => Promise<void>;
  readonly clearError: () => void;
  readonly selectItem: (input: { readonly itemId: string }) => void;
  readonly closeDetail: () => void;
  readonly requestSubtaskFocus: (input: { readonly itemId: string }) => void;
  readonly setStatusFilter: (input: { readonly status: domainTypes.ChecklistStatusFilter }) => void;
  readonly toggleTagFilter: (input: { readonly tag: string }) => void;
  readonly toggleTagMatchMode: () => void;
  readonly applyTagFilter: (
    input: { readonly tags: readonly string[]; readonly tagMode?: ChecklistTagMatchMode },
  ) => void;
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  readonly clearAllFilters: () => void;
  readonly createItem: (input: domainTypes.CreateChecklistItemInput) => Promise<domainTypes.ChecklistItem>;
  readonly updateItem: (input: domainTypes.UpdateChecklistItemInput) => Promise<domainTypes.ChecklistItem>;
  readonly toggleItemDone: (
    input: { readonly id: string; readonly done: boolean },
  ) => Promise<domainTypes.ChecklistItem>;
  readonly deleteItem: (input: { readonly id: string }) => Promise<void>;
  readonly addBlock: (input: domainTypes.CreateChecklistBlockInput) => Promise<domainTypes.ChecklistBlock>;
  readonly updateBlock: (input: domainTypes.UpdateChecklistBlockInput) => Promise<void>;
  readonly deleteBlock: (input: domainTypes.DeleteChecklistBlockInput) => Promise<void>;
}

let checklistLoadSeq = 0;

function upsertItem(
  items: readonly domainTypes.ChecklistItem[], nextItem: domainTypes.ChecklistItem,
): readonly domainTypes.ChecklistItem[] {
  if (items.some((i) => i.id === nextItem.id)) {
    return items.map((i) => (i.id === nextItem.id ? nextItem : i));
  }
  return [nextItem, ...items];
}

function syncBlockChange(
  items: readonly domainTypes.ChecklistItem[], serverItem: domainTypes.ChecklistItem | undefined,
  itemId: string, mapBlocks: (blocks: readonly domainTypes.ChecklistBlock[]) => readonly domainTypes.ChecklistBlock[],
): readonly domainTypes.ChecklistItem[] {
  if (serverItem?.id) return upsertItem(items, serverItem);
  return items.map((item) => {
    if (item.id !== itemId) return item;
    return { ...item, blocks: mapBlocks(item.blocks), updatedAt: Date.now() };
  });
}


// ======================================= 工作清单全局 Zustand 5 Store 实例 =======================================

/** 工作清单全局 Zustand 5 Store 实例。 */
export const useChecklistStore = zustand.create<ChecklistStoreState>((set, get) => ({
  items: [], selectedItemId: '', statusFilter: 'todo', selectedTags: [], tagMatchMode: 'and',
  searchKeyword: '', loading: false, errorMessage: '', lastLoadedAt: 0, subtaskFocusTargetId: '', subtaskFocusTick: 0,

  async loadItems(input): Promise<void> {
    const silent = input?.silent === true;
    const mySeq = ++checklistLoadSeq;
    if (!silent) set({ loading: true, errorMessage: '' });
    try {
      const res = await apiClient.fetchChecklistItems({ status: 'all', silent });
      if (mySeq !== checklistLoadSeq) return;
      const curSel = get().selectedItemId;
      let nextSelectedId = '';
      if (curSel && res.items.some((i) => i.id === curSel)) nextSelectedId = curSel;
      set({
        items: res.items, selectedItemId: nextSelectedId, loading: false, errorMessage: '', lastLoadedAt: Date.now(),
      });
    } catch (err: unknown) {
      if (mySeq !== checklistLoadSeq) return;
      set({ loading: false, errorMessage: commonUtils.extractErrorMessage({ err, fallback: CHECKLIST_ERR_FALLBACK }) });
    }
  },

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
    set({ selectedTags: cur.includes(tag) ? cur.filter((i) => i !== tag) : [...cur, tag] });
  },
  toggleTagMatchMode(): void { set({ tagMatchMode: get().tagMatchMode === 'or' ? 'and' : 'or' }); },
  applyTagFilter(input): void {
    const selectedTags = commonUtils.normalizeTagList({ raw: input.tags });
    if (input.tagMode !== undefined) set({ selectedTags, tagMatchMode: input.tagMode });
    else set({ selectedTags });
  },
  setSearchKeyword(input): void { if (get().searchKeyword !== input.keyword) set({ searchKeyword: input.keyword }); },
  clearAllFilters(): void { set({ statusFilter: 'todo', selectedTags: [], tagMatchMode: 'and', searchKeyword: '' }); },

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
  toggleItemDone(input): Promise<domainTypes.ChecklistItem> {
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

  async addBlock(input): Promise<domainTypes.ChecklistBlock> {
    const res = await apiClient.createChecklistBlock(input);
    set({ items: syncBlockChange(get().items, res.item, input.itemId, (b) => [...b, res.block]) });
    return res.block;
  },
  async updateBlock(input): Promise<void> {
    const res = await apiClient.updateChecklistBlock(input);
    const mapBlocks = (blocks: readonly domainTypes.ChecklistBlock[]): readonly domainTypes.ChecklistBlock[] =>
      blocks.map((blk) => {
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
