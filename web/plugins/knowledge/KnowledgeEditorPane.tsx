/**
 * 积木 AI 「知识库」右侧宽屏沉浸式 Markdown/TipTap 编辑工作台组件（KnowledgeEditorPane）：
 * 1. 采用 84% 舒适居中阅读列（max-width: 1080px），顶栏支持「← 返回」、复制直达链接、可点父级面包屑与大标题直改；
 * 2. 属性行聚焦「#标签 + 所属上级 + [[关联知识]]」三项核心组织能力，内置 404 兼容回退读写接口与双向链接同步；
 * 3. 主体全尺寸挂载 RichTextEditor 自动保存正文，下方内嵌直属子内容极速拆解区与可折叠历史演进/关联会话底栏；
 * 4. 导出：KnowledgeEditorPane、KnowledgeEditorPaneProps、saveKbNode、deleteKbNode。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
import {
  ApartmentOutlined, ArrowLeftOutlined, DeleteOutlined, DownOutlined, FolderOpenOutlined,
  HistoryOutlined, LinkOutlined, PlusOutlined, RightOutlined, SaveOutlined, TagOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Popconfirm, Select, Tag, type InputRef } from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import { KnowledgeMasteryBadge } from '../../shared/knowledge-graph/KnowledgeMasteryWidgets.tsx';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import type * as mapTypes from '../../types/DomainTypes.ts';
import * as utils from '../../utils/CommonUtils.ts';
import * as sidebarMod from './KnowledgeSidebar.tsx';

//==========================================================
// 1. 常量与知识库读写兼容封装
//==========================================================

/** 正文停手防抖自动保存延迟（1.2 秒）。 */
const SUMMARY_AUTOSAVE_MS = 1_200;

/** 当前正在编辑文档的基线元信息（用于切篇与卸载时的脏草稿兜底落盘）。 */
interface ActiveDocMeta {
  /** 当前编辑知识文档唯一标识。 */
  readonly id: string;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 最近已落盘的知识文档标题。 */
  readonly title: string;
  /** 最近已落盘的正文 Markdown 摘要基线。 */
  readonly savedSummary: string;
}

/** 优先调用 POST ./api/kb/docs 保存知识文档；仅 404 时兼容回退至思考图写入接口。 */
export async function saveKbNode(payload: apiClient.UpsertThinkingNodePayload): Promise<mapTypes.ThinkingNodeItem> {
  try { return (await apiClient.upsertKbDoc(payload)).doc; } catch (err: unknown) {
    if (err instanceof httpBase.WebApiError && err.statusCode === 404) {
      return (await apiClient.upsertThinkingNode(payload)).node;
    }
    throw err;
  }
}

/** 优先调用 DELETE ./api/kb/docs/:id 删除知识文档；仅 404 时兼容回退至思考图删除接口。 */
export async function deleteKbNode(input: { readonly id: string }): Promise<readonly string[]> {
  try { return (await apiClient.deleteKbDoc({ id: input.id })).deletedIds; } catch (err: unknown) {
    if (err instanceof httpBase.WebApiError && err.statusCode === 404) {
      return (await apiClient.deleteThinkingNode({ nodeId: input.id })).deletedIds;
    }
    throw err;
  }
}

/** 批量同步双向链接 [[关联知识]] 增删变更到服务端（顺序提交防并发覆盖）。 */
async function syncBidirectionalLinks(
  node: mapTypes.ThinkingNodeItem, allNodes: readonly mapTypes.ThinkingNodeItem[],
  prevIds: readonly string[], nextIds: readonly string[],
): Promise<boolean> {
  // 1. 计算新增与移除的双向链接差集，无变化时直接跳过网络提交
  const prevSet = new Set(prevIds); const nextSet = new Set(nextIds);
  const added = nextIds.filter((id) => !prevSet.has(id));
  const removed = prevIds.filter((id) => !nextSet.has(id));
  if (added.length === 0 && removed.length === 0) return false;


  // 2. 顺序提交新增关联与解绑请求（解绑时同步清理互为父子的 parentId 关系）
  const nodeById = new Map(allNodes.map((item) => [item.id, item]));
  for (const linkNodeId of added) {
    await saveKbNode({ id: node.id, botId: node.botId, title: node.title, linkNodeId, actor: 'human/manual' });
  }
  for (const remId of removed) {
    const other = nodeById.get(remId);
    const selfParent = node.parentId === remId ? '' : undefined;
    await saveKbNode({
      id: node.id, botId: node.botId, title: node.title,
      parentId: selfParent, unlinkNodeId: remId, actor: 'human/manual',
    });
    if (other !== undefined && other.parentId === node.id) {
      await saveKbNode({
        id: other.id, botId: other.botId, title: other.title,
        parentId: '', unlinkNodeId: node.id, actor: 'human/manual',
      });
    }
  }
  return true;
}


//==========================================================
// 2. 属性契约与内嵌子内容/历史底栏子组件
//==========================================================

/** 知识库宽屏编辑区组件属性契约。 */
export interface KnowledgeEditorPaneProps {
  readonly node: mapTypes.ThinkingNodeItem;                                                     /** 当前选中的知识节点对象 */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];                                      /** 当前全部知识节点列表 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];                                    /** 关联检查与用法台账 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];                                    /** 同机器人会话目录 */
  readonly botName?: string;                                                                    /** 可选来源机器人展示名称 */
  readonly isDrawer?: boolean;                                                                  /** 是否在画布右侧抽屉内紧凑渲染 */
  readonly backLabel?: string;                                                                  /** 返回按钮自定义中文文案 */
  readonly onBackToBoard: () => void;                                                           /** 返回卡片墙或收起抽屉回调 */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void;                          /** 跳转父/子知识文档回调 */
  /** 点击关联会话项跳回对应机器人会话流回调。 */
  readonly onJumpSession: (input: { readonly botId: string; readonly sessionId: string }) => void;
  /** 删除当前知识条目成功后的列表清理回调。 */
  readonly onDeleted: (input: { readonly deletedIds: readonly string[] }) => void;
  readonly onGraphMutated: () => void;                                                          /** 修改保存成功后刷新回调 */
}

/** 内嵌直属子内容管理区（回车极速创建 + 跳转编辑 + 独立加锁级联删除）。 */
function SubitemsSection(props: {
  readonly node: mapTypes.ThinkingNodeItem; readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly onSelectNode: (input: { readonly nodeId: string }) => void; readonly onGraphMutated: () => void;
}): react.JSX.Element {
  // 1. 维护子内容草稿、创建/删除忙碌态并计算直属子文档排序与后代计数
  const { message: antdMsg } = App.useApp();
  const [titleDraft, setTitleDraft] = react.useState('');
  const [creating, setCreating] = react.useState(false);
  const [busyIds, setBusyIds] = react.useState<ReadonlySet<string>>(() => new Set());
  const inputRef = react.useRef<InputRef | null>(null);
  const mountedRef = react.useRef(true);
  react.useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  react.useEffect(() => { setTitleDraft(''); }, [props.node.id]);

  // 筛选直属子内容并按 sortOrder 升序、最新更新时间倒序排列
  const directChildren = react.useMemo(() => props.allNodes
    .filter((item) => item.parentId === props.node.id)
    .sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return sidebarMod.getKnowUpdateTime(b) - sidebarMod.getKnowUpdateTime(a);
    }), [props.allNodes, props.node.id]);
  const childCountsMap = react.useMemo(() => sidebarMod.buildKnowChildCounts(props.allNodes), [props.allNodes]);


  // 2. 定义回车极速新增直属子内容与按 ID 加锁级联删除操作
  /** 回车或点击添加后创建直属子文档，并在解锁 disabled 后自动聚焦以支持连续拆解。 */
  const handleAddSubitem = async (): Promise<void> => {
    const clean = titleDraft.trim();
    if (clean.length === 0 || creating) return;
    setCreating(true); let ok = false;
    try {
      await saveKbNode({
        botId: props.node.botId, parentId: props.node.id, nodeType: 'knowledge', category: props.node.category,
        title: clean, summary: '', tags: [], actor: 'human/manual',
      });
      ok = true; if (mountedRef.current) setTitleDraft('');
      props.onGraphMutated(); void antdMsg.success(`已添加子内容「${clean}」`);
    } catch (err: unknown) { void antdMsg.error(utils.extractErrorMessage({ err, fallback: '创建子内容失败' })); }
    finally {
      if (mountedRef.current) setCreating(false);
      if (mountedRef.current && ok) {
        window.requestAnimationFrame(() => { if (mountedRef.current) inputRef.current?.focus(); });
      }
    }
  };

  /** 二次确认后级联删除指定子内容，按子项 ID 独立加锁以支持连续操作。 */
  const handleDeleteChild = async (childId: string): Promise<void> => {
    if (busyIds.has(childId)) return;
    setBusyIds((prev) => new Set(prev).add(childId));
    try {
      await deleteKbNode({ id: childId });
      props.onGraphMutated(); void antdMsg.success('已删除子内容');
    } catch (err: unknown) { void antdMsg.error(utils.extractErrorMessage({ err, fallback: '删除子内容失败' })); }
    finally { if (mountedRef.current) setBusyIds((p) => { const n = new Set(p); n.delete(childId); return n; }); }
  };


  // 3. 渲染子内容标题栏、极速添加输入行与直属子内容列表
  return (
    <section className="jb-know-subitems" aria-label="直属子内容管理">
      <div className="jb-know-subitems__head">
        <span className="jb-know-subitems__title">
          <FolderOpenOutlined /><span>子内容（{String(directChildren.length)}）</span>
        </span>
      </div>
      <div className="jb-know-subitems__add-row">
        <Input ref={inputRef} size="small" disabled={creating} value={titleDraft} maxLength={60}
          prefix={<PlusOutlined className="jb-icon-cyan" />} placeholder="+ 添加子内容（回车立即创建）…"
          aria-label="添加知识子内容" onChange={(ev) => setTitleDraft(ev.target.value)}
          onPressEnter={() => void handleAddSubitem()} />
        <Button size="small" type="primary" loading={creating} disabled={titleDraft.trim().length === 0}
          onClick={() => void handleAddSubitem()}>添加</Button>
      </div>
      {directChildren.length === 0 && <div className="jb-know-subitems__empty">暂无子内容，可在上方输入标题回车拆解下级文档</div>}
      {directChildren.length > 0 && (
        <div className="jb-know-subitems__list" role="list" aria-label="直属子内容列表">
          {directChildren.map((child) => {
            const nested = childCountsMap.get(child.id) ?? 0;
            const mastery = hierarchyLayout.resolveKnowledgeMastery({ tags: child.tags });
            return (
              <div key={child.id} role="listitem" className="jb-know-subitem-row" data-mastery={mastery}>
                <button type="button" className="jb-know-subitem-row__main" title={`点击打开子内容：${child.title}`}
                  onClick={() => props.onSelectNode({ nodeId: child.id })}>
                  <span className={`jb-know-dot jb-know-dot--${child.nodeType}`} aria-hidden="true" />
                  <span className="jb-know-subitem-row__title">{child.title}</span>
                  <KnowledgeMasteryBadge mastery={mastery} compact />
                  {child.tags.slice(0, 3).map((tag) => (
                    <span key={tag} className="jb-know-subitem-row__tag">#{tag}</span>
                  ))}
                  {nested > 0 && <span className="jb-know-subitem-row__nested">下级 {String(nested)}</span>}
                </button>
                <Popconfirm title="确定删除此子内容吗？" description="删除后其下级子内容将一并移除。" okText="删除"
                  cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void handleDeleteChild(child.id)}>
                  <button type="button" className="jb-know-subitem-row__del" disabled={busyIds.has(child.id)}
                    aria-label={`删除子内容 ${child.title}`} title="删除子内容"><DeleteOutlined /></button>
                </Popconfirm>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** 底部可折叠「历史演进版本 + 关联会话记录」紧凑区块。 */
function EditorFooterPanel(props: {
  readonly node: mapTypes.ThinkingNodeItem; readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];
  readonly onJumpSession: (input: { readonly sessionId: string }) => void;
}): react.JSX.Element {
  // 1. 维护底部折叠开关并汇总历史演进版本与关联会话记录
  const [open, setOpen] = react.useState(false);
  const { node } = props;
  const sortedRevisions = [...node.revisions].sort(
    (a, b) => (a.version !== b.version ? b.version - a.version : b.atMs - a.atMs),
  );
  // 合并节点直连会话与检查台账关联会话，并匹配会话可读标题与用法备注
  const sessionById = new Map(props.sessionNodes.map((s) => [s.id, s]));
  const relatedChecks = props.allChecks.filter((c) => c.nodeId === node.id);
  const sessionIds = new Set<string>(node.sessionIds);
  for (const chk of relatedChecks) { if (chk.sessionId.length > 0) sessionIds.add(chk.sessionId); }
  const linkedSessions = [...sessionIds].map((sid) => {
    const sObj = sessionById.get(sid);
    let label = `会话 #${sid.slice(-6)}`;
    if (sObj !== undefined) {
      label = utils.getSessionDisplayTitle({ title: sObj.title, promptPreview: sObj.promptPreview, fallback: label });
    }
    return { sessionId: sid, label, check: relatedChecks.find((c) => c.sessionId === sid) };
  });


  // 2. 渲染可折叠顶条及双列历史版本/关联会话明细面板
  return (
    <section className="jb-know-editor__footer" aria-label="知识演进历史与关联会话">
      <button type="button" className="jb-know-editor__footer-toggle" aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}>
        <span className="jb-know-editor__footer-title">
          {open && <DownOutlined />}{!open && <RightOutlined />}
          <HistoryOutlined />
          <span>历史演进版本（{String(sortedRevisions.length)}）· 关联会话记录（{String(linkedSessions.length)}）</span>
        </span>
        <span className="jb-know-editor__footer-tip">{open ? '点击收起' : '点击展开'}</span>
      </button>

      {open && (
        <div className="jb-know-editor__footer-panel">
          <div className="jb-know-editor__footer-col">
            <div className="jb-know-editor__footer-subhead">历史演进版本</div>
            {sortedRevisions.length === 0 && (
              <div className="jb-know-editor__footer-empty">暂无历史演进快照，修改保存后将自动记录版本</div>
            )}
            {sortedRevisions.length > 0 && (
              <div className="jb-kb-timeline">
                {sortedRevisions.map((rev) => (
                  <div key={`${String(rev.version)}::${String(rev.atMs)}`} className="jb-kb-timeline__item">
                    <div className="jb-kb-timeline__head">
                      <Tag color="blue" className="jb-tag-tight">v{String(rev.version)}</Tag>
                      <span className="jb-kb-timeline__meta">
                        {rev.actor} · {utils.formatDateTimeLabel({ timestampMs: rev.atMs })}
                      </span>
                    </div>
                    <div className="jb-kb-timeline__title">{rev.title}</div>
                    {rev.summary && <div className="jb-kb-timeline__summary">{rev.summary.slice(0, 180)}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="jb-know-editor__footer-col">
            <div className="jb-know-editor__footer-subhead">关联会话记录</div>
            {linkedSessions.length === 0 && <div className="jb-know-editor__footer-empty">暂未在任何历史会话中引用此知识</div>}
            {linkedSessions.length > 0 && (
              <div className="jb-know-editor__sessions">
                {linkedSessions.map((item) => (
                  <button key={item.sessionId} type="button" className="jb-know-session-row"
                    onClick={() => props.onJumpSession({ sessionId: item.sessionId })}>
                    <span className="jb-know-session-row__title">{item.label}</span>
                    <span className="jb-know-session-row__id">#{item.sessionId.slice(-6)}</span>
                    {item.check !== undefined && item.check.note.trim().length > 0 && (
                      <span className="jb-know-session-row__note">{item.check.note.trim()}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

//==========================================================
// 3. 知识库宽屏编辑主组件
//==========================================================

/**
 * 渲染宽屏沉浸式知识正文编辑区（返回与面包屑 + 标签/上级/双链 + 富文本 + 子内容 + 折叠演进）。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
export function KnowledgeEditorPane(props: KnowledgeEditorPaneProps): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { node } = props;


  // 1. 标题/正文草稿、保存状态与防串写引用
  const [draft, setDraft] = react.useState({ nodeId: node.id, title: node.title, summary: node.summary, tag: '' });
  const [savingBody, setSavingBody] = react.useState(false);
  const [mutatingMeta, setMutatingMeta] = react.useState(false);

  const r = react.useRef<{
    mounted: boolean; timer: number | undefined; savingLock: boolean;
    inFlight: { readonly id: string; readonly summary: string } | null; deletedId: string;
    prevId: string; savedTitle: string; savedSummary: string;
    titleDraft: string; summaryDraft: string; meta: ActiveDocMeta; onMutated: () => void;
  }>({
    mounted: true, timer: undefined, savingLock: false, inFlight: null, deletedId: '',
    prevId: node.id, savedTitle: node.title, savedSummary: node.summary,
    titleDraft: draft.title, summaryDraft: draft.summary, onMutated: props.onGraphMutated,
    meta: { id: node.id, botId: node.botId, title: node.title, savedSummary: node.summary },
  });
  // 仅当渲染仍停留在当前草稿所属节点时更新活跃元信息，切篇瞬间保留旧节点元数据以便兜底落盘
  if (r.current.prevId === node.id) {
    r.current.meta = { id: node.id, botId: node.botId, title: node.title, savedSummary: r.current.savedSummary };
  }
  r.current.titleDraft = draft.title;
  r.current.summaryDraft = draft.summary;
  r.current.onMutated = props.onGraphMutated;

  const clearTimer = react.useCallback((): void => {
    if (r.current.timer !== undefined) { window.clearTimeout(r.current.timer); r.current.timer = undefined; }
  }, []);

  /** 在切换节点或卸载组件前，将尚未触发保存的脏正文草稿静默落盘。 */
  const flushDirtyBodyOnLeave = react.useCallback((meta: ActiveDocMeta): void => {
    if (meta.id.length === 0 || r.current.deletedId === meta.id) return;
    const clean = r.current.summaryDraft.trim();
    const inFlight = r.current.inFlight;
    if (clean === meta.savedSummary.trim()) return;
    if (inFlight !== null && inFlight.id === meta.id && inFlight.summary === clean) return;
    void saveKbNode({
      id: meta.id, botId: meta.botId, title: meta.title, summary: clean, actor: 'human/manual',
    }).then(() => { r.current.onMutated(); }, () => { /* 切篇或卸载阶段静默兜底保存失败不阻断切换 */ });
  }, []);

  // 切篇时先兜底落盘旧文档脏草稿再重置编辑态；同文档远端更新时仅在本地未改动时同步
  react.useEffect(() => {
    const cur = r.current;
    if (cur.prevId !== node.id) {
      clearTimer(); flushDirtyBodyOnLeave(cur.meta);
      cur.prevId = node.id; cur.savedTitle = node.title; cur.savedSummary = node.summary;
      cur.titleDraft = node.title; cur.summaryDraft = node.summary;
      cur.meta = { id: node.id, botId: node.botId, title: node.title, savedSummary: node.summary };
      setDraft({ nodeId: node.id, title: node.title, summary: node.summary, tag: '' });
      return;
    }
    const syncTitle = cur.titleDraft.trim() === cur.savedTitle.trim() && node.title !== cur.savedTitle;
    const syncBody = cur.summaryDraft.trim() === cur.savedSummary.trim() && node.summary !== cur.savedSummary;
    if (syncTitle) { cur.savedTitle = node.title; cur.titleDraft = node.title; }
    if (syncBody) { cur.savedSummary = node.summary; cur.summaryDraft = node.summary; }
    if (syncTitle || syncBody) {
      setDraft((prev) => ({
        ...prev,
        title: syncTitle ? node.title : prev.title,
        summary: syncBody ? node.summary : prev.summary,
      }));
    }
  }, [node.id, node.botId, node.title, node.summary, clearTimer, flushDirtyBodyOnLeave]);

  react.useEffect(() => {
    r.current.mounted = true;
    return () => { r.current.mounted = false; clearTimer(); flushDirtyBodyOnLeave(r.current.meta); };
  }, [clearTimer, flushDirtyBodyOnLeave]);

  // 切篇首帧直接透传新节点标题/正文，避免旧节点草稿闪入新 TipTap 实例撤销栈
  const isFresh = draft.nodeId !== node.id;
  const renderedTitle = isFresh ? node.title : draft.title;
  const renderedSummary = isFresh ? node.summary : draft.summary;
  let hasUnsavedBody = draft.summary.trim() !== r.current.savedSummary.trim();
  if (isFresh) hasUnsavedBody = false;


  // 2. 正文防抖保存、元信息直改、双链同步与删除处理器
  const runMeta = async (errMsg: string, fn: () => Promise<void>): Promise<void> => {
    if (mutatingMeta) return;
    setMutatingMeta(true);
    try { await fn(); } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: errMsg }));
    } finally { if (r.current.mounted) setMutatingMeta(false); }
  };

  /** 提交当前知识正文草稿到服务端，防并发重入并在切篇后不覆写新文档基线。 */
  const commitSummaryDraft = react.useCallback(async (showToast: boolean): Promise<void> => {
    clearTimer();
    const cur = r.current; const meta = cur.meta; const clean = cur.summaryDraft.trim();
    if (cur.deletedId === meta.id || clean === meta.savedSummary.trim() || cur.savingLock) return;
    cur.savingLock = true; cur.inFlight = { id: meta.id, summary: clean }; setSavingBody(true);
    try {
      await saveKbNode({ id: meta.id, botId: meta.botId, title: meta.title, summary: clean, actor: 'human/manual' });
      if (cur.meta.id === meta.id) cur.savedSummary = clean;
      if (showToast) void antdMsg.success('已保存知识正文');
      cur.onMutated();
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '保存知识正文失败' }));
    } finally {
      cur.savingLock = false; cur.inFlight = null;
      if (cur.mounted) setSavingBody(false);
    }
  }, [antdMsg, clearTimer]);

  /** 正文变动时更新本地草稿并重置 1.2 秒防抖自动保存定时器。 */
  const handleSummaryChange = (nextMd: string): void => {
    setDraft((prev) => ({ ...prev, summary: nextMd }));
    r.current.summaryDraft = nextMd;
    clearTimer();
    if (nextMd.trim() === r.current.savedSummary.trim()) return;
    const scheduledId = node.id;
    r.current.timer = window.setTimeout(() => {
      r.current.timer = undefined;
      if (r.current.meta.id === scheduledId) void commitSummaryDraft(false);
    }, SUMMARY_AUTOSAVE_MS);
  };

  const handleCommitTitle = async (): Promise<void> => {
    const clean = draft.title.trim();
    if (clean.length === 0) { setDraft((prev) => ({ ...prev, title: node.title })); return; }
    if (clean === node.title) return;
    await runMeta('更新知识标题失败', async () => {
      try {
        await saveKbNode({ id: node.id, botId: node.botId, title: clean, actor: 'human/manual' });
        if (r.current.meta.id === node.id) r.current.savedTitle = clean;
        void antdMsg.success('已更新知识标题'); r.current.onMutated();
      } catch (err: unknown) {
        if (r.current.mounted) setDraft((prev) => ({ ...prev, title: node.title }));
        throw err;
      }
    });
  };

  /** 提交父级、分类、标签等元信息补丁更新。 */
  const handleUpdateField = (patch: {
    readonly parentId?: string; readonly tags?: readonly string[]; readonly successMessage?: string;
  }): Promise<void> => runMeta('保存属性修改失败', async () => {
    await saveKbNode({
      id: node.id, botId: node.botId, title: node.title,
      parentId: patch.parentId, tags: patch.tags, actor: 'human/manual',
    });
    if (patch.successMessage) void antdMsg.success(patch.successMessage); r.current.onMutated();
  });

  const handleCopyDocLink = async (): Promise<void> => {
    const ok = await utils.copyTextSafe({ text: utils.buildKnowledgeDocUrl(node.id) });
    if (ok) void antdMsg.success('已复制知识直达链接');
  };

  const handleAddTag = async (): Promise<void> => {
    const incoming = utils.normalizeTagList({ raw: draft.tag.split(/[,，\s;；]+/u) });
    setDraft((prev) => ({ ...prev, tag: '' }));
    if (incoming.length === 0) return;
    const merged = utils.normalizeTagList({ raw: [...node.tags, ...incoming] });
    if (merged.length !== node.tags.length) await handleUpdateField({ tags: merged });
  };

  const handleDeleteNode = (): Promise<void> => {
    clearTimer(); r.current.deletedId = node.id;
    return runMeta('删除知识条目失败', async () => {
      try {
        const deletedIds = await deleteKbNode({ id: node.id });
        void antdMsg.success('已删除知识条目'); props.onDeleted({ deletedIds }); r.current.onMutated();
      } catch (err: unknown) { if (r.current.deletedId === node.id) r.current.deletedId = ''; throw err; }
    });
  };


  // 3. 计算父级面包屑、所属上级与双向链接下拉选项
  const ancestors = react.useMemo(() => sidebarMod.collectKnowledgeAncestors(
    { allNodes: props.allNodes, targetId: node.id },
  ), [props.allNodes, node.id]);
  const parentOptions = react.useMemo(() => sidebarMod.buildValidParentOptions(
    { allNodes: props.allNodes, currentNodeId: node.id },
  ), [props.allNodes, node.id]);
  const linkedIds = react.useMemo(() => props.allNodes
    .filter((o) => o.id !== node.id && (
      node.links.includes(o.id) || o.links.includes(node.id) || node.parentId === o.id || o.parentId === node.id
    )).map((o) => o.id), [props.allNodes, node]);
  const linkSelectOptions = react.useMemo(() => sidebarMod.buildKnowledgeLinkOptions(
    { allNodes: props.allNodes, currentNodeId: node.id },
  ), [props.allNodes, node.id]);
  const handleLinksChange = (nextIds: readonly string[]): Promise<void> => runMeta('更新双向链接失败', async () => {
    if (await syncBidirectionalLinks(node, props.allNodes, linkedIds, nextIds)) r.current.onMutated();
  });


  // 4. 渲染居中 84% 舒适阅读工作区
  let saveStateLabel = '已保存';
  let saveStateClass = 'jb-know-save-pill';
  if (savingBody) { saveStateLabel = '保存中…'; saveStateClass = 'jb-know-save-pill is-saving'; }
  else if (hasUnsavedBody) { saveStateLabel = '待保存'; saveStateClass = 'jb-know-save-pill is-dirty'; }

  let editorClass = 'jb-know-editor';
  if (props.isDrawer === true) editorClass += ' jb-know-editor--drawer';
  let currentParentVal = node.parentId.trim();
  if (currentParentVal.length > 0 && !parentOptions.some((o) => o.value === currentParentVal)) currentParentVal = '';
  const botSourceLabel = props.botName?.trim() || node.botId;

  return (
    <main className={editorClass} aria-label="知识库宽屏编辑器">
      <div className="jb-know-editor__inner">
        <header className="jb-know-editor__head">
          <div className="jb-know-editor__nav-row">
            <Button size="small" icon={<ArrowLeftOutlined />} onClick={props.onBackToBoard}>
              {props.backLabel || '返回'}
            </Button>
            <Button size="small" icon={<LinkOutlined />} title="复制当前知识的站内直达链接"
              onClick={() => void handleCopyDocLink()}>复制链接</Button>
            <KnowledgeMasteryBadge tags={node.tags} />
            {botSourceLabel.length > 0 && (
              <span className="jb-know-editor__bot-pill" title={`来源机器人：${botSourceLabel}`}>{botSourceLabel}</span>
            )}
            {ancestors.length > 0 && (
              <div className="jb-know-editor__breadcrumb" aria-label="所属上级文档路径">
                <FolderOpenOutlined className="jb-know-editor__meta-icon" />
                {ancestors.map((anc, idx) => (
                  <react.Fragment key={anc.id}>
                    {idx > 0 && <span className="jb-know-editor__crumb-sep">/</span>}
                    <button type="button" className="jb-know-editor__crumb-btn" title={`打开上级：${anc.title}`}
                      onClick={() => props.onSelectNode({ nodeId: anc.id })}>{anc.title}</button>
                  </react.Fragment>
                ))}
                <Button type="link" size="small" className="jb-know-editor__promote-btn" disabled={mutatingMeta}
                  onClick={() => void handleUpdateField({ parentId: '', successMessage: '已更新所属上级知识' })}>
                  移为顶层
                </Button>
              </div>
            )}
            {node.sourceUrl !== undefined && node.sourceUrl.length > 0 && (
              <span className="jb-know-editor__source-pill" title={node.sourceUrl}>来源：{node.sourceUrl}</span>
            )}
          </div>

          <div className="jb-know-editor__head-row">
            <Input className="jb-know-editor__title-input" value={renderedTitle} maxLength={60}
              placeholder="输入知识条目大标题…" aria-label="知识条目标题"
              onChange={(ev) => setDraft((prev) => ({ ...prev, title: ev.target.value }))}
              onBlur={() => void handleCommitTitle()} onPressEnter={(ev) => ev.currentTarget.blur()} />
            <span className={saveStateClass}>{saveStateLabel}</span>
            <Button type="primary" size="small" icon={<SaveOutlined />} loading={savingBody}
              disabled={!hasUnsavedBody} onClick={() => void commitSummaryDraft(true)}>保存</Button>
            <Popconfirm title="确定删除此知识条目吗？" okText="确认删除" cancelText="取消"
              description="删除后将同步清理下级子内容、关联检查台账与双链。" okButtonProps={{ danger: true }}
              onConfirm={() => void handleDeleteNode()}>
              <Button size="small" danger icon={<DeleteOutlined />} aria-label="删除知识条目" />
            </Popconfirm>
          </div>

          <div className="jb-know-editor__meta-row">
            <div className="jb-know-editor__tags-wrap">
              <TagOutlined className="jb-know-editor__meta-icon" />
              {node.tags.map((tag) => (
                <Tag key={tag} color="blue" closable className="jb-tag-tight" onClose={(ev) => {
                  ev.preventDefault();
                  void handleUpdateField({ tags: node.tags.filter((t) => t !== tag) });
                }}>#{tag}</Tag>
              ))}
              <Input size="small" className="jb-know-editor__tag-input" value={draft.tag} placeholder="+ 标签回车…"
                aria-label="新增知识标签" onChange={(ev) => setDraft((prev) => ({ ...prev, tag: ev.target.value }))}
                onPressEnter={() => void handleAddTag()} />
            </div>

            <div className="jb-know-editor__parent-wrap">
              <ApartmentOutlined className="jb-know-editor__meta-icon" />
              <span className="jb-know-editor__meta-label">所属上级</span>
              <Select<string> size="small" showSearch={{ optionFilterProp: 'label' }} virtual
                popupMatchSelectWidth={false} className="jb-know-editor__parent-select" aria-label="所属上级知识"
                value={currentParentVal} options={parentOptions} disabled={mutatingMeta}
                onChange={(val) => {
                  const pId = val.trim();
                  if (pId !== node.parentId.trim()) {
                    void handleUpdateField({ parentId: pId, successMessage: '已更新所属上级知识' });
                  }
                }} />
            </div>

            <div className="jb-know-editor__links-wrap">
              <LinkOutlined className="jb-know-editor__meta-icon" />
              <Select<string[]> mode="multiple" size="small" allowClear showSearch={{ optionFilterProp: 'label' }}
                virtual maxTagCount="responsive" popupMatchSelectWidth={false} className="jb-know-editor__link-select"
                placeholder="[[关联知识]] 增删双链…" aria-label="双向链接关联知识选择" value={[...linkedIds]}
                options={linkSelectOptions} disabled={mutatingMeta} onChange={(vals) => void handleLinksChange(vals)} />
            </div>
          </div>
        </header>

        <div className="jb-know-editor__body">
          <RichTextEditor
            key={node.id} value={renderedSummary} minHeightPx={320} ariaLabel="知识库正文 Markdown 编辑器"
            placeholder="沉淀知识正文、约束规则或工具手册（支持粘贴截图/拖入附件，停手 1.2s 自动保存，Ctrl+Enter 立即保存）…"
            onChange={handleSummaryChange}
            onBlur={() => {
              if (r.current.summaryDraft.trim() !== r.current.meta.savedSummary.trim()) void commitSummaryDraft(false);
            }}
            onSubmitShortcut={() => void commitSummaryDraft(true)}
          />
        </div>

        <SubitemsSection
          node={node} allNodes={props.allNodes} onSelectNode={props.onSelectNode} onGraphMutated={props.onGraphMutated}
        />
        <EditorFooterPanel
          node={node} allChecks={props.allChecks} sessionNodes={props.sessionNodes}
          onJumpSession={({ sessionId }) => props.onJumpSession({ botId: node.botId, sessionId })}
        />
      </div>
    </main>
  );
}
