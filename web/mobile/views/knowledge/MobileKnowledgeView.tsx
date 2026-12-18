/**
 * 玄圭 AI 独立手机端「知识库（Knowledge）」轻量阅读视图。
 * 1. 拉取全部知识库文档并支持关键词即时过滤；
 * 2. 点击任意文档进入全屏 Markdown 阅读模式，适合手机端查阅深度复盘与精华帖原文。
 */
import * as I from '@ant-design/icons';
import { App, Empty, Input, Spin } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { fetchKbDocs } from '../../../core/ApiClient.ts';
import { MarkdownBody } from '../../../shared/MarkdownBody.tsx';
import * as links from '../../../utils/CommonUtils.ts';
import { useBotStore } from '../../../stores/BotStore.ts';

type KbDocItem = Awaited<ReturnType<typeof fetchKbDocs>>['items'][number];

function mergeKbDocs(results: readonly (Awaited<ReturnType<typeof fetchKbDocs>> | undefined)[]): readonly KbDocItem[] {
  const merged: KbDocItem[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (!r) continue;
    for (const item of r.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** 手机端独立知识库阅读视图组件。 */
export default function MobileKnowledgeView(props: { readonly refreshTick?: number }): JSX.Element {
  const bots = useBotStore((s) => s.bots);
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<readonly KbDocItem[]>([]);
  const [query, setQuery] = useState('');
  const [activeDocId, setActiveDocId] = useState(() => links.readDeepLinkFromSearch().doc ?? '');
  useEffect(() => {
    const applyLink = (): void => {
      const link = links.readDeepLinkFromSearch();
      if (link.nav === 'knowledge') setActiveDocId(link.doc ?? '');
    };
    window.addEventListener(links.DEEP_LINK_EVENT, applyLink);
    window.addEventListener('popstate', applyLink);
    return () => {
      window.removeEventListener(links.DEEP_LINK_EVENT, applyLink);
      window.removeEventListener('popstate', applyLink);
    };
  }, []);
  const openDoc = (doc: string): void => {
    setActiveDocId(doc);
    links.syncDeepLinkToUrl({ nav: 'knowledge', doc });
  };
  const activeDoc = docs.find((doc) => doc.id === activeDocId);
  const reqSeq = useRef(0);
  const cache = useRef(new Map<string, Awaited<ReturnType<typeof fetchKbDocs>>>());
  const { message } = App.useApp();

  const loadDocs = useCallback(async (): Promise<void> => {
    const request = ++reqSeq.current;
    setLoading(true);
    const botIds = bots.length > 0 ? bots.map((bot) => bot.id) : ['all'];
    const results = await Promise.allSettled(botIds.map((botId) => fetchKbDocs({ botId, silent: true })));
    if (request !== reqSeq.current) return;
    const snapshots = botIds.map((botId, index) => {
      const result = results[index];
      if (result?.status === 'fulfilled') cache.current.set(botId, result.value);
      return cache.current.get(botId);
    });
    if (results.some((result) => result.status === 'rejected')) {
      void message.warning('部分知识库读取失败，保留上次成功结果');
    }
    const merged = mergeKbDocs(snapshots);
    setDocs(merged);
    setActiveDocId((id) => merged.some((doc) => doc.id === id) ? id : '');
    setLoading(false);
  }, [bots, message]);

  useEffect(() => {
    void loadDocs();
    return () => { reqSeq.current += 1; };
  }, [loadDocs, props.refreshTick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return docs;
    return docs.filter((d) => d.title.toLowerCase().includes(q) || d.summary.toLowerCase().includes(q));
  }, [docs, query]);

  if (loading && docs.length === 0) return <div className="jb-m-center-state"><Spin tip="正在加载知识库…" /></div>;

  if (activeDoc) {
    return (
      <div className="jb-m-mt-detail">
        <div className="jb-m-mt-detail__bar">
          <button type="button" className="jb-m-mt-back" onClick={() => openDoc('')}>
            <I.LeftOutlined /> 返回列表
          </button>
          {activeDoc.category && <span className="jb-m-mt-tag is-axiom">{activeDoc.category}</span>}
        </div>
        <h2 className="jb-m-mt-detail__title">{activeDoc.title}</h2>
        <div className="jb-m-mt-detail__body">
          <MarkdownBody markdownText={activeDoc.summary || '（文档正文为空）'} />
        </div>
      </div>
    );
  }

  return (
    <div className="jb-m-mt-view">
      <div className="jb-m-kb-search">
        <Input allowClear size="middle" placeholder="搜索知识库（如：袁欣 / CEO外脑 / 模型树）"
          prefix={<I.SearchOutlined />} value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {filtered.length === 0 && <div className="jb-m-center-state"><Empty description="暂无匹配知识库文档" /></div>}
      {filtered.length > 0 && (
        <div className="jb-m-mt-list">
          {filtered.map((doc) => (
            <button key={doc.id} type="button" className="jb-m-kb-item" onClick={() => openDoc(doc.id)}>
              <div className="jb-m-kb-item__head">
                <span className="jb-m-kb-item__title">{doc.title}</span>
                <I.RightOutlined className="jb-m-mt-card__arrow" />
              </div>
              {doc.category && <div className="jb-m-kb-item__meta">{doc.category}</div>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
