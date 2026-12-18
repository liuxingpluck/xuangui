/**
 * 文档类编辑面板通用草稿与 1.2s 防抖自动保存 Hook（useDocAutosave）：
 * 1. 统一封装标题/正文/标签草稿态、切篇防串写、卸载兜底落盘、并发锁续存与远端未改同步；
 * 2. 供思考网节点面板、知识库宽屏编辑器与工作清单任务详情页复用。
 */
import { App } from 'antd';
import { useLayoutEffect, useReducer, useRef } from 'react';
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
  readonly onSaveBody: (id: string, body: string, meta: TMeta, confirmedTitle: string) => Promise<void>;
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
  const mountedRef = useRef(true);
  const [, render] = useReducer((version: number) => version + 1, 0);
  const createDraft = () => ({
    opts, title: opts.title, body: opts.body, tag: '', savedTitle: opts.title, savedBody: opts.body,
    remoteTitle: opts.title, remoteBody: opts.body, deleted: false, timer: undefined as number | undefined,
    saving: false, pendingTitle: false, pendingBody: false, notifyBody: false,
  });
  const drafts = useRef(new Map<string, ReturnType<typeof createDraft>>());
  const id = opts.docId;
  const draft = drafts.current.get(id) ?? createDraft();
  const active = useRef(draft);
  const norm = (body: string): string => draft.opts.trimBody === false ? body : body.trim();
  const dirtyBody = (): boolean => norm(draft.body) !== norm(draft.savedBody);
  const redraw = (): void => {
    if (mountedRef.current && active.current === draft) render();
  };
  const clearTimer = (): void => {
    window.clearTimeout(draft.timer);
    draft.timer = undefined;
  };

  // 同篇的标题与正文共用队列。知识接口写正文也必须携带标题，使用已确认值避免覆盖刚提交的新标题。
  const writeTitle = async (): Promise<void> => {
    draft.pendingTitle = false;
    const clean = draft.title.trim();
    if (!clean || clean === draft.savedTitle.trim()) {
      draft.title = draft.savedTitle;
      return;
    }
    const submitted = draft.title;
    const request = draft.opts;
    try {
      await request.onSaveTitle(id, clean, request.meta);
      draft.savedTitle = clean;
      if (draft.title === submitted) draft.title = clean;
      if (active.current === draft) void antdMsg.success(request.titleOkMsg);
    } catch (err: unknown) {
      // 保留未提交标题以便用户重试，迟到的错误不得回滚后续输入。
      void antdMsg.error(extractErrorMessage({ err, fallback: request.titleErrMsg }));
    }
  };

  const writeBody = async (): Promise<void> => {
    draft.pendingBody = false;
    const notify = draft.notifyBody;
    draft.notifyBody = false;
    if (!dirtyBody()) return;
    const submitted = norm(draft.body);
    const request = draft.opts;
    try {
      await request.onSaveBody(id, submitted, request.meta, draft.savedTitle);
      draft.savedBody = submitted;
      if (notify && active.current === draft) void antdMsg.success(request.bodyOkMsg);
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: request.bodyErrMsg }));
    }
    // B 写入过程中撤回 A，旧基准仍是 A。必须在回执后用新的基准重新判脏。
    if (norm(draft.body) !== submitted && dirtyBody()) draft.pendingBody = true;
  };

  const drain = async (): Promise<void> => {
    if (!id || !draft.opts.enabled || draft.deleted || draft.saving) return;
    draft.saving = true;
    redraw();
    try {
      while (!draft.deleted && (draft.pendingTitle || draft.pendingBody)) {
        if (draft.pendingTitle) await writeTitle();
        else await writeBody();
      }
    } finally {
      draft.saving = false;
      redraw();
      if (active.current !== draft && !dirtyBody() && draft.title === draft.savedTitle) {
        drafts.current.delete(id);
      }
    }
  };

  const commitBody = (showToast: boolean): Promise<void> => {
    clearTimer();
    draft.pendingBody = true;
    draft.notifyBody ||= showToast;
    return drain();
  };
  const commitTitle = (): Promise<void> => {
    draft.pendingTitle = true;
    return drain();
  };

  useLayoutEffect(() => {
    mountedRef.current = true;
    active.current = draft;
    drafts.current.set(id, draft);
    return () => {
      mountedRef.current = false;
      clearTimer();
      // 切篇与卸载也走同一队列，不能让尾写与在途请求竞争。
      draft.pendingTitle = draft.title !== draft.savedTitle || draft.saving;
      draft.pendingBody = dirtyBody() || draft.saving;
      if (draft.pendingTitle || draft.pendingBody) void drain();
      else if (!draft.deleted) drafts.current.delete(id);
    };
  }, [id]);

  useLayoutEffect(() => {
    draft.opts = opts;
    // 同一篇只同步实际变化且本地未编辑的字段。回执不能抹掉同一任务的标签和预览状态。
    if (opts.title !== draft.remoteTitle && !draft.saving && draft.title === draft.savedTitle) {
      draft.title = opts.title;
      draft.savedTitle = opts.title;
      redraw();
    }
    if (opts.body !== draft.remoteBody && !draft.saving && !dirtyBody()) {
      draft.body = opts.body;
      draft.savedBody = opts.body;
      redraw();
    }
    draft.remoteTitle = opts.title;
    draft.remoteBody = opts.body;
  });

  const handleBodyChange = (body: string): void => {
    if (!mountedRef.current || active.current !== draft || draft.deleted) return;
    draft.body = body;
    redraw();
    clearTimer();
    if (!draft.opts.enabled || (!dirtyBody() && !draft.saving)) return;
    draft.timer = window.setTimeout(() => void commitBody(false), AUTOSAVE_MS);
  };

  const addTags: DocAutosaveResult['addTags'] = async (currentTags, saveTags) => {
    const submitted = draft.tag;
    const incoming = normalizeTagList({ raw: submitted.split(/[,，\s;；]+/u) });
    if (!incoming.length) return;
    const merged = normalizeTagList({ raw: [...currentTags, ...incoming] });
    if (merged.length !== currentTags.length) await saveTags(merged);
    if (draft.tag === submitted) draft.tag = '';
    redraw();
  };

  return {
    renderedTitle: draft.title, renderedBody: draft.body, tagDraft: draft.tag,
    savingBody: draft.saving, hasUnsavedBody: dirtyBody(), mountedRef,
    setTitleDraft: (title) => { draft.title = title; redraw(); },
    setTagDraft: (tag) => { draft.tag = tag; redraw(); },
    handleBodyChange, handleBodyBlur: () => { void commitBody(false); }, commitBody, commitTitle, addTags,
    markDeleted: (target) => {
      if (target !== id) return;
      clearTimer();
      draft.deleted = true;
    },
    clearDeleted: (target) => {
      if (target !== id) return;
      draft.deleted = false;
      draft.pendingTitle = draft.title !== draft.savedTitle;
      void commitBody(false);
    },
  };
}
