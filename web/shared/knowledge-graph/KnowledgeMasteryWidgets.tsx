/**
 * 积木 AI 知识库「掌握度徽章」与「一键掌握度筛选胶囊组」公共展示组件。
 * 1. `KnowledgeMasteryBadge`：渲染「✓ 已掌握·过一眼即可」（柔和绿）与「★ 重点精读」（琥珀金星）徽章。
 * 2. `KnowledgeMasteryFilterPills`：渲染「全部 / ★ 仅看需精读增量 / ✓ 已掌握略读」三态筛选胶囊组。
 * 3. 调用方：`KnowledgeDotCanvas.tsx` 及知识库卡片墙/树视图。
 */
import * as react from 'react';
import * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';

//==========================================================
// 属性契约与筛选项常量定义
//==========================================================

/** 掌握度徽章组件属性契约。 */
export interface KnowledgeMasteryBadgeProps {
  readonly tags?: readonly string[];                       /** 可选节点标签数组（用于自动推导掌握度） */
  readonly mastery?: hierarchyLayout.KnowledgeMasteryLevel; /** 可选直接传入的掌握度结果 */
  readonly compact?: boolean;                              /** 是否启用紧凑尺寸（用于窄卡片/树节点） */
}

/** 掌握度筛选胶囊组属性契约。 */
export interface KnowledgeMasteryFilterPillsProps {
  readonly value: hierarchyLayout.KnowledgeMasteryFilter; /** 当前激活筛选态 */
  readonly counts?: {
    readonly all: number;      /** 全部总数 */
    readonly focus: number;    /** 需精读数 */
    readonly mastered: number; /** 已掌握数 */
  };                                                      /** 可选各筛选项对应数量统计 */
  readonly compact?: boolean;                             /** 是否启用紧凑尺寸（画布顶栏用） */
  readonly onChange: (input: {
    readonly filter: hierarchyLayout.KnowledgeMasteryFilter; /** 目标筛选态 */
  }) => void;                                             /** 筛选态切换回调 */
}

/** 掌握度三态筛选胶囊按钮配置列表。 */
const MASTERY_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: hierarchyLayout.KnowledgeMasteryFilter; /** 筛选编码 */
  readonly label: string;                                 /** 展示文案 */
}> = [
  { value: 'all', label: '全部' },
  { value: 'focus', label: '★ 仅看需精读增量' },
  { value: 'mastered', label: '✓ 已掌握略读' },
];

//==========================================================
// 掌握度徽章与筛选胶囊组件
//==========================================================

/**
 * 渲染知识条目掌握度徽章（「✓ 已掌握·过一眼即可」或「★ 重点精读」，normal 态不渲染）。
 * @param props 节点标签或已计算掌握度与紧凑标志。
 * @returns 掌握度徽章 JSX 元素或 null。
 */
export function KnowledgeMasteryBadge(props: KnowledgeMasteryBadgeProps): react.JSX.Element | null {
  let level: hierarchyLayout.KnowledgeMasteryLevel = props.mastery ?? 'normal';
  if (props.mastery === undefined && props.tags !== undefined) {
    level = hierarchyLayout.resolveKnowledgeMastery({ tags: props.tags });
  }
  if (level === 'normal') return null;

  const isMastered = level === 'mastered';
  let cls = 'jb-know-mastery-badge jb-know-mastery-badge--focus';
  if (isMastered) cls = 'jb-know-mastery-badge jb-know-mastery-badge--mastered';
  const tip = isMastered ? '已掌握内容，过一眼即可' : '需重点精读的核心增量知识';
  return (
    <span className={cls} data-compact={props.compact === true} title={tip}>
      {isMastered ? '✓ 已掌握·过一眼即可' : '★ 重点精读'}
    </span>
  );
}

/**
 * 渲染一键掌握度筛选胶囊栏（全部 / ★ 仅看需精读增量 / ✓ 已掌握略读）。
 * @param props 当前筛选态、数量统计、紧凑态与切换回调。
 * @returns 掌握度筛选胶囊栏 JSX 元素。
 */
export function KnowledgeMasteryFilterPills(props: KnowledgeMasteryFilterPillsProps): react.JSX.Element {
  return (
    <div className="jb-know-mastery-filter" data-compact={props.compact === true} role="group" aria-label="按掌握度筛选知识条目">
      {MASTERY_FILTER_OPTIONS.map((opt) => {
        const active = props.value === opt.value;
        const count = props.counts?.[opt.value];
        return (
          <button
            key={opt.value} type="button" className="jb-know-mastery-pill"
            data-kind={opt.value} data-active={active} aria-pressed={active}
            onClick={() => props.onChange({ filter: active && opt.value !== 'all' ? 'all' : opt.value })}
          >
            <span>{opt.label}</span>
            {count !== undefined && <span className="jb-know-mastery-pill__count">{String(count)}</span>}
          </button>
        );
      })}
    </div>
  );
}
