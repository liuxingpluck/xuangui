/**
 * 玄圭 AI 机器人隔离记忆、主动陪伴、飞书出站发送与聚焦画布内建工具集（归属 `plugins/builtin-tools`）：
 * 1. 提供记忆检索、原文读取、时序更新、渠道历史、主动推送、飞书文件发送和画布控制工具；
 * 2. 严格实施人头记忆域隔离（外部飞书绑定机器人仅读写 `bot_<id>`，其余归属 `master`）与目标越权拦截；
 * 3. 核心导出：`构造记忆与陪伴工具清单`、`构造飞书发送工具清单`、`buildFocusSetToolSpec`、`parseUiControlPayload`、`buildUiControlToolSpec`。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Bus } from '../../Bus.ts';
import type { ConfigSnapshot, SessionInstance, ToolRunInput, ToolSpec } from '../../types/Types.ts';
import * as boardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import * as fileAndCmdOps from './FileAndCmdOps.ts';

const { objSchema, pStr, pNum, pBool, pArr } = recordUtils;
/** 单次 `memory_read` 或历史回看允许返回的最大字符数。 */
const MAX_READ_CHARS = 16_000;
/** 对 `front` 与 `work` 两类会话均开放的工具作用域。 */
const ALL_SESSION_KINDS: readonly ('front' | 'work')[] = ['front', 'work'];
/** `feishu_send_file` 允许的消息发送形态白名单。 */
const ALLOWED_MSG_TYPES = new Set(['auto', 'image', 'file', 'audio', 'media', 'post', 'card']);
/** `focus_set` 允许的聚焦画布操作动词白名单。 */
const ALLOWED_FOCUS_ACTIONS = new Set(['set', 'add', 'update', 'hide', 'delete', 'viewport', 'get', 'search']);
/** `focus_set` 视口控制允许的相对缩放动作白名单。 */
const ALLOWED_ZOOM_ACTIONS = new Set(['in', 'out', 'fit', 'reset']);
/** 允许 `ui_control` 切换的一级主导航页签白名单。 */
const ALLOWED_UI_NAVS = new Set([
  'bots', 'workspace', 'checklist', 'knowledge', 'model-tree', 'settings', 'downloads',
]);
/** 允许 `ui_control` 悬浮透明引导气泡的预设视口方位白名单。 */
const ALLOWED_GUIDE_ANCHORS = new Set([
  'top-left', 'top-right', 'bottom-left', 'bottom-right', 'center-top', 'center-bottom',
]);
/** 悬浮引导气泡标题最大字符数、正文上限与自动淡出时长区间。 */
const MAX_GUIDE_TITLE_CHARS = 12;
const MAX_GUIDE_TEXT_CHARS = 280;
const MIN_GUIDE_DISMISS_MS = 1_000;
const MAX_GUIDE_DISMISS_MS = 120_000;
/** 允许 `ui_control` 切换的工作清单视图模式白名单。 */
const ALLOWED_CHECKLIST_VIEWS = new Set(['quadrant', 'grid', 'tree']);
/** 允许 `ui_control` 切换的设置子分类白名单。 */
const ALLOWED_SETTINGS_CATS = new Set([
  'general', 'models', 'bots', 'channels', 'scheduler', 'plugins', 'storage', 'dev',
]);

/** 规范化后的单张聚焦画布卡片结构类型。 */
type FocusCard = NonNullable<ReturnType<typeof boardUtils.normalizeSingleFocusCard>>;

/** `ui_control` 字符串透传字段及别名映射表。 */
const UI_CONTROL_STR_FIELDS: readonly (readonly [string, readonly string[]])[] = [
  ['openCardId', ['openCardId', 'open_card_id']],
  ['openKnowledgeId', ['openKnowledgeId', 'open_knowledge_id']],
  ['checklistSearch', ['checklistSearch', 'checklist_search']],
  ['checklistItemId', ['checklistItemId', 'checklist_item_id']],
  ['knowledgeSearch', ['knowledgeSearch', 'knowledge_search']],
  ['knowledgeDocId', ['knowledgeDocId', 'knowledge_doc_id']],
  ['openSessionTraceId', ['openSessionTraceId', 'open_session_trace_id']],
  ['topicSessionId', ['topicSessionId', 'topic_session_id']],
];

/** 读取参数记录中的字符串别名字段。 */
function readArg(args: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record: args, keys });
}

/** 读取当前会话归属的机器人 ID。 */
function resolveSessionBotId(session: SessionInstance, fallback: string): string {
  const val = session.读取扩展数据('botId') || session.row.meta.botId || session.row.currentBotId;
  return recordUtils.readNonEmptyText({ value: val, fallback });
}

/** 读取当前配置快照。 */
function readConfig(bus: Bus, reason: string): ConfigSnapshot {
  return bus.ReadVal({ from: 'builtin-tools', plugin: 'resources', key: 'config', reason });
}

/** 获取指定运行期子目录绝对路径。 */
function getRuntimeDir(bus: Bus, name: string, reason: string): string {
  return bus.CallFn({ from: 'builtin-tools', plugin: 'resources', fn: 'getRuntimeDir', args: [name], reason });
}

/** 检测指定插件当前是否挂载在线。 */
function isPluginOnline(bus: Bus, name: string, reason: string): boolean {
  return bus.CallFn({ from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline', args: [name], reason });
}

/** 构造归属 `builtin-tools` 的前后台通用工具定义。 */
function makeTool(spec: Omit<ToolSpec, 'owner' | 'sessionKinds'>): ToolSpec {
  return { owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS, ...spec };
}

/** 若指令含视口控制字段则向目标作用域广播聚焦视口事件。 */
function emitViewportIfPresent(cmd: Omit<boardUtils.UiControlCommand, 'at'>, scopeId: string): void {
  if (cmd.zoom === undefined && cmd.zoomAction === undefined
    && cmd.centerCardId === undefined && cmd.centerTitle === undefined) return;
  boardUtils.emitFocusViewportCommand({
    scopeId, zoom: cmd.zoom, zoomAction: cmd.zoomAction,
    centerCardId: cmd.centerCardId, centerTitle: cmd.centerTitle,
  });
}

/** 向集合追加某机器人对应的 `ch_bot_` 与 `ch_feishu_` 渠道目录名。 */
function addChannelDirPair(target: Set<string>, rawBotId: string): void {
  const safe = boardUtils.sanitizeChannelSegment(rawBotId);
  if (safe.length === 0) return;
  target.add(`ch_bot_${safe}`);
  target.add(`ch_feishu_${safe}`);
}

/** 从工具参数提取可选的画布视口缩放与焦点居中指令（无视口字段时返回 undefined）。 */
export function parseViewportFromArgs(
  args: Record<string, unknown>, scopeId: string,
): Omit<boardUtils.FocusViewportCommand, 'at'> | undefined {
  let zoom: number | undefined;
  if (typeof args.zoom === 'number' && Number.isFinite(args.zoom)) {
    zoom = Math.min(1.6, Math.max(0.45, Math.round(args.zoom * 100) / 100));
  }
  const rawAction = readArg(args, ['zoomAction', 'zoom_action']).toLowerCase();
  let zoomAction: 'in' | 'out' | 'fit' | 'reset' | undefined;
  if (ALLOWED_ZOOM_ACTIONS.has(rawAction)) zoomAction = rawAction as 'in' | 'out' | 'fit' | 'reset';
  const centerCardId = readArg(args, ['centerCardId', 'center_card_id']);
  const centerTitle = readArg(args, ['centerTitle', 'center_title']);
  if (zoom === undefined && zoomAction === undefined && centerCardId.length === 0 && centerTitle.length === 0) {
    return undefined;
  }
  return {
    scopeId,
    ...(zoom !== undefined ? { zoom } : {}),
    ...(zoomAction !== undefined ? { zoomAction } : {}),
    ...(centerCardId.length > 0 ? { centerCardId } : {}),
    ...(centerTitle.length > 0 ? { centerTitle } : {}),
  };
}


// ======================================= 1. 机器人隔离记忆与主动陪伴工具 =======================================

/** 校验外部客户沙箱禁入并解析当前会话归属的机器人记忆隔离域。 */
function requireMemoryDomain(bus: Bus, session: SessionInstance, toolName: string) {
  if (boardUtils.isExternalCustomerSession(session)) {
    throw new Error(`权限拦截：外部客户沙箱会话禁止调用内部工具 ${toolName}`);
  }
  const config = readConfig(bus, '按机器人配置解析当前会话记忆隔离域');
  const metaBotId = session.row.meta.botId;
  let botId = session.row.currentBotId;
  if (typeof metaBotId === 'string' && metaBotId.trim().length > 0) botId = metaBotId.trim();
  const isExternalBound = boardUtils.isExternalFeishuBoundBot({ config, botId });
  const isNonOwner = boardUtils.isNonMasterSession({ config, session, botId });
  const scope = boardUtils.resolveSessionMemoryScope({ config, session, botId });
  return { scope, botId, isExternalBound, isNonOwner, config };
}

/** 校验会话记忆域并解析当前 VGR 长期记忆身份（无权时抛出中文错误）。 */
function requireVgrContext(
  bus: Bus, session: SessionInstance, toolName: string, denyMsg: string, childBotId?: string,
) {
  const domain = requireMemoryDomain(bus, session, toolName);
  const identity = vgrMemorySync.resolveVgrMemoryIdentity({
    config: domain.config, session, botId: domain.botId, childBotId: childBotId || undefined,
  });
  if (identity === undefined) throw new Error(denyMsg);
  return { domain, identity };
}

/** 安全解析 `<dataDir>/memory/<scope>/` 目录及可选子文件路径，防止路径穿越与敏感文件读写。 */
function resolveSafeMemoryPath(bus: Bus, scope: string, relPath = '', createDir = false) {
  const safeScope = boardUtils.sanitizeChannelSegment(scope) || 'master';
  const memRoot = getRuntimeDir(bus, 'memory', '定位按机器人隔离的 memory 记忆总目录');
  const scopeDir = path.resolve(memRoot, safeScope);
  if (!pathGuard.严格位于目录内({ rootPath: memRoot, targetPath: scopeDir, allowRoot: false })) {
    throw new Error(`记忆隔离目录非法：${safeScope}`);
  }
  if (createDir) fs.mkdirSync(scopeDir, { recursive: true });
  const rawRel = relPath.trim();
  if (rawRel.length === 0) return { scopeDir, targetPath: scopeDir };
  const segments = pathGuard.校验相对路径段({ rawPath: rawRel, allowRoot: false });
  if (segments.some((seg) => pathGuard.是否敏感文件名({ fileName: seg }))) {
    throw new Error(`禁止读写敏感记忆路径：${rawRel}`);
  }
  const targetPath = path.resolve(scopeDir, ...segments);
  if (!pathGuard.严格位于目录内({ rootPath: scopeDir, targetPath, allowRoot: false })) {
    throw new Error(`记忆文件路径越界：${rawRel}`);
  }
  return { scopeDir, targetPath };
}

/** 递归收集隔离记忆目录下的普通文件正斜杠相对路径（跳过符号链接与临时文件）。 */
async function collectMemoryFiles(currentDir: string, prefix: string): Promise<string[]> {
  const entries = await fsp.readdir(currentDir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await collectMemoryFiles(path.join(currentDir, entry.name), rel);
      out.push(...nested);
    } else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** 优先读取 VGR 原文和关系，服务不可用时只读本地记忆库。 */
async function 读取记忆原文(
  docId: string, config: ReturnType<typeof vgrMemorySync.readVgrSyncConfig>,
): Promise<Record<string, unknown>> {
  if (config.autoSyncEnabled) {
    try {
      const res = await fetch(`${config.upstreamUrl}/passages/${docId}`, { signal: AbortSignal.timeout(4_000) });
      if (res.ok) { const body: unknown = await res.json(); return recordUtils.toPlainObject(body); }
    } catch { /* VGR 请求失败时降级查本地库 */ }
  }
  if (!config.dbPath || !fs.existsSync(config.dbPath)) return {};
  const rows = vgrMemorySync.queryVgrDocsRows(
    config.dbPath,
    'SELECT id, source, scope, bot, customer, session, title, text, at FROM docs WHERE id = ? LIMIT 1',
    [Number(docId)],
  );
  return { passage: rows[0] };
}

/** 执行 `read_channel_history`：按三层隔离权限回看近 N 天 `chat.md` 聊天记录。 */
async function runReadChannelHistory(bus: Bus, input: ToolRunInput): Promise<string> {
  const { scope, botId, isExternalBound, isNonOwner, config } = requireMemoryDomain(
    bus, input.session, 'read_channel_history',
  );
  if (isNonOwner && !isExternalBound) return `（当前非主人隔离域 ${scope} 无权回看主人渠道聊天记录）`;
  const isMaster = !isNonOwner && !isExternalBound;
  const accessibleSubIds = boardUtils.listAccessibleSubBotIds({ config, botId, isMaster });
  const daysRaw = Number(input.args.days);
  const days = Number.isInteger(daysRaw) && daysRaw >= 1 ? Math.min(daysRaw, 14) : 3;
  const maxRaw = Number(input.args.maxChars);
  const maxChars = Number.isInteger(maxRaw) && maxRaw >= 500 ? Math.min(maxRaw, MAX_READ_CHARS) : 10_000;

  // 1. 筛选当前隔离域可见的渠道目录集合
  const requestedChild = readArg(input.args, ['childBotId', 'child_bot_id']);
  let onlyChildDirs: Set<string> | undefined;
  if (requestedChild.length > 0) {
    const matched = config.bots.find(
      (b) => accessibleSubIds.includes(b.id) && (b.id === requestedChild || b.name === requestedChild),
    );
    if (matched === undefined) {
      if (!isMaster) throw new Error('权限拦截：非主人或外部好友会话禁止跨机器人读取无权访问的聊天记录');
      return `（当前机器人 ${botId} 下不存在可审计的子好友或子群：${requestedChild}）`;
    }
    onlyChildDirs = new Set<string>();
    addChannelDirPair(onlyChildDirs, matched.id);
  }
  const accessibleSubDirs = new Set<string>();
  for (const cid of accessibleSubIds) addChannelDirPair(accessibleSubDirs, cid);
  const externalBotDirs = new Set<string>();
  for (const botItem of config.bots) {
    if (Array.isArray(botItem.feishuOpenIds) && botItem.feishuOpenIds.length > 0) {
      addChannelDirPair(externalBotDirs, botItem.id);
    }
  }
  const channelsRoot = getRuntimeDir(bus, 'channels', '读取对应隔离域近期聊天历史用于自主复盘');
  const safeSelfBot = boardUtils.sanitizeChannelSegment(botId);
  const rawEntries = await fsp.readdir(channelsRoot, { withFileTypes: true });
  const chDirs = rawEntries
    .filter((d) => {
      if (!d.isDirectory() || (!d.name.startsWith('ch_bot_') && !d.name.startsWith('ch_feishu_'))) return false;
      if (onlyChildDirs !== undefined) return onlyChildDirs.has(d.name);
      if (isExternalBound) {
        return d.name === `ch_bot_${safeSelfBot}` || d.name === `ch_feishu_${safeSelfBot}`
          || accessibleSubDirs.has(d.name);
      }
      return accessibleSubDirs.has(d.name) || !externalBotDirs.has(d.name);
    })
    .map((d) => d.name).sort();

  // 2. 按渠道与日期倒序抽取最近 chat.md 片段，严控字符预算后恢复时间正序
  const chunks: string[] = [];
  let used = 0;
  let budgetFull = false;
  for (const chName of chDirs) {
    if (budgetFull) break;
    const chPath = path.join(channelsRoot, chName);
    const dayEntries = await fsp.readdir(chPath, { withFileTypes: true });
    const dayDirs = dayEntries
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/u.test(d.name))
      .map((d) => d.name).sort().slice(-days).reverse();
    for (const day of dayDirs) {
      const chatFile = path.join(chPath, day, 'chat.md');
      const stat = pathGuard.安全读取链接状态({ targetPath: chatFile });
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue;
      const body = await fsp.readFile(chatFile, 'utf8');
      const slice = body.length > 4000 ? body.slice(-4000) : body;
      const header = `## [${chName} / ${day}]\n`;
      const block = `${header}${slice}\n`;
      const remaining = maxChars - used;
      if (block.length <= remaining) { chunks.push(block); used += block.length; continue; }
      if (chunks.length === 0 && remaining > header.length + 32) {
        chunks.push(`${header}${slice.slice(-(remaining - header.length - 1))}\n`);
        used += remaining;
      }
      budgetFull = true;
      break;
    }
  }
  chunks.reverse();
  return chunks.length > 0 ? chunks.join('\n') : `（未找到隔离域 ${scope} 近 ${String(days)} 天的聊天记录）`;
}

/** 校验记忆隔离域非空并返回隔离域目录名。 */
function requireMemoryScope(bus: Bus, session: SessionInstance, toolName: string, denyMsg: string): string {
  const { scope } = requireMemoryDomain(bus, session, toolName);
  if (scope.length === 0) throw new Error(denyMsg);
  return scope;
}

/** 校验记忆目标路径的真实磁盘位置仍严格处于隔离目录内。 */
function assertMemoryRealpath(scopeDir: string, targetPath: string, allowRoot: boolean, errMsg: string): void {
  const realScope = fs.realpathSync.native(scopeDir);
  const realTarget = fs.realpathSync.native(targetPath);
  if (!pathGuard.严格位于目录内({ rootPath: realScope, targetPath: realTarget, allowRoot })) throw new Error(errMsg);
}

/** 执行 `push_message`：向主人推送 Web 连续流、可选飞书文本及任务栏轻闪。 */
async function runPushMessage(bus: Bus, input: ToolRunInput): Promise<string> {
  const domain = requireMemoryDomain(bus, input.session, 'push_message');
  if (domain.isNonOwner) throw new Error('权限拦截：非主人会话禁止调用 push_message 推送消息');
  const text = readArg(input.args, ['text']);
  if (text.length === 0) throw new Error('参数 text 不能为空');
  const botId = resolveSessionBotId(input.session, 'xiaohe');
  const sessionId = recordUtils.generateId20();
  const storeOnline = isPluginOnline(bus, 'session-store', '检测 session-store 是否在线');
  if (storeOnline) {
    await bus.CallFn({
      from: 'builtin-tools', plugin: 'sessionStore', fn: 'recordExternalMessage',
      args: [{
        sessionId, botId, workspaceId: 'default', channel: 'web',
        model: input.session.row.model, role: 'assistant', text, state: 'done',
      }],
      reason: '主动陪伴推送消息至前端 Web 连续聊天流',
    });
  }
  const sendFeishu = input.args.feishu !== false;
  const feishuOnline = sendFeishu && isPluginOnline(bus, 'ch_feishu', '检测飞书渠道是否在线');
  let appId = '';
  let chatId = '';
  if (feishuOnline) {
    const rawFeishu = recordUtils.toPlainObject(recordUtils.toPlainObject(domain.config.raw.channels).feishu);
    const apps = (Array.isArray(rawFeishu.apps) ? rawFeishu.apps : [])
      .map((a) => recordUtils.toPlainObject(a)).filter((a) => a.enabled !== false);
    const matchedApp = apps.find((a) => a.bot_id === botId) ?? apps[0];
    if (matchedApp !== undefined) appId = readArg(matchedApp, ['app_id']);
    chatId = readArg(rawFeishu, ['default_chat_id']) || (recordUtils.readStringList(rawFeishu.owner_open_ids)[0] ?? '');
  }
  let feishuSent = false;
  let feishuError = '';
  if (appId.length > 0 && chatId.length > 0) {
    try {
      await bus.CallFn({
        from: 'builtin-tools', plugin: 'feishu', fn: 'sendText',
        args: [{ appId, botId, chatId, text }], reason: '主动陪伴同步推送消息至飞书',
      });
      feishuSent = true;
    } catch (err) { feishuError = recordUtils.getErrorMessage(err); }
  }
  const flashed = await fileAndCmdOps.触发桌面任务栏闪烁({ bus, fromModule: 'builtin-tools' });
  return JSON.stringify({
    ok: true, sessionId, botId, webPushed: storeOnline, feishuSent,
    ...(feishuError.length > 0 ? { feishuError } : {}), flashed,
  });
}

/** 执行 `memory_search`：优先调用 VGR 混合检索，离线时自动降级本地只读 SQLite。 */
async function runMemorySearch(bus: Bus, input: ToolRunInput): Promise<string> {
  const childBotId = readArg(input.args, ['childBotId', 'child_bot_id']);
  const { domain, identity } = requireVgrContext(
    bus, input.session, 'memory_search', '当前会话无权检索长期记忆', childBotId,
  );
  const query = readArg(input.args, ['query']);
  if (query.length === 0) throw new Error('参数 query 不能为空');
  const rawScope = readArg(input.args, ['scope']);
  const scope = rawScope === 'history' || rawScope === 'knowledge' ? rawScope : 'all';
  const rawLim = Number(input.args.limit);
  const limit = Number.isInteger(rawLim) && rawLim >= 1 ? Math.min(rawLim, 20) : 6;
  const asOf = vgrMemorySync.parseAsOfMs(input.args.asOf ?? input.args.as_of);
  const vgrCfg = vgrMemorySync.readVgrSyncConfig(bus, domain.config);

  if (vgrCfg.autoSyncEnabled) {
    try {
      const payload: Record<string, unknown> = { query, scope, mode: 'hybrid', customer: identity.vgrCustomer, limit };
      if (asOf !== undefined) payload.asOf = asOf;
      const res = await fetch(`${vgrCfg.upstreamUrl}/search`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const body: unknown = await res.json();
        const data = recordUtils.toPlainObject(body);
        const rawHits = Array.isArray(data.hits) ? data.hits : [];
        const hits = rawHits.map((item) => {
          const rec = recordUtils.toPlainObject(item);
          const hasRels = Array.isArray(rec.relations) && rec.relations.length > 0;
          return {
            ptr: `vgr:${String(Number(rec.id ?? 0))}`, title: rec.title, scope: rec.scope,
            bot: rec.bot, score: rec.score, at: rec.at, snippet: rec.snippet,
            ...(hasRels ? { relations: rec.relations } : {}),
          };
        });
        return JSON.stringify({
          ok: true, engine: 'vgr', scope, customer: identity.vgrCustomer, hits, relations: data.relations ?? [],
        });
      }
    } catch { /* VGR 离线时自动降级本地只读 SQLite 检索 */ }
  }

  const fallbackHits: Array<Record<string, unknown>> = [];
  const likePattern = `%${query.slice(0, 64)}%`;
  if (vgrCfg.dbPath.length > 0 && fs.existsSync(vgrCfg.dbPath)) {
    const rows = vgrMemorySync.queryVgrDocsRows(
      vgrCfg.dbPath,
      'SELECT id, scope, bot, title, substr(text, 1, 240) AS snippet, at FROM docs '
        + "WHERE ((scope = 'history' AND customer = ?) OR scope = 'knowledge') "
        + 'AND (title LIKE ? OR text LIKE ?) ORDER BY at DESC, id DESC LIMIT ?',
      [identity.vgrCustomer, likePattern, likePattern, limit],
    );
    for (const r of rows) {
      fallbackHits.push({
        ptr: `vgr:${String(r.id)}`, title: r.title, scope: r.scope, bot: r.bot, at: r.at, snippet: r.snippet,
      });
    }
  }
  if (fallbackHits.length === 0 && scope !== 'knowledge') {
    const rows = bus.CallFn({
      from: 'builtin-tools', plugin: 'store', fn: 'queryAll',
      args: [{
        sql: 'SELECT m.session_id, m.seq, m.role, substr(m.text, 1, 240) AS snippet, m.timestamp, s.bot_id '
          + "FROM messages m JOIN sessions s ON m.session_id = s.id WHERE s.bot_id = ? "
          + "AND m.role IN ('user','assistant') AND m.text LIKE ? ORDER BY m.timestamp DESC LIMIT ?",
        params: [identity.targetBotId, likePattern, limit],
      }],
      reason: 'VGR 离线时降级按隔离机器人从本地 messages 表检索原文',
    });
    for (const r of rows) {
      fallbackHits.push({
        ptr: `msg:${String(r.session_id)}:${String(r.seq)}`, bot: r.bot_id, at: r.timestamp, snippet: r.snippet,
      });
    }
  }
  return JSON.stringify({ ok: true, engine: 'local-fallback', scope, hits: fallbackHits });
}

/** 执行 `memory_drawer_read`：按 `vgr:<id>` 或 `msg:<sid>:<start>[-<end>]` 指针展开原文抽屉。 */
async function runMemoryDrawerRead(bus: Bus, input: ToolRunInput): Promise<string> {
  const { domain, identity } = requireVgrContext(bus, input.session, 'memory_drawer_read', '当前会话无权读取原文抽屉');
  const ptr = readArg(input.args, ['ptr']);
  const vgrMatch = /^vgr:([1-9]\d{0,15})$/u.exec(ptr);
  if (vgrMatch !== null) {
    const vgrCfg = vgrMemorySync.readVgrSyncConfig(bus, domain.config);
    const body = await 读取记忆原文(vgrMatch[1] ?? '', vgrCfg);
    const passage = recordUtils.toPlainObject(body.passage);
    if (Object.keys(passage).length === 0) return JSON.stringify({ ok: false, error: '未找到指定原文抽屉', ptr });
    const pScope = typeof passage.scope === 'string' ? passage.scope : 'history';
    const pCustomer = typeof passage.customer === 'string' ? passage.customer : '';
    if (pScope !== 'knowledge' && !identity.allowedCustomers.has(pCustomer)) {
      throw new Error(`权限拦截：无权跨隔离域读取他人原文抽屉 ${ptr}`);
    }
    const rawText = typeof passage.text === 'string' ? passage.text : '';
    const relations = Array.isArray(body.relations) ? body.relations : [];
    const expiredRelations = Array.isArray(body.expiredRelations) ? body.expiredRelations : [];
    return JSON.stringify({
      ok: true, ptr, title: passage.title, scope: pScope, bot: passage.bot,
      session: passage.session, at: passage.at, text: rawText.slice(0, MAX_READ_CHARS), relations,
      ...(expiredRelations.length > 0 ? { expiredRelations } : {}),
    });
  }

  const msgMatch = /^msg:([A-Za-z0-9_-]{4,64}):(\d{1,6})(?:-(\d{1,6}))?$/u.exec(ptr);
  if (msgMatch === null) {
    throw new Error(`非法抽屉指针格式：${ptr}（仅支持 vgr:<id> 或 msg:<sessionId>:<start>[-<end>]）`);
  }
  const sid = msgMatch[1] ?? '';
  const startSeq = Math.max(1, Number(msgMatch[2] ?? '1'));
  const endSeq = Math.min(startSeq + 39, Math.max(startSeq, Number(msgMatch[3] ?? msgMatch[2] ?? '1')));
  const sessRow = bus.CallFn({
    from: 'builtin-tools', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT id, bot_id, meta_json FROM sessions WHERE id = ? LIMIT 1', params: [sid] }],
    reason: '校验 msg 原文抽屉所属会话的隔离权限边界',
  });
  if (sessRow === undefined) return JSON.stringify({ ok: false, error: '目标会话不存在', ptr });
  let metaObj: Record<string, unknown> = {};
  try {
    const rawMeta = typeof sessRow.meta_json === 'string' ? sessRow.meta_json : '{}';
    metaObj = recordUtils.toPlainObject(JSON.parse(rawMeta));
  } catch { /* 旧会话可能没有可解析的扩展字段 */ }
  if (metaObj.sessionAudience === 'external' || metaObj.channel === 'workspace-api') {
    throw new Error(`权限拦截：禁止经 memory_drawer_read 读取外部客户沙箱会话 ${sid}`);
  }
  const targetBot = typeof sessRow.bot_id === 'string' ? sessRow.bot_id : '';
  const accessibleSubs = new Set(boardUtils.listAccessibleSubBotIds({
    config: domain.config, botId: domain.botId, isMaster: identity.isMaster,
  }));
  const isExternalTarget = boardUtils.isExternalFeishuBoundBot({ config: domain.config, botId: targetBot });
  const canRead = targetBot === domain.botId || accessibleSubs.has(targetBot)
    || (identity.isMaster && !isExternalTarget);
  if (!canRead) throw new Error(`权限拦截：无权跨机器人读取会话原文抽屉 ${ptr}`);

  const msgRows = bus.CallFn({
    from: 'builtin-tools', plugin: 'store', fn: 'queryAll',
    args: [{
      sql: 'SELECT seq, role, text, timestamp FROM messages '
        + 'WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC LIMIT 40',
      params: [sid, startSeq, endSeq],
    }],
    reason: '按指针区间展开一字不改原始对话抽屉',
  });
  const joined = msgRows
    .map((r) => {
      const txt = typeof r.text === 'string' ? r.text : '';
      return `#${String(r.seq)} [${String(r.role)}] ${txt}`;
    })
    .join('\n\n').slice(0, MAX_READ_CHARS);
  return JSON.stringify({ ok: true, ptr, sessionId: sid, count: msgRows.length, text: joined });
}

/** 构造记忆与主动陪伴工具，供 `builtin-tools/Index.ts` 注册。 */
export function 构造记忆与陪伴工具清单(deps: { readonly bus: Bus }): ToolSpec[] {
  const { bus } = deps;
  return [
    makeTool({
      name: 'memory_list',
      description: '列出当前记忆隔离域在 memory/<scope>/ 下的记忆文件清单（绝不触碰系统 prompts/）',
      parameters: objSchema({}),
      run: async (input) => {
        const scope = requireMemoryScope(bus, input.session, 'memory_list', '当前会话无权访问记忆目录');
        const { scopeDir } = resolveSafeMemoryPath(bus, scope, '', true);
        const files = await collectMemoryFiles(scopeDir, '');
        return JSON.stringify({ ok: true, scope, files: files.sort() });
      },
    }),
    makeTool({
      name: 'memory_read', requiredParams: ['path'],
      description: '读取 memory/<scope>/ 下的指定 Markdown 记忆文件（如 INDEX.md、focus.md、style.md）',
      parameters: objSchema({ path: pStr('相对文件名，如 INDEX.md 或 focus.md') }, ['path']),
      run: async (input) => {
        const scope = requireMemoryScope(bus, input.session, 'memory_read', '当前会话无权读取记忆文件');
        const relPath = readArg(input.args, ['path']);
        const { scopeDir, targetPath } = resolveSafeMemoryPath(bus, scope, relPath, false);
        const stat = pathGuard.安全读取链接状态({ targetPath });
        if (stat === undefined) return JSON.stringify({ ok: false, error: '记忆文件不存在', path: relPath });
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`禁止读取符号链接或非普通记忆文件：${relPath}`);
        assertMemoryRealpath(scopeDir, targetPath, false, `记忆文件真实路径越界：${relPath}`);
        const text = await fsp.readFile(targetPath, 'utf8');
        return text.slice(0, MAX_READ_CHARS);
      },
    }),
    makeTool({
      name: 'memory_write', requiredParams: ['path', 'content'],
      description: '写入或更新 memory/<scope>/ 下的记忆 Markdown 文件（自动建目录，严禁改写系统 prompts/）',
      parameters: objSchema({
        path: pStr('相对文件名，如 INDEX.md、focus.md、notified.md'), content: pStr('完整 Markdown 内容'),
      }, ['path', 'content']),
      run: async (input) => {
        const scope = requireMemoryScope(bus, input.session, 'memory_write', '当前会话无权写入记忆文件');
        const relPath = readArg(input.args, ['path']);
        if (typeof input.args.content !== 'string') throw new Error('参数 content 必须为字符串');
        const { scopeDir, targetPath } = resolveSafeMemoryPath(bus, scope, relPath, true);
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        assertMemoryRealpath(scopeDir, path.dirname(targetPath), true, `记忆父目录存在符号链接越界：${relPath}`);
        const stat = pathGuard.安全读取链接状态({ targetPath });
        if (stat !== undefined && (stat.isSymbolicLink() || stat.isDirectory())) {
          throw new Error(`禁止覆盖符号链接或目录：${relPath}`);
        }
        await fsp.writeFile(targetPath, input.args.content, 'utf8');
        return JSON.stringify({ ok: true, scope, path: relPath, chars: input.args.content.length });
      },
    }),
    makeTool({
      name: 'read_channel_history',
      description: '读取当前隔离域在 channels/ 下最近几天的真实聊天记录（主人经父级 Bot 可审计直属子好友记录）',
      parameters: objSchema({
        days: pNum('回看最近天数（1~14，默认 3）', true),
        maxChars: pNum('最大返回字符数（默认 10000，上限 16000）', true),
        childBotId: pStr('可选：仅主人通过父级机器人审计指定直属子好友机器人聊天记录'),
      }),
      run: (input) => runReadChannelHistory(bus, input),
    }),
    makeTool({
      name: 'push_message', requiredParams: ['text'],
      description: '仅在确有必要主动提醒或汇报时调用：通过现成前端 Web 聊天流 + 飞书 + 任务栏轻闪向主人推送一条精简消息',
      parameters: objSchema({
        text: pStr('要主动发送给主人的精简人话正文'), feishu: pBool('是否同步推飞书（默认 true）'),
      }, ['text']),
      run: (input) => runPushMessage(bus, input),
    }),
    makeTool({
      name: 'memory_search', requiredParams: ['query'],
      description: '中英文语义+关键词+时序关系图混合检索历史原文抽屉与知识库，返回带 ptr 指针的摘要（支持 asOf 历史回溯；核对原文请再调 memory_drawer_read）',
      parameters: objSchema({
        query: pStr('中文或英文检索问题/关键词'),
        scope: pStr('检索范围，默认 all', ['all', 'history', 'knowledge']),
        asOf: pStr('可选：时序回溯时间点（如 2026-12-08 或毫秒时间戳），仅返回该时刻有效的关系事实'),
        childBotId: pStr('可选：仅主人通过父级机器人审计指定直属子好友/子群记忆'),
        limit: pNum('返回条数（1~20，默认 6）', true),
      }, ['query']),
      run: (input) => runMemorySearch(bus, input),
    }),
    makeTool({
      name: 'memory_drawer_read', requiredParams: ['ptr'],
      description: '二段按需展开一字不改原文抽屉：传入 L1 目录、memory_search 或归档存根返回的 ptr（支持 vgr:<id> 或 msg:<sessionId>:<start>[-<end>]）',
      parameters: objSchema({ ptr: pStr('原文抽屉指针，如 vgr:1042 或 msg:20261210064500000001:1-6') }, ['ptr']),
      run: (input) => runMemoryDrawerRead(bus, input),
    }),
    makeTool({
      name: 'memory_supersede', requiredParams: ['subj', 'pred', 'newObj'],
      description: '显式更新或作废时序知识图谱事实（旧事实立即过期防冲突、新事实即时生效；newObj 传空串或 __EXPIRE__ 表示仅作废旧事实）',
      parameters: objSchema({
        subj: pStr('主语实体名（如 客户A、玄圭AI）'),
        pred: pStr('关系/属性谓词（如 合同尾款、收货地址、当前版本）'),
        newObj: pStr('新事实值（如 6万元；传空串或 __EXPIRE__ 仅作废旧事实）'),
        oldObj: pStr('可选：被替代的旧值；省略则自动过期该主语+属性下全部旧值'),
        scope: pStr('默认 history；knowledge 仅主人可用', ['history', 'knowledge']),
      }, ['subj', 'pred', 'newObj']),
      run: async (input) => {
        const { domain, identity } = requireVgrContext(bus, input.session, 'memory_supersede', '当前会话无权更新时序记忆');
        const vgrCfg = vgrMemorySync.readVgrSyncConfig(bus, domain.config);
        if (!vgrCfg.autoSyncEnabled) throw new Error('VGR 记忆服务未启用，无法执行时序事实替换');
        const subj = readArg(input.args, ['subj', 'subject']);
        const pred = readArg(input.args, ['pred', 'predicate']);
        const newObj = typeof input.args.newObj === 'string' ? input.args.newObj.trim() : '';
        const oldObj = readArg(input.args, ['oldObj', 'old_obj']);
        if (subj.length === 0 || pred.length === 0) throw new Error('参数 subj 与 pred 均不能为空');
        const isKnowledge = readArg(input.args, ['scope']) === 'knowledge';
        if (isKnowledge && !identity.isMaster) throw new Error('权限拦截：仅主人会话允许修改知识库时序关系');
        const space = isKnowledge ? `k:${identity.botId}` : `h:${identity.vgrCustomer}`;
        const expireOnly = newObj.length === 0 || newObj === '__EXPIRE__';
        const action = expireOnly ? 'invalidate' : 'supersede';
        const body: Record<string, string> = { space, subj, pred };
        if (!expireOnly) body.newObj = newObj;
        if (oldObj.length > 0) body[expireOnly ? 'obj' : 'oldObj'] = oldObj;
        const res = await fetch(`${vgrCfg.upstreamUrl}/relations/${action}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
        });
        const response: unknown = await res.json().catch(() => ({}));
        const data = recordUtils.toPlainObject(response);
        if (!res.ok || data.ok === false) {
          throw new Error(readArg(data, ['error']) || `时序更新失败（HTTP ${String(res.status)}）`);
        }
        return JSON.stringify({ ...data, space, subj, pred, action });
      },
    }),
  ];
}


// ======================================= 2. 飞书文件与全媒体发送内建工具 =======================================

/** 解析当前会话对应的默认飞书目标 `chatId`/`open_id`（外部绑定机器人严禁越权发给他人）。 */
function resolveFeishuTargetChatId(
  config: ConfigSnapshot, session: SessionInstance, botId: string, isExternalBot: boolean, explicitChatId: string,
): string {
  const sessionChatId = recordUtils.readNonEmptyText({
    value: session.读取扩展数据('feishuChatId') || session.读取扩展数据('chatId'), fallback: '',
  });
  const matchedBot = config.bots.find((b) => b.id === botId || b.name === botId);
  const botOpenIds = recordUtils.readStringList(matchedBot?.feishuOpenIds);
  if (isExternalBot) {
    const allowedSet = new Set(botOpenIds);
    if (sessionChatId.length > 0) allowedSet.add(sessionChatId);
    const chosen = explicitChatId || sessionChatId || botOpenIds[0] || '';
    if (chosen.length === 0) throw new Error(`外部机器人 ${botId} 未绑定可用的飞书 chatId/open_id`);
    if (!allowedSet.has(chosen)) throw new Error(`越权拦截：外部机器人 ${botId} 仅允许向其绑定的飞书会话发送文件`);
    return chosen;
  }
  if (explicitChatId.length > 0) return explicitChatId;
  if (sessionChatId.length > 0) return sessionChatId;
  const rawFeishu = recordUtils.toPlainObject(recordUtils.toPlainObject(config.raw.channels).feishu);
  const fallback = readArg(rawFeishu, ['default_chat_id'])
    || recordUtils.readStringList(rawFeishu.owner_open_ids)[0] || '';
  if (fallback.length > 0) return fallback;
  throw new Error('未找到可用的飞书目标 chatId（请传入 chatId 或在 channels.feishu 配置 owner_open_ids/default_chat_id）');
}

/** 执行 `feishu_send_file` 内建工具：分发至飞书卡片发送（`sendCard`）或文件全媒体发送（`sendFile`）。 */
async function executeFeishuSendFile(bus: Bus, input: ToolRunInput): Promise<string> {
  const { args, session } = input;
  if (boardUtils.isExternalCustomerSession(session)) {
    throw new Error('权限拦截：外部客户沙箱会话禁止调用内部工具 feishu_send_file');
  }
  if (!isPluginOnline(bus, 'ch_feishu', '检测飞书渠道插件是否已挂载在线')) {
    throw new Error('飞书渠道未启用或未上线，无法发送飞书文件/图片/卡片');
  }
  const opt = (keys: readonly string[]): string | undefined => readArg(args, keys) || undefined;
  const config = readConfig(bus, '读取配置快照解析飞书默认目标与外部机器人边界');
  const botId = opt(['botId', 'bot_id']) ?? resolveSessionBotId(session, 'default');
  const isExternalBot = boardUtils.isExternalFeishuBoundBot({ config, botId });
  const chatId = resolveFeishuTargetChatId(config, session, botId, isExternalBot, readArg(args, ['chatId', 'chat_id']));
  const rawMsgType = readArg(args, ['msgType', 'msg_type']).toLowerCase();
  if (rawMsgType.length > 0 && !ALLOWED_MSG_TYPES.has(rawMsgType)) {
    throw new Error(`不支持的 msgType：${rawMsgType}（可选 auto/image/file/audio/media/post/card）`);
  }
  const appId = opt(['appId', 'app_id']);
  const replyToMessageId = opt(['replyToMessageId', 'reply_to_message_id']);
  const title = opt(['title']);
  const cardMarkdown = readArg(args, ['cardMarkdown', 'card_markdown']);

  if (rawMsgType === 'card' || cardMarkdown.length > 0) {
    const contentText = typeof args.content === 'string' ? args.content.trim() : '';
    const markdown = cardMarkdown || contentText;
    if (markdown.length === 0) throw new Error('发送飞书交互卡片时必须提供 cardMarkdown 或 content 正文');
    const cardRes = await bus.CallFn({
      from: 'builtin-tools', plugin: 'feishu', fn: 'sendCard',
      args: [{
        appId, botId, chatId, title, markdown, template: opt(['template']),
        replyToMessageId, sessionId: session.row.id, recordToWeb: true,
      }],
      reason: '内建工具 feishu_send_file 发送飞书交互式 Markdown 卡片',
    });
    return JSON.stringify(cardRes);
  }

  const sendArgs = boardUtils.buildFeishuSendFileArgs(args, {
    chatId, appId, botId, sessionId: session.row.id, replyToMessageId,
    workspace: session.getWorkspaceId() || 'default',
    allowTrustedLocalPath: !isExternalBot && session.读取扩展数据('isOwner') !== false, defaultRecordToWeb: true,
  });
  const res = await bus.CallFn({
    from: 'builtin-tools', plugin: 'feishu', fn: 'sendFile', args: [sendArgs],
    reason: '内建工具 feishu_send_file 上传并发送飞书图片/文件/音视频/富文本',
  });
  return JSON.stringify(res);
}

/** 构造飞书文件与全媒体发送内建工具定义清单（`feishu_send_file`）。 */
export function 构造飞书发送工具清单(deps: { readonly bus: Bus }): ToolSpec[] {
  return [makeTool({
    name: 'feishu_send_file',
    description: '通过飞书发送图片（原生内嵌预览）、无损原文件（PDF/Word/Excel/PPT/Markdown/压缩包等）、'
      + '语音（.opus）、视频（.mp4）、图文富文本（post）或交互式 Markdown 卡片（card）；未传 chatId 时默认发往当前飞书会话或主人私聊。',
    parameters: objSchema({
      chatId: pStr('可选：目标飞书 chat_id（oc_*）或 open_id（ou_*）'),
      filePath: pStr('可选：工作区相对路径或本机路径（自动屏蔽敏感密钥与数据库）'),
      content: pStr('可选：纯文本/Markdown/CSV/JSON/代码正文直出文件'),
      base64: pStr('可选：Base64 字符串或 data URL 二进制内容'),
      attachmentId: pStr('可选：站内已上传附件 ID（att_*）'),
      url: pStr('可选：公网 HTTP(S) 图片或文件直链（拒绝内网地址）'),
      fileName: pStr('可选：飞书展示文件名与扩展名（如 方案.pdf / 架构图.png）'),
      msgType: pStr(
        '可选：auto/image/file/audio/media/post/card', ['auto', 'image', 'file', 'audio', 'media', 'post', 'card'],
      ),
      asImage: pBool('可选：强制原生内嵌预览图'), asFile: pBool('可选：强制无损原文件卡片'),
      caption: pStr('可选：随文件/图片附带的说明文字'), title: pStr('可选：post 标题或 card 标题栏'),
      cardMarkdown: pStr('可选：飞书交互式 Markdown 卡片正文'),
      template: pStr('可选：卡片标题栏色系（blue/green/turquoise/orange/red/indigo/purple/grey）'),
    }),
    run: (input) => executeFeishuSendFile(deps.bus, input),
  })];
}


// ======================================= 3. 聚焦画布实时增删改内建工具（focus_set） =======================================

/** 为 AI 点亮的聚焦卡按标题匹配既有工作清单项，未命中时自动创建并绑定 ID。 */
function bindOrCreateChecklistCard(
  bus: Bus, card: FocusCard, knownItems: Array<{ readonly id: string; readonly title: string }>,
): FocusCard {
  if (card.isOverflowBucket || card.checklistItemId.length > 0) return card;
  const cleanTitle = card.title.trim();
  const matched = knownItems.find((it) => it.title.trim() === cleanTitle);
  if (matched !== undefined) return { ...card, id: matched.id, checklistItemId: matched.id };
  try {
    const created = bus.CallFn({
      from: 'builtin-tools', plugin: 'checklist', fn: 'createItem',
      args: [{ title: cleanTitle, content: card.summary, tags: card.tags }], reason: '聚焦模式边对话边自动归档为工作清单卡（零新表）',
    });
    if (created !== undefined && typeof created.id === 'string' && created.id.length > 0) {
      knownItems.push({ id: created.id, title: cleanTitle });
      return { ...card, id: created.id, checklistItemId: created.id };
    }
  } catch { /* 清单写入受阻时降级为轻量聚焦卡指针 */ }
  return card;
}

/** 若入参包含视口缩放或居中字段，则向对应作用域推送视口控制事件。 */
function emitOptionalViewport(args: Record<string, unknown>, scopeId: string): void {
  const vp = parseViewportFromArgs(args, scopeId);
  if (vp !== undefined) boardUtils.emitFocusViewportCommand(vp);
}

/** 构造 AI 原生聚焦画布编辑工具 `focus_set`（支持 `get`/`search`/`set`/`add`/`update`/`hide`/`delete`/`viewport`）。 */
export function buildFocusSetToolSpec(deps: { readonly bus: Bus }): ToolSpec {
  const { bus } = deps;
  return makeTool({
    name: 'focus_set', requiredParams: [],
    description: '实时检索、编辑并操控渠道聚焦画布：支持 get（查看目标渠道当前聚焦板）、search（跨所有渠道全局检索聚焦卡）、'
      + 'set（点亮本轮 1~5 张工作卡、旧卡自动隐藏不删除）、add（新增单卡）、update（修改指定 cardId）、'
      + 'hide（隐藏至待聚焦池）、delete（移除）、viewport（主动缩放画布倍率或将指定卡片居中对齐）。'
      + '主人会话可传 channelId 跨渠道读写；未传 channelId 时默认当前渠道（search 留空则跨全渠道检索）。'
      + '【强制字数、因果极性与纯人话规范】所有卡片 title 与子节点 title 必须严格 <= 8 个核心字；8 字说不清的事项必须拆成多级 children 树'
      + '（1 -> 1.1 -> 1.1.1，最多 4 层），详细说明、参数或结论写入节点 detail 字段（无 detail 的节点点击不弹窗）。'
      + '进行商业推演、归因或拼图思考时，可为子因素节点标注 causalRole（root 核心果 / cause_pos +促进增强因 / '
      + 'cause_neg -阻碍调节因 / axiom 公理 / gap ?待验拼图）。'
      + '所有卡片 title、summary、tags 与因素名一律使用纯中文人话，严禁输出 **、#、` 等 Markdown 符号。'
      + '未用到的知识库绝对不要传入 knowledgeIds。',
    parameters: objSchema({
      action: pStr('操作类型，默认 set', ['set', 'add', 'update', 'hide', 'delete', 'viewport', 'get', 'search']),
      scope: pStr('作用画布范围：bot 或 session', ['bot', 'session']),
      channelId: pStr('可选：目标渠道/机器人 ID（主人会话可跨渠道读写；action=search 留空代表跨全部渠道全局检索）'),
      query: pStr('可选：action=search 时的检索关键词'),
      includeHidden: pBool('可选：action=search 时是否包含待聚焦隐藏池卡片'),
      cardId: pStr('update / hide / delete 时的目标卡片 ID'),
      zoom: pNum('可选：画布绝对缩放倍率（0.45~1.6，如 1.15 放大、0.75 缩小）'),
      zoomAction: pStr('可选：相对缩放或自适应全景动作', ['in', 'out', 'fit', 'reset']),
      centerCardId: pStr('可选：平滑居中聚焦的目标卡片 ID'),
      centerTitle: pStr('可选：按标题模糊匹配并平滑居中聚焦的目标卡片'),
      cards: pArr('聚焦工作卡片列表（最多 5 张，超过自动收敛第 5 张为混杂）', objSchema({
        id: pStr('可选卡片或清单项 ID'),
        title: pStr('主题卡极简短标题（严格 <= 8 个核心字，纯中文人话禁止 Markdown 符号）'),
        summary: pStr('一句话摘要（纯中文人话，禁止 ** / # / ` 等 Markdown 符号）'),
        aiDetail: pStr('可选：AI 详细分析与执行结论正文（双栏笔记块之一，不覆盖人类 userNote）'),
        checklistItemId: pStr('关联的工作清单主卡 ID'),
        subtasks: pArr(
          '递归子任务/因果因素树节点列表（每个节点：{ id?, title(严格<=8字，纯中文禁止Markdown), done?, '
            + 'detail?(详细说明，无则点击不弹窗), causalRole?(root 核心果 / cause_pos +促进增强因 / '
            + 'cause_neg -阻碍调节因 / axiom 公理 / gap ?待验拼图), kind?(task/tool/pivot), '
            + 'status?(pending/running/done/error), children?(递归下级子节点，支持 1->1.1->1.1.1 最多 4 层) }）',
          objSchema({
            id: pStr('可选子节点 ID'),
            title: pStr('因素或任务极简短标题（严格 <= 8 个核心字，纯中文人话禁止 Markdown）'),
            done: pBool('是否已完成或已核验'),
            detail: pStr('可选详细说明（点击展开，无 detail 不弹窗）'),
            causalRole: pStr(
              '因果极性：root(核心果) / cause_pos(+促进增强因) / cause_neg(-阻碍调节因) / axiom(公理) / gap(?待验拼图)',
              ['root', 'cause_pos', 'cause_neg', 'axiom', 'gap'],
            ),
            kind: pStr('节点类型', ['task', 'tool', 'pivot']),
            status: pStr('执行状态', ['pending', 'running', 'done', 'error']),
            children: pArr('可选下级子节点列表（最多 4 层，结构同上）', { type: 'object' }),
          }, ['title']),
        ),
        knowledgeIds: pArr('本轮引用的知识库节点 ID'),
        tags: pArr('纯文本聚合标签列表（禁止 Markdown 符号）'),
      }, ['title'])),
    }),
    run(input) {
      const domain = requireMemoryDomain(bus, input.session, 'focus_set');
      const isMaster = !domain.isNonOwner && !domain.isExternalBound;
      const botId = resolveSessionBotId(input.session, 'default');
      const rawChannel = readArg(input.args, ['channelId', 'channel_id']);
      let resolvedChannel = rawChannel;
      if (rawChannel.length > 0) {
        const hitBot = domain.config.bots.find((b) => b.id === rawChannel || b.name === rawChannel);
        if (hitBot !== undefined) resolvedChannel = hitBot.id;
      }
      const action = readArg(input.args, ['action']).toLowerCase() || 'set';
      if (!ALLOWED_FOCUS_ACTIONS.has(action)) {
        return JSON.stringify({ ok: false, error: `不支持的 focus_set 操作：${action}` });
      }
      if (action === 'search') {
        if (!isMaster && resolvedChannel.length > 0 && resolvedChannel !== botId) {
          throw new Error('权限拦截：非主人会话禁止跨渠道检索聚焦画布');
        }
        const query = readArg(input.args, ['query', 'q']);
        const includeHidden = input.args.includeHidden === true;
        const all = boardUtils.listAllChannelFocusBoards({ bus, from: 'builtin-tools', query, includeHidden });
        const limitChannel = !isMaster ? botId : resolvedChannel;
        let channels = all.channels;
        let matchedCards = all.matchedCards;
        if (limitChannel.length > 0) {
          channels = all.channels.filter((c) => c.channelId === limitChannel);
          matchedCards = all.matchedCards.filter((m) => m.channelId === limitChannel);
        }
        return JSON.stringify({
          ok: true, action: 'search', query, matchedCount: matchedCards.length, matchedCards,
          channels: channels.map((c) => ({
            channelId: c.channelId, channelName: c.channelName,
            activeCount: c.activeCount, hiddenCount: c.hiddenCount,
          })),
        });
      }
      let targetBotId = botId;
      if (resolvedChannel.length > 0 && resolvedChannel !== botId) {
        if (!isMaster) throw new Error('权限拦截：仅主人会话允许跨渠道读写聚焦画布');
        targetBotId = resolvedChannel;
      }
      let scopeId = targetBotId;
      if (readArg(input.args, ['scope']) === 'session') scopeId = `session:${input.session.row.id}`;
      if (action === 'get') {
        const board = boardUtils.readFocusBoardState({ bus, from: 'builtin-tools', botId: scopeId });
        return JSON.stringify({ ok: true, action: 'get', scopeId, board });
      }
      const targetCardId = readArg(input.args, ['cardId']);

      if (action === 'viewport') {
        const vpCmd = parseViewportFromArgs(input.args, scopeId) ?? { scopeId, zoomAction: 'fit' as const };
        const emitted = boardUtils.emitFocusViewportCommand(vpCmd);
        return JSON.stringify({ ok: true, scopeId, action: 'viewport', viewport: emitted });
      }
      if (action === 'hide' || action === 'delete') {
        if (targetCardId.length === 0) {
          return JSON.stringify({ ok: false, error: `action 为 ${action} 时 cardId 不能为空` });
        }
        const cur = boardUtils.readFocusBoardState({ bus, from: 'builtin-tools', botId: scopeId });
        const target = cur.activeCards.find((c) => c.id === targetCardId);
        const nextActive = cur.activeCards.filter((c) => c.id !== targetCardId);
        let nextHidden = cur.hiddenCards.filter((c) => c.id !== targetCardId);
        if (action === 'hide' && target !== undefined && !target.isOverflowBucket) nextHidden = [target, ...nextHidden];
        const focusActiveCount = nextActive.filter((c) => !boardUtils.isTraceFocusCard(c)).length;
        const keepOverload = focusActiveCount >= boardUtils.MAX_FOCUS_ACTIVE_CARDS && cur.overloadWarning;
        const overloadMessage = keepOverload ? cur.overloadMessage : '';
        boardUtils.writeFocusBoardState({
          bus, from: 'builtin-tools',
          state: {
            ...cur, activeCards: nextActive, hiddenCards: nextHidden,
            overloadWarning: keepOverload, overloadMessage, updatedAt: Date.now(),
          },
        });
        return JSON.stringify({
          ok: true, scopeId, action, activeCount: nextActive.length, hiddenCount: nextHidden.length,
        });
      }

      if (action === 'set' && !Array.isArray(input.args.cards)) {
        return JSON.stringify({ ok: false, error: 'action 为 set 时必须提供 cards 数组' });
      }
      const rawCards: unknown[] = Array.isArray(input.args.cards) ? input.args.cards : [];
      let currentBoard: ReturnType<typeof boardUtils.readFocusBoardState> | undefined;
      if (action === 'add' || action === 'update') {
        currentBoard = boardUtils.readFocusBoardState({ bus, from: 'builtin-tools', botId: scopeId });
      }
      let existingCard: FocusCard | undefined;
      if (action === 'update' && currentBoard !== undefined && targetCardId.length > 0) {
        existingCard = currentBoard.activeCards.find((c) => c.id === targetCardId)
          ?? currentBoard.hiddenCards.find((c) => c.id === targetCardId);
      }
      const parsedCards: FocusCard[] = [];
      rawCards.forEach((item, idx) => {
        const norm = boardUtils.normalizeSingleFocusCard(item, 'ai');
        if (norm === undefined) return;
        if (action === 'update' && idx === 0 && targetCardId.length > 0) {
          parsedCards.push({
            ...norm, id: targetCardId, checklistItemId: norm.checklistItemId || existingCard?.checklistItemId || '',
          });
          return;
        }
        parsedCards.push(norm);
      });

      const knownItems: Array<{ readonly id: string; readonly title: string }> = [];
      const checklistOnline = isPluginOnline(bus, 'checklist', '聚焦卡自动绑定工作清单前检测 checklist 插件是否在线');
      if (checklistOnline) {
        try {
          const listed = bus.CallFn({
            from: 'builtin-tools', plugin: 'checklist', fn: 'listItems', args: [{}], reason: '查询现有工作清单避免重复建卡',
          });
          if (listed !== undefined && Array.isArray(listed.items)) {
            knownItems.push(...(listed.items as Array<{ readonly id: string; readonly title: string }>));
          }
        } catch { /* 清单查询失败不阻断画布写入 */ }
      }
      let boundCards = parsedCards;
      if (checklistOnline) boundCards = parsedCards.map((c) => bindOrCreateChecklistCard(bus, c, knownItems));

      if ((action === 'add' || action === 'update') && currentBoard !== undefined) {
        if (boundCards[0] === undefined) return JSON.stringify({ ok: false, error: 'cards 不能为空' });
        const replaceId = targetCardId || boundCards[0].id;
        const existingPool = [...currentBoard.activeCards, ...currentBoard.hiddenCards];
        const baseActive = currentBoard.activeCards.filter((c) => !c.isOverflowBucket && c.id !== replaceId);
        let rawAppend: FocusCard[] = [{ ...boundCards[0], id: replaceId }];
        if (action === 'add') rawAppend = [{ ...boundCards[0], id: replaceId }, ...boundCards.slice(1)];
        const appendCards = boardUtils.preserveFocusCardsNotes(
          rawAppend, existingPool, { forcePreserveUserNote: true },
        );
        const capped = boardUtils.enforceFocusSlotsPreservingTrace([...baseActive, ...appendCards]);
        const activeIds = new Set(capped.activeCards.map((c) => c.id));
        const nextBoard = {
          ...currentBoard, activeCards: capped.activeCards,
          hiddenCards: currentBoard.hiddenCards.filter((c) => !activeIds.has(c.id)),
          overloadWarning: capped.overloadWarning, overloadMessage: capped.overloadMessage, updatedAt: Date.now(),
        };
        boardUtils.writeFocusBoardState({ bus, from: 'builtin-tools', state: nextBoard });
        emitOptionalViewport(input.args, scopeId);
        return JSON.stringify({
          ok: true, scopeId, action, activeCount: nextBoard.activeCards.length,
          overloadWarning: nextBoard.overloadWarning, activeTitles: nextBoard.activeCards.map((c) => c.title),
        });
      }

      const nextState = boardUtils.applyNextTurnFocus({
        bus, from: 'builtin-tools', botId: scopeId, nextCards: boundCards, turnSessionId: input.session.row.id,
      });
      emitOptionalViewport(input.args, scopeId);
      return JSON.stringify({
        ok: true, scopeId, action: 'set',
        activeCount: nextState.activeCards.length, hiddenCount: nextState.hiddenCards.length,
        overloadWarning: nextState.overloadWarning, overloadMessage: nextState.overloadMessage,
        activeTitles: nextState.activeCards.map((c) => c.title),
      });
    },
  });
}


// ======================================= 4. 前端全嘴控界面自控内建工具（ui_control，前后台会话通用） =======================================

/** 提取并校验 `show_guide_bubble` / `clear_guide_bubbles` 悬浮透明引导气泡载荷。 */
function applyGuideBubbleArgs(args: Record<string, unknown>, out: Record<string, unknown>): void {
  const rawAction = readArg(args, ['action']).toLowerCase();
  const hasShowObj = recordUtils.isPlainObject(args.show_guide_bubble) || recordUtils.isPlainObject(args.guideBubble);
  if (rawAction === 'show_guide_bubble' || hasShowObj) {
    let src = args;
    if (recordUtils.isPlainObject(args.show_guide_bubble)) src = args.show_guide_bubble;
    else if (recordUtils.isPlainObject(args.guideBubble)) src = args.guideBubble;
    const title = Array.from(readArg(src, ['title'])).slice(0, MAX_GUIDE_TITLE_CHARS).join('');
    const text = readArg(src, ['text', 'content', 'message']).slice(0, MAX_GUIDE_TEXT_CHARS);
    if (title.length === 0 && text.length === 0) return;
    const rawId = readArg(src, ['id', 'bubbleId', 'bubble_id']);
    const id = rawId.slice(0, 64) || `guide_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const anchorSelector = readArg(src, ['anchorSelector', 'anchor_selector', 'selector']).slice(0, 180);
    const rawAnchor = readArg(src, ['anchor']).toLowerCase();
    let anchor: boardUtils.UiGuideBubbleAnchor | undefined;
    if (ALLOWED_GUIDE_ANCHORS.has(rawAnchor)) anchor = rawAnchor as boardUtils.UiGuideBubbleAnchor;
    const rawDismiss = Number(src.autoDismissMs ?? src.auto_dismiss_ms);
    let autoDismissMs: number | undefined;
    if (Number.isFinite(rawDismiss) && rawDismiss > 0) {
      autoDismissMs = Math.min(MAX_GUIDE_DISMISS_MS, Math.max(MIN_GUIDE_DISMISS_MS, Math.round(rawDismiss)));
    }
    const bubble: boardUtils.UiGuideBubblePayload = {
      id, title: title || '提示', text,
      ...(anchorSelector.length > 0 ? { anchorSelector } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...(autoDismissMs !== undefined ? { autoDismissMs } : {}),
    };
    out.action = 'show_guide_bubble';
    out.guideBubble = bubble;
    return;
  }
  const hasClearFlag = args.clear_guide_bubbles !== undefined || args.clearGuideBubbles !== undefined;
  if (rawAction === 'clear_guide_bubbles' || hasClearFlag) {
    let clearId = readArg(args, ['id', 'clearGuideBubbleId', 'bubbleId', 'bubble_id']);
    if (typeof args.clear_guide_bubbles === 'string' && args.clear_guide_bubbles.trim().length > 0) {
      clearId = args.clear_guide_bubbles.trim();
    } else if (typeof args.clearGuideBubbles === 'string' && args.clearGuideBubbles.trim().length > 0) {
      clearId = args.clearGuideBubbles.trim();
    }
    out.action = 'clear_guide_bubbles';
    out.clearGuideBubbleId = clearId.slice(0, 64);
  }
}

/** 解析并校验 `ui_control` 参数为强类型指令载荷（同时供内建工具与 `POST /api/ui/control` 复用）。 */
export function parseUiControlPayload(
  args: Record<string, unknown>, config: ConfigSnapshot,
): Omit<boardUtils.UiControlCommand, 'at'> {
  const out: Record<string, unknown> = {};
  const rawNav = readArg(args, ['nav']).toLowerCase();
  if (ALLOWED_UI_NAVS.has(rawNav)) out.nav = rawNav;
  const rawCat = readArg(args, ['settingsCategory', 'settings_category']).toLowerCase();
  if (ALLOWED_SETTINGS_CATS.has(rawCat)) out.settingsCategory = rawCat;
  let selectBotId = readArg(args, ['selectBotId', 'select_bot_id', 'botId']);
  if (selectBotId.length > 0) {
    const matched = config.bots.find((b) => b.id === selectBotId || b.name === selectBotId);
    if (matched !== undefined) selectBotId = matched.id;
    out.selectBotId = selectBotId;
  }
  const rawView = readArg(args, ['workspaceView', 'workspace_view', 'view']).toLowerCase();
  if (rawView === 'chat' || rawView === 'focus') out.workspaceView = rawView;
  if (typeof args.dockCollapsed === 'boolean') out.dockCollapsed = args.dockCollapsed;
  if (typeof args.sidebarCollapsed === 'boolean') out.sidebarCollapsed = args.sidebarCollapsed;
  if (typeof args.topicColumnOpen === 'boolean') out.topicColumnOpen = args.topicColumnOpen;
  else if (typeof args.topic_column_open === 'boolean') out.topicColumnOpen = args.topic_column_open;
  const rawChkView = readArg(args, ['checklistView', 'checklist_view']).toLowerCase();
  if (ALLOWED_CHECKLIST_VIEWS.has(rawChkView)) out.checklistView = rawChkView;
  const rawTheme = readArg(args, ['theme']).toLowerCase();
  if (rawTheme === 'dark-tech' || rawTheme === 'light') out.theme = rawTheme;
  const vp = parseViewportFromArgs(args, selectBotId || 'default');
  if (vp !== undefined) {
    Object.assign(out, vp);
    delete out.scopeId;
  }
  for (const [prop, keys] of UI_CONTROL_STR_FIELDS) {
    const val = readArg(args, keys);
    if (val.length > 0) out[prop] = val;
  }
  applyGuideBubbleArgs(args, out);
  return out;
}

/** 构造前后台通用前端界面自控工具 `ui_control`（仅主人会话可用，经 Socket.IO 实时驱动前端全界面变化）。 */
export function buildUiControlToolSpec(deps: { readonly bus: Bus }): ToolSpec {
  const { bus } = deps;
  return makeTool({
    name: 'ui_control', requiredParams: [],
    description: '操控玄圭 AI 前端界面（前台与后台会话均可用，仅主人有效）：一键切换主导航页签（机器人/工作区/清单/知识库/模型树/设置/下载）、'
      + '切换机器人或飞书子群、切换对话/聚焦画布、展开或收起侧栏与主题竖栏、切换话题会话、切换清单四象限/卡片/树形视图、'
      + '缩放居中画布卡片、展开详情抽屉、筛选清单或知识库、切换主题，'
      + '以及展示或清除无遮罩透明悬浮引导气泡（show_guide_bubble / clear_guide_bubbles）。',
    parameters: objSchema({
      nav: pStr('一级导航页签', ['bots', 'workspace', 'checklist', 'knowledge', 'model-tree', 'settings', 'downloads']),
      settingsCategory: pStr(
        '设置子分类', ['general', 'models', 'bots', 'channels', 'scheduler', 'plugins', 'storage', 'dev'],
      ),
      selectBotId: pStr('切换激活的机器人/好友/子群 ID 或显示名'),
      workspaceView: pStr('对话态 chat 或聚焦画布态 focus', ['chat', 'focus']),
      dockCollapsed: pBool('收起或展开左侧对话栏'), sidebarCollapsed: pBool('收起或展开机器人列表栏'),
      topicColumnOpen: pBool('展开或收起渠道右侧主题竖栏'),
      topicSessionId: pStr('切换到指定话题会话 ID'),
      checklistView: pStr('工作清单视图模式（四象限/卡片/树形）', ['quadrant', 'grid', 'tree']),
      theme: pStr('深色或护眼浅绿主题', ['dark-tech', 'light']), zoom: pNum('画布缩放倍率（0.45~1.6）'),
      zoomAction: pStr('相对缩放或全景居中', ['in', 'out', 'fit', 'reset']),
      centerCardId: pStr('画布居中聚焦卡片 ID'), centerTitle: pStr('画布按标题居中聚焦卡片'),
      openCardId: pStr('右侧抽屉打开指定卡片 ID'), openKnowledgeId: pStr('打开指定关联知识节点 ID'),
      checklistSearch: pStr('工作清单关键词筛选'), checklistItemId: pStr('定位到指定工作清单条目 ID'),
      knowledgeSearch: pStr('知识库关键词筛选'), knowledgeDocId: pStr('在知识库打开指定文档 ID'),
      openSessionTraceId: pStr('在工作区打开指定 20 位会话执行轨迹'),
      action: pStr('可选透明悬浮引导气泡动作', ['show_guide_bubble', 'clear_guide_bubbles']),
      id: pStr('引导气泡唯一 ID（可选；clear_guide_bubbles 省略则清空全部）'),
      title: pStr('引导气泡短标题（<= 12 字，show_guide_bubble 使用）'),
      text: pStr('引导气泡正文说明（show_guide_bubble 使用）'),
      anchorSelector: pStr('可选：锚定页面目标元素的 CSS 选择器（如 .jb-context-bar）'),
      anchor: pStr('可选：预设视口锚点方位', [
        'top-left', 'top-right', 'bottom-left', 'bottom-right', 'center-top', 'center-bottom',
      ]),
      autoDismissMs: pNum('可选：气泡自动淡出毫秒数（1000~120000）', true),
    }),
    run(input) {
      const domain = requireMemoryDomain(bus, input.session, 'ui_control');
      if (domain.isNonOwner) throw new Error('权限拦截：仅主人会话允许调用 ui_control 操控前端界面');
      const cmd = parseUiControlPayload(input.args, domain.config);
      if (Object.keys(cmd).length === 0) {
        return JSON.stringify({ ok: false, error: '至少提供一个前端操控参数（如 nav / selectBotId / workspaceView / zoom 等）' });
      }
      const emitted = boardUtils.emitUiControlCommand(cmd);
      emitViewportIfPresent(cmd, cmd.selectBotId || domain.botId);
      return JSON.stringify({ ok: true, command: emitted });
    },
  });
}
