/**
 * 积木 AI 消息引用回复辅助、双向跳转索引与快捷组件模块：
 * 1. extractQuotePreview / buildQuotedMessagePrefix / splitUserQuoteHeader：统一规整引用预览、生成与拆解前置引用头；
 * 2. buildReplyJumpMaps：预先建立「回复/引用 -> 原消息」与「原消息 -> 对应回复列表」双向索引表；
 * 3. ReplyQuoteBar / MessageContextMenuWrapper / ReplyOriginQuoteLine：引用横幅、右键菜单与可点击跳回原消息引用条；
 * 4. 调用/挂载方：ChatPane.tsx、ChatMessageParts.tsx、web/mobile/views/bots/。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../types/Types.ts';

//==========================================================
// 1. 常量与数据结构契约
//==========================================================

/** 引用预览默认最大保留字符数。 */
const DEFAULT_QUOTE_PREVIEW_MAX_CHARS = 160;
/** 匹配消息开头已有的引用前缀（提取摘要时剥离，防多层套娃）。 */
const LEADING_QUOTE_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;
/** 拆分用户消息前导引用头与正文的正则。 */
const USER_LEADING_QUOTE_RE = /^【回复的消息：([^\n】]*)】\s*\n?/u;
/** 前缀兜底匹配要求的最少引用正文字符数。 */
const MIN_PREFIX_MATCH_CHARS = 6;

/** 原消息与回复条目双向跳转索引集合。 */
export interface ReplyJumpMaps {
  readonly indexByEntryId: ReadonlyMap<string, number>;                  /** 流条目主键到列表下标映射 */
  readonly originIdByReplyId: ReadonlyMap<string, string>;               /** 回复/引用条目 ID -> 原消息 ID */
  readonly replyIdsByTargetId: ReadonlyMap<string, readonly string[]>;   /** 原消息 ID -> 对应回复 ID 列表 */
}

/** 输入框上方引用提示横幅属性。 */
export interface ReplyQuoteBarProps {
  readonly quote: types.QuotedMessageRef | null;    /** 当前待引用消息摘要（为空时不渲染） */
  readonly onClear: () => void;                     /** 取消引用回调 */
}

/** 右键快捷菜单包装组件属性。 */
export interface MessageContextMenuWrapperProps {
  readonly canQuote: boolean;               /** 是否显示引用回复项 */
  readonly canCopy: boolean;                /** 是否显示复制全文项 */
  readonly onQuote: () => void;             /** 点击引用回复回调 */
  readonly onCopy: () => void;              /** 点击复制全文回调 */
  readonly children: react.ReactElement;    /** 被包裹的消息节点 */
}

/** 单行原提问引用条属性。 */
export interface ReplyOriginQuoteLineProps {
  readonly text: string | undefined;     /** 原消息或提问摘要文本 */
  readonly jumpable?: boolean;           /** 是否支持点击跳回并高亮原消息 */
  readonly onJumpOrigin?: () => void;    /** 点击定位跳转原消息回调 */
}


//==========================================================
// 2. 引用文本清洗与双向跳转索引构建纯函数
//==========================================================

/** 将多行文本清洗并截断为单行紧凑引用预览（去除已有引用前缀并折叠空白）。 */
export function extractQuotePreview(input: { readonly rawText: string; readonly maxChars?: number }): string {
  const singleLine = input.rawText.trim().replace(LEADING_QUOTE_PREFIX_RE, '').replace(/\s+/gu, ' ').trim();
  if (singleLine.length === 0) return '';
  const safeLimit = Math.max(8, Math.floor(input.maxChars ?? DEFAULT_QUOTE_PREVIEW_MAX_CHARS));
  const codePoints = Array.from(singleLine);
  return codePoints.length <= safeLimit ? singleLine : `${codePoints.slice(0, safeLimit).join('')}…`;
}

/** 拆分用户消息可选前导引用头与提问正文。 */
export function splitUserQuoteHeader(input: { readonly text: string }): {
  readonly quoteText: string | undefined; readonly bodyText: string;
} {
  const matched = USER_LEADING_QUOTE_RE.exec(input.text);
  if (matched === null) return { quoteText: undefined, bodyText: input.text };
  const rest = input.text.slice(matched[0].length).trim();
  const captured = (matched[1] ?? '').trim();
  if (captured.length > 0 && rest.length > 0) return { quoteText: captured, bodyText: rest };
  return { quoteText: undefined, bodyText: input.text };
}

/** 构造发送给后端的引用回复标准前缀：`【回复的消息：<单行预览>】\n`。 */
export function buildQuotedMessagePrefix(input: { readonly quote: types.QuotedMessageRef }): string {
  const preview = extractQuotePreview({ rawText: input.quote.preview });
  return preview.length === 0 ? '' : `【回复的消息：${preview}】\n`;
}

/** 按会话编号或原提问文本反向定位助手回复对应的用户提问主键。 */
function findOriginBySession(
  entries: readonly types.ChatStreamEntry[], beforeIdx: number, needleText: string, sessionId: string,
): string {
  const cleanNeedle = extractQuotePreview({ rawText: needleText });
  for (let j = beforeIdx - 1; j >= 0; j -= 1) {
    const cand = entries[j];
    if (cand === undefined || cand.role !== 'user') continue;
    if (sessionId.length > 0 && cand.sessionId === sessionId) return cand.id;
    const sameTxt = cleanNeedle.length > 0 && extractQuotePreview({ rawText: cand.text }) === cleanNeedle;
    if (sessionId.length === 0 && sameTxt) return cand.id;
  }
  return '';
}

/** 从历史流反向匹配用户引用消息的原消息主键（精确匹配优先，前缀匹配兜底）。 */
function findOriginByQuote(entries: readonly types.ChatStreamEntry[], beforeIdx: number, needleText: string): string {
  const cleanNeedle = extractQuotePreview({ rawText: needleText });
  const quoteCore = cleanNeedle.replace(/…$/u, '');
  let prefixFallbackId = '';
  for (let j = beforeIdx - 1; j >= 0; j -= 1) {
    const cand = entries[j];
    if (cand === undefined || cand.role === 'running-turn' || cand.role === 'toolResult') continue;
    const candPreview = extractQuotePreview({ rawText: cand.text });
    if (candPreview === cleanNeedle) return cand.id;
    if (prefixFallbackId.length > 0 || quoteCore.length < MIN_PREFIX_MATCH_CHARS) continue;
    const candCore = candPreview.replace(/…$/u, '');
    if (candCore.length > 0 && (candCore.startsWith(quoteCore) || quoteCore.startsWith(candCore))) {
      prefixFallbackId = cand.id;
    }
  }
  return prefixFallbackId;
}

/** 预先扫描虚拟流建立「原消息 ↔ 对应回复/引用」双向跳转映射表。 */
export function buildReplyJumpMaps(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly quoteOriginHintByPreview?: ReadonlyMap<string, string>;
}): ReplyJumpMaps {
  // 1. 初始化条目下标索引与双向映射注册辅助函数
  const indexByEntryId = new Map<string, number>();
  input.entries.forEach((item, idx) => indexByEntryId.set(item.id, idx));
  const originIdByReplyId = new Map<string, string>();
  const replyIdsByTargetId = new Map<string, string[]>();
  const registerLink = (originId: string, replyId: string): void => {
    if (originId.length === 0 || originId === replyId) return;
    originIdByReplyId.set(replyId, originId);
    const list = replyIdsByTargetId.get(originId) ?? [];
    if (list.length === 0) replyIdsByTargetId.set(originId, list);
    list.push(replyId);
  };


  // 2. 逐条解析用户引用头与助手回复归属，建立双向跳转链
  input.entries.forEach((entry, i) => {
    if (entry.role === 'assistant' || entry.role === 'running-turn') {
      registerLink(findOriginBySession(input.entries, i, entry.replyToText ?? '', entry.sessionId), entry.id);
      return;
    }
    if (entry.role !== 'user') return;
    const { quoteText } = splitUserQuoteHeader({ text: entry.text });
    if (!quoteText) return;
    const hint = input.quoteOriginHintByPreview?.get(extractQuotePreview({ rawText: quoteText }));
    const hintIdx = hint !== undefined ? indexByEntryId.get(hint) : undefined;
    if (hint !== undefined && hintIdx !== undefined && hintIdx < i) registerLink(hint, entry.id);
    else registerLink(findOriginByQuote(input.entries, i, quoteText), entry.id);
  });
  return { indexByEntryId, originIdByReplyId, replyIdsByTargetId };
}


//==========================================================
// 3. 引用横幅、右键菜单与原消息引用条 UI 组件
//==========================================================

/** 输入框上方紧凑可关闭的「引用回复」提示横幅。 */
export function ReplyQuoteBar(props: ReplyQuoteBarProps): react.JSX.Element | null {
  if (props.quote === null) return null;
  const sender = props.quote.senderLabel.trim() || '消息';
  const preview = extractQuotePreview({ rawText: props.quote.preview }) || '(空消息)';
  return (
    <div className="jb-reply-quote-bar" role="status" aria-label={`正在引用 ${sender} 的消息`}>
      <span className="jb-reply-quote-bar__accent" aria-hidden="true" />
      <span className="jb-reply-quote-bar__text" title={`回复 ${sender}：${preview}`}>
        <strong>回复 {sender}：</strong><span>{preview}</span></span>
      <button type="button" className="jb-reply-quote-bar__close" aria-label="取消引用回复" onClick={props.onClear}>
        <antdIcons.CloseOutlined /></button></div>);
}

/** 为消息气泡或回复区块包裹右键菜单（支持「引用回复」与「复制全文」）。 */
export function MessageContextMenuWrapper(props: MessageContextMenuWrapperProps): react.JSX.Element {
  const items: NonNullable<antd.MenuProps['items']> = [];
  if (props.canQuote) items.push({ key: 'quote', label: '引用回复', icon: <antdIcons.RollbackOutlined /> });
  if (props.canCopy) items.push({ key: 'copy', label: '复制全文', icon: <antdIcons.CopyOutlined /> });
  if (items.length === 0) return props.children;
  const onClick: antd.MenuProps['onClick'] = (info) => {
    if (info.key === 'quote') props.onQuote();
    else if (info.key === 'copy') props.onCopy();
  };
  return <antd.Dropdown trigger={['contextMenu']} menu={{ items, onClick }}>{props.children}</antd.Dropdown>;
}

/** 飞书风格单行原消息引用条（展示 `| 回复：<原消息摘要>`，存在对应原消息时支持点击滚跳定位）。 */
export function ReplyOriginQuoteLine(props: ReplyOriginQuoteLineProps): react.JSX.Element | null {
  if (props.text === undefined) return null;
  const preview = extractQuotePreview({ rawText: props.text });
  if (preview.length === 0) return null;
  const inner = (
    <>
      <span className="jb-reply-origin-quote__bar" aria-hidden="true" />
      <span className="jb-reply-origin-quote__text">回复：{preview}</span></>);
  if (props.jumpable === true && props.onJumpOrigin !== undefined) {
    const jumpFn = props.onJumpOrigin;
    return (
      <button
        type="button" className="jb-reply-origin-quote jb-reply-origin-quote--btn"
        title={`点击定位原消息：${preview}`} onClick={(ev) => { ev.stopPropagation(); jumpFn(); }}
      >{inner}</button>);
  }
  return <div className="jb-reply-origin-quote" title={`回复：${preview}`}>{inner}</div>;
}
