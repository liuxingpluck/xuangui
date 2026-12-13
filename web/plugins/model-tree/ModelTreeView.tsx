/**
 * 玄圭 AI 独立可插拔「模型树（Model Tree）」三栏同屏工作台主视图（ModelTreeView）：
 * 1. 左栏（可折叠）：顶部「树 / 模型 / 已证真」三联认知统计、搜索过滤、新建模型树、从现有知识库只读导入与树目录；
 * 2. 中栏：顶部 `[ 思维树画布 | 结构大纲 ]` 双态切换、4 格保存健康指示、修剪巡检开关与 ModelTreeCanvas 因果画布；
 * 3. 右栏（常驻并排可折叠）：因果角色与证真状态切换、无边框大字标题、自动保存正文、存量案例一键插入与「中转台」碎片提炼；
 * 4. 零侵入现有知识库：完全独立存储与路由，卸载/停用插件不影响原有知识库一分一毫。
 * 挂载方：web/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as api from '../../core/ApiClient.ts';
import * as markdownBody from '../../shared/MarkdownBody.tsx';
import * as utils from '../../utils/CommonUtils.ts';
import * as canvasMod from './ModelTreeCanvas.tsx';

//==========================================================
//  1. 类型契约与静态元数据选项
//==========================================================

/** ModelTreeView 主视图组件属性契约。 */
export interface ModelTreeViewProps {
  /** 窄屏移动端左侧抽屉开关 */
  readonly mobileSidebarOpen: boolean;
  /** 关闭窄屏抽屉回调 */
  readonly onCloseMobileSidebar: () => void;
}

/** 因果角色下拉与胶囊选项表。 */
const CAUSAL_ROLE_OPTIONS: ReadonlyArray<{
  /** 角色编码 */
  readonly value: api.ModelTreeCausalRole;
  /** 中文标签 */
  readonly label: string;
}> = [
  { value: 'root', label: '果 / 目标' },
  { value: 'cause_pos', label: '+ 促进因' },
  { value: 'cause_neg', label: '− 阻碍因' },
  { value: 'axiom', label: '起点公理' },
  { value: 'gap', label: '? 拼图缺口' },
];

/** 证真状态选项表。 */
const TRUTH_STATE_OPTIONS: ReadonlyArray<{
  /** 状态编码 */
  readonly value: api.ModelTreeTruthState;
  /** 中文标签 */
  readonly label: string;
}> = [
  { value: 'hypothesis', label: '假设待验' },
  { value: 'verified', label: '实测证真' },
  { value: 'axiom', label: '不变公理' },
  { value: 'refuted', label: '已证伪' },
];

/** 「做存量」标准案例行模板（追加至当前模型节点正文末尾）。 */
const STOCK_CASE_TEMPLATE = '\n- `[序号 | 场景关键词 | 出处/实测 | 证明类型 | 六经注我思考]`';

//==========================================================
//  2. 三栏同屏模型树主工作台组件
//==========================================================

/** 渲染独立可插拔「模型树」三栏工作台。 */
export function ModelTreeView(props: ModelTreeViewProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  // 1. 快照数据、选中状态、三栏折叠与中转台状态
  const [snap, setSnap] = react.useState<api.ModelTreeSnapshotResponse | undefined>(undefined);
  const [loading, setLoading] = react.useState(true);
  const [saving, setSaving] = react.useState(false);
  const [activeTreeId, setActiveTreeId] = react.useState('');
  const [selectedNodeId, setSelectedNodeId] = react.useState('');
  const [viewMode, setViewMode] = react.useState<'canvas' | 'outline'>('canvas');
  const [pruneAuditOn, setPruneAuditOn] = react.useState(false);
  const [leftOpen, setLeftOpen] = react.useState(true);
  const [rightOpen, setRightOpen] = react.useState(true);
  const [rightTab, setRightTab] = react.useState<'note' | 'transfer'>('note');
  const [notePreview, setNotePreview] = react.useState(false);
  const [searchText, setSearchText] = react.useState('');
  const [draftTitle, setDraftTitle] = react.useState('');
  const [draftContent, setDraftContent] = react.useState('');
  const [newTreeOpen, setNewTreeOpen] = react.useState(false);
  const [newTreeTitle, setNewTreeTitle] = react.useState('');
  const [clipText, setClipText] = react.useState('');
  const [clipConcept, setClipConcept] = react.useState('');
  const [importingKb, setImportingKb] = react.useState(false);
  const saveTimerRef = react.useRef<number | undefined>(undefined);

  /** 拉取模型树全量快照并保持合法选中树与选中节点。 */
  const loadSnapshot = react.useCallback(async (opts?: {
    readonly silent?: boolean; readonly preferTreeId?: string; readonly preferNodeId?: string;
  }): Promise<void> => {
    try {
      const next = await api.fetchModelTreeSnapshot({ silent: opts?.silent });
      setSnap(next);
      setActiveTreeId((prevTree) => {
        const candidate = opts?.preferTreeId ?? prevTree;
        if (candidate && next.trees.some((t) => t.id === candidate)) return candidate;
        return next.trees[0]?.id ?? '';
      });
      setSelectedNodeId((prevNode) => {
        const targetTree = opts?.preferTreeId
          ?? (next.trees.some((t) => t.id === activeTreeId) ? activeTreeId : (next.trees[0]?.id ?? ''));
        const candidate = opts?.preferNodeId ?? prevNode;
        if (candidate && next.nodes.some((n) => n.id === candidate && n.treeId === targetTree)) return candidate;
        return next.nodes.find((n) => n.treeId === targetTree)?.id ?? '';
      });
    } catch (err: unknown) {
      if (opts?.silent !== true) void antdMsg.error(utils.extractErrorMessage({ err, fallback: '加载模型树失败' }));
    } finally {
      setLoading(false);
    }
  }, [activeTreeId, antdMsg]);

  react.useEffect(() => {
    void loadSnapshot({ silent: true });
    return () => {
      if (saveTimerRef.current !== undefined) window.clearTimeout(saveTimerRef.current);
    };
  }, [loadSnapshot]);

  const trees = snap?.trees ?? [];
  const treeNodes = react.useMemo(
    () => (snap?.nodes ?? []).filter((n) => n.treeId === activeTreeId),
    [snap?.nodes, activeTreeId],
  );
  const treeClips = react.useMemo(
    () => (snap?.clips ?? []).filter((c) => c.treeId === activeTreeId),
    [snap?.clips, activeTreeId],
  );
  const selectedNode = react.useMemo(
    () => treeNodes.find((n) => n.id === selectedNodeId) ?? treeNodes[0],
    [treeNodes, selectedNodeId],
  );

  // 选中节点变化时回填右侧无边框标题与正文草稿
  const activeNodeId = selectedNode?.id ?? '';
  const activeNodeTitle = selectedNode?.title ?? '';
  const activeNodeContent = selectedNode?.content ?? '';
  react.useEffect(() => {
    setDraftTitle(activeNodeTitle);
    setDraftContent(activeNodeContent);
  }, [activeNodeId, activeNodeTitle, activeNodeContent]);


  // 2. 自动防抖保存、节点生长、折叠、修剪与中转台提炼回调
  /** 防抖保存当前选中节点的标题或正文修改。 */
  const scheduleNodeSave = (nodeId: string, nextTitle: string, nextContent: string): void => {
    if (!nodeId) return;
    if (saveTimerRef.current !== undefined) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      const cleanTitle = nextTitle.trim();
      if (!cleanTitle) return;
      setSaving(true);
      void api.saveModelTreeNode({ id: nodeId, title: cleanTitle, content: nextContent })
        .then(() => loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: nodeId }))
        .catch((err: unknown) => {
          void antdMsg.error(utils.extractErrorMessage({ err, fallback: '自动保存失败' }));
        })
        .finally(() => setSaving(false));
    }, 550);
  };

  /** 在指定父节点下新增下一层因果子因（Tab 或 + 按钮）。 */
  const handleAddChild = async (parentId: string): Promise<void> => {
    if (!activeTreeId) return;
    setSaving(true);
    try {
      const parent = treeNodes.find((n) => n.id === parentId);
      if (parent?.collapsed === true) {
        await api.saveModelTreeNode({ id: parent.id, collapsed: false });
      }
      const created = await api.saveModelTreeNode({
        treeId: activeTreeId, parentId, nodeKind: 'model', title: '新原因', causalRole: 'cause_pos',
      });
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: created.id });
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '新增子因失败' }));
    } finally {
      setSaving(false);
    }
  };

  /** 在指定节点同级新增兄弟因果节点（Enter）。 */
  const handleAddSibling = async (nodeId: string): Promise<void> => {
    const cur = treeNodes.find((n) => n.id === nodeId);
    if (!cur || !activeTreeId) return;
    const parentId = cur.parentId === activeTreeId ? cur.id : cur.parentId;
    await handleAddChild(parentId);
  };

  /** 切换单节点折叠状态或更新角色/证真状态/标题。 */
  const handlePatchNode = async (patch: Parameters<typeof api.saveModelTreeNode>[0]): Promise<void> => {
    setSaving(true);
    try {
      await api.saveModelTreeNode(patch);
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: patch.id ?? selectedNodeId });
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '更新节点失败' }));
    } finally {
      setSaving(false);
    }
  };

  /** 级联删除节点或整棵树。 */
  const handleDeleteNode = async (nodeId: string): Promise<void> => {
    setSaving(true);
    try {
      await api.deleteModelTreeNode({ id: nodeId });
      await loadSnapshot({ silent: true });
      void antdMsg.success('已修剪移除节点');
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '删除节点失败' }));
    } finally {
      setSaving(false);
    }
  };

  /** 一键展开当前树内所有已折叠分支。 */
  const handleExpandAll = async (): Promise<void> => {
    const folded = treeNodes.filter((n) => n.collapsed);
    if (folded.length === 0) return;
    setSaving(true);
    try {
      await Promise.all(folded.map((n) => api.saveModelTreeNode({ id: n.id, collapsed: false })));
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId });
    } finally {
      setSaving(false);
    }
  };

  /** 新建一棵顶层模型树并立即切换选中。 */
  const handleCreateTree = async (): Promise<void> => {
    const title = newTreeTitle.trim();
    if (!title) return;
    setSaving(true);
    try {
      const created = await api.saveModelTreeNode({ nodeKind: 'tree', title });
      setNewTreeTitle('');
      setNewTreeOpen(false);
      await loadSnapshot({ silent: true, preferTreeId: created.id });
      void antdMsg.success(`已新建模型树「${title}」`);
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '新建模型树失败' }));
    } finally {
      setSaving(false);
    }
  };

  /** 只读从现有知识库复制导入一棵预览模型树（零修改原知识库）。 */
  const handleImportFromKb = async (): Promise<void> => {
    setImportingKb(true);
    try {
      const res = await api.importKbToModelTree({ maxNodes: 40 });
      await loadSnapshot({ silent: true, preferTreeId: res.tree.id });
      void antdMsg.success(`已只读导入 ${String(res.importedCount)} 个知识节点为独立模型树，原知识库零改动`);
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '从知识库导入失败' }));
    } finally {
      setImportingKb(false);
    }
  };

  /** 写入中转台经典句子/概念碎片。 */
  const handleAddClip = async (): Promise<void> => {
    const text = clipText.trim();
    if (!text || !activeTreeId) return;
    setSaving(true);
    try {
      await api.addModelTreeClip({ treeId: activeTreeId, text, concept: clipConcept.trim() });
      setClipText('');
      setClipConcept('');
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId });
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '添加中转碎片失败' }));
    } finally {
      setSaving(false);
    }
  };

  /** 将中转台碎片一键提炼为当前选中节点的子因。 */
  const handlePromoteClip = async (clip: api.ModelTreeClipItem): Promise<void> => {
    const targetParent = selectedNode?.id ?? '';
    if (!targetParent) {
      void antdMsg.warning('请先在画布选中一个父节点');
      return;
    }
    setSaving(true);
    try {
      const created = await api.promoteModelTreeClip({
        clipId: clip.id, parentId: targetParent, causalRole: 'cause_pos',
      });
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: created.id });
      setRightTab('note');
      void antdMsg.success(`已提炼为子因「${created.title}」`);
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '提炼入树失败' }));
    } finally {
      setSaving(false);
    }
  };


  // 3. 左侧树目录递归渲染辅助
  const kw = searchText.trim().toLowerCase();
  const renderSidebarModels = (treeId: string, parentId: string, depth: number): react.JSX.Element[] => {
    const list = (snap?.nodes ?? []).filter((n) => n.treeId === treeId && n.parentId === parentId);
    const out: react.JSX.Element[] = [];
    for (const item of list) {
      const kids = renderSidebarModels(treeId, item.id, depth + 1);
      const matched = kw.length === 0 || item.title.toLowerCase().includes(kw);
      if (!matched && kids.length === 0) continue;
      out.push(
        <div key={item.id}>
          <button
            type="button" className="jb-mt-tree-row" data-active={item.id === selectedNode?.id}
            style={{ paddingLeft: `${String(18 + depth * 14)}px` }}
            onClick={() => {
              setActiveTreeId(treeId);
              setSelectedNodeId(item.id);
              props.onCloseMobileSidebar();
            }}
          >
            <span className={`jb-mt-tree-dot jb-mt-tree-dot--${item.causalRole}`} aria-hidden="true" />
            <span className="jb-mt-tree-row__text">{item.title}</span>
          </button>
          {kids}
        </div>,
      );
    }
    return out;
  };

  const stats = snap?.stats ?? { treeCount: 0, modelCount: 0, verifiedCount: 0, gapCount: 0, clipCount: 0 };
  const sidebarClass = props.mobileSidebarOpen ? 'jb-mt-left is-mobile-open' : 'jb-mt-left';

  // 4. 渲染三栏同屏无遮挡工作台
  return (
    <main className="jb-mt-page" aria-label="模型树因果工作台">
      {leftOpen && (
        <aside className={sidebarClass} aria-label="模型树目录">
          <div className="jb-mt-stats">
            <div className="jb-mt-stat">
              <strong>{String(stats.treeCount)}</strong><span>模型树</span>
            </div>
            <div className="jb-mt-stat">
              <strong>{String(stats.modelCount)}</strong><span>模型</span>
            </div>
            <div className="jb-mt-stat">
              <strong>{String(stats.verifiedCount)}</strong><span>已证真</span>
            </div>
          </div>

          <div className="jb-mt-left__head">
            <span className="jb-mt-left__label">我的模型树</span>
            <div className="jb-mt-left__acts">
              <antd.Tooltip title="新建模型树">
                <button
                  type="button" className="jb-mt-icon-btn" aria-label="新建模型树"
                  onClick={() => setNewTreeOpen(true)}
                >
                  <antdIcons.PlusCircleOutlined />
                </button>
              </antd.Tooltip>
              <antd.Tooltip title="从现有知识库只读复制导入预览（零修改原库）">
                <button
                  type="button" className="jb-mt-icon-btn" aria-label="从知识库导入"
                  disabled={importingKb} onClick={() => void handleImportFromKb()}
                >
                  <antdIcons.ImportOutlined spin={importingKb} />
                </button>
              </antd.Tooltip>
            </div>
          </div>

          <div className="jb-mt-left__search">
            <antdIcons.SearchOutlined className="jb-mt-left__search-icon" />
            <input
              type="text" className="jb-mt-left__search-input" value={searchText}
              placeholder="筛选模型节点..." onChange={(ev) => setSearchText(ev.target.value)}
            />
          </div>

          <div className="jb-mt-left__list">
            {trees.map((tree) => {
              const isCurTree = tree.id === activeTreeId;
              const childrenEls = isCurTree ? renderSidebarModels(tree.id, tree.id, 0) : [];
              return (
                <div key={tree.id} className="jb-mt-tree-group">
                  <button
                    type="button" className="jb-mt-tree-root" data-active={isCurTree}
                    onClick={() => {
                      setActiveTreeId(tree.id);
                      const first = (snap?.nodes ?? []).find((n) => n.treeId === tree.id);
                      if (first) setSelectedNodeId(first.id);
                    }}
                  >
                    <antdIcons.ApartmentOutlined className="jb-mt-tree-root__icon" />
                    <span className="jb-mt-tree-row__text">{tree.title}</span>
                  </button>
                  {isCurTree && <div className="jb-mt-tree-children">{childrenEls}</div>}
                </div>
              );
            })}
          </div>

          <div className="jb-mt-left__foot">
            独立插件预览 · 零侵入原知识库
          </div>
        </aside>
      )}

      <section className="jb-mt-center" aria-label="因果思维画布主舞台">
        <button
          type="button" className="jb-mt-edge-toggle jb-mt-edge-toggle--left"
          title={leftOpen ? '收起左侧树目录' : '展开左侧树目录'}
          onClick={() => setLeftOpen((v) => !v)}
        />
        <button
          type="button" className="jb-mt-edge-toggle jb-mt-edge-toggle--right"
          title={rightOpen ? '收起右侧文档区' : '展开右侧文档区'}
          onClick={() => setRightOpen((v) => !v)}
        />

        <header className="jb-mt-topbar">
          <div className="jb-mt-topbar__left">
            <div className="jb-mt-mode-switch" role="tablist" aria-label="画布与大纲切换">
              <button
                type="button" className="jb-mt-mode-btn" data-active={viewMode === 'canvas'}
                title="因果思维树画布" onClick={() => setViewMode('canvas')}
              >
                <antdIcons.BranchesOutlined />
              </button>
              <button
                type="button" className="jb-mt-mode-btn" data-active={viewMode === 'outline'}
                title="结构大纲视图" onClick={() => setViewMode('outline')}
              >
                <antdIcons.FileTextOutlined />
              </button>
            </div>
            <span className="jb-mt-sync-state" data-saving={saving}>
              <span className="jb-mt-sync-bars" aria-hidden="true"><i /><i /><i /><i /></span>
              {saving ? '保存中...' : '已自动落盘'}
            </span>
          </div>

          <div className="jb-mt-topbar__right">
            <span className="jb-mt-kbd-hint">Tab 子因 · Enter 同级 · Space 折叠 · 双击改名</span>
            <antd.Button
              size="small" type={pruneAuditOn ? 'primary' : 'default'}
              icon={<antdIcons.ScissorOutlined />} onClick={() => setPruneAuditOn((v) => !v)}
            >
              修剪巡检{stats.gapCount > 0 ? ` (${String(stats.gapCount)}?)` : ''}
            </antd.Button>
            <antd.Button
              size="small" type={rightOpen && rightTab === 'transfer' ? 'primary' : 'default'}
              icon={<antdIcons.InboxOutlined />}
              onClick={() => {
                setRightOpen(true);
                setRightTab((prev) => (prev === 'transfer' ? 'note' : 'transfer'));
              }}
            >
              中转台 ({String(treeClips.length)})
            </antd.Button>
          </div>
        </header>

        {loading && <div className="jb-mt-loading"><antd.Spin /></div>}
        {!loading && (
          <canvasMod.ModelTreeCanvas
            nodes={treeNodes} activeTreeId={activeTreeId} selectedNodeId={selectedNode?.id ?? ''}
            viewMode={viewMode} pruneAuditOn={pruneAuditOn}
            onSelectNode={(id) => setSelectedNodeId(id)}
            onAddChild={(pid) => void handleAddChild(pid)}
            onAddSibling={(nid) => void handleAddSibling(nid)}
            onToggleCollapse={(nid, collapsed) => void handlePatchNode({ id: nid, collapsed })}
            onRenameNode={(nid, title) => void handlePatchNode({ id: nid, title })}
            onDeleteNode={(nid) => void handleDeleteNode(nid)}
            onExpandAll={() => void handleExpandAll()}
          />
        )}
      </section>

      {rightOpen && (
        <aside className="jb-mt-right" aria-label="模型正文与中转台">
          <div className="jb-mt-right__head">
            <antd.Segmented
              size="small" value={rightTab}
              options={[
                { value: 'note', label: '模型正文' },
                { value: 'transfer', label: `中转台 (${String(treeClips.length)})` },
              ]}
              onChange={(val) => setRightTab(val === 'transfer' ? 'transfer' : 'note')}
            />
            {rightTab === 'note' && selectedNode && (
              <div className="jb-mt-right__acts">
                <antd.Tooltip title={notePreview ? '切回编辑模式' : 'Markdown 渲染预览'}>
                  <button
                    type="button" className="jb-mt-icon-btn" aria-label="预览切换"
                    onClick={() => setNotePreview((v) => !v)}
                  >
                    {notePreview ? <antdIcons.EditOutlined /> : <antdIcons.EyeOutlined />}
                  </button>
                </antd.Tooltip>
                {selectedNode.parentId !== activeTreeId && (
                  <antd.Popconfirm
                    title="确定修剪删除该模型节点及其子因？" okText="删除" cancelText="取消"
                    onConfirm={() => void handleDeleteNode(selectedNode.id)}
                  >
                    <button type="button" className="jb-mt-icon-btn jb-mt-icon-btn--danger" aria-label="删除节点">
                      <antdIcons.DeleteOutlined />
                    </button>
                  </antd.Popconfirm>
                )}
              </div>
            )}
          </div>

          {rightTab === 'note' && selectedNode && (
            <div className="jb-mt-editor">
              <div className="jb-mt-editor__meta">
                <antd.Select
                  size="small" value={selectedNode.causalRole} options={[...CAUSAL_ROLE_OPTIONS]}
                  onChange={(val) => void handlePatchNode({ id: selectedNode.id, causalRole: val })}
                />
                <antd.Select
                  size="small" value={selectedNode.truthState} options={[...TRUTH_STATE_OPTIONS]}
                  onChange={(val) => void handlePatchNode({ id: selectedNode.id, truthState: val })}
                />
                <antd.Button
                  size="small" type="text" icon={<antdIcons.PlusOutlined />}
                  onClick={() => {
                    const next = `${draftContent}${STOCK_CASE_TEMPLATE}`;
                    setDraftContent(next);
                    scheduleNodeSave(selectedNode.id, draftTitle, next);
                  }}
                >
                  追加存量
                </antd.Button>
              </div>

              <input
                type="text" className="jb-mt-editor__title" value={draftTitle} placeholder="新建模型"
                onChange={(ev) => {
                  const val = ev.target.value;
                  setDraftTitle(val);
                  scheduleNodeSave(selectedNode.id, val, draftContent);
                }}
              />

              {notePreview && (
                <div className="jb-mt-editor__preview">
                  <markdownBody.MarkdownBody
                    markdownText={draftContent || '_暂无正文，点击右上角切换编辑输入因果推导与存量案例_'}
                  />
                </div>
              )}
              {!notePreview && (
                <textarea
                  className="jb-mt-editor__body" value={draftContent}
                  placeholder="输入因果推导、第一性原理证明与编号存量案例（支持 Markdown，输入即自动落盘）..."
                  onChange={(ev) => {
                    const val = ev.target.value;
                    setDraftContent(val);
                    scheduleNodeSave(selectedNode.id, draftTitle, val);
                  }}
                />
              )}
            </div>
          )}

          {rightTab === 'transfer' && (
            <div className="jb-mt-transfer">
              <p className="jb-mt-transfer__hint">
                碎片金句先进中转台沉淀，随时点击「提炼为子因」挂载到当前选中节点
                （<strong>{selectedNode?.title || '未选中'}</strong>）下，保持模型树越学越薄。
              </p>
              <div className="jb-mt-transfer__form">
                <antd.Input
                  size="small" value={clipConcept} placeholder="概念标记（如：社会认同 / 决策摩擦）"
                  onChange={(ev) => setClipConcept(ev.target.value)}
                />
                <antd.Input.TextArea
                  rows={3} value={clipText} placeholder="粘贴公众号金句、实战复盘或一句话灵感..."
                  onChange={(ev) => setClipText(ev.target.value)}
                />
                <antd.Button
                  type="primary" size="small" icon={<antdIcons.PlusOutlined />}
                  disabled={clipText.trim().length === 0} onClick={() => void handleAddClip()}
                >
                  存入中转台
                </antd.Button>
              </div>

              <div className="jb-mt-transfer__list">
                {treeClips.length === 0 && <div className="jb-mt-empty">中转台暂无碎片</div>}
                {treeClips.map((clip) => (
                  <div key={clip.id} className="jb-mt-clip">
                    {clip.concept.length > 0 && <span className="jb-mt-clip__concept">{clip.concept}</span>}
                    <p className="jb-mt-clip__text">{clip.text}</p>
                    <div className="jb-mt-clip__acts">
                      <antd.Button
                        size="small" type="link" icon={<antdIcons.BranchesOutlined />}
                        onClick={() => void handlePromoteClip(clip)}
                      >
                        提炼为「{selectedNode?.title || '当前节点'}」子因
                      </antd.Button>
                      <antd.Button
                        size="small" type="text" danger icon={<antdIcons.DeleteOutlined />}
                        onClick={() => {
                          void api.deleteModelTreeClip({ id: clip.id }).then(() => loadSnapshot({ silent: true }));
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </aside>
      )}

      <antd.Modal
        open={newTreeOpen} title="新建一棵模型树" okText="创建" cancelText="取消"
        onOk={() => void handleCreateTree()} onCancel={() => setNewTreeOpen(false)}
      >
        <antd.Input
          autoFocus value={newTreeTitle} placeholder="输入模型树主题（例如：短视频爆款选题树 / 商业成交树）"
          onChange={(ev) => setNewTreeTitle(ev.target.value)}
          onPressEnter={() => void handleCreateTree()}
        />
      </antd.Modal>
    </main>
  );
}
