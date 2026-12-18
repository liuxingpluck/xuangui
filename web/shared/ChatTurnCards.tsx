/**
 * 积木 AI 共用对话流消息卡片原语与可折叠工具调用卡片组件。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as commonUtils from '../utils/CommonUtils.ts';
import * as markdownBody from './MarkdownBody.tsx';
import * as thinkingEffortSelect from './ThinkingEffortSelect.tsx';


// ======================================= 常量定义与可折叠工具调用卡片列表（ToolExecutionList） =======================================

const LONG_PRESS_DURATION_MS = 450;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;
const COMPACT_ARGS_MAX_CHARS = 96;
const COMPACT_ARGS_MAX_KEYS = 3;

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
  } catch { return '[对象]'; }
}

function buildCompactArgsSummary(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return '无入参';
  const parts = entries.slice(0, COMPACT_ARGS_MAX_KEYS).map(([k, v]) => `${k}=${formatArgValuePreview(v)}`);
  if (entries.length > COMPACT_ARGS_MAX_KEYS) parts.push(`+${String(entries.length - COMPACT_ARGS_MAX_KEYS)} 项`);
  const joined = parts.join(', ');
  return joined.length > COMPACT_ARGS_MAX_CHARS ? `${joined.slice(0, COMPACT_ARGS_MAX_CHARS)}…` : joined;
}

function formatPrettyJsonOrText(raw: Record<string, unknown> | string): string {
  if (typeof raw !== 'string') {
    try { const s: unknown = JSON.stringify(raw, null, 2); return typeof s === 'string' ? s : '{}'; }
    catch { return '{}'; }
  }
  const trimmed = raw.trim();
  if (!trimmed) return '（空返回）';
  const looksJson = (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (!looksJson) return raw;
  try {
    const s: unknown = JSON.stringify(JSON.parse(trimmed), null, 2);
    return typeof s === 'string' ? s : raw;
  } catch { return raw; }
}

function SingleToolExecCard(props: {
  readonly tool: types.PairedToolExecution; readonly compact: boolean;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [expanded, setExpanded] = react.useState(false);
  const { tool } = props;
  let statusColor = 'processing';
  let statusText = '待返回';
  if (tool.isError) { statusColor = 'error'; statusText = '失败'; }
  else if (tool.hasResult) { statusColor = 'success'; statusText = '成功'; }
  let cardClass = 'jb-tool-exec';
  if (tool.isError) cardClass += ' jb-tool-exec--error';
  if (props.compact) cardClass += ' jb-tool-exec--compact';

  const compactArgs = react.useMemo(() => buildCompactArgsSummary(tool.arguments), [tool.arguments]);
  const prettyArgs = react.useMemo(
    () => (expanded ? formatPrettyJsonOrText(tool.arguments) : ''), [expanded, tool.arguments],
  );
  const formattedResult = react.useMemo(() => {
    if (!expanded || !tool.hasResult || tool.resultText === undefined) return '';
    return formatPrettyJsonOrText(tool.resultText);
  }, [expanded, tool.hasResult, tool.resultText]);
  const handleCopy = (text: string, label: string): void => {
    void commonUtils.copyTextSafe({ text }).then((ok) => { if (ok) void antdMsg.success(`已复制${label}`); });
  };

  return (
    <div className={cardClass} data-expanded={expanded} onClick={(ev) => ev.stopPropagation()}>
      <button type="button" className="jb-tool-exec__head" aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}>
        <span className="jb-tool-exec__caret" aria-hidden="true">
          {expanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}</span>
        <antdIcons.ToolOutlined className="jb-tool-exec__icon" />
        <span className="jb-tool-exec__name">{tool.name}</span>
        <antd.Tag color={statusColor} className="jb-tool-exec__status">{statusText}</antd.Tag>
        <span className="jb-tool-exec__args-preview" title={compactArgs}>{compactArgs}</span></button>
      {expanded && (
        <div className="jb-tool-exec__body">
          <div className="jb-tool-exec__section">
            <div className="jb-tool-exec__section-head">
              <span>请求入参（JSON）</span>
              <antd.Button type="text" size="small" icon={<antdIcons.CopyOutlined />}
                onClick={() => handleCopy(prettyArgs, '工具入参')}>复制</antd.Button></div>
            <pre className="jb-tool-exec__pre">{prettyArgs}</pre></div>
          <div className="jb-tool-exec__section">
            <div className="jb-tool-exec__section-head">
              <span>返回结果</span>
              {tool.hasResult && (
                <antd.Button type="text" size="small" icon={<antdIcons.CopyOutlined />}
                  onClick={() => handleCopy(formattedResult, '工具返回结果')}>复制</antd.Button>)}</div>
            {tool.hasResult && <pre className="jb-tool-exec__pre jb-tool-exec__pre--result">{formattedResult}</pre>}
            {!tool.hasResult && <div className="jb-tool-exec__empty">尚未收到该工具调用的返回结果</div>}</div></div>)}
    </div>
  );
}

/** 渲染配对后的工具调用与返回结果折叠卡片列表。 */
export function ToolExecutionList(props: {
  readonly tools: readonly types.PairedToolExecution[]; readonly compact?: boolean;
}): react.JSX.Element | null {
  if (props.tools.length === 0) return null;
  const isCompact = props.compact === true;
  return (
    <div className="jb-traces-wrap">
      {props.tools.map((tool) => <SingleToolExecCard key={tool.id} tool={tool} compact={isCompact} />)}
    </div>
  );
}


// ======================================= 长按手势 Hook 与 4 类共用对话流卡片原语 =======================================

function useLongPressGesture(onLongPress: (() => void) | undefined): {
  readonly onTouchStart?: (ev: react.TouchEvent) => void; readonly onTouchMove?: (ev: react.TouchEvent) => void;
  readonly onTouchEnd?: () => void; readonly onTouchCancel?: () => void;
} {
  const timerRef = react.useRef<number | null>(null);
  const startPosRef = react.useRef<{ readonly x: number; readonly y: number } | null>(null);
  const clearTimer = react.useCallback((): void => {
    if (timerRef.current !== null) { window.clearTimeout(timerRef.current); timerRef.current = null; }
    startPosRef.current = null;
  }, []);
  react.useEffect(() => () => clearTimer(), [clearTimer]);
  if (!onLongPress) return {};
  return {
    onTouchStart: (ev: react.TouchEvent): void => {
      const t = ev.touches.length === 1 ? ev.touches[0] : undefined;
      if (!t) return;
      clearTimer();
      startPosRef.current = { x: t.clientX, y: t.clientY };
      timerRef.current = window.setTimeout(() => { clearTimer(); onLongPress(); }, LONG_PRESS_DURATION_MS);
    },
    onTouchMove: (ev: react.TouchEvent): void => {
      const start = startPosRef.current;
      const t = ev.touches[0];
      if (start && t && Math.hypot(t.clientX - start.x, t.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE_PX) {
        clearTimer();
      }
    },
    onTouchEnd: clearTimer, onTouchCancel: clearTimer,
  };
}

interface BaseTurnCardProps {
  readonly className?: string; readonly traceActive?: boolean; readonly located?: boolean;
  readonly jumpHighlighted?: boolean; readonly turnFocused?: boolean;
  readonly onClick?: () => void;
  readonly onTurnClick?: (ev: react.MouseEvent<HTMLDivElement>) => void;
}
function TurnShell(
  props: BaseTurnCardProps & { readonly defaultClass: string; readonly children: react.ReactNode },
): react.JSX.Element {
  const handleClick = (ev: react.MouseEvent<HTMLDivElement>): void => {
    if (props.onTurnClick) props.onTurnClick(ev);
    else props.onClick?.();
  };
  return (
    <div className={props.className || props.defaultClass} data-trace-active={props.traceActive}
      data-located={props.located} data-jump-highlighted={props.jumpHighlighted}
      data-turn-focused={props.turnFocused === true ? 'true' : undefined} onClick={handleClick}>
      {props.children}
    </div>
  );
}

/** 渲染共用用户消息气泡卡片。 */
export function UserTurnCard(props: BaseTurnCardProps & {
  readonly quoteLine?: react.ReactNode; readonly mentionHeader?: react.ReactNode;
  readonly typingIndicator?: react.ReactNode; readonly markdownText: string;
  readonly wrapBubble?: (el: react.JSX.Element) => react.ReactElement;
  readonly turnFocusBadge?: react.ReactNode;
  readonly clockStr?: string; readonly footerExtra?: react.ReactNode; readonly onLongPress?: () => void;
}): react.JSX.Element {
  const longPressHandlers = useLongPressGesture(props.onLongPress);
  const rawBubble = (
    <div className="jb-user-bubble" {...longPressHandlers}>
      {props.quoteLine}{props.mentionHeader}
      {props.markdownText && <markdownBody.MarkdownBody markdownText={props.markdownText} />}</div>
  );
  return (
    <TurnShell {...props} defaultClass="jb-turn jb-turn--user">
      {props.turnFocusBadge}
      {props.wrapBubble ? props.wrapBubble(rawBubble) : rawBubble}
      {props.typingIndicator}
      <div className="jb-turn__foot">
        {props.clockStr && <span>{props.clockStr}</span>}{props.footerExtra}
      </div>
    </TurnShell>
  );
}

/** 渲染共用助手回复块（实心深灰内容块 + 底部统一元信息行）。 */
export function AssistantTurnCard(props: BaseTurnCardProps & {
  readonly botName: string; readonly model?: string; readonly modelTitle?: string;
  readonly thinkingEffort?: types.ThinkingEffort; readonly statusTagLabel?: string; readonly statusTagColor?: string;
  readonly clockStr?: string; readonly headActions?: react.ReactNode; readonly quoteLine?: react.ReactNode;
  readonly tools?: readonly types.PairedToolExecution[]; readonly compactTools?: boolean;
  readonly markdownText: string; readonly wrapCard?: (el: react.JSX.Element) => react.ReactElement;
  readonly turnFocusBadge?: react.ReactNode;
  readonly footerContent?: react.ReactNode; readonly onLongPress?: () => void;
}): react.JSX.Element {
  const longPressHandlers = useLongPressGesture(props.onLongPress);
  const cleanClock = props.clockStr?.trim() ?? '';
  const modelName = props.model?.trim() ?? '';
  const modelTitle = props.modelTitle?.trim() || modelName;
  const hasTools = Boolean(props.tools?.length);
  const hasBody = props.markdownText.trim().length > 0;
  const hasFooter = Boolean(
    cleanClock || modelName || props.statusTagLabel || props.footerContent || props.headActions
    || hasBody,
  );
  const rawCard = (
    <div className="jb-assistant-card" {...longPressHandlers}>
      {props.quoteLine}
      {hasTools && props.tools && <ToolExecutionList tools={props.tools} compact={props.compactTools} />}
      {hasBody && <markdownBody.MarkdownBody markdownText={props.markdownText} />}</div>
  );
  return (
    <TurnShell {...props} defaultClass="jb-turn jb-turn--assistant">
      {props.turnFocusBadge}
      {props.wrapCard ? props.wrapCard(rawCard) : rawCard}
      {hasFooter && (
        <div className="jb-turn__foot">
          {cleanClock && <span>{cleanClock}</span>}
          {modelName && <span className="jb-turn__foot-model" title={modelTitle}>{modelName}</span>}
          <thinkingEffortSelect.ThinkingEffortBadge effort={props.thinkingEffort} showMutedIconWhenNone compact />
          {props.statusTagLabel && <antd.Tag color={props.statusTagColor || 'default'} className="jb-tag-tight">
            {props.statusTagLabel}</antd.Tag>}
          {props.footerContent}
          {props.headActions !== undefined && <span className="jb-turn__foot-actions">{props.headActions}</span>}
        </div>)}
    </TurnShell>
  );
}

/** 渲染共用孤立工具输出回执卡片。 */
export function ToolResultTurnCard(props: BaseTurnCardProps & {
  readonly statusLabel: string; readonly statusTagColor?: string; readonly callLabel?: string;
  readonly metaExtra?: react.ReactNode; readonly clockStr?: string; readonly isError?: boolean; readonly text: string;
}): react.JSX.Element {
  const toolClass = props.isError === true ? 'jb-tool-pill jb-tool-pill--error' : 'jb-tool-pill';
  const cleanCall = props.callLabel?.trim() ?? '';
  const hasMeta = props.metaExtra !== undefined || Boolean(props.clockStr);
  return (
    <TurnShell {...props} defaultClass="jb-turn jb-turn--assistant">
      <div className="jb-assistant-card">
        <div className="jb-assistant-card__head">
          <span className="jb-assistant-card__who">
            <antdIcons.ToolOutlined />
            {props.statusTagColor && (
              <><antd.Tag color={props.statusTagColor} className="jb-tag-tight">{props.statusLabel}</antd.Tag>
                {cleanCall && <span className="jb-mono-chip">{cleanCall}</span>}</>)}
            {!props.statusTagColor && <span>{props.statusLabel}{cleanCall && ` ${cleanCall}`}</span>}</span>
          {hasMeta && <span className="jb-assistant-card__meta">
            {props.metaExtra}{props.clockStr && <span>{props.clockStr}</span>}</span>}</div>
        <pre className={toolClass}>{props.text}</pre></div>
    </TurnShell>
  );
}

/** 渲染共用运行中极简迷你转圈胶囊。 */
export function RunningStatusTurnCard(props: BaseTurnCardProps & {
  readonly ariaLabel: string; readonly quoteLine?: react.ReactNode; readonly fallbackLabel?: string;
  readonly model?: string; readonly modelTitle?: string;
  readonly thinkingEffort?: types.ThinkingEffort; readonly actions?: react.ReactNode;
}): react.JSX.Element {
  let outerClass = 'jb-turn jb-turn--assistant jb-running-turn-wrap';
  if (props.className) outerClass = `${props.className} jb-running-turn-wrap`;
  const pillLabel = props.model?.trim() || props.fallbackLabel?.trim() || '';
  const displayLabel = pillLabel ? `${pillLabel} · 正在思考中…` : '正在思考中…';
  return (
    <TurnShell {...props} className={outerClass} defaultClass={outerClass}>
      {props.quoteLine}
      <div className="jb-running-turn" role="status" aria-label={props.ariaLabel}
        title={props.modelTitle || displayLabel}>
        <span className="jb-running-turn__spin" aria-hidden="true"><antd.Spin size="small" /></span>
        <span className="jb-running-turn__model">{displayLabel}</span>
        {props.thinkingEffort && <thinkingEffortSelect.ThinkingEffortBadge effort={props.thinkingEffort} compact />}
        {props.actions !== undefined && <span className="jb-running-turn__actions">{props.actions}</span>}
      </div>
    </TurnShell>
  );
}
