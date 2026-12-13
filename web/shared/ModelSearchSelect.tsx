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

/** 单个模型下拉选项条目结构。 */
export interface ModelSearchOption {
  readonly value: string;    /** 模型唯一标识值（空串代表默认跟随项） */
  readonly label: string;    /** 选项展示文本 */
}

/** 供应商筛选胶囊统计项结构。 */
interface ProviderChipItem {
  readonly id: string;       /** 供应商前缀标识 */
  readonly count: number;    /** 该供应商下可用模型数量 */
}

/** 全局可搜索模型选择器属性契约。 */
export interface ModelSearchSelectProps {
  readonly options: readonly ModelSearchOption[];    /** 全部候选模型选项列表 */
  readonly value?: string;                           /** 当前选中模型值 */
  readonly placeholder?: string;                     /** 未选中时占位文案 */
  readonly ariaLabel?: string;                       /** 无障碍语义标签 */
  readonly size?: 'small' | 'middle' | 'large';      /** 触发器尺寸 */
  readonly className?: string;                       /** 可选额外样式类名 */
  readonly disabled?: boolean;                       /** 是否禁用选择器 */
  readonly loading?: boolean;                        /** 是否显示加载态 */
  readonly allowClear?: boolean;                     /** 是否允许清空选中项 */
  readonly popupMatchSelectWidth?: boolean | number; /** 浮层宽度匹配策略（默认 false） */
  readonly onChange: (nextValue: string) => void;    /** 切换选中模型回调 */
}

/** 从候选模型选项中按出现顺序提取供应商前缀列表与数量统计。 */
function extractProviderChips(options: readonly ModelSearchOption[]): readonly ProviderChipItem[] {
  const counts = new Map<string, number>();
  for (const item of options) {
    const cleanVal = item.value.trim();
    if (cleanVal.length === 0) continue;
    const slashIdx = cleanVal.indexOf('/');
    const providerId = slashIdx > 0 ? cleanVal.slice(0, slashIdx) : 'other';
    counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
  }
  const chips: ProviderChipItem[] = [];
  for (const [id, count] of counts.entries()) chips.push({ id, count });
  return chips;
}

/** 按供应商筛选与空格分词多关键词（大小写无关）过滤候选模型列表。 */
function filterModelOptions(input: {
  readonly options: readonly ModelSearchOption[];    /** 全量候选模型列表 */
  readonly providerFilter: string;                   /** 当前激活供应商筛选（空串为全部） */
  readonly query: string;                            /** 用户输入搜索关键词 */
}): ModelSearchOption[] {
  const cleanProvider = input.providerFilter.trim();
  const cleanQuery = input.query.trim().toLowerCase();
  const tokens = cleanQuery.length > 0 ? cleanQuery.split(/\s+/u).filter((t) => t.length > 0) : [];
  if (cleanProvider.length === 0 && tokens.length === 0) return [...input.options];

  const out: ModelSearchOption[] = [];
  for (const opt of input.options) {
    const val = opt.value.trim();
    if (cleanProvider.length > 0) {
      const hitProvider = val === cleanProvider || val.startsWith(`${cleanProvider}/`);
      if (!hitProvider) continue;
    }
    if (tokens.length > 0) {
      const hay = `${opt.value} ${opt.label}`.toLowerCase();
      if (!tokens.every((tok) => hay.includes(tok))) continue;
    }
    out.push(opt);
  }
  return out;
}

/**
 * 渲染带浮层置顶搜索输入框与供应商一键筛选胶囊的模型选择器。
 * @param props 候选模型列表、当前值与切换回调。
 * @returns 带增强搜索浮层的 Ant Design Select 组件。
 */
export function ModelSearchSelect(props: ModelSearchSelectProps): react.JSX.Element {
  const [open, setOpen] = react.useState(false);
  const [query, setQuery] = react.useState('');
  const [providerFilter, setProviderFilter] = react.useState('');
  const inputRef = react.useRef<InputRef | null>(null);
  const focusTimerRef = react.useRef<number | undefined>(undefined);

  react.useEffect(() => () => {
    if (focusTimerRef.current !== undefined) window.clearTimeout(focusTimerRef.current);
  }, []);

  const labelByValue = react.useMemo(() => {
    const map = new Map<string, string>();
    for (const opt of props.options) map.set(opt.value, opt.label);
    return map;
  }, [props.options]);

  const providerChips = react.useMemo(() => extractProviderChips(props.options), [props.options]);
  const totalModelCount = react.useMemo(
    () => props.options.filter((o) => o.value.trim().length > 0).length, [props.options],
  );
  const filteredOptions = react.useMemo(
    () => filterModelOptions({ options: props.options, providerFilter, query }),
    [props.options, providerFilter, query],
  );

  /** 控制浮层显隐：打开时自动聚焦顶部搜索框，关闭时重置筛选词保证下次展开看全貌。 */
  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setQuery('');
      setProviderFilter('');
      return;
    }
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    if (focusTimerRef.current !== undefined) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = undefined;
      inputRef.current?.focus();
    }, 40);
  };

  /** 响应顶部搜索框键盘事件：阻断 Select 默认劫持，Enter 选中首条命中模型，Escape 收起浮层。 */
  const handleSearchKeyDown = (ev: react.KeyboardEvent<HTMLInputElement>): void => {
    ev.stopPropagation();
    if (ev.key === 'Escape') {
      ev.preventDefault();
      handleOpenChange(false);
      return;
    }
    if (ev.key === 'Enter' && filteredOptions.length > 0) {
      ev.preventDefault();
      const picked = filteredOptions.find((o) => o.value.trim().length > 0) ?? filteredOptions[0];
      if (picked !== undefined) {
        props.onChange(picked.value);
        handleOpenChange(false);
      }
    }
  };

  const hasFilter = query.trim().length > 0 || providerFilter.length > 0;
  const popupWidthMatch = props.popupMatchSelectWidth ?? false;
  let countText = `${String(totalModelCount)} 项`;
  if (hasFilter) countText = `${String(filteredOptions.length)}/${String(props.options.length)}`;

  return (
    <antd.Select<string>
      size={props.size}
      className={props.className}
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      disabled={props.disabled === true}
      loading={props.loading === true}
      allowClear={props.allowClear === true}
      showSearch={false}
      open={open}
      onOpenChange={handleOpenChange}
      popupMatchSelectWidth={popupWidthMatch}
      styles={{ popup: { root: { minWidth: 360 } } }}
      value={props.value}
      options={filteredOptions}
      notFoundContent={<div className="jb-model-search-popup__empty">未找到匹配的模型</div>}
      labelRender={(item) => {
        const key = typeof item.value === 'string' ? item.value : String(item.value ?? '');
        return labelByValue.get(key) ?? item.label ?? key;
      }}
      onChange={(nextVal) => {
        props.onChange(typeof nextVal === 'string' ? nextVal : '');
        handleOpenChange(false);
      }}
      popupRender={(menu) => (
        <div className="jb-model-search-popup">
          <div className="jb-model-search-popup__head" onMouseDown={(ev) => ev.stopPropagation()}>
            <div className="jb-model-search-popup__input-row">
              <antd.Input
                ref={inputRef}
                size="small"
                allowClear
                prefix={<antdIcons.SearchOutlined className="jb-model-search-popup__icon" />}
                value={query}
                placeholder="搜索模型 / 供应商（空格多词，如 bailian max）…"
                aria-label="搜索模型关键词"
                onChange={(ev) => setQuery(ev.target.value)}
                onKeyDown={handleSearchKeyDown}
              />
              <span className="jb-model-search-popup__count">{countText}</span>
            </div>
            {providerChips.length > 1 && (
              <div className="jb-model-search-popup__chips" role="tablist" aria-label="按供应商筛选模型">
                <button
                  type="button"
                  className="jb-model-search-popup__chip"
                  data-active={providerFilter.length === 0}
                  onClick={() => setProviderFilter('')}
                >
                  全部
                </button>
                {providerChips.map((chip) => {
                  const active = providerFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      className="jb-model-search-popup__chip"
                      data-active={active}
                      onClick={() => setProviderFilter(active ? '' : chip.id)}
                    >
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
      )}
    />
  );
}
