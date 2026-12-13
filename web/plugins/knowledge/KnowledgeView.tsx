/**
 * 积木 AI 独立第 4 主导航「知识库」工作台主视图容器组件（KnowledgeView）：
 * 1. 全库模式（activeBotId = 'all'）默认进入列表卡片墙，支持 URL 深度直达（doc / cat / view / layout）与地址栏同步；
 * 2. 左侧可拖宽 Obsidian 文件夹树支持 N 标签且/或组合筛选与拖拽调整知识父子层级挂载；
 * 3. 集成统一固定顶栏、自定义标签卡片墙（含 2 行净化摘要）、多形态知识画布与右侧滑出编辑抽屉及新建弹窗；
 * 4. 导出：KnowledgeView、KnowledgeViewProps；子组件：KnowledgeSidebar、KnowledgeEditorPane、KnowledgeDotCanvas。
 * 挂载方：web/App.tsx。
 */
import {
  AppstoreOutlined, ClearOutlined, FolderOutlined, InboxOutlined, PartitionOutlined,
  PlusOutlined, ReloadOutlined, SearchOutlined, TagsOutlined,
} from '@ant-design/icons';
import { App, Button, Drawer, Input, Modal, Select, Spin, Tag } from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as httpBase from '../../core/HttpBase.ts';
import { CustomTagCardsBar } from '../../shared/CustomTagCardsBar.tsx';
import { KnowledgeDotCanvas } from '../../shared/knowledge-graph/KnowledgeDotCanvas.tsx';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import {
  KnowledgeMasteryBadge, KnowledgeMasteryFilterPills,
} from '../../shared/knowledge-graph/KnowledgeMasteryWidgets.tsx';
import { usePaneResize } from '../../shared/PaneResizeHook.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import type * as mapTypes from '../../types/DomainTypes.ts';
import * as utils from '../../utils/CommonUtils.ts';
import { KnowledgeEditorPane, saveKbNode } from './KnowledgeEditorPane.tsx';
import * as sidebarMod from './KnowledgeSidebar.tsx';

//==========================================================
// 1. 类型契约与模块常量
//==========================================================

/** 知识库主区展示形态：卡片墙列表或关系画布。 */
type KnowledgeViewMode = 'board' | 'canvas';

/** 知识库主视图组件属性契约。 */
export interface KnowledgeViewProps {
  readonly mobileSidebarOpen: boolean;          /** 窄屏移动端下左侧目录抽屉开关 */
  readonly onCloseMobileSidebar: () => void;    /** 关闭窄屏目录抽屉回调 */
}

/** 新建知识与子内容弹窗的表单草稿状态。 */
interface CreateDraft {
  /** 新建弹窗是否打开。 */
  readonly open: boolean;
  /** 新文档归属的机器人 ID。 */
  readonly botId: string;
  /** 挂载的目标上级知识文档 ID（新建顶层知识时为空串）。 */
  readonly parentId: string;
  /** 上级知识文档标题（用于弹窗顶部展示父级提示）。 */
  readonly parentTitle: string;
  /** 新建知识文档标题输入值。 */
  readonly title: string;
  /** 逗号或空格分隔的初始标签文本输入值。 */
  readonly tagsText: string;
  /** 是否正在向服务端提交创建请求。 */
  readonly submitting: boolean;
}

/** 新建知识弹窗默认空草稿。 */
const INIT_CREATE_DRAFT: CreateDraft = {
  open: false, botId: '', parentId: '', parentTitle: '', title: '', tagsText: '', submitting: false,
};
/** 后台可见态自动刷新知识库的轮询间隔（20 秒）。 */
const KB_POLL_INTERVAL_MS = 20_000;
/** 卡片底部最多直接展示的标签徽章数，超出以 +N 折叠。 */
const MAX_VISIBLE_CARD_TAGS = 3;
/** 掌握度专用标签集合（在标签视图候选排序中后置，优先展示内容主题标签）。 */
const MASTERY_TAG_SET = new Set(['已掌握', '略读即可', '已会', '需精读', '核心增量', '待补齐', '重点精读']);

/** 常见网页/公众号抓取模板元数据行首正则。 */
const META_LINE_PREFIX_RE = new RegExp(
  '^(?:公众号\\s*[/／]\\s*作者|公众号|作者|发布时间|发表时间|原文时间|采集时间|抓取时间|归档时间|更新时间|'
  + '原始链接|原文链接|文章链接|来源链接|参考链接|原文地址|链接|url|来源实例|采集实例|来源渠道|来源|出处|'
  + '正文长度|原文长度|字数|阅读量|抓取方式|抓取状态|归档说明|归档方式|保存路径|本地路径|评审性质|文档类型)\\s*[：:]',
  'iu',
);
/** 无实际信息量的样板过渡小标题正则（如「完整全文」「基本信息」）。 */
const BOILERPLATE_HEADING_RE = new RegExp(
  '^(?:[一二三四五六七八九十0-9]+[、.．\\s]*)?'
  + '(?:完整全文|原文正文|核心正文|文章正文|正文|正文内容|基本信息|元信息|元数据|目录|内容目录|原文信息)\\s*[：:]?$',
  'u',
);
/** 匹配正文内裸露 HTTP(S) 链接用于摘要净化剔除。 */
const BARE_URL_RE = /https?:\/\/[^\s)）\]】>'"，。；、]+/giu;
/** 匹配分割线、Markdown 表格边框及纯 URL 噪声行。 */
const NOISE_LINE_RE = /^[-*_=\s]{3,}$|^\|?[\s:-]+\|[\s|:-]*$|^https?:\/\/\S+$/iu;
/** 匹配行内混排的采集元信息片段（公众号/时间/链接/来源实例）。 */
const INLINE_META_RES: readonly RegExp[] = [
  /(?:公众号\s*[/／]\s*作者|公众号|作者)\s*[：:]\s*[^\s|｜,，。;；]+/giu,
  /(?:发布时间|发表时间|原文时间|采集时间|抓取时间|归档时间|更新时间)\s*[：:]\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/giu,
  /(?:原始链接|原文链接|文章链接|来源链接|参考链接|原文地址|链接|url)\s*[：:]\s*(?:https?:\/\/\S+)?/giu,
  /(?:来源实例|采集实例|来源渠道)\s*[：:]\s*(?:[^\s|｜。；\n]+\s+){0,3}(?:\([^)]*\)|（[^）]*）)/giu,
  /(?:来源实例|采集实例|来源渠道)\s*[：:]\s*[^\s|｜。；\n]+/giu,
];


//==========================================================
// 2. 摘要净化与深度直达解析工具
//==========================================================

/** 归一化中英文标题与文本键（去除标点与空白），用于摘要去重比对。 */
const normalizeKey = (raw: string): string => (
  raw.toLowerCase().replace(/[\s\-—_·.,，。!?！？:：;；"'“”‘’()（）[\]【】#]+/gu, '').trim()
);

/** 条件拼接 CSS 类名辅助函数。 */
function cx(base: string, active: boolean, extra: string): string {
  return active ? `${base} ${extra}` : base;
}

/** 清洗知识文档 Markdown 正文，剔除抓取模板头、裸链接与重复标题后提炼 2 行精华摘要。 */
function extractCleanKnowExcerpt(markdownText: string, title: string, maxLen = 120): string {
  // 1. 预处理：去除 YAML Frontmatter 与代码块，准备标题去重基准键
  const raw = markdownText.trim();
  if (raw.length === 0) return '';
  const titleText = title.trim();
  const titleKey = normalizeKey(titleText);
  const withoutBlocks = raw
    .replace(/\r\n?/gu, '\n').replace(/^---\n[\s\S]*?\n---\s*/u, '').replace(/```[\s\S]*?```/gu, '\n');
  const kept: string[] = [];
  let accLen = 0;


  // 2. 逐行剥离 Markdown 语法、抓取元信息与重复标题，累积有效摘要片段
  for (const rawLine of withoutBlocks.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || NOISE_LINE_RE.test(trimmed)) continue;
    let text = trimmed
      .replace(/^\s*>\s?/gu, '').replace(/^\s{0,3}#{1,6}\s+/gu, '').replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gu, '')
      .replace(/^\s*[-*+]\s+/gu, '').replace(/^\s*\d+[.)、]\s+/gu, '').replace(/!\[[^\]]*\]\([^)]*\)/gu, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, (_all, lbl: string) => {
        if (/^https?:\/\//iu.test(lbl.trim())) return ' ';
        return lbl;
      })
      .replace(/`([^`]+)`/gu, '$1').replace(/<[^>]+>/gu, ' ').replace(/[*_~]+/gu, '').replace(/\|+/gu, ' · ').trim();
    if (META_LINE_PREFIX_RE.test(text)) continue;
    text = text.replace(BARE_URL_RE, ' ');
    for (const pat of INLINE_META_RES) text = text.replace(pat, ' ');
    text = text.replace(/\(\s*\)|（\s*）|\[\s*\]/gu, ' ').replace(/(?:\s*·\s*){2,}/gu, ' · ')
      .replace(/^[\s·|:：\-—]+|[\s·|]+$/gu, '').replace(/\s+/gu, ' ').trim();
    if (titleText.length > 0 && text.startsWith(titleText)) {
      text = text.slice(titleText.length).replace(/^[\s\-—·:：|｜,，。!！?？]+/gu, '').trim();
    }
    if (text.length < 2 || BOILERPLATE_HEADING_RE.test(text)) continue;
    if (titleKey.length > 0 && normalizeKey(text) === titleKey) continue;
    kept.push(text);
    accLen += text.length + 1;
    if (accLen >= maxLen + 48) break;
  }


  // 3. 合并并按最大字符预算截断输出
  const joined = kept.join(' ').replace(/\s+/gu, ' ').trim();
  return joined.length <= maxLen ? joined : `${joined.slice(0, maxLen).trimEnd()}…`;
}

/** 从当前 URL 查询串读取知识库初始深度直达参数。 */
function readInitialDeepLink(): {
  readonly doc: string; readonly cat: string; readonly view: KnowledgeViewMode;
  readonly layout: hierarchyLayout.KnowledgeCanvasLayoutMode;
} {
  const link = utils.readDeepLinkFromSearch();
  if (link.nav !== undefined && link.nav !== 'knowledge') {
    return { doc: '', cat: '', view: 'board', layout: 'tree-lr' };
  }
  return { doc: link.doc ?? '', cat: link.cat ?? '', view: link.view ?? 'board', layout: link.layout ?? 'tree-lr' };
}


//==========================================================
// 3. 知识库主视图容器组件
//==========================================================

/**
 * 渲染左侧知识库主导航工作台（Obsidian 折叠拖拽目录树 + 列表卡片墙 + 多形态知识画布 + 宽屏编辑区）。
 * 挂载方：web/App.tsx。
 */
export function KnowledgeView(props: KnowledgeViewProps): react.JSX.Element {
  const { message: antdMsg } = App.useApp();

  // 1. 订阅 Store、初始化深度直达态与可拖宽侧栏/画布抽屉
  const { bots, tools, selectedBotId: storeBotId } = botStoreMod.useBotStore();
  const locateSessionInStream = chatStoreMod.useChatStore((s) => s.locateSessionInStream);
  const setWorkspaceView = mapStoreMod.useMapStore((s) => s.setWorkspaceView);
  const setActiveNav = uiStoreMod.useUiStore((s) => s.setActiveNav);
  const activeBotId = 'all';
  const initLink = react.useMemo(() => readInitialDeepLink(), []);
  const [selectedNodeId, setSelectedNodeId] = react.useState(initLink.doc);
  const [viewMode, setViewMode] = react.useState<KnowledgeViewMode>(initLink.view);
  const [canvasLayout, setCanvasLayout] = react.useState<hierarchyLayout.KnowledgeCanvasLayoutMode>(initLink.layout);
  const [masteryFilter, setMasteryFilter] = react.useState<hierarchyLayout.KnowledgeMasteryFilter>('all');
  const [selectedCategory, setSelectedCategory] = react.useState(initLink.cat);
  const [selectedTags, setSelectedTags] = react.useState<readonly string[]>([]);
  const [tagMatchMode, setTagMatchMode] = react.useState<sidebarMod.KnowledgeTagMatchMode>('and');
  const [searchKeyword, setSearchKeyword] = react.useState('');
  const [kbNodes, setKbNodes] = react.useState<readonly mapTypes.ThinkingNodeItem[]>([]);
  const [loadingKb, setLoadingKb] = react.useState(true);
  const [thinkingChecks, setThinkingChecks] = react.useState<readonly mapTypes.ThinkingCheckItem[]>([]);
  const [sessionNodes, setSessionNodes] = react.useState<readonly mapTypes.SessionMapNode[]>([]);
  const [createDraft, setCreateDraft] = react.useState<CreateDraft>(INIT_CREATE_DRAFT);
  const sidebarResize = usePaneResize({
    storageKey: 'jb:knowledge:sidebar-width', defaultWidth: 304, minWidth: 236, getMaxWidth: () => 460, edge: 'right',
  });
  const drawerResize = usePaneResize({
    storageKey: 'jb:knowledge:canvas-drawer-width', defaultWidth: 560, minWidth: 400,
    getMaxWidth: () => Math.min(860, Math.floor(window.innerWidth * 0.56)), edge: 'left',
  });


  // 2. 全库拉取、20s 轮询、深度直达同步与懒加载会话台账
  const reqSeqRef = react.useRef(0); const mountedRef = react.useRef(true); const botsRef = react.useRef(bots);
  botsRef.current = bots;

  /** 拉取全库知识条目（以序号防乱序，若新接口 404 则逐机器人回退拉取并聚合）。 */
  const loadKbDocs = react.useCallback(async (silent = false): Promise<void> => {
    reqSeqRef.current += 1;
    const mySeq = reqSeqRef.current;
    const isFresh = (): boolean => mountedRef.current && mySeq === reqSeqRef.current;
    if (!silent) setLoadingKb(true);


    // 2.1 优先请求聚合知识库全量接口，成功或非 404 失败时直接结束
    let is404: boolean;
    try {
      const res = await apiClient.fetchKbDocs({ botId: activeBotId, silent });
      if (!isFresh()) return;
      setKbNodes(res.items); setLoadingKb(false); return;
    } catch (err: unknown) {
      is404 = err instanceof httpBase.WebApiError && err.statusCode === 404;
    }
    if (!isFresh()) return;
    if (!is404) { setLoadingKb(false); return; }


    // 2.2 旧版后端返回 404 时，并行回退逐机器人拉取思考图节点并汇总
    try {
      const snaps = await Promise.all(
        botsRef.current.map((b) => apiClient.fetchThinkingGraph({ botId: b.id, silent: true })),
      );
      if (isFresh()) setKbNodes(snaps.flatMap((s) => s.nodes));
    } catch { if (isFresh()) setKbNodes([]); }
    if (isFresh()) setLoadingKb(false);
  }, []);

  // 首屏加载知识库并挂载 20 秒后台可见态轮询与全局图谱刷新事件
  react.useEffect(() => {
    mountedRef.current = true; void loadKbDocs(false);
    const timerId = window.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) void loadKbDocs(true);
    }, KB_POLL_INTERVAL_MS);
    const onRefreshEvt = (): void => { void loadKbDocs(false); };
    window.addEventListener('jimubots:refresh-thinking-graph', onRefreshEvt);
    return () => {
      mountedRef.current = false; reqSeqRef.current += 1; window.clearInterval(timerId);
      window.removeEventListener('jimubots:refresh-thinking-graph', onRefreshEvt);
    };
  }, [loadKbDocs]);

  // 监听站内直达跳转事件与浏览器前进/后退，回放 URL 中的知识文档与视图状态
  react.useEffect(() => {
    const applyLink = (): void => {
      const next = utils.readDeepLinkFromSearch();
      if (next.nav !== undefined && next.nav !== 'knowledge') return;
      setSelectedNodeId(next.doc ?? ''); setSelectedCategory(next.cat ?? '');
      setViewMode(next.view ?? 'board');
      if (next.layout !== undefined) setCanvasLayout(next.layout);
    };
    window.addEventListener(utils.DEEP_LINK_EVENT, applyLink); window.addEventListener('popstate', applyLink);
    return () => {
      window.removeEventListener(utils.DEEP_LINK_EVENT, applyLink); window.removeEventListener('popstate', applyLink);
    };
  }, []);

  // 选中节点、分类或画布形态变更时静默同步浏览器地址栏查询参数
  react.useEffect(() => {
    utils.syncDeepLinkToUrl({
      nav: 'knowledge', doc: selectedNodeId, cat: selectedCategory,
      view: viewMode, layout: viewMode === 'canvas' ? canvasLayout : undefined,
    });
  }, [selectedNodeId, selectedCategory, viewMode, canvasLayout]);

  const activeNode = react.useMemo(
    () => (selectedNodeId.length > 0 ? kbNodes.find((item) => item.id === selectedNodeId) : undefined),
    [kbNodes, selectedNodeId],
  );
  const activeNodeBotId = activeNode?.botId ?? '';

  // 当所选文档发生变化时，懒加载其归属机器人的检查台账与同 Bot 会话目录
  react.useEffect(() => {
    if (activeNodeBotId.length === 0) { setThinkingChecks([]); setSessionNodes([]); return undefined; }
    let cancelled = false;
    void Promise.all([
      apiClient.fetchThinkingGraph({ botId: activeNodeBotId, silent: true }).then((s) => s.checks, () => []),
      apiClient.fetchSessionMap({ botId: activeNodeBotId, limit: 120, includeArchived: true, silent: true })
        .then((s) => s.nodes, () => []),
    ]).then(([checks, sessions]) => {
      if (!cancelled) { setThinkingChecks(checks); setSessionNodes(sessions); }
    });
    return () => { cancelled = true; };
  }, [activeNodeBotId]);


  // 3. 聚合标签频次、索引映射与多维过滤结果
  const tagSelectOptions = react.useMemo(() => sidebarMod.buildKnowledgeTagOptions({ nodes: kbNodes }), [kbNodes]);
  const prioritizedTagNames = react.useMemo(() => {
    const content: string[] = []; const mastery: string[] = [];
    for (const o of tagSelectOptions) {
      if (MASTERY_TAG_SET.has(o.rawTag)) mastery.push(o.rawTag); else content.push(o.rawTag);
    }
    return [...content, ...mastery];
  }, [tagSelectOptions]);
  const botNameById = react.useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);
  const nodeTitleMap = react.useMemo(() => new Map(kbNodes.map((n) => [n.id, n.title])), [kbNodes]);
  const childCountMap = react.useMemo(
    () => sidebarMod.buildKnowChildCounts(kbNodes, new Set(nodeTitleMap.keys())), [kbNodes, nodeTitleMap],
  );
  const botSelectOpts = react.useMemo(() => bots.map((b) => ({ value: b.id, label: `${b.name} (${b.id})` })), [bots]);

  const baseFilteredNodes = react.useMemo(() => sidebarMod.filterAndSortKnowledgeNodes({
    nodes: kbNodes, selectedCategory, selectedTags, tagMatchMode, searchKeyword,
  }), [kbNodes, selectedCategory, selectedTags, tagMatchMode, searchKeyword]);
  const masteryCounts = react.useMemo(
    () => hierarchyLayout.countNodesByMastery({ nodes: baseFilteredNodes }), [baseFilteredNodes],
  );
  const sortedFilteredNodes = react.useMemo(
    () => sidebarMod.filterNodesByMastery({ nodes: baseFilteredNodes, masteryFilter }),
    [baseFilteredNodes, masteryFilter],
  );


  // 4. 新建知识、拖拽调整上级、筛选切换与会话定位处理器
  /** 打开新建知识弹窗（传入 parentNode 时预填父级挂接上下文）。 */
  const openCreateDialog = (p?: mapTypes.ThinkingNodeItem): void => setCreateDraft({
    ...INIT_CREATE_DRAFT, open: true,
    botId: p?.botId ?? (storeBotId || bots[0]?.id || 'default'),
    parentId: p?.id ?? '', parentTitle: p?.title ?? '',
  });

  /** 提交新建知识或子内容弹窗，乐观插入列表并直接跳转编辑。 */
  const handleSubmitCreate = async (): Promise<void> => {
    const cleanTitle = createDraft.title.trim();
    if (cleanTitle.length === 0 || createDraft.botId.length === 0 || createDraft.submitting) return;
    const tags = utils.normalizeTagList({ raw: createDraft.tagsText.split(/[,，\s]+/u) });
    setCreateDraft((prev) => ({ ...prev, submitting: true }));
    try {
      const saved = await saveKbNode({
        botId: createDraft.botId, parentId: createDraft.parentId, nodeType: 'knowledge', category: '知识',
        title: cleanTitle, mandatory: false, tags, summary: '', actor: 'human/manual',
      });
      setCreateDraft(INIT_CREATE_DRAFT);
      setKbNodes((prev) => (prev.some((i) => i.id === saved.id) ? prev : [saved, ...prev]));
      setSelectedNodeId(saved.id); void loadKbDocs(true); void antdMsg.success('已创建知识条目');
    } catch (err: unknown) {
      setCreateDraft((prev) => ({ ...prev, submitting: false }));
      void antdMsg.error(utils.extractErrorMessage({ err, fallback: '创建知识条目失败' }));
    }
  };

  /** 校验防环后拖拽调整知识节点所属上级，乐观更新列表并静默同步服务端。 */
  const handleReparentNode = async (input: { readonly nodeId: string; readonly nextParentId: string }) => {
    const target = kbNodes.find((n) => n.id === input.nodeId);
    const cleanNext = input.nextParentId.trim();
    if (target === undefined || target.parentId.trim() === cleanNext) return;
    if (!sidebarMod.isValidReparentTarget({ allNodes: kbNodes, nodeId: target.id, nextParentId: cleanNext })) {
      void antdMsg.warning('不能将知识挂载到自身或子孙条目下'); return;
    }
    try {
      const saved = await saveKbNode({
        id: target.id, botId: target.botId, title: target.title, parentId: cleanNext, actor: 'human/manual',
      });
      setKbNodes((prev) => prev.map((n) => (n.id === saved.id ? saved : n))); void loadKbDocs(true);
      if (cleanNext.length === 0) { void antdMsg.success(`已将「${target.title}」设为顶层知识`); return; }
      void antdMsg.success(`已将「${target.title}」挂载到「${nodeTitleMap.get(cleanNext) ?? cleanNext}」下`);
    } catch (err: unknown) { void antdMsg.error(utils.extractErrorMessage({ err, fallback: '调整所属上级失败' })); }
  };

  const handleToggleTag = (tag: string): void => setSelectedTags(
    (prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]),
  );
  const handleToggleTagMode = (): void => setTagMatchMode((prev) => (prev === 'or' ? 'and' : 'or'));
  const handleClearFilters = (): void => {
    setSelectedCategory(''); setSelectedTags([]); setTagMatchMode('and'); setSearchKeyword(''); setMasteryFilter('all');
  };
  const handleJumpSession = (input: { readonly botId: string; readonly sessionId: string }): void => {
    if (input.botId.length > 0) chatStoreMod.switchActiveBot({ botId: input.botId });
    setWorkspaceView({ view: 'chat' }); setActiveNav({ nav: 'bots' });
    locateSessionInStream({ sessionId: input.sessionId });
  };
  const handleNodesDeleted = ({ deletedIds }: { readonly deletedIds: readonly string[] }): void => {
    setKbNodes((prev) => prev.filter((item) => !deletedIds.includes(item.id)));
    if (deletedIds.includes(selectedNodeId)) setSelectedNodeId('');
  };

  const activeNodeBotName = activeNode !== undefined ? botNameById.get(activeNode.botId) : undefined;
  const cleanCategory = selectedCategory.trim();
  const hasFilters = cleanCategory.length > 0 || selectedTags.length > 0
    || searchKeyword.trim().length > 0 || masteryFilter !== 'all';
  let countChipText = String(kbNodes.length);
  if (sortedFilteredNodes.length !== kbNodes.length) {
    countChipText = `${String(sortedFilteredNodes.length)} / ${String(kbNodes.length)}`;
  }
  const hasActiveTagOrCat = selectedTags.length > 0 || cleanCategory.length > 0;
  let modalTitle = '新建知识条目';
  if (createDraft.parentTitle.length > 0) modalTitle = `在「${createDraft.parentTitle}」下新建子内容`;

  const renderSidebar = (closeOnPick: boolean): react.JSX.Element => (
    <sidebarMod.KnowledgeSidebar
      totalCount={kbNodes.length} allNodes={kbNodes} filteredNodes={sortedFilteredNodes}
      selectedNodeId={selectedNodeId} tagOptions={tagSelectOptions} selectedTags={selectedTags}
      tagMatchMode={tagMatchMode} selectedCategory={selectedCategory} searchKeyword={searchKeyword}
      loading={loadingKb} onChangeTags={({ tags }) => setSelectedTags(tags)} onToggleTagMatchMode={handleToggleTagMode}
      onChangeSearch={({ keyword }) => setSearchKeyword(keyword)} onOpenCreate={() => openCreateDialog()}
      onSelectNode={({ nodeId }) => { setSelectedNodeId(nodeId); if (closeOnPick) props.onCloseMobileSidebar(); }}
      onQuickAddChild={({ parentNode }) => {
        openCreateDialog(parentNode); if (closeOnPick) props.onCloseMobileSidebar();
      }}
      onReparentNode={(args) => void handleReparentNode(args)}
    />
  );

  const renderEditor = (node: mapTypes.ThinkingNodeItem, isDrawer: boolean): react.JSX.Element => (
    <KnowledgeEditorPane
      node={node} allNodes={kbNodes} allChecks={thinkingChecks} sessionNodes={sessionNodes}
      botName={activeNodeBotName} isDrawer={isDrawer} backLabel={isDrawer ? '收起详情' : undefined}
      onBackToBoard={() => setSelectedNodeId('')} onSelectNode={({ nodeId }) => setSelectedNodeId(nodeId)}
      onJumpSession={handleJumpSession} onDeleted={handleNodesDeleted} onGraphMutated={() => void loadKbDocs(true)}
    />
  );


  // 5. 渲染桌面/移动侧栏、统一顶栏、卡片墙、编辑器、画布与新建弹窗
  return (
    <div className="jb-workspace jb-know-workspace" aria-label="知识库管理工作台">
      <aside className={cx('jb-sidebar jb-know-sidebar', sidebarResize.isResizing, 'is-resizing')}
        style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }} aria-label="知识库目录侧边栏">
        {renderSidebar(false)}
        <div className={cx('jb-pane-resizer jb-pane-resizer--right', sidebarResize.isResizing, 'is-active')}
          role="separator" aria-orientation="vertical" aria-label="拖动调整知识库目录宽度（双击恢复默认）"
          title="拖动调整目录栏宽度，双击恢复默认"
          onPointerDown={sidebarResize.handlePointerDown} onDoubleClick={sidebarResize.handleResetWidth} />
      </aside>

      <Drawer title="知识库目录" placement="left" size={304} open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}>
        {renderSidebar(true)}
      </Drawer>

      <div className="jb-know-main">
        {/* 统一固定顶栏：计数徽章 + 列表/画布切换 + 搜索 + 清空/刷新/新建 */}
        <header className="jb-know-topbar" aria-label="知识库统一工具栏">
          <div className="jb-know-topbar__left">
            <span className="jb-mono-chip" aria-label="知识条目数量">{countChipText}</span>
            <div className="jb-know-view-switch" role="group" aria-label="切换知识库展示视图">
              <button type="button" className="jb-know-view-switch__btn" data-active={viewMode === 'board'}
                aria-pressed={viewMode === 'board'} onClick={() => { setViewMode('board'); setSelectedNodeId(''); }}>
                <AppstoreOutlined /><span>列表</span>
              </button>
              <button type="button" className="jb-know-view-switch__btn" data-active={viewMode === 'canvas'}
                aria-pressed={viewMode === 'canvas'} onClick={() => setViewMode('canvas')}>
                <PartitionOutlined /><span>画布</span>
              </button>
            </div>
          </div>
          <div className="jb-know-topbar__actions">
            <Input size="small" allowClear className="jb-know-topbar__search" prefix={<SearchOutlined />}
              placeholder="搜索知识标题、正文或 #标签…" aria-label="搜索知识库" value={searchKeyword}
              onChange={(ev) => setSearchKeyword(ev.target.value)} />
            {hasFilters && <Button size="small" icon={<ClearOutlined />} onClick={handleClearFilters}>清空</Button>}
            <Button size="small" icon={<ReloadOutlined />} loading={loadingKb}
              onClick={() => void loadKbDocs(false)}>刷新</Button>
            <Button size="small" type="primary" icon={<PlusOutlined />}
              onClick={() => openCreateDialog()}>新建知识</Button>
          </div>
        </header>

        {/* 列表卡片墙视图 */}
        {viewMode === 'board' && activeNode === undefined && (
          <main className="jb-know-board" aria-label="知识库卡片墙总览">
            <div className="jb-know-board__inner">
              <section className="jb-know-filter-deck" aria-label="标签视图与掌握度筛选">
                <div className="jb-know-filter-deck__row">
                  <div className="jb-know-filter-deck__cards">
                    <span className="jb-know-filter-deck__label"><TagsOutlined /><span>标签视图</span></span>
                    <CustomTagCardsBar prefKey="kbCustomCards" activeTags={selectedTags} activeTagMode={tagMatchMode}
                      activeCategory={selectedCategory} availableTags={prioritizedTagNames}
                      onApplyFilter={({ tags, tagMode, category }) => {
                        setSelectedTags(tags); setSelectedCategory(category ?? '');
                        if (tagMode !== undefined) setTagMatchMode(tagMode);
                      }} />
                  </div>
                  <div className="jb-know-filter-deck__mastery">
                    <KnowledgeMasteryFilterPills value={masteryFilter} counts={masteryCounts} compact
                      onChange={({ filter }) => setMasteryFilter(filter)} />
                  </div>
                </div>

                {hasActiveTagOrCat && (
                  <div className="jb-know-filter-deck__active" aria-label="当前已激活筛选条件">
                    <span className="jb-know-filter-deck__active-label">已选筛选</span>
                    {selectedTags.length > 1 && (
                      <button type="button" className="jb-tag-mode-btn" data-mode={tagMatchMode}
                        title="点击切换标签「且 / 或」组合逻辑" onClick={handleToggleTagMode}>
                        {tagMatchMode === 'or' ? '或' : '且'}
                      </button>
                    )}
                    {cleanCategory.length > 0 && (
                      <Tag color="blue" closable className="jb-know-active-filter-tag"
                        onClose={(ev) => { ev.preventDefault(); setSelectedCategory(''); }}>分类：{cleanCategory}</Tag>
                    )}
                    {selectedTags.map((tag) => (
                      <Tag key={tag} color="cyan" closable className="jb-know-active-filter-tag"
                        onClose={(ev) => { ev.preventDefault(); handleToggleTag(tag); }}>#{tag}</Tag>
                    ))}
                    <button type="button" className="jb-know-filter-deck__clear"
                      onClick={handleClearFilters}>清空筛选</button>
                  </div>
                )}
              </section>

              {loadingKb && kbNodes.length === 0 && (
                <div className="jb-know-board__empty"><Spin /><span>正在加载知识库文档…</span></div>
              )}
              {!loadingKb && kbNodes.length === 0 && (
                <div className="jb-know-board__empty">
                  <InboxOutlined className="jb-know-board__empty-icon" /><strong>知识库还是空的</strong>
                  <p>点击右上角「+ 新建知识」，或通过左侧文件夹树沉淀机器人规则与业务知识。</p>
                  <Button type="primary" icon={<PlusOutlined />} onClick={() => openCreateDialog()}>新建第一篇知识</Button>
                </div>
              )}
              {!loadingKb && kbNodes.length > 0 && sortedFilteredNodes.length === 0 && (
                <div className="jb-know-board__empty">
                  <SearchOutlined className="jb-know-board__empty-icon" /><strong>没有匹配当前筛选条件的知识卡片</strong>
                  <p>可放宽关键词、切换标签视图卡片，或点击下方按钮一键清空筛选。</p>
                  <Button size="small" icon={<ClearOutlined />} onClick={handleClearFilters}>清空筛选条件</Button>
                </div>
              )}

              {sortedFilteredNodes.length > 0 && (
                <div className="jb-know-board__grid" role="list" aria-label="知识卡片网格">
                  {sortedFilteredNodes.map((node) => {
                    const excerpt = extractCleanKnowExcerpt(node.summary, node.title, 120);
                    const childCount = childCountMap.get(node.id) ?? 0;
                    const relTime = utils.formatRelativeTimeLabel({ timestamp: sidebarMod.getKnowUpdateTime(node) });
                    let parentTitle: string | undefined;
                    if (node.parentId !== node.id) parentTitle = nodeTitleMap.get(node.parentId);
                    const botName = botNameById.get(node.botId) ?? node.botId;
                    const mastery = hierarchyLayout.resolveKnowledgeMastery({ tags: node.tags });
                    const hiddenTags = Math.max(0, node.tags.length - MAX_VISIBLE_CARD_TAGS);
                    const onCardKey = (ev: react.KeyboardEvent): void => {
                      if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) {
                        ev.preventDefault(); setSelectedNodeId(node.id);
                      }
                    };
                    return (
                      <article key={node.id} role="listitem" tabIndex={0} className="jb-know-card"
                        data-mastery={mastery} onClick={() => setSelectedNodeId(node.id)} onKeyDown={onCardKey}>
                        <div className="jb-know-card__top">
                          <div className="jb-know-card__heading">
                            <div className="jb-know-card__title-row">
                              <span className={`jb-know-dot jb-know-dot--${node.nodeType}`} aria-hidden="true" />
                              <h3 className="jb-know-card__title" title={node.title}>{node.title}</h3>
                            </div>
                            {(mastery !== 'normal' || parentTitle !== undefined) && (
                              <div className="jb-know-card__submeta">
                                <KnowledgeMasteryBadge mastery={mastery} compact />
                                {parentTitle !== undefined && (
                                  <span className="jb-know-card__parent" title={parentTitle}>↳ {parentTitle}</span>
                                )}
                              </div>
                            )}
                          </div>
                          <button type="button" className="jb-know-card__add-sub" title="为该知识新建子内容"
                            onClick={(ev) => { ev.stopPropagation(); openCreateDialog(node); }}>
                            <PlusOutlined /><span>子内容</span>
                          </button>
                        </div>
                        {excerpt.length > 0 && <p className="jb-know-card__excerpt">{excerpt}</p>}
                        {excerpt.length === 0 && (
                          <p className="jb-know-card__excerpt is-empty">暂无正文摘要，点击卡片查看或编辑详情…</p>
                        )}
                        <div className="jb-know-card__footer">
                          <div className="jb-know-card__tags">
                            {node.tags.slice(0, MAX_VISIBLE_CARD_TAGS).map((tag) => (
                              <button key={tag} type="button" className="jb-know-card__tag"
                                data-active={selectedTags.includes(tag)} title={`点击切换 #${tag} 标签筛选`}
                                onClick={(ev) => { ev.stopPropagation(); handleToggleTag(tag); }}>#{tag}</button>
                            ))}
                            {hiddenTags > 0 && <span className="jb-know-card__tag-more">+{String(hiddenTags)}</span>}
                          </div>
                          <div className="jb-know-card__meta">
                            {childCount > 0 && (
                              <span className="jb-know-card__children-pill" title={`包含 ${String(childCount)} 条子内容`}>
                                <FolderOutlined /><span>{String(childCount)}</span>
                              </span>
                            )}
                            {botName.length > 0 && <span className="jb-know-card__bot" title={botName}>{botName}</span>}
                            {relTime.length > 0 && <span className="jb-know-card__time">{relTime}</span>}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </main>
        )}

        {/* 宽屏沉浸式正文编辑视图 */}
        {viewMode === 'board' && activeNode !== undefined && renderEditor(activeNode, false)}

        {/* 多形态知识画布与右侧滑出编辑抽屉 */}
        {viewMode === 'canvas' && (
          <main className="jb-know-canvas-stage" aria-label="知识库多形态知识画布">
            <div className="jb-know-canvas-stage__body">
              <KnowledgeDotCanvas
                botId={activeBotId} thinkingNodes={baseFilteredNodes} tools={tools} checks={thinkingChecks}
                activeSessionId="" selectedDotId={selectedNodeId} loading={loadingKb}
                hasInspector={activeNode !== undefined} layoutMode={canvasLayout} defaultLayoutMode={canvasLayout}
                onChangeLayoutMode={({ mode }) => setCanvasLayout(mode)} defaultShowTools={false}
                masteryFilter={masteryFilter} onChangeMasteryFilter={({ filter }) => setMasteryFilter(filter)}
                onSelectDot={({ nodeId }) => setSelectedNodeId(nodeId)} onRefresh={() => void loadKbDocs(false)}
                onNodeCreated={({ nodeId }) => { void loadKbDocs(true); setSelectedNodeId(nodeId); }}
                onRequestCreate={() => openCreateDialog()}
              />
              {activeNode !== undefined && (
                <aside className={cx('jb-know-canvas-drawer', drawerResize.isResizing, 'is-resizing')}
                  style={{ width: drawerResize.width, flexBasis: drawerResize.width }}
                  aria-label="画布节点详情阅读与编辑抽屉">
                  <div className={cx('jb-pane-resizer jb-pane-resizer--left', drawerResize.isResizing, 'is-active')}
                    role="separator" aria-orientation="vertical"
                    aria-label="拖动调整右侧知识详情面板宽度（双击恢复默认）" title="拖动调整详情宽度，双击恢复默认"
                    onPointerDown={drawerResize.handlePointerDown} onDoubleClick={drawerResize.handleResetWidth} />
                  {renderEditor(activeNode, true)}
                </aside>
              )}
            </div>
          </main>
        )}
      </div>

      {/* 新建知识与子内容弹窗 */}
      <Modal title={modalTitle} open={createDraft.open} confirmLoading={createDraft.submitting}
        okText="创建并编辑" cancelText="取消" onOk={() => void handleSubmitCreate()}
        onCancel={() => { if (!createDraft.submitting) setCreateDraft(INIT_CREATE_DRAFT); }}
        okButtonProps={{ disabled: createDraft.title.trim().length === 0 || createDraft.botId.length === 0 }}>
        <div className="jb-modal-form">
          {createDraft.parentId.length === 0 && bots.length > 0 && (
            <div className="jb-modal-field">
              <label className="jb-modal-label">归属机器人</label>
              <Select<string> value={createDraft.botId} options={botSelectOpts}
                onChange={(botId) => setCreateDraft((p) => ({ ...p, botId }))} />
            </div>
          )}
          <div className="jb-modal-field">
            <label className="jb-modal-label">标题（{String(createDraft.title.length)}/60）</label>
            <Input maxLength={60} value={createDraft.title} placeholder="输入知识条目标题…"
              onChange={(ev) => setCreateDraft((p) => ({ ...p, title: ev.target.value }))} />
          </div>
          <div className="jb-modal-field">
            <label className="jb-modal-label">#标签（逗号或空格分隔）</label>
            <Input value={createDraft.tagsText} placeholder="例如：架构规范, 调试经验"
              onChange={(ev) => setCreateDraft((p) => ({ ...p, tagsText: ev.target.value }))} />
          </div>
        </div>
      </Modal>
    </div>
  );
}
