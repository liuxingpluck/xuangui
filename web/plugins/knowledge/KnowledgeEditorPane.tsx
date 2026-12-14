/**
 * 积木 AI 「知识库」右侧宽屏沉浸式 Markdown/TipTap 编辑工作台组件（KnowledgeEditorPane）：
 * 1. 采用 84% 舒适居中阅读列（max-width: 1080px），顶栏支持「← 返回」、复制直达链接、可点父级面包屑与大标题直改；
 * 2. 属性行聚焦「#标签 + 所属上级 + [[关联知识]]」三项核心组织能力，内置 404 兼容回退读写接口与双向链接同步；
 * 3. 主体全尺寸挂载 RichTextEditor 自动保存正文，下方内嵌直属子内容极速拆解区与可折叠历史演进/关联会话底栏。
 */
import {
  ApartmentOutlined, ArrowLeftOutlined, DeleteOutlined, DownOutlined, FolderOpenOutlined,
  HistoryOutlined, LinkOutlined, PlusOutlined, RightOutlined, SaveOutlined, TagOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Popconfirm, Select, Tag, type InputRef } from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import { useDocAutosave } from '../../shared/AutosaveDocHook.ts';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import { KnowledgeMasteryBadge } from '../../shared/knowledge-graph/KnowledgeMasteryWidgets.tsx';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import type * as mapTypes from '../../types/DomainTypes.ts';
import * as utils from '../../utils/CommonUtils.ts';
import * as sidebarMod from './KnowledgeSidebar.tsx';


// ======================================= 1. 知识库读写兼容与双向链接同步 =======================================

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

async function syncBidirectionalLinks(
  node: mapTypes.ThinkingNodeItem, allNodes: readonly mapTypes.ThinkingNodeItem[],
  prevIds: readonly string[], nextIds: readonly string[],
): Promise<boolean> {
  const prevSet = new Set(prevIds); const nextSet = new Set(nextIds);
  const added = nextIds.filter((id) => !prevSet.has(id));
  const removed = prevIds.filter((id) => !nextSet.has(id));
  if (added.length === 0 && removed.length === 0) return false;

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


// ======================================= 2. 属性契约与内嵌子内容/历史底栏子组件 =======================================

export interface KnowledgeEditorPaneProps {
  readonly node: mapTypes.ThinkingNodeItem;
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];
  readonly botName?: string;
  readonly isDrawer?: boolean;
  readonly backLabel?: string;
  readonly onBackToBoard: () => void;
  readonly onSelectNode: (input: { readonly nodeId: string }) => void;
  readonly onJumpSession: (input: { readonly botId: string; readonly sessionId: string }) => void;
  readonly onDeleted: (input: { readonly deletedIds: readonly string[] }) => void;
  readonly onGraphMutated: () => void;
}

function SubitemsSection(props: {
  readonly node: mapTypes.ThinkingNodeItem; readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly onSelectNode: (input: { readonly nodeId: string }) => void; readonly onGraphMutated: () => void;
}): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const [titleDraft, setTitleDraft] = react.useState('');
  const [creating, setCreating] = react.useState(false);
  const [busyIds, setBusyIds] = react.useState<ReadonlySet<string>>(() => new Set());
  const inputRef = react.useRef<InputRef | null>(null);
  const mountedRef = react.useRef(true);
  react.useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  react.useEffect(() => { setTitleDraft(''); }, [props.node.id]);

  const directChildren = react.useMemo(() => props.allNodes
    .filter((item) => item.parentId === props.node.id)
    .sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return sidebarMod.getKnowUpdateTime(b) - sidebarMod.getKnowUpdateTime(a);
    }), [props.allNodes, props.node.id]);
  const childCountsMap = react.useMemo(() => sidebarMod.buildKnowChildCounts(props.allNodes), [props.allNodes]);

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

  const handleDeleteChild = async (childId: string): Promise<void> => {
    if (busyIds.has(childId)) return;
    setBusyIds((prev) => new Set(prev).add(childId));
    try {
      await deleteKbNode({ id: childId });
      props.onGraphMutated(); void antdMsg.success('已删除子内容');
    } catch (err: unknown) { void antdMsg.error(utils.extractErrorMessage({ err, fallback: '删除子内容失败' })); }
    finally { if (mountedRef.current) setBusyIds((p) => { const n = new Set(p); n.delete(childId); return n; }); }
  };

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

function EditorFooterPanel(props: {
  readonly node: mapTypes.ThinkingNodeItem; readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];
  readonly onJumpSession: (input: { readonly sessionId: string }) => void;
}): react.JSX.Element {
  const [open, setOpen] = react.useState(false);
  const { node } = props;
  const sortedRevisions = [...node.revisions].sort(
    (a, b) => (a.version !== b.version ? b.version - a.version : b.atMs - a.atMs),
  );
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


// ======================================= 3. 知识库宽屏编辑主组件 =======================================

/** 渲染宽屏沉浸式知识正文编辑区（返回与面包屑 + 标签/上级/双链 + 富文本 + 子内容 + 折叠演进）。 */
export function KnowledgeEditorPane(props: KnowledgeEditorPaneProps): react.JSX.Element {
  const { message: antdMsg } = App.useApp();
  const { node } = props;
  const [mutatingMeta, setMutatingMeta] = react.useState(false);
  const onMutatedRef = react.useRef(props.onGraphMutated);
  onMutatedRef.current = props.onGraphMutated;

  const doc = useDocAutosave({
    docId: node.id, enabled: true, title: node.title, body: node.summary,
    meta: { botId: node.botId, title: node.title },
    bodyOkMsg: '已保存知识正文', bodyErrMsg: '保存知识正文失败',
    titleOkMsg: '已更新知识标题', titleErrMsg: '更新知识标题失败',
    onSaveBody: async (id, summary, m) => {
      await saveKbNode({ id, botId: m.botId, title: m.title, summary, actor: 'human/manual' });
      onMutatedRef.current();
    },
    onSaveTitle: async (id, title, m) => {
      await saveKbNode({ id, botId: m.botId, title, actor: 'human/manual' });
      onMutatedRef.current();
    },
  });

  const runMeta = async (errMsg: string, fn: () => Promise<void>): Promise<void> => {
    if (mutatingMeta) return;
    setMutatingMeta(true);
    try { await fn(); } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: errMsg }));
    } finally { if (doc.mountedRef.current) setMutatingMeta(false); }
  };

  const handleUpdateField = (patch: {
    readonly parentId?: string; readonly tags?: readonly string[]; readonly successMessage?: string;
  }): Promise<void> => runMeta('保存属性修改失败', async () => {
    await saveKbNode({
      id: node.id, botId: node.botId, title: node.title,
      parentId: patch.parentId, tags: patch.tags, actor: 'human/manual',
    });
    if (patch.successMessage) void antdMsg.success(patch.successMessage);
    onMutatedRef.current();
  });

  const handleCopyDocLink = async (): Promise<void> => {
    const ok = await utils.copyTextSafe({ text: utils.buildKnowledgeDocUrl(node.id) });
    if (ok) void antdMsg.success('已复制知识直达链接');
  };

  const handleDeleteNode = (): Promise<void> => {
    doc.markDeleted(node.id);
    return runMeta('删除知识条目失败', async () => {
      try {
        const deletedIds = await deleteKbNode({ id: node.id });
        void antdMsg.success('已删除知识条目');
        props.onDeleted({ deletedIds });
        onMutatedRef.current();
      } catch (err: unknown) { doc.clearDeleted(node.id); throw err; }
    });
  };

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
    const changed = await syncBidirectionalLinks(node, props.allNodes, linkedIds, nextIds);
    if (changed) onMutatedRef.current();
  });

  let saveStateLabel = '已保存';
  let saveStateClass = 'jb-know-save-pill';
  if (doc.savingBody) { saveStateLabel = '保存中…'; saveStateClass = 'jb-know-save-pill is-saving'; }
  else if (doc.hasUnsavedBody) { saveStateLabel = '待保存'; saveStateClass = 'jb-know-save-pill is-dirty'; }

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
            <Input className="jb-know-editor__title-input" value={doc.renderedTitle} maxLength={60}
              placeholder="输入知识条目大标题…" aria-label="知识条目标题" onChange={(ev) => doc.setTitleDraft(ev.target.value)}
              onBlur={() => void doc.commitTitle()} onPressEnter={(ev) => ev.currentTarget.blur()} />
            <span className={saveStateClass}>{saveStateLabel}</span>
            <Button type="primary" size="small" icon={<SaveOutlined />} loading={doc.savingBody}
              disabled={!doc.hasUnsavedBody} onClick={() => void doc.commitBody(true)}>保存</Button>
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
              <Input size="small" className="jb-know-editor__tag-input" value={doc.tagDraft} placeholder="+ 标签回车…"
                aria-label="新增知识标签" onChange={(ev) => doc.setTagDraft(ev.target.value)}
                onPressEnter={() => void doc.addTags(node.tags, (tags) => handleUpdateField({ tags }))} />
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
            key={node.id} value={doc.renderedBody} minHeightPx={320} ariaLabel="知识库正文 Markdown 编辑器"
            placeholder="沉淀知识正文、约束规则或工具手册（支持粘贴截图/拖入附件，停手 1.2s 自动保存，Ctrl+Enter 立即保存）…"
            onChange={doc.handleBodyChange} onBlur={doc.handleBodyBlur}
            onSubmitShortcut={() => void doc.commitBody(true)}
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
