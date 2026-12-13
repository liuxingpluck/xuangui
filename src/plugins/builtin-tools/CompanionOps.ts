/**
 * 积木 AI 机器人隔离记忆、主动陪伴、飞书出站发送与聚焦画布内建工具集（归属 `plugins/builtin-tools`）：
 * 1. 提供 7 项高阶协作与陪伴工具：`memory_list` / `memory_read` / `memory_write` /
 *    `read_channel_history` / `push_message` / `feishu_send_file` / `focus_set`；
 * 2. 严格实施人头记忆域隔离（外部飞书绑定机器人仅读写 `bot_<id>`，其余归属 `master`）与目标越权拦截；
 * 3. 核心导出：`读取人头记忆索引`、`构造记忆与陪伴工具清单`、`构造飞书发送工具清单`、`buildFocusSetToolSpec`。
 * 上游调用方：`builtin-tools/Index.ts`（工具装配）、`src/plugins/bots/`（提示词注入人头记忆索引）；
 * 下游依赖：`FileAndCmdOps.ts`（桌面任务栏闪烁）、`utils/BoardAndRoomUtils.ts`、`utils/PathGuard.ts`。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import type { Bus } from '../../Bus.ts';
import type {
  ConfigSnapshot,
  FeishuSendFileInput,
  SessionInstance,
  ToolRunInput,
  ToolSpec,
} from '../../types/Types.ts';
import * as channelPathUtils from '../../utils/BoardAndRoomUtils.ts';
import * as focusBoardUtils from '../../utils/BoardAndRoomUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';
import * as vgrMemorySync from '../../utils/VgrMemorySync.ts';
import * as fileAndCmdOps from './FileAndCmdOps.ts';

/** 注入提示词的 `INDEX.md` 记忆索引最大字符数。 */
const MAX_INDEX_INJECT_CHARS = 4_000;
/** 单次 `memory_read` 或历史回看允许返回的最大字符数。 */
const MAX_READ_CHARS = 16_000;
/** 对 `front` 与 `work` 两类会话均开放的工具作用域。 */
const ALL_SESSION_KINDS: readonly ('front' | 'work')[] = ['front', 'work'];
/** `feishu_send_file` 允许的消息发送形态白名单。 */
const ALLOWED_MSG_TYPES = new Set(['auto', 'image', 'file', 'audio', 'media', 'post', 'card']);
/** `focus_set` 允许的聚焦画布操作动词白名单。 */
const ALLOWED_FOCUS_ACTIONS = new Set(['set', 'add', 'update', 'hide', 'delete', 'viewport']);

/** `focus_set` 视口控制允许的相对缩放动作白名单。 */
const ALLOWED_ZOOM_ACTIONS = new Set(['in', 'out', 'fit', 'reset']);

/** 从工具参数提取可选的画布视口缩放与焦点居中指令（无视口字段时返回 undefined）。 */
function parseViewportFromArgs(
  args: Record<string, unknown>,
  scopeId: string,
): Omit<focusBoardUtils.FocusViewportCommand, 'at'> | undefined {
  let zoom: number | undefined;
  if (typeof args.zoom === 'number' && Number.isFinite(args.zoom)) {
    zoom = Math.min(1.6, Math.max(0.45, Math.round(args.zoom * 100) / 100));
  }
  const rawAction = recordUtils.readStringField({ record: args, keys: ['zoomAction', 'zoom_action'] }).toLowerCase();
  let zoomAction: 'in' | 'out' | 'fit' | 'reset' | undefined;
  if (ALLOWED_ZOOM_ACTIONS.has(rawAction)) zoomAction = rawAction as 'in' | 'out' | 'fit' | 'reset';
  const centerCardId = recordUtils.readStringField({ record: args, keys: ['centerCardId', 'center_card_id'] });
  const centerTitle = recordUtils.readStringField({ record: args, keys: ['centerTitle', 'center_title'] });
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

/** 规范化后的单张聚焦画布卡片结构类型。 */
type FocusCard = NonNullable<ReturnType<typeof focusBoardUtils.normalizeSingleFocusCard>>;

//==========================================================
//  1. 机器人隔离记忆与主动陪伴工具
//==========================================================

/**
 * 解析当前会话归属的机器人记忆隔离域：外部客户会话彻底禁读记忆，非主人隔离至 `guest_<id>` / `bot_<id>`，
 * 仅内部主人会话归入 `master`，杜绝任何外部用户或外部客户跨界读取主人私密记忆或聊天记录。
 */
function resolveSessionMemoryDomain(bus: Bus, session: SessionInstance): {
  readonly scope: string;                  /** 记忆隔离域目录名（外部客户为空串） */
  readonly botId: string;                  /** 归属机器人 ID */
  readonly isExternalBound: boolean;       /** 是否外部飞书纳管机器人 */
  readonly isExternalAudience: boolean;    /** 是否外部客户沙箱会话 */
  readonly isNonOwner: boolean;            /** 是否非主人身份会话 */
  readonly config: ConfigSnapshot;         /** 当前配置快照 */
} {
  const cfg = bus.ReadVal({ from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '按机器人配置解析当前会话记忆隔离域' });
  const meta = session.row.meta;
  let botId = session.row.currentBotId;
  if (typeof meta.botId === 'string' && meta.botId.trim().length > 0) botId = meta.botId.trim();
  const isExternalAudience = channelPathUtils.isExternalCustomerSession(session);
  const isExternalBound = channelPathUtils.isExternalFeishuBoundBot({ config: cfg, botId });
  const isNonOwner = channelPathUtils.isNonMasterSession({ config: cfg, session, botId });
  const scope = channelPathUtils.resolveSessionMemoryScope({ config: cfg, session, botId });
  return { scope, botId, isExternalBound, isExternalAudience, isNonOwner, config: cfg };
}

/** 拦截外部客户沙箱会话调用内部特权工具（记忆、历史回看、主动推送、飞书外发、聚焦画布）。 */
function assertNotExternalCustomerTool(session: SessionInstance, toolName: string): void {
  if (channelPathUtils.isExternalCustomerSession(session)) {
    throw new Error(`权限拦截：外部客户沙箱会话禁止调用内部工具 ${toolName}`);
  }
}

/**
 * 安全解析 `<dataDir>/memory/<scope>/` 目录及可选子文件路径。
 * 安全边界：防 `..` 路径穿越、拒绝敏感文件名并校验规范路径严格落在隔离域目录内。
 */
function resolveSafeMemoryPath(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly scope: string;                  /** 记忆隔离域 */
  readonly relPath?: string;               /** 可选子路径 */
  readonly createDir?: boolean;            /** 是否自动创建目录 */
}): { readonly scopeDir: string; readonly targetPath: string } {
  // 1. 定位隔离域根目录并校验未越出 memory 总目录
  const safeScope = channelPathUtils.sanitizeChannelSegment(input.scope) || 'master';
  const memRoot = input.bus.CallFn({
    from: 'builtin-tools', plugin: 'resources', fn: 'getRuntimeDir', args: ['memory'],
    reason: '定位按机器人隔离的 memory 记忆总目录',
  });
  const scopeDir = path.resolve(memRoot, safeScope);
  if (!pathGuard.严格位于目录内({ rootPath: memRoot, targetPath: scopeDir, allowRoot: false })) {
    throw new Error(`记忆隔离目录非法：${safeScope}`);
  }
  if (input.createDir === true) fs.mkdirSync(scopeDir, { recursive: true });


  // 2. 校验可选相对子路径段、敏感文件名黑名单与目录边界
  const rawRel = typeof input.relPath === 'string' ? input.relPath.trim() : '';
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

/** 递归收集隔离记忆目录下的普通文件正斜杠相对路径（自动跳过符号链接与临时文件）。 */
async function collectMemoryFiles(currentDir: string, prefix: string): Promise<string[]> {
  const entries = await fsp.readdir(currentDir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await collectMemoryFiles(path.join(currentDir, entry.name), rel);
      out.push(...nested);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * 供 `bots` 在模型调用前读取 `<dataDir>/memory/<scope>/INDEX.md` 只读快照（缺失或越界时降级返回空串）。
 * 安全边界：通过 `realpathSync.native` 二次复核，阻断符号链接逃逸。
 */
export function 读取人头记忆索引(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly session: SessionInstance;       /** 当前会话实例 */
}): { readonly scope: string; readonly text: string; readonly relPath: string } {
  const { scope, isExternalAudience } = resolveSessionMemoryDomain(input.bus, input.session);
  if (isExternalAudience || scope.length === 0) return { scope: '', text: '', relPath: '' };
  const relPath = `memory/${scope}/INDEX.md`;
  try {
    // 1. 解析并复核 INDEX.md 真实路径未逃逸隔离目录
    const { scopeDir, targetPath } = resolveSafeMemoryPath({
      bus: input.bus, scope, relPath: 'INDEX.md', createDir: false,
    });
    const stat = pathGuard.安全读取链接状态({ targetPath });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return { scope, text: '', relPath };
    const realScope = fs.realpathSync.native(scopeDir);
    const realTarget = fs.realpathSync.native(targetPath);
    if (!pathGuard.严格位于目录内({ rootPath: realScope, targetPath: realTarget, allowRoot: false })) {
      return { scope, text: '', relPath };
    }


    // 2. 读取索引正文并按注入上限做温和截断
    const raw = fs.readFileSync(targetPath, 'utf8').trim();
    let clipped = raw;
    if (raw.length > MAX_INDEX_INJECT_CHARS) {
      clipped = `${raw.slice(0, MAX_INDEX_INJECT_CHARS)}\n…（索引已截断，完整内容请用 memory_read 查看）`;
    }
    return { scope, text: clipped, relPath };
  } catch {
    return { scope, text: '', relPath };
  }
}

/**
 * 构造 5 项记忆与主动陪伴内建工具（`memory_list` / `memory_read` / `memory_write` /
 * `read_channel_history` / `push_message`），供 `builtin-tools/Index.ts` 注册。
 */
export function 构造记忆与陪伴工具清单(deps: { readonly bus: Bus }): ToolSpec[] {
  const { bus } = deps;
  return [
    {
      name: 'memory_list', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS,
      description: '列出当前记忆隔离域在 memory/<scope>/ 下的记忆文件清单（绝不触碰系统 prompts/）',
      parameters: { type: 'object', properties: {} },
      run: async (input) => {
        assertNotExternalCustomerTool(input.session, 'memory_list');
        const { scope } = resolveSessionMemoryDomain(bus, input.session);
        if (scope.length === 0) throw new Error('当前会话无权访问记忆目录');
        const { scopeDir } = resolveSafeMemoryPath({ bus, scope, createDir: true });
        const files = (await collectMemoryFiles(scopeDir, '')).sort();
        return JSON.stringify({ ok: true, scope, files });
      },
    },
    {
      name: 'memory_read', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS, requiredParams: ['path'],
      description: '读取 memory/<scope>/ 下的指定 Markdown 记忆文件（如 INDEX.md、focus.md、style.md）',
      parameters: {
        type: 'object', required: ['path'],
        properties: { path: { type: 'string', description: '相对文件名，如 INDEX.md 或 focus.md' } },
      },
      run: async (input) => {
        // 1. 解析隔离域目标路径并校验普通文件与符号链接边界
        assertNotExternalCustomerTool(input.session, 'memory_read');
        const { scope } = resolveSessionMemoryDomain(bus, input.session);
        if (scope.length === 0) throw new Error('当前会话无权读取记忆文件');
        const relPath = recordUtils.readStringField({ record: input.args, keys: ['path'] });
        const { scopeDir, targetPath } = resolveSafeMemoryPath({ bus, scope, relPath, createDir: false });
        const stat = pathGuard.安全读取链接状态({ targetPath });
        if (stat === undefined) return JSON.stringify({ ok: false, error: '记忆文件不存在', path: relPath });
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`禁止读取符号链接或非普通记忆文件：${relPath}`);


        // 2. 复核真实路径未越界并返回截断后的 UTF-8 文本
        const realScope = fs.realpathSync.native(scopeDir);
        const realTarget = fs.realpathSync.native(targetPath);
        if (!pathGuard.严格位于目录内({ rootPath: realScope, targetPath: realTarget, allowRoot: false })) {
          throw new Error(`记忆文件真实路径越界：${relPath}`);
        }
        return (await fsp.readFile(targetPath, 'utf8')).slice(0, MAX_READ_CHARS);
      },
    },
    {
      name: 'memory_write', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS,
      requiredParams: ['path', 'content'],
      description: '写入或更新 memory/<scope>/ 下的记忆 Markdown 文件（自动建目录，严禁改写系统 prompts/）',
      parameters: {
        type: 'object', required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: '相对文件名，如 INDEX.md、focus.md、notified.md' },
          content: { type: 'string', description: '完整 Markdown 内容' },
        },
      },
      run: async (input) => {
        // 1. 校验写入参数并定位隔离域内目标路径
        assertNotExternalCustomerTool(input.session, 'memory_write');
        const { scope } = resolveSessionMemoryDomain(bus, input.session);
        if (scope.length === 0) throw new Error('当前会话无权写入记忆文件');
        const relPath = recordUtils.readStringField({ record: input.args, keys: ['path'] });
        if (typeof input.args.content !== 'string') throw new Error('参数 content 必须为字符串');
        const content = input.args.content;
        const { scopeDir, targetPath } = resolveSafeMemoryPath({ bus, scope, relPath, createDir: true });


        // 2. 创建父目录后二次复核真实路径边界，拒绝覆写符号链接或目录
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        const realScope = fs.realpathSync.native(scopeDir);
        const realParent = fs.realpathSync.native(path.dirname(targetPath));
        if (!pathGuard.严格位于目录内({ rootPath: realScope, targetPath: realParent, allowRoot: true })) {
          throw new Error(`记忆父目录存在符号链接越界：${relPath}`);
        }
        const existingStat = pathGuard.安全读取链接状态({ targetPath });
        if (existingStat !== undefined && (existingStat.isSymbolicLink() || existingStat.isDirectory())) {
          throw new Error(`禁止覆盖符号链接或目录：${relPath}`);
        }
        await fsp.writeFile(targetPath, content, 'utf8');
        return JSON.stringify({ ok: true, scope, path: relPath, chars: content.length });
      },
    },
    {
      name: 'read_channel_history', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS,
      description: '读取当前隔离域在 channels/ 下最近几天的真实聊天记录（主人经父级 Bot 可审计直属子好友记录）',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: '回看最近天数（1~14，默认 3）' },
          maxChars: { type: 'integer', description: '最大返回字符数（默认 10000，上限 16000）' },
          childBotId: { type: 'string', description: '可选：仅主人通过父级机器人审计指定直属子好友机器人聊天记录' },
        },
      },
      run: async (input) => {
        // 1. 解析隔离域与回看天数、总字符预算（三层权限：主人可审计下属全部好友与子群；好友私聊仅可看自己及所属子群）
        assertNotExternalCustomerTool(input.session, 'read_channel_history');
        const { scope, botId, isExternalBound, isNonOwner, config } = resolveSessionMemoryDomain(bus, input.session);
        const requestedChild = recordUtils.readStringField({
          record: input.args, keys: ['childBotId', 'child_bot_id'],
        });
        if (isNonOwner && !isExternalBound) {
          return `（当前非主人隔离域 ${scope} 无权回看主人渠道聊天记录）`;
        }
        const isMaster = !isNonOwner && !isExternalBound;
        const accessibleSubIds = channelPathUtils.listAccessibleSubBotIds({ config, botId, isMaster });
        const daysRaw = Number(input.args.days);
        let days = 3;
        if (Number.isInteger(daysRaw) && daysRaw >= 1) days = Math.min(daysRaw, 14);
        const maxRaw = Number(input.args.maxChars);
        let maxChars = 10_000;
        if (Number.isInteger(maxRaw) && maxRaw >= 500) maxChars = Math.min(maxRaw, MAX_READ_CHARS);


        // 2. 筛选当前隔离域可见的渠道目录（外部好友可看自己+所属子群；主人可单向审计下属全部节点）
        const channelsRoot = bus.CallFn({
          from: 'builtin-tools', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
          reason: '读取对应隔离域近期聊天历史用于自主复盘',
        });
        const safeSelfBot = channelPathUtils.sanitizeChannelSegment(botId);
        let onlyChildDirs: Set<string> | undefined;
        if (requestedChild.length > 0) {
          const matchedChild = config.bots.find(
            (b) => accessibleSubIds.includes(b.id) && (b.id === requestedChild || b.name === requestedChild),
          );
          if (matchedChild === undefined) {
            if (!isMaster) {
              throw new Error('权限拦截：非主人或外部好友会话禁止跨机器人读取无权访问的聊天记录');
            }
            return `（当前机器人 ${botId} 下不存在可审计的子好友或子群：${requestedChild}）`;
          }
          const safeChild = channelPathUtils.sanitizeChannelSegment(matchedChild.id);
          onlyChildDirs = new Set([`ch_bot_${safeChild}`, `ch_feishu_${safeChild}`]);
        }
        const accessibleSubDirs = new Set<string>();
        for (const cid of accessibleSubIds) {
          const safeChild = channelPathUtils.sanitizeChannelSegment(cid);
          if (safeChild.length === 0) continue;
          accessibleSubDirs.add(`ch_bot_${safeChild}`);
          accessibleSubDirs.add(`ch_feishu_${safeChild}`);
        }
        const externalBotDirs = new Set<string>();
        for (const botItem of config.bots) {
          if (!Array.isArray(botItem.feishuOpenIds) || botItem.feishuOpenIds.length === 0) continue;
          const safeExt = channelPathUtils.sanitizeChannelSegment(botItem.id);
          if (safeExt.length === 0) continue;
          externalBotDirs.add(`ch_bot_${safeExt}`);
          externalBotDirs.add(`ch_feishu_${safeExt}`);
        }
        const chDirs = (await fsp.readdir(channelsRoot, { withFileTypes: true }))
          .filter((d) => {
            if (!d.isDirectory() || (!d.name.startsWith('ch_bot_') && !d.name.startsWith('ch_feishu_'))) return false;
            if (onlyChildDirs !== undefined) return onlyChildDirs.has(d.name);
            if (isExternalBound) {
              return d.name === `ch_bot_${safeSelfBot}` || d.name === `ch_feishu_${safeSelfBot}`
                || accessibleSubDirs.has(d.name);
            }
            if (accessibleSubDirs.has(d.name)) return true;
            return !externalBotDirs.has(d.name);
          })
          .map((d) => d.name)
          .sort();


        // 3. 按渠道与日期倒序抽取最近 chat.md 片段，严格控制在字符预算内
        const chunks: string[] = [];
        let used = 0;
        let budgetFull = false;
        for (const chName of chDirs) {
          if (budgetFull) break;
          const chPath = path.join(channelsRoot, chName);
          const dayDirs = (await fsp.readdir(chPath, { withFileTypes: true }))
            .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/u.test(d.name))
            .map((d) => d.name)
            .sort()
            .slice(-days)
            .reverse();
          for (const day of dayDirs) {
            const chatFile = path.join(chPath, day, 'chat.md');
            const chatStat = pathGuard.安全读取链接状态({ targetPath: chatFile });
            if (chatStat === undefined || chatStat.isSymbolicLink() || !chatStat.isFile()) continue;
            const body = await fsp.readFile(chatFile, 'utf8');
            const slice = body.length > 4000 ? body.slice(-4000) : body;
            const header = `## [${chName} / ${day}]\n`;
            const block = `${header}${slice}\n`;
            const remaining = maxChars - used;
            if (block.length <= remaining) {
              chunks.push(block);
              used += block.length;
              continue;
            }
            if (chunks.length === 0 && remaining > header.length + 32) {
              chunks.push(`${header}${slice.slice(-(remaining - header.length - 1))}\n`);
              used += remaining;
            }
            budgetFull = true;
            break;
          }
        }


        // 4. 恢复时间正序拼接返回结果
        chunks.reverse();
        return chunks.length > 0 ? chunks.join('\n') : `（未找到隔离域 ${scope} 近 ${String(days)} 天的聊天记录）`;
      },
    },
    {
      name: 'push_message', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS, requiredParams: ['text'],
      description: '仅在确有必要主动提醒或汇报时调用：通过现成前端 Web 聊天流 + 飞书 + 任务栏轻闪向主人推送一条精简消息',
      parameters: {
        type: 'object', required: ['text'],
        properties: {
          text: { type: 'string', description: '要主动发送给主人的精简人话正文' },
          feishu: { type: 'boolean', description: '是否同步推飞书（默认 true）' },
        },
      },
      run: async (input) => {
        // 1. 校验推送权限、正文并写入前端 Web 连续聊天流（若 session-store 在线）
        assertNotExternalCustomerTool(input.session, 'push_message');
        const domain = resolveSessionMemoryDomain(bus, input.session);
        if (domain.isNonOwner) throw new Error('权限拦截：非主人会话禁止调用 push_message 推送消息');
        const text = recordUtils.readStringField({ record: input.args, keys: ['text'] });
        if (text.length === 0) throw new Error('参数 text 不能为空');
        const sendFeishu = input.args.feishu !== false;
        const botId = recordUtils.readNonEmptyText({
          value: input.session.读取扩展数据('botId') || input.session.row.currentBotId, fallback: 'xiaohe',
        });
        const sessionId = recordUtils.generateId20();
        const storeOnline = bus.CallFn({
          from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline',
          args: ['session-store'], reason: '检测 session-store 是否在线',
        });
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


        // 2. 若启用飞书同步且插件在线，解析默认飞书应用与接收目标
        const feishuOnline = sendFeishu && bus.CallFn({
          from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline',
          args: ['ch_feishu'], reason: '检测飞书渠道是否在线',
        });
        let appId = '';
        let chatId = '';
        if (feishuOnline) {
          const cfg = bus.ReadVal({
            from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '读取默认飞书推送目标',
          });
          const rawFeishu = recordUtils.toPlainObject(recordUtils.toPlainObject(cfg.raw.channels).feishu);
          const apps = Array.isArray(rawFeishu.apps) ? rawFeishu.apps : [];
          const enabledApps = apps.filter((a) => recordUtils.toPlainObject(a).enabled !== false);
          const matchedApp: unknown = enabledApps.find((a) => recordUtils.toPlainObject(a).bot_id === botId)
            ?? enabledApps[0];
          if (matchedApp !== undefined) {
            appId = recordUtils.readStringField({ record: recordUtils.toPlainObject(matchedApp), keys: ['app_id'] });
          }
          const ownerIds = Array.isArray(rawFeishu.owner_open_ids) ? rawFeishu.owner_open_ids : [];
          const fallbackOwner = ownerIds
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())[0] ?? '';
          chatId = recordUtils.readStringField({ record: rawFeishu, keys: ['default_chat_id'] }) || fallbackOwner;
        }


        // 3. 推送飞书文本、触发桌面任务栏轻闪并汇总回报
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
      },
    },
    {
      name: 'memory_search', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS, requiredParams: ['query'],
      description: '中英文语义+关键词+时序关系图混合检索历史原文抽屉与知识库，返回带 ptr 指针的摘要（支持 asOf 历史回溯；核对原文请再调 memory_drawer_read）',
      parameters: {
        type: 'object', required: ['query'],
        properties: {
          query: { type: 'string', description: '中文或英文检索问题/关键词' },
          scope: { type: 'string', enum: ['all', 'history', 'knowledge'], description: '检索范围，默认 all' },
          asOf: { type: 'string', description: '可选：时序回溯时间点（如 2026-12-08 或毫秒时间戳），仅返回该时刻有效的关系事实' },
          childBotId: { type: 'string', description: '可选：仅主人通过父级机器人审计指定直属子好友/子群记忆' },
          limit: { type: 'integer', description: '返回条数（1~20，默认 6）' },
        },
      },
      run: async (input) => {
        assertNotExternalCustomerTool(input.session, 'memory_search');
        const domain = resolveSessionMemoryDomain(bus, input.session);
        const childBotId = recordUtils.readStringField({ record: input.args, keys: ['childBotId', 'child_bot_id'] });
        const identity = vgrMemorySync.resolveVgrMemoryIdentity({
          config: domain.config, session: input.session, botId: domain.botId, childBotId: childBotId || undefined,
        });
        if (identity === undefined) throw new Error('当前会话无权检索长期记忆');
        const query = recordUtils.readStringField({ record: input.args, keys: ['query'] });
        if (query.length === 0) throw new Error('参数 query 不能为空');
        const rawScope = recordUtils.readStringField({ record: input.args, keys: ['scope'] });
        const scope = rawScope === 'history' || rawScope === 'knowledge' ? rawScope : 'all';
        const rawLim = Number(input.args.limit);
        const limit = Number.isInteger(rawLim) && rawLim >= 1 ? Math.min(rawLim, 20) : 6;
        const asOf = vgrMemorySync.parseAsOfMs(input.args.asOf ?? input.args.as_of);
        const vgrCfg = vgrMemorySync.readVgrSyncConfig(bus, domain.config);

        if (vgrCfg.autoSyncEnabled) {
          try {
            const payload: Record<string, unknown> = {
              query, scope, mode: 'hybrid', customer: identity.vgrCustomer, limit,
              ...(asOf !== undefined ? { asOf } : {}),
            };
            const res = await fetch(`${vgrCfg.upstreamUrl}/search`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload), signal: AbortSignal.timeout(5_000),
            });
            if (res.ok) {
              const data = recordUtils.toPlainObject(await res.json() as unknown);
              const rawHits = Array.isArray(data.hits) ? data.hits : [];
              const hits = rawHits.map((item) => {
                const rec = recordUtils.toPlainObject(item);
                const id = Number(rec.id ?? 0);
                return {
                  ptr: `vgr:${String(id)}`, title: rec.title, scope: rec.scope, bot: rec.bot,
                  score: rec.score, at: rec.at, snippet: rec.snippet,
                  ...(Array.isArray(rec.relations) && rec.relations.length > 0 ? { relations: rec.relations } : {}),
                };
              });
              return JSON.stringify({ ok: true, engine: 'vgr', scope, customer: identity.vgrCustomer, hits, relations: data.relations ?? [] });
            }
          } catch { /* VGR 离线时自动降级本地只读 SQLite 检索 */ }
        }

        // 离线降级：先查本地只读 memory.db，再查 jimu.db messages 表
        const fallbackHits: Array<Record<string, unknown>> = [];
        const likePattern = `%${query.slice(0, 64)}%`;
        if (vgrCfg.dbPath.length > 0 && fs.existsSync(vgrCfg.dbPath)) {
          const db = new sqlite.Database(vgrCfg.dbPath, { readonly: true });
          try {
            const stmt = db.prepare(
              'SELECT id, scope, bot, title, substr(text, 1, 240) AS snippet, at FROM docs '
              + "WHERE ((scope = 'history' AND customer = ?) OR scope = 'knowledge') "
              + 'AND (title LIKE ? OR text LIKE ?) ORDER BY at DESC, id DESC LIMIT ?',
            );
            let rows: Array<Record<string, unknown>>;
            try { rows = stmt.all(identity.vgrCustomer, likePattern, likePattern, limit) as Array<Record<string, unknown>>; }
            finally { stmt.finalize(); }
            for (const r of rows) {
              fallbackHits.push({ ptr: `vgr:${String(r.id)}`, title: r.title, scope: r.scope, bot: r.bot, at: r.at, snippet: r.snippet });
            }
          } catch { /* 忽略缺表异常 */ } finally { db.close(); }
        }
        if (fallbackHits.length === 0 && scope !== 'knowledge') {
          const rows = bus.CallFn({
            from: 'builtin-tools', plugin: 'store', fn: 'queryAll',
            args: [{
              sql: 'SELECT m.session_id, m.seq, m.role, substr(m.text, 1, 240) AS snippet, m.timestamp, s.bot_id '
                + "FROM messages m JOIN sessions s ON m.session_id = s.id WHERE s.bot_id = ? AND m.role IN ('user','assistant') "
                + 'AND m.text LIKE ? ORDER BY m.timestamp DESC LIMIT ?',
              params: [identity.targetBotId, likePattern, limit],
            }],
            reason: 'VGR 离线时降级按隔离机器人从本地 messages 表检索原文',
          });
          for (const r of rows) {
            fallbackHits.push({
              ptr: `msg:${String(r.session_id)}:${String(r.seq)}`,
              bot: r.bot_id, at: r.timestamp, snippet: r.snippet,
            });
          }
        }
        return JSON.stringify({ ok: true, engine: 'local-fallback', scope, hits: fallbackHits });
      },
    },
    {
      name: 'memory_drawer_read', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS, requiredParams: ['ptr'],
      description: '二段按需展开一字不改原文抽屉：传入 L1 目录、memory_search 或归档存根返回的 ptr（支持 vgr:<id> 或 msg:<sessionId>:<start>[-<end>]）',
      parameters: {
        type: 'object', required: ['ptr'],
        properties: { ptr: { type: 'string', description: '原文抽屉指针，如 vgr:1042 或 msg:20261210064500000001:1-6' } },
      },
      run: async (input) => {
        assertNotExternalCustomerTool(input.session, 'memory_drawer_read');
        const domain = resolveSessionMemoryDomain(bus, input.session);
        const identity = vgrMemorySync.resolveVgrMemoryIdentity({
          config: domain.config, session: input.session, botId: domain.botId,
        });
        if (identity === undefined) throw new Error('当前会话无权读取原文抽屉');
        const ptr = recordUtils.readStringField({ record: input.args, keys: ['ptr'] });

        const vgrMatch = /^vgr:([1-9]\d{0,15})$/u.exec(ptr);
        if (vgrMatch !== null) {
          const docId = vgrMatch[1] ?? '';
          const vgrCfg = vgrMemorySync.readVgrSyncConfig(bus, domain.config);
          let passage: Record<string, unknown> | undefined;
          let relations: unknown[] = [];
          let expiredRelations: unknown[] = [];
          if (vgrCfg.autoSyncEnabled) {
            try {
              const res = await fetch(`${vgrCfg.upstreamUrl}/passages/${docId}`, { signal: AbortSignal.timeout(4_000) });
              if (res.ok) {
                const body = recordUtils.toPlainObject(await res.json() as unknown);
                passage = recordUtils.toPlainObject(body.passage);
                if (Array.isArray(body.relations)) relations = body.relations;
                if (Array.isArray(body.expiredRelations)) expiredRelations = body.expiredRelations;
              }
            } catch { /* 回退只读 SQLite */ }
          }
          if (passage === undefined && vgrCfg.dbPath.length > 0 && fs.existsSync(vgrCfg.dbPath)) {
            const db = new sqlite.Database(vgrCfg.dbPath, { readonly: true });
            try {
              const stmt = db.prepare(
                'SELECT id, source, scope, bot, customer, session, title, text, at FROM docs WHERE id = ? LIMIT 1',
              );
              let row: Record<string, unknown> | null;
              try { row = stmt.get(Number(docId)) as Record<string, unknown> | null; }
              finally { stmt.finalize(); }
              if (row !== null) passage = row;
            } finally { db.close(); }
          }
          if (passage === undefined || Object.keys(passage).length === 0) {
            return JSON.stringify({ ok: false, error: '未找到指定原文抽屉', ptr });
          }
          const pScope = typeof passage.scope === 'string' ? passage.scope : 'history';
          const pCustomer = typeof passage.customer === 'string' ? passage.customer : '';
          if (pScope !== 'knowledge' && !identity.allowedCustomers.has(pCustomer)) {
            throw new Error(`权限拦截：无权跨隔离域读取他人原文抽屉 ${ptr}`);
          }
          const rawText = typeof passage.text === 'string' ? passage.text : '';
          return JSON.stringify({
            ok: true, ptr, title: passage.title, scope: pScope, bot: passage.bot, session: passage.session, at: passage.at,
            text: rawText.slice(0, MAX_READ_CHARS), relations,
            ...(expiredRelations.length > 0 ? { expiredRelations } : {}),
          });
        }

        const msgMatch = /^msg:([A-Za-z0-9_-]{4,64}):(\d{1,6})(?:-(\d{1,6}))?$/u.exec(ptr);
        if (msgMatch !== null) {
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
          try { metaObj = recordUtils.toPlainObject(JSON.parse(String(sessRow.meta_json ?? '{}')) as unknown); } catch { /* ignore */ }
          if (metaObj.sessionAudience === 'external' || metaObj.channel === 'workspace-api') {
            throw new Error(`权限拦截：禁止经 memory_drawer_read 读取外部客户沙箱会话 ${sid}`);
          }
          const targetBot = String(sessRow.bot_id ?? '');
          const accessibleSubs = new Set(channelPathUtils.listAccessibleSubBotIds({
            config: domain.config, botId: domain.botId, isMaster: identity.isMaster,
          }));
          const isExternalTarget = channelPathUtils.isExternalFeishuBoundBot({ config: domain.config, botId: targetBot });
          const canRead = identity.isMaster
            ? (!isExternalTarget || accessibleSubs.has(targetBot) || targetBot === domain.botId)
            : (targetBot === domain.botId || accessibleSubs.has(targetBot));
          if (!canRead) throw new Error(`权限拦截：无权跨机器人读取会话原文抽屉 ${ptr}`);

          const msgRows = bus.CallFn({
            from: 'builtin-tools', plugin: 'store', fn: 'queryAll',
            args: [{
              sql: 'SELECT seq, role, text, timestamp FROM messages WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC LIMIT 40',
              params: [sid, startSeq, endSeq],
            }],
            reason: '按指针区间展开一字不改原始对话抽屉',
          });
          const joined = msgRows
            .map((r) => `#${String(r.seq)} [${String(r.role)}] ${String(r.text ?? '')}`)
            .join('\n\n')
            .slice(0, MAX_READ_CHARS);
          return JSON.stringify({ ok: true, ptr, sessionId: sid, count: msgRows.length, text: joined });
        }
        throw new Error(`非法抽屉指针格式：${ptr}（仅支持 vgr:<id> 或 msg:<sessionId>:<start>[-<end>]）`);
      },
    },
    {
      name: 'memory_supersede', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS,
      requiredParams: ['subj', 'pred', 'newObj'],
      description: '显式更新或作废时序知识图谱事实（旧事实立即过期防冲突、新事实即时生效；newObj 传空串或 __EXPIRE__ 表示仅作废旧事实）',
      parameters: {
        type: 'object', required: ['subj', 'pred', 'newObj'],
        properties: {
          subj: { type: 'string', description: '主语实体名（如 客户A、玄圭AI）' },
          pred: { type: 'string', description: '关系/属性谓词（如 合同尾款、收货地址、当前版本）' },
          newObj: { type: 'string', description: '新事实值（如 6万元；传空串或 __EXPIRE__ 仅作废旧事实）' },
          oldObj: { type: 'string', description: '可选：被替代的旧值；省略则自动过期该主语+属性下全部旧值' },
          scope: { type: 'string', enum: ['history', 'knowledge'], description: '默认 history；knowledge 仅主人可用' },
        },
      },
      run: async (input) => {
        assertNotExternalCustomerTool(input.session, 'memory_supersede');
        const domain = resolveSessionMemoryDomain(bus, input.session);
        const identity = vgrMemorySync.resolveVgrMemoryIdentity({
          config: domain.config, session: input.session, botId: domain.botId,
        });
        if (identity === undefined) throw new Error('当前会话无权更新时序记忆');
        const vgrCfg = vgrMemorySync.readVgrSyncConfig(bus, domain.config);
        if (!vgrCfg.autoSyncEnabled) throw new Error('VGR 记忆服务未启用，无法执行时序事实替换');

        const subj = recordUtils.readStringField({ record: input.args, keys: ['subj', 'subject'] });
        const pred = recordUtils.readStringField({ record: input.args, keys: ['pred', 'predicate'] });
        const newObj = typeof input.args.newObj === 'string' ? input.args.newObj.trim() : '';
        const oldObj = recordUtils.readStringField({ record: input.args, keys: ['oldObj', 'old_obj'] });
        if (subj.length === 0 || pred.length === 0) throw new Error('参数 subj 与 pred 均不能为空');

        const rawScope = recordUtils.readStringField({ record: input.args, keys: ['scope'] });
        const isKnowledge = rawScope === 'knowledge';
        if (isKnowledge && !identity.isMaster) throw new Error('权限拦截：仅主人会话允许修改知识库时序关系');
        const space = isKnowledge ? `k:${identity.botId}` : `h:${identity.vgrCustomer}`;
        const expireOnly = newObj.length === 0 || newObj === '__EXPIRE__';
        const endpoint = expireOnly ? '/relations/invalidate' : '/relations/supersede';
        const body = expireOnly
          ? { space, subj, pred, ...(oldObj.length > 0 ? { obj: oldObj } : {}) }
          : { space, subj, pred, newObj, ...(oldObj.length > 0 ? { oldObj } : {}) };

        const res = await fetch(`${vgrCfg.upstreamUrl}${endpoint}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
        });
        const data = recordUtils.toPlainObject(await res.json().catch(() => ({})) as unknown);
        if (!res.ok || data.ok === false) {
          throw new Error(recordUtils.readStringField({ record: data, keys: ['error'] }) || `时序更新失败（HTTP ${String(res.status)}）`);
        }
        return JSON.stringify({ ...data, space, subj, pred, action: expireOnly ? 'invalidate' : 'supersede' });
      },
    },
  ];
}

//==========================================================
//  2. 飞书文件与全媒体发送内建工具
//==========================================================

/**
 * 解析当前会话对应的默认飞书目标 `chatId` / `open_id`。
 * 安全边界：外部绑定机器人仅允许发往白名单内的自身绑定对象或当前会话，严禁越权发送给他人。
 */
function resolveFeishuTargetChatId(
  config: ConfigSnapshot, session: SessionInstance, botId: string, isExternalBot: boolean, explicitChatId: string,
): string {
  // 1. 提取当前会话扩展字段与机器人配置的飞书绑定名单
  const sessionChatId = recordUtils.readNonEmptyText({
    value: session.读取扩展数据('feishuChatId') || session.读取扩展数据('chatId'), fallback: '',
  });
  const matchedBot = config.bots.find((b) => b.id === botId || b.name === botId);
  let botOpenIds: string[] = [];
  if (matchedBot !== undefined && Array.isArray(matchedBot.feishuOpenIds)) {
    botOpenIds = (matchedBot.feishuOpenIds as unknown[])
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim());
  }


  // 2. 外部机器人强校验：只放行其自身绑定的飞书目标
  if (isExternalBot) {
    const allowedSet = new Set(botOpenIds);
    if (sessionChatId.length > 0) allowedSet.add(sessionChatId);
    const chosen = explicitChatId || sessionChatId || botOpenIds[0] || '';
    if (chosen.length === 0) throw new Error(`外部机器人 ${botId} 未绑定可用的飞书 chatId/open_id`);
    if (!allowedSet.has(chosen)) throw new Error(`越权拦截：外部机器人 ${botId} 仅允许向其绑定的飞书会话发送文件`);
    return chosen;
  }


  // 3. 内部机器人按 显式入参 > 当前会话 > default_chat_id > owner_open_ids 顺序回退
  if (explicitChatId.length > 0) return explicitChatId;
  if (sessionChatId.length > 0) return sessionChatId;
  const rawFeishu = recordUtils.toPlainObject(recordUtils.toPlainObject(config.raw.channels).feishu);
  const defaultChat = recordUtils.readStringField({ record: rawFeishu, keys: ['default_chat_id'] });
  if (defaultChat.length > 0) return defaultChat;
  const ownerIds = Array.isArray(rawFeishu.owner_open_ids) ? rawFeishu.owner_open_ids : [];
  for (const item of ownerIds) {
    if (typeof item === 'string' && item.trim().length > 0) return item.trim();
  }
  throw new Error('未找到可用的飞书目标 chatId（请传入 chatId 或在 channels.feishu 配置 owner_open_ids/default_chat_id）');
}

/**
 * 执行 `feishu_send_file` 内建工具：根据入参分发至飞书卡片发送（`sendCard`）或文件全媒体发送（`sendFile`）。
 * 安全边界：非主人或外部机器人关闭 `allowTrustedLocalPath`，防止探测工作区外的宿主机文件。
 */
async function executeFeishuSendFile(bus: Bus, input: ToolRunInput): Promise<string> {
  // 1. 检查飞书插件在线态并解析机器人身份、权限边界与目标会话
  assertNotExternalCustomerTool(input.session, 'feishu_send_file');
  const { args, session } = input;
  const readOpt = (keys: readonly string[]): string => recordUtils.readStringField({ record: args, keys });
  const feishuOnline = bus.CallFn({
    from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline', args: ['ch_feishu'], reason: '检测飞书渠道插件是否已挂载在线',
  });
  if (!feishuOnline) throw new Error('飞书渠道未启用或未上线，无法发送飞书文件/图片/卡片');

  const config = bus.ReadVal({
    from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '读取配置快照解析飞书默认目标与外部机器人边界',
  });
  const botId = readOpt(['botId', 'bot_id']) || recordUtils.readNonEmptyText({
    value: session.读取扩展数据('botId') || session.row.currentBotId, fallback: 'default',
  });
  const isExternalBot = channelPathUtils.isExternalFeishuBoundBot({ config, botId });
  const allowTrustedLocalPath = !isExternalBot && session.读取扩展数据('isOwner') !== false;
  const workspace = session.getWorkspaceId() || 'default';
  const appId = readOpt(['appId', 'app_id']);
  const chatId = resolveFeishuTargetChatId(config, session, botId, isExternalBot, readOpt(['chatId', 'chat_id']));
  const rawMsgType = readOpt(['msgType', 'msg_type']).toLowerCase();
  if (rawMsgType.length > 0 && !ALLOWED_MSG_TYPES.has(rawMsgType)) {
    throw new Error(`不支持的 msgType：${rawMsgType}（可选 auto/image/file/audio/media/post/card）`);
  }
  const replyToMessageId = readOpt(['replyToMessageId', 'reply_to_message_id']);
  const title = readOpt(['title']);
  const cardMarkdown = readOpt(['cardMarkdown', 'card_markdown']);


  // 2. 若请求发送交互式 Markdown 卡片，直接走 feishu.sendCard 分支
  if (rawMsgType === 'card' || cardMarkdown.length > 0) {
    const fallbackText = typeof args.content === 'string' ? args.content.trim() : '';
    const markdown = cardMarkdown || fallbackText;
    if (markdown.length === 0) throw new Error('发送飞书交互卡片时必须提供 cardMarkdown 或 content 正文');
    const cardRes = await bus.CallFn({
      from: 'builtin-tools', plugin: 'feishu', fn: 'sendCard',
      args: [{
        appId: appId || undefined, botId, chatId, title: title || undefined, markdown,
        template: readOpt(['template']) || undefined, replyToMessageId: replyToMessageId || undefined,
        sessionId: session.row.id, recordToWeb: true,
      }],
      reason: '内建工具 feishu_send_file 发送飞书交互式 Markdown 卡片',
    });
    return JSON.stringify(cardRes);
  }


  // 3. 否则归一化媒体类型与音视频时长，经 feishu.sendFile 上传并发送
  let msgType: FeishuSendFileInput['msgType'];
  if (
    rawMsgType === 'auto' || rawMsgType === 'image' || rawMsgType === 'file'
    || rawMsgType === 'audio' || rawMsgType === 'media' || rawMsgType === 'post'
  ) msgType = rawMsgType;
  const rawDuration = args.durationMs ?? args.duration_ms;
  let durationMs: number | undefined;
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
    durationMs = Math.trunc(rawDuration);
  }
  const res = await bus.CallFn({
    from: 'builtin-tools', plugin: 'feishu', fn: 'sendFile',
    args: [{
      appId: appId || undefined, botId, chatId, sessionId: session.row.id,
      replyToMessageId: replyToMessageId || undefined,
      fileName: readOpt(['fileName', 'file_name']) || undefined,
      filePath: readOpt(['filePath', 'file_path']) || undefined,
      workspace,
      base64: readOpt(['base64', 'dataUrl', 'data_url']) || undefined,
      content: typeof args.content === 'string' ? args.content : undefined,
      attachmentId: readOpt(['attachmentId', 'attachment_id']) || undefined,
      url: readOpt(['url']) || undefined,
      msgType,
      asImage: args.asImage === true || args.as_image === true,
      asFile: args.asFile === true || args.as_file === true,
      caption: readOpt(['caption']) || undefined,
      title: title || undefined,
      durationMs,
      coverBase64: readOpt(['coverBase64', 'cover_base64']) || undefined,
      coverPath: readOpt(['coverPath', 'cover_path']) || undefined,
      allowTrustedLocalPath,
      recordToWeb: true,
    }],
    reason: '内建工具 feishu_send_file 上传并发送飞书图片/文件/音视频/富文本',
  });
  return JSON.stringify(res);
}

/**
 * 构造飞书文件与全媒体发送内建工具定义清单（`feishu_send_file`）。
 * 调用方：`builtin-tools/Index.ts`。
 */
export function 构造飞书发送工具清单(deps: { readonly bus: Bus }): ToolSpec[] {
  return [{
    name: 'feishu_send_file', owner: 'builtin-tools', sessionKinds: ALL_SESSION_KINDS,
    description: [
      '通过飞书发送图片（原生内嵌预览）、无损原文件（PDF/Word/Excel/PPT/Markdown/压缩包等）、',
      '语音（.opus）、视频（.mp4）、图文富文本（post）或交互式 Markdown 卡片（card）；',
      '未传 chatId 时默认发往当前飞书会话或主人私聊。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: '可选：目标飞书 chat_id（oc_*）或 open_id（ou_*）' },
        filePath: { type: 'string', description: '可选：工作区相对路径或本机路径（自动屏蔽敏感密钥与数据库）' },
        content: { type: 'string', description: '可选：纯文本/Markdown/CSV/JSON/代码正文直出文件' },
        base64: { type: 'string', description: '可选：Base64 字符串或 data URL 二进制内容' },
        attachmentId: { type: 'string', description: '可选：站内已上传附件 ID（att_*）' },
        url: { type: 'string', description: '可选：公网 HTTP(S) 图片或文件直链（拒绝内网地址）' },
        fileName: { type: 'string', description: '可选：飞书展示文件名与扩展名（如 方案.pdf / 架构图.png）' },
        msgType: {
          type: 'string', enum: ['auto', 'image', 'file', 'audio', 'media', 'post', 'card'],
          description: '可选：auto 自动择优；image/file/audio/media/post/card',
        },
        asImage: { type: 'boolean', description: '可选：强制按原生内嵌预览图发送' },
        asFile: { type: 'boolean', description: '可选：强制按无损原文件卡片发送' },
        caption: { type: 'string', description: '可选：随文件/图片附带的说明文字' },
        title: { type: 'string', description: '可选：post 图文标题或 card 卡片标题栏文字' },
        cardMarkdown: { type: 'string', description: '可选：发送飞书交互式 Markdown 卡片时的正文' },
        template: { type: 'string', description: '可选：卡片标题栏色系（blue/green/turquoise/orange/red/indigo/purple/grey）' },
      },
      required: [],
    },
    run: (input) => executeFeishuSendFile(deps.bus, input),
  }];
}

//==========================================================
//  3. 聚焦画布实时增删改内建工具（focus_set）
//==========================================================

/** 为 AI 点亮的聚焦卡按标题匹配既有工作清单项，未命中时自动创建并绑定 ID（复用现有清单零新表）。 */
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

/**
 * 构造 AI 原生聚焦画布编辑工具 `focus_set`（支持 `set` / `add` / `update` / `hide` / `delete`）。
 * 调用方：`builtin-tools/Index.ts`；数据落盘依赖 `utils/BoardAndRoomUtils.ts` 与可选 `checklist` 插件。
 */
export function buildFocusSetToolSpec(deps: { readonly bus: Bus }): ToolSpec {
  const { bus } = deps;
  return {
    name: 'focus_set', owner: 'builtin-tools', requiredParams: [], sessionKinds: ALL_SESSION_KINDS,
    description: [
      '实时编辑并操控当前机器人或会话的「聚焦画布」：支持 set（点亮本轮 1~5 张工作卡、旧卡自动隐藏不删除）、',
      'add（新增单卡）、update（修改指定 cardId）、hide（隐藏至待聚焦池）、delete（移除）、',
      'viewport（主动缩放画布倍率或将指定卡片居中对齐）。未用到的知识库绝对不要传入 knowledgeIds。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string', enum: ['set', 'add', 'update', 'hide', 'delete', 'viewport'], description: '操作类型，默认 set',
        },
        scope: { type: 'string', enum: ['bot', 'session'], description: '作用画布范围：bot 或 session' },
        cardId: { type: 'string', description: 'update / hide / delete 时的目标卡片 ID' },
        zoom: { type: 'number', description: '可选：画布绝对缩放倍率（0.45~1.6，如 1.15 放大、0.75 缩小）' },
        zoomAction: {
          type: 'string', enum: ['in', 'out', 'fit', 'reset'], description: '可选：相对缩放或自适应全景动作',
        },
        centerCardId: { type: 'string', description: '可选：平滑居中聚焦的目标卡片 ID' },
        centerTitle: { type: 'string', description: '可选：按标题模糊匹配并平滑居中聚焦的目标卡片' },
        cards: {
          type: 'array', description: '聚焦工作卡片列表（最多 5 张，超过自动收敛第 5 张为混杂）',
          items: {
            type: 'object', required: ['title'],
            properties: {
              id: { type: 'string', description: '可选卡片或工作清单项 ID' },
              title: { type: 'string', description: '主题卡简短标题' },
              summary: { type: 'string', description: '一句话摘要' },
              checklistItemId: { type: 'string', description: '关联的工作清单主卡 ID（可选）' },
              subtasks: { type: 'array', description: '子任务列表', items: { type: 'string' } },
              knowledgeIds: { type: 'array', description: '本轮引用的知识库节点 ID', items: { type: 'string' } },
              tags: { type: 'array', description: '聚合标签列表（可选）', items: { type: 'string' } },
            },
          },
        },
      },
    },
    async run(input) {
      // 1. 解析画布归属域（机器人级或会话级）、操作动词与目标卡片 ID
      assertNotExternalCustomerTool(input.session, 'focus_set');
      const meta = input.session.row.meta;
      let botId = 'default';
      if (typeof meta.botId === 'string' && meta.botId.trim().length > 0) botId = meta.botId.trim();
      else if (input.session.row.currentBotId.trim().length > 0) botId = input.session.row.currentBotId.trim();
      const scopeMode = recordUtils.readStringField({ record: input.args, keys: ['scope'] });
      const scopeId = scopeMode === 'session' ? `session:${input.session.row.id}` : botId;
      const action = recordUtils.readStringField({ record: input.args, keys: ['action'] }).toLowerCase() || 'set';
      if (!ALLOWED_FOCUS_ACTIONS.has(action)) {
        return JSON.stringify({ ok: false, error: `不支持的 focus_set 操作：${action}` });
      }
      const targetCardId = recordUtils.readStringField({ record: input.args, keys: ['cardId'] });


      // 2. 处理 viewport / hide / delete 快速分支：实时推送画布缩放居中或移除活跃卡
      if (action === 'viewport') {
        const vpCmd = parseViewportFromArgs(input.args, scopeId) ?? { scopeId, zoomAction: 'fit' as const };
        const emitted = focusBoardUtils.emitFocusViewportCommand(vpCmd);
        return JSON.stringify({ ok: true, scopeId, action: 'viewport', viewport: emitted });
      }
      if (action === 'hide' || action === 'delete') {
        if (targetCardId.length === 0) {
          return JSON.stringify({ ok: false, error: `action 为 ${action} 时 cardId 不能为空` });
        }
        const current = focusBoardUtils.readFocusBoardState({ bus, from: 'builtin-tools', botId: scopeId });
        const target = current.activeCards.find((c) => c.id === targetCardId);
        const nextActive = current.activeCards.filter((c) => c.id !== targetCardId);
        let nextHidden = current.hiddenCards.filter((c) => c.id !== targetCardId);
        if (action === 'hide' && target !== undefined && !target.isOverflowBucket) nextHidden = [target, ...nextHidden];
        const keepOverload = nextActive.length >= focusBoardUtils.MAX_FOCUS_ACTIVE_CARDS && current.overloadWarning;
        const nextBoard = {
          ...current, activeCards: nextActive, hiddenCards: nextHidden,
          overloadWarning: keepOverload, overloadMessage: keepOverload ? current.overloadMessage : '',
          updatedAt: Date.now(),
        };
        focusBoardUtils.writeFocusBoardState({ bus, from: 'builtin-tools', state: nextBoard });
        return JSON.stringify({
          ok: true, scopeId, action, activeCount: nextActive.length, hiddenCount: nextHidden.length,
        });
      }


      // 3. 规范化输入卡片列表并在 update 场景下保留既有清单绑定关系
      if (action === 'set' && !Array.isArray(input.args.cards)) {
        return JSON.stringify({ ok: false, error: 'action 为 set 时必须提供 cards 数组' });
      }
      const rawCards: unknown[] = Array.isArray(input.args.cards) ? input.args.cards : [];
      let currentForUpdate: ReturnType<typeof focusBoardUtils.readFocusBoardState> | undefined;
      if (action === 'add' || action === 'update') {
        currentForUpdate = focusBoardUtils.readFocusBoardState({ bus, from: 'builtin-tools', botId: scopeId });
      }
      let existingCard: FocusCard | undefined;
      if (action === 'update' && currentForUpdate !== undefined && targetCardId.length > 0) {
        existingCard = currentForUpdate.activeCards.find((c) => c.id === targetCardId)
          ?? currentForUpdate.hiddenCards.find((c) => c.id === targetCardId);
      }

      const parsedCards: FocusCard[] = [];
      rawCards.forEach((item, idx) => {
        const norm = focusBoardUtils.normalizeSingleFocusCard(item, 'ai');
        if (norm === undefined) return;
        if (action === 'update' && idx === 0 && targetCardId.length > 0) {
          parsedCards.push({
            ...norm, id: targetCardId, checklistItemId: norm.checklistItemId || existingCard?.checklistItemId || '',
          });
          return;
        }
        parsedCards.push(norm);
      });


      // 4. 若 checklist 插件在线，批量查询既有清单并自动绑定/建卡
      const knownItems: Array<{ readonly id: string; readonly title: string }> = [];
      const checklistOnline = bus.CallFn({
        from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline',
        args: ['checklist'], reason: '聚焦卡自动绑定工作清单前检测 checklist 插件是否在线',
      });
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
      if (checklistOnline) boundCards = parsedCards.map((card) => bindOrCreateChecklistCard(bus, card, knownItems));


      // 5. 执行 add / update 增量合入，或走 set 全轮替换并强制 5 卡上限收敛
      if ((action === 'add' || action === 'update') && currentForUpdate !== undefined) {
        if (boundCards.length === 0 || boundCards[0] === undefined) {
          return JSON.stringify({ ok: false, error: 'cards 不能为空' });
        }
        const firstCard = boundCards[0];
        const replaceId = targetCardId || firstCard.id;
        const baseActive = currentForUpdate.activeCards.filter((c) => !c.isOverflowBucket && c.id !== replaceId);
        let appendCards: FocusCard[] = [{ ...firstCard, id: replaceId }];
        if (action === 'add') appendCards = [{ ...firstCard, id: replaceId }, ...boundCards.slice(1)];
        const capped = focusBoardUtils.enforceMaxFiveFocusCards([...baseActive, ...appendCards]);
        const activeIds = new Set(capped.activeCards.map((c) => c.id));
        const nextBoard = {
          ...currentForUpdate, activeCards: capped.activeCards,
          hiddenCards: currentForUpdate.hiddenCards.filter((c) => !activeIds.has(c.id)),
          overloadWarning: capped.overloadWarning, overloadMessage: capped.overloadMessage, updatedAt: Date.now(),
        };
        focusBoardUtils.writeFocusBoardState({ bus, from: 'builtin-tools', state: nextBoard });
        const vpAfterMutate = parseViewportFromArgs(input.args, scopeId);
        if (vpAfterMutate !== undefined) focusBoardUtils.emitFocusViewportCommand(vpAfterMutate);
        return JSON.stringify({
          ok: true, scopeId, action, activeCount: nextBoard.activeCards.length,
          overloadWarning: nextBoard.overloadWarning, activeTitles: nextBoard.activeCards.map((c) => c.title),
        });
      }

      const nextState = focusBoardUtils.applyNextTurnFocus({
        bus, from: 'builtin-tools', botId: scopeId, nextCards: boundCards, turnSessionId: input.session.row.id,
      });
      const vpAfterSet = parseViewportFromArgs(input.args, scopeId);
      if (vpAfterSet !== undefined) focusBoardUtils.emitFocusViewportCommand(vpAfterSet);
      return JSON.stringify({
        ok: true, scopeId, action: 'set',
        activeCount: nextState.activeCards.length, hiddenCount: nextState.hiddenCards.length,
        overloadWarning: nextState.overloadWarning, overloadMessage: nextState.overloadMessage,
        activeTitles: nextState.activeCards.map((c) => c.title),
      });
    },
  };
}

//==========================================================
//  4. 前端全嘴控界面自控内建工具（ui_control，前后台会话通用）
//==========================================================

/** 允许 `ui_control` 切换的一级主导航页签白名单。 */
const ALLOWED_UI_NAVS = new Set(['bots', 'workspace', 'checklist', 'knowledge', 'settings']);
/** 允许 `ui_control` 切换的设置子分类白名单。 */
const ALLOWED_SETTINGS_CATS = new Set([
  'general', 'models', 'bots', 'channels', 'scheduler', 'plugins', 'storage', 'dev',
]);

/** 解析并校验 `ui_control` 参数为强类型指令载荷（同时供内建工具与 `POST /api/ui/control` 复用）。 */
export function parseUiControlPayload(
  args: Record<string, unknown>,
  config: ConfigSnapshot,
): Omit<focusBoardUtils.UiControlCommand, 'at'> {
  const str = (keys: readonly string[]): string => recordUtils.readStringField({ record: args, keys });
  const rawNav = str(['nav']).toLowerCase();
  let nav: focusBoardUtils.UiControlCommand['nav'];
  if (ALLOWED_UI_NAVS.has(rawNav)) nav = rawNav as focusBoardUtils.UiControlCommand['nav'];

  const rawCat = str(['settingsCategory', 'settings_category']).toLowerCase();
  const settingsCategory = ALLOWED_SETTINGS_CATS.has(rawCat) ? rawCat : undefined;

  let selectBotId = str(['selectBotId', 'select_bot_id', 'botId']);
  if (selectBotId.length > 0) {
    const matched = config.bots.find((b) => b.id === selectBotId || b.name === selectBotId);
    if (matched !== undefined) selectBotId = matched.id;
  }

  const rawView = str(['workspaceView', 'workspace_view', 'view']).toLowerCase();
  let workspaceView: 'chat' | 'focus' | undefined;
  if (rawView === 'chat' || rawView === 'focus') workspaceView = rawView;

  const rawTheme = str(['theme']).toLowerCase();
  let theme: 'dark-tech' | 'light' | undefined;
  if (rawTheme === 'dark-tech' || rawTheme === 'light') theme = rawTheme;

  const vp = parseViewportFromArgs(args, selectBotId || 'default');
  const openCardId = str(['openCardId', 'open_card_id']);
  const openKnowledgeId = str(['openKnowledgeId', 'open_knowledge_id']);
  const checklistSearch = str(['checklistSearch', 'checklist_search']);
  const checklistItemId = str(['checklistItemId', 'checklist_item_id']);
  const knowledgeSearch = str(['knowledgeSearch', 'knowledge_search']);
  const knowledgeDocId = str(['knowledgeDocId', 'knowledge_doc_id']);
  const openSessionTraceId = str(['openSessionTraceId', 'open_session_trace_id']);

  return {
    ...(nav !== undefined ? { nav } : {}),
    ...(settingsCategory !== undefined ? { settingsCategory } : {}),
    ...(selectBotId.length > 0 ? { selectBotId } : {}),
    ...(workspaceView !== undefined ? { workspaceView } : {}),
    ...(typeof args.dockCollapsed === 'boolean' ? { dockCollapsed: args.dockCollapsed } : {}),
    ...(typeof args.sidebarCollapsed === 'boolean' ? { sidebarCollapsed: args.sidebarCollapsed } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(vp?.zoom !== undefined ? { zoom: vp.zoom } : {}),
    ...(vp?.zoomAction !== undefined ? { zoomAction: vp.zoomAction } : {}),
    ...(vp?.centerCardId !== undefined ? { centerCardId: vp.centerCardId } : {}),
    ...(vp?.centerTitle !== undefined ? { centerTitle: vp.centerTitle } : {}),
    ...(openCardId.length > 0 ? { openCardId } : {}),
    ...(openKnowledgeId.length > 0 ? { openKnowledgeId } : {}),
    ...(checklistSearch.length > 0 ? { checklistSearch } : {}),
    ...(checklistItemId.length > 0 ? { checklistItemId } : {}),
    ...(knowledgeSearch.length > 0 ? { knowledgeSearch } : {}),
    ...(knowledgeDocId.length > 0 ? { knowledgeDocId } : {}),
    ...(openSessionTraceId.length > 0 ? { openSessionTraceId } : {}),
  };
}

/**
 * 构造前后台通用前端界面自控工具 `ui_control`（仅主人会话可用，零轮询 SSE 实时驱动前端全界面变化）。
 * 调用方：`builtin-tools/Index.ts`。
 */
export function buildUiControlToolSpec(deps: { readonly bus: Bus }): ToolSpec {
  const { bus } = deps;
  return {
    name: 'ui_control', owner: 'builtin-tools', requiredParams: [], sessionKinds: ALL_SESSION_KINDS,
    description: [
      '操控玄圭 AI 前端界面（前台与后台会话均可用，仅主人有效）：一键切换主导航页签（机器人/工作区/清单/知识库/设置）、',
      '切换机器人或飞书子群、切换对话/聚焦画布、收起或展开侧栏与对话栏、缩放居中画布卡片、展开详情抽屉、筛选清单或知识库及切换主题。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        nav: {
          type: 'string', enum: ['bots', 'workspace', 'checklist', 'knowledge', 'settings'],
          description: '一级导航页签',
        },
        settingsCategory: {
          type: 'string', enum: ['general', 'models', 'bots', 'channels', 'scheduler', 'plugins', 'storage', 'dev'],
          description: '打开设置时的具体子分类',
        },
        selectBotId: { type: 'string', description: '切换激活的机器人/好友/子群 ID 或显示名' },
        workspaceView: { type: 'string', enum: ['chat', 'focus'], description: '对话态 chat 或聚焦画布态 focus' },
        dockCollapsed: { type: 'boolean', description: '收起或展开聚焦画布左侧对话栏' },
        sidebarCollapsed: { type: 'boolean', description: '收起或展开最左侧机器人列表栏' },
        theme: { type: 'string', enum: ['dark-tech', 'light'], description: '深色或护眼浅绿主题' },
        zoom: { type: 'number', description: '画布缩放倍率（0.45~1.6）' },
        zoomAction: { type: 'string', enum: ['in', 'out', 'fit', 'reset'], description: '相对缩放或全景居中' },
        centerCardId: { type: 'string', description: '画布居中聚焦卡片 ID' },
        centerTitle: { type: 'string', description: '画布按标题居中聚焦卡片' },
        openCardId: { type: 'string', description: '在画布右侧抽屉打开指定卡片 ID' },
        openKnowledgeId: { type: 'string', description: '打开指定关联知识节点 ID' },
        checklistSearch: { type: 'string', description: '工作清单关键词筛选' },
        checklistItemId: { type: 'string', description: '定位到指定工作清单条目 ID' },
        knowledgeSearch: { type: 'string', description: '知识库关键词筛选' },
        knowledgeDocId: { type: 'string', description: '在知识库打开指定文档 ID' },
        openSessionTraceId: { type: 'string', description: '在工作区打开指定 20 位会话执行轨迹' },
      },
    },
    async run(input) {
      assertNotExternalCustomerTool(input.session, 'ui_control');
      const domain = resolveSessionMemoryDomain(bus, input.session);
      if (domain.isNonOwner) throw new Error('权限拦截：仅主人会话允许调用 ui_control 操控前端界面');
      const cmd = parseUiControlPayload(input.args, domain.config);
      if (Object.keys(cmd).length === 0) {
        return JSON.stringify({ ok: false, error: '至少提供一个前端操控参数（如 nav / selectBotId / workspaceView / zoom 等）' });
      }
      const emitted = focusBoardUtils.emitUiControlCommand(cmd);
      const hasVp = cmd.zoom !== undefined || cmd.zoomAction !== undefined
        || cmd.centerCardId !== undefined || cmd.centerTitle !== undefined;
      if (hasVp) {
        focusBoardUtils.emitFocusViewportCommand({
          scopeId: cmd.selectBotId || domain.botId,
          zoom: cmd.zoom, zoomAction: cmd.zoomAction,
          centerCardId: cmd.centerCardId, centerTitle: cmd.centerTitle,
        });
      }
      return JSON.stringify({ ok: true, command: emitted });
    },
  };
}
