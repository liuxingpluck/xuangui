/**
 * 玄圭 AI 独立手机端「知识库（Knowledge）」轻量阅读视图。
 * 1. 拉取全部知识库文档并支持关键词即时过滤；
 * 2. 点击任意文档进入全屏 Markdown 阅读模式，适合手机端查阅深度复盘与精华帖原文。
 */
import * as I from '@ant-design/icons';
import { Empty, Input, Spin } from 'antd';
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { fetchKbDocs } from '../../../core/ApiClient.ts';
import { MarkdownBody } from '../../../shared/MarkdownBody.tsx';
import { useBotStore } from '../../../stores/BotStore.ts';

type KbDocItem = Awaited<ReturnType<typeof fetchKbDocs>>['items'][number];

/** 合并多个机器人的知识库文档并按更新时间降序去重。 */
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
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return merged;
}

/** 手机端独立知识库阅读视图组件。 */
export default function MobileKnowledgeView(props: { readonly refreshTick?: number }): JSX.Element {
  const bots = useBotStore((s) => s.bots);
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<readonly KbDocItem[]>([]);
  const [query, setQuery] = useState('');
  const [activeDoc, setActiveDoc] = useState<KbDocItem | undefined>(undefined);

  const loadDocs = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const botIds = bots.length > 0 ? bots.map((b) => b.id) : ['xiaohe'];
      const tasks = botIds.map((botId) => fetchKbDocs({ botId, silent: true }).catch(() => undefined));
      const results = await Promise.all(tasks);
      setDocs(mergeKbDocs(results));
    } finally {
      setLoading(false);
    }
  }, [bots]);

  useEffect(() => { void loadDocs(); }, [loadDocs, props.refreshTick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return docs;
    return docs.filter((d) => d.title.toLowerCase().includes(q) || d.summary.toLowerCase().includes(q));
  }, [docs, query]);

  if (loading && docs.length === 0) {
    return <div className="jb-m-center-state"><Spin tip="正在加载知识库…" /></div>;
  }

  if (activeDoc) {
    return (
      <div className="jb-m-mt-detail">
        <div className="jb-m-mt-detail__bar">
          <button type="button" className="jb-m-mt-back" onClick={() => setActiveDoc(undefined)}>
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

  let bodyEl: JSX.Element;
  if (filtered.length === 0) {
    bodyEl = <div className="jb-m-center-state"><Empty description="暂无匹配知识库文档" /></div>;
  } else {
    bodyEl = (
      <div className="jb-m-mt-list">
        {filtered.map((doc) => (
          <button key={doc.id} type="button" className="jb-m-kb-item" onClick={() => setActiveDoc(doc)}>
            <div className="jb-m-kb-item__head">
              <span className="jb-m-kb-item__title">{doc.title}</span>
              <I.RightOutlined className="jb-m-mt-card__arrow" />
            </div>
            {doc.category && <div className="jb-m-kb-item__meta">{doc.category}</div>}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className="jb-m-mt-view">
      <div className="jb-m-kb-search">
        <Input
          allowClear size="middle" placeholder="搜索知识库（如：袁欣 / CEO外脑 / 模型树）"
          prefix={<I.SearchOutlined />} value={query} onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {bodyEl}
    </div>
  );
}
