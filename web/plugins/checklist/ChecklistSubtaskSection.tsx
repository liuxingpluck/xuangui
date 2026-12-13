/**
 * 积木 AI 「工作清单 / 工作台」父任务面包屑与直属子任务交互区块组件（ChecklistSubtaskSection）：
 * 1. ChecklistParentBreadcrumb：展示祖先任务可点击面包屑（点击直跳父任务）及「升为根任务」按钮；
 * 2. ChecklistSubtaskSection：展示「子任务（已完成/总数）」清单与顶部单行极速「+ 添加子任务」输入框；
 * 3. 调用方：ChecklistDetailPane.tsx、MobileChecklistDetailPage.tsx。
 */
import {
  ApartmentOutlined, CheckOutlined, DeleteOutlined, NodeIndexOutlined, PlusOutlined, VerticalAlignTopOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Popconfirm, type InputRef } from 'antd';
import { Fragment, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useChecklistStore } from '../../stores/ChecklistStore.ts';
import type { ChecklistItem } from '../../types/DomainTypes.ts';
import { extractErrorMessage } from '../../utils/CommonUtils.ts';
import { computeChecklistStatsMap, getChecklistAncestors } from './ChecklistTreeHelper.ts';

//==========================================================
// 1. 模块状态与属性契约
//==========================================================

/** 记录已消费的子任务聚焦脉冲序号，避免普通切换或重挂时重复抢焦滚动。 */
let lastConsumedFocusTick = 0;

/** 父任务面包屑导航组件属性契约。 */
export interface ChecklistParentBreadcrumbProps {
  readonly item: ChecklistItem;    /** 当前右侧详情面板展示的子任务对象 */
}

/** 直属子任务列表与极速创建区组件属性契约。 */
export interface ChecklistSubtaskSectionProps {
  readonly item: ChecklistItem;    /** 当前右侧详情面板展示的父任务对象 */
}


//==========================================================
// 2. 父任务面包屑导航组件
//==========================================================

/** 渲染当前子任务顶部的祖先面包屑导航与「升为根任务」按钮。 */
export function ChecklistParentBreadcrumb(props: ChecklistParentBreadcrumbProps): JSX.Element | null {
  // 1. 提取当前任务的有序祖先链，顶层根任务直接隐藏面包屑
  const { message: antdMsg } = App.useApp();
  const { items, selectItem, updateItem } = useChecklistStore();
  const [promoting, setPromoting] = useState(false);

  const ancestors = useMemo(() => getChecklistAncestors({ items, targetId: props.item.id }), [items, props.item.id]);
  if (props.item.parentId === null && ancestors.length === 0) return null;


  // 2. 将当前子任务清空 parentId 升为顶层根任务
  const handlePromote = async (): Promise<void> => {
    if (promoting) return;
    setPromoting(true);
    try { await updateItem({ id: props.item.id, parentId: null }); void antdMsg.success('已升为顶层根任务'); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally { setPromoting(false); }
  };


  // 3. 渲染面包屑路径与升为根任务按钮
  return (
    <div className="jb-chk-breadcrumb" aria-label="所属父任务路径">
      <div className="jb-chk-breadcrumb__trail">
        <span className="jb-chk-breadcrumb__prefix"><ApartmentOutlined /><span>上级：</span></span>
        {ancestors.length === 0 && <span className="jb-chk-breadcrumb__orphan">未找到原父任务</span>}
        {ancestors.map((anc, idx) => (
          <Fragment key={anc.id}>
            {idx > 0 && <span className="jb-chk-breadcrumb__sep">/</span>}
            <button type="button" className="jb-chk-breadcrumb__link" title={`点击跳转至父任务：${anc.title}`}
              onClick={() => selectItem({ itemId: anc.id })}>{anc.title}</button>
          </Fragment>
        ))}
      </div>
      <Button size="small" type="link" className="jb-chk-breadcrumb__promote" icon={<VerticalAlignTopOutlined />}
        loading={promoting} onClick={() => void handlePromote()}>升为根任务</Button>
    </div>
  );
}

//==========================================================
// 3. 直属子任务列表与极速创建区块
//==========================================================

/** 渲染当前任务的「子任务（已完成/总数）」交互区块与极速单行新增栏。 */
export function ChecklistSubtaskSection(props: ChecklistSubtaskSectionProps): JSX.Element {
  // 1. 订阅清单 Store、维护极速新增草稿与子任务聚焦脉冲响应
  const { message: antdMsg } = App.useApp();
  const s = useChecklistStore();
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [busySubId, setBusySubId] = useState('');
  const addInputRef = useRef<InputRef | null>(null);

  useEffect(() => { setDraft(''); }, [props.item.id]);

  // 仅当收到未消费的聚焦脉冲且目标命中当前任务时，下一帧聚焦并平滑滚入视口
  useEffect(() => {
    const tick = s.subtaskFocusTick;
    if (tick <= 0 || tick <= lastConsumedFocusTick || s.subtaskFocusTargetId !== props.item.id) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      if (addInputRef.current === null) return;
      lastConsumedFocusTick = tick;
      addInputRef.current.focus();
      addInputRef.current.input?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [s.subtaskFocusTick, s.subtaskFocusTargetId, props.item.id]);


  // 2. 筛选直属子任务、计算嵌套进度并定义创建/勾选/删除处理器
  const directSubs = useMemo(() => s.items.filter((e) => e.parentId === props.item.id), [s.items, props.item.id]);
  const statsById = useMemo(() => computeChecklistStatsMap({ items: s.items }), [s.items]);
  const doneCount = directSubs.filter((sub) => sub.done).length;
  const totalCount = directSubs.length;

  /** 回车极速创建直属子任务（保留当前父任务选中态并自动续焦）。 */
  const handleAdd = async (): Promise<void> => {
    const clean = draft.trim();
    if (clean.length === 0 || creating) return;
    setCreating(true);
    try {
      await s.createItem({ title: clean, parentId: props.item.id, done: false, preserveSelection: true });
      setDraft(''); addInputRef.current?.focus();
    } catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally { setCreating(false); }
  };

  /** 按子任务 ID 加锁执行勾选或删除操作。 */
  const runSub = async (subId: string, task: () => Promise<unknown>, okTip?: string): Promise<void> => {
    if (busySubId === subId) return;
    setBusySubId(subId);
    try { await task(); if (okTip !== undefined) void antdMsg.success(okTip); }
    catch (err: unknown) { void antdMsg.error(extractErrorMessage({ err })); }
    finally { setBusySubId((prev) => (prev === subId ? '' : prev)); }
  };


  // 3. 渲染子任务标题进度、单行极速新增栏与直属子任务列表
  return (
    <section className="jb-chk-subtasks" aria-label="直属子任务管理">
      <div className="jb-chk-detail-section-head">
        <span className="jb-chk-detail-section-head__title">
          <NodeIndexOutlined /><span>子任务（{String(doneCount)}/{String(totalCount)}）</span>
        </span>
        {totalCount > 0 && (
          <span className="jb-chk-subtask-progress-pill" data-all-done={doneCount === totalCount}>
            {String(doneCount)}/{String(totalCount)}
          </span>
        )}
      </div>

      <div className="jb-chk-subtasks__add-row">
        <Input ref={addInputRef} size="small" disabled={creating} value={draft} aria-label="添加直属子任务输入框"
          prefix={<PlusOutlined className="jb-chk-quickbar__plus" />} placeholder="+ 添加子任务（回车立刻创建）…"
          onChange={(ev) => setDraft(ev.target.value)} onPressEnter={() => void handleAdd()} />
        <Button size="small" type="primary" loading={creating} disabled={draft.trim().length === 0}
          onClick={() => void handleAdd()}>添加</Button>
      </div>

      {totalCount === 0 && <div className="jb-empty-hint">暂无子任务，可在上方直接输入标题回车拆分步骤</div>}
      {totalCount > 0 && (
        <div className="jb-chk-subtasks__list" role="list" aria-label="直属子任务列表">
          {directSubs.map((sub) => {
            const subStats = statsById.get(sub.id);
            const title = sub.done ? '标为未完成' : '标为已完成';
            return (
              <div key={sub.id} role="listitem" className="jb-chk-subtask-row" data-done={sub.done}>
                <button type="button" className="jb-chk-card__check jb-chk-subtask-row__check" data-checked={sub.done}
                  disabled={busySubId === sub.id} aria-label={title} title={title}
                  onClick={() => void runSub(sub.id, () => s.toggleItemDone({ id: sub.id, done: !sub.done }))}>
                  {sub.done && <CheckOutlined />}
                </button>
                <button type="button" className="jb-chk-subtask-row__main" title="点击进入该子任务详情"
                  onClick={() => s.selectItem({ itemId: sub.id })}>
                  <span className="jb-chk-subtask-row__title">{sub.title}</span>
                  {sub.tags.length > 0 && (
                    <span className="jb-chk-subtask-row__tags">
                      {sub.tags.slice(0, 3).map((t) => <span key={t} className="jb-chk-subtask-row__tag">#{t}</span>)}
                    </span>
                  )}
                  {subStats !== undefined && subStats.subtaskTotal > 0 && (
                    <span className="jb-chk-subtask-row__nested">
                      {String(subStats.subtaskDone)}/{String(subStats.subtaskTotal)}
                    </span>
                  )}
                </button>
                <Popconfirm title="确定删除这条子任务吗？" okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
                  onConfirm={() => void runSub(sub.id, () => s.deleteItem({ id: sub.id }), '已删除子任务')}>
                  <button type="button" className="jb-chk-subtask-row__del" disabled={busySubId === sub.id}
                    title="删除子任务" aria-label={`删除子任务 ${sub.title}`}><DeleteOutlined /></button>
                </Popconfirm>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
