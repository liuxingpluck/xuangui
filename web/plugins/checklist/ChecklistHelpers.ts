/**
 * 积木 AI 「工作清单 / 工作台」领域纯逻辑辅助工具模块（ChecklistHelpers）：
 * 1. 负责快速创建 `#标签` 解析、多标签交/并集筛选、全量标签频次聚合、Markdown 纯文本预览与防环父任务下拉；
 * 2. 通用标签归一化、相对时间格式化与错误提取统一复用 web/utils/CommonUtils.ts；
 * 3. 导出：parseQuickCreateInput、buildTagCloudCounts、filterChecklistItems、extractMarkdownPreview、
 *    buildChildCountMap、buildParentTaskOptions、ParsedQuickCreateResult、ParentTaskOption。
 * 调用方：ChecklistView.tsx、ChecklistTreeHelper.ts、web/mobile/views/checklist/*。
 */
import type { ChecklistItem, ChecklistStatusFilter, ChecklistTagCountItem } from '../../types/DomainTypes.ts';
import { normalizeTagList, normalizeTagText } from '../../utils/CommonUtils.ts';

//==========================================================
// 1. 常量与数据结构契约
//==========================================================

/** 快速创建文本中识别 `#标签` 令牌的正则表达式（要求位于行首或空白之后）。 */
const INLINE_HASH_TAG_RE = /(?:^|\s)#([^\s#]+)/gu;
/** 卡片正文纯文本预览默认最大保留字符数。 */
const DEFAULT_PREVIEW_MAX_LEN = 140;

/** 快速创建栏解析后的标题与标签结构。 */
export interface ParsedQuickCreateResult {
  readonly title: string;              /** 剥离 `#标签` 并压缩多余空白后的纯任务标题 */
  readonly tags: readonly string[];    /** 从输入文本中提取并去重后的标签数组（不含井号前缀） */
}

/** 父任务下拉选项条目结构（供移动端详情/新建弹窗共用）。 */
export interface ParentTaskOption {
  readonly value: string;    /** 父任务 ID（空串表示顶层根任务） */
  readonly label: string;    /** 下拉展示文案 */
}


//==========================================================
// 2. 快建解析、标签统计、多维筛选与摘要预览
//==========================================================

/** 解析单行快速创建输入，自动拆出任务标题与内联 `#标签` 集合。 */
export function parseQuickCreateInput(input: { readonly rawText: string }): ParsedQuickCreateResult {
  const trimmed = input.rawText.trim();
  if (trimmed.length === 0) return { title: '', tags: [] };
  const raw = [...trimmed.matchAll(INLINE_HASH_TAG_RE)].map((m) => m[1] ?? '').filter((t) => t.trim().length > 0);
  const title = trimmed.replace(INLINE_HASH_TAG_RE, ' ').replace(/\s+/gu, ' ').trim();
  return { title, tags: normalizeTagList({ raw }) };
}

/** 统计全部任务中每个 `#标签` 的出现频次，并按频次降序、字典序升序排列。 */
export function buildTagCloudCounts(
  input: { readonly items: readonly ChecklistItem[] },
): readonly ChecklistTagCountItem[] {
  // 1. 遍历所有任务的标签字段并归一化累加出现频次
  const counts = new Map<string, number>();
  for (const item of input.items) {
    item.tags.forEach((tag) => {
      const clean = normalizeTagText({ raw: tag });
      if (clean.length > 0) counts.set(clean, (counts.get(clean) ?? 0) + 1);
    });
  }


  // 2. 按频次降序、中文名称升序输出标签云统计数组
  return [...counts.entries()].map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.tag.localeCompare(b.tag, 'zh-CN')));
}

/** 按状态筛选、多标签组合（AND / OR）与实时关键词综合过滤工作清单任务。 */
export function filterChecklistItems(input: {
  readonly items: readonly ChecklistItem[]; readonly statusFilter: ChecklistStatusFilter;
  readonly selectedTags: readonly string[]; readonly tagMatchMode?: 'and' | 'or'; readonly searchKeyword: string;
}): readonly ChecklistItem[] {
  const kw = input.searchKeyword.trim().toLowerCase();
  const tagKw = kw.replace(/^#+/u, '');
  const isOr = input.tagMatchMode === 'or';
  return input.items.filter((it) => {
    if ((input.statusFilter === 'todo' && it.done) || (input.statusFilter === 'done' && !it.done)) return false;
    if (input.selectedTags.length > 0) {
      const has = (t: string): boolean => it.tags.includes(t);
      const ok = isOr ? input.selectedTags.some(has) : input.selectedTags.every(has);
      if (!ok) return false;
    }
    if (kw.length === 0) return true;
    if (it.title.toLowerCase().includes(kw) || it.content.toLowerCase().includes(kw)) return true;
    if (it.tags.some((t) => t.toLowerCase().includes(kw) || (tagKw.length > 0 && t.toLowerCase().includes(tagKw)))) {
      return true;
    }
    return it.blocks.some((b) => `${b.title}\n${b.author}\n${b.content}`.toLowerCase().includes(kw));
  });
}

/** 将 Markdown 正文剥离常见格式符号后提取为适合卡片 1~2 行展示的纯文本预览。 */
export function extractMarkdownPreview(input: { readonly markdownText: string; readonly maxLength?: number }): string {
  const raw = input.markdownText.trim();
  if (raw.length === 0) return '';
  let maxLen = DEFAULT_PREVIEW_MAX_LEN;
  if (input.maxLength !== undefined && input.maxLength > 0) maxLen = input.maxLength;
  const stripped = raw.replace(/```[\s\S]*?```/gu, ' [代码块] ').replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').replace(/`([^`]+)`/gu, '$1').replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*>\s?/gmu, '').replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gmu, '').replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/[*_~]+/gu, '').replace(/\s+/gu, ' ').trim();
  return stripped.length <= maxLen ? stripped : `${stripped.slice(0, maxLen).trimEnd()}…`;
}

//==========================================================
// 3. 父子任务计数与防环上级选项构造
//==========================================================

/** 统计每个任务挂载的直接子任务数量映射表。 */
export function buildChildCountMap(input: { readonly items: readonly ChecklistItem[] }): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const it of input.items) {
    const pId = it.parentId?.trim() ?? '';
    if (pId.length > 0) counts.set(pId, (counts.get(pId) ?? 0) + 1);
  }
  return counts;
}

/** 构造防成环的父任务下拉选项列表（自动排除自身及全部下级子孙任务）。 */
export function buildParentTaskOptions(input: {
  readonly items: readonly ChecklistItem[]; readonly currentItemId: string;
}): readonly ParentTaskOption[] {
  // 1. 新建场景（无 currentItemId）直接开放全部任务作为可选上级
  const toOption = (it: ChecklistItem): ParentTaskOption => (
    { value: it.id, label: it.done ? `[已完成] ${it.title}` : it.title }
  );
  const cleanCurrent = input.currentItemId.trim();
  if (cleanCurrent.length === 0) return [{ value: '', label: '顶层独立任务（无父任务）' }, ...input.items.map(toOption)];


  // 2. 构建父子邻接表并沿栈向下收集当前任务自身及全部子孙 ID 防止成环
  const kidsMap = new Map<string, string[]>();
  for (const it of input.items) {
    const pId = it.parentId?.trim() ?? '';
    if (pId.length > 0) kidsMap.set(pId, [...(kidsMap.get(pId) ?? []), it.id]);
  }
  const forbidden = new Set<string>();
  const stack = [cleanCurrent];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || forbidden.has(id)) continue;
    forbidden.add(id);
    stack.push(...(kidsMap.get(id) ?? []));
  }


  // 3. 过滤合法候选父任务并置顶「顶层独立任务」选项
  const rest = input.items.filter((it) => !forbidden.has(it.id)).map(toOption);
  return [{ value: '', label: '顶层独立任务（无父任务）' }, ...rest];
}
