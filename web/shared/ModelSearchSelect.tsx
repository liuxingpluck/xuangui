/**
 * 玄圭 AI 全局可搜索模型下拉选择器共享组件（`ModelSearchSelect`，桌面端与移动端双端复用）：
 * 1. 浮层置顶搜索栏：点开即自动聚焦可见输入框，支持多关键词（空格分词）大小写无关模糊搜索；
 * 2. 供应商一键胶囊：自动从候选模型前缀提取供应商列表（如 magpie / agy_acp / basalt-local），一键秒筛并实时计数；
 * 3. 快捷键闭环：搜索框内支持 Enter 立即选中首条匹配模型、Escape 收起浮层，并保留底部触发器已选模型文案稳定显示。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import type { InputRef } from 'antd/es/input';
import * as react from 'react';

interface ModelSearchOption {
  readonly value: string; readonly label: string;
}
interface ProviderChipItem {
  readonly id: string; readonly count: number;
}
interface ModelSearchSelectProps {
  readonly options: readonly ModelSearchOption[]; readonly value?: string;
  readonly placeholder?: string; readonly ariaLabel?: string;
  readonly size?: 'small' | 'middle' | 'large'; readonly className?: string;
  readonly disabled?: boolean; readonly loading?: boolean; readonly allowClear?: boolean;
  readonly popupMatchSelectWidth?: boolean | number;
  readonly onChange: (nextValue: string) => void;
}

function extractProviderChips(options: readonly ModelSearchOption[]): readonly ProviderChipItem[] {
  const counts = new Map<string, number>();
  for (const item of options) {
    const cleanVal = item.value.trim();
    if (!cleanVal) continue;
    const slashIdx = cleanVal.indexOf('/');
    const providerId = slashIdx > 0 ? cleanVal.slice(0, slashIdx) : 'other';
    counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
  }
  return Array.from(counts.entries(), ([id, count]) => ({ id, count }));
}

function filterModelOptions(
  options: readonly ModelSearchOption[], providerFilter: string, query: string,
): ModelSearchOption[] {
  const cleanProvider = providerFilter.trim();
  const cleanQuery = query.trim().toLowerCase();
  const tokens = cleanQuery ? cleanQuery.split(/\s+/u).filter(Boolean) : [];
  if (!cleanProvider && tokens.length === 0) return [...options];
  return options.filter((opt) => {
    const val = opt.value.trim();
    if (cleanProvider && val !== cleanProvider && !val.startsWith(`${cleanProvider}/`)) return false;
    if (tokens.length === 0) return true;
    const hay = `${opt.value} ${opt.label}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/** 渲染带浮层置顶搜索输入框与供应商一键筛选胶囊的模型选择器。 */
export function ModelSearchSelect(props: ModelSearchSelectProps): react.JSX.Element {
  const [open, setOpen] = react.useState(false);
  const [query, setQuery] = react.useState('');
  const [providerFilter, setProviderFilter] = react.useState('');
  const inputRef = react.useRef<InputRef | null>(null);
  const focusTimerRef = react.useRef<number | undefined>(undefined);

  react.useEffect(() => () => {
    if (focusTimerRef.current !== undefined) window.clearTimeout(focusTimerRef.current);
  }, []);

  const labelByValue = react.useMemo(() => new Map(props.options.map((o) => [o.value, o.label])), [props.options]);
  const providerChips = react.useMemo(() => extractProviderChips(props.options), [props.options]);
  const totalModelCount = react.useMemo(
    () => props.options.filter((o) => o.value.trim().length > 0).length, [props.options],
  );
  const filteredOptions = react.useMemo(
    () => filterModelOptions(props.options, providerFilter, query), [props.options, providerFilter, query],
  );

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen);
    if (!nextOpen) { setQuery(''); setProviderFilter(''); return; }
    window.requestAnimationFrame(() => inputRef.current?.focus());
    if (focusTimerRef.current !== undefined) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = undefined;
      inputRef.current?.focus();
    }, 40);
  };

  const handleSearchKeyDown = (ev: react.KeyboardEvent<HTMLInputElement>): void => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); handleOpenChange(false); return; }
    if (ev.key === 'Enter' && filteredOptions.length > 0) {
      ev.preventDefault();
      const picked = filteredOptions.find((o) => o.value.trim().length > 0) ?? filteredOptions[0];
      if (picked) { props.onChange(picked.value); handleOpenChange(false); }
    }
  };

  const hasFilter = query.trim().length > 0 || providerFilter.length > 0;
  let countText = `${String(totalModelCount)} 项`;
  if (hasFilter) countText = `${String(filteredOptions.length)}/${String(props.options.length)}`;

  return (
    <antd.Select<string> size={props.size} className={props.className} aria-label={props.ariaLabel}
      placeholder={props.placeholder} disabled={props.disabled === true} loading={props.loading === true}
      allowClear={props.allowClear === true} showSearch={false} open={open} onOpenChange={handleOpenChange}
      popupMatchSelectWidth={props.popupMatchSelectWidth ?? false} styles={{ popup: { root: { minWidth: 360 } } }}
      value={props.value} options={filteredOptions}
      notFoundContent={<div className="jb-model-search-popup__empty">未找到匹配的模型</div>}
      labelRender={(item) => {
        const key = typeof item.value === 'string' ? item.value : String(item.value ?? '');
        return labelByValue.get(key) ?? item.label ?? key;
      }}
      onChange={(nextVal) => {
        let nextStr = '';
        if (typeof nextVal === 'string') nextStr = nextVal;
        props.onChange(nextStr);
        handleOpenChange(false);
      }}
      popupRender={(menu) => (
        <div className="jb-model-search-popup">
          <div className="jb-model-search-popup__head" onMouseDown={(ev) => ev.stopPropagation()}>
            <div className="jb-model-search-popup__input-row">
              <antd.Input ref={inputRef} size="small" allowClear value={query} aria-label="搜索模型关键词"
                prefix={<antdIcons.SearchOutlined className="jb-model-search-popup__icon" />}
                placeholder="搜索模型 / 供应商（空格多词，如 bailian max）…"
                onChange={(ev) => setQuery(ev.target.value)} onKeyDown={handleSearchKeyDown} />
              <span className="jb-model-search-popup__count">{countText}</span>
            </div>
            {providerChips.length > 1 && (
              <div className="jb-model-search-popup__chips" role="tablist" aria-label="按供应商筛选模型">
                <button type="button" className="jb-model-search-popup__chip" data-active={!providerFilter}
                  onClick={() => setProviderFilter('')}>全部</button>
                {providerChips.map((chip) => {
                  const active = providerFilter === chip.id;
                  return (
                    <button key={chip.id} type="button" className="jb-model-search-popup__chip" data-active={active}
                      onClick={() => setProviderFilter(active ? '' : chip.id)}>
                      <span>{chip.id}</span>
                      <span className="jb-model-search-popup__chip-num">{String(chip.count)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {menu}
        </div>
      )} />
  );
}
