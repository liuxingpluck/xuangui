/**
 * 积木 AI 思考强度选择、按模型隔离的作用域 Hook 与语义状态徽章共享组件（`ThinkingEffortSelect`）。
 * 1. 工具透传：重导出 `web/utils/DomainUtils.ts` 中的思考强度格式化、规整与持久化函数以保持调用方接口稳定。
 * 2. 下拉选择与 Hook：`useScopedThinkingEffort` 按 `作用域:模型` 记忆档位；`ThinkingEffortSelect` 仅展示模型真实支持档位。
 * 3. 状态徽章：`ThinkingEffortBadge` 在使用具体思考档位时呈现彩色短标签，无思考时按需展示灰色灯泡图标。
 * 4. 调用方：`ChatTurnCards.tsx`、`MapInspectorParts.tsx`、对话输入栏及工作区会话页。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as effortUtils from '../utils/DomainUtils.ts';

//==========================================================
// 纯函数透传与按作用域持久化 Hook（useScopedThinkingEffort）
//==========================================================

/** 透传导出思考强度纯函数工具，保持既有调用方导入契约稳定。 */
export const formatThinkingEffortLabel = effortUtils.formatThinkingEffortLabel;
export const formatThinkingEffortBadgeLabel = effortUtils.formatThinkingEffortBadgeLabel;
export const formatThinkingEffortTreeLabel = effortUtils.formatThinkingEffortTreeLabel;
export const normalizeThinkingEffort = effortUtils.normalizeThinkingEffort;
export const resolveDefaultThinkingEffort = effortUtils.resolveDefaultThinkingEffort;
export const resolveModelReasoningSpec = effortUtils.resolveModelReasoningSpec;
export const readSavedThinkingEffort = effortUtils.readSavedThinkingEffort;
export const saveThinkingEffort = effortUtils.saveThinkingEffort;

/**
 * 按「作用域:模型」管理并持久化思考强度的 React Hook（缺失或失效自动回落次高档）。
 * @param input 基础作用域键、当前模型标识、支持档位列表与推荐默认档位。
 * @returns 当前模型下生效的思考强度与更新持久化回调。
 */
export function useScopedThinkingEffort(input: {
  readonly scopeKey: string;                   /** 基础持久化作用域键 */
  readonly modelId?: string;                   /** 当前生效模型标识 */
  readonly reasoningLevels?: readonly string[]; /** 当前模型支持的思考强度档位列表 */
  readonly defaultLevel?: string;              /** 后端计算好的默认思考强度档位 */
}): {
  readonly thinkingEffort: types.ThinkingEffort | undefined;     /** 当前模型下实际生效的思考强度 */
  readonly setThinkingEffort: (next: types.ThinkingEffort) => void; /** 切换并持久化思考强度 */
} {
  // 1. 按作用域与模型构建持久化键，并随键变化同步本地记忆档位
  const storageScopeKey = effortUtils.buildScopedThinkingEffortKey({
    scopeKey: input.scopeKey, modelId: input.modelId,
  });
  const [scopedState, setScopedState] = react.useState<{
    readonly storageScopeKey: string;                 /** 记忆键 */
    readonly effort: types.ThinkingEffort | undefined; /** 记忆档位 */
  }>(() => ({
    storageScopeKey, effort: effortUtils.readSavedConcreteThinkingEffort({ scopeKey: storageScopeKey }),
  }));

  react.useEffect(() => {
    setScopedState({
      storageScopeKey, effort: effortUtils.readSavedConcreteThinkingEffort({ scopeKey: storageScopeKey }),
    });
  }, [storageScopeKey]);


  // 2. 结合当前模型可用档位与推荐默认值裁决实际生效档位，并暴露持久化写回回调
  const validLevels = react.useMemo(
    () => effortUtils.normalizeReasoningLevels({ levels: input.reasoningLevels }), [input.reasoningLevels],
  );
  const resolvedDefault = react.useMemo(
    () => effortUtils.resolveDefaultThinkingEffort({ levels: validLevels, defaultLevel: input.defaultLevel }),
    [validLevels, input.defaultLevel],
  );

  let savedCandidate = scopedState.effort;
  if (scopedState.storageScopeKey !== storageScopeKey) {
    savedCandidate = effortUtils.readSavedConcreteThinkingEffort({ scopeKey: storageScopeKey });
  }

  let currentEffort: types.ThinkingEffort | undefined;
  if (validLevels.length > 0) {
    currentEffort = resolvedDefault;
    if (savedCandidate !== undefined && validLevels.includes(savedCandidate)) currentEffort = savedCandidate;
  }

  const setThinkingEffort = react.useCallback((nextEffort: types.ThinkingEffort): void => {
    const normalized = effortUtils.normalizeThinkingEffort({ value: nextEffort });
    if (normalized === 'default') return;
    effortUtils.saveThinkingEffort({ scopeKey: storageScopeKey, effort: normalized });
    setScopedState({ storageScopeKey, effort: normalized });
  }, [storageScopeKey]);

  return { thinkingEffort: currentEffort, setThinkingEffort };
}

//==========================================================
// 思考强度下拉选择器与状态徽章组件
//==========================================================

/** 紧凑思考强度下拉选择器组件属性契约。 */
export interface ThinkingEffortSelectProps {
  readonly value?: types.ThinkingEffort;           /** 当前选中的思考强度枚举值 */
  readonly reasoningLevels?: readonly string[];    /** 当前模型支持的思考强度档位列表 */
  readonly defaultLevel?: string;                  /** 后端计算好的默认思考强度档位 */
  readonly disabled?: boolean;                     /** 是否禁用选择器 */
  readonly className?: string;                     /** 可选额外 CSS 类名 */
  readonly onChange: (next: types.ThinkingEffort) => void; /** 切换思考强度回调 */
}

/**
 * 渲染紧贴模型选择器的纯文字紧凑思考强度选择器（不支持时展示无思考图标）。
 * @param props 当前选中值、模型支持档位列表、默认档位与切换回调。
 * @returns 紧凑纯文字选择器或灰色无思考图标。
 */
export function ThinkingEffortSelect(props: ThinkingEffortSelectProps): react.JSX.Element | null {
  const validLevels = react.useMemo(
    () => effortUtils.normalizeReasoningLevels({ levels: props.reasoningLevels }), [props.reasoningLevels],
  );
  const options = react.useMemo(() => validLevels.map((effortKey) => ({
    value: effortKey, label: <span>{effortUtils.formatThinkingEffortLabel({ effort: effortKey })}</span>,
  })), [validLevels]);

  if (validLevels.length === 0) {
    return <span className="jb-thinking-none-icon" aria-label="无思考档位"><antdIcons.BulbOutlined /></span>;
  }

  let currentEffort = effortUtils.resolveDefaultThinkingEffort({
    levels: validLevels, defaultLevel: props.defaultLevel,
  });
  if (props.value !== undefined) {
    const norm = effortUtils.normalizeThinkingEffort({ value: props.value });
    if (norm !== 'default' && validLevels.includes(norm)) currentEffort = norm;
  }
  currentEffort = currentEffort ?? validLevels[0];
  let selectCls = 'jb-thinking-select';
  if (props.className?.trim()) selectCls = `jb-thinking-select ${props.className.trim()}`;

  return (
    <span
      className="jb-thinking-select-wrap" data-effort={currentEffort}
      data-muted={currentEffort === 'none' || currentEffort === 'off'}
    >
      <antd.Select<types.ThinkingEffort>
        size="small" className={selectCls} popupMatchSelectWidth={false} aria-label="选择思考强度"
        disabled={props.disabled === true} value={currentEffort} options={options}
        onChange={(val) => {
          const next = effortUtils.normalizeThinkingEffort({ value: val });
          if (next !== 'default') props.onChange(next);
        }}
      />
    </span>
  );
}

/** 助手气泡与会话元信息栏思考强度状态徽章属性契约。 */
export interface ThinkingEffortBadgeProps {
  readonly effort?: types.ThinkingEffort; /** 本轮实际使用的思考强度档位 */
  readonly compact?: boolean;             /** 是否使用极简紧凑尺寸 */
  readonly showMutedIconWhenNone?: boolean; /** 无思考档位时是否渲染极简灰色图标 */
}

/**
 * 渲染清爽思考强度状态徽章（有效档位展示彩色短徽章，无档位按需展示灰色灯泡图标）。
 * @param props 思考强度枚举、紧凑模式开关与无思考灰色图标开关。
 * @returns 思考强度状态徽章 JSX 元素或 null。
 */
export function ThinkingEffortBadge(props: ThinkingEffortBadgeProps): react.JSX.Element | null {
  let normalized: types.ThinkingEffort = 'default';
  if (props.effort !== undefined) normalized = effortUtils.normalizeThinkingEffort({ value: props.effort });
  const isDefault = normalized === 'default';
  if (normalized === 'none' || normalized === 'off' || (isDefault && props.showMutedIconWhenNone === true)) {
    return (
      <span className="jb-thinking-badge jb-thinking-badge--muted-icon" data-effort="none" aria-label="无思考档位">
        <antdIcons.BulbOutlined />
      </span>
    );
  }
  if (isDefault) return null;
  const shortLabel = effortUtils.formatThinkingEffortBadgeLabel({ effort: normalized });
  if (shortLabel.length === 0) return null;
  let badgeClass = `jb-thinking-badge jb-thinking-badge--${normalized}`;
  if (props.compact === true) badgeClass += ' jb-thinking-badge--compact';
  return <span className={badgeClass} data-effort={normalized}><span>{shortLabel}</span></span>;
}
