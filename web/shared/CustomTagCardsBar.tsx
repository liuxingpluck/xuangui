/**
 * 积木 AI 公共「自定义标签筛选卡片栏」组件（`CustomTagCardsBar`）。
 * 1. 核心职责：展示「全部」、智能推荐预设卡片与用户自建多标签（AND/OR）/分类组合快捷筛选卡片。
 * 2. 持久化策略：本地 `localStorage` 乐观缓存 + 服务端 `GET/PATCH ./api/auth/preferences` 双向同步，失败自动回滚。
 * 3. 挂载方：`KnowledgeBoard.tsx`、`ChecklistBoard.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as httpBase from '../core/HttpBase.ts';
import * as commonUtils from '../utils/CommonUtils.ts';


// ======================================= 类型契约、缓存前缀与卡片规整/匹配辅助函数 =======================================

type CustomTagMatchMode = 'and' | 'or';
interface CustomTagCard {
  readonly id: string; readonly name: string; readonly tags: readonly string[];
  readonly tagMode?: CustomTagMatchMode; readonly category?: string;
}
interface CustomTagCardsBarProps {
  readonly prefKey: 'kbCustomCards' | 'checklistCustomCards';
  readonly activeTags: readonly string[]; readonly activeTagMode?: CustomTagMatchMode;
  readonly activeCategory?: string; readonly availableTags: readonly string[];
  readonly availableCategories?: readonly string[];
  readonly onApplyFilter: (input: {
    readonly tags: readonly string[]; readonly tagMode?: CustomTagMatchMode; readonly category?: string;
  }) => void;
}

const CACHE_PREFIX = 'jb:custom-tag-cards:';
const INIT_DRAFT = { name: '', tags: [] as readonly string[], tagMode: 'and' as CustomTagMatchMode, category: '' };

function normalizeCustomCards(raw: unknown): readonly CustomTagCard[] {
  if (!Array.isArray(raw)) return [];
  const result: CustomTagCard[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const tags = commonUtils.normalizeTagList({ raw: rec.tags });
    let tagMode: CustomTagMatchMode | undefined;
    if (rec.tagMode === 'and' || rec.tagMode === 'or') tagMode = rec.tagMode;
    let category: string | undefined;
    if (typeof rec.category === 'string' && rec.category.trim().length > 0) category = rec.category.trim();
    if (!id || !name || seenIds.has(id) || (tags.length === 0 && category === undefined)) continue;
    seenIds.add(id);
    result.push({ id, name, tags, tagMode, category });
  }
  return result;
}

function readCachedCards(prefKey: string): readonly CustomTagCard[] {
  const raw = commonUtils.readStorageString({ key: `${CACHE_PREFIX}${prefKey}` }).trim();
  if (!raw) return [];
  try { return normalizeCustomCards(JSON.parse(raw)); } catch { return []; }
}

function buildSmartPresets(
  prefKey: 'kbCustomCards' | 'checklistCustomCards', availableTags: readonly string[],
): readonly CustomTagCard[] {
  if (availableTags.length > 0) {
    return availableTags.slice(0, 4).map((tag) => ({ id: `preset::${tag}`, name: `#${tag}`, tags: [tag] }));
  }
  if (prefKey === 'kbCustomCards') {
    return [
      { id: 'preset::biz', name: '商业变现', tags: ['商业变现'] },
      { id: 'preset::spec', name: '核心规范', tags: ['核心规范'] },
      { id: 'preset::pending', name: '待拍板', tags: ['待拍板'] },
    ];
  }
  return [
    { id: 'preset::core', name: '核心推进', tags: ['核心'] },
    { id: 'preset::arch', name: '架构设计', tags: ['架构'] },
    { id: 'preset::pending', name: '待拍板', tags: ['待拍板'] },
  ];
}

function isCardMatched(
  card: CustomTagCard, activeTags: readonly string[], activeTagMode?: CustomTagMatchMode, activeCategory?: string,
): boolean {
  if (card.tags.length !== activeTags.length || card.tags.some((t) => !activeTags.includes(t))) return false;
  if (card.tags.length > 1 && activeTagMode !== undefined) {
    const cardMode: CustomTagMatchMode = card.tagMode === 'or' ? 'or' : 'and';
    if (cardMode !== activeTagMode) return false;
  }
  return (activeCategory?.trim() ?? '') === (card.category?.trim() ?? '');
}

function ModalField(props: { readonly label: string; readonly children: react.ReactNode }): react.JSX.Element {
  return <div className="jb-modal-field"><label className="jb-modal-label">{props.label}</label>{props.children}</div>;
}


// ======================================= 自定义标签筛选卡片栏主组件（CustomTagCardsBar） =======================================

/** 渲染横向自定义标签筛选卡片栏，支持智能预设、组合标签筛选与偏好持久化增删。 */
export function CustomTagCardsBar(props: CustomTagCardsBarProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [customCards, setCustomCards] = react.useState(() => readCachedCards(props.prefKey));
  const [modalOpen, setModalOpen] = react.useState(false);
  const [draft, setDraft] = react.useState(INIT_DRAFT);
  const [saving, setSaving] = react.useState(false);
  const [removingId, setRemovingId] = react.useState('');
  const mutatedRef = react.useRef(false);

  react.useEffect(() => {
    mutatedRef.current = false;
    setCustomCards(readCachedCards(props.prefKey));
    let cancelled = false;
    void httpBase.requestJson<{ readonly preferences?: Record<string, unknown> }>({
      path: './api/auth/preferences', reason: '读取自定义标签筛选卡片配置', silent: true,
    }).then((res) => {
      if (cancelled || mutatedRef.current || !res.preferences) return;
      const rawList = res.preferences[props.prefKey];
      if (!Array.isArray(rawList)) return;
      const normalized = normalizeCustomCards(rawList);
      setCustomCards(normalized);
      commonUtils.writeStorageJson({ key: `${CACHE_PREFIX}${props.prefKey}`, value: normalized });
    }, () => undefined);
    return () => { cancelled = true; };
  }, [props.prefKey]);

  const persistCards = async (nextCards: readonly CustomTagCard[]): Promise<void> => {
    const prevCards = customCards;
    mutatedRef.current = true;
    setCustomCards(nextCards);
    commonUtils.writeStorageJson({ key: `${CACHE_PREFIX}${props.prefKey}`, value: nextCards });
    try {
      await httpBase.requestJson({
        path: './api/auth/preferences', method: 'PATCH', silent: true,
        body: { preferences: { [props.prefKey]: nextCards } }, reason: '持久化自定义标签筛选卡片配置',
      });
    } catch (err: unknown) {
      setCustomCards(prevCards);
      commonUtils.writeStorageJson({ key: `${CACHE_PREFIX}${props.prefKey}`, value: prevCards });
      throw err;
    }
  };

  const handleSaveCard = async (): Promise<void> => {
    const cleanName = draft.name.trim();
    const cleanTags = commonUtils.normalizeTagList({ raw: draft.tags });
    const cleanCat = draft.category.trim();
    if (!cleanName || (cleanTags.length === 0 && !cleanCat) || saving) return;
    const newCard: CustomTagCard = {
      id: `card_${String(Date.now())}`, name: cleanName, tags: cleanTags, tagMode: draft.tagMode,
      category: cleanCat || undefined,
    };
    setSaving(true);
    try {
      await persistCards([...customCards, newCard]);
      setModalOpen(false);
      setDraft(INIT_DRAFT);
      void antdMsg.success(`已添加筛选卡片「${cleanName}」`);
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '保存自定义标签卡片失败' }));
    } finally { setSaving(false); }
  };

  const handleRemoveCard = async (cardId: string): Promise<void> => {
    if (removingId === cardId || saving) return;
    setRemovingId(cardId);
    try {
      await persistCards(customCards.filter((c) => c.id !== cardId));
      void antdMsg.success('已移除自定义筛选卡片');
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '移除筛选卡片失败' }));
    } finally { setRemovingId((prev) => (prev === cardId ? '' : prev)); }
  };

  const showPresets = customCards.length === 0;
  const visibleCards = showPresets ? buildSmartPresets(props.prefKey, props.availableTags) : customCards;
  const isAllActive = props.activeTags.length === 0 && (props.activeCategory ?? '').trim().length === 0;
  const saveDisabled = !draft.name.trim() || (draft.tags.length === 0 && !draft.category.trim());

  return (
    <div className="jb-custom-tag-cards" role="region" aria-label="自定义标签筛选卡片栏">
      <button type="button" className="jb-custom-tag-cards__item" data-active={isAllActive}
        onClick={() => props.onApplyFilter({ tags: [], category: '' })}>
        <span>全部</span>
      </button>
      {visibleCards.map((card) => {
        const active = isCardMatched(card, props.activeTags, props.activeTagMode, props.activeCategory);
        const cardMode: CustomTagMatchMode = card.tagMode === 'or' ? 'or' : 'and';
        const modeLabel = cardMode === 'or' ? '或' : '且';
        return (
          <div key={card.id} className="jb-custom-tag-cards__chip" data-active={active} data-preset={showPresets}>
            <button type="button" className="jb-custom-tag-cards__chip-btn"
              title={`点击筛选（${modeLabel}）：${card.tags.map((t) => `#${t}`).join(' ')}`}
              onClick={() => {
                if (active) props.onApplyFilter({ tags: [], category: '' });
                else props.onApplyFilter({ tags: card.tags, tagMode: cardMode, category: card.category });
              }}>
              <span className="jb-custom-tag-cards__name">{card.name}</span>
              {card.tags.length > 1 && (
                <>
                  <span className="jb-custom-tag-cards__mode" data-mode={cardMode}>{modeLabel}</span>
                  <span className="jb-custom-tag-cards__badge">{String(card.tags.length)}</span>
                </>
              )}
            </button>
            {!showPresets && (
              <button type="button" className="jb-custom-tag-cards__del" aria-label={`删除卡片 ${card.name}`}
                disabled={removingId === card.id} title="移除此筛选卡片"
                onClick={() => void handleRemoveCard(card.id)}>×</button>
            )}
          </div>
        );
      })}
      <button type="button" className="jb-custom-tag-cards__add" onClick={() => setModalOpen(true)}>
        <antdIcons.PlusOutlined /><span>自定义标签卡片</span>
      </button>
      <antd.Modal title="新建自定义标签筛选卡片" open={modalOpen} confirmLoading={saving} okText="保存卡片" cancelText="取消"
        onCancel={() => { if (!saving) setModalOpen(false); }} onOk={() => void handleSaveCard()}
        okButtonProps={{ disabled: saveDisabled }}>
        <div className="jb-modal-form">
          <ModalField label="卡片名称（如：商业变现 / 核心规范 / 待拍板）">
            <antd.Input maxLength={32} value={draft.name} placeholder="输入快捷筛选卡片名称…"
              onChange={(ev) => setDraft((p) => ({ ...p, name: ev.target.value }))} />
          </ModalField>
          <ModalField label="包含 #标签（可多选或输入新标签回车）">
            <antd.Select<string[]> mode="tags" className="jb-full-width" value={[...draft.tags]}
              options={props.availableTags.map((t) => ({ value: t, label: `#${t}` }))} placeholder="选择或输入 #标签…"
              onChange={(vals) => setDraft((p) => ({ ...p, tags: commonUtils.normalizeTagList({ raw: vals }) }))} />
          </ModalField>
          <ModalField label="标签组合逻辑">
            <antd.Radio.Group value={draft.tagMode} onChange={(ev) => {
              const rawVal: unknown = ev.target.value;
              if (rawVal === 'and' || rawVal === 'or') setDraft((p) => ({ ...p, tagMode: rawVal }));
            }}>
              <antd.Radio value="and">同时包含全部标签（且 AND）</antd.Radio>
              <antd.Radio value="or">包含任一标签（或 OR）</antd.Radio>
            </antd.Radio.Group>
          </ModalField>
          {props.availableCategories !== undefined && (
            <ModalField label="可选绑定分类">
              <antd.AutoComplete allowClear className="jb-full-width" value={draft.category}
                options={props.availableCategories.map((c) => ({ value: c, label: c }))}
                placeholder="不限分类（或选择/输入自定义分类）…"
                onChange={(category) => setDraft((p) => ({ ...p, category }))} />
            </ModalField>
          )}
        </div>
      </antd.Modal>
    </div>
  );
}
