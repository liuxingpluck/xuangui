/**
 * 玄圭 AI 独立手机端「模型树（Model Tree）」因果阅读视图。
 * 1. 顶部横向胶囊切换不同模型树；主区按因果层级缩进展示「果 / +促进因 / -阻碍因 / 公理 / ?缺口」。
 * 2. 点击任意节点进入详情阅读完整 Markdown 因果分析，适合手机竖屏快速复习与现场复盘。
 */
import * as I from '@ant-design/icons';
import { App, Empty, Spin } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  fetchModelTreeSnapshot, type ModelTreeNodeItem, type ModelTreeSnapshotResponse,
} from '../../../core/ApiClient.ts';
import { MarkdownBody } from '../../../shared/MarkdownBody.tsx';

const ROLE_META: Readonly<Record<string, { readonly label: string; readonly cls: string }>> = {
  root: { label: '果', cls: 'is-root' }, cause_pos: { label: '+因', cls: 'is-pos' },
  cause_neg: { label: '-阻', cls: 'is-neg' }, axiom: { label: '公理', cls: 'is-axiom' },
  gap: { label: '?缺口', cls: 'is-gap' },
};
const DEFAULT_ROLE = { label: '因', cls: 'is-pos' };

interface FlatTreeRow {
  readonly node: ModelTreeNodeItem; readonly depth: number; readonly hasChildren: boolean;
}

function flattenTree(
  root: ModelTreeNodeItem, nodes: readonly ModelTreeNodeItem[], collapsed: ReadonlySet<string>,
): readonly FlatTreeRow[] {
  const byParent = new Map<string, ModelTreeNodeItem[]>();
  for (const n of nodes) {
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.sortOrder - b.sortOrder);
  const out: FlatTreeRow[] = [];
  const walk = (node: ModelTreeNodeItem, depth: number): void => {
    const kids = byParent.get(node.id) ?? [];
    out.push({ node, depth, hasChildren: kids.length > 0 });
    if (!collapsed.has(node.id)) for (const kid of kids) walk(kid, depth + 1);
  };
  walk(root, 0);
  return out;
}

function pickPreferredTree(trees: readonly ModelTreeNodeItem[], treeId?: string): ModelTreeNodeItem | undefined {
  return trees.find((t) => t.id === treeId)
    ?? trees.find((t) => t.title.includes('1213') || t.title.includes('袁欣')) ?? trees[0];
}

/** 手机端独立模型树因果阅读视图组件。 */
export default function MobileModelTreeView(props: { readonly refreshTick?: number }): JSX.Element {
  const { message } = App.useApp();
  const reqSeq = useRef(0);
  const [loading, setLoading] = useState(true);
  const [snap, setSnap] = useState<ModelTreeSnapshotResponse>();
  const [activeTreeId, setActiveTreeId] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [detailOpen, setDetailOpen] = useState(false);

  const loadSnapshot = useCallback(async (treeId?: string): Promise<void> => {
    const request = ++reqSeq.current;
    setLoading(true);
    try {
      let res = await fetchModelTreeSnapshot({ treeId: treeId || undefined, silent: true });
      if (request !== reqSeq.current) return;
      const preferred = pickPreferredTree(res.trees, treeId);
      if (preferred && preferred.id !== (treeId || res.trees[0]?.id)) {
        res = await fetchModelTreeSnapshot({ treeId: preferred.id, silent: true });
        if (request !== reqSeq.current) return;
      }
      setSnap(res);
      setActiveTreeId(preferred?.id ?? '');
    } catch {
      if (request === reqSeq.current) void message.warning('模型树加载失败，请刷新重试');
    } finally {
      if (request === reqSeq.current) setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void loadSnapshot(activeTreeId);
    return () => { reqSeq.current += 1; };
  }, [props.refreshTick, loadSnapshot]);

  const activeTree = useMemo(
    () => snap?.trees.find((t) => t.id === activeTreeId) ?? snap?.trees[0], [snap, activeTreeId],
  );
  const rows = useMemo(() => {
    if (!activeTree) return [];
    return flattenTree(activeTree, snap?.nodes ?? [], collapsed);
  }, [activeTree, snap, collapsed]);
  const selectedNode = useMemo(
    () => rows.find((r) => r.node.id === selectedId)?.node ?? activeTree, [rows, selectedId, activeTree],
  );

  const toggleCollapse = (id: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  if (loading && !snap) return <div className="jb-m-center-state"><Spin tip="正在加载模型树…" /></div>;
  if (!snap || snap.trees.length === 0 || !activeTree) {
    return <div className="jb-m-center-state"><Empty description="暂无模型树，可在电脑端或通过 AI 新建" /></div>;
  }

  if (detailOpen && selectedNode) {
    const meta = ROLE_META[selectedNode.causalRole] ?? DEFAULT_ROLE;
    return (
      <div className="jb-m-mt-detail">
        <div className="jb-m-mt-detail__bar">
          <button type="button" className="jb-m-mt-back" onClick={() => setDetailOpen(false)}>
            <I.LeftOutlined /> 返回因果树
          </button>
          <span className={`jb-m-mt-tag ${meta.cls}`}>{meta.label}</span>
        </div>
        <h2 className="jb-m-mt-detail__title">{selectedNode.title}</h2>
        <div className="jb-m-mt-detail__body">
          <MarkdownBody markdownText={selectedNode.content || '（该节点暂无展开笔记）'} />
        </div>
      </div>
    );
  }

  return (
    <div className="jb-m-mt-view">
      <div className="jb-m-mt-tabs" role="tablist" aria-label="模型树切换">
        {snap.trees.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={t.id === activeTree.id}
            className={t.id === activeTree.id ? 'jb-m-mt-tab is-active' : 'jb-m-mt-tab'}
            onClick={() => { setSelectedId(t.id); void loadSnapshot(t.id); }}>
            {t.title}
          </button>
        ))}
      </div>
      <div className="jb-m-mt-list">
        {rows.map(({ node, depth, hasChildren }) => {
          const meta = ROLE_META[node.causalRole] ?? DEFAULT_ROLE;
          const isCollapsed = collapsed.has(node.id);
          let toggleEl: JSX.Element = <span className="jb-m-mt-toggle jb-m-mt-toggle--leaf" aria-hidden="true">•</span>;
          if (hasChildren) {
            toggleEl = (
              <button type="button" className="jb-m-mt-toggle" aria-label="展开或折叠"
                onClick={() => toggleCollapse(node.id)}>
                {isCollapsed ? <I.CaretRightOutlined /> : <I.CaretDownOutlined />}
              </button>
            );
          }
          return (
            <div key={node.id} className="jb-m-mt-row" style={{ paddingLeft: `${Math.min(depth, 4) * 16 + 10}px` }}>
              {toggleEl}
              <button type="button" className="jb-m-mt-card" disabled={loading}
                onClick={() => { setSelectedId(node.id); setDetailOpen(true); }}>
                <span className={`jb-m-mt-tag ${meta.cls}`}>{meta.label}</span>
                <span className="jb-m-mt-card__title">{node.title}</span>
                <I.RightOutlined className="jb-m-mt-card__arrow" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
