/**
 * 积木 AI 共用对话流消息卡片原语与可折叠工具调用卡片组件。
 * 1. 核心原语：提供用户气泡（`UserTurnCard`）、助手回复（`AssistantTurnCard`）、独立工具回执与运行等待胶囊。
 * 2. 工具折叠卡：`ToolExecutionList` 头部展示精简入参摘要，展开查看美化 JSON 入参/返回结果并支持一键复制。
 * 3. 挂载方：`MessageBubble.tsx`、`TurnSubCards.tsx`、`WorkspaceChatTurnList.tsx`、`MapInspectorParts.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as markdownBody from './MarkdownBody.tsx';
import * as thinkingEffortSelect from './ThinkingEffortSelect.tsx';

//==========================================================
// 常量定义与可折叠工具调用卡片列表（ToolExecutionList）
//==========================================================

/** 移动端长按阈值、容差与工具参数单行摘要上限常量。 */
const LONG_PRESS_DURATION_MS = 450;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;
const COMPACT_ARGS_MAX_CHARS = 96;
const COMPACT_ARGS_MAX_KEYS = 3;

/** 工具执行卡片列表组件属性。 */
export interface ToolExecutionListProps {
  readonly tools: readonly types.PairedToolExecution[]; /** 已配对的工具调用与执行结果数组 */
  readonly compact?: boolean;                           /** 是否启用紧凑间距模式 */
}

/**
 * 将单个参数值格式化为适合单行头部展示的精简文本。
 * @param val 原始参数值。
 * @returns 截断后的精简单行值文本。
 */
function formatArgValuePreview(val: unknown): string {
  if (typeof val === 'string') {
    const oneLine = val.replace(/\s+/gu, ' ').trim();
    return oneLine.length > 36 ? `"${oneLine.slice(0, 36)}…"` : `"${oneLine}"`;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val === null || val === undefined) return 'null';
  try {
    const raw = JSON.stringify(val);
    if (typeof raw !== 'string') return '';
    return raw.length > 36 ? `${raw.slice(0, 36)}…` : raw;
  } catch {
    return '[对象]';
  }
}

/**
 * 提取工具入参字典的前若干关键字段生成头部精简单行摘要。
 * @param args 结构化工具入参字典。
 * @returns 单行参数摘要文本（空对象返回「无入参」）。
 */
function buildCompactArgsSummary(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return '无入参';
  const parts: string[] = [];
  for (let idx = 0; idx < Math.min(entries.length, COMPACT_ARGS_MAX_KEYS); idx += 1) {
    const pair = entries[idx];
    if (pair !== undefined) parts.push(`${pair[0]}=${formatArgValuePreview(pair[1])}`);
  }
  if (entries.length > COMPACT_ARGS_MAX_KEYS) parts.push(`+${String(entries.length - COMPACT_ARGS_MAX_KEYS)} 项`);
  const joined = parts.join(', ');
  return joined.length > COMPACT_ARGS_MAX_CHARS ? `${joined.slice(0, COMPACT_ARGS_MAX_CHARS)}…` : joined;
}

/**
 * 安全序列化工具入参或美化 JSON 格式的工具返回文本。
 * @param raw 待格式化的对象或原始输出文本。
 * @returns 适合阅读的缩进文本。
 */
function formatPrettyJsonOrText(raw: Record<string, unknown> | string): string {
  if (typeof raw !== 'string') {
    try {
      const formatted: unknown = JSON.stringify(raw, null, 2);
      return typeof formatted === 'string' ? formatted : '{}';
    } catch {
      return '{}';
    }
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '（空返回）';
  const looksJson = (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (!looksJson) return raw;
  try {
    const pretty: unknown = JSON.stringify(JSON.parse(trimmed), null, 2);
    return typeof pretty === 'string' ? pretty : raw;
  } catch {
    return raw;
  }
}

/**
 * 渲染单张可折叠的工具执行详情卡片（含头部摘要、JSON 入参与完整返回结果）。
 * @param props 单条配对工具数据与紧凑样式开关。
 * @returns 单张工具执行卡片 JSX 元素。
 */
function SingleToolExecCard(props: {
  readonly tool: types.PairedToolExecution; /** 单条已配对工具执行记录 */
  readonly compact: boolean;                /** 是否使用紧凑间距样式 */
}): react.JSX.Element {
  // 1. 初始化展开状态并计算工具执行状态标签与卡片样式类名
  const { message: antdMsg } = antd.App.useApp();
  const [expanded, setExpanded] = react.useState<boolean>(false);
  const { tool } = props;

  let statusColor = 'processing';
  let statusText = '待返回';
  if (tool.isError) {
    statusColor = 'error';
    statusText = '失败';
  } else if (tool.hasResult) {
    statusColor = 'success';
    statusText = '成功';
  }
  let cardClass = 'jb-tool-exec';
  if (tool.isError) cardClass += ' jb-tool-exec--error';
  if (props.compact) cardClass += ' jb-tool-exec--compact';


  // 2. 按需格式化入参摘要、完整 JSON 入参与返回结果并封装复制回调
  const compactArgs = react.useMemo(() => buildCompactArgsSummary(tool.arguments), [tool.arguments]);
  const prettyArgs = react.useMemo(
    () => (expanded ? formatPrettyJsonOrText(tool.arguments) : ''), [expanded, tool.arguments],
  );
  const formattedResult = react.useMemo(() => {
    if (!expanded || !tool.hasResult || tool.resultText === undefined) return '';
    return formatPrettyJsonOrText(tool.resultText);
  }, [expanded, tool.hasResult, tool.resultText]);

  /** 复制指定代码区文本并弹出轻量反馈。 */
  const handleCopy = (text: string, label: string): void => {
    void commonUtils.copyTextSafe({ text }).then((ok) => {
      if (ok) void antdMsg.success(`已复制${label}`);
    });
  };


  // 3. 渲染可折叠单工具执行卡片头与展开后的入参/返回详情面板
  return (
    <div className={cardClass} data-expanded={expanded} onClick={(ev) => ev.stopPropagation()}>
      <button
        type="button" className="jb-tool-exec__head" aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="jb-tool-exec__caret" aria-hidden="true">
          {expanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}
        </span>
        <antdIcons.ToolOutlined className="jb-tool-exec__icon" />
        <span className="jb-tool-exec__name">{tool.name}</span>
        <antd.Tag color={statusColor} className="jb-tool-exec__status">{statusText}</antd.Tag>
        <span className="jb-tool-exec__args-preview" title={compactArgs}>{compactArgs}</span>
      </button>

      {expanded && (
        <div className="jb-tool-exec__body">
          <div className="jb-tool-exec__section">
            <div className="jb-tool-exec__section-head">
              <span>请求入参（JSON）</span>
              <antd.Button
                type="text" size="small" icon={<antdIcons.CopyOutlined />}
                onClick={() => handleCopy(prettyArgs, '工具入参')}
              >
                复制
              </antd.Button>
            </div>
            <pre className="jb-tool-exec__pre">{prettyArgs}</pre>
          </div>
          <div className="jb-tool-exec__section">
            <div className="jb-tool-exec__section-head">
              <span>返回结果</span>
              {tool.hasResult && (
                <antd.Button
                  type="text" size="small" icon={<antdIcons.CopyOutlined />}
                  onClick={() => handleCopy(formattedResult, '工具返回结果')}
                >
                  复制
                </antd.Button>
              )}
            </div>
            {tool.hasResult && (
              <pre className="jb-tool-exec__pre jb-tool-exec__pre--result">{formattedResult}</pre>
            )}
            {!tool.hasResult && <div className="jb-tool-exec__empty">尚未收到该工具调用的返回结果</div>}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 渲染配对后的工具调用与返回结果折叠卡片列表。
 * 挂载方：ChatTurnCards.tsx、MapInspectorParts.tsx。
 * @param props 配对工具列表与紧凑展示开关。
 * @returns 工具调用卡片集合 JSX 元素，空列表返回 null。
 */
export function ToolExecutionList(props: ToolExecutionListProps): react.JSX.Element | null {
  if (props.tools.length === 0) return null;
  const isCompact = props.compact === true;
  return (
    <div className="jb-traces-wrap">
      {props.tools.map((tool) => <SingleToolExecCard key={tool.id} tool={tool} compact={isCompact} />)}
    </div>
  );
}

//==========================================================
// 长按手势 Hook 与 4 类共用对话流卡片原语
//==========================================================

/**
 * 封装移动端无扰长按手势探测器（未传入 onLongPress 时零开销，拖动超过 10px 自动取消）。
 * @param onLongPress 长按命中回调。
 * @returns 可直接展开到卡片容器的 Touch 事件处理器。
 */
function useLongPressGesture(onLongPress: (() => void) | undefined): {
  readonly onTouchStart?: (ev: react.TouchEvent) => void; /** 触摸按下 */
  readonly onTouchMove?: (ev: react.TouchEvent) => void;  /** 触摸滑动 */
  readonly onTouchEnd?: () => void;                       /** 触摸松开 */
  readonly onTouchCancel?: () => void;                    /** 触摸中断 */
} {
  // 1. 维护长按计时器、起点坐标与卸载清理副作用
  const timerRef = react.useRef<number | null>(null);
  const startPosRef = react.useRef<{
    readonly x: number; /** 起始横坐标 */
    readonly y: number; /** 起始纵坐标 */
  } | null>(null);

  const clearTimer = react.useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPosRef.current = null;
  }, []);

  react.useEffect(() => () => clearTimer(), [clearTimer]);
  if (onLongPress === undefined) return {};


  // 2. 返回单指按下、移动容差取消与抬起清理的 Touch 事件处理器集合
  return {
    onTouchStart: (ev: react.TouchEvent): void => {
      const t = ev.touches.length === 1 ? ev.touches[0] : undefined;
      if (t === undefined) return;
      clearTimer();
      startPosRef.current = { x: t.clientX, y: t.clientY };
      timerRef.current = window.setTimeout(() => {
        clearTimer();
        onLongPress();
      }, LONG_PRESS_DURATION_MS);
    },
    onTouchMove: (ev: react.TouchEvent): void => {
      const start = startPosRef.current;
      const t = ev.touches[0];
      if (start !== null && t !== undefined) {
        if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE_PX) clearTimer();
      }
    },
    onTouchEnd: clearTimer,
    onTouchCancel: clearTimer,
  };
}

/** 对话卡片公共外层属性。 */
interface BaseTurnCardProps {
  readonly className?: string;        /** 外层容器自定义样式类名 */
  readonly traceActive?: boolean;     /** 是否处于执行轨迹选中高亮态 */
  readonly located?: boolean;         /** 是否处于会话地图定位高亮态 */
  readonly jumpHighlighted?: boolean; /** 是否处于原消息/回复跳转短暂高亮态 */
  readonly onClick?: () => void;      /** 点击整行消息容器回调 */
}

/** 共用用户消息气泡卡片组件属性。 */
export interface UserTurnCardProps extends BaseTurnCardProps {
  readonly quoteLine?: react.ReactNode;                             /** 可选前导原提问引用提示 */
  readonly mentionHeader?: react.ReactNode;                         /** 可选气泡顶部 @ 提及徽章区 */
  readonly typingIndicator?: react.ReactNode;                       /** 可选气泡下方实时处理中提示行 */
  readonly markdownText: string;                                    /** 用户消息正文 Markdown 文本 */
  readonly wrapBubble?: (el: react.JSX.Element) => react.ReactElement; /** 可选气泡外层包装函数 */
  readonly clockStr?: string;                                       /** 可选本地格式化时钟文本 */
  readonly footerExtra?: react.ReactNode;                           /** 可选底栏追加操作或状态元素 */
  readonly onLongPress?: () => void;                                /** 可选移动端长按气泡回调 */
}

/** 共用助手回复卡片组件属性。 */
export interface AssistantTurnCardProps extends BaseTurnCardProps {
  readonly botName: string;                                         /** 当前回复归属机器人展示名称 */
  readonly model?: string;                                          /** 可选本次回复生效模型标识 */
  readonly modelTitle?: string;                                     /** 可选模型徽章悬停提示文案 */
  readonly thinkingEffort?: types.ThinkingEffort;                   /** 可选本轮思考强度档位 */
  readonly statusTagLabel?: string;                                 /** 可选异常或终止状态标签文案 */
  readonly statusTagColor?: string;                                 /** 可选异常或终止状态标签颜色 */
  readonly clockStr?: string;                                       /** 可选回复时间短文本 */
  readonly headActions?: react.ReactNode;                           /** 可选底部右侧快捷操作按钮区 */
  readonly quoteLine?: react.ReactNode;                             /** 可选前导原提问引用提示 */
  readonly tools?: readonly types.PairedToolExecution[];            /** 可选本轮配对工具执行列表 */
  readonly compactTools?: boolean;                                  /** 工具执行卡片是否启用紧凑布局 */
  readonly markdownText: string;                                    /** 助手回复 Markdown 正文文本 */
  readonly wrapCard?: (el: react.JSX.Element) => react.ReactElement; /** 可选卡片主体外层包装函数 */
  readonly footerContent?: react.ReactNode;                         /** 可选卡片底部栏扩展链接节点 */
  readonly onLongPress?: () => void;                                /** 可选移动端长按卡片回调 */
}

/** 共用独立工具返回回执卡片组件属性。 */
export interface ToolResultTurnCardProps extends BaseTurnCardProps {
  readonly statusLabel: string;       /** 工具状态说明文案 */
  readonly statusTagColor?: string;   /** 可选工具状态 AntD Tag 色彩 */
  readonly callLabel?: string;        /** 可选关联工具调用 ID 标签 */
  readonly metaExtra?: react.ReactNode; /** 可选头部右侧附加元信息元素 */
  readonly clockStr?: string;         /** 可选本地格式化时钟文本 */
  readonly isError?: boolean;         /** 工具调用是否返回错误 */
  readonly text: string;              /** 工具输出正文文本 */
}

/** 共用运行中并发迷你胶囊组件属性。 */
export interface RunningStatusTurnCardProps extends BaseTurnCardProps {
  readonly ariaLabel: string;                     /** 胶囊无障碍朗读标签 */
  readonly quoteLine?: react.ReactNode;           /** 可选前导原提问引用提示 */
  readonly fallbackLabel?: string;                /** 模型标识未就绪时的兜底短文案 */
  readonly model?: string;                        /** 可选正在执行的模型标识 */
  readonly modelTitle?: string;                   /** 可选模型胶囊悬停提示文案 */
  readonly thinkingEffort?: types.ThinkingEffort; /** 可选当前运行会话的思考强度档位 */
  readonly actions?: react.ReactNode;             /** 可选右侧轻量图标按钮组 */
}

/**
 * 渲染共用用户消息气泡卡片（含可选引用条、右键菜单包装与底栏）。
 * 挂载方：MessageBubble.tsx、WorkspaceChatTurnList.tsx。
 * @param props 用户气泡内容与交互回调属性。
 * @returns 用户消息气泡 JSX 元素。
 */
export function UserTurnCard(props: UserTurnCardProps): react.JSX.Element {
  const longPressHandlers = useLongPressGesture(props.onLongPress);
  let outerClass = 'jb-turn jb-turn--user';
  if (props.className && props.className.length > 0) outerClass = props.className;
  const rawBubble = (
    <div className="jb-user-bubble" {...longPressHandlers}>
      {props.quoteLine}
      {props.mentionHeader}
      {props.markdownText.length > 0 && <markdownBody.MarkdownBody markdownText={props.markdownText} />}
    </div>
  );
  const bubbleEl = props.wrapBubble !== undefined ? props.wrapBubble(rawBubble) : rawBubble;

  return (
    <div
      className={outerClass} data-trace-active={props.traceActive} data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted} onClick={props.onClick}
    >
      {bubbleEl}
      {props.typingIndicator}
      <div className="jb-turn__foot">
        {props.clockStr && props.clockStr.length > 0 && <span>{props.clockStr}</span>}
        {props.footerExtra}
      </div>
    </div>
  );
}

/**
 * 渲染共用助手回复块（实心深灰内容块 + 底部统一元信息行）。
 * 挂载方：MessageBubble.tsx、WorkspaceChatTurnList.tsx。
 * @param props 助手回复内容、工具列表、时钟、模型标识与底部操作属性。
 * @returns 助手回复卡片 JSX 元素。
 */
export function AssistantTurnCard(props: AssistantTurnCardProps): react.JSX.Element {
  // 1. 解析长按手势、模型名称、状态标签与底栏可见性标记
  const longPressHandlers = useLongPressGesture(props.onLongPress);
  let outerClass = 'jb-turn jb-turn--assistant';
  if (props.className && props.className.length > 0) outerClass = props.className;
  const cleanClock = props.clockStr?.trim() ?? '';
  const modelName = props.model?.trim() ?? '';
  let modelTitle = modelName;
  if (props.modelTitle && props.modelTitle.length > 0) modelTitle = props.modelTitle;
  let tagColor = 'default';
  if (props.statusTagColor && props.statusTagColor.length > 0) tagColor = props.statusTagColor;
  const hasStatusTag = Boolean(props.statusTagLabel && props.statusTagLabel.length > 0);
  const hasTools = Boolean(props.tools && props.tools.length > 0);
  const hasBody = props.markdownText.trim().length > 0;
  const hasFooter = cleanClock.length > 0 || modelName.length > 0 || hasStatusTag
    || props.footerContent !== undefined || props.headActions !== undefined || hasBody;


  // 2. 组装助手回复主体卡片（可选外层包装）与底部统一元信息行
  const rawCard = (
    <div className="jb-assistant-card" {...longPressHandlers}>
      {props.quoteLine}
      {hasTools && props.tools !== undefined && (
        <ToolExecutionList tools={props.tools} compact={props.compactTools} />
      )}
      {hasBody && <markdownBody.MarkdownBody markdownText={props.markdownText} />}
    </div>
  );
  const cardEl = props.wrapCard !== undefined ? props.wrapCard(rawCard) : rawCard;

  return (
    <div
      className={outerClass} data-trace-active={props.traceActive} data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted} onClick={props.onClick}
    >
      {cardEl}
      {hasFooter && (
        <div className="jb-turn__foot">
          {cleanClock.length > 0 && <span>{cleanClock}</span>}
          {modelName.length > 0 && <span className="jb-turn__foot-model" title={modelTitle}>{modelName}</span>}
          <thinkingEffortSelect.ThinkingEffortBadge effort={props.thinkingEffort} showMutedIconWhenNone compact />
          {hasStatusTag && <antd.Tag color={tagColor} className="jb-tag-tight">{props.statusTagLabel}</antd.Tag>}
          {props.footerContent}
          {props.headActions !== undefined && <span className="jb-turn__foot-actions">{props.headActions}</span>}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染共用孤立工具输出回执卡片（支持错误红框与可选轨迹/编号徽章）。
 * 挂载方：TurnSubCards.tsx、WorkspaceChatTurnList.tsx。
 * @param props 工具回执状态、编号、时间与正文属性。
 * @returns 工具输出回执卡片 JSX 元素。
 */
export function ToolResultTurnCard(props: ToolResultTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--assistant';
  if (props.className && props.className.length > 0) outerClass = props.className;
  const toolClass = props.isError === true ? 'jb-tool-pill jb-tool-pill--error' : 'jb-tool-pill';
  const cleanCall = props.callLabel?.trim() ?? '';
  const hasTagColor = Boolean(props.statusTagColor && props.statusTagColor.length > 0);
  const hasMeta = props.metaExtra !== undefined || Boolean(props.clockStr && props.clockStr.length > 0);

  return (
    <div
      className={outerClass} data-trace-active={props.traceActive} data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted} onClick={props.onClick}
    >
      <div className="jb-assistant-card">
        <div className="jb-assistant-card__head">
          <span className="jb-assistant-card__who">
            <antdIcons.ToolOutlined />
            {hasTagColor && (
              <>
                <antd.Tag color={props.statusTagColor} className="jb-tag-tight">{props.statusLabel}</antd.Tag>
                {cleanCall.length > 0 && <span className="jb-mono-chip">{cleanCall}</span>}
              </>
            )}
            {!hasTagColor && <span>{props.statusLabel}{cleanCall.length > 0 && ` ${cleanCall}`}</span>}
          </span>
          {hasMeta && (
            <span className="jb-assistant-card__meta">
              {props.metaExtra}
              {props.clockStr && props.clockStr.length > 0 && <span>{props.clockStr}</span>}
            </span>
          )}
        </div>
        <pre className={toolClass}>{props.text}</pre>
      </div>
    </div>
  );
}

/**
 * 渲染共用运行中极简迷你转圈胶囊（紧贴内容宽度的单行 `[Spin] [模型名]` + 极轻轨迹/停止图标）。
 * 挂载方：TurnSubCards.tsx、WorkspaceChatTurnList.tsx。
 * @param props 模型信息、可选引用条与极轻图标操作按钮属性。
 * @returns 迷你单行运行胶囊 JSX 元素。
 */
export function RunningStatusTurnCard(props: RunningStatusTurnCardProps): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--assistant jb-running-turn-wrap';
  if (props.className && props.className.length > 0) outerClass = `${props.className} jb-running-turn-wrap`;
  const pillLabel = (props.model?.trim() ?? '') || (props.fallbackLabel?.trim() ?? '');
  const displayLabel = pillLabel.length > 0 ? `${pillLabel} · 正在思考中…` : '正在思考中…';
  const modelTitle = props.modelTitle && props.modelTitle.length > 0 ? props.modelTitle : displayLabel;

  return (
    <div
      className={outerClass} data-trace-active={props.traceActive} data-located={props.located}
      data-jump-highlighted={props.jumpHighlighted} onClick={props.onClick}
    >
      {props.quoteLine}
      <div className="jb-running-turn" role="status" aria-label={props.ariaLabel} title={modelTitle}>
        <span className="jb-running-turn__spin" aria-hidden="true"><antd.Spin size="small" /></span>
        <span className="jb-running-turn__model">{displayLabel}</span>
        {props.thinkingEffort !== undefined && (
          <thinkingEffortSelect.ThinkingEffortBadge effort={props.thinkingEffort} compact />
        )}
        {props.actions !== undefined && <span className="jb-running-turn__actions">{props.actions}</span>}
      </div>
    </div>
  );
}
