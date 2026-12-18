/**
 * 玄圭 AI 「工作清单」四象限视角组件（ChecklistQuadrantView）：
 * 1. 对齐滴答清单四象限极简布局：Ⅰ 重要且紧急（红）、Ⅱ 重要不紧急（琥珀）、Ⅲ 不重要但紧急（蓝）、Ⅳ 不重要不紧急（青绿）；
 * 2. 零后端 Schema 膨胀：纯标签驱动（#重要且紧急/#重要不紧急/#不重要但紧急/#不重要不紧急）+ 智能归类回退，支持跨象限拖拽与单象限内联快建；
 * 3. 单行高密度扫描：支持嵌套子任务原地展开/折叠、按「待推进 / 已完成」分组折叠，点击任意任务直进详情面板。
 */
import * as I from '@ant-design/icons';
import { App, Input } from 'antd';
import { useMemo, useState, type DragEvent, type JSX, type MouseEvent } from 'react';
import { useChecklistStore } from '../../stores/ChecklistStore.ts';
import type { ChecklistItem } from '../../types/DomainTypes.ts';
import { extractErrorMessage } from '../../utils/CommonUtils.ts';
import { parseQuickCreateInput } from './ChecklistHelpers.ts';
import * as checklistTree from './ChecklistTreeHelper.ts';


// ======================================= 1. 四象限元数据与纯标签分类逻辑 =======================================

export type ChecklistQuadrantKey = 'q1' | 'q2' | 'q3' | 'q4';

export interface QuadrantMeta {
  readonly key: ChecklistQuadrantKey;
  readonly roman: string;
  readonly title: string;
  readonly shortLabel: string;
  readonly canonicalTag: string;
  readonly tone: 'red' | 'amber' | 'blue' | 'teal';
}

export const CHECKLIST_QUADRANTS: readonly QuadrantMeta[] = [
  { key: 'q1', roman: 'Ⅰ', title: '重要且紧急', shortLabel: 'Ⅰ 重要紧急', canonicalTag: '重要且紧急', tone: 'red' },
  { key: 'q2', roman: 'Ⅱ', title: '重要不紧急', shortLabel: 'Ⅱ 重要不急', canonicalTag: '重要不紧急', tone: 'amber' },
  { key: 'q3', roman: 'Ⅲ', title: '不重要但紧急', shortLabel: 'Ⅲ 紧急次要', canonicalTag: '不重要但紧急', tone: 'blue' },
  { key: 'q4', roman: 'Ⅳ', title: '不重要不紧急', shortLabel: 'Ⅳ 从容储备', canonicalTag: '不重要不紧急', tone: 'teal' },
];

const QUADRANT_TAGS_ALL = new Set([
  '重要且紧急', '重要不紧急', '不重要但紧急', '不重要不紧急',
  '四象限1', '四象限2', '四象限3', '四象限4', 'p0', 'p1', 'p2', 'p3',
]);
const Q1_EXPLICIT = new Set(['重要且紧急', '四象限1', 'p0']);
const Q2_EXPLICIT = new Set(['重要不紧急', '四象限2', 'p1']);
const Q3_EXPLICIT = new Set(['不重要但紧急', '四象限3', 'p2']);
const Q4_EXPLICIT = new Set(['不重要不紧急', '四象限4', 'p3']);

const Q1_HINT_RE = /紧急|高优|重点|立刻|待老板决策|待老板拍板/u;
const Q4_HINT_RE = /暂缓|低优|未来规划|独立储备|生活|散心|旅游/u;
const Q3_HINT_RE = /随听提炼|日常|跟进|官网|操控电脑|桌面壳|通知/u;
const QUAD_TITLE_MAX = 20;

/** 推断单条工作清单任务所属的四象限键值（显式标签优先，缺失时按语义关键词平稳回退）。 */
export function resolveChecklistQuadrant(item: ChecklistItem): ChecklistQuadrantKey {
  for (const raw of item.tags) {
    const low = raw.trim().toLowerCase();
    if (Q1_EXPLICIT.has(low)) return 'q1';
    if (Q2_EXPLICIT.has(low)) return 'q2';
    if (Q3_EXPLICIT.has(low)) return 'q3';
    if (Q4_EXPLICIT.has(low)) return 'q4';
  }
  const joined = `${item.tags.join(' ')} ${item.title}`;
  if (Q1_HINT_RE.test(joined)) return 'q1';
  if (Q4_HINT_RE.test(joined)) return 'q4';
  if (Q3_HINT_RE.test(joined)) return 'q3';
  return 'q2';
}

/** 将任务的四象限标签替换为目标象限规范标签（保留其余业务标签不变）。 */
export function buildTagsForQuadrant(
  tags: readonly string[], targetQuad: ChecklistQuadrantKey,
): string[] {
  const meta = CHECKLIST_QUADRANTS.find((q) => q.key === targetQuad) ?? CHECKLIST_QUADRANTS[1];
  const rest = tags.filter((t) => !QUADRANT_TAGS_ALL.has(t.trim().toLowerCase()));
  return meta ? [meta.canonicalTag, ...rest] : rest;
}

/** 判断某标签是否为四象限系统标签（列表右侧副标签展示时自动跳过，避免重复）。 */
export function isQuadrantTag(tag: string): boolean {
  return QUADRANT_TAGS_ALL.has(tag.trim().toLowerCase());
}

function formatShortMonthDay(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  return `${String(d.getMonth() + 1)}月${String(d.getDate())}日`;
}

function clipTitle20(raw: string): { readonly title: string; readonly content?: string } {
  const chars = Array.from(raw.trim());
  if (chars.length <= QUAD_TITLE_MAX) return { title: raw.trim() };
  return { title: chars.slice(0, QUAD_TITLE_MAX).join('').trim(), content: raw.trim() };
}


// ======================================= 2. 单象限任务行与子任务渲染子组件 =======================================

/** 只为直接命中的任务建树。子项随可见根项归类，父项缺席时子项独立成根。 */
export function buildChecklistQuadrants(items: readonly ChecklistItem[], collapsedIds: ReadonlySet<string>) {
  const rows = checklistTree.buildChecklistTreeRows({
    items, statusFilter: 'all', selectedTags: [], searchKeyword: '', collapsedIds,
  });
  const makeBucket = () => ({
    todo: [] as checklistTree.ChecklistTreeRow[], done: [] as checklistTree.ChecklistTreeRow[],
    todoCount: 0, doneCount: 0,
  });
  const buckets = { q1: makeBucket(), q2: makeBucket(), q3: makeBucket(), q4: makeBucket() };
  let group: checklistTree.ChecklistTreeRow[] = [];
  for (const row of rows) {
    if (row.depth === 0) {
      const bucket = buckets[resolveChecklistQuadrant(row.item)];
      const size = row.stats.subtaskTotal + 1;
      if (row.item.done) bucket.doneCount += size;
      else bucket.todoCount += size;
      group = row.item.done ? bucket.done : bucket.todo;
    }
    group.push(row);
  }
  return buckets;
}


interface QuadRowProps {
  readonly row: checklistTree.ChecklistTreeRow;
  readonly tone: QuadrantMeta['tone'];
  readonly togglingId: string;
  readonly selectedItemId: string;
  readonly onToggleDone: (ev: MouseEvent<HTMLButtonElement>, item: ChecklistItem) => Promise<void>;
  readonly onToggleCollapse: (ev: MouseEvent<HTMLButtonElement>, id: string) => void;
  readonly onSelect: (id: string) => void;
  readonly onDragStartItem: (ev: DragEvent<HTMLElement>, itemId: string) => void;
}

function QuadrantTaskRow(p: QuadRowProps): JSX.Element {
  const { item, depth, stats, hasChildren, isCollapsed } = p.row;
  const primaryTag = item.tags.find((t) => !isQuadrantTag(t)) ?? '';
  const dateText = formatShortMonthDay(item.updatedAt);

  return (
    <div className="jb-chk-quad-node" style={{ paddingInlineStart: Math.min(depth, 5) * 14 }}>
      <div
        className={depth === 0 ? 'jb-chk-quad-row' : 'jb-chk-quad-row is-sub'}
        data-done={item.done}
        data-active={item.id === p.selectedItemId}
        draggable={depth === 0}
        onDragStart={(ev) => p.onDragStartItem(ev, item.id)}
        onClick={() => p.onSelect(item.id)}
      >
        {hasChildren && (
          <button
            type="button"
            className="jb-chk-quad-row__fold"
            aria-label={isCollapsed ? '展开子任务' : '折叠子任务'}
            onClick={(ev) => p.onToggleCollapse(ev, item.id)}
          >
            {isCollapsed && <I.CaretRightOutlined />}
            {!isCollapsed && <I.CaretDownOutlined />}
          </button>
        )}
        {!hasChildren && <span className="jb-chk-quad-row__fold-spacer" />}
        <button
          type="button"
          className="jb-chk-quad-check"
          data-tone={p.tone}
          data-checked={item.done}
          disabled={p.togglingId === item.id}
          aria-label={item.done ? '重新标为未完成' : '标记已完成'}
          onClick={(ev) => void p.onToggleDone(ev, item)}
        >
          {item.done && <I.CheckOutlined />}
        </button>
        <span className="jb-chk-quad-row__title">{item.title}</span>
        {hasChildren && (
          <span className="jb-chk-quad-row__subcnt">
            {String(stats.directDone)}/{String(stats.directTotal)}
          </span>
        )}
        <span className="jb-chk-quad-row__right">
          {primaryTag.length > 0 && <span className="jb-chk-quad-row__tag">{primaryTag}</span>}
          {dateText.length > 0 && <span className="jb-chk-quad-row__date">{dateText}</span>}
        </span>
      </div>
    </div>
  );
}


// ======================================= 3. 四象限 2×2 矩阵主组件 =======================================

export interface ChecklistQuadrantViewProps {
  readonly items: readonly ChecklistItem[];
  readonly togglingId: string;
  readonly selectedItemId: string;
  readonly onToggleDone: (ev: MouseEvent<HTMLButtonElement>, item: ChecklistItem) => Promise<void>;
}

/** 渲染工作清单 2×2 四象限极简高密度矩阵视角（支持拖拽换象限与原地快建）。 */
export function ChecklistQuadrantView(props: ChecklistQuadrantViewProps): JSX.Element {
  const { message: antdMsg } = App.useApp();
  const selectItem = useChecklistStore((s) => s.selectItem);
  const createItem = useChecklistStore((s) => s.createItem);
  const updateItem = useChecklistStore((s) => s.updateItem);

  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [doneGroupClosed, setDoneGroupClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [addingQuad, setAddingQuad] = useState<ChecklistQuadrantKey | ''>('');
  const [draftText, setDraftText] = useState('');
  const [creating, setCreating] = useState(false);
  const [dragOverQuad, setDragOverQuad] = useState<ChecklistQuadrantKey | ''>('');

  const buckets = useMemo(
    () => buildChecklistQuadrants(props.items, collapsedIds), [props.items, collapsedIds],
  );

  const handleToggleCollapse = (ev: MouseEvent<HTMLButtonElement>, id: string): void => {
    ev.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleDoneGroup = (qKey: string): void => {
    setDoneGroupClosed((prev) => {
      const next = new Set(prev);
      if (next.has(qKey)) next.delete(qKey);
      else next.add(qKey);
      return next;
    });
  };

  const handleQuickAddInQuad = async (q: QuadrantMeta): Promise<void> => {
    const raw = draftText.trim();
    if (creating || raw.length === 0) return;
    const parsed = parseQuickCreateInput({ rawText: raw });
    if (parsed.title.length === 0) return;
    setCreating(true);
    try {
      const clipped = clipTitle20(parsed.title);
      const tags = buildTagsForQuadrant(parsed.tags, q.key);
      await createItem({
        title: clipped.title, content: clipped.content, tags, done: false, openDetail: false,
      });
      setDraftText('');
      setAddingQuad('');
      void antdMsg.success(`已添加到「${q.title}」`);
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '创建象限任务失败' }));
    } finally { setCreating(false); }
  };

  const handleDragStart = (ev: DragEvent<HTMLElement>, itemId: string): void => {
    ev.dataTransfer.setData('text/plain', itemId);
    ev.dataTransfer.effectAllowed = 'move';
  };

  const handleDropOnQuad = async (ev: DragEvent<HTMLElement>, targetQuad: QuadrantMeta): Promise<void> => {
    ev.preventDefault();
    setDragOverQuad('');
    const draggedId = ev.dataTransfer.getData('text/plain').trim();
    if (draggedId.length === 0) return;
    const targetItem = props.items.find((it) => it.id === draggedId);
    if (targetItem === undefined) return;
    if (resolveChecklistQuadrant(targetItem) === targetQuad.key) return;
    try {
      await updateItem({ id: targetItem.id, tags: buildTagsForQuadrant(targetItem.tags, targetQuad.key) });
      void antdMsg.success(`已移至「${targetQuad.roman} ${targetQuad.title}」`);
    } catch (err: unknown) {
      void antdMsg.error(extractErrorMessage({ err, fallback: '调整任务象限失败' }));
    }
  };

  return (
    <div className="jb-chk-quad-matrix" role="region" aria-label="工作清单四象限视图">
      {CHECKLIST_QUADRANTS.map((q) => {
        const bucket = buckets[q.key];
        const totalInQuad = bucket.todoCount + bucket.doneCount;
        const isAdding = addingQuad === q.key;
        const isDragOver = dragOverQuad === q.key;
        const doneClosed = doneGroupClosed.has(q.key);
        return (
          <section
            key={q.key}
            className="jb-chk-quad-panel"
            data-tone={q.tone}
            data-drag-over={isDragOver}
            onDragOver={(ev) => { ev.preventDefault(); if (dragOverQuad !== q.key) setDragOverQuad(q.key); }}
            onDragLeave={() => { if (dragOverQuad === q.key) setDragOverQuad(''); }}
            onDrop={(ev) => void handleDropOnQuad(ev, q)}
          >
            <header className="jb-chk-quad-panel__head">
              <div className="jb-chk-quad-panel__title-wrap">
                <span className="jb-chk-quad-badge" data-tone={q.tone}>{q.roman}</span>
                <span className="jb-chk-quad-panel__title" data-tone={q.tone}>{q.title}</span>
                <span className="jb-chk-quad-panel__count">{String(totalInQuad)}</span>
              </div>
              <button
                type="button"
                className="jb-chk-quad-panel__add"
                title={`在「${q.title}」快速新建任务`}
                onClick={() => { setAddingQuad(isAdding ? '' : q.key); setDraftText(''); }}
              >
                <I.PlusOutlined />
              </button>
            </header>

            {isAdding && (
              <div className="jb-chk-quad-quick">
                <Input
                  size="small"
                  autoFocus
                  disabled={creating}
                  value={draftText}
                  placeholder={`添加「${q.title}」任务（支持 #标签，回车即建）…`}
                  onChange={(ev) => setDraftText(ev.target.value)}
                  onPressEnter={(ev) => {
                if (!ev.nativeEvent.isComposing) void handleQuickAddInQuad(q);
              }}
                  onKeyDown={(ev) => {
                    if (ev.nativeEvent.isComposing) return;
                    if (ev.key === 'Escape') setAddingQuad('');
                  }}
                />
              </div>
            )}

            <div className="jb-chk-quad-panel__body">
              {totalInQuad === 0 && (
                <div className="jb-chk-quad-empty">暂无任务，可点右上角 + 新建或从其他象限拖入</div>
              )}

              {bucket.todo.length > 0 && (
                <div className="jb-chk-quad-group">
                  <div className="jb-chk-quad-group__label">
                    <span>待推进</span>
                    <span className="jb-chk-quad-group__cnt">{String(bucket.todoCount)}</span>
                  </div>
                  {bucket.todo.map((it) => (
                    <QuadrantTaskRow
                      key={it.item.id}
                      row={it}
                      tone={q.tone}
                      togglingId={props.togglingId}
                      selectedItemId={props.selectedItemId}
                      onToggleDone={props.onToggleDone}
                      onToggleCollapse={handleToggleCollapse}
                      onSelect={(itemId) => selectItem({ itemId })}
                      onDragStartItem={handleDragStart}
                    />
                  ))}
                </div>
              )}

              {bucket.done.length > 0 && (
                <div className="jb-chk-quad-group is-done-group">
                  <button
                    type="button"
                    className="jb-chk-quad-group__label is-btn"
                    onClick={() => handleToggleDoneGroup(q.key)}
                  >
                    {doneClosed && <I.CaretRightOutlined />}
                    {!doneClosed && <I.CaretDownOutlined />}
                    <span>已完成</span>
                    <span className="jb-chk-quad-group__cnt">{String(bucket.doneCount)}</span>
                  </button>
                  {!doneClosed && bucket.done.map((it) => (
                    <QuadrantTaskRow
                      key={it.item.id}
                      row={it}
                      tone={q.tone}
                      togglingId={props.togglingId}
                      selectedItemId={props.selectedItemId}
                      onToggleDone={props.onToggleDone}
                      onToggleCollapse={handleToggleCollapse}
                      onSelect={(itemId) => selectItem({ itemId })}
                      onDragStartItem={handleDragStart}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
