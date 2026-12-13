/**
 * 积木 AI 思考网与知识节点右侧全尺寸 Markdown 检查编辑面板（ThinkingNodeInspector）：
 * 1. 默认宽度 540px（400~min(860, 56vw) 可拖拽调宽），以 Markdown 交接正文为绝对主角（占 ~80% 可视高度）；
 * 2. 紧凑双行顶栏提供节点类别下拉、行内标题直改、保存状态微提示、删除关闭与 #标签 增删；
 * 3. 主体区按 activeNode.id 隔离撤销栈嵌入 RichTextEditor（1.2s 自动保存 + 失焦保存 + Ctrl+Enter 立即保存）；
 * 4. 支持未建档虚拟工具检查与一键转存，并将双链关联、本轮命中备注与历史版本收拢至底部默认折叠次级栏；
 * 5. 导出：ThinkingNodeInspector、ThinkingNodeInspectorProps。
 * 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import {
  CheckCircleOutlined, CloseOutlined, DeleteOutlined, DisconnectOutlined,
  HistoryOutlined, LinkOutlined, MessageOutlined, PlusOutlined, SaveOutlined, TagOutlined,
} from '@ant-design/icons';
import { Alert, App, Button, Input, InputNumber, Popconfirm, Select, Tag } from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import { usePaneResize } from '../../shared/PaneResizeHook.ts';
import { RichTextEditor } from '../../shared/RichTextEditor.tsx';
import type * as mapTypes from '../../types/DomainTypes.ts';
import type * as types from '../../types/Types.ts';
import * as utils from '../../utils/CommonUtils.ts';

//==========================================================
// 1. 面板常量、状态查表与属性契约
//==========================================================

/** 思考网节点检查面板尺寸边界与正文防抖保存延迟配置。 */
const CFG = {
  storageKey: 'jb:layout:thinking-inspector-width',
  defaultW: 540, minW: 400, maxW: 860, maxVw: 0.56, autosaveMs: 1_200,
} as const;

/** 底部折叠次级栏激活页签类型（空串代表全部收起）。 */
type FooterTab = '' | 'links' | 'checks' | 'revisions';
/** 人工登记命中备注允许提交的状态枚举。 */
type RegisterCheckStatus = 'used' | 'traversed' | 'followed' | 'waived';
/** 节点类别与检查状态通用的中文标签与 Tag 颜色元组。 */
interface LabelColorMeta {
  /** 展示用中文名称标签。 */
  readonly label: string;
  /** Ant Design Tag 语义色名。 */
  readonly color: string;
}
/** 面板当前绑定节点基线元信息（用于切点或卸载时静默兜底落盘）。 */
interface ActiveNodeMeta {
  /** 当前绑定知识节点唯一标识。 */
  readonly id: string;
  /** 节点归属机器人 ID。 */
  readonly botId: string;
  /** 最近已保存的节点标题。 */
  readonly title: string;
  /** 最近已保存的正文 Markdown 摘要基线。 */
  readonly savedSummary: string;
  /** 面板绑定时关联的会话 ID。 */
  readonly sessionId: string;
}

/** 节点类型中文标签与 Tag 颜色查表（全站工具类统一暖铜橙，零紫色）。 */
const NODE_TYPE_META: Readonly<Record<mapTypes.ThinkingNodeType, LabelColorMeta>> = {
  knowledge: { label: '知识沉淀', color: 'cyan' }, constraint: { label: '强行约束', color: 'warning' },
  tool: { label: '工具档案', color: 'orange' }, topic: { label: '核心主题', color: 'geekblue' },
  execution: { label: '执行经验', color: 'green' },
};
/** 顶栏节点类别下拉选项列表。 */
const NODE_TYPE_OPTIONS = Object.entries(NODE_TYPE_META).map(([value, meta]) => ({
  value: value as mapTypes.ThinkingNodeType, label: meta.label,
}));

/** 用法与约束检查状态中文标签及 Tag 颜色查表。 */
const CHECK_STATUS_META: Readonly<Record<mapTypes.ThinkingCheckStatus, LabelColorMeta>> = {
  used: { label: '已使用 / 调用', color: 'success' }, traversed: { label: '读过未用', color: 'default' },
  followed: { label: '已遵循约束', color: 'cyan' }, waived: { label: '说明豁免', color: 'warning' },
  pending: { label: '待确认', color: 'processing' },
};

/** 手动登记本轮命中备注的状态下拉选项与表单初始值。 */
const CHECK_FORM_STATUS_OPTIONS: { value: RegisterCheckStatus; label: string }[] = [
  { value: 'used', label: '已使用 / 启发 (used)' }, { value: 'traversed', label: '读过未用 (traversed)' },
  { value: 'followed', label: '已遵循 (followed)' }, { value: 'waived', label: '说明豁免 (waived)' },
];
/** 命中备注登记表单初始状态。 */
const INIT_CHECK_FORM: { open: boolean; status: RegisterCheckStatus; order: number; note: string } = {
  open: false, status: 'used', order: 1, note: '',
};

/** 知识节点右侧检查面板属性契约。 */
export interface ThinkingNodeInspectorProps {
  readonly botId: string;                                                       /** 归属机器人 ID */
  readonly node: mapTypes.ThinkingNodeItem | undefined;                         /** 当前选中的正式知识节点 */
  readonly virtualTool: types.ToolCatalogEntry | undefined;                     /** 当前选中的未建档虚拟工具 */
  readonly activeSessionId: string;                                             /** 当前选中的 20 位会话 ID */
  readonly allThinkingNodes: readonly mapTypes.ThinkingNodeItem[];              /** 同机器人全部正式知识节点 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];                    /** 同机器人全部用法与约束台账 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];                    /** 同机器人或工作区全部会话节点 */
  readonly locateLabel?: string;                                                /** 跳回对话流按钮文案（默认「看对话」） */
  readonly onClose: () => void;                                                 /** 关闭右侧面板回调 */
  readonly onSelectDot: (input: { readonly nodeId: string }) => void;           /** 选中另一知识圆点回调 */
  readonly onSelectSession: (input: { readonly sessionId: string }) => void;    /** 切换高亮会话回调 */
  readonly onLocateChat: (input: { readonly sessionId: string }) => void;       /** 跳往对话流定位回调 */
  readonly onGraphMutated: () => void;                                          /** 增删改登记成功刷新回调 */
}


//==========================================================
// 2. 工具调用明细筛选与内嵌子区块
//==========================================================

/** 按步骤序号升序过滤并排序当前会话下的工具调用记录。 */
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

/** 渲染「本轮工具调用详情」区块（步骤序号 · 状态 · 调用方式与参数意图说明）。 */
function ToolInvocationSection(props: {
  readonly checks: readonly mapTypes.ThinkingCheckItem[]; readonly activeSessionId: string;
  readonly linkedInSession: boolean; readonly compact?: boolean;
}): react.JSX.Element {
  const cls = props.compact === true ? 'jb-tg-tool-banner' : 'jb-smap-inspector__block';
  return (
    <section className={cls} aria-label="本轮工具调用详情">
      <div className="jb-smap-inspector__label"><span>本轮工具调用明细（{String(props.checks.length)}）</span></div>
      {props.checks.length === 0 && (
        <div className="jb-smap-inspector__muted">
          {props.activeSessionId.length === 0 && '请先在左侧选定会话以查看该工具的具体调用步骤'}
          {props.activeSessionId.length > 0 && props.linkedInSession
            && '该工具已关联当前会话，暂无显式调用步骤备注，可在底部命中备注中补充说明'}
          {props.activeSessionId.length > 0 && !props.linkedInSession && '当前会话暂无该工具调用登记'}
        </div>
      )}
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
                    {chk.actor} · {utils.formatClockTime({ timestampMs: chk.createdAt })}
                  </span>
                </div>
                <div className="jb-tg-tool-invocation__note">{chk.note.trim() || '（未附带参数或调用意图说明）'}</div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

//==========================================================
// 3. 思考网节点右侧检查编辑主面板
//==========================================================

/**
 * 渲染思考网右侧以 Markdown 交接正文为主角的全尺寸编辑与演进检查面板。
 * 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
export function ThinkingNodeInspector(props: ThinkingNodeInspectorProps): react.JSX.Element | null {
  const { message: antdMsg } = App.useApp();
  const { node, virtualTool, activeSessionId, allThinkingNodes, allChecks, sessionNodes } = props;
  let activeId = '';
  if (node !== undefined) activeId = node.id;
  else if (virtualTool !== undefined) activeId = `vtool::${virtualTool.name}`;

  const nodeBotId = node?.botId ?? '';
  const nodeTitle = node?.title ?? '';
  const nodeSummary = node?.summary ?? '';


  // 1. 面板拖拽改宽、草稿态与防串写引用
  const asideRef = react.useRef<HTMLElement | null>(null);
  const resize = usePaneResize({
    storageKey: CFG.storageKey, defaultWidth: CFG.defaultW, minWidth: CFG.minW,
    getMaxWidth: () => Math.min(CFG.maxW, Math.floor(window.innerWidth * CFG.maxVw)), edge: 'left',
  });

  const [draft, setDraft] = react.useState({ ownerId: activeId, title: nodeTitle, summary: nodeSummary, tag: '' });
  const [savingBody, setSavingBody] = react.useState(false);
  const [mutatingMeta, setMutatingMeta] = react.useState(false);
  const [submitting, setSubmitting] = react.useState(false);
  const [activeTab, setActiveTab] = react.useState<FooterTab>('');
  const [checkForm, setCheckForm] = react.useState(INIT_CHECK_FORM);

  // 聚合防串写与防抖保存内部引用（切节点瞬间保留旧节点元数据以便兜底落盘）
  const r = react.useRef<{
    mounted: boolean; timer: number | undefined; savingLock: boolean;
    inFlight: { readonly id: string; readonly summary: string } | null; deletedId: string;
    prevId: string; savedTitle: string; savedSummary: string;
    titleDraft: string; summaryDraft: string; meta: ActiveNodeMeta; onMutated: () => void;
  }>({
    mounted: true, timer: undefined, savingLock: false, inFlight: null, deletedId: '',
    prevId: activeId, savedTitle: nodeTitle, savedSummary: nodeSummary,
    titleDraft: draft.title, summaryDraft: draft.summary, onMutated: props.onGraphMutated,
    meta: { id: activeId, botId: nodeBotId, title: nodeTitle, savedSummary: nodeSummary, sessionId: activeSessionId },
  });
  if (r.current.prevId === activeId) {
    r.current.meta = {
      id: activeId, botId: nodeBotId, title: nodeTitle,
      savedSummary: r.current.savedSummary, sessionId: activeSessionId,
    };
  }
  r.current.titleDraft = draft.title;
  r.current.summaryDraft = draft.summary;
  r.current.onMutated = props.onGraphMutated;

  const clearTimer = react.useCallback((): void => {
    if (r.current.timer !== undefined) { window.clearTimeout(r.current.timer); r.current.timer = undefined; }
  }, []);

  /** 离开旧节点或卸载面板前，静默保存尚未落盘的脏正文草稿（跳过虚工具与已删除节点）。 */
  const flushDirtyBodyOnLeave = react.useCallback((meta: ActiveNodeMeta): void => {
    if (meta.id.length === 0 || meta.id.startsWith('vtool::') || r.current.deletedId === meta.id) return;
    const clean = r.current.summaryDraft.trim();
    const inFlight = r.current.inFlight;
    if (clean === meta.savedSummary.trim()) return;
    if (inFlight !== null && inFlight.id === meta.id && inFlight.summary === clean) return;
    void apiClient.upsertThinkingNode({
      id: meta.id, botId: meta.botId, title: meta.title,
      summary: clean, actor: 'human/manual', sessionId: meta.sessionId,
    }).then(() => { r.current.onMutated(); }, () => { /* 离开阶段兜底保存静默吞错 */ });
  }, []);

  /** 统一加锁、成功提示、刷新与卸载安全收尾的异步写操作包装器。 */
  const runMutate = async (
    busy: boolean, setBusy: (v: boolean) => void, errMsg: string, okMsg: string, fn: () => Promise<void>,
  ): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      if (okMsg.length > 0) void antdMsg.success(okMsg);
      r.current.onMutated();
    } catch (err: unknown) {
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: errMsg }));
    } finally { if (r.current.mounted) setBusy(false); }
  };

  /** 统一封装思考节点人工写入接口（自动附带 actor 与当前会话 ID）。 */
  const upsertManual = (payload: Omit<apiClient.UpsertThinkingNodePayload, 'actor' | 'sessionId'>) => (
    apiClient.upsertThinkingNode({ ...payload, actor: 'human/manual', sessionId: activeSessionId })
  );

  // 将当前面板宽度写入父容器 CSS 变量，便于画布侧联动让位
  react.useEffect(() => {
    const parentEl = asideRef.current?.parentElement ?? null;
    if (activeId.length === 0 || parentEl === null) return undefined;
    parentEl.style.setProperty('--jb-smap-inspector-w', `${String(resize.width)}px`);
    return () => { parentEl.style.removeProperty('--jb-smap-inspector-w'); };
  }, [activeId, resize.width]);

  // 切换会话时收起并重置命中备注登记表单
  react.useEffect(() => { setCheckForm((prev) => ({ ...prev, open: false, note: '' })); }, [activeSessionId]);

  // 切节点时先兜底落盘旧草稿再重置编辑区；同节点远端回流时仅在本地未改时同步
  react.useEffect(() => {
    const cur = r.current;
    if (cur.prevId !== activeId) {
      clearTimer();
      flushDirtyBodyOnLeave(cur.meta);
      cur.prevId = activeId; cur.savedTitle = nodeTitle; cur.savedSummary = nodeSummary;
      cur.titleDraft = nodeTitle; cur.summaryDraft = nodeSummary;
      cur.meta = {
        id: activeId, botId: nodeBotId, title: nodeTitle, savedSummary: nodeSummary, sessionId: activeSessionId,
      };
      setDraft({ ownerId: activeId, title: nodeTitle, summary: nodeSummary, tag: '' });
      setActiveTab('');
      return;
    }
    const syncTitle = cur.titleDraft.trim() === cur.savedTitle.trim() && nodeTitle !== cur.savedTitle;
    const syncBody = cur.summaryDraft.trim() === cur.savedSummary.trim() && nodeSummary !== cur.savedSummary;
    if (syncTitle) { cur.savedTitle = nodeTitle; cur.titleDraft = nodeTitle; }
    if (syncBody) { cur.savedSummary = nodeSummary; cur.summaryDraft = nodeSummary; }
    if (syncTitle || syncBody) {
      setDraft((prev) => {
        const nextTitle = syncTitle ? nodeTitle : prev.title;
        const nextSummary = syncBody ? nodeSummary : prev.summary;
        return { ...prev, title: nextTitle, summary: nextSummary };
      });
    }
  }, [activeId, activeSessionId, nodeBotId, nodeTitle, nodeSummary, clearTimer, flushDirtyBodyOnLeave]);

  // 卸载检查面板时取消防抖定时器并兜底保存未提交的正文改动
  react.useEffect(() => {
    r.current.mounted = true;
    return () => { r.current.mounted = false; clearTimer(); flushDirtyBodyOnLeave(r.current.meta); };
  }, [clearTimer, flushDirtyBodyOnLeave]);


  // 2. 正文自动保存、元信息直改、双链同步与命中登记
  /** 提交正文草稿到思考图接口，防并发重入且切节点后不污染新基线。 */
  const commitSummaryDraft = react.useCallback(async (showToast: boolean): Promise<void> => {
    clearTimer();
    const cur = r.current;
    const meta = cur.meta;
    const clean = cur.summaryDraft.trim();
    if (meta.id.length === 0 || meta.id.startsWith('vtool::') || cur.deletedId === meta.id) return;
    if (clean === meta.savedSummary.trim() || cur.savingLock) return;

    cur.savingLock = true; cur.inFlight = { id: meta.id, summary: clean }; setSavingBody(true);
    try {
      await apiClient.upsertThinkingNode({
        id: meta.id, botId: meta.botId, title: meta.title,
        summary: clean, actor: 'human/manual', sessionId: meta.sessionId,
      });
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

  /** 正文输入变化时同步草稿并重置 1.2 秒防抖自动保存计时。 */
  const handleSummaryChange = (nextMd: string): void => {
    setDraft((prev) => ({ ...prev, summary: nextMd }));
    r.current.summaryDraft = nextMd;
    clearTimer();
    if (node === undefined || nextMd.trim() === r.current.savedSummary.trim()) return;
    const scheduledId = node.id;
    r.current.timer = window.setTimeout(() => {
      r.current.timer = undefined;
      if (r.current.meta.id === scheduledId) void commitSummaryDraft(false);
    }, CFG.autosaveMs);
  };

  /** 编辑器失焦时若存在未落盘正文差异则立即静默提交。 */
  const handleSummaryBlur = (): void => {
    if (r.current.summaryDraft.trim() !== r.current.meta.savedSummary.trim()) void commitSummaryDraft(false);
  };

  /** 将未建档的目录工具一键转存为正式工具知识节点并切换选中该节点。 */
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

  /** 提交行内节点标题修改（为空则回滚，非空加锁保存并刷新基线）。 */
  const handleCommitTitle = async (): Promise<void> => {
    if (node === undefined) return;
    const clean = draft.title.trim();
    if (clean.length === 0) { setDraft((prev) => ({ ...prev, title: node.title })); return; }
    if (clean === node.title) return;
    await runMutate(mutatingMeta, setMutatingMeta, '更新节点标题失败', '已更新节点标题', async () => {
      try {
        await upsertManual({ id: node.id, botId: node.botId, title: clean });
        if (r.current.meta.id === node.id) r.current.savedTitle = clean;
      } catch (err: unknown) {
        if (r.current.mounted) setDraft((prev) => ({ ...prev, title: node.title }));
        throw err;
      }
    });
  };

  /** 更新节点类别、强行约束标记或标签集合。 */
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

  /** 解析并去重追加输入的新语义标签。 */
  const handleAddTag = async (): Promise<void> => {
    if (node === undefined) return;
    const incoming = utils.normalizeTagList({ raw: draft.tag.split(/[,，\s;；]+/u) });
    setDraft((prev) => ({ ...prev, tag: '' }));
    if (incoming.length === 0) return;
    const merged = utils.normalizeTagList({ raw: [...node.tags, ...incoming] });
    if (merged.length !== node.tags.length) await handleUpdateField({ tags: merged });
  };

  /** 删除当前思考节点，先屏蔽待触发的自动保存定时器防止删除后误回写。 */
  const handleDeleteNode = (): Promise<void> => {
    if (node === undefined) return Promise.resolve();
    clearTimer();
    r.current.deletedId = node.id;
    return runMutate(mutatingMeta, setMutatingMeta, '删除节点失败', '已删除该知识节点', async () => {
      try {
        await apiClient.deleteThinkingNode({ nodeId: node.id });
        props.onSelectDot({ nodeId: '' });
      } catch (err: unknown) { if (r.current.deletedId === node.id) r.current.deletedId = ''; throw err; }
    });
  };

  /** 登记当前激活会话对该知识/约束节点的命中用法或豁免理由，成功后清空并收起表单。 */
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
      if (r.current.mounted) setCheckForm((prev) => ({ ...prev, open: false, note: '' }));
    });
  };

  /** 为当前节点与目标节点建立双向关联链接。 */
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

  /** 顺序解除双边关联并在存在父子挂接时同步清空 parentId。 */
  const handleRemoveLink = (other: mapTypes.ThinkingNodeItem): Promise<void> => {
    if (node === undefined) return Promise.resolve();
    return runMutate(submitting, setSubmitting, '解除双链失败', `已双边解除与「${other.title}」的双链`, async () => {
      const pairs: readonly [mapTypes.ThinkingNodeItem, mapTypes.ThinkingNodeItem][] = [[node, other], [other, node]];
      for (const [src, dst] of pairs) {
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
  const wrapAside = (ariaLabel: string, body: react.JSX.Element): react.JSX.Element => (
    <aside ref={asideRef} className="jb-smap-inspector jb-tg-inspector"
      style={{ width: `${String(resize.width)}px` }} aria-label={ariaLabel}
      onPointerDown={(ev) => ev.stopPropagation()}>
      <div className="jb-resize-handle jb-resize-handle--left" data-dragging={resize.isResizing}
        onPointerDown={resize.handlePointerDown} onDoubleClick={resize.handleResetWidth} />
      {body}
    </aside>
  );


  // 3. 未建档虚工具分支：展示本轮调用明细与一键转存正式节点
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
                <Button size="small" type="link" icon={<MessageOutlined />}
                  onClick={() => props.onLocateChat({ sessionId: activeSessionId })}>{locateBtnText}</Button>
              )}
              <Button type="text" size="small" icon={<CloseOutlined />} onClick={props.onClose} />
            </span>
          </div>
        </header>
        <div className="jb-smap-inspector__body">
          <ToolInvocationSection
            checks={vChecks} activeSessionId={activeSessionId} linkedInSession={vChecks.length > 0}
          />
          <section className="jb-smap-inspector__block">
            <div className="jb-smap-inspector__label">工具元信息</div>
            <div className="jb-tg-inspector__tags-row">
              <Tag>归属：{virtualTool.owner}</Tag>
              {virtualTool.sessionKinds.map((k) => <Tag key={k}>{k}</Tag>)}
            </div>
            <div className="jb-tg-inspector__summary">{virtualTool.description}</div>
          </section>
          <section className="jb-smap-inspector__block">
            <Alert type="info" showIcon message="该工具尚未转存为正式知识节点"
              description="转存后可直接在全尺寸 Markdown 编辑器中撰写手册、建立双链并在当前会话登记用法。" />
            <Button type="primary" icon={<PlusOutlined />} loading={submitting}
              onClick={() => void handlePromoteVirtualTool()}>一键转存正式节点</Button>
          </section>
        </div>
      </>
    ));
  }


  // 4. 派生双链、命中备注、历史版本与正式节点渲染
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

  // 切节点首帧直接返回新节点的标题与正文，防止旧草稿闪入新编辑器实例
  const isFreshNode = draft.ownerId !== activeId;
  const renderedTitle = isFreshNode ? nodeTitle : draft.title;
  const renderedSummary = isFreshNode ? nodeSummary : draft.summary;
  let hasUnsavedBody = draft.summary.trim() !== r.current.savedSummary.trim();
  if (isFreshNode) hasUnsavedBody = false;

  let saveStateLabel = '已自动保存';
  let saveStateClass = 'jb-know-save-pill';
  if (savingBody) { saveStateLabel = '保存中…'; saveStateClass = 'jb-know-save-pill is-saving'; }
  else if (hasUnsavedBody) { saveStateLabel = '待保存'; saveStateClass = 'jb-know-save-pill is-dirty'; }

  const latestVersion = sortedRevisions[0]?.version ?? 0;
  const footerTabs: readonly {
    readonly id: Exclude<FooterTab, ''>; readonly icon: react.JSX.Element; readonly label: string;
  }[] = [
    { id: 'links', icon: <LinkOutlined />, label: `双链关联 (${String(linkedNodes.length)})` },
    { id: 'checks', icon: <CheckCircleOutlined />, label: `本轮命中备注 (${String(nodeChecks.length)})` },
    { id: 'revisions', icon: <HistoryOutlined />, label: `历史版本 (v${String(latestVersion)})` },
  ];

  return wrapAside('思考网节点详情与 Markdown 交接正文编辑面板', (
    <>
      <header className="jb-smap-inspector__head jb-tg-inspector__head">
        <div className="jb-tg-inspector__head-row">
          <Select size="small" className="jb-tg-inspector__type-select" value={activeNode.nodeType}
            options={NODE_TYPE_OPTIONS} disabled={mutatingMeta}
            onChange={(val) => {
              if (val === activeNode.nodeType) return;
              void handleUpdateField({ nodeType: val, mandatory: val === 'constraint' });
            }} />
          <Input size="small" className="jb-tg-inspector__title-input" value={renderedTitle} maxLength={60}
            placeholder="节点标题…" aria-label="思考节点标题"
            onChange={(ev) => setDraft((prev) => ({ ...prev, title: ev.target.value }))}
            onBlur={() => void handleCommitTitle()} onPressEnter={(ev) => ev.currentTarget.blur()} />
          <span className={saveStateClass}>{saveStateLabel}</span>
          <Button type="primary" size="small" icon={<SaveOutlined />} loading={savingBody}
            disabled={!hasUnsavedBody} onClick={() => void commitSummaryDraft(true)}>保存</Button>
          <span className="jb-tg-inspector__head-actions">
            <Popconfirm title="确认删除此知识节点？" onConfirm={() => void handleDeleteNode()}>
              <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label="删除节点" />
            </Popconfirm>
            <Button type="text" size="small" icon={<CloseOutlined />} aria-label="关闭检查面板" onClick={props.onClose} />
          </span>
        </div>

        <div className="jb-tg-inspector__tags-bar">
          <TagOutlined className="jb-tg-inspector__tag-icon" />
          {activeNode.tags.map((tag) => (
            <Tag key={tag} color="blue" closable className="jb-tag-tight" onClose={(ev) => {
              ev.preventDefault();
              void handleUpdateField({ tags: activeNode.tags.filter((t) => t !== tag) });
            }}>#{tag}</Tag>
          ))}
          <Input size="small" className="jb-tg-inspector__tag-input" value={draft.tag} placeholder="+ 标签回车…"
            aria-label="新增知识标签" onChange={(ev) => setDraft((prev) => ({ ...prev, tag: ev.target.value }))}
            onPressEnter={() => void handleAddTag()} />
          {activeNode.toolName.length > 0 && (
            <Tag color="orange" className="jb-tag-tight">工具：{activeNode.toolName}</Tag>
          )}
        </div>
      </header>

      <div className="jb-tg-inspector__main">
        {activeNode.nodeType === 'tool' && toolInvocations.length > 0 && (
          <ToolInvocationSection checks={toolInvocations} activeSessionId={activeSessionId} compact
            linkedInSession={activeSessionId.length > 0 && activeNode.sessionIds.includes(activeSessionId)} />
        )}
        <div className="jb-tg-inspector__editor-wrap">
          <RichTextEditor
            key={activeNode.id} value={renderedSummary} minHeightPx={280} ariaLabel="思考网节点 Markdown 交接正文编辑器"
            placeholder="沉淀 Markdown 交接正文、约束规则或工具手册（支持粘贴截图/拖入附件，停手 1.2s 自动保存，Ctrl+Enter 立即保存）…"
            onChange={handleSummaryChange} onBlur={handleSummaryBlur}
            onSubmitShortcut={() => void commitSummaryDraft(true)}
          />
        </div>
      </div>

      {/* 底部默认折叠次级栏：双链关联 / 本轮命中备注 / 历史版本 */}
      <footer className="jb-tg-footer" aria-label="双链、命中备注与历史版本次级栏">
        <div className="jb-tg-footer__bar">
          <div className="jb-tg-footer__tabs" role="tablist" aria-label="节点次级信息">
            {footerTabs.map((tab) => (
              <button key={tab.id} type="button" role="tab" aria-selected={activeTab === tab.id}
                className="jb-tg-footer__tab" data-active={activeTab === tab.id}
                onClick={() => setActiveTab(activeTab === tab.id ? '' : tab.id)}>
                {tab.icon}<span>{tab.label}</span>
              </button>
            ))}
          </div>
          {hasExplicitBackLabel && activeSessionId.length > 0 && (
            <Button size="small" type="link" className="jb-tg-footer__back-btn" icon={<MessageOutlined />}
              onClick={() => props.onLocateChat({ sessionId: activeSessionId })}>{locateBtnText}</Button>
          )}
        </div>

        {activeTab !== '' && (
          <div className="jb-tg-footer__drawer" role="tabpanel">
            {activeTab === 'links' && (
              <div className="jb-tg-footer__section">
                {linkedNodes.length === 0 && (
                  <div className="jb-smap-inspector__muted">暂无双向关联知识，可通过下方下拉框添加关联</div>
                )}
                {linkedNodes.length > 0 && (
                  <div className="jb-tg-inspector__list">
                    {linkedNodes.map((other) => (
                      <div key={other.id} className="jb-tg-inspector__session-row">
                        <button type="button" className="jb-tg-inspector__chip-btn"
                          onClick={() => props.onSelectDot({ nodeId: other.id })}>
                          <LinkOutlined /><span>{other.title}</span>
                        </button>
                        <Button size="small" type="text" danger icon={<DisconnectOutlined />} disabled={submitting}
                          aria-label={`解除与 ${other.title} 的双链`} onClick={() => void handleRemoveLink(other)} />
                      </div>
                    ))}
                  </div>
                )}
                {linkableOptions.length > 0 && (
                  <Select<string> size="small" showSearch={{ optionFilterProp: 'label' }}
                    placeholder="添加双向链接到其他知识节点…" options={linkableOptions} value={undefined} disabled={submitting}
                    onChange={(targetId: string) => { if (targetId.length > 0) void handleAddLink(targetId); }} />
                )}
              </div>
            )}

            {activeTab === 'checks' && (
              <div className="jb-tg-footer__section">
                <div className="jb-tg-footer__checks-head">
                  <span className="jb-tg-inspector__session-pill">{activeSessionText}</span>
                  {!hasExplicitBackLabel && activeSessionId.length > 0 && (
                    <Button size="small" type="link"
                      onClick={() => props.onLocateChat({ sessionId: activeSessionId })}>{locateBtnText}</Button>
                  )}
                  <Button size="small" type="default" className="jb-tg-footer__register-toggle"
                    onClick={() => setCheckForm((prev) => ({ ...prev, open: !prev.open }))}>
                    {checkForm.open ? '收起表单' : '+ 登记命中备注'}
                  </Button>
                </div>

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
                        onClick={() => void handleSubmitCheck()}>登记</Button>
                    </div>
                    <Input.TextArea value={checkForm.note} autoSize={{ minRows: 2, maxRows: 3 }}
                      placeholder="必填：说明本会话如何使用、得到何种启发或为何读过弃用…"
                      onChange={(ev) => setCheckForm((prev) => ({ ...prev, note: ev.target.value }))} />
                  </div>
                )}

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
                            <span>{utils.formatClockTime({ timestampMs: chk.createdAt })}</span>
                          </div>
                          <div className="jb-tg-check-item__note">{chk.note}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {activeTab === 'revisions' && (
              <div className="jb-tg-footer__section">
                {sortedRevisions.length === 0 && (
                  <div className="jb-smap-inspector__muted">暂无历史演进快照，编辑正文保存后将自动记录版本</div>
                )}
                {sortedRevisions.length > 0 && (
                  <div className="jb-kb-timeline">
                    {sortedRevisions.map((rev) => (
                      <div key={`${String(rev.version)}::${String(rev.atMs)}`} className="jb-kb-timeline__item">
                        <div className="jb-kb-timeline__head">
                          <Tag color="blue" className="jb-tag-tight">v{String(rev.version)}</Tag>
                          {rev.sessionId.length > 0 && (
                            <button type="button" className="jb-kb-timeline__sid"
                              onClick={() => props.onSelectSession({ sessionId: rev.sessionId })}>
                              #{rev.sessionId.slice(-6)}
                            </button>
                          )}
                          <span className="jb-kb-timeline__meta">
                            {rev.actor} · {utils.formatDateTimeLabel({ timestampMs: rev.atMs })}
                          </span>
                        </div>
                        <div className="jb-kb-timeline__title">{rev.title}</div>
                        {rev.summary.length > 0 && <div className="jb-kb-timeline__summary">{rev.summary}</div>}
                        {rev.tags.length > 0 && (
                          <div className="jb-tg-inspector__tags-row">
                            {rev.tags.map((rt) => <Tag key={rt} className="jb-tag-tight">#{rt}</Tag>)}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </footer>
    </>
  ));
}
