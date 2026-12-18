/**
 * 积木 AI「工作清单 / 工作台」全局状态切片（Zustand 5）。
 * 1. 核心职责：管理全量任务条目、当前选中任务、状态/多标签（AND/OR）/关键词筛选条件及子任务聚焦信号。
 * 2. 并发保护：通过递增请求序列号 `checklistLoadSeq` 防止慢请求乱序覆盖最新任务快照。
 * 3. 调用方：`App.tsx`、桌面端 `ChecklistView` 及移动端 `MobileChecklistView`。
 */
import * as react from 'react';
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
let writeRevision = 0;
const itemRevisions = new Map<string, number>();
const writeQueues = new Map<string, Promise<unknown>>();


/** 同一任务的属性与进展接口都可能返回整条任务，串行请求避免两个字段的更新相互抹除。 */
async function writeItem<T>(id: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(id) ?? Promise.resolve();
  const start = (): Promise<T> => {
    // 删除成功后的迟到操作不再下发，删除失败则继续处理后续草稿。
    const items = useChecklistStore.getState().items;
    if (!items.some((item) => item.id === id)) throw new Error('任务已不存在');
    return task();
  };
  const request = previous.then(start, start);
  writeQueues.set(id, request);
  try {
    return await request;
  } finally {
    if (writeQueues.get(id) === request) writeQueues.delete(id);
  }
}


/** 旧列表只能更新未写入的行。新建、删除及被提升的直属子项都以已确认的本地版本为准。 */
function mergeSnapshot(input: {
  readonly revision: number;
  readonly current: readonly domainTypes.ChecklistItem[];
  readonly incoming: readonly domainTypes.ChecklistItem[];
}): readonly domainTypes.ChecklistItem[] {
  if (input.revision === writeRevision) return input.incoming;
  const newer = (item: domainTypes.ChecklistItem): boolean => (itemRevisions.get(item.id) ?? 0) > input.revision;
  const live = new Map(input.current.map((item) => [item.id, item]));
  const merged = input.incoming.flatMap((item) => {
    if (!newer(item)) return [item];
    const updated = live.get(item.id);
    live.delete(item.id);
    return updated ? [updated] : [];
  });
  return [...Array.from(live.values()).filter(newer), ...merged];
}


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
    const revision = writeRevision;
    if (!silent) set({ loading: true, errorMessage: '' });
    try {
      const res = await apiClient.fetchChecklistItems({ status: 'all', silent });
      if (mySeq !== checklistLoadSeq) return;
      const items = mergeSnapshot({ revision, current: get().items, incoming: res.items });
      const curSel = get().selectedItemId;
      let nextSelectedId = '';
      if (curSel && items.some((i) => i.id === curSel)) nextSelectedId = curSel;
      set({
        items, selectedItemId: nextSelectedId, loading: false, errorMessage: '', lastLoadedAt: Date.now(),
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
    const selected = get().selectedItemId;
    const created = await apiClient.createChecklistItem(input);
    itemRevisions.set(created.id, ++writeRevision);
    const keepSel = input.preserveSelection === true || input.openDetail === false || selected !== get().selectedItemId;
    const nextSelectedId = keepSel ? get().selectedItemId : created.id;
    set({ items: upsertItem(get().items, created), selectedItemId: nextSelectedId, errorMessage: '' });
    logger.logLine({
      tag: 'ACTION', from: 'ChecklistStore', target: 'createItem',
      reason: '用户新建工作清单任务', detail: `${created.id} · ${created.title}`,
    });
    return created;
  },
  async updateItem(input): Promise<domainTypes.ChecklistItem> {
    return writeItem(input.id, async () => {
      const updated = await apiClient.updateChecklistItem(input);
      itemRevisions.set(input.id, ++writeRevision);
      set({ items: upsertItem(get().items, updated) });
      return updated;
    });
  },
  toggleItemDone(input): Promise<domainTypes.ChecklistItem> {
    return get().updateItem({ id: input.id, done: input.done });
  },
  async deleteItem(input): Promise<void> {
    return writeItem(input.id, async () => {
      await apiClient.deleteChecklistItem({ id: input.id });
      const version = ++writeRevision;
      itemRevisions.set(input.id, version);
      const prev = get().items;
      const promotedParentId = prev.find((i) => i.id === input.id)?.parentId ?? null;
      const nextItems = prev.filter((i) => i.id !== input.id)
        .map((i) => {
          if (i.parentId !== input.id) return i;
          itemRevisions.set(i.id, version);
          return { ...i, parentId: promotedParentId };
        });
      const nextSelectedId = get().selectedItemId === input.id ? '' : get().selectedItemId;
      set({ items: nextItems, selectedItemId: nextSelectedId });
      logger.logLine({
        tag: 'ACTION', from: 'ChecklistStore', target: 'deleteItem', reason: '删除任务', detail: input.id,
      });
    });
  },

  async addBlock(input): Promise<domainTypes.ChecklistBlock> {
    return writeItem(input.itemId, async () => {
      const res = await apiClient.createChecklistBlock(input);
      itemRevisions.set(input.itemId, ++writeRevision);
      set({ items: syncBlockChange(get().items, res.item, input.itemId, (b) => [...b, res.block]) });
      return res.block;
    });
  },
  async updateBlock(input): Promise<void> {
    return writeItem(input.itemId, async () => {
      const res = await apiClient.updateChecklistBlock(input);
      itemRevisions.set(input.itemId, ++writeRevision);
      const mapBlocks = (blocks: readonly domainTypes.ChecklistBlock[]): readonly domainTypes.ChecklistBlock[] =>
        blocks.map((blk) => {
          if (blk.id !== input.blockId) return blk;
          if (res.block?.id) return res.block;
          return {
            ...blk, title: input.title ?? blk.title, content: input.content ?? blk.content, updatedAt: Date.now(),
          };
        });
      set({ items: syncBlockChange(get().items, res.item, input.itemId, mapBlocks) });
    });
  },
  async deleteBlock(input): Promise<void> {
    return writeItem(input.itemId, async () => {
      const res = await apiClient.deleteChecklistBlock(input);
      itemRevisions.set(input.itemId, ++writeRevision);
      const nextItems = syncBlockChange(
        get().items, res.item, input.itemId, (b) => b.filter((x) => x.id !== input.blockId),
      );
      set({ items: nextItems });
    });
  },
}));


/** 双端清单消费同一个深链事件，首次加载和历史回退也保留目标任务。 */
export function useChecklistNavigation(): void {
  const selectedItemId = useChecklistStore((s) => s.selectedItemId);
  react.useEffect(() => {
    const applyLink = (): void => {
      const link = commonUtils.readDeepLinkFromSearch();
      if (link.nav !== 'checklist') return;
      useChecklistStore.getState().selectItem({ itemId: link.item ?? '' });
    };
    applyLink();
    window.addEventListener(commonUtils.DEEP_LINK_EVENT, applyLink);
    window.addEventListener('popstate', applyLink);
    return () => {
      window.removeEventListener(commonUtils.DEEP_LINK_EVENT, applyLink);
      window.removeEventListener('popstate', applyLink);
    };
  }, []);
  react.useEffect(() => {
    if (selectedItemId !== useChecklistStore.getState().selectedItemId) return;
    commonUtils.syncDeepLinkToUrl({ nav: 'checklist', item: selectedItemId });
  }, [selectedItemId]);
}
