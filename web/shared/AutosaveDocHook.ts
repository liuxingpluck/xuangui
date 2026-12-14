/**
 * 文档类编辑面板通用草稿与 1.2s 防抖自动保存 Hook（useDocAutosave）：
 * 1. 统一封装标题/正文/标签草稿态、切篇防串写、卸载兜底落盘、并发锁续存与远端未改同步；
 * 2. 供思考网节点面板、知识库宽屏编辑器与工作清单任务详情页复用。
 */
import { App } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { extractErrorMessage, normalizeTagList } from '../utils/CommonUtils.ts';


// ======================================= 1. 参数与返回契约 =======================================

const AUTOSAVE_MS = 1_200;

export interface DocAutosaveOptions<TMeta> {
  readonly docId: string;
  readonly enabled: boolean;
  readonly title: string;
  readonly body: string;
  readonly meta: TMeta;
  readonly trimBody?: boolean;
  readonly bodyOkMsg: string;
  readonly bodyErrMsg: string;
  readonly titleOkMsg: string;
  readonly titleErrMsg: string;
  readonly onSaveBody: (id: string, body: string, meta: TMeta) => Promise<void>;
  readonly onSaveTitle: (id: string, title: string, meta: TMeta) => Promise<void>;
}

export interface DocAutosaveResult {
  readonly renderedTitle: string;
  readonly renderedBody: string;
  readonly tagDraft: string;
  readonly savingBody: boolean;
  readonly hasUnsavedBody: boolean;
  readonly mountedRef: { readonly current: boolean };
  readonly setTitleDraft: (val: string) => void;
  readonly setTagDraft: (val: string) => void;
  readonly handleBodyChange: (nextMd: string) => void;
  readonly handleBodyBlur: () => void;
  readonly commitBody: (showToast: boolean) => Promise<void>;
  readonly commitTitle: () => Promise<void>;
  readonly addTags: (
    currentTags: readonly string[], saveTags: (tags: readonly string[]) => Promise<void>,
  ) => Promise<void>;
  readonly markDeleted: (id: string) => void;
  readonly clearDeleted: (id: string) => void;
}


// ======================================= 2. 通用自动保存草稿 Hook =======================================

/** 管理文档标题/正文/标签本地草稿，并在停手 1.2s、失焦、切篇与卸载时安全落盘。 */
export function useDocAutosave<TMeta>(opts: DocAutosaveOptions<TMeta>): DocAutosaveResult {
  const { message: antdMsg } = App.useApp();
  const trim = opts.trimBody !== false;
  const norm = (s: string): string => (trim ? s.trim() : s);

  const [draft, setDraft] = useState({ ownerId: opts.docId, title: opts.title, body: opts.body, tag: '' });
  const [savingBody, setSavingBody] = useState(false);

  const r = useRef({
    mounted: true, timer: undefined as number | undefined, savingLock: false, needsResave: false,
    inFlight: null as { readonly id: string; readonly body: string } | null, deletedId: '',
    prevId: opts.docId, prevEnabled: opts.enabled, savedTitle: opts.title, savedBody: opts.body,
    titleDraft: opts.title, bodyDraft: opts.body, meta: opts.meta, opts,
  });
  if (r.current.prevId === opts.docId) {
    r.current.meta = opts.meta;
    r.current.prevEnabled = opts.enabled;
  }
  if (draft.ownerId === opts.docId && r.current.prevId === opts.docId) {
    r.current.titleDraft = draft.title;
    r.current.bodyDraft = draft.body;
  }
  r.current.opts = opts;
  const activeDocId = opts.docId;

  const clearTimer = useCallback((): void => {
    if (r.current.timer !== undefined) { window.clearTimeout(r.current.timer); r.current.timer = undefined; }
  }, []);

  const flushOnLeave = useCallback((id: string, enabled: boolean, savedBody: string, meta: TMeta): void => {
    if (!enabled || id.length === 0 || r.current.deletedId === id) return;
    const clean = r.current.opts.trimBody !== false ? r.current.bodyDraft.trim() : r.current.bodyDraft;
    const base = r.current.opts.trimBody !== false ? savedBody.trim() : savedBody;
    const infl = r.current.inFlight;
    if (clean === base || (infl !== null && infl.id === id && infl.body === clean)) return;
    void r.current.opts.onSaveBody(id, clean, meta).catch(() => undefined);
  }, []);

  useEffect(() => {
    const cur = r.current;
    if (cur.prevId !== opts.docId) {
      clearTimer();
      flushOnLeave(cur.prevId, cur.prevEnabled, cur.savedBody, cur.meta);
      Object.assign(cur, {
        prevId: opts.docId, prevEnabled: opts.enabled, savedTitle: opts.title, savedBody: opts.body,
        titleDraft: opts.title, bodyDraft: opts.body, meta: opts.meta, needsResave: false,
      });
      setDraft({ ownerId: opts.docId, title: opts.title, body: opts.body, tag: '' });
      return;
    }
    const syncTitle = cur.titleDraft.trim() === cur.savedTitle.trim() && opts.title !== cur.savedTitle;
    const normDraft = trim ? cur.bodyDraft.trim() : cur.bodyDraft;
    const normSaved = trim ? cur.savedBody.trim() : cur.savedBody;
    const syncBody = normDraft === normSaved && opts.body !== cur.savedBody;
    if (syncTitle) { cur.savedTitle = opts.title; cur.titleDraft = opts.title; }
    if (syncBody) { cur.savedBody = opts.body; cur.bodyDraft = opts.body; }
    if (syncTitle || syncBody) {
      setDraft((prev) => ({
        ...prev,
        title: syncTitle ? opts.title : prev.title,
        body: syncBody ? opts.body : prev.body,
      }));
    }
  }, [opts.docId, opts.enabled, opts.title, opts.body, trim, clearTimer, flushOnLeave]);

  useEffect(() => {
    r.current.mounted = true;
    return () => {
      const cur = r.current;
      cur.mounted = false;
      clearTimer();
      flushOnLeave(cur.prevId, cur.prevEnabled, cur.savedBody, cur.meta);
    };
  }, [clearTimer, flushOnLeave]);

  const commitBody = useCallback(async (showToast: boolean): Promise<void> => {
    clearTimer();
    const cur = r.current;
    const id = cur.prevId;
    const isTrim = cur.opts.trimBody !== false;
    const clean = isTrim ? cur.bodyDraft.trim() : cur.bodyDraft;
    const base = isTrim ? cur.savedBody.trim() : cur.savedBody;
    if (!cur.prevEnabled || id.length === 0 || cur.deletedId === id || clean === base) return;
    if (cur.savingLock) { cur.needsResave = true; return; }

    const snapMeta = cur.meta;
    cur.savingLock = true;
    cur.inFlight = { id, body: clean };
    setSavingBody(true);
    try {
      await cur.opts.onSaveBody(id, clean, snapMeta);
      if (cur.prevId === id) cur.savedBody = clean;
      if (showToast) void antdMsg.success(cur.opts.bodyOkMsg);
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: cur.opts.bodyErrMsg }));
    } finally {
      cur.savingLock = false;
      cur.inFlight = null;
      if (cur.mounted) setSavingBody(false);
      if (cur.needsResave && cur.mounted && cur.prevId === id && cur.deletedId !== id) {
        cur.needsResave = false;
        void commitBody(false);
      }
    }
  }, [antdMsg, clearTimer]);

  const patchDraft = (patch: Partial<typeof draft>): void => {
    setDraft((prev) => {
      if (prev.ownerId !== activeDocId) return prev;
      return { ...prev, ...patch };
    });
  };

  const handleBodyChange = (nextMd: string): void => {
    if (!r.current.mounted || r.current.prevId !== activeDocId) return;
    patchDraft({ body: nextMd });
    r.current.bodyDraft = nextMd;
    clearTimer();
    if (!opts.enabled || norm(nextMd) === norm(r.current.savedBody)) return;
    r.current.timer = window.setTimeout(() => {
      r.current.timer = undefined;
      if (r.current.prevId === activeDocId) void commitBody(false);
    }, AUTOSAVE_MS);
  };

  const handleBodyBlur = (): void => {
    if (!r.current.mounted || r.current.prevId !== activeDocId) return;
    if (norm(r.current.bodyDraft) !== norm(r.current.savedBody)) void commitBody(false);
  };

  const commitTitle = async (): Promise<void> => {
    if (!opts.enabled) return;
    const clean = draft.title.trim();
    if (clean.length === 0) { setDraft((prev) => ({ ...prev, title: opts.title })); return; }
    if (clean === opts.title) { if (draft.title !== clean) setDraft((prev) => ({ ...prev, title: clean })); return; }
    try {
      await opts.onSaveTitle(opts.docId, clean, r.current.meta);
      if (r.current.prevId === opts.docId) r.current.savedTitle = clean;
      void antdMsg.success(opts.titleOkMsg);
    } catch (err: unknown) {
      if (r.current.mounted) setDraft((prev) => ({ ...prev, title: opts.title }));
      void antdMsg.error(extractErrorMessage({ err, fallback: opts.titleErrMsg }));
    }
  };

  const addTags = async (
    currentTags: readonly string[], saveTags: (tags: readonly string[]) => Promise<void>,
  ): Promise<void> => {
    const incoming = normalizeTagList({ raw: draft.tag.split(/[,，\s;；]+/u) });
    setDraft((prev) => ({ ...prev, tag: '' }));
    if (incoming.length === 0) return;
    const merged = normalizeTagList({ raw: [...currentTags, ...incoming] });
    if (merged.length !== currentTags.length) await saveTags(merged);
  };

  const isFresh = draft.ownerId !== opts.docId;
  const renderedTitle = isFresh ? opts.title : draft.title;
  const renderedBody = isFresh ? opts.body : draft.body;
  let hasUnsavedBody = norm(draft.body) !== norm(r.current.savedBody);
  if (isFresh) hasUnsavedBody = false;

  return {
    renderedTitle, renderedBody, tagDraft: draft.tag, savingBody, hasUnsavedBody,
    mountedRef: { get current() { return r.current.mounted; } },
    setTitleDraft: (title) => patchDraft({ title }),
    setTagDraft: (tag) => patchDraft({ tag }),
    handleBodyChange, handleBodyBlur, commitBody, commitTitle, addTags,
    markDeleted: (id) => { clearTimer(); r.current.deletedId = id; },
    clearDeleted: (id) => { if (r.current.deletedId === id) r.current.deletedId = ''; },
  };
}
