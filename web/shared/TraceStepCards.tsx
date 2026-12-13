/**
 * 积木 AI 执行轨迹渲染套件（N 层树形轨迹 + 精简预设模板块 +「插件 × 步骤」二维矩阵）。
 * 1. `TraceTreeView`：纯 DOM + Sass 引导线 N 层嵌套调用树，支持关键主干折叠/展开、JSON 载荷查看与本地 VSCode 跳转。
 * 2. `TraceTemplateBlock`：直出入口受理、状态迁移、工具清单/执行、提示词分段注入、消息与模型调用精简信息块。
 * 3. `TraceMatrixView`：横轴逻辑步骤 × 纵轴参与插件二维执行链路矩阵表。
 * 4. 挂载方：`web/shared/SessionLogDrawer.tsx`、`web/mobile/shared/MobileTraceOverlay.tsx`。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../stores/BotStore.ts';
import type * as types from '../types/Types.ts';
import * as traceTreeBuilder from './TraceTreeBuilder.ts';

//==========================================================
// 展示查表常量与源码位置/徽章校验工具
//==========================================================

/** 允许在轨迹卡片展示并跳转 VSCode 的最大源码行号上限（拦截打包产物虚高行号）。 */
const MAX_SOURCE_LINE_NUMBER = 5000;

/** 会话状态编码到语义展示文案与颜色后缀的查表。 */
const STATE_STYLE_MAP: Readonly<Record<string, {
  readonly label: string; /** 状态中文标签 */
  readonly tone: string;  /** 颜色语义修饰名 */
}>> = {
  idle: { label: 'idle · 空闲', tone: 'neutral' },
  running: { label: 'running · 运行中', tone: 'running' },
  done: { label: 'done · 已完成', tone: 'ok' },
  stopped: { label: 'stopped · 已停止', tone: 'warn' },
  failed: { label: 'failed · 失败', tone: 'err' },
  archived: { label: 'archived · 已归档', tone: 'neutral' },
};

/** 消息角色编码到中文标签的查表。 */
const ROLE_LABEL_MAP: Readonly<Record<string, string>> = {
  user: '用户提问', assistant: '助手回复', toolResult: '工具返回', system: '系统指令',
};

/** 常见核心插件显示色标查表。 */
const PLUGIN_ACCENT_CLASS: Readonly<Record<string, string>> = {
  ch_web_api: 'is-web', ch_feishu: 'is-bots', bots: 'is-bots', sessions: 'is-sessions',
  'model-runner': 'is-model', tools: 'is-tools', 'session-store': 'is-store', resources: 'is-resources',
};

/**
 * 校验轨迹源码定位串是否允许在界面展示并触发跳转：
 * 仅放行合法 prompts/... 相对路径，或当 sourceAvailable === true 时干净的相对 src/ .js/.ts 路径。
 * 调用方：web/shared/TraceStepCards.tsx、web/shared/SessionLogDrawer.tsx。
 * @param input 包含定位文本与服务端源码可用标记的参数对象。
 * @returns 允许展示与点击跳转返回 true，否则返回 false。
 */
export function canShowSourceLocation(input: {
  readonly location: string;         /** 轨迹步骤来源定位字符串 */
  readonly sourceAvailable: boolean; /** 后端 health.sourceAvailable 源码可用状态 */
}): boolean {
  const clean = input.location.trim();
  if (clean.length === 0 || clean.includes('..') || clean.includes('\0')) return false;
  const lower = clean.toLowerCase();
  if (lower.includes('.exe') || lower.includes('~bun') || lower.includes('$bunfs')) return false;
  if (clean.startsWith('prompts/')) {
    const subPath = clean.slice('prompts/'.length);
    return subPath.length > 0 && !subPath.startsWith('/') && !subPath.includes(':');
  }
  if (input.sourceAvailable !== true) return false;
  if (clean.startsWith('/') || clean.startsWith('\\') || /^[A-Za-z]:/u.test(clean)) return false;
  const match = /^([A-Za-z0-9_./-]+\.(?:js|ts)):(\d+)$/u.exec(clean);
  if (match?.[1] === undefined || match[2] === undefined || match[1].startsWith('/')) return false;
  const lineNo = Number(match[2]);
  return Number.isInteger(lineNo) && lineNo >= 1 && lineNo <= MAX_SOURCE_LINE_NUMBER;
}

/**
 * 依据步骤标签返回 Ant Design 徽章颜色名称。
 * 调用方：web/shared/TraceStepCards.tsx。
 * @param input 步骤标签与错误标志。
 * @returns 色彩标识文本。
 */
export function resolveTagColor(input: {
  readonly tag: string;      /** 日志类别标签文本 */
  readonly isError: boolean; /** 是否存在执行错误 */
}): string {
  if (input.isError) return 'red';
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') return 'blue';
  if (input.tag === 'EMIT') return 'green';
  if (input.tag === 'HANDLE') return 'geekblue';
  if (input.tag === 'CALL' || input.tag === 'READ') return 'cyan';
  return 'default';
}

/**
 * 统计指定节点的全部子孙数量（用于折叠提示条展示）。
 * @param node 树节点。
 * @returns 子孙总数。
 */
function countDescendants(node: traceTreeBuilder.TraceTreeNode): number {
  let total = node.children.length;
  for (const child of node.children) total += countDescendants(child);
  return total;
}

//==========================================================
// 精简预设模板渲染块（TraceTemplateBlock）
//==========================================================

/**
 * 渲染单个会话状态彩色徽章。
 * @param stateName 原始状态名。
 * @returns 彩色状态徽章 JSX 元素。
 */
function renderStateBadge(stateName: string): react.JSX.Element {
  const clean = stateName.trim() || 'unknown';
  const mapped = STATE_STYLE_MAP[clean];
  const label = mapped !== undefined ? mapped.label : clean;
  const tone = mapped !== undefined ? mapped.tone : 'neutral';
  return <span className={`jb-trace-state-badge jb-trace-state-badge--${tone}`}>{label}</span>;
}

/**
 * 根据轨迹节点的预设 template 类型分派渲染对应高可读精简信息卡片。
 * @param props 包含 template 联合对象的属性。
 * @returns 预设信息块 JSX 元素或 null。
 */
export function TraceTemplateBlock(props: {
  readonly template: types.TraceStepTemplate; /** 结构化轨迹节点附带的精简模板对象 */
}): react.JSX.Element | null {
  // 1. 识别模板类型并分派渲染入口受理、状态迁移与工具清单卡片
  const rec = props.template as unknown as Record<string, unknown>;
  let kind = '';
  if (typeof rec.type === 'string' && rec.type.trim().length > 0) kind = rec.type.trim();
  else if (typeof rec.kind === 'string' && rec.kind.trim().length > 0) kind = rec.kind.trim();

  if (kind === 'entry') {
    const tpl = props.template as types.TraceEntryTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--entry">
        <div className="jb-trace-tpl__title">
          <antdIcons.ThunderboltOutlined className="jb-icon-cyan" />
          <span>入口受理详情</span>
        </div>
        {tpl.message.trim().length > 0 && (
          <div className="jb-trace-tpl__msg-box">
            <span className="jb-trace-tpl__msg-label">消息正文</span>
            <div className="jb-trace-tpl__msg-text">{tpl.message}</div>
          </div>
        )}
        <div className="jb-trace-tpl__pills">
          {tpl.api.length > 0 && <span className="jb-trace-pill jb-trace-pill--api">API: {tpl.api}</span>}
          {tpl.botId.length > 0 && <span className="jb-trace-pill">Bot: {tpl.botId}</span>}
          {tpl.model.length > 0 && <span className="jb-trace-pill jb-trace-pill--cyan">模型: {tpl.model}</span>}
          {tpl.workspaceId.length > 0 && <span className="jb-trace-pill">工作区: {tpl.workspaceId}</span>}
        </div>
      </div>
    );
  }
  if (kind === 'state_change') {
    const tpl = props.template as types.TraceStateChangeTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--state">
        <div className="jb-trace-tpl__state-row">
          <span className="jb-trace-tpl__state-label">状态迁移</span>
          {renderStateBadge(tpl.fromState)}
          <span className="jb-trace-tpl__arrow">→</span>
          {renderStateBadge(tpl.toState)}
          <span className="jb-trace-pill">第 {String(tpl.steps)} 步</span>
          {tpl.model.length > 0 && <span className="jb-trace-pill jb-trace-pill--cyan">{tpl.model}</span>}
        </div>
      </div>
    );
  }
  if (kind === 'tools_list') {
    const tpl = props.template as types.TraceToolsListTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--tools">
        <div className="jb-trace-tpl__title">
          <antdIcons.AppstoreOutlined className="jb-icon-cyan" />
          <span>可用工具清单（{String(tpl.count)} 个）</span>
        </div>
        <div className="jb-trace-tpl__tool-tags">
          {tpl.tools.map((name, idx) => (
            <code key={`${name}-${String(idx)}`} className="jb-trace-tool-tag">{name}</code>
          ))}
        </div>
      </div>
    );
  }


  // 2. 分派渲染工具执行与提示词分段注入卡片
  if (kind === 'tool_exec') {
    const tpl = props.template as types.TraceToolExecTemplate;
    let cls = 'jb-trace-tpl jb-trace-tpl--tool-exec';
    if (tpl.isError) cls += ' is-error';
    return (
      <div className={cls}>
        <div className="jb-trace-tpl__title">
          <antdIcons.ToolOutlined className="jb-icon-cyan" />
          <span>执行工具：</span>
          <code className="jb-trace-tool-tag jb-trace-tool-tag--active">{tpl.toolName}</code>
          {tpl.isError && <span className="jb-trace-state-badge jb-trace-state-badge--err">执行异常</span>}
        </div>
        {tpl.argsPreview.trim().length > 0 && (
          <div className="jb-trace-tpl__io-row">
            <span className="jb-trace-tpl__io-key">入参摘要</span>
            <pre className="jb-trace-tpl__io-pre">{tpl.argsPreview}</pre>
          </div>
        )}
        {tpl.resultPreview.trim().length > 0 && (
          <div className="jb-trace-tpl__io-row">
            <span className="jb-trace-tpl__io-key">返回摘要</span>
            <pre className="jb-trace-tpl__io-pre">{tpl.resultPreview}</pre>
          </div>
        )}
      </div>
    );
  }
  if (kind === 'prompt_inject') {
    const tpl = props.template as types.TracePromptInjectTemplate;
    const dirLabel = tpl.promptDir.trim() || 'prompts/';
    const totalChars = tpl.segments.reduce((sum, seg) => sum + seg.chars, 0);
    return (
      <div className="jb-trace-tpl jb-trace-tpl--prompt">
        <div className="jb-trace-tpl__title">
          <antdIcons.FileTextOutlined className="jb-icon-cyan" />
          <span>提示词目录：</span>
          <code className="jb-trace-tpl__dir-code">{dirLabel}</code>
          <span className="jb-trace-tpl__stat">{String(tpl.segments.length)} 段 · {String(totalChars)} 字符</span>
        </div>
        <div className="jb-trace-tpl__prompt-list">
          {tpl.segments.map((seg, idx) => (
            <div key={`${seg.path}-${String(idx)}`} className="jb-trace-tpl__prompt-row">
              <span className="jb-trace-tpl__prompt-name">{String(seg.order)}. {seg.name}</span>
              <code className="jb-trace-tpl__prompt-path">{seg.path}</code>
              <span className="jb-trace-tpl__prompt-chars">{String(seg.chars)} 字</span>
            </div>
          ))}
        </div>
      </div>
    );
  }


  // 3. 分派渲染消息预览与模型调用摘要卡片
  if (kind === 'message') {
    const msgTpl = props.template as types.TraceMessageTemplate;
    const roleLabel = ROLE_LABEL_MAP[msgTpl.role] ?? msgTpl.role;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--msg">
        <div className="jb-trace-tpl__msg-inline">
          <span className="jb-trace-pill">{roleLabel}</span>
          <span className="jb-trace-tpl__msg-preview">{msgTpl.preview}</span>
        </div>
      </div>
    );
  }
  if (kind === 'model_call') {
    const callTpl = props.template as types.TraceModelCallTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--model">
        <div className="jb-trace-tpl__pills">
          <span className="jb-trace-pill jb-trace-pill--cyan">模型: {callTpl.model}</span>
          <span className="jb-trace-pill">携带消息: {String(callTpl.messageCount)} 条</span>
        </div>
      </div>
    );
  }
  return null;
}

//==========================================================
// N 层树形调用轨迹视图（TraceTreeView）
//==========================================================

/**
 * 渲染可点击打开本地 VSCode 的相对源码位置按钮（绝不显示宿主机绝对路径）。
 * @param input 相对位置文本、悬停提示与点击跳转回调。
 * @returns 位置跳转按钮 JSX 元素。
 */
function TraceLocationBtn(input: {
  readonly location: string;                      /** 相对 src/ 的文件与行号 */
  readonly onOpenLocation: (loc: string) => void; /** 打开 VSCode 回调 */
}): react.JSX.Element {
  return (
    <antd.Tooltip title={`在本地 VSCode 中打开 ${input.location}`}>
      <button
        type="button" className="jb-trace-loc-btn"
        onClick={(evt) => {
          evt.stopPropagation();
          input.onOpenLocation(input.location);
        }}
      >
        <antdIcons.CodeOutlined />
        <span>{input.location}</span>
      </button>
    </antd.Tooltip>
  );
}

/** N 层树形轨迹视图组件属性契约。 */
export interface TraceTreeViewProps {
  readonly roots: readonly traceTreeBuilder.TraceTreeNode[];            /** 顶层 N 层树根节点数组 */
  readonly branchExpandedIds: Readonly<Record<string, true>>;           /** 已展开子分支的节点 ID 映射表 */
  readonly detailExpandedIds: Readonly<Record<string, true>>;           /** 已展开细节摘要的节点 ID 映射表 */
  readonly onToggleBranch: (id: string) => void;                        /** 切换指定节点分支折叠/展开回调 */
  readonly onToggleDetail: (id: string) => void;                        /** 切换指定节点细节摘要展开回调 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;      /** 点击查看完整脱敏 JSON 回调 */
  readonly onInspectStepJson?: (node: traceTreeBuilder.TraceTreeNode) => void; /** 移动端查看步骤 JSON 回调 */
  readonly onOpenLocation?: (location: string) => void;                 /** 点击打开本地 VSCode 位置回调 */
  readonly sourceAvailable?: boolean;                                   /** 可选源码可用标记 */
}

/** N 层树形单节点组件属性。 */
interface TraceTreeItemProps extends Omit<TraceTreeViewProps, 'roots' | 'sourceAvailable'> {
  readonly node: traceTreeBuilder.TraceTreeNode; /** 结构化或回退解析树节点 */
  readonly isLast: boolean;                      /** 是否为同层兄弟最后一项 */
  readonly sourceAvailable: boolean;             /** 本地源码是否可用 */
}

/**
 * 递归渲染单个树形轨迹节点、精简模板卡片及其 N 层带垂直/折角连线的子节点容器。
 * @param props 当前树节点、折叠/展开集合及交互回调。
 * @returns 树形节点块 JSX 元素。
 */
function TraceTreeItem(props: TraceTreeItemProps): react.JSX.Element {
  // 1. 计算节点折叠态、样式类名、兼容入口盒与操作栏显示标志
  const { node } = props;
  const hasChildren = node.children.length > 0;
  const isBranchExpanded = props.branchExpandedIds[node.id] === true;
  const isDetailExpanded = props.detailExpandedIds[node.id] === true;
  const isEntryStep = (node.tag === 'ENTRY' || node.tag === 'HTTP') && node.depth === 0;
  const hasTemplate = node.template !== undefined;
  const showFromPrefix = node.from.length > 0 && node.from !== node.target
    && !node.target.includes(' -> ') && !node.target.includes(' → ');

  let cardClass = 'jb-trace-card jb-trace-card--nested';
  if (node.depth === 0) cardClass = 'jb-trace-card jb-trace-card--root';
  if (node.isError) cardClass += ' jb-trace-card--error';

  const entryEndpoint = node.entryEndpoint ?? '';
  const hasLegacyEntryBox = !hasTemplate && isEntryStep
    && (entryEndpoint.length > 0 || (node.callChain !== undefined && node.callChain.length > 0));
  const showSourceLocation = canShowSourceLocation({
    location: node.source, sourceAvailable: props.sourceAvailable,
  });
  const hasFootActions = showSourceLocation || node.payloadRef !== undefined
    || props.onInspectStepJson !== undefined || (hasTemplate && node.summary.length > 0);
  const descendantCount = hasChildren && !isBranchExpanded ? countDescendants(node) : 0;


  // 2. 渲染当前轨迹卡片主体（顶栏、模板区、摘要与源码/JSON 操作栏）及递归子树容器
  return (
    <div className="jb-trace-tree__item" data-last={props.isLast} data-depth={node.depth} data-root={node.depth === 0}>
      <div className={cardClass} onClick={() => props.onToggleDetail(node.id)}>
        <div className="jb-trace-card__head">
          {hasChildren && (
            <button
              type="button" className="jb-trace-tree__toggle" aria-expanded={isBranchExpanded}
              aria-label={isBranchExpanded ? '折叠子调用分支' : '展开子调用分支'}
              onClick={(evt) => {
                evt.stopPropagation();
                props.onToggleBranch(node.id);
              }}
            >
              {isBranchExpanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}
              <span className="jb-trace-tree__branch-cnt">{String(node.children.length)}</span>
            </button>
          )}
          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>
          {isEntryStep && <span className="jb-trace-step0-badge">步骤 0 · 入口</span>}
          {showFromPrefix && (
            <>
              <span className="jb-trace-from-chip">{node.from}</span>
              <span className="jb-trace-entry-arrow">→</span>
            </>
          )}
          <span className="jb-trace-card__target">{node.target}</span>
          {node.handledEvent !== undefined && node.handledEvent.length > 0 && (
            <span className="jb-trace-event-pill">响应 {node.handledEvent}</span>
          )}
          {node.durationText.length > 0 && <span className="jb-trace-card__dur">{node.durationText}</span>}
          {node.time.length > 0 && <span className="jb-trace-card__time">{node.time}</span>}
        </div>

        {node.reason.length > 0 && <div className="jb-trace-card__reason">{node.reason}</div>}
        {node.template !== undefined && <TraceTemplateBlock template={node.template} />}

        {hasLegacyEntryBox && (
          <div className="jb-trace-entry-box">
            {entryEndpoint.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">入口 API：</span>
                <code className="jb-trace-entry-api">{entryEndpoint}</code>
              </div>
            )}
            {node.callChain !== undefined && node.callChain.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">经过的函数链：</span>
                <span className="jb-trace-entry-chain">
                  {node.callChain.map((fnName, idx) => (
                    <react.Fragment key={`${fnName}-${String(idx)}`}>
                      {idx > 0 && <span className="jb-trace-entry-arrow">→</span>}
                      <code className="jb-trace-entry-hop">{fnName}</code>
                    </react.Fragment>
                  ))}
                </span>
              </div>
            )}
          </div>
        )}

        {!hasTemplate && node.summary.length > 0 && <div className="jb-trace-card__summary">{node.summary}</div>}
        {isDetailExpanded && hasTemplate && node.summary.length > 0 && (
          <div className="jb-trace-card__detail"><div>摘要：{node.summary}</div></div>
        )}

        {hasFootActions && (
          <div className="jb-trace-card__foot">
            {showSourceLocation && props.onOpenLocation !== undefined && (
              <TraceLocationBtn location={node.source} onOpenLocation={props.onOpenLocation} />
            )}
            {showSourceLocation && props.onOpenLocation === undefined && (
              <span className="jb-trace-loc-chip">
                <antdIcons.CodeOutlined />
                <span>{node.source}</span>
              </span>
            )}
            {node.payloadRef !== undefined && (
              <button
                type="button" className="jb-trace-json-chip-btn"
                onClick={(evt) => {
                  evt.stopPropagation();
                  if (node.payloadRef !== undefined) props.onInspectPayload(node.payloadRef);
                }}
              >
                <antdIcons.FileTextOutlined />
                <span>完整 JSON（{node.payloadRef.file}）</span>
              </button>
            )}
            {props.onInspectStepJson !== undefined && (
              <button
                type="button" className="jb-trace-json-chip-btn"
                onClick={(evt) => {
                  evt.stopPropagation();
                  props.onInspectStepJson?.(node);
                }}
              >
                <antdIcons.EyeOutlined />
                <span>步骤 JSON</span>
              </button>
            )}
            {hasTemplate && node.summary.length > 0 && (
              <button
                type="button" className="jb-trace-detail-toggle"
                onClick={(evt) => {
                  evt.stopPropagation();
                  props.onToggleDetail(node.id);
                }}
              >
                {isDetailExpanded ? '收起摘要' : '原文摘要'}
              </button>
            )}
          </div>
        )}
      </div>

      {hasChildren && !isBranchExpanded && (
        <div className="jb-trace-tree__children jb-trace-tree__children--collapsed">
          <div className="jb-trace-tree__item" data-last="true">
            <button
              type="button" className="jb-trace-tree__collapsed-hint"
              onClick={() => props.onToggleBranch(node.id)}
            >
              <antdIcons.PlusSquareOutlined />
              <span>已折叠 {String(descendantCount)} 个子调用步骤（点击展开）</span>
            </button>
          </div>
        </div>
      )}

      {hasChildren && isBranchExpanded && (
        <div className="jb-trace-tree__children">
          {node.children.map((child, idx) => (
            <TraceTreeItem
              key={child.id} node={child} isLast={idx === node.children.length - 1}
              branchExpandedIds={props.branchExpandedIds} detailExpandedIds={props.detailExpandedIds}
              onToggleBranch={props.onToggleBranch} onToggleDetail={props.onToggleDetail}
              onInspectPayload={props.onInspectPayload} onInspectStepJson={props.onInspectStepJson}
              onOpenLocation={props.onOpenLocation} sourceAvailable={props.sourceAvailable}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染纯 DOM + Sass 清晰线条分块 N 层调用树视图（替代平铺 AntD Timeline）。
 * 挂载方：web/shared/SessionLogDrawer.tsx、web/mobile/shared/MobileTraceOverlay.tsx。
 * @param props 树根节点、折叠状态集合与源码/JSON 交互回调。
 * @returns N 层调用树容器 JSX 元素。
 */
export function TraceTreeView(props: TraceTreeViewProps): react.JSX.Element {
  const storeSourceAvailable = botStoreMod.useBotStore((s) => s.health?.sourceAvailable === true);
  const effectiveSourceAvailable = props.sourceAvailable ?? storeSourceAvailable;

  return (
    <div className="jb-trace-tree" role="tree" aria-label="N 层树形执行轨迹">
      {props.roots.map((root, idx) => (
        <TraceTreeItem
          key={root.id} node={root} isLast={idx === props.roots.length - 1}
          branchExpandedIds={props.branchExpandedIds} detailExpandedIds={props.detailExpandedIds}
          onToggleBranch={props.onToggleBranch} onToggleDetail={props.onToggleDetail}
          onInspectPayload={props.onInspectPayload} onInspectStepJson={props.onInspectStepJson}
          onOpenLocation={props.onOpenLocation} sourceAvailable={effectiveSourceAvailable}
        />
      ))}
    </div>
  );
}

//==========================================================
// 「插件 × 步骤」二维链路矩阵视图（TraceMatrixView）
//==========================================================

/** 链路矩阵组件属性。 */
export interface TraceMatrixViewProps {
  readonly nodes: readonly traceTreeBuilder.TraceStepNode[];       /** 解析后的顶层轨迹节点列表 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void; /** 点击查看完整脱敏 JSON 回调 */
  readonly onOpenLocation: (location: string) => void;             /** 点击跳转 VSCode 源码位置回调 */
}

/**
 * 渲染单元格内的单条执行动作条目（标签、动作名、说明、预览与源码/JSON 交互按钮）。
 * @param props 条目数据与跳转/弹窗回调。
 * @returns 动作条目卡片 JSX 元素。
 */
function MatrixEntryCard(props: {
  readonly entry: traceTreeBuilder.MatrixCellEntry;                /** 矩阵单元格内的单条插件动作记录 */
  readonly sourceAvailable: boolean;                               /** 本地源码目录是否可用 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void; /** 点击查看完整脱敏 JSON 回调 */
  readonly onOpenLocation: (location: string) => void;             /** 点击打开 VSCode 源码位置回调 */
}): react.JSX.Element {
  // 1. 计算源码按钮可见性与错误态卡片样式类名
  const { entry } = props;
  const showLoc = canShowSourceLocation({ location: entry.location, sourceAvailable: props.sourceAvailable });
  const itemClass = entry.isError ? 'jb-trace-matrix__entry is-error' : 'jb-trace-matrix__entry';


  // 2. 渲染动作卡片头、事件/链路摘要与底部源码/JSON 快捷按钮
  return (
    <div className={itemClass}>
      <div className="jb-trace-matrix__entry-head">
        <antd.Tag color={resolveTagColor({ tag: entry.tag, isError: entry.isError })} className="jb-trace-tag">
          {entry.tag}
        </antd.Tag>
        {entry.durationMs.length > 0 && <span className="jb-trace-matrix__dur">{entry.durationMs}</span>}
      </div>
      <div className="jb-trace-matrix__action" title={entry.reason}>{entry.action}</div>
      {entry.handledEvent !== undefined && entry.handledEvent.length > 0 && (
        <div className="jb-trace-matrix__event-badge" title={`响应事件：${entry.handledEvent}`}>
          响应 {entry.handledEvent}
        </div>
      )}
      {entry.callChain !== undefined && entry.callChain.length > 0 && (
        <div className="jb-trace-matrix__chain" title={entry.callChain.join(' → ')}>
          {entry.callChain.join(' → ')}
        </div>
      )}
      {entry.reason.length > 0 && (
        <div className="jb-trace-matrix__reason" title={entry.reason}>{entry.reason}</div>
      )}
      {entry.preview.length > 0 && (
        <div className="jb-trace-matrix__preview" title={entry.preview}>{entry.preview}</div>
      )}
      {(showLoc || entry.payloadRef !== undefined) && (
        <div className="jb-trace-matrix__entry-foot">
          {showLoc && <TraceLocationBtn location={entry.location} onOpenLocation={props.onOpenLocation} />}
          {entry.payloadRef !== undefined && (
            <button
              type="button" className="jb-trace-matrix__json-btn"
              onClick={() => {
                if (entry.payloadRef !== undefined) props.onInspectPayload(entry.payloadRef);
              }}
            >
              JSON
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染「插件 × 步骤」二维执行链路矩阵表。
 * 挂载方：web/shared/SessionLogDrawer.tsx。
 * @param props 轨迹节点树与位置/JSON 交互回调。
 * @returns 二维链路矩阵 JSX 元素。
 */
export function TraceMatrixView(props: TraceMatrixViewProps): react.JSX.Element {
  // 1. 读取源码开关并基于轨迹节点构建二维矩阵模型，无数据时返回空态提示
  const sourceAvailable = botStoreMod.useBotStore((state) => state.health?.sourceAvailable === true);
  const matrix = react.useMemo(() => traceTreeBuilder.buildTraceMatrix({ nodes: props.nodes }), [props.nodes]);

  if (matrix.columns.length === 0 || matrix.plugins.length === 0) {
    return <div className="jb-empty-hint">当前轨迹暂无可展示的执行链路步骤。</div>;
  }


  // 2. 渲染顶部统计摘要与固定首列的插件×步骤二维滚动表格
  return (
    <div className="jb-trace-matrix-wrap">
      <div className="jb-trace-matrix__summary">
        <span>共 {String(matrix.plugins.length)} 个参与插件 · {String(matrix.columns.length)} 个逻辑步骤</span>
        <span className="jb-trace-tip">首列固定，横向滚动浏览全链路；点击源码位置或 JSON 可直达现场</span>
      </div>
      <div className="jb-trace-matrix-scroll" role="region" aria-label="插件与步骤执行链路矩阵表">
        <table className="jb-trace-matrix">
          <thead>
            <tr>
              <th scope="col" className="jb-trace-matrix__corner">插件 \ 步骤</th>
              {matrix.columns.map((col) => (
                <th key={col.key} scope="col" className="jb-trace-matrix__col-head">
                  <div className="jb-trace-matrix__col-top">
                    <span className="jb-trace-matrix__step-badge">步骤 {String(col.stepNo)}</span>
                    {col.totalDurationLabel.length > 0 && (
                      <span className="jb-trace-card__dur">{col.totalDurationLabel}</span>
                    )}
                  </div>
                  <div className="jb-trace-matrix__col-title">{col.title}</div>
                  {col.startTime.length > 0 && <div className="jb-trace-matrix__col-time">{col.startTime}</div>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.plugins.map((plugin) => {
              const pluginMod = PLUGIN_ACCENT_CLASS[plugin];
              let chipCls = 'jb-trace-matrix__plugin-chip';
              if (pluginMod !== undefined) chipCls += ` ${pluginMod}`;
              const rowMap = matrix.cells[plugin];
              return (
                <tr key={plugin}>
                  <th scope="row" className="jb-trace-matrix__plugin">
                    <span className={chipCls}>{plugin}</span>
                  </th>
                  {matrix.columns.map((col) => {
                    const entries = rowMap?.[col.key] ?? [];
                    return (
                      <td key={`${plugin}-${col.key}`} className="jb-trace-matrix__cell">
                        {entries.length === 0 && <span className="jb-trace-matrix__empty">·</span>}
                        {entries.length > 0 && (
                          <div className="jb-trace-matrix__cell-list">
                            {entries.map((entry) => (
                              <MatrixEntryCard
                                key={entry.id} entry={entry} sourceAvailable={sourceAvailable}
                                onInspectPayload={props.onInspectPayload} onOpenLocation={props.onOpenLocation}
                              />
                            ))}
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
