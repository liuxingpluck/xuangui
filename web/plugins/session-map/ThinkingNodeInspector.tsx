/**
 * 积木 AI 思考网与知识节点右侧全尺寸 Markdown 检查编辑面板（ThinkingNodeInspector）：
 * 1. 默认宽度 540px（400~min(860, 56vw) 可拖拽调宽），以 Markdown 交接正文为绝对主角；
 * 2. 紧凑双行顶栏提供节点类别下拉、行内标题直改、保存状态微提示、删除关闭与 #标签 增删；
 * 3. 主体区按 activeNode.id 隔离撤销栈嵌入 RichTextEditor（1.2s 自动保存 + 失焦保存 + Ctrl+Enter 立即保存）；
 * 4. 支持未建档虚拟工具检查与一键转存，并将双链关联、本轮命中备注与历史版本收拢至底部默认折叠次级栏。
 */
import * as I from '@ant-design/icons';
import { Alert, App, Button, Input, InputNumber, Popconfirm, Select, Tag } from 'antd';
import { useEffect, useRef, useState, type JSX } from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import { useDocAutosave } from '../../shared/AutosaveDocHook.ts';
import { buildPaneResizerProps, usePaneResize } from '../../shared/PaneResizeHook.ts';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as utils from '../../utils/CommonUtils.ts';


// ======================================= 1. 面板常量、状态查表与属性契约 =======================================

const CFG = {
  storageKey: 'jb:layout:thinking-inspector-width', defaultW: 540, minW: 400, maxW: 860, maxVw: 0.56,
} as const;
type FooterTab = '' | 'links' | 'checks' | 'revisions';
type RegisterCheckStatus = 'used' | 'traversed' | 'followed' | 'waived';
interface LabelColorMeta { readonly label: string; readonly color: string; }

const NODE_TYPE_META: Readonly<Record<mapTypes.ThinkingNodeType, LabelColorMeta>> = {
  knowledge: { label: '知识沉淀', color: 'cyan' }, constraint: { label: '强行约束', color: 'warning' },
  tool: { label: '工具档案', color: 'orange' }, topic: { label: '核心主题', color: 'geekblue' },
  execution: { label: '执行经验', color: 'green' },
};
const NODE_TYPE_OPTIONS = Object.entries(NODE_TYPE_META).map(([value, meta]) => ({
  value: value as mapTypes.ThinkingNodeType, label: meta.label,
}));
const CHECK_STATUS_META: Readonly<Record<mapTypes.ThinkingCheckStatus, LabelColorMeta>> = {
  used: { label: '已使用 / 调用', color: 'success' }, traversed: { label: '读过未用', color: 'default' },
  followed: { label: '已遵循约束', color: 'cyan' }, waived: { label: '说明豁免', color: 'warning' },
  pending: { label: '待确认', color: 'processing' },
};
const CHECK_FORM_STATUS_OPTIONS: { value: RegisterCheckStatus; label: string }[] = [
  { value: 'used', label: '已使用 / 启发 (used)' }, { value: 'traversed', label: '读过未用 (traversed)' },
  { value: 'followed', label: '已遵循 (followed)' }, { value: 'waived', label: '说明豁免 (waived)' },
];
const INIT_CHECK_FORM: { open: boolean; status: RegisterCheckStatus; order: number; note: string } = {
  open: false, status: 'used', order: 1, note: '',
};

export interface ThinkingNodeInspectorProps {
  readonly botId: string; readonly node: mapTypes.ThinkingNodeItem | undefined;
  readonly virtualTool: types.ToolCatalogEntry | undefined; readonly activeSessionId: string;
  readonly allThinkingNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  readonly sessionNodes: readonly mapTypes.SessionMapNode[]; readonly locateLabel?: string;
  readonly onClose: () => void; readonly onSelectDot: (input: { readonly nodeId: string }) => void;
  readonly onSelectSession: (input: { readonly sessionId: string }) => void;
  readonly onLocateChat: (input: { readonly sessionId: string }) => void; readonly onGraphMutated: () => void;
}


// ======================================= 2. 工具调用明细筛选与内嵌子区块 =======================================

function filterAndSortToolChecks(
  allChecks: readonly mapTypes.ThinkingCheckItem[], sid: string, nodeId: string, toolName: string,
): readonly mapTypes.ThinkingCheckItem[] {
  const cleanTool = toolName.trim();
  const virtualId = `vtool::${cleanTool}`;
  return allChecks
    .filter((chk) => {
      if (sid.length > 0 && chk.sessionId !== sid) return false;
      if (chk.nodeId === nodeId) return true;
      return cleanTool.length > 0 && (chk.nodeId === virtualId || chk.nodeId === cleanTool);
    })
    .sort((a, b) => {
      const aOrd = a.orderIndex > 0 ? a.orderIndex : Number.MAX_SAFE_INTEGER;
      const bOrd = b.orderIndex > 0 ? b.orderIndex : Number.MAX_SAFE_INTEGER;
      return aOrd !== bOrd ? aOrd - bOrd : a.createdAt - b.createdAt;
    });
}

function ToolInvocationSection(props: {
  readonly checks: readonly mapTypes.ThinkingCheckItem[]; readonly activeSessionId: string;
  readonly linkedInSession: boolean; readonly compact?: boolean;
}): JSX.Element {
  const cls = props.compact === true ? 'jb-tg-tool-banner' : 'jb-smap-inspector__block';
  return (
    <section className={cls} aria-label="本轮工具调用详情">
      <div className="jb-smap-inspector__label"><span>本轮工具调用明细（{String(props.checks.length)}）</span></div>
      {props.checks.length === 0 && (
        <div className="jb-smap-inspector__muted">
          {props.activeSessionId.length === 0 && '请先在左侧选定会话以查看该工具的具体调用步骤'}
          {props.activeSessionId.length > 0 && props.linkedInSession
            && '该工具已关联当前会话，暂无显式调用步骤备注，可在底部命中备注中补充说明'}
          {props.activeSessionId.length > 0 && !props.linkedInSession && '当前会话暂无该工具调用登记'}</div>)}
      {props.checks.length > 0 && (
        <div className="jb-tg-inspector__checks">
          {props.checks.map((chk, idx) => {
            const stMeta = CHECK_STATUS_META[chk.status];
            let stepNum = `第 ${String(idx + 1)} 次`;
            if (chk.orderIndex > 0) stepNum = `第 ${String(chk.orderIndex)} 步`;
            return (
              <div key={chk.id} className="jb-tg-tool-invocation" data-status={chk.status}>
                <div className="jb-tg-tool-invocation__head">
                  <span className="jb-kb-order-tag">{stepNum}</span>
                  <Tag color={stMeta.color} className="jb-tag-tight">{stMeta.label}</Tag>
                  {chk.usageKind.length > 0 && <Tag className="jb-tag-tight">{chk.usageKind}</Tag>}
                  <span className="jb-tg-tool-invocation__meta">
                    {chk.actor} · {utils.formatClockTime({ timestampMs: chk.createdAt })}</span></div>
                <div className="jb-tg-tool-invocation__note">{chk.note.trim() || '（未附带参数或调用意图说明）'}</div></div>
            );
          })}</div>)}</section>
  );
}


// ======================================= 3. 思考网节点右侧检查编辑主面板 =======================================

/** 渲染思考网右侧以 Markdown 交接正文为主角的全尺寸编辑与演进检查面板。 */
export function ThinkingNodeInspector(props: ThinkingNodeInspectorProps): JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const { node, virtualTool, activeSessionId, allThinkingNodes, allChecks, sessionNodes } = props;
  let activeId = '';
  if (node !== undefined) activeId = node.id;
  else if (virtualTool !== undefined) activeId = `vtool::${virtualTool.name}`;

  const currentId = useRef(activeId);
  currentId.current = activeId;
  const asideRef = useRef<HTMLElement | null>(null);
  const resize = usePaneResize({
    storageKey: CFG.storageKey, defaultWidth: CFG.defaultW, minWidth: CFG.minW,
    getMaxWidth: () => Math.min(CFG.maxW, Math.floor(window.innerWidth * CFG.maxVw)), edge: 'left',
  });
  const [mutatingMeta, setMutatingMeta] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [activeTab, setActiveTab] = useState<FooterTab>('');
  const [checkForm, setCheckForm] = useState(INIT_CHECK_FORM);
  const onMutatedRef = useRef(props.onGraphMutated);
  onMutatedRef.current = props.onGraphMutated;

  const doc = useDocAutosave({
    docId: activeId, enabled: node !== undefined, title: node?.title ?? '', body: node?.summary ?? '',
    meta: { botId: node?.botId ?? '', sessionId: activeSessionId },
    bodyOkMsg: '已保存知识正文', bodyErrMsg: '保存知识正文失败',
    titleOkMsg: '已更新节点标题', titleErrMsg: '更新节点标题失败',
    onSaveBody: async (id, summary, m, confirmedTitle) => {
      await apiClient.upsertThinkingNode({
        id, botId: m.botId, title: confirmedTitle, summary, actor: 'human/manual', sessionId: m.sessionId,
      });
      onMutatedRef.current();
    },
    onSaveTitle: async (id, title, m) => {
      await apiClient.upsertThinkingNode({ id, botId: m.botId, title, actor: 'human/manual', sessionId: m.sessionId });
      onMutatedRef.current();
    },
  });

  const mutationLocks = useRef(new Set<(busy: boolean) => void>());
  const runMutate = async (
    busy: boolean, setBusy: (v: boolean) => void, errMsg: string, okMsg: string, fn: () => Promise<void>,
  ): Promise<void> => {
    if (busy || mutationLocks.current.has(setBusy)) return;
    mutationLocks.current.add(setBusy);
    setBusy(true);
    try {
      await fn();
      if (okMsg.length > 0) void antdMsg.success(okMsg);
      onMutatedRef.current();
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: errMsg }));
    } finally {
      mutationLocks.current.delete(setBusy);
      if (doc.mountedRef.current) setBusy(false);
    }
  };
  const upsertManual = (payload: Omit<apiClient.UpsertThinkingNodePayload, 'actor' | 'sessionId'>) =>
    apiClient.upsertThinkingNode({ ...payload, actor: 'human/manual', sessionId: activeSessionId });

  useEffect(() => {
    const parentEl = asideRef.current?.parentElement ?? null;
    if (activeId.length === 0 || parentEl === null) return undefined;
    parentEl.style.setProperty('--jb-smap-inspector-w', `${String(resize.width)}px`);
    return () => { parentEl.style.removeProperty('--jb-smap-inspector-w'); };
  }, [activeId, resize.width]);
  useEffect(() => { setActiveTab(''); }, [activeId]);
  useEffect(() => { setCheckForm((prev) => ({ ...prev, open: false, note: '' })); }, [activeSessionId]);

  const handlePromoteVirtualTool = (): Promise<void> => {
    if (virtualTool === undefined || props.botId.length === 0) return Promise.resolve();
    return runMutate(submitting, setSubmitting, '转存工具节点失败', '已转存为正式工具知识节点', async () => {
      const created = await upsertManual({
        botId: props.botId, nodeType: 'tool', toolName: virtualTool.name,
        title: virtualTool.name.trim().slice(0, 20), summary: virtualTool.description.trim(),
        tags: utils.normalizeTagList({ raw: ['工具', virtualTool.owner] }),
      });
      if (created.node.id.length > 0) props.onSelectDot({ nodeId: created.node.id });
    });
  };
  const handleUpdateField = (patch: {
    readonly nodeType?: mapTypes.ThinkingNodeType; readonly mandatory?: boolean; readonly tags?: readonly string[];
  }): Promise<void> => {
    if (node === undefined) return Promise.resolve();
    return runMutate(mutatingMeta, setMutatingMeta, '保存属性修改失败', '', async () => {
      await upsertManual({
        id: node.id, botId: node.botId, title: node.title, nodeType: patch.nodeType,
        mandatory: patch.mandatory, tags: patch.tags, toolName: node.toolName,
      });
    });
  };
  const handleDeleteNode = (): Promise<void> => {
    if (node === undefined) return Promise.resolve();
    return runMutate(mutatingMeta, setMutatingMeta, '删除节点失败', '已删除该知识节点', async () => {
      doc.markDeleted(node.id);
      try {
        await apiClient.deleteThinkingNode({ nodeId: node.id });
        if (currentId.current === node.id) props.onSelectDot({ nodeId: '' });
      }
      catch (err: unknown) { doc.clearDeleted(node.id); throw err; }
    });
  };
  const handleSubmitCheck = (): Promise<void> => {
    if (node === undefined) return Promise.resolve();
    const cleanNote = checkForm.note.trim();
    if (activeSessionId.length === 0) { void antdMsg.warning('请先在左侧对话树选定会话后再登记'); return Promise.resolve(); }
    if (cleanNote.length === 0) { void antdMsg.warning('必须填写用法启发或读过弃用原因'); return Promise.resolve(); }
    return runMutate(submitting, setSubmitting, '登记命中备注失败', '已登记本会话命中用法备注', async () => {
      await apiClient.registerThinkingCheck({
        botId: node.botId, nodeId: node.id, sessionId: activeSessionId, actor: 'human/manual',
        status: checkForm.status, orderIndex: checkForm.order, usageKind: checkForm.status, note: cleanNote,
      });
      if (doc.mountedRef.current) setCheckForm((prev) => ({ ...prev, open: false, note: '' }));
    });
  };
  const handleAddLink = (targetId: string): Promise<void> => {
    const target = allThinkingNodes.find((n) => n.id === targetId);
    if (node === undefined || target === undefined) return Promise.resolve();
    return runMutate(submitting, setSubmitting, '建立双链失败', `已双边关联「${target.title}」`, async () => {
      await upsertManual({ id: node.id, botId: node.botId, title: node.title, linkNodeId: target.id });
      if (!target.links.includes(node.id)) {
        await upsertManual({ id: target.id, botId: target.botId, title: target.title, linkNodeId: node.id });
      }
    });
  };
  const handleRemoveLink = (other: mapTypes.ThinkingNodeItem): Promise<void> => {
    if (node === undefined) return Promise.resolve();
    return runMutate(submitting, setSubmitting, '解除双链失败', `已双边解除与「${other.title}」的双链`, async () => {
      for (const [src, dst] of [[node, other], [other, node]] as const) {
        const nextParent = src.parentId === dst.id ? '' : undefined;
        if (src.links.includes(dst.id) || nextParent !== undefined) {
          await upsertManual({
            id: src.id, botId: src.botId, title: src.title, parentId: nextParent, unlinkNodeId: dst.id,
          });
        }
      }
    });
  };

  if (node === undefined && virtualTool === undefined) return null;

  const trimmedLocate = props.locateLabel?.trim() ?? '';
  const hasExplicitBackLabel = trimmedLocate.length > 0;
  const locateBtnText = hasExplicitBackLabel ? trimmedLocate : '看对话';
  const wrapAside = (ariaLabel: string, body: JSX.Element): JSX.Element => (
    <aside ref={asideRef} className="jb-smap-inspector jb-tg-inspector"
      style={{ width: `${String(resize.width)}px` }} aria-label={ariaLabel}
      onPointerDown={(ev) => ev.stopPropagation()}>
      <div {...buildPaneResizerProps(resize, 'left', '拖动调整思考网面板宽度（双击恢复默认）')} />{body}</aside>
  );

  if (node === undefined && virtualTool !== undefined) {
    const vChecks = filterAndSortToolChecks(allChecks, activeSessionId, `vtool::${virtualTool.name}`, virtualTool.name);
    return wrapAside('未建档工具检查面板', (
      <>
        <header className="jb-smap-inspector__head jb-tg-inspector__head">
          <div className="jb-tg-inspector__head-row">
            <Tag color="orange" className="jb-tag-tight">工具目录（未建档）</Tag>
            <span className="jb-tg-inspector__title">{virtualTool.name}</span>
            <span className="jb-tg-inspector__head-actions">
              {hasExplicitBackLabel && activeSessionId.length > 0 && (
                <Button size="small" type="link" icon={<I.MessageOutlined />}
                  onClick={() => props.onLocateChat({ sessionId: activeSessionId })}>{locateBtnText}</Button>)}
              <Button type="text" size="small" icon={<I.CloseOutlined />}
                onClick={props.onClose} /></span></div></header>
        <div className="jb-smap-inspector__body">
          <ToolInvocationSection checks={vChecks} activeSessionId={activeSessionId}
            linkedInSession={vChecks.length > 0} />
          <section className="jb-smap-inspector__block">
            <div className="jb-smap-inspector__label">工具元信息</div>
            <div className="jb-tg-inspector__tags-row">
              <Tag>归属：{virtualTool.owner}</Tag>
              {virtualTool.sessionKinds.map((k) => <Tag key={k}>{k}</Tag>)}</div>
            <div className="jb-tg-inspector__summary">{virtualTool.description}</div></section>
          <section className="jb-smap-inspector__block">
            <Alert type="info" showIcon message="该工具尚未转存为正式知识节点"
              description="转存后可直接在全尺寸 Markdown 编辑器中撰写手册、建立双链并在当前会话登记用法。" />
            <Button type="primary" icon={<I.PlusOutlined />} loading={submitting}
              onClick={() => void handlePromoteVirtualTool()}>一键转存正式节点</Button></section></div></>
    ));
  }

  const activeNode = node as mapTypes.ThinkingNodeItem;
  const linkedNodes = allThinkingNodes.filter((other) => (
    other.id !== activeNode.id && (activeNode.links.includes(other.id) || other.links.includes(activeNode.id)
      || activeNode.parentId === other.id || other.parentId === activeNode.id)
  ));
  const linkedIdSet = new Set(linkedNodes.map((n) => n.id));
  const linkableOptions = allThinkingNodes
    .filter((other) => other.id !== activeNode.id && !linkedIdSet.has(other.id))
    .map((other) => ({ value: other.id, label: `${other.title}（${NODE_TYPE_META[other.nodeType].label}）` }));
  const toolInvocations = filterAndSortToolChecks(allChecks, activeSessionId, activeNode.id, activeNode.toolName);
  const nodeChecks = allChecks.filter(
    (chk) => chk.nodeId === activeNode.id && (activeSessionId.length === 0 || chk.sessionId === activeSessionId),
  );
  const sortedRevisions = [...activeNode.revisions].sort(
    (a, b) => (a.version !== b.version ? b.version - a.version : b.atMs - a.atMs),
  );

  let matchedSession: mapTypes.SessionMapNode | undefined;
  let activeSessionText = '请先在左侧对话树选定会话';
  if (activeSessionId.length > 0) {
    activeSessionText = `#${activeSessionId.slice(-6)}`;
    matchedSession = sessionNodes.find((s) => s.id === activeSessionId);
  }
  if (matchedSession !== undefined) {
    const sTitle = utils.getSessionDisplayTitle({
      title: matchedSession.title, promptPreview: matchedSession.promptPreview, fallback: '',
    });
    if (sTitle.length > 0) activeSessionText = `#${activeSessionId.slice(-6)} · ${sTitle.slice(0, 22)}`;
  }

  let saveStateLabel = '已自动保存'; let saveStateClass = 'jb-know-save-pill';
  if (doc.savingBody) { saveStateLabel = '保存中…'; saveStateClass = 'jb-know-save-pill is-saving'; }
  else if (doc.hasUnsavedBody) { saveStateLabel = '待保存'; saveStateClass = 'jb-know-save-pill is-dirty'; }

  const footerTabs: readonly {
    readonly id: Exclude<FooterTab, ''>; readonly icon: JSX.Element; readonly label: string;
  }[] = [
    { id: 'links', icon: <I.LinkOutlined />, label: `双链关联 (${String(linkedNodes.length)})` },
    { id: 'checks', icon: <I.CheckCircleOutlined />, label: `本轮命中备注 (${String(nodeChecks.length)})` },
    { id: 'revisions', icon: <I.HistoryOutlined />, label: `历史版本 (v${String(sortedRevisions[0]?.version ?? 0)})` },
  ];

  return wrapAside('思考网节点详情与 Markdown 交接正文编辑面板', (
    <>
      <header className="jb-smap-inspector__head jb-tg-inspector__head">
        <div className="jb-tg-inspector__head-row">
          <Select size="small" className="jb-tg-inspector__type-select" value={activeNode.nodeType}
            options={NODE_TYPE_OPTIONS} disabled={mutatingMeta} onChange={(val) => {
              if (val !== activeNode.nodeType) {
                void handleUpdateField({ nodeType: val, mandatory: val === 'constraint' });
              }
            }} />
          <Input size="small" className="jb-tg-inspector__title-input" value={doc.renderedTitle} maxLength={60}
            placeholder="节点标题…" aria-label="思考节点标题" onChange={(ev) => doc.setTitleDraft(ev.target.value)}
            onBlur={() => void doc.commitTitle()} onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) ev.currentTarget.blur();
              }} />
          <span className={saveStateClass}>{saveStateLabel}</span>
          <Button type="primary" size="small" icon={<I.SaveOutlined />} loading={doc.savingBody}
            disabled={!doc.hasUnsavedBody} onClick={() => void doc.commitBody(true)}>保存</Button>
          <span className="jb-tg-inspector__head-actions">
            <Popconfirm title="确认删除此知识节点？" disabled={mutatingMeta}
              okButtonProps={{ disabled: mutatingMeta }} onConfirm={() => void handleDeleteNode()}>
              <Button type="text" size="small" disabled={mutatingMeta} danger icon={<I.DeleteOutlined />}
                aria-label="删除节点" /></Popconfirm>
            <Button type="text" size="small" icon={<I.CloseOutlined />} aria-label="关闭检查面板"
              onClick={props.onClose} /></span></div>

        <div className="jb-tg-inspector__tags-bar">
          <I.TagOutlined className="jb-tg-inspector__tag-icon" />
          {activeNode.toolName.length > 0 && (
            <Tag color="orange" className="jb-tag-tight">工具：{activeNode.toolName}</Tag>)}
          <Input size="small" className="jb-tg-inspector__tag-input" value={doc.tagDraft} placeholder="+ 标签回车…"
            aria-label="新增知识标签" onChange={(ev) => doc.setTagDraft(ev.target.value)}
            disabled={mutatingMeta} onPressEnter={(ev) => {
                if (ev.nativeEvent.isComposing || mutatingMeta) return;
                void doc.addTags(activeNode.tags, (tags) => handleUpdateField({ tags }));
              }} />
          {activeNode.tags.map((tag) => (
            <Tag key={tag} color="blue" closable className="jb-tag-tight" onClose={(ev) => {
              ev.preventDefault(); void handleUpdateField({ tags: activeNode.tags.filter((t) => t !== tag) });
            }}>#{tag}</Tag>
          ))}</div></header>

      <div className="jb-tg-inspector__main">
        {activeNode.nodeType === 'tool' && toolInvocations.length > 0 && (
          <ToolInvocationSection checks={toolInvocations} activeSessionId={activeSessionId} compact
            linkedInSession={activeSessionId.length > 0 && activeNode.sessionIds.includes(activeSessionId)} />)}
        <div className="jb-tg-inspector__editor-wrap">
          <RichTextEditor key={activeNode.id} value={doc.renderedBody} minHeightPx={280}
            ariaLabel="思考网节点 Markdown 交接正文编辑器"
            placeholder="沉淀 Markdown 交接正文、约束规则或工具手册（支持粘贴截图/拖入附件，停手 1.2s 自动保存，Ctrl+Enter 立即保存）…"
            onChange={doc.handleBodyChange} onBlur={doc.handleBodyBlur}
            onSubmitShortcut={() => void doc.commitBody(true)} /></div></div>

      <footer className="jb-tg-footer" aria-label="双链、命中备注与历史版本次级栏">
        <div className="jb-tg-footer__bar">
          <div className="jb-tg-footer__tabs" role="tablist" aria-label="节点次级信息">
            {footerTabs.map((tab) => (
              <button key={tab.id} type="button" role="tab" aria-selected={activeTab === tab.id}
                className="jb-tg-footer__tab" data-active={activeTab === tab.id}
                onClick={() => setActiveTab(activeTab === tab.id ? '' : tab.id)}>
                {tab.icon}<span>{tab.label}</span></button>
            ))}</div>
          {hasExplicitBackLabel && activeSessionId.length > 0 && (
            <Button size="small" type="link" className="jb-tg-footer__back-btn" icon={<I.MessageOutlined />}
              onClick={() => props.onLocateChat({ sessionId: activeSessionId })}>{locateBtnText}</Button>)}</div>

        {activeTab !== '' && (
          <div className="jb-tg-footer__drawer" role="tabpanel">
            {activeTab === 'links' && (
              <div className="jb-tg-footer__section">
                {linkedNodes.length === 0 && (
                  <div className="jb-smap-inspector__muted">暂无双向关联知识，可通过下方下拉框添加关联</div>)}
                {linkedNodes.length > 0 && (
                  <div className="jb-tg-inspector__list">
                    {linkedNodes.map((other) => (
                      <div key={other.id} className="jb-tg-inspector__session-row">
                        <button type="button" className="jb-tg-inspector__chip-btn"
                          onClick={() => props.onSelectDot({ nodeId: other.id })}>
                          <I.LinkOutlined /><span>{other.title}</span></button>
                        <Button size="small" type="text" danger icon={<I.DisconnectOutlined />} disabled={submitting}
                          aria-label={`解除与 ${other.title} 的双链`} onClick={() => void handleRemoveLink(other)} /></div>
                    ))}</div>)}
                {linkableOptions.length > 0 && (
                  <Select<string> size="small" showSearch={{ optionFilterProp: 'label' }}
                    placeholder="添加双向链接到其他知识节点…" options={linkableOptions} value={undefined}
                    disabled={submitting}
                    onChange={(targetId: string) => {
                      if (targetId.length > 0) void handleAddLink(targetId);
                    }} />)}</div>)}

            {activeTab === 'checks' && (
              <div className="jb-tg-footer__section">
                <div className="jb-tg-footer__checks-head">
                  <span className="jb-tg-inspector__session-pill">{activeSessionText}</span>
                  {!hasExplicitBackLabel && activeSessionId.length > 0 && (
                    <Button size="small" type="link"
                      onClick={() => props.onLocateChat({ sessionId: activeSessionId })}>{locateBtnText}</Button>)}
                  <Button size="small" type="default" className="jb-tg-footer__register-toggle"
                    onClick={() => setCheckForm((prev) => ({ ...prev, open: !prev.open }))}>
                    {checkForm.open ? '收起表单' : '+ 登记命中备注'}</Button></div>

                {checkForm.open && (
                  <div className="jb-tg-inspector__subform">
                    <div className="jb-tg-inspector__row">
                      <Select size="small" value={checkForm.status} options={CHECK_FORM_STATUS_OPTIONS}
                        onChange={(status) => setCheckForm((prev) => ({ ...prev, status }))} />
                      <InputNumber size="small" min={0} max={99} value={checkForm.order} placeholder="顺序"
                        onChange={(v) => {
                          if (typeof v === 'number' && Number.isFinite(v)) setCheckForm((p) => ({ ...p, order: v }));
                        }} />
                      <Button size="small" type="primary" loading={submitting}
                        disabled={activeSessionId.length === 0 || checkForm.note.trim().length === 0}
                        onClick={() => void handleSubmitCheck()}>登记</Button></div>
                    <Input.TextArea value={checkForm.note} autoSize={{ minRows: 2, maxRows: 3 }}
                      placeholder="必填：说明本会话如何使用、得到何种启发或为何读过弃用…"
                      onChange={(ev) => setCheckForm((prev) => ({ ...prev, note: ev.target.value }))} /></div>)}

                {nodeChecks.length === 0 && <div className="jb-smap-inspector__muted">本会话暂无该节点的命中备注记录</div>}
                {nodeChecks.length > 0 && (
                  <div className="jb-tg-inspector__checks">
                    {nodeChecks.map((chk) => {
                      const stMeta = CHECK_STATUS_META[chk.status];
                      return (
                        <div key={chk.id} className="jb-tg-check-item" data-status={chk.status}>
                          <div className="jb-tg-check-item__meta">
                            <Tag color={stMeta.color} className="jb-tag-tight">{stMeta.label}</Tag>
                            {chk.orderIndex > 0 && <span className="jb-kb-order-tag">#{String(chk.orderIndex)}</span>}
                            <span>{chk.actor}</span>
                            <span>{utils.formatClockTime({ timestampMs: chk.createdAt })}</span></div>
                          <div className="jb-tg-check-item__note">{chk.note}</div></div>
                      );
                    })}</div>)}</div>)}

            {activeTab === 'revisions' && (
              <div className="jb-tg-footer__section">
                {sortedRevisions.length === 0 && (
                  <div className="jb-smap-inspector__muted">暂无历史演进快照，编辑正文保存后将自动记录版本</div>)}
                {sortedRevisions.length > 0 && (
                  <div className="jb-kb-timeline">
                    {sortedRevisions.map((rev) => (
                      <div key={`${String(rev.version)}::${String(rev.atMs)}`} className="jb-kb-timeline__item">
                        <div className="jb-kb-timeline__head">
                          <Tag color="blue" className="jb-tag-tight">v{String(rev.version)}</Tag>
                          {rev.sessionId.length > 0 && (
                            <button type="button" className="jb-kb-timeline__sid"
                              onClick={() => props.onSelectSession({ sessionId: rev.sessionId })}>
                              #{rev.sessionId.slice(-6)}</button>)}
                          <span className="jb-kb-timeline__meta">
                            {rev.actor} · {utils.formatDateTimeLabel({ timestampMs: rev.atMs })}</span></div>
                        <div className="jb-kb-timeline__title">{rev.title}</div>
                        {rev.summary.length > 0 && <div className="jb-kb-timeline__summary">{rev.summary}</div>}
                        {rev.tags.length > 0 && (
                          <div className="jb-tg-inspector__tags-row">
                            {rev.tags.map((rt) => <Tag key={rt} className="jb-tag-tight">#{rt}</Tag>)}</div>)}</div>
                    ))}</div>)}</div>)}</div>)}</footer></>
  ));
}
