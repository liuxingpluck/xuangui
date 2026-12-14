/**
 * 积木 AI 执行轨迹渲染套件（N 层树形轨迹 + 精简预设模板块 +「插件 × 步骤」二维矩阵）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../stores/BotStore.ts';
import type * as types from '../types/Types.ts';
import * as traceTreeBuilder from './TraceTreeBuilder.ts';


// ======================================= 展示查表常量与源码位置/徽章校验工具 =======================================

const MAX_SOURCE_LINE_NUMBER = 5000;
const STATE_STYLE_MAP: Readonly<Record<string, { readonly label: string; readonly tone: string }>> = {
  idle: { label: 'idle · 空闲', tone: 'neutral' }, running: { label: 'running · 运行中', tone: 'running' },
  done: { label: 'done · 已完成', tone: 'ok' }, stopped: { label: 'stopped · 已停止', tone: 'warn' },
  failed: { label: 'failed · 失败', tone: 'err' }, archived: { label: 'archived · 已归档', tone: 'neutral' },
};
const ROLE_LABEL_MAP: Readonly<Record<string, string>> = {
  user: '用户提问', assistant: '助手回复', toolResult: '工具返回', system: '系统指令',
};
const PLUGIN_ACCENT_CLASS: Readonly<Record<string, string>> = {
  ch_web_api: 'is-web', ch_feishu: 'is-bots', bots: 'is-bots', sessions: 'is-sessions',
  'model-runner': 'is-model', tools: 'is-tools', 'session-store': 'is-store', resources: 'is-resources',
};

/** 校验轨迹源码定位串是否允许在界面展示并触发跳转。 */
export function canShowSourceLocation(
  input: { readonly location: string; readonly sourceAvailable: boolean },
): boolean {
  const clean = input.location.trim();
  if (!clean || clean.includes('..') || clean.includes('\0')) return false;
  const lower = clean.toLowerCase();
  if (lower.includes('.exe') || lower.includes('~bun') || lower.includes('$bunfs')) return false;
  if (clean.startsWith('prompts/')) {
    const sub = clean.slice(8);
    return sub.length > 0 && !sub.startsWith('/') && !sub.includes(':');
  }
  if (input.sourceAvailable !== true || clean.startsWith('/') || clean.startsWith('\\') || /^[A-Za-z]:/u.test(clean)) {
    return false;
  }
  const match = /^([A-Za-z0-9_./-]+\.(?:js|ts)):(\d+)$/u.exec(clean);
  if (!match?.[1] || !match[2] || match[1].startsWith('/')) return false;
  const lineNo = Number(match[2]);
  return Number.isInteger(lineNo) && lineNo >= 1 && lineNo <= MAX_SOURCE_LINE_NUMBER;
}

/** 依据步骤标签返回 Ant Design 徽章颜色名称。 */
export function resolveTagColor(input: { readonly tag: string; readonly isError: boolean }): string {
  if (input.isError) return 'red';
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') return 'blue';
  if (input.tag === 'EMIT') return 'green';
  if (input.tag === 'HANDLE') return 'geekblue';
  if (input.tag === 'CALL' || input.tag === 'READ') return 'cyan';
  return 'default';
}

function countDescendants(node: traceTreeBuilder.TraceTreeNode): number {
  return node.children.reduce((acc, child) => acc + countDescendants(child), node.children.length);
}


// ======================================= 精简预设模板渲染块（TraceTemplateBlock） =======================================

function renderStateBadge(stateName: string): react.JSX.Element {
  const clean = stateName.trim() || 'unknown';
  const mapped = STATE_STYLE_MAP[clean];
  return (
    <span className={`jb-trace-state-badge jb-trace-state-badge--${mapped?.tone ?? 'neutral'}`}>
      {mapped?.label ?? clean}
    </span>
  );
}

/** 根据轨迹节点的预设 template 类型分派渲染对应高可读精简信息卡片。 */
export function TraceTemplateBlock(props: { readonly template: types.TraceStepTemplate }): react.JSX.Element | null {
  const rec = props.template as unknown as Record<string, unknown>;
  let kind = '';
  if (typeof rec.type === 'string' && rec.type.trim()) kind = rec.type.trim();
  else if (typeof rec.kind === 'string' && rec.kind.trim()) kind = rec.kind.trim();

  if (kind === 'entry') {
    const tpl = props.template as types.TraceEntryTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--entry">
        <div className="jb-trace-tpl__title">
          <antdIcons.ThunderboltOutlined className="jb-icon-cyan" /><span>入口受理详情</span>
        </div>
        {tpl.message.trim() && (
          <div className="jb-trace-tpl__msg-box">
            <span className="jb-trace-tpl__msg-label">消息正文</span>
            <div className="jb-trace-tpl__msg-text">{tpl.message}</div>
          </div>
        )}
        <div className="jb-trace-tpl__pills">
          {tpl.api && <span className="jb-trace-pill jb-trace-pill--api">API: {tpl.api}</span>}
          {tpl.botId && <span className="jb-trace-pill">Bot: {tpl.botId}</span>}
          {tpl.model && <span className="jb-trace-pill jb-trace-pill--cyan">模型: {tpl.model}</span>}
          {tpl.workspaceId && <span className="jb-trace-pill">工作区: {tpl.workspaceId}</span>}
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
          {renderStateBadge(tpl.fromState)}<span className="jb-trace-tpl__arrow">→</span>{renderStateBadge(tpl.toState)}
          <span className="jb-trace-pill">第 {String(tpl.steps)} 步</span>
          {tpl.model && <span className="jb-trace-pill jb-trace-pill--cyan">{tpl.model}</span>}
        </div>
      </div>
    );
  }
  if (kind === 'tools_list') {
    const tpl = props.template as types.TraceToolsListTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--tools">
        <div className="jb-trace-tpl__title">
          <antdIcons.AppstoreOutlined className="jb-icon-cyan" /><span>可用工具清单（{String(tpl.count)} 个）</span>
        </div>
        <div className="jb-trace-tpl__tool-tags">
          {tpl.tools.map((name, idx) => (
            <code key={`${name}-${String(idx)}`} className="jb-trace-tool-tag">{name}</code>
          ))}
        </div>
      </div>
    );
  }
  if (kind === 'tool_exec') {
    const tpl = props.template as types.TraceToolExecTemplate;
    let cls = 'jb-trace-tpl jb-trace-tpl--tool-exec';
    if (tpl.isError) cls += ' is-error';
    return (
      <div className={cls}>
        <div className="jb-trace-tpl__title">
          <antdIcons.ToolOutlined className="jb-icon-cyan" /><span>执行工具：</span>
          <code className="jb-trace-tool-tag jb-trace-tool-tag--active">{tpl.toolName}</code>
          {tpl.isError && <span className="jb-trace-state-badge jb-trace-state-badge--err">执行异常</span>}
        </div>
        {tpl.argsPreview.trim() && (
          <div className="jb-trace-tpl__io-row">
            <span className="jb-trace-tpl__io-key">入参摘要</span>
            <pre className="jb-trace-tpl__io-pre">{tpl.argsPreview}</pre>
          </div>
        )}
        {tpl.resultPreview.trim() && (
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
    const totalChars = tpl.segments.reduce((sum, seg) => sum + seg.chars, 0);
    return (
      <div className="jb-trace-tpl jb-trace-tpl--prompt">
        <div className="jb-trace-tpl__title">
          <antdIcons.FileTextOutlined className="jb-icon-cyan" /><span>提示词目录：</span>
          <code className="jb-trace-tpl__dir-code">{tpl.promptDir.trim() || 'prompts/'}</code>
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
  if (kind === 'message') {
    const msgTpl = props.template as types.TraceMessageTemplate;
    return (
      <div className="jb-trace-tpl jb-trace-tpl--msg">
        <div className="jb-trace-tpl__msg-inline">
          <span className="jb-trace-pill">{ROLE_LABEL_MAP[msgTpl.role] ?? msgTpl.role}</span>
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


// ======================================= N 层树形调用轨迹视图（TraceTreeView） =======================================

function TraceLocationBtn(input: {
  readonly location: string; readonly onOpenLocation: (loc: string) => void;
}): react.JSX.Element {
  return (
    <antd.Tooltip title={`在本地 VSCode 中打开 ${input.location}`}>
      <button type="button" className="jb-trace-loc-btn"
        onClick={(evt) => { evt.stopPropagation(); input.onOpenLocation(input.location); }}>
        <antdIcons.CodeOutlined /><span>{input.location}</span>
      </button>
    </antd.Tooltip>
  );
}

interface TraceTreeViewProps {
  readonly roots: readonly traceTreeBuilder.TraceTreeNode[];
  readonly branchExpandedIds: Readonly<Record<string, true>>;
  readonly detailExpandedIds: Readonly<Record<string, true>>;
  readonly onToggleBranch: (id: string) => void; readonly onToggleDetail: (id: string) => void;
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
  readonly onInspectStepJson?: (node: traceTreeBuilder.TraceTreeNode) => void;
  readonly onOpenLocation?: (location: string) => void; readonly sourceAvailable?: boolean;
}
interface TraceTreeItemProps extends Omit<TraceTreeViewProps, 'roots' | 'sourceAvailable'> {
  readonly node: traceTreeBuilder.TraceTreeNode; readonly isLast: boolean; readonly sourceAvailable: boolean;
}

function TraceTreeItem(props: TraceTreeItemProps): react.JSX.Element {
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
    && (entryEndpoint.length > 0 || (node.callChain?.length ?? 0) > 0);
  const showLoc = canShowSourceLocation({ location: node.source, sourceAvailable: props.sourceAvailable });
  const hasFootActions = showLoc || node.payloadRef !== undefined
    || props.onInspectStepJson !== undefined || (hasTemplate && node.summary.length > 0);
  const descendantCount = hasChildren && !isBranchExpanded ? countDescendants(node) : 0;

  return (
    <div className="jb-trace-tree__item" data-last={props.isLast} data-depth={node.depth} data-root={node.depth === 0}>
      <div className={cardClass} onClick={() => props.onToggleDetail(node.id)}>
        <div className="jb-trace-card__head">
          {hasChildren && (
            <button type="button" className="jb-trace-tree__toggle" aria-expanded={isBranchExpanded}
              aria-label={isBranchExpanded ? '折叠子调用分支' : '展开子调用分支'}
              onClick={(evt) => { evt.stopPropagation(); props.onToggleBranch(node.id); }}>
              {isBranchExpanded ? <antdIcons.DownOutlined /> : <antdIcons.RightOutlined />}
              <span className="jb-trace-tree__branch-cnt">{String(node.children.length)}</span>
            </button>
          )}
          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>
          {isEntryStep && <span className="jb-trace-step0-badge">步骤 0 · 入口</span>}
          {showFromPrefix && (
            <><span className="jb-trace-from-chip">{node.from}</span><span className="jb-trace-entry-arrow">→</span></>
          )}
          <span className="jb-trace-card__target">{node.target}</span>
          {node.handledEvent && <span className="jb-trace-event-pill">响应 {node.handledEvent}</span>}
          {node.durationText && <span className="jb-trace-card__dur">{node.durationText}</span>}
          {node.time && <span className="jb-trace-card__time">{node.time}</span>}
        </div>
        {node.reason && <div className="jb-trace-card__reason">{node.reason}</div>}
        {node.template && <TraceTemplateBlock template={node.template} />}
        {hasLegacyEntryBox && (
          <div className="jb-trace-entry-box">
            {entryEndpoint && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">入口 API：</span>
                <code className="jb-trace-entry-api">{entryEndpoint}</code>
              </div>
            )}
            {node.callChain && node.callChain.length > 0 && (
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
        {!hasTemplate && node.summary && <div className="jb-trace-card__summary">{node.summary}</div>}
        {isDetailExpanded && hasTemplate && node.summary && (
          <div className="jb-trace-card__detail"><div>摘要：{node.summary}</div></div>
        )}
        {hasFootActions && (
          <div className="jb-trace-card__foot">
            {showLoc && props.onOpenLocation && (
              <TraceLocationBtn location={node.source} onOpenLocation={props.onOpenLocation} />
            )}
            {showLoc && !props.onOpenLocation && (
              <span className="jb-trace-loc-chip"><antdIcons.CodeOutlined /><span>{node.source}</span></span>
            )}
            {node.payloadRef && (
              <button type="button" className="jb-trace-json-chip-btn"
                onClick={(evt) => {
                  evt.stopPropagation();
                  if (node.payloadRef) props.onInspectPayload(node.payloadRef);
                }}>
                <antdIcons.FileTextOutlined /><span>完整 JSON（{node.payloadRef.file}）</span>
              </button>
            )}
            {props.onInspectStepJson && (
              <button type="button" className="jb-trace-json-chip-btn"
                onClick={(evt) => { evt.stopPropagation(); props.onInspectStepJson?.(node); }}>
                <antdIcons.EyeOutlined /><span>步骤 JSON</span>
              </button>
            )}
            {hasTemplate && node.summary && (
              <button type="button" className="jb-trace-detail-toggle"
                onClick={(evt) => { evt.stopPropagation(); props.onToggleDetail(node.id); }}>
                {isDetailExpanded ? '收起摘要' : '原文摘要'}
              </button>
            )}
          </div>
        )}
      </div>
      {hasChildren && !isBranchExpanded && (
        <div className="jb-trace-tree__children jb-trace-tree__children--collapsed">
          <div className="jb-trace-tree__item" data-last="true">
            <button type="button" className="jb-trace-tree__collapsed-hint"
              onClick={() => props.onToggleBranch(node.id)}>
              <antdIcons.PlusSquareOutlined />
              <span>已折叠 {String(descendantCount)} 个子调用步骤（点击展开）</span>
            </button>
          </div>
        </div>
      )}
      {hasChildren && isBranchExpanded && (
        <div className="jb-trace-tree__children">
          {node.children.map((child, idx) => (
            <TraceTreeItem key={child.id} node={child} isLast={idx === node.children.length - 1}
              branchExpandedIds={props.branchExpandedIds} detailExpandedIds={props.detailExpandedIds}
              onToggleBranch={props.onToggleBranch} onToggleDetail={props.onToggleDetail}
              onInspectPayload={props.onInspectPayload} onInspectStepJson={props.onInspectStepJson}
              onOpenLocation={props.onOpenLocation} sourceAvailable={props.sourceAvailable} />
          ))}
        </div>
      )}
    </div>
  );
}

/** 渲染纯 DOM + Sass 清晰线条分块 N 层调用树视图。 */
export function TraceTreeView(props: TraceTreeViewProps): react.JSX.Element {
  const storeSourceAvailable = botStoreMod.useBotStore((s) => s.health?.sourceAvailable === true);
  const effectiveSource = props.sourceAvailable ?? storeSourceAvailable;
  return (
    <div className="jb-trace-tree" role="tree" aria-label="N 层树形执行轨迹">
      {props.roots.map((root, idx) => (
        <TraceTreeItem key={root.id} node={root} isLast={idx === props.roots.length - 1}
          branchExpandedIds={props.branchExpandedIds} detailExpandedIds={props.detailExpandedIds}
          onToggleBranch={props.onToggleBranch} onToggleDetail={props.onToggleDetail}
          onInspectPayload={props.onInspectPayload} onInspectStepJson={props.onInspectStepJson}
          onOpenLocation={props.onOpenLocation} sourceAvailable={effectiveSource} />
      ))}
    </div>
  );
}


// ======================================= 「插件 × 步骤」二维链路矩阵视图（TraceMatrixView） =======================================

function MatrixEntryCard(props: {
  readonly entry: traceTreeBuilder.MatrixCellEntry; readonly sourceAvailable: boolean;
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void; readonly onOpenLocation: (location: string) => void;
}): react.JSX.Element {
  const { entry } = props;
  const showLoc = canShowSourceLocation({ location: entry.location, sourceAvailable: props.sourceAvailable });
  const itemClass = entry.isError ? 'jb-trace-matrix__entry is-error' : 'jb-trace-matrix__entry';
  return (
    <div className={itemClass}>
      <div className="jb-trace-matrix__entry-head">
        <antd.Tag color={resolveTagColor({ tag: entry.tag, isError: entry.isError })} className="jb-trace-tag">
          {entry.tag}
        </antd.Tag>
        {entry.durationMs && <span className="jb-trace-matrix__dur">{entry.durationMs}</span>}
      </div>
      <div className="jb-trace-matrix__action" title={entry.reason}>{entry.action}</div>
      {entry.handledEvent && (
        <div className="jb-trace-matrix__event-badge" title={`响应事件：${entry.handledEvent}`}>
          响应 {entry.handledEvent}
        </div>
      )}
      {entry.callChain && entry.callChain.length > 0 && (
        <div className="jb-trace-matrix__chain" title={entry.callChain.join(' → ')}>{entry.callChain.join(' → ')}</div>
      )}
      {entry.reason && <div className="jb-trace-matrix__reason" title={entry.reason}>{entry.reason}</div>}
      {entry.preview && <div className="jb-trace-matrix__preview" title={entry.preview}>{entry.preview}</div>}
      {(showLoc || entry.payloadRef) && (
        <div className="jb-trace-matrix__entry-foot">
          {showLoc && <TraceLocationBtn location={entry.location} onOpenLocation={props.onOpenLocation} />}
          {entry.payloadRef && (
            <button type="button" className="jb-trace-matrix__json-btn"
              onClick={() => { if (entry.payloadRef) props.onInspectPayload(entry.payloadRef); }}>JSON</button>
          )}
        </div>
      )}
    </div>
  );
}

/** 渲染「插件 × 步骤」二维执行链路矩阵表。 */
export function TraceMatrixView(props: {
  readonly nodes: readonly traceTreeBuilder.TraceStepNode[];
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
  readonly onOpenLocation: (location: string) => void;
}): react.JSX.Element {
  const sourceAvailable = botStoreMod.useBotStore((s) => s.health?.sourceAvailable === true);
  const matrix = react.useMemo(() => traceTreeBuilder.buildTraceMatrix({ nodes: props.nodes }), [props.nodes]);
  if (matrix.columns.length === 0 || matrix.plugins.length === 0) {
    return <div className="jb-empty-hint">当前轨迹暂无可展示的执行链路步骤。</div>;
  }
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
                    {col.totalDurationLabel && <span className="jb-trace-card__dur">{col.totalDurationLabel}</span>}
                  </div>
                  <div className="jb-trace-matrix__col-title">{col.title}</div>
                  {col.startTime && <div className="jb-trace-matrix__col-time">{col.startTime}</div>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.plugins.map((plugin) => {
              const pluginMod = PLUGIN_ACCENT_CLASS[plugin];
              let chipCls = 'jb-trace-matrix__plugin-chip';
              if (pluginMod) chipCls += ` ${pluginMod}`;
              const rowMap = matrix.cells[plugin];
              return (
                <tr key={plugin}>
                  <th scope="row" className="jb-trace-matrix__plugin"><span className={chipCls}>{plugin}</span></th>
                  {matrix.columns.map((col) => {
                    const entries = rowMap?.[col.key] ?? [];
                    return (
                      <td key={`${plugin}-${col.key}`} className="jb-trace-matrix__cell">
                        {entries.length === 0 && <span className="jb-trace-matrix__empty">·</span>}
                        {entries.length > 0 && (
                          <div className="jb-trace-matrix__cell-list">
                            {entries.map((entry) => (
                              <MatrixEntryCard key={entry.id} entry={entry} sourceAvailable={sourceAvailable}
                                onInspectPayload={props.onInspectPayload} onOpenLocation={props.onOpenLocation} />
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
