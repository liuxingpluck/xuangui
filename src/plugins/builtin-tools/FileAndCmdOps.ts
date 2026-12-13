/**
 * 积木 AI 内建文件与受控 CLI 命令执行工具引擎（归属 `plugins/builtin-tools`）：
 * 1. 负责会话工作区路径沙箱守卫、6 项受路径写锁保护的纯文本文件工具（列/读/搜/写/改/删）；
 * 2. 提供桌面壳任务栏闪烁提醒、CLI 命令审核卡片状态机（`CommandApprovalStore`）与 `run_command` 子进程执行；
 * 3. 核心导出：`解析会话工作区根目录`、`解析工作区安全路径`、`触发桌面任务栏闪烁`、`CommandApprovalStore`、
 *    `执行列出目录`、`执行读取文件`、`执行搜索文件`、`执行写入文件`、`执行编辑文件`、`执行删除文件`、`执行命令`。
 * 上游调用方：`builtin-tools/Index.ts`、`builtin-tools/CompanionOps.ts`、`scripts/checks/ToolsAndTraceProbes.ts`；
 * 下游依赖：`utils/PathGuard.ts`、`utils/RecordUtils.ts`。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Bus } from '../../Bus.ts';
import type {
  DecideApprovalInput,
  DecideApprovalResponse,
  ListPendingApprovalsInput,
  SessionInstance,
  ToolApprovalDecisionResult,
  ToolApprovalItem,
} from '../../types/Types.ts';
import * as boardRoomUtils from '../../utils/BoardAndRoomUtils.ts';
import * as docTextUtils from '../../utils/DocTextUtils.ts';
import * as pathGuard from '../../utils/PathGuard.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';

/** 单文件读写大小上限（1MB，防止大文件撑爆内存与模型上下文）。 */
const MAX_FILE_BYTES = 1024 * 1024;
/** `search_files` 单次返回的最大命中行数。 */
const MAX_SEARCH_HITS = 200;
/** `search_files` 最多遍历的目录/文件条目预算，避免大仓库卡死。 */
const MAX_SEARCH_ENTRIES = 3000;
/** `list_dir` 最多展示的子项条数。 */
const MAX_DIR_ENTRIES = 500;
/** `list_dir` 最多扫描的目录项预算。 */
const MAX_DIR_SCAN_ENTRIES = 3000;
/** `search_files` 每处理多少条目主动让出一次事件循环（防阻塞心跳与 HTTP）。 */
const SEARCH_YIELD_EVERY = 64;
/** 触发桌面壳任务栏闪烁提醒的本地请求超时毫秒数。 */
const SHELL_ATTENTION_TIMEOUT_MS = 1_500;
/** CLI 审核卡片默认等待用户确认的超时时间（10 分钟）。 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1_000;
/** `run_command` 默认执行超时（30 秒）。 */
const DEFAULT_CMD_TIMEOUT_MS = 30_000;
/** `run_command` 允许配置的最大执行超时（120 秒）。 */
const MAX_CMD_TIMEOUT_MS = 120_000;
/** 命令标准输出/标准错误各自保留的最大字符数。 */
const MAX_OUTPUT_CHARS = 16_384;

/** 任何模式下均强制硬拦截的毁灭性高危系统破坏命令正则清单。 */
const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(\/|\*|~|\$home|\.\.)(\s|$)/iu,
  /\b(format|diskpart|bcdedit|cipher\s+\/w|mkfs(?:\.[a-z0-9]+)?|fdisk|parted)\b/iu,
  /\b(shutdown|restart-computer|stop-computer|reboot|poweroff|halt)\b/iu,
  /\breg\s+(delete|add)\s+hk(lm|cr|u)\b/iu,
  /\b(del|erase|rmdir|rd)\s+.*(\/[sqf]|c:\\|d:\\|f:\\)/iu,
  /\bremove-item\b.*-recurse.*\b([a-z]:\\|\/)\s*$/iu,
  /\bdd\s+if=/iu,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/u,
];

/** 工作区文件操作统一入参对象。 */
export interface FileOpInput {
  readonly bus: Bus;                         /** 总线门面实例 */
  readonly session: SessionInstance;         /** 当前所属会话实例 */
  readonly args: Record<string, unknown>;    /** 结构化工具调用参数 */
  readonly signal?: AbortSignal;             /** 可选会话中止信号 */
}

/** 校验通过的真实工作区路径描述符。 */
export interface SafeWorkspacePathResult {
  readonly workspaceName: string;          /** 工作区名称 */
  readonly realRoot: string;               /** 工作区真实根路径 */
  readonly resolvedPath: string;           /** 目标真实绝对路径 */
  readonly relPath: string;                /** 规范化正斜杠相对路径 */
}

/** 按归一化小写真实路径串行化改写操作的队列尾部表。 */
const pathWriteLockTails = new Map<string, Promise<void>>();

//==========================================================
//  1. 会话工作区路径解析守卫
//==========================================================

/**
 * 解析当前会话绑定的工作区根目录真实磁盘路径（`<channels>/ws_<workspace>`）。
 * 安全边界：拒绝多层路径段与目录穿越，自动创建工作区目录并返回 `realpathSync.native` 规范根路径。
 */
export function 解析会话工作区根目录(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly session: SessionInstance;       /** 当前会话实例 */
}): { readonly workspaceName: string; readonly realRoot: string } {
  // 1. 校验会话工作区名仅为单一合法目录段
  const workspaceName = input.session.getWorkspaceId() || 'default';
  const wsSegments = pathGuard.校验相对路径段({ rawPath: workspaceName, allowRoot: false });
  if (wsSegments.length !== 1 || wsSegments[0] === undefined) throw new Error(`非法工作区名称：${workspaceName}`);
  const safeWsName = wsSegments[0];


  // 2. 在 channels 真实根下拼装 ws_<name> 并二次校验未越界
  const channelsDir = input.bus.CallFn({
    from: 'builtin-tools', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '内建文件工具获取渠道统一根目录路径',
  });
  const realChannelsRoot = fs.realpathSync.native(channelsDir);
  const wsCandidate = path.resolve(realChannelsRoot, `ws_${safeWsName}`);
  if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: wsCandidate, allowRoot: false })) {
    throw new Error(`工作区目录越界：${safeWsName}`);
  }
  fs.mkdirSync(wsCandidate, { recursive: true });
  return { workspaceName: safeWsName, realRoot: fs.realpathSync.native(wsCandidate) };
}

/**
 * 解析并校验工作区内部安全路径：防 `..` 逃逸、防符号链接越界并拦截敏感密钥文件。
 * 调用方：本文件 6 大文件工具及 `执行命令`（校验 `cwd`）。
 */
export function 解析工作区安全路径(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly session: SessionInstance;       /** 当前会话实例 */
  readonly rawPath: string;                /** 原始相对路径 */
  readonly allowRoot?: boolean;            /** 是否允许工作区根目录 */
  readonly checkSensitive?: boolean;       /** 是否校验敏感文件名 */
}): SafeWorkspacePathResult {
  // 1. 解析工作区根目录并拆分规范相对路径段
  const ws = 解析会话工作区根目录({ bus: input.bus, session: input.session });
  const segments = pathGuard.校验相对路径段({ rawPath: input.rawPath, allowRoot: input.allowRoot === true });
  if (segments.length === 0) {
    return { workspaceName: ws.workspaceName, realRoot: ws.realRoot, resolvedPath: ws.realRoot, relPath: '.' };
  }


  // 2. 拦截敏感文件名与词法路径越界
  const relPath = segments.join('/');
  if (input.checkSensitive !== false && segments.some((seg) => pathGuard.是否敏感文件名({ fileName: seg }))) {
    throw new Error(`禁止读写敏感文件：${relPath}`);
  }
  const resolvedPath = path.resolve(ws.realRoot, ...segments);
  if (!pathGuard.严格位于目录内({ rootPath: ws.realRoot, targetPath: resolvedPath, allowRoot: false })) {
    throw new Error(`路径越界拦截：${relPath}`);
  }


  // 3. 若目标已存在，通过真实磁盘路径复核符号链接未逃逸工作区
  if (fs.existsSync(resolvedPath)) {
    const realTarget = fs.realpathSync.native(resolvedPath);
    if (!pathGuard.严格位于目录内({ rootPath: ws.realRoot, targetPath: realTarget, allowRoot: false })) {
      throw new Error(`符号链接逃逸拦截：${relPath}`);
    }
  }
  return { workspaceName: ws.workspaceName, realRoot: ws.realRoot, resolvedPath, relPath };
}

//==========================================================
//  2. 工作区 6 大文件操作
//==========================================================

/** 检查中止信号，已中止时立即抛出中文中断异常。 */
function assertNotAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal !== undefined && signal.aborted) throw new Error(message);
}

/**
 * 在同一路径写锁内串行执行异步改写任务，杜绝多并发工作会话同时写改同一文件导致丢更新。
 * 设计意图：沿父目录向上寻找最近存在的真实节点拼出规范小写锁键，兼容尚未创建的新文件路径。
 */
async function runWithPathLock<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  // 1. 沿父目录回溯求取归一化真实路径锁键
  let cursor = path.resolve(filePath);
  const pending: string[] = [];
  let lockKey = cursor.toLowerCase();
  while (cursor.length > 0) {
    try {
      const realBase = fs.realpathSync.native(cursor);
      lockKey = path.join(realBase, ...pending.reverse()).toLowerCase();
      break;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) { lockKey = path.resolve(filePath).toLowerCase(); break; }
      pending.push(path.basename(cursor));
      cursor = parent;
    }
  }


  // 2. 挂入链式 Promise 写锁队列并在 finally 中释放且回收尾部引用
  const previousTail = pathWriteLockTails.get(lockKey) ?? Promise.resolve();
  let releaseLock = (): void => undefined;
  const currentTail = new Promise<void>((resolve) => { releaseLock = () => { resolve(); }; });
  pathWriteLockTails.set(lockKey, currentTail);
  await previousTail;
  try {
    return await task();
  } finally {
    releaseLock();
    if (pathWriteLockTails.get(lockKey) === currentTail) pathWriteLockTails.delete(lockKey);
  }
}

/** 读取必填非空字符串参数。 */
function readRequiredText(args: Record<string, unknown>, key: string, trim = true): string {
  const raw = args[key];
  if (typeof raw !== 'string') throw new Error(`参数 ${key} 必须为字符串`);
  const val = trim ? raw.trim() : raw;
  if (val.length === 0) throw new Error(`参数 ${key} 不能为空`);
  return val;
}

/** 解析可选正整数行号参数。 */
function parseOptionalPosInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`参数 ${name} 必须为正整数`);
  }
  return value;
}

/** 按 UTF-8（文本附件兼容 GB18030）读取纯文本，或对 Office/PDF 文档零脚本提取纯文本正文。 */
function readTextOrExtractedDoc(filePath: string, relPath: string, d3RuntimeRoot?: string): string {
  const stat = pathGuard.安全读取链接状态({ targetPath: filePath });
  if (stat === undefined) throw new Error(`文件不存在：${relPath}`);
  if (stat.isSymbolicLink()) throw new Error(`禁止访问符号链接：${relPath}`);
  if (!stat.isFile()) throw new Error(`目标不是普通文件：${relPath}`);
  if (docTextUtils.isOfficeOrPdfFileName(filePath)) {
    if (stat.size > docTextUtils.MAX_DOC_RAW_BYTES) throw new Error(`文档超过 20MB 读取上限：${relPath}`);
    const extracted = docTextUtils.extractDocTextFromFile({
      filePath, fileName: path.basename(filePath), d3RuntimeRoot,
    });
    if (extracted === undefined) {
      throw new Error(`无法从文档中提取可读文本（可能是纯扫描图片或加密文档）：${relPath}`);
    }
    return extracted.text;
  }
  if (stat.size > MAX_FILE_BYTES) throw new Error(`文件超过 1MB 读取上限：${relPath}`);
  const bytes = fs.readFileSync(filePath);
  if (bytes.includes(0)) throw new Error(`拒绝读取二进制文件：${relPath}`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const ext = path.extname(filePath).toLowerCase();
    if (['.txt', '.csv', '.tsv', '.md', '.log'].includes(ext)) {
      return new TextDecoder('gb18030', { fatal: false }).decode(bytes);
    }
    throw new Error(`拒绝读取非 UTF-8 二进制文件：${relPath}`);
  }
}

/** 仅供 `read_file` 使用的安全路径解析：支持工作区路径与本会话专属 `channels/<ch>/YYYY-MM-DD/attachments/<file>` 只读访问。 */
function resolveReadableTargetPath(input: FileOpInput): SafeWorkspacePathResult {
  const rawPath = readRequiredText(input.args, 'path', false);
  const segments = pathGuard.校验相对路径段({ rawPath, allowRoot: false });
  if (segments[0] !== 'channels') return resolveToolPath(input, false);
  const relPath = segments.join('/');
  if (
    segments.length !== 5
    || !/^\d{4}-\d{2}-\d{2}$/u.test(segments[2] ?? '')
    || segments[3] !== 'attachments'
  ) {
    throw new Error(`路径越界拦截：仅允许读取渠道附件目录 ${relPath}`);
  }
  if (segments.some((seg) => pathGuard.是否敏感文件名({ fileName: seg }))) {
    throw new Error(`禁止读写敏感文件：${relPath}`);
  }
  const ws = 解析会话工作区根目录({ bus: input.bus, session: input.session });
  const rawBotId = recordUtils.readNonEmptyText({
    value: input.session.读取扩展数据('botId') ?? input.session.row.currentBotId,
    fallback: 'default',
  });
  const config = input.bus.ReadVal({
    from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '按三层权限计算当前会话可读的子机器人渠道附件范围',
  });
  const isMaster = !boardRoomUtils.isNonMasterSession({ config, session: input.session, botId: rawBotId });
  const extraChildBotIds = boardRoomUtils.listAccessibleSubBotIds({ config, botId: rawBotId, isMaster });
  const allowedDirs = docTextUtils.buildAllowedChannelDirs({
    botId: rawBotId, workspace: ws.workspaceName, extraChildBotIds,
  });
  const channelDir = segments[1] ?? '';
  if (!allowedDirs.has(channelDir)) {
    throw new Error(`路径越界拦截：禁止跨机器人读取渠道附件 ${relPath}`);
  }
  const channelsDir = input.bus.CallFn({
    from: 'builtin-tools', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'],
    reason: 'read_file 只读定位本会话专属渠道附件目录',
  });
  const realChannelsRoot = fs.realpathSync.native(channelsDir);
  const resolvedPath = path.resolve(realChannelsRoot, ...segments.slice(1));
  if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: resolvedPath, allowRoot: false })) {
    throw new Error(`路径越界拦截：${relPath}`);
  }
  if (fs.existsSync(resolvedPath)) {
    const realTarget = fs.realpathSync.native(resolvedPath);
    if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: realTarget, allowRoot: false })) {
      throw new Error(`符号链接逃逸拦截：${relPath}`);
    }
  }
  return { workspaceName: ws.workspaceName, realRoot: realChannelsRoot, resolvedPath, relPath };
}

/**
 * 同目录临时文件原子写入（<= 1MB，拒绝覆写符号链接或目录并复核父目录未逃逸）。
 * 安全意图：先写临时文件再 `rename` 覆盖，异常时尽最大努力清理残留临时文件。
 */
async function writeFileAtomic(filePath: string, relPath: string, realRoot: string, content: string): Promise<number> {
  // 1. 校验体积上限与目标既有节点类型
  const byteSize = Buffer.byteLength(content, 'utf8');
  if (byteSize > MAX_FILE_BYTES) throw new Error(`写入内容超过 1MB 上限（当前 ${String(byteSize)} 字节）`);
  const existing = pathGuard.安全读取链接状态({ targetPath: filePath });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) throw new Error(`禁止覆写符号链接：${relPath}`);
    if (existing.isDirectory()) throw new Error(`目标路径是目录，无法按文件写入：${relPath}`);
  }


  // 2. 创建父目录并复核真实父目录未逃逸工作区根目录
  const parentDir = path.dirname(filePath);
  fs.mkdirSync(parentDir, { recursive: true });
  const realParent = fs.realpathSync.native(parentDir);
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realParent, allowRoot: true })) {
    throw new Error(`写入父目录越界拦截：${relPath}`);
  }


  // 3. 写入同目录临时文件后原子重命名覆盖目标路径
  const tempName = `${pathGuard.TEMP_FILE_PREFIX}${recordUtils.generateId20()}-${String(process.pid)}`;
  const tempPath = path.join(realParent, tempName);
  try {
    await globalThis.Bun.write(tempPath, content);
    await fs.promises.rename(tempPath, filePath);
    return byteSize;
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch { /* 清理临时文件失败不影响原错误 */ }
    throw err;
  }
}

/** 校验并切入工作区安全目标路径。 */
function resolveToolPath(input: FileOpInput, allowRoot: boolean): SafeWorkspacePathResult {
  let rawPath = '.';
  if (!allowRoot) rawPath = readRequiredText(input.args, 'path', false);
  else if (typeof input.args.path === 'string' && input.args.path.length > 0) rawPath = input.args.path;
  return 解析工作区安全路径({
    bus: input.bus, session: input.session, rawPath, allowRoot, checkSensitive: true,
  });
}

/**
 * 流式列出工作区内指定目录的直接子目录与文件（自动隐藏符号链接、临时文件与敏感密钥文件）。
 * 触发入口：内建工具 `list_dir`。
 */
export async function 执行列出目录(input: FileOpInput): Promise<string> {
  // 1. 校验会话中止态与目标目录合法性
  assertNotAborted(input.signal, '列目录操作已随会话停止而中止');
  const guard = resolveToolPath(input, true);
  const dirStat = pathGuard.安全读取链接状态({ targetPath: guard.resolvedPath });
  if (dirStat === undefined) throw new Error(`目录不存在：${guard.relPath}`);
  if (!dirStat.isDirectory()) throw new Error(`目标不是目录：${guard.relPath}`);


  // 2. 流式扫描目录项并分别归类目录行与文件行（受 3000 项扫描预算限制）
  const dirLines: string[] = [];
  const fileLines: string[] = [];
  const dir = await fs.promises.opendir(guard.resolvedPath);
  let scannedCount = 0;
  let scanTruncated = false;
  try {
    for await (const entry of dir) {
      assertNotAborted(input.signal, '列目录操作已随会话停止而中止');
      if (scannedCount >= MAX_DIR_SCAN_ENTRIES) { scanTruncated = true; break; }
      scannedCount += 1;
      if (entry.isSymbolicLink() || entry.name.toLowerCase().startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
      if (pathGuard.是否敏感文件名({ fileName: entry.name })) continue;
      if (entry.isDirectory()) { dirLines.push(`[DIR]  ${entry.name}/`); continue; }
      if (!entry.isFile()) continue;
      const itemStat = pathGuard.安全读取链接状态({ targetPath: path.join(guard.resolvedPath, entry.name) });
      fileLines.push(`[FILE] ${entry.name} (${String(itemStat?.size ?? 0)} B)`);
    }
  } finally {
    try { await dir.close(); } catch { /* 忽略已自动关闭的目录句柄 */ }
  }


  // 3. 目录优先排序并按 500 项上限截断格式化输出
  dirLines.sort();
  fileLines.sort();
  const combined = [...dirLines, ...fileLines];
  if (combined.length === 0) return `工作区目录 ${guard.relPath} 为空目录。`;
  const lines = [`工作区(${guard.workspaceName}) ${guard.relPath}（共 ${String(combined.length)} 项）：`];
  lines.push(...combined.slice(0, MAX_DIR_ENTRIES));
  if (combined.length > MAX_DIR_ENTRIES || scanTruncated) {
    lines.push(`…（已截断，仅展示前 ${String(Math.min(combined.length, MAX_DIR_ENTRIES))} 项）`);
  }
  return lines.join('\n');
}

/**
 * 读取工作区或本会话专属渠道附件内容（自动提取 `.docx`/`.pdf`/`.xlsx`/`.pptx` 与纯文本，支持行号切片）。
 * 触发入口：内建工具 `read_file`。
 */
export function 执行读取文件(input: FileOpInput): string {
  // 1. 校验路径与可选行号区间合法性
  assertNotAborted(input.signal, '读取操作已随会话停止而中止');
  const guard = resolveReadableTargetPath(input);
  const startLine = parseOptionalPosInt(input.args.startLine, 'startLine');
  const endLine = parseOptionalPosInt(input.args.endLine, 'endLine');
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new Error('startLine 不能大于 endLine');
  }


  // 2. 读取纯文本或提取文档正文并按行号切片带行号前缀返回
  const d3RuntimeRoot = input.bus.CallFn({
    from: 'builtin-tools', plugin: 'resources', fn: 'getRuntimeDir', args: ['d3runtime'],
    reason: 'read_file 定位 d3runtime 目录以按需启用 MinerU 增强解析',
  });
  const text = readTextOrExtractedDoc(guard.resolvedPath, guard.relPath, d3RuntimeRoot);
  if (text.length === 0) return `文件 ${guard.relPath}（空文件，0 字节）`;
  const allLines = text.split(/\r?\n/u);
  const fromLine = startLine ?? 1;
  const toLine = endLine !== undefined ? Math.min(endLine, allLines.length) : allLines.length;
  if (fromLine > allLines.length) return `文件 ${guard.relPath} 共 ${String(allLines.length)} 行，起始行超出。`;
  const out = [`文件：${guard.relPath}（第 ${String(fromLine)}-${String(toLine)} 行，共 ${String(allLines.length)} 行）`];
  for (let idx = fromLine - 1; idx < toLine; idx += 1) out.push(`${String(idx + 1)}: ${allLines[idx] ?? ''}`);
  return out.join('\n');
}

/**
 * 在工作区内执行纯字面量文本检索（免疫 ReDoS，受 3000 项遍历预算与 200 条命中上限约束）。
 * 触发入口：内建工具 `search_files`。
 */
export async function 执行搜索文件(input: FileOpInput): Promise<string> {
  // 1. 校验关键词与搜索起点，初始化栈式遍历队列与去重集合
  assertNotAborted(input.signal, '检索已随会话停止而中止');
  const query = readRequiredText(input.args, 'query', false);
  const guard = resolveToolPath(input, true);
  const hits: string[] = [];
  const queue = [guard.resolvedPath];
  const visitedDirs = new Set<string>();
  let visitedEntries = 0;
  let budgetHit = false;


  // 2. 深度优先遍历目录树并按字面量逐行匹配纯文本文件（周期让出事件循环）
  while (queue.length > 0 && hits.length < MAX_SEARCH_HITS) {
    assertNotAborted(input.signal, '检索已随会话停止而中止');
    if (visitedEntries >= MAX_SEARCH_ENTRIES) { budgetHit = true; break; }
    visitedEntries += 1;
    if (visitedEntries % SEARCH_YIELD_EVERY === 0) {
      await new Promise<void>((resolve) => { setImmediate(() => { resolve(); }); });
    }
    const curPath = queue.pop();
    if (curPath === undefined) continue;
    const stat = pathGuard.安全读取链接状态({ targetPath: curPath });
    if (stat === undefined || stat.isSymbolicLink()) continue;

    if (stat.isDirectory()) {
      const realDir = fs.realpathSync.native(curPath);
      if (!pathGuard.严格位于目录内({ rootPath: guard.realRoot, targetPath: realDir, allowRoot: true })) continue;
      const dirKey = realDir.toLowerCase();
      if (visitedDirs.has(dirKey)) continue;
      visitedDirs.add(dirKey);
      const entries = await fs.promises.readdir(curPath, { withFileTypes: true });
      entries.sort((a, b) => b.name.localeCompare(a.name));
      const validEntries = entries.filter((entry) => {
        const lowerName = entry.name.toLowerCase();
        if (entry.isSymbolicLink() || lowerName.startsWith(pathGuard.TEMP_FILE_PREFIX)) return false;
        return !pathGuard.SKIP_DIR_NAMES.has(lowerName) && !pathGuard.是否敏感文件名({ fileName: entry.name });
      });
      for (const entry of validEntries) queue.push(path.join(curPath, entry.name));
      continue;
    }

    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    const relFile = path.relative(guard.realRoot, curPath).split(path.sep).join('/');
    let loadedText: string;
    try { loadedText = readTextOrExtractedDoc(curPath, relFile); } catch { continue; }
    const lines = loadedText.split(/\r?\n/u);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const curLine = lines[idx] ?? '';
      if (!curLine.includes(query)) continue;
      hits.push(`${relFile}:${String(idx + 1)}: ${curLine.trim().slice(0, 180)}`);
      if (hits.length >= MAX_SEARCH_HITS) break;
    }
  }


  // 3. 汇总命中结果并附带上限/预算截断提示
  if (hits.length === 0) {
    if (budgetHit) {
      return `在 ${guard.relPath} 中未找到匹配 "${query}" 的内容（已达 ${String(MAX_SEARCH_ENTRIES)} 项遍历预算上限，请缩小 path 范围）。`;
    }
    return `在 ${guard.relPath} 中未找到匹配 "${query}" 的内容。`;
  }
  const out = [`匹配 "${query}" 共 ${String(hits.length)} 处：`, ...hits];
  if (hits.length >= MAX_SEARCH_HITS) out.push(`…（命中已达 ${String(MAX_SEARCH_HITS)} 条上限）`);
  if (budgetHit) out.push(`…（已达 ${String(MAX_SEARCH_ENTRIES)} 项遍历预算上限，请缩小 path 范围）`);
  return out.join('\n');
}

/**
 * 原子写入工作区纯文本文件（受路径级串行写锁保护）。
 * 触发入口：内建工具 `write_file`。
 */
export async function 执行写入文件(input: FileOpInput): Promise<string> {
  assertNotAborted(input.signal, '写入操作已随会话停止而中止');
  const guard = resolveToolPath(input, false);
  if (typeof input.args.content !== 'string') throw new Error('参数 content 必须为字符串');
  const content = input.args.content;
  const bytes = await runWithPathLock(guard.resolvedPath, () => (
    writeFileAtomic(guard.resolvedPath, guard.relPath, guard.realRoot, content)
  ));
  return `已写入文件：${guard.relPath}（${String(bytes)} 字节）`;
}

/**
 * 精确替换工作区纯文本文件中的唯一匹配片段（防止模糊替换破坏代码）。
 * 触发入口：内建工具 `edit_file`。
 */
export async function 执行编辑文件(input: FileOpInput): Promise<string> {
  assertNotAborted(input.signal, '编辑操作已随会话停止而中止');
  const guard = resolveToolPath(input, false);
  const oldText = readRequiredText(input.args, 'oldText', false);
  if (typeof input.args.newText !== 'string') throw new Error('参数 newText 必须为字符串');
  const newText = input.args.newText;
  return runWithPathLock(guard.resolvedPath, async () => {
    if (docTextUtils.isOfficeOrPdfFileName(guard.resolvedPath)) {
      throw new Error(`edit_file 仅支持纯文本文件，不支持直接覆写文档容器：${guard.relPath}`);
    }
    const text = readTextOrExtractedDoc(guard.resolvedPath, guard.relPath);
    const firstIdx = text.indexOf(oldText);
    if (firstIdx === -1) throw new Error(`未在 ${guard.relPath} 中找到待替换文本（oldText）`);
    if (text.indexOf(oldText, firstIdx + oldText.length) !== -1) {
      throw new Error(`${guard.relPath} 存在多处匹配，请扩大上下文`);
    }
    const nextText = `${text.slice(0, firstIdx)}${newText}${text.slice(firstIdx + oldText.length)}`;
    await writeFileAtomic(guard.resolvedPath, guard.relPath, guard.realRoot, nextText);
    return `已精确修改文件：${guard.relPath}`;
  });
}

/**
 * 删除工作区内的普通文件（拒绝删除根目录、目录或符号链接，仅 `work` 会话可见）。
 * 触发入口：内建工具 `delete_file`。
 */
export async function 执行删除文件(input: FileOpInput): Promise<string> {
  assertNotAborted(input.signal, '删除操作已随会话停止而中止');
  const guard = resolveToolPath(input, false);
  return runWithPathLock(guard.resolvedPath, async () => {
    const stat = pathGuard.安全读取链接状态({ targetPath: guard.resolvedPath });
    if (stat === undefined) throw new Error(`文件不存在：${guard.relPath}`);
    if (stat.isSymbolicLink()) throw new Error(`拒绝删除符号链接：${guard.relPath}`);
    if (stat.isDirectory()) throw new Error(`delete_file 仅支持删除普通文件，不支持删除目录：${guard.relPath}`);
    await fs.promises.unlink(guard.resolvedPath);
    return `已删除文件：${guard.relPath}`;
  });
}

//==========================================================
//  3. 桌面壳任务栏闪烁与 CLI 命令审核执行
//==========================================================

/**
 * 尽最大努力触发桌面壳任务栏窗口闪烁提醒（无桌面壳或离线时静默返回 `false`）。
 * 调用方：`CommandApprovalStore.requestApproval`（弹出审核卡片时）、`CompanionOps.ts`（主动陪伴推送时）。
 */
export async function 触发桌面任务栏闪烁(input: {
  readonly bus: Bus;                       /** 总线门面 */
  readonly fromModule: string;             /** 调用来源模块名 */
}): Promise<boolean> {
  // 1. 解析桌面壳本地控制端口（环境变量优先，回退至配置 ports.shell）
  const config = input.bus.ReadVal({
    from: input.fromModule, plugin: 'resources', key: 'config', reason: '读取桌面壳 ports.shell 控制口以触发任务栏闪烁提醒',
  });
  let shellPort = 0;
  const envPort = Number(process.env.JIMUBOTS_SHELL_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65_535) shellPort = envPort;
  if (shellPort === 0 && recordUtils.isPlainObject(config.raw)) {
    const cfgPort = Number(recordUtils.toPlainObject(config.raw.ports).shell);
    if (Number.isInteger(cfgPort) && cfgPort > 0 && cfgPort <= 65_535) shellPort = cfgPort;
  }
  if (shellPort === 0) return false;


  // 2. 向本机桌面壳发送带短超时的 attention 通知
  const ac = new AbortController();
  const timerId = setTimeout(() => ac.abort(), SHELL_ATTENTION_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${String(shellPort)}/shell/attention`, {
      method: 'POST', signal: ac.signal,
    });
    if (!res.ok) return false;
    const rawJson: unknown = await res.json().catch(() => ({}));
    return recordUtils.toPlainObject(rawJson).flashed === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timerId);
  }
}

/** 内置工具 CLI 命令审核卡片内存存储与挂起唤醒调度器。 */
export class CommandApprovalStore {
  /** 总线门面，用于在挂起审核时触发桌面任务栏闪烁提醒。 */
  private readonly bus: Bus;
  /** 当前等待用户拍板的审核卡片映射表（approvalId -> 卡片与唤醒句柄）。 */
  private readonly pending = new Map<string, {
    readonly item: ToolApprovalItem;                                    /** 审核卡片只读快照 */
    readonly settle: (decision: ToolApprovalDecisionResult) => void;    /** 唤醒回调 */
  }>();
  /** 已点击「本会话全部自动放行」的会话 ID 集合。 */
  private readonly autoApprovedSessions = new Set<string>();

  /** 构造命令审核状态机。 */
  constructor(deps: { readonly bus: Bus }) {
    this.bus = deps.bus;
  }

  /** 判断指定会话是否已切换为本会话自动放行模式。 */
  isSessionAutoApproved(sessionId: string): boolean {
    return this.autoApprovedSessions.has(sessionId);
  }

  /**
   * 登记一条新的 CLI 命令审核卡片并挂起等待用户拍板（支持超时自动拒绝与会话中止级联取消）。
   * 调用方：`执行命令`（在非自动放行模式下拦截等待用户确认）。
   */
  requestApproval(input: {
    readonly sessionId: string;            /** 会话 ID */
    readonly botId: string;                /** 机器人 ID */
    readonly toolName: string;             /** 工具名 */
    readonly command: string;              /** 命令正文 */
    readonly cwd: string;                  /** 相对工作目录 */
    readonly reason: string;               /** 申请理由 */
    readonly signal: AbortSignal;          /** 会话中止信号 */
    readonly timeoutMs?: number;           /** 可选超时毫秒数 */
  }): Promise<ToolApprovalDecisionResult> {
    // 1. 快速检查中止态或本会话自动放行白名单
    if (input.signal.aborted) return Promise.resolve({ approved: false, decision: 'deny', note: '会话已中止' });
    if (this.autoApprovedSessions.has(input.sessionId)) {
      return Promise.resolve({ approved: true, decision: 'approve_all', note: '本会话已开启自动放行' });
    }


    // 2. 构造审核卡片快照、计算超时并异步闪烁桌面任务栏提醒用户
    const id = recordUtils.generateId20();
    const item: ToolApprovalItem = {
      id, sessionId: input.sessionId, botId: input.botId, toolName: input.toolName,
      command: input.command, cwd: input.cwd, reason: input.reason, status: 'pending', createdAt: Date.now(),
    };
    let waitMs = DEFAULT_APPROVAL_TIMEOUT_MS;
    if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
      waitMs = Math.floor(input.timeoutMs);
    }
    void 触发桌面任务栏闪烁({ bus: this.bus, fromModule: 'builtin-tools' });


    // 3. 挂起 Promise 并绑定 decide 唤醒、abort 取消与超时兜底
    return new Promise((resolve) => {
      let settled = false;
      const settle = (outcome: ToolApprovalDecisionResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        input.signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        resolve(outcome);
      };
      const onAbort = (): void => { settle({ approved: false, decision: 'deny', note: '会话已停止，取消命令审核' }); };
      this.pending.set(id, { item, settle });
      input.signal.addEventListener('abort', onAbort, { once: true });
      const timerId = setTimeout(() => {
        settle({ approved: false, decision: 'deny', note: '等待用户审核超时，已自动取消执行' });
      }, waitMs);
    });
  }

  /** 列出当前仍在等待用户拍板的全部 CLI 审核卡片（支持按 `botId` / `sessionId` 过滤）。 */
  listPending(query: ListPendingApprovalsInput | undefined): ToolApprovalItem[] {
    const queryObj = recordUtils.toPlainObject(query);
    const filterBotId = recordUtils.readOptionalText({ record: queryObj, key: 'botId' });
    const filterSessionId = recordUtils.readOptionalText({ record: queryObj, key: 'sessionId' });
    const out: ToolApprovalItem[] = [];
    for (const entry of this.pending.values()) {
      if (filterBotId !== undefined && entry.item.botId !== filterBotId) continue;
      if (filterSessionId !== undefined && entry.item.sessionId !== filterSessionId) continue;
      out.push({ ...entry.item });
    }
    return out;
  }

  /**
   * 接收前端审核卡片点击结果并唤醒挂起的命令调用（`approve` / `approve_all` / `deny`）。
   * 调用方：`BuiltinTools.decideApproval`（由 Web 路由转发）。
   */
  decide(input: DecideApprovalInput): DecideApprovalResponse {
    const cleanId = input.id.trim();
    const entry = this.pending.get(cleanId);
    if (entry === undefined) return { ok: false, found: false, id: cleanId, decision: input.decision };
    const cleanNote = recordUtils.readNonEmptyText({ value: input.note });
    if (input.decision === 'approve_all') {
      this.autoApprovedSessions.add(entry.item.sessionId);
      entry.settle({ approved: true, decision: 'approve_all', note: cleanNote });
      return { ok: true, found: true, id: cleanId, decision: 'approve_all', sessionId: entry.item.sessionId };
    }
    if (input.decision === 'approve') {
      entry.settle({ approved: true, decision: 'approve', note: cleanNote });
      return { ok: true, found: true, id: cleanId, decision: 'approve', sessionId: entry.item.sessionId };
    }
    entry.settle({ approved: false, decision: 'deny', note: cleanNote });
    return { ok: true, found: true, id: cleanId, decision: 'deny', sessionId: entry.item.sessionId };
  }

  /** 停机卸载时拒绝并清空全部挂起审核卡片，避免残留未决 Promise。 */
  disposeAll(): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    this.autoApprovedSessions.clear();
    for (const entry of entries) {
      entry.settle({ approved: false, decision: 'deny', note: '服务正在停机，已取消待审核命令' });
    }
  }
}

/** 截断过长命令输出并附加截断字符提示。 */
function clipCmdOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出过长，已截断至 ${String(MAX_OUTPUT_CHARS)} 字符）`;
}

/** 在指定工作目录内安全运行单条 Shell 命令并收集退出码、stdout 与 stderr（支持超时与中止强杀）。 */
function runShellSubprocess(
  command: string, cwd: string, timeoutMs: number, signal: AbortSignal,
): Promise<{
  readonly exitCode: number;               /** 退出码 */
  readonly stdout: string;                 /** 标准输出 */
  readonly stderr: string;                 /** 标准错误 */
  readonly timedOut: boolean;              /** 是否超时 */
}> {
  return new Promise((resolve, reject) => {
    // 1. 按当前操作系统选择 Shell 解释器并拉起无窗口子进程
    const isWin = process.platform === 'win32';
    const shellBin = isWin ? 'powershell.exe' : 'bash';
    const shellArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-lc', command];
    const child = childProcess.spawn(shellBin, shellArgs, {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });


    // 2. 绑定超时定时器、AbortSignal 强杀回调与幂等收尾函数
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;
    let settled = false;
    const killChild = (): void => {
      try { child.kill('SIGTERM'); } catch { /* 忽略已退出进程异常 */ }
    };
    const onAbort = (): void => { killChild(); };
    signal.addEventListener('abort', onAbort, { once: true });
    const timerId = setTimeout(() => { timedOut = true; killChild(); }, timeoutMs);
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      signal.removeEventListener('abort', onAbort);
      cb();
    };


    // 3. 限流采集输出缓冲并在进程退出/出错时兑现结果
    child.stdout.on('data', (chunk: Uint8Array) => {
      if (stdoutBuf.length <= MAX_OUTPUT_CHARS + 512) stdoutBuf += String(chunk);
    });
    child.stderr.on('data', (chunk: Uint8Array) => {
      if (stderrBuf.length <= MAX_OUTPUT_CHARS + 512) stderrBuf += String(chunk);
    });
    child.on('error', (err) => { finish(() => { reject(err); }); });
    child.on('close', (code) => {
      finish(() => {
        resolve({
          exitCode: typeof code === 'number' ? code : 0,
          stdout: clipCmdOutput(stdoutBuf.trimEnd()),
          stderr: clipCmdOutput(stderrBuf.trimEnd()),
          timedOut,
        });
      });
    });
  });
}

/**
 * 内置 `run_command` 工具主入口：高危破坏命令硬拦截、工作区 `cwd` 路径守卫、审核卡片挂起确认与子进程执行。
 * 触发入口：`builtin-tools/Index.ts` 注册的 `run_command` 工具。
 */
export async function 执行命令(input: {
  readonly bus: Bus;                               /** 总线门面 */
  readonly approvalStore: CommandApprovalStore;    /** 审核状态机 */
  readonly session: SessionInstance;               /** 当前会话实例 */
  readonly args: Record<string, unknown>;          /** 工具入参 */
  readonly signal: AbortSignal;                    /** 会话中止信号 */
}): Promise<string> {
  // 1. 校验命令正文并对高危毁灭性系统命令执行无条件硬拦截
  const command = recordUtils.readStringField({ record: input.args, keys: ['command', 'cmd'] });
  if (command.length === 0) throw new Error('参数 command 不能为空');
  for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      throw new Error('命中的命令属于系统级高危破坏操作（格式化/关机/删根/改注册表等），已强制安全拦截');
    }
  }


  // 2. 解析受控执行目录 cwd 与命令超时上限
  const relCwd = recordUtils.readStringField({ record: input.args, keys: ['cwd', 'path'] });
  const targetDir = 解析工作区安全路径({
    bus: input.bus, session: input.session, rawPath: relCwd, allowRoot: true, checkSensitive: false,
  });
  let timeoutMs = DEFAULT_CMD_TIMEOUT_MS;
  const rawTimeout = Number(input.args.timeoutMs);
  if (Number.isFinite(rawTimeout) && rawTimeout >= 1_000) {
    timeoutMs = Math.min(Math.floor(rawTimeout), MAX_CMD_TIMEOUT_MS);
  }
  const reason = recordUtils.readStringField({ record: input.args, keys: ['reason', 'description'] });


  // 3. 在非自动放行模式下挂起审核卡片等待用户确认（支持勾选本会话自动放行）
  const executionMode = input.session.读取扩展数据('executionMode');
  if (executionMode !== 'auto' && !input.approvalStore.isSessionAutoApproved(input.session.row.id)) {
    const botId = recordUtils.readNonEmptyText({ value: input.session.读取扩展数据('botId'), fallback: 'default' });
    const decision = await input.approvalStore.requestApproval({
      sessionId: input.session.row.id, botId, toolName: 'run_command',
      command, cwd: targetDir.relPath, reason, signal: input.signal,
    });
    if (!decision.approved) {
      const denyDetail = decision.note.length > 0 ? decision.note : '用户拒绝了该命令的执行请求';
      return `未执行命令（${denyDetail}）：${command}`;
    }
    if (decision.decision === 'approve_all') {
      input.session.写入扩展数据({ key: 'executionMode', value: 'auto' });
    }
  }


  // 4. 拉起受控子进程并格式化输出目录、退出码与截断后的标准输出/错误
  if (input.signal.aborted) throw new Error('会话已停止，取消执行命令');
  const result = await runShellSubprocess(command, targetDir.resolvedPath, timeoutMs, input.signal);
  const lines = [`cwd: ${targetDir.relPath}`, `exitCode: ${String(result.exitCode)}`];
  if (result.timedOut) lines.push(`status: 命令超时中止（>${String(timeoutMs)}ms）`);
  if (result.stdout.length > 0) lines.push(`stdout:\n${result.stdout}`);
  if (result.stderr.length > 0) lines.push(`stderr:\n${result.stderr}`);
  if (result.stdout.length === 0 && result.stderr.length === 0) lines.push('output: （无输出）');
  return lines.join('\n');
}
