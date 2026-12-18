/**
 * 玄圭 AI 独立可插拔「模型树（Model Tree）」三栏同屏工作台主视图（ModelTreeView）。
 * 1. 支持左右侧栏持久化拖拽改宽、画布/目录/大纲子树拖拽移动、Ctrl+C/X/V 子树复制剪切粘贴与右键菜单；
 * 2. 挂载方：web/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as api from '../../core/ApiClient.ts';
import * as markdownBody from '../../shared/MarkdownBody.tsx';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as utils from '../../utils/CommonUtils.ts';
import * as canvasMod from './ModelTreeCanvas.tsx';
import * as dnd from './ModelTreeClipboardAndDnd.ts';


// ======================================= 1. 类型契约与静态元数据选项 =======================================

export interface ModelTreeViewProps {
  readonly mobileSidebarOpen: boolean; readonly onCloseMobileSidebar: () => void;
}
const CAUSAL_ROLE_OPTIONS: ReadonlyArray<{ readonly value: api.ModelTreeCausalRole; readonly label: string }> = [
  { value: 'root', label: '果 / 目标' }, { value: 'cause_pos', label: '+ 促进因' },
  { value: 'cause_neg', label: '− 阻碍因' }, { value: 'axiom', label: '起点公理' }, { value: 'gap', label: '? 拼图缺口' },
];
const TRUTH_STATE_OPTIONS: ReadonlyArray<{ readonly value: api.ModelTreeTruthState; readonly label: string }> = [
  { value: 'hypothesis', label: '假设待验' }, { value: 'verified', label: '实测证真' },
  { value: 'axiom', label: '不变公理' }, { value: 'refuted', label: '已证伪' },
];
const STOCK_CASE_TEMPLATE = '\n- `[序号 | 场景关键词 | 出处/实测 | 证明类型 | 六经注我思考]`';
const DEFAULT_CLIP_SOURCE = '手动收集';
const SUGGESTED_ROLE_BADGE: Readonly<Record<
  api.ModelTreeCausalRole, { readonly label: string; readonly cls: string }
>> = {
  root: { label: '目标', cls: 'root' },
  cause_pos: { label: '+促进因', cls: 'pos' },
  cause_neg: { label: '−阻碍因', cls: 'neg' },
  axiom: { label: '公理', cls: 'axiom' },
  gap: { label: '?缺口', cls: 'gap' },
};
const COMPOSER_ROLE_OPTIONS: ReadonlyArray<{ readonly value: api.ModelTreeCausalRole; readonly label: string }> = [
  { value: 'cause_pos', label: '+ 促进因' }, { value: 'cause_neg', label: '− 阻碍因' },
  { value: 'axiom', label: '公理' }, { value: 'gap', label: '? 缺口' }, { value: 'root', label: '果 / 目标' },
];

const getClipSourceLabel = (clip: api.ModelTreeClipItem): string => clip.source?.trim() || DEFAULT_CLIP_SOURCE;

function setClipDragData(ev: react.DragEvent<HTMLElement>, clip: api.ModelTreeClipItem): void {
  ev.dataTransfer.setData(dnd.CLIP_DND_MIME, dnd.encodeClipDragPayload({
    clipId: clip.id, suggestedRole: clip.suggestedRole,
  }));
  ev.dataTransfer.setData('text/plain', clip.concept || clip.text.slice(0, 48));
  ev.dataTransfer.effectAllowed = 'copy';
}

function buildTargetNodeOptions(
  nodes: readonly api.ModelTreeNodeItem[], activeTreeId: string,
): ReadonlyArray<{ readonly value: string; readonly label: string }> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const childrenMap = dnd.buildChildrenIndex(nodes);
  const visited = new Set<string>();
  const out: Array<{ readonly value: string; readonly label: string }> = [];
  const walk = (parentId: string, depth: number): void => {
    for (const node of childrenMap.get(parentId) ?? []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const indent = depth > 0 ? '· '.repeat(Math.min(depth, 4)) : '';
      const roleTag = SUGGESTED_ROLE_BADGE[node.causalRole].label;
      out.push({ value: node.id, label: `${indent}[${roleTag}] ${node.title}` });
      walk(node.id, depth + 1);
    }
  };
  walk(activeTreeId, 0);
  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    if (!byId.has(node.parentId)) {
      visited.add(node.id);
      out.push({ value: node.id, label: `[${SUGGESTED_ROLE_BADGE[node.causalRole].label}] ${node.title}` });
      walk(node.id, 1);
    }
  }
  return out;
}


// ======================================= 2. 收集拼图卡片、伪因折叠区与整理墙子组件 =======================================

function ClipBadgeCluster(props: { readonly clip: api.ModelTreeClipItem }): react.JSX.Element {
  const { clip } = props;
  const roleMeta = clip.suggestedRole ? SUGGESTED_ROLE_BADGE[clip.suggestedRole] : undefined;
  return (
    <span className="jb-mt-clip-badges">
      <span className="jb-mt-clip-source" title="线索来源">{getClipSourceLabel(clip)}</span>
      {roleMeta && (
        <span className={`jb-mt-clip-role jb-mt-clip-role--${roleMeta.cls}`} title="AI 建议因果角色">
          {roleMeta.label}</span>)}</span>
  );
}

function ExcludedClipsSection(props: {
  readonly excludedClips: readonly api.ModelTreeClipItem[];
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onRestore: (clipId: string) => void;
  readonly onDelete: (clipId: string) => void;
  readonly compact?: boolean;
}): react.JSX.Element {
  const { excludedClips, expanded, onToggle, onRestore, onDelete, compact } = props;
  return (
    <div className={compact ? 'jb-mt-excluded jb-mt-excluded--compact' : 'jb-mt-excluded'}>
      <button type="button" className="jb-mt-excluded__toggle" aria-expanded={expanded} onClick={onToggle}>
        <span className="jb-mt-excluded__title">
          {expanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}
          <span>已排除伪因 ({String(excludedClips.length)})</span></span>
        <span className="jb-mt-excluded__hint">{expanded ? '点击收起' : '点击展开查看或恢复'}</span></button>
      {expanded && (
        <div className={compact ? 'jb-mt-excluded__list' : 'jb-mt-excluded__grid'}>
          {excludedClips.length === 0 && <div className="jb-mt-excluded__empty">暂无已排除的伪因拼图</div>}
          {excludedClips.map((clip) => (
            <div key={clip.id} className="jb-mt-puzzle-card jb-mt-puzzle-card--excluded">
              <div className="jb-mt-puzzle-card__head">
                <span className="jb-mt-puzzle-card__title">{clip.concept || '未命名拼图'}</span>
                <ClipBadgeCluster clip={clip} /></div>
              <p className="jb-mt-puzzle-card__text">{clip.text}</p>
              <div className="jb-mt-puzzle-card__acts">
                <antd.Button size="small" icon={<antdIcons.RollbackOutlined />}
                  onClick={() => onRestore(clip.id)}>恢复待整理</antd.Button>
                <antd.Button size="small" type="text" danger icon={<antdIcons.DeleteOutlined />}
                  onClick={() => onDelete(clip.id)}>彻底删除</antd.Button></div></div>
          ))}</div>)}</div>
  );
}

interface YucangStatusState {
  readonly checkedAt: number;
  readonly reachable: boolean;
  readonly threads: readonly api.YucangOpenedThreadItem[];
}

function ModelTreePuzzleWall(props: {
  readonly pendingClips: readonly api.ModelTreeClipItem[];
  readonly excludedClips: readonly api.ModelTreeClipItem[];
  readonly targetNodeOptions: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly targetNodeId: string;
  readonly onChangeTargetNodeId: (id: string) => void;
  readonly onPromote: (clipId: string, parentId: string, role: api.ModelTreeCausalRole) => void;
  readonly onSetStatus: (clipId: string, status: 'pending' | 'excluded') => void;
  readonly onDeleteClip: (clipId: string) => void;
  readonly onAddClip: (input: {
    readonly concept: string; readonly text: string;
    readonly source?: string; readonly suggestedRole?: api.ModelTreeCausalRole;
  }) => Promise<boolean>;
  readonly onNotify: (kind: 'success' | 'info', text: string) => void;
}): react.JSX.Element {
  const {
    pendingClips, excludedClips, targetNodeOptions, targetNodeId, onChangeTargetNodeId,
    onPromote, onSetStatus, onDeleteClip, onAddClip, onNotify,
  } = props;
  const [sourceFilter, setSourceFilter] = react.useState('all');
  const [queryText, setQueryText] = react.useState('');
  const [composerOpen, setComposerOpen] = react.useState(false);
  const [conceptInput, setConceptInput] = react.useState('');
  const [sourceInput, setSourceInput] = react.useState('');
  const [roleInput, setRoleInput] = react.useState<api.ModelTreeCausalRole | undefined>(undefined);
  const [textInput, setTextInput] = react.useState('');
  const [excludedOpen, setExcludedOpen] = react.useState(false);
  const [draggingId, setDraggingId] = react.useState('');
  const [checkingYucang, setCheckingYucang] = react.useState(false);
  const [yucangState, setYucangState] = react.useState<YucangStatusState | undefined>(undefined);

  const sourceBuckets = react.useMemo(() => {
    const counts = new Map<string, number>();
    for (const clip of pendingClips) {
      const src = getClipSourceLabel(clip);
      counts.set(src, (counts.get(src) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([source, count]) => ({ source, count }));
  }, [pendingClips]);

  let activeSource = 'all';
  if (sourceFilter !== 'all' && sourceBuckets.some((b) => b.source === sourceFilter)) activeSource = sourceFilter;

  const visiblePending = react.useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return pendingClips.filter((clip) => {
      if (activeSource !== 'all' && getClipSourceLabel(clip) !== activeSource) return false;
      if (!q) return true;
      return clip.concept.toLowerCase().includes(q)
        || clip.text.toLowerCase().includes(q)
        || getClipSourceLabel(clip).toLowerCase().includes(q);
    });
  }, [pendingClips, activeSource, queryText]);

  const handleCheckYucang = async (): Promise<void> => {
    setCheckingYucang(true);
    try {
      const res = await api.fetchYucangOpenedThreads();
      setYucangState({ checkedAt: Date.now(), reachable: res.reachable, threads: res.threads });
      if (res.reachable) {
        onNotify('success', `语舱 AI 在线：当前已开 ${String(res.threads.length)} 个会话`);
      } else {
        onNotify('info', '本机语舱 AI 未在线（V100 远端可由本地同步脚本推送）');
      }
    } catch {
      setYucangState({ checkedAt: Date.now(), reachable: false, threads: [] });
      onNotify('info', '本机语舱 AI 未在线（V100 远端可由本地同步脚本推送）');
    } finally {
      setCheckingYucang(false);
    }
  };

  const handleSubmitClip = async (): Promise<void> => {
    const ok = await onAddClip({
      concept: conceptInput.trim(),
      text: textInput.trim(),
      source: sourceInput.trim() || undefined,
      suggestedRole: roleInput,
    });
    if (!ok) return;
    setConceptInput('');
    setSourceInput('');
    setRoleInput(undefined);
    setTextInput('');
  };

  let yucangPopoverContent: react.ReactNode = null;
  if (yucangState?.reachable) {
    yucangPopoverContent = (
      <div className="jb-mt-yucang-popover">
        {yucangState.threads.length === 0 && (
          <div className="jb-mt-yucang-popover__empty">语舱 AI 当前无已打开会话</div>)}
        {yucangState.threads.map((th) => (
          <div key={th.id} className="jb-mt-yucang-popover__item">
            <div className="jb-mt-yucang-popover__head">
              <strong>{th.customerName || '未知客户'}</strong>
              <span className="jb-mt-clip-source">{th.platform || '语舱'}</span></div>
            <div className="jb-mt-yucang-popover__msg">{th.lastMessage || '（暂无最新消息）'}</div></div>
        ))}</div>
    );
  }

  let emptyHint = '没有符合当前来源或关键词筛选条件的待整理拼图';
  if (pendingClips.length === 0) {
    emptyHint = '当前模型树暂无待整理拼图，点击右上角「新增拼图」或从语舱/随听推送线索';
  }

  return (
    <div className="jb-mt-puzzle" aria-label="收集拼图整理墙">
      <div className="jb-mt-puzzle__inner">
        <div className="jb-mt-puzzle-toolbar">
          <div className="jb-mt-puzzle-toolbar__top">
            <antd.Input size="small" allowClear className="jb-mt-puzzle-toolbar__search"
              prefix={<antdIcons.SearchOutlined />} value={queryText}
              placeholder="搜索拼图概念、内容或来源..." onChange={(ev) => setQueryText(ev.target.value)} />
            <div className="jb-mt-puzzle-toolbar__target">
              <span className="jb-mt-puzzle-toolbar__label">挂载目标：</span>
              <antd.Select size="small" showSearch optionFilterProp="label"
                className="jb-mt-puzzle-toolbar__select" value={targetNodeId || undefined}
                placeholder="选择目标节点" options={[...targetNodeOptions]}
                onChange={(val) => onChangeTargetNodeId(val)} /></div>
            <div className="jb-mt-puzzle-toolbar__acts">
              <antd.Button size="small" icon={<antdIcons.ApiOutlined />} loading={checkingYucang}
                onClick={() => void handleCheckYucang()}>检查语舱已开会话</antd.Button>
              {yucangState?.reachable && (
                <antd.Popover trigger="click" title="语舱 AI 已开会话（只读感知）" content={yucangPopoverContent}>
                  <button type="button" className="jb-mt-yucang-pill jb-mt-yucang-pill--online">
                    在线 · {String(yucangState.threads.length)} 会话</button></antd.Popover>)}
              {yucangState && !yucangState.reachable && (
                <span className="jb-mt-yucang-pill jb-mt-yucang-pill--offline">
                  本机语舱 AI 未在线（V100 远端可由本地同步脚本推送）</span>)}
              <antd.Button size="small" type={composerOpen ? 'primary' : 'default'}
                icon={composerOpen ? <antdIcons.UpOutlined /> : <antdIcons.PlusOutlined />}
                onClick={() => setComposerOpen((v) => !v)}>新增拼图</antd.Button></div></div>
          <div className="jb-mt-puzzle-sources" role="group" aria-label="拼图来源筛选">
            <button type="button" className="jb-mt-source-pill" data-active={activeSource === 'all'}
              onClick={() => setSourceFilter('all')}>
              <span>全部</span>
              <span className="jb-mt-source-pill__count">{String(pendingClips.length)}</span></button>
            {sourceBuckets.map((bucket) => (
              <button key={bucket.source} type="button" className="jb-mt-source-pill"
                data-active={activeSource === bucket.source} onClick={() => setSourceFilter(bucket.source)}>
                <span>{bucket.source}</span>
                <span className="jb-mt-source-pill__count">{String(bucket.count)}</span></button>
            ))}</div>
          {composerOpen && (
            <div className="jb-mt-puzzle-composer">
              <div className="jb-mt-puzzle-composer__row">
                <antd.Input size="small" value={conceptInput}
                  placeholder="概念短标（如：社会认同 / 决策摩擦）"
                  onChange={(ev) => setConceptInput(ev.target.value)} />
                <antd.Select size="small" allowClear value={roleInput}
                  placeholder="建议角色（可选）" options={[...COMPOSER_ROLE_OPTIONS]}
                  onChange={(val) => setRoleInput(val)} />
                <antd.Input size="small" value={sourceInput}
                  placeholder="来源（可选，默认手动收集）"
                  onChange={(ev) => setSourceInput(ev.target.value)} /></div>
              <antd.Input.TextArea rows={3} value={textInput}
                placeholder="输入或粘贴原始对话线索、复盘片段、随听金句或一手实证..."
                onChange={(ev) => setTextInput(ev.target.value)} />
              <div className="jb-mt-puzzle-composer__foot">
                <span className="jb-mt-puzzle-composer__tip">支持直接拖拽拼图卡片到左侧目录树任意节点上松手挂载</span>
                <antd.Button type="primary" size="small" icon={<antdIcons.PlusOutlined />}
                  disabled={!textInput.trim()}
                  onClick={() => void handleSubmitClip()}>存入拼图</antd.Button></div></div>)}</div>

        {visiblePending.length === 0 && <div className="jb-mt-puzzle-empty">{emptyHint}</div>}

        {visiblePending.length > 0 && (
          <div className="jb-mt-puzzle-grid">
            {visiblePending.map((clip) => {
              const moreItems: NonNullable<antd.MenuProps['items']> = [
                { key: 'axiom', label: '公理（起点公理）', onClick: () => onPromote(clip.id, targetNodeId, 'axiom') },
                { key: 'gap', label: '? 缺口（拼图缺口）', onClick: () => onPromote(clip.id, targetNodeId, 'gap') },
              ];
              return (
                <div key={clip.id} className="jb-mt-puzzle-card" draggable
                  data-dragging={draggingId === clip.id ? 'true' : undefined}
                  onDragStart={(ev) => { setClipDragData(ev, clip); setDraggingId(clip.id); }}
                  onDragEnd={() => setDraggingId('')}>
                  <div className="jb-mt-puzzle-card__head">
                    <span className="jb-mt-puzzle-card__title" title={clip.concept || '未命名拼图'}>
                      {clip.concept || '未命名拼图'}</span>
                    <ClipBadgeCluster clip={clip} /></div>
                  <p className="jb-mt-puzzle-card__text">{clip.text}</p>
                  <div className="jb-mt-puzzle-card__acts">
                    <button type="button" className="jb-mt-clip-act jb-mt-clip-act--pos"
                      onClick={() => onPromote(clip.id, targetNodeId, 'cause_pos')}>+ 促进因</button>
                    <button type="button" className="jb-mt-clip-act jb-mt-clip-act--neg"
                      onClick={() => onPromote(clip.id, targetNodeId, 'cause_neg')}>− 阻碍因</button>
                    <antd.Dropdown trigger={['click']} menu={{ items: moreItems }}>
                      <button type="button" className="jb-mt-clip-act">更多 <antdIcons.DownOutlined /></button>
                    </antd.Dropdown>
                    <button type="button" className="jb-mt-clip-act jb-mt-clip-act--exclude"
                      onClick={() => onSetStatus(clip.id, 'excluded')}>排除伪因</button></div></div>
              );
            })}</div>)}

        <ExcludedClipsSection excludedClips={excludedClips} expanded={excludedOpen}
          onToggle={() => setExcludedOpen((v) => !v)}
          onRestore={(id) => onSetStatus(id, 'pending')} onDelete={onDeleteClip} /></div></div>
  );
}


// ======================================= 3. 三栏同屏模型树主工作台组件 =======================================

/** 小屏抽屉与常规分栏共用同一份目录或正文。 */
function ModelTreePanel(props: {
  readonly side: 'left' | 'right';
  readonly overlay: boolean;
  readonly resize: ReturnType<typeof paneResize.usePaneResize>;
  readonly onClose: () => void;
  readonly children: react.ReactNode;
}): react.JSX.Element {
  const { side, resize } = props;
  const title = side === 'left' ? '模型树目录' : '模型正文与收集拼图';
  const edge = side === 'left' ? 'right' : 'left';
  let className = side === 'left' ? 'jb-mt-left' : 'jb-mt-right';
  if (resize.isResizing) className += ' is-resizing';
  if (props.overlay) {
    return (
      <antd.Drawer open title={title} placement={side} size={resize.width} onClose={props.onClose}
        styles={{ body: { padding: 0, display: 'flex' } }}>
        <aside className={className} style={{ width: '100%' }} aria-label={title}>{props.children}</aside>
      </antd.Drawer>
    );
  }
  return (
    <aside className={className} style={{ width: resize.width, flexBasis: resize.width }} aria-label={title}>
      <div {...paneResize.buildPaneResizerProps(resize, edge, `拖动调整${title}宽度（双击恢复默认）`)} />
      {props.children}
    </aside>
  );
}


/** 渲染独立可插拔「模型树」三栏工作台。 */
export function ModelTreeView(props: ModelTreeViewProps): react.JSX.Element {
  const { message: antdMsg, modal } = antd.App.useApp();
  const [snap, setSnap] = react.useState<api.ModelTreeSnapshotResponse | undefined>(undefined);
  const [loading, setLoading] = react.useState(true);
  const [saving, setSaving] = react.useState(false);
  const [selection, setSelection] = react.useState({ treeId: '', nodeId: '' });
  const { treeId: activeTreeId, nodeId: selectedNodeId } = selection;
  const latestSelection = react.useRef(selection);
  const selectNode = (treeId: string, nodeId: string): void => {
    latestSelection.current = { treeId, nodeId };
    setSelection(latestSelection.current);
  };
  const [viewMode, setViewMode] = react.useState<'canvas' | 'outline' | 'puzzle'>('canvas');
  const [pruneAuditOn, setPruneAuditOn] = react.useState(false);
  const [leftOpen, setLeftOpen] = react.useState(true);
  const [desktopRightOpen, setDesktopRightOpen] = react.useState(true);
  const [drawerOpen, setDrawerOpen] = react.useState(false);
  const compact = paneResize.useCompactSidebar();
  const [rightTab, setRightTab] = react.useState<'note' | 'transfer'>('note');
  const [notePreview, setNotePreview] = react.useState(false);
  const [searchText, setSearchText] = react.useState('');
  const [newTreeOpen, setNewTreeOpen] = react.useState(false);
  const [newTreeTitle, setNewTreeTitle] = react.useState('');
  const [clipText, setClipText] = react.useState('');
  const [clipConcept, setClipConcept] = react.useState('');
  const [drawerExcludedOpen, setDrawerExcludedOpen] = react.useState(false);
  const [drawerDraggingClipId, setDrawerDraggingClipId] = react.useState('');
  const [puzzleTargetNodeId, setPuzzleTargetNodeId] = react.useState('');
  const [importingKb, setImportingKb] = react.useState(false);
  const [clipboard, setClipboard] = react.useState<dnd.ModelTreeClipboardPayload | undefined>(
    () => dnd.readModelTreeClipboard(),
  );
  const [sidebarDragId, setSidebarDragId] = react.useState('');
  const [sidebarDropKey, setSidebarDropKey] = react.useState('');
  const [sidebarClipDropKey, setSidebarClipDropKey] = react.useState('');
  const pageRef = react.useRef<HTMLElement>(null);
  const [pageWidth, setPageWidth] = react.useState(() => window.innerWidth);
  react.useLayoutEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    const measure = (): void => setPageWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 容器放不下目录、画布和正文的最小宽度时，正文改用抽屉，避免打开侧栏后宽度归零。
  const sideBudget = pageWidth - 360;
  const overlayRight = compact || sideBudget < 200 + 240;
  const rightOpen = overlayRight ? drawerOpen : desktopRightOpen;
  const setRightOpen = overlayRight ? setDrawerOpen : setDesktopRightOpen;
  const showLeft = compact ? props.mobileSidebarOpen : leftOpen;
  const leftResize = paneResize.usePaneResize({
    storageKey: 'jb:mt:left-width:v1', defaultWidth: 250, minWidth: 200, edge: 'right',
    getMaxWidth: () => {
      if (compact) return Math.min(500, pageWidth - 16);
      const reserved = !overlayRight && rightOpen ? 240 : 0;
      return Math.min(500, sideBudget - reserved);
    },
  });
  const rightResize = paneResize.usePaneResize({
    storageKey: 'jb:mt:right-width:v1', defaultWidth: 360, minWidth: 240, edge: 'left',
    getMaxWidth: () => {
      if (overlayRight) return Math.min(520, pageWidth - 16);
      return Math.min(520, sideBudget - (leftOpen ? leftResize.width : 0));
    },
  });

  const mounted = react.useRef(false);
  const reqSeq = react.useRef(0);
  const loadSnapshot = async (opts?: {
    readonly silent?: boolean; readonly preferTreeId?: string; readonly preferNodeId?: string;
  }): Promise<void> => {
    if (!mounted.current) return;
    const request = ++reqSeq.current;
    try {
      const next = await api.fetchModelTreeSnapshot({ silent: opts?.silent });
      if (request !== reqSeq.current) return;
      setSnap(next);
      // 闭包中的 selection 是操作发起时的选择。后续点击或按方向键后，旧回执只能刷新数据。
      const current = latestSelection.current;
      const prefer = current === selection ? opts : undefined;
      const candidateTree = prefer?.preferTreeId ?? current.treeId;
      const tree = next.trees.find((t) => t.id === candidateTree) ?? next.trees[0];
      const candidateNode = prefer?.preferNodeId ?? current.nodeId;
      const node = next.nodes.find((n) => n.treeId === tree?.id && n.id === candidateNode)
        ?? next.nodes.find((n) => n.treeId === tree?.id);
      if (tree?.id !== current.treeId || node?.id !== current.nodeId) selectNode(tree?.id ?? '', node?.id ?? '');
    } catch (err: unknown) {
      if (request !== reqSeq.current) return;
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '加载模型树失败' }));
    } finally {
      if (request === reqSeq.current) setLoading(false);
    }
  };

  react.useLayoutEffect(() => {
    mounted.current = true;
    void loadSnapshot({ silent: true });
    return () => {
      mounted.current = false;
      reqSeq.current += 1;
    };
  }, []);

  const trees = snap?.trees ?? [];
  const allNodes = react.useMemo(() => snap?.nodes ?? [], [snap?.nodes]);
  const treeNodes = react.useMemo(
    () => allNodes.filter((n) => n.treeId === activeTreeId), [allNodes, activeTreeId],
  );
  const treeClips = react.useMemo(
    () => (snap?.clips ?? []).filter((c) => c.treeId === activeTreeId), [snap?.clips, activeTreeId],
  );
  const pendingClips = react.useMemo(
    () => treeClips.filter((c) => c.status !== 'excluded'), [treeClips],
  );
  const excludedClips = react.useMemo(
    () => treeClips.filter((c) => c.status === 'excluded'), [treeClips],
  );
  const selectedNode = react.useMemo(
    () => treeNodes.find((n) => n.id === selectedNodeId) ?? treeNodes[0], [treeNodes, selectedNodeId],
  );
  const targetNodeOptions = react.useMemo(
    () => buildTargetNodeOptions(treeNodes, activeTreeId), [treeNodes, activeTreeId],
  );
  const effectivePuzzleTargetId = react.useMemo(() => {
    if (puzzleTargetNodeId && treeNodes.some((n) => n.id === puzzleTargetNodeId)) return puzzleTargetNodeId;
    return selectedNode?.id ?? treeNodes[0]?.id ?? '';
  }, [puzzleTargetNodeId, treeNodes, selectedNode?.id]);
  const cutNodeId = clipboard?.mode === 'cut' ? clipboard.sourceNodeId : '';
  const cutSubtreeIds = react.useMemo(
    () => (cutNodeId ? dnd.collectSubtreeIds(allNodes, cutNodeId) : new Set<string>()),
    [allNodes, cutNodeId],
  );

  const activeNodeId = selectedNode?.id ?? '';
  const drafts = react.useRef(new Map<string, { title: string; content: string; failed: boolean }>());
  const timers = react.useRef(new Map<string, number>());
  const writing = react.useRef(new Set<string>());
  const deleting = react.useRef(new Set<string>());
  const [, redraw] = react.useReducer((tick: number) => tick + 1, 0);
  const currentDraft = drafts.current.get(activeNodeId) ?? selectedNode;
  const draftTitle = currentDraft?.title ?? '';
  const draftContent = currentDraft?.content ?? '';

  // 各节点独立防抖；单节点只允许一个请求，回执后继续写入等待期间产生的最新快照。
  const flushNode = async (nodeId: string): Promise<void> => {
    window.clearTimeout(timers.current.get(nodeId));
    timers.current.delete(nodeId);
    const submitted = drafts.current.get(nodeId);
    if (!submitted || writing.current.has(nodeId) || deleting.current.has(nodeId)) return;
    const title = submitted.title.trim();
    if (!title) {
      submitted.failed = true;
      void antdMsg.warning('模型标题不能为空，请补充标题后重试');
      if (mounted.current) redraw();
      return;
    }
    writing.current.add(nodeId);
    if (mounted.current) redraw();
    try {
      await api.saveModelTreeNode({ id: nodeId, title, content: submitted.content });
      if (drafts.current.get(nodeId) !== submitted) return;
      drafts.current.delete(nodeId);
      // 自动保存不指定偏好节点，以免迟到的写入打断后续选择。
      if (mounted.current) {
        setSnap((prev) => {
          if (!prev) return prev;
          const nodes = prev.nodes.map((node) => {
            if (node.id !== nodeId) return node;
            return { ...node, title, content: submitted.content };
          });
          return { ...prev, nodes };
        });
        void loadSnapshot({ silent: true });
      }
    } catch (err: unknown) {
      if (drafts.current.get(nodeId) !== submitted || deleting.current.has(nodeId)) return;
      submitted.failed = true;
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '模型笔记未保存，请重试' }));
    } finally {
      writing.current.delete(nodeId);
      if (mounted.current) redraw();
      const next = drafts.current.get(nodeId);
      if (next && next !== submitted) void flushNode(nodeId);
    }
  };

  const scheduleNodeSave = (nodeId: string, title: string, content: string): void => {
    if (!nodeId) return;
    drafts.current.set(nodeId, { title, content, failed: false });
    redraw();
    window.clearTimeout(timers.current.get(nodeId));
    timers.current.set(nodeId, window.setTimeout(() => void flushNode(nodeId), 550));
  };

  react.useLayoutEffect(() => () => {
    if (activeNodeId) void flushNode(activeNodeId);
  }, [activeTreeId, activeNodeId]);

  const isSaving = saving || writing.current.size > 0;
  const failures = [...drafts.current].filter(([, draft]) => draft.failed);
  let saveLabel = '已自动落盘';
  if (failures.length > 0) saveLabel = '保存失败';
  else if (isSaving) saveLabel = '保存中…';
  else if (drafts.current.size > 0) saveLabel = '待保存';

  /** 统一执行写操作并托管 saving 态与异常提示。 */
  const runSaving = async (task: () => Promise<void>, fallback: string): Promise<void> => {
    setSaving(true);
    try { await task(); }
    catch (err: unknown) { void antdMsg.error(utils.extractErrorMessage({ err, fallback })); }
    finally { setSaving(false); }
  };

  const updateClipboard = (next: dnd.ModelTreeClipboardPayload | undefined): void => {
    setClipboard(next);
    dnd.writeModelTreeClipboard(next);
  };

  const handleAddChild = (parentId: string): Promise<void> => {
    const parent = allNodes.find((n) => n.id === parentId);
    const targetTreeId = parent?.treeId || activeTreeId;
    if (!targetTreeId) return Promise.resolve();
    return runSaving(async () => {
      if (parent?.collapsed === true) await api.saveModelTreeNode({ id: parent.id, collapsed: false });
      const created = await api.saveModelTreeNode({
        treeId: targetTreeId, parentId, nodeKind: 'model', title: '新原因', causalRole: 'cause_pos',
      });
      await loadSnapshot({ silent: true, preferTreeId: targetTreeId, preferNodeId: created.id });
    }, '新增子因失败');
  };

  const handleAddSibling = (nodeId: string): Promise<void> => {
    const cur = allNodes.find((n) => n.id === nodeId);
    if (!cur) return Promise.resolve();
    return handleAddChild(cur.parentId === cur.treeId ? cur.id : cur.parentId);
  };

  const handlePatchNode = (patch: Parameters<typeof api.saveModelTreeNode>[0]): Promise<void> =>
    runSaving(async () => {
      await api.saveModelTreeNode(patch);
      await loadSnapshot({ silent: true });
    }, '更新节点失败');

  const handleDeleteNode = (nodeId: string): Promise<void> =>
    runSaving(async () => {
      // 删除进行中暂停子树的尾写，成功才丢弃草稿，失败则恢复保存。
      const subtree = dnd.collectSubtreeIds(allNodes, nodeId);
      if (Array.from(subtree).some((id) => deleting.current.has(id))) return;
      for (const id of subtree) deleting.current.add(id);
      try {
        await api.deleteModelTreeNode({ id: nodeId });
        for (const id of subtree) {
          window.clearTimeout(timers.current.get(id));
          timers.current.delete(id);
          drafts.current.delete(id);
        }
      } finally {
        for (const id of subtree) {
          deleting.current.delete(id);
          if (drafts.current.has(id)) void flushNode(id);
        }
      }
      if (clipboard?.mode === 'cut' && subtree.has(clipboard.sourceNodeId)) updateClipboard(undefined);
      if (mounted.current) {
        setSnap((prev) => {
          if (!prev) return prev;
          return { ...prev, nodes: prev.nodes.filter((node) => !subtree.has(node.id)) };
        });
      }
      await loadSnapshot({ silent: true });
      void antdMsg.success('已修剪移除节点');
    }, '删除节点失败');

  const confirmDelete = (nodeId: string): void => {
    modal.confirm({
      title: '确定修剪删除该模型节点及其子因？', okText: '删除', cancelText: '取消', okButtonProps: { danger: true },
      onOk: () => handleDeleteNode(nodeId),
    });
  };

  const handleMoveSubtree = (nodeId: string, targetParentId: string, targetIndex?: number): Promise<void> => {
    if (!dnd.canDropSubtree(allNodes, nodeId, targetParentId)) return Promise.resolve();
    return runSaving(async () => {
      const res = await api.moveModelTreeSubtree({ nodeId, targetParentId, targetIndex });
      const nextTree = res.node.treeId || activeTreeId;
      await loadSnapshot({ silent: true, preferTreeId: nextTree, preferNodeId: res.node.id });
      if (clipboard?.mode === 'cut' && clipboard.sourceNodeId === nodeId) {
        updateClipboard({ ...clipboard, mode: 'copy', sourceNodeId: res.node.id, sourceTreeId: nextTree });
      }
      void antdMsg.success(dnd.formatSubtreeToast('已移动', res.node.title, res.movedCount));
    }, '移动子树失败');
  };

  const handleCopySubtree = (nodeId: string): void => {
    const payload = dnd.buildClipboardPayload(allNodes, nodeId, 'copy');
    if (!payload) return;
    updateClipboard(payload);
    void antdMsg.success(dnd.formatSubtreeToast('已复制', payload.subtree.title, payload.nodeCount));
  };

  const handleCutSubtree = (nodeId: string): void => {
    const target = allNodes.find((n) => n.id === nodeId);
    if (!target) return;
    if (target.parentId === target.treeId) {
      void antdMsg.warning('根节点不支持剪切，可按 Ctrl+C 复制');
      return;
    }
    const payload = dnd.buildClipboardPayload(allNodes, nodeId, 'cut');
    if (!payload) return;
    updateClipboard(payload);
    void antdMsg.info(`已剪切「${target.title}」，选中目标节点按 Ctrl+V 移动挂载，Esc 取消`);
  };

  const handleCancelCut = (): void => { if (clipboard?.mode === 'cut') updateClipboard(undefined); };

  const handlePasteSubtree = (targetParentId: string): Promise<void> => {
    const activeClip = clipboard ?? dnd.readModelTreeClipboard();
    if (!activeClip || !targetParentId) return Promise.resolve();
    if (activeClip.mode === 'cut' && dnd.collectSubtreeIds(allNodes, activeClip.sourceNodeId).has(targetParentId)) {
      void antdMsg.warning('不能将剪切节点粘贴到自身或子孙下');
      return Promise.resolve();
    }
    return runSaving(async () => {
      const res = await api.pasteModelTreeSubtree({
        targetParentId, mode: activeClip.mode,
        sourceNodeId: activeClip.sourceNodeId, subtree: activeClip.subtree,
      });
      const nextTree = res.node.treeId || activeTreeId;
      await loadSnapshot({ silent: true, preferTreeId: nextTree, preferNodeId: res.node.id });
      if (activeClip.mode === 'cut') {
        updateClipboard({ ...activeClip, mode: 'copy', sourceNodeId: res.node.id, sourceTreeId: nextTree });
        void antdMsg.success(dnd.formatSubtreeToast('已移动挂载', res.node.title, res.movedCount ?? activeClip.nodeCount));
        return;
      }
      void antdMsg.success(dnd.formatSubtreeToast('已粘贴', res.node.title, res.pastedCount ?? activeClip.nodeCount));
    }, '粘贴子树失败');
  };

  const shortcutRef = react.useRef({
    newTreeOpen, selectedNodeId: selectedNode?.id ?? '', isCut: clipboard?.mode === 'cut',
    onCopy: handleCopySubtree, onCut: handleCutSubtree,
    onPaste: handlePasteSubtree, onCancelCut: handleCancelCut,
  });
  shortcutRef.current = {
    newTreeOpen, selectedNodeId: selectedNode?.id ?? '', isCut: clipboard?.mode === 'cut',
    onCopy: handleCopySubtree, onCut: handleCutSubtree,
    onPaste: handlePasteSubtree, onCancelCut: handleCancelCut,
  };

  react.useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      const cur = shortcutRef.current;
      if (ev.isComposing || ev.defaultPrevented || cur.newTreeOpen || dnd.isModelTreeShortcutBlocked()) return;
      if (ev.key === 'Escape' && cur.isCut) { ev.preventDefault(); cur.onCancelCut(); return; }
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey) return;
      if (!cur.selectedNodeId) return;
      const lower = ev.key.toLowerCase();
      if (lower === 'c') { ev.preventDefault(); cur.onCopy(cur.selectedNodeId); }
      else if (lower === 'x') { ev.preventDefault(); cur.onCut(cur.selectedNodeId); }
      else if (lower === 'v') { ev.preventDefault(); void cur.onPaste(cur.selectedNodeId); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleExpandAll = (): Promise<void> => {
    const folded = treeNodes.filter((n) => n.collapsed);
    if (folded.length === 0) return Promise.resolve();
    return runSaving(async () => {
      await Promise.all(folded.map((n) => api.saveModelTreeNode({ id: n.id, collapsed: false })));
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId });
    }, '展开节点失败');
  };

  const handleCreateTree = (): Promise<void> => {
    const title = newTreeTitle.trim();
    if (!title) return Promise.resolve();
    return runSaving(async () => {
      const created = await api.saveModelTreeNode({ nodeKind: 'tree', title });
      setNewTreeTitle('');
      setNewTreeOpen(false);
      await loadSnapshot({ silent: true, preferTreeId: created.id });
      void antdMsg.success(`已新建模型树「${title}」`);
    }, '新建模型树失败');
  };

  const handleImportFromKb = async (): Promise<void> => {
    setImportingKb(true);
    try {
      const res = await api.importKbToModelTree({ maxNodes: 40 });
      await loadSnapshot({ silent: true, preferTreeId: res.tree.id });
      void antdMsg.success(`已只读导入 ${String(res.importedCount)} 个知识节点为独立模型树，原知识库零改动`);
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '从知识库导入失败' }));
    } finally { setImportingKb(false); }
  };

  const addClipToTree = async (input: {
    readonly concept: string; readonly text: string;
    readonly source?: string; readonly suggestedRole?: api.ModelTreeCausalRole;
  }): Promise<boolean> => {
    const text = input.text.trim();
    if (!text || !activeTreeId) return false;
    let saved = false;
    await runSaving(async () => {
      await api.addModelTreeClip({
        treeId: activeTreeId, text,
        concept: input.concept.trim() || undefined,
        source: input.source?.trim() || undefined,
        suggestedRole: input.suggestedRole,
      });
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId });
      saved = true;
    }, '添加收集拼图失败');
    return saved;
  };

  const handleDrawerAddClip = (): Promise<void> => addClipToTree({
    concept: clipConcept, text: clipText,
  }).then((ok) => {
    if (!ok) return;
    setClipText('');
    setClipConcept('');
  });

  const handlePromoteClip = (
    clipId: string, parentId: string, causalRole: api.ModelTreeCausalRole = 'cause_pos',
  ): Promise<void> => {
    if (!parentId) { void antdMsg.warning('请先选中一个挂载目标节点'); return Promise.resolve(); }
    const targetNode = allNodes.find((n) => n.id === parentId);
    const targetTitle = targetNode?.title ?? '目标节点';
    return runSaving(async () => {
      if (targetNode?.collapsed === true) await api.saveModelTreeNode({ id: targetNode.id, collapsed: false });
      const created = await api.promoteModelTreeClip({ clipId, parentId, causalRole });
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId || parentId });
      void antdMsg.success(`已提炼「${created.title}」挂入「${targetTitle}」`);
    }, '提炼入树失败');
  };

  const handleSetClipStatus = (clipId: string, status: 'pending' | 'excluded'): Promise<void> =>
    runSaving(async () => {
      await api.patchModelTreeClip({ id: clipId, status });
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId });
      void antdMsg.success(status === 'excluded' ? '已标记为伪因并移至底部折叠区' : '已恢复至待整理拼图');
    }, status === 'excluded' ? '排除伪因失败' : '恢复拼图失败');

  const handleDeleteClip = (clipId: string): Promise<void> =>
    runSaving(async () => {
      await api.deleteModelTreeClip({ id: clipId });
      await loadSnapshot({ silent: true, preferTreeId: activeTreeId, preferNodeId: selectedNodeId });
      void antdMsg.success('已彻底删除拼图');
    }, '删除拼图失败');

  const handleDropClip = (
    clipId: string, targetNodeId: string, suggestedRole?: api.ModelTreeCausalRole,
  ): void => {
    void handlePromoteClip(clipId, targetNodeId, suggestedRole ?? 'cause_pos');
  };

  const canSidebarDrop = (srcId: string, targetId: string): boolean => dnd.canDropSubtree(allNodes, srcId, targetId);

  const childrenByParent = react.useMemo(() => dnd.buildChildrenIndex(treeNodes), [treeNodes]);
  const kw = searchText.trim().toLowerCase();
  const renderSidebarModels = (treeId: string, parentId: string, depth: number): react.JSX.Element[] => {
    const list = childrenByParent.get(parentId) ?? [];
    const out: react.JSX.Element[] = [];
    for (const item of list) {
      const kids = renderSidebarModels(treeId, item.id, depth + 1);
      if (kw && !item.title.toLowerCase().includes(kw) && kids.length === 0) continue;
      const isRoot = item.parentId === treeId;
      const menuItems = dnd.buildNodeContextMenuItems({
        nodeId: item.id, isRoot, hasClipboard: clipboard !== undefined,
        onAddChild: (pid) => void handleAddChild(pid), onAddSibling: (nid) => void handleAddSibling(nid),
        onCopySubtree: handleCopySubtree, onCutSubtree: handleCutSubtree,
        onPasteSubtree: (pid) => void handlePasteSubtree(pid), onDeleteNode: confirmDelete,
      });
      out.push(
        <div key={item.id}>
          <antd.Dropdown trigger={['contextMenu']} menu={{ items: menuItems }}>
            <button type="button" className="jb-mt-tree-row" draggable={!isRoot}
              data-active={item.id === selectedNode?.id} data-cut={cutSubtreeIds.has(item.id)}
              data-dragging-source={sidebarDragId === item.id} data-drop-target={sidebarDropKey === item.id}
              data-clip-drop-target={sidebarClipDropKey === item.id ? 'true' : undefined}
              style={{ paddingLeft: `${String(18 + depth * 14)}px` }}
              onClick={() => {
                selectNode(treeId, item.id);
                setPuzzleTargetNodeId(item.id);
                props.onCloseMobileSidebar();
              }}
              onContextMenu={() => { selectNode(treeId, item.id); }}
              onDragStart={(ev) => {
                if (isRoot) { ev.preventDefault(); return; }
                ev.dataTransfer.setData(dnd.DND_MIME_TYPE, item.id);
                ev.dataTransfer.setData('text/plain', item.title);
                ev.dataTransfer.effectAllowed = 'move';
                setSidebarDragId(item.id);
              }}
              onDragOver={(ev) => {
                if (dnd.hasClipDragType(ev.dataTransfer)) {
                  ev.preventDefault();
                  ev.dataTransfer.dropEffect = 'copy';
                  if (sidebarClipDropKey !== item.id) setSidebarClipDropKey(item.id);
                  return;
                }
                if (!canSidebarDrop(sidebarDragId, item.id)) return;
                ev.preventDefault();
                ev.dataTransfer.dropEffect = 'move';
                if (sidebarDropKey !== item.id) setSidebarDropKey(item.id);
              }}
              onDragLeave={(ev) => {
                if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
                if (sidebarDropKey === item.id) setSidebarDropKey('');
                if (sidebarClipDropKey === item.id) setSidebarClipDropKey('');
              }}
              onDragEnd={() => { setSidebarDragId(''); setSidebarDropKey(''); setSidebarClipDropKey(''); }}
              onDrop={(ev) => {
                ev.preventDefault();
                const clipPayload = dnd.readClipDragFromDataTransfer(ev.dataTransfer);
                if (clipPayload) {
                  setSidebarDragId('');
                  setSidebarDropKey('');
                  setSidebarClipDropKey('');
                  handleDropClip(clipPayload.clipId, item.id, clipPayload.suggestedRole);
                  return;
                }
                const src = ev.dataTransfer.getData(dnd.DND_MIME_TYPE) || sidebarDragId;
                setSidebarDragId('');
                setSidebarDropKey('');
                setSidebarClipDropKey('');
                if (canSidebarDrop(src, item.id)) void handleMoveSubtree(src, item.id);
              }}>
              <span className={`jb-mt-tree-dot jb-mt-tree-dot--${item.causalRole}`} aria-hidden="true" />
              <span className="jb-mt-tree-row__text">{item.title}</span></button></antd.Dropdown>
          {kids}</div>,
      );
    }
    return out;
  };

  const stats = snap?.stats ?? { treeCount: 0, modelCount: 0, verifiedCount: 0, gapCount: 0, clipCount: 0 };
  const transferBtnType = rightOpen && rightTab === 'transfer' ? 'primary' : 'default';

  return (
    <main ref={pageRef} className="jb-mt-page" aria-label="模型树因果工作台">
      {showLeft && (
        <ModelTreePanel side="left" overlay={compact} resize={leftResize} onClose={props.onCloseMobileSidebar}>
          <div className="jb-mt-stats">
            <div className="jb-mt-stat"><strong>{String(stats.treeCount)}</strong><span>模型树</span></div>
            <div className="jb-mt-stat"><strong>{String(stats.modelCount)}</strong><span>模型</span></div>
            <div className="jb-mt-stat"><strong>{String(stats.verifiedCount)}</strong><span>已证真</span></div></div>
          <div className="jb-mt-left__head">
            <span className="jb-mt-left__label">我的模型树</span>
            <div className="jb-mt-left__acts">
              <antd.Tooltip title="新建模型树">
                <button type="button" className="jb-mt-icon-btn" aria-label="新建模型树"
                  onClick={() => setNewTreeOpen(true)}><antdIcons.PlusCircleOutlined /></button></antd.Tooltip>
              <antd.Tooltip title="从现有知识库只读复制导入预览（零修改原库）">
                <button type="button" className="jb-mt-icon-btn" aria-label="从知识库导入"
                  disabled={importingKb} onClick={() => void handleImportFromKb()}>
                  <antdIcons.ImportOutlined spin={importingKb} /></button></antd.Tooltip></div></div>
          <div className="jb-mt-left__search">
            <antdIcons.SearchOutlined className="jb-mt-left__search-icon" />
            <input type="text" className="jb-mt-left__search-input" value={searchText}
              placeholder="筛选模型节点..." onChange={(ev) => setSearchText(ev.target.value)} /></div>
          <div className="jb-mt-left__list">
            {trees.map((tree) => {
              const isCurTree = tree.id === activeTreeId;
              const rootModel = allNodes.find((n) => n.treeId === tree.id && n.parentId === tree.id);
              const treeDropTargetId = rootModel?.id ?? tree.id;
              const treeDropKey = `tree:${tree.id}`;
              return (
                <div key={tree.id} className="jb-mt-tree-group">
                  <button type="button" className="jb-mt-tree-root" data-active={isCurTree}
                    data-drop-target={sidebarDropKey === treeDropKey}
                    data-clip-drop-target={sidebarClipDropKey === treeDropKey ? 'true' : undefined}
                    onClick={() => {
                      const first = allNodes.find((n) => n.treeId === tree.id);
                      selectNode(tree.id, first?.id ?? '');
                      setPuzzleTargetNodeId(first?.id ?? '');
                    }}
                    onDragOver={(ev) => {
                      if (dnd.hasClipDragType(ev.dataTransfer)) {
                        ev.preventDefault();
                        ev.dataTransfer.dropEffect = 'copy';
                        if (sidebarClipDropKey !== treeDropKey) setSidebarClipDropKey(treeDropKey);
                        return;
                      }
                      if (!canSidebarDrop(sidebarDragId, treeDropTargetId)) return;
                      ev.preventDefault();
                      ev.dataTransfer.dropEffect = 'move';
                      if (sidebarDropKey !== treeDropKey) setSidebarDropKey(treeDropKey);
                    }}
                    onDragLeave={(ev) => {
                      if (ev.relatedTarget instanceof Node && ev.currentTarget.contains(ev.relatedTarget)) return;
                      if (sidebarDropKey === treeDropKey) setSidebarDropKey('');
                      if (sidebarClipDropKey === treeDropKey) setSidebarClipDropKey('');
                    }}
                    onDrop={(ev) => {
                      ev.preventDefault();
                      const clipPayload = dnd.readClipDragFromDataTransfer(ev.dataTransfer);
                      if (clipPayload) {
                        setSidebarDragId('');
                        setSidebarDropKey('');
                        setSidebarClipDropKey('');
                        handleDropClip(clipPayload.clipId, treeDropTargetId, clipPayload.suggestedRole);
                        return;
                      }
                      const src = ev.dataTransfer.getData(dnd.DND_MIME_TYPE) || sidebarDragId;
                      setSidebarDragId('');
                      setSidebarDropKey('');
                      setSidebarClipDropKey('');
                      if (canSidebarDrop(src, treeDropTargetId)) void handleMoveSubtree(src, treeDropTargetId);
                    }}>
                    <antdIcons.ApartmentOutlined className="jb-mt-tree-root__icon" />
                    <span className="jb-mt-tree-row__text">{tree.title}</span></button>
                  {isCurTree && <div className="jb-mt-tree-children">
                    {renderSidebarModels(tree.id, tree.id, 0)}</div>}</div>
              );
            })}</div>
          <div className="jb-mt-left__foot">独立插件预览 · 零侵入原知识库</div>
        </ModelTreePanel>)}
      <section className="jb-mt-center" aria-label="因果思维画布主舞台">
        {!compact && (
          <button type="button" className="jb-mt-edge-toggle jb-mt-edge-toggle--left"
            title={leftOpen ? '收起左侧树目录' : '展开左侧树目录'} onClick={() => setLeftOpen((v) => !v)} />)}
        <button type="button" className="jb-mt-edge-toggle jb-mt-edge-toggle--right"
          title={rightOpen ? '收起右侧文档区' : '展开右侧文档区'} onClick={() => setRightOpen((v) => !v)} />
        <header className="jb-mt-topbar">
          <div className="jb-mt-topbar__left">
            <div className="jb-mt-mode-switch" role="tablist" aria-label="画布、大纲与收集拼图切换">
              <button type="button" className="jb-mt-mode-btn" data-active={viewMode === 'canvas'}
                title="因果思维树画布" onClick={() => setViewMode('canvas')}><antdIcons.BranchesOutlined /></button>
              <button type="button" className="jb-mt-mode-btn" data-active={viewMode === 'outline'}
                title="结构大纲视图" onClick={() => setViewMode('outline')}><antdIcons.FileTextOutlined /></button>
              <button type="button" className="jb-mt-mode-btn" data-active={viewMode === 'puzzle'}
                title="收集拼图整理墙（筛选线索、排除伪因、拖拽或一键挂入因果树）"
                onClick={() => setViewMode('puzzle')}><antdIcons.AppstoreOutlined /></button></div>
            <span className="jb-mt-sync-state" data-saving={isSaving}>
              <span className="jb-mt-sync-bars" aria-hidden="true"><i /><i /><i /><i /></span>
              {saveLabel}</span>
            {failures.length > 0 && (
              <button type="button" className="jb-mt-mode-btn"
                onClick={() => failures.forEach(([nodeId]) => void flushNode(nodeId))}>重试保存</button>)}
            {clipboard?.mode === 'cut' && (
              <span className="jb-mt-cut-pill" title="选中目标节点按 Ctrl+V 移动挂载，按 Esc 取消">
                <span className="jb-mt-cut-pill__text">
                  ✂ 已剪切「{clipboard.subtree.title}」· 选中目标按 Ctrl+V · Esc 取消</span>
                <button type="button" className="jb-mt-cut-pill__close" aria-label="取消剪切"
                  onClick={handleCancelCut}><antdIcons.CloseOutlined /></button></span>)}</div>
          <div className="jb-mt-topbar__right">
            <span className="jb-mt-kbd-hint">
              拖拽移动子树 · Ctrl+C/X/V 复制剪切粘贴 · Ctrl+Enter 子因 · Enter 同级 · Space 折叠</span>
            <antd.Button size="small" type={pruneAuditOn ? 'primary' : 'default'}
              icon={<antdIcons.ScissorOutlined />} onClick={() => setPruneAuditOn((v) => !v)}>
              修剪巡检{stats.gapCount > 0 ? ` (${String(stats.gapCount)}?)` : ''}</antd.Button>
            <antd.Button size="small" type={transferBtnType} icon={<antdIcons.InboxOutlined />}
              onClick={() => {
                setRightOpen(true);
                setRightTab(rightOpen && rightTab === 'transfer' ? 'note' : 'transfer');
              }}>收集拼图 ({String(pendingClips.length)})</antd.Button></div></header>
        {loading && <div className="jb-mt-loading"><antd.Spin /></div>}
        {!loading && viewMode === 'puzzle' && (
          <ModelTreePuzzleWall
            pendingClips={pendingClips} excludedClips={excludedClips}
            targetNodeOptions={targetNodeOptions} targetNodeId={effectivePuzzleTargetId}
            onChangeTargetNodeId={setPuzzleTargetNodeId}
            onPromote={(cid, pid, role) => void handlePromoteClip(cid, pid, role)}
            onSetStatus={(cid, st) => void handleSetClipStatus(cid, st)}
            onDeleteClip={(cid) => void handleDeleteClip(cid)}
            onAddClip={addClipToTree}
            onNotify={(kind, text) => {
              if (kind === 'success') void antdMsg.success(text);
              else void antdMsg.info(text);
            }} />)}
        {!loading && viewMode !== 'puzzle' && (
          <canvasMod.ModelTreeCanvas
            nodes={treeNodes} activeTreeId={activeTreeId} selectedNodeId={selectedNode?.id ?? ''}
            viewMode={viewMode} pruneAuditOn={pruneAuditOn} cutSubtreeIds={cutSubtreeIds}
            hasClipboard={clipboard !== undefined} onSelectNode={(id) => selectNode(activeTreeId, id)}
            onAddChild={(pid) => void handleAddChild(pid)} onAddSibling={(nid) => void handleAddSibling(nid)}
            onToggleCollapse={(nid, collapsed) => void handlePatchNode({ id: nid, collapsed })}
            onRenameNode={(id, title) => {
              const content = drafts.current.get(id)?.content ?? treeNodes.find((n) => n.id === id)?.content;
              if (content === undefined) return;
              scheduleNodeSave(id, title, content);
              void flushNode(id);
            }}
            onDeleteNode={confirmDelete} onExpandAll={() => void handleExpandAll()}
            onMoveSubtree={(nid, pid, idx) => void handleMoveSubtree(nid, pid, idx)}
            onCopySubtree={handleCopySubtree} onCutSubtree={handleCutSubtree}
            onPasteSubtree={(pid) => void handlePasteSubtree(pid)}
            onDropClip={handleDropClip} />)}</section>
      {rightOpen && (
        <ModelTreePanel side="right" overlay={overlayRight} resize={rightResize} onClose={() => setRightOpen(false)}>
          <div className="jb-mt-right__head">
            <antd.Segmented size="small" value={rightTab} options={[
              { value: 'note', label: '模型正文' }, { value: 'transfer', label: `收集拼图 (${String(pendingClips.length)})` },
            ]} onChange={(val) => setRightTab(val === 'transfer' ? 'transfer' : 'note')} />
            {rightTab === 'note' && selectedNode && (
              <div className="jb-mt-right__acts">
                <antd.Tooltip title={notePreview ? '切回编辑模式' : 'Markdown 渲染预览'}>
                  <button type="button" className="jb-mt-icon-btn" aria-label="预览切换"
                    onClick={() => setNotePreview((v) => !v)}>
                    {notePreview ? <antdIcons.EditOutlined /> : <antdIcons.EyeOutlined />}
                  </button></antd.Tooltip>
                {selectedNode.parentId !== activeTreeId && (
                  <button type="button" className="jb-mt-icon-btn jb-mt-icon-btn--danger" aria-label="删除节点"
                    onClick={() => confirmDelete(selectedNode.id)}><antdIcons.DeleteOutlined /></button>)}</div>)}</div>
          {rightTab === 'note' && selectedNode && (
            <div className="jb-mt-editor">
              <div className="jb-mt-editor__meta">
                <antd.Select size="small" value={selectedNode.causalRole} options={[...CAUSAL_ROLE_OPTIONS]}
                  onChange={(val) => void handlePatchNode({ id: selectedNode.id, causalRole: val })} />
                <antd.Select size="small" value={selectedNode.truthState} options={[...TRUTH_STATE_OPTIONS]}
                  onChange={(val) => void handlePatchNode({ id: selectedNode.id, truthState: val })} />
                <antd.Button size="small" type="text" icon={<antdIcons.PlusOutlined />}
                  onClick={() => {
                    const next = `${draftContent}${STOCK_CASE_TEMPLATE}`;
                    scheduleNodeSave(selectedNode.id, draftTitle, next);
                  }}>追加存量</antd.Button></div>
              <input type="text" className="jb-mt-editor__title" value={draftTitle} placeholder="新建模型"
                onChange={(ev) => {
                  scheduleNodeSave(selectedNode.id, ev.target.value, draftContent);
                }} />
              {notePreview && (
                <div className="jb-mt-editor__preview">
                  <markdownBody.MarkdownBody
                    markdownText={draftContent || '_暂无正文，点击右上角切换编辑输入因果推导与存量案例_'} /></div>)}
              {!notePreview && (
                <textarea className="jb-mt-editor__body" value={draftContent}
                  placeholder="输入因果推导、第一性原理证明与编号存量案例（支持 Markdown，输入即自动落盘）..."
                  onChange={(ev) => {
                    scheduleNodeSave(selectedNode.id, draftTitle, ev.target.value);
                  }} />)}</div>)}
          {rightTab === 'transfer' && (
            <div className="jb-mt-transfer">
              <p className="jb-mt-transfer__hint">
                外部线索与碎片金句先落入「收集拼图」，可拖拽卡片到画布/目录树节点，或快捷提炼挂入当前节点
                （<strong>{selectedNode?.title || '未选中'}</strong>）下。</p>
              <div className="jb-mt-transfer__form">
                <antd.Input size="small" value={clipConcept} placeholder="概念短标（如：社会认同 / 决策摩擦）"
                  onChange={(ev) => setClipConcept(ev.target.value)} />
                <antd.Input.TextArea rows={3} value={clipText} placeholder="粘贴公众号金句、实战复盘或一句话灵感..."
                  onChange={(ev) => setClipText(ev.target.value)} />
                <antd.Button type="primary" size="small" icon={<antdIcons.PlusOutlined />}
                  disabled={!clipText.trim()} onClick={() => void handleDrawerAddClip()}>存入拼图</antd.Button></div>
              <div className="jb-mt-transfer__list">
                {pendingClips.length === 0 && <div className="jb-mt-empty">收集拼图暂无待整理线索</div>}
                {pendingClips.map((clip) => (
                  <div key={clip.id} className="jb-mt-clip" draggable
                    data-dragging={drawerDraggingClipId === clip.id ? 'true' : undefined}
                    onDragStart={(ev) => { setClipDragData(ev, clip); setDrawerDraggingClipId(clip.id); }}
                    onDragEnd={() => setDrawerDraggingClipId('')}>
                    <div className="jb-mt-clip__head">
                      <span className="jb-mt-clip__concept">{clip.concept || '未命名拼图'}</span>
                      <ClipBadgeCluster clip={clip} /></div>
                    <p className="jb-mt-clip__text">{clip.text}</p>
                    <div className="jb-mt-clip__acts">
                      <button type="button" className="jb-mt-clip-act jb-mt-clip-act--pos"
                        onClick={() => void handlePromoteClip(clip.id, selectedNode?.id ?? '', 'cause_pos')}>
                        + 促进</button>
                      <button type="button" className="jb-mt-clip-act jb-mt-clip-act--neg"
                        onClick={() => void handlePromoteClip(clip.id, selectedNode?.id ?? '', 'cause_neg')}>
                        − 阻碍</button>
                      <button type="button" className="jb-mt-clip-act jb-mt-clip-act--exclude"
                        onClick={() => void handleSetClipStatus(clip.id, 'excluded')}>排除伪因</button></div></div>
                ))}</div>
              <ExcludedClipsSection compact excludedClips={excludedClips} expanded={drawerExcludedOpen}
                onToggle={() => setDrawerExcludedOpen((v) => !v)}
                onRestore={(id) => void handleSetClipStatus(id, 'pending')}
                onDelete={(id) => void handleDeleteClip(id)} /></div>)}
        </ModelTreePanel>)}
      <antd.Modal open={newTreeOpen} title="新建一棵模型树" okText="创建" cancelText="取消"
        onOk={() => void handleCreateTree()} onCancel={() => setNewTreeOpen(false)}>
        <antd.Input autoFocus value={newTreeTitle} placeholder="输入模型树主题（例如：短视频爆款选题树 / 商业成交树）"
          onChange={(ev) => setNewTreeTitle(ev.target.value)}
          onPressEnter={(ev) => { if (!ev.nativeEvent.isComposing) void handleCreateTree(); }} /></antd.Modal>
    </main>
  );
}
