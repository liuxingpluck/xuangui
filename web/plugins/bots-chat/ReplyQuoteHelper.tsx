/**
 * 积木 AI 消息引用回复辅助、双向跳转索引、跳转高亮 Hook 与快捷组件模块：
 * 1. extractQuotePreview / buildQuotedMessagePrefix / splitUserQuoteHeader：统一规整引用预览、生成与拆解前置引用头；
 * 2. buildReplyJumpMaps / useReplyJump：预先建立双向索引并托管桌面与移动端共用的滚跳+1.8s 闪烁高亮逻辑；
 * 3. ReplyQuoteBar / MessageContextMenuWrapper / ReplyOriginQuoteLine：引用横幅、右键菜单与原消息引用条。
 */
import { CloseOutlined, CopyOutlined, RollbackOutlined } from '@ant-design/icons';
import { Dropdown, type MenuProps } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactElement } from 'react';
import type { ChatStreamEntry, QuotedMessageRef } from '../../types/Types.ts';


// ======================================= 1. 常量与数据结构契约 =======================================

const DEFAULT_QUOTE_PREVIEW_MAX_CHARS = 160;
const LEADING_QUOTE_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;
const USER_LEADING_QUOTE_RE = /^【回复的消息：([^\n】]*)】\s*\n?/u;
const MIN_PREFIX_MATCH_CHARS = 6;
const JUMP_HIGHLIGHT_MS = 1_800;

interface ReplyJumpMaps {
  readonly indexByEntryId: ReadonlyMap<string, number>;
  readonly originIdByReplyId: ReadonlyMap<string, string>;
  readonly replyIdsByTargetId: ReadonlyMap<string, readonly string[]>;
}


// ======================================= 2. 引用文本清洗、双向跳转索引与共用滚跳 Hook =======================================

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
export function buildQuotedMessagePrefix(input: { readonly quote: QuotedMessageRef }): string {
  const preview = extractQuotePreview({ rawText: input.quote.preview });
  return preview.length === 0 ? '' : `【回复的消息：${preview}】\n`;
}

function findOriginBySession(
  entries: readonly ChatStreamEntry[], beforeIdx: number, needleText: string, sessionId: string,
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

function findOriginByQuote(entries: readonly ChatStreamEntry[], beforeIdx: number, needleText: string): string {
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
  readonly entries: readonly ChatStreamEntry[];
  readonly quoteOriginHintByPreview?: ReadonlyMap<string, string>;
}): ReplyJumpMaps {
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

/** 桌面端与移动端共用的双向引用滚跳定位、循环切换与 1.8s 闪烁高亮 Hook。 */
export function useReplyJump(input: {
  readonly entries: readonly ChatStreamEntry[]; readonly resetKey: string;
  readonly scrollToIndex: (index: number) => void;
}): {
  readonly maps: ReplyJumpMaps;
  readonly highlight: { readonly entryId: string; readonly tick: number };
  readonly recordQuoteHint: (preview: string, entryId: string) => void;
  readonly jumpToOrigin: (replyEntryId: string) => void;
  readonly jumpToReply: (targetEntryId: string) => void;
} {
  const [highlight, setHighlight] = useState({ entryId: '', tick: 0 });
  const timersRef = useRef<{ timer?: number; raf?: number }>({});
  const cursorRef = useRef<Map<string, number>>(new Map());
  const hintRef = useRef<Map<string, string>>(new Map());
  const scrollRef = useRef(input.scrollToIndex);
  scrollRef.current = input.scrollToIndex;

  const maps = useMemo(
    () => buildReplyJumpMaps({ entries: input.entries, quoteOriginHintByPreview: hintRef.current }),
    [input.entries],
  );
  const clearTimers = useCallback((): void => {
    if (timersRef.current.timer !== undefined) window.clearTimeout(timersRef.current.timer);
    if (timersRef.current.raf !== undefined) window.cancelAnimationFrame(timersRef.current.raf);
    timersRef.current = {};
  }, []);
  useEffect(() => clearTimers, [clearTimers]);
  useEffect(() => {
    cursorRef.current.clear(); hintRef.current.clear(); clearTimers();
    setHighlight({ entryId: '', tick: 0 });
  }, [input.resetKey, clearTimers]);

  const jumpToEntry = useCallback((targetId: string): void => {
    const idx = maps.indexByEntryId.get(targetId);
    if (idx === undefined || idx < 0) return;
    scrollRef.current(idx);
    clearTimers();
    setHighlight((prev) => {
      if (prev.entryId !== targetId) return { entryId: targetId, tick: prev.tick + 1 };
      timersRef.current.raf = window.requestAnimationFrame(() => {
        timersRef.current.raf = undefined;
        setHighlight((cur) => ({ entryId: targetId, tick: cur.tick + 1 }));
      });
      return { entryId: '', tick: prev.tick };
    });
    timersRef.current.timer = window.setTimeout(() => {
      timersRef.current.timer = undefined; setHighlight({ entryId: '', tick: 0 });
    }, JUMP_HIGHLIGHT_MS);
  }, [maps, clearTimers]);

  const jumpToOrigin = useCallback((id: string): void => {
    const originId = maps.originIdByReplyId.get(id);
    if (originId !== undefined) jumpToEntry(originId);
  }, [maps, jumpToEntry]);

  const jumpToReply = useCallback((id: string): void => {
    const ids = maps.replyIdsByTargetId.get(id);
    if (!ids?.length) return;
    const prev = cursorRef.current.get(id);
    const next = prev !== undefined ? (prev + 1) % ids.length : 0;
    cursorRef.current.set(id, next);
    if (ids[next] !== undefined) jumpToEntry(ids[next]);
  }, [maps, jumpToEntry]);

  const recordQuoteHint = useCallback((preview: string, entryId: string): void => {
    const cleaned = extractQuotePreview({ rawText: preview });
    if (cleaned.length > 0) hintRef.current.set(cleaned, entryId);
  }, []);

  return { maps, highlight, recordQuoteHint, jumpToOrigin, jumpToReply };
}


// ======================================= 3. 引用横幅、右键菜单与原消息引用条 UI 组件 =======================================

/** 输入框上方紧凑可关闭的「引用回复」提示横幅。 */
export function ReplyQuoteBar(props: {
  readonly quote: QuotedMessageRef | null; readonly onClear: () => void;
}): JSX.Element | null {
  if (props.quote === null) return null;
  const sender = props.quote.senderLabel.trim() || '消息';
  const preview = extractQuotePreview({ rawText: props.quote.preview }) || '(空消息)';
  return (
    <div className="jb-reply-quote-bar" role="status" aria-label={`正在引用 ${sender} 的消息`}>
      <span className="jb-reply-quote-bar__accent" aria-hidden="true" />
      <span className="jb-reply-quote-bar__text" title={`回复 ${sender}：${preview}`}>
        <strong>回复 {sender}：</strong><span>{preview}</span></span>
      <button type="button" className="jb-reply-quote-bar__close" aria-label="取消引用回复" onClick={props.onClear}>
        <CloseOutlined /></button></div>
  );
}

/** 为消息气泡或回复区块包裹右键菜单（支持「引用回复」与「复制全文」）。 */
export function MessageContextMenuWrapper(props: {
  readonly canQuote: boolean; readonly canCopy: boolean;
  readonly onQuote: () => void; readonly onCopy: () => void; readonly children: ReactElement;
}): JSX.Element {
  const items: NonNullable<MenuProps['items']> = [];
  if (props.canQuote) items.push({ key: 'quote', label: '引用回复', icon: <RollbackOutlined /> });
  if (props.canCopy) items.push({ key: 'copy', label: '复制全文', icon: <CopyOutlined /> });
  if (items.length === 0) return props.children;
  const onClick: MenuProps['onClick'] = (info) => {
    if (info.key === 'quote') props.onQuote();
    else if (info.key === 'copy') props.onCopy();
  };
  return <Dropdown trigger={['contextMenu']} menu={{ items, onClick }}>{props.children}</Dropdown>;
}

/** 飞书风格单行原消息引用条（展示 `| 回复：<原消息摘要>`，存在对应原消息时支持点击滚跳定位）。 */
export function ReplyOriginQuoteLine(props: {
  readonly text: string | undefined; readonly jumpable?: boolean; readonly onJumpOrigin?: () => void;
}): JSX.Element | null {
  if (props.text === undefined) return null;
  const preview = extractQuotePreview({ rawText: props.text });
  if (preview.length === 0) return null;
  const inner = (
    <>
      <span className="jb-reply-origin-quote__bar" aria-hidden="true" />
      <span className="jb-reply-origin-quote__text">回复：{preview}</span></>
  );
  if (props.jumpable === true && props.onJumpOrigin !== undefined) {
    const jumpFn = props.onJumpOrigin;
    return (
      <button type="button" className="jb-reply-origin-quote jb-reply-origin-quote--btn"
        title={`点击定位原消息：${preview}`} onClick={(ev) => { ev.stopPropagation(); jumpFn(); }}>{inner}</button>
    );
  }
  return <div className="jb-reply-origin-quote" title={`回复：${preview}`}>{inner}</div>;
}
