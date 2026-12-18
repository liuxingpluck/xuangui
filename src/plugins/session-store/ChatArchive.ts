/** 全渠道统一按天可读聊天记录归档（平铺落盘至 `<dataDir>/channels/`，按目标文件串行追加）。 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as tracer from '../../trace/Tracer.ts';
import type { SessionMessage } from '../../types/Types.ts';
import * as channelPathUtils from '../../utils/BoardAndRoomUtils.ts';
import * as recordUtils from '../../utils/RecordUtils.ts';


// ======================================= 一、归档常量与路径/段落格式化辅助 =======================================

const MAX_TOOL_TEXT_CHARS = 2000;
const ROLE_TITLES: Record<string, string> = { user: '用户', assistant: '助手', toolResult: '工具结果' };

/** 解析统一归档文件路径：平铺落在 `<channelsRoot>/<dirName>/YYYY-MM-DD/<fileName>.md`，严格拦截路径穿越。 */
export function resolveArchivePath(input: {
  readonly rootDir: string;         /** 渠道归档根目录 */
  readonly botId: string;           /** 机器人 ID */
  readonly timestamp: number;       /** 消息毫秒时间戳 */
  readonly channel?: string;        /** 来源渠道标识 */
  readonly workspaceId?: string;    /** 可选工作区编号 */
  readonly sessionId?: string;      /** 可选会话编号 */
  readonly silent?: boolean;        /** 是否为定时静默会话 */
}): string {
  const dirName = channelPathUtils.resolveChannelDirName(input);
  if (dirName.length === 0) return '';
  const rootDir = path.resolve(input.rootDir);
  const dayText = tracer.FormatDateStamp({ date: new Date(input.timestamp), separator: '-' });
  const ch = typeof input.channel === 'string' ? input.channel.trim().toLowerCase() : 'web';
  let safeSid = '';
  if (typeof input.sessionId === 'string' && recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) {
    safeSid = input.sessionId;
  }
  let fileName = 'chat.md';
  if ((input.silent === true || ch === 'scheduler') && safeSid.length > 0) {
    fileName = `sc_${safeSid}.md`;
  } else if (ch === 'workspace' && safeSid.length > 0) {
    const safeBot = channelPathUtils.sanitizeChannelSegment(input.botId) || 'bot';
    fileName = `bot_${safeBot}_${safeSid}.md`;
  }
  const filePath = path.resolve(rootDir, dirName, dayText, fileName);
  return filePath.startsWith(`${rootDir}${path.sep}`) ? filePath : '';
}

/** 构造指向人类可读会话详细审计 Markdown 的安全相对链接。 */
function buildReadableDocLink(botId: string | undefined, sessionId: string, timestamp: number): string {
  if (typeof botId !== 'string' || channelPathUtils.sanitizeChannelSegment(botId).length === 0) return '';
  if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) return '';
  let dayText = tracer.FormatDateStamp({ date: new Date(timestamp), separator: '-' });
  if (recordUtils.ID20_RE.test(sessionId)) {
    dayText = `${sessionId.slice(0, 4)}-${sessionId.slice(4, 6)}-${sessionId.slice(6, 8)}`;
  }
  return `../../../logs/sessions/${dayText}/${botId}_${sessionId}.md`;
}

/** 格式化归档段落：将消息排版为 Markdown 段落，并附带指向会话级详情审计文档的相对链接。 */
export function formatArchiveBlock(input: {
  readonly botId?: string;             /** 可选机器人 ID */
  readonly sessionId: string;          /** 会话编号 */
  readonly channel: string;            /** 渠道名称 */
  readonly message: SessionMessage;    /** 结构化消息 */
}): string {
  const { message } = input;
  const clock = tracer.FormatClockMs(new Date(message.timestamp)).slice(0, 8);
  const lines: string[] = [];
  if (message.role === 'toolResult') {
    const resultLabel = message.isError === true ? '失败' : '成功';
    lines.push(`### ${clock} · 工具结果 · ${message.toolCallId ?? ''} · ${resultLabel}`, '');
    lines.push('````text', message.text.slice(0, MAX_TOOL_TEXT_CHARS), '````', '');
    return lines.join('\n');
  }
  const roleTitle = ROLE_TITLES[message.role] ?? message.role;
  lines.push(`### ${clock} · ${roleTitle} · ${input.channel} · 会话 ${input.sessionId}`);
  const detailLink = buildReadableDocLink(input.botId, input.sessionId, message.timestamp);
  if (detailLink.length > 0) lines.push(`> 会话详细审计：[查看可读详情 (.md)](${detailLink})`);
  lines.push('');
  if (message.text.trim().length > 0) lines.push(message.text.trim(), '');
  if (message.toolCalls && message.toolCalls.length > 0) {
    for (const call of message.toolCalls) {
      lines.push(`- 调用工具 \`${call.name}\`（${call.id}）：\`${JSON.stringify(call.arguments)}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}


// ======================================= 二、全渠道按天聊天归档器（BotChatArchive） =======================================

/** 全渠道按天聊天归档器：按目标文件维护 Promise 串行链，统一落盘至 `<dataDir>/channels/`。 */
export class BotChatArchive {
  private readonly rootDir: string;
  private readonly writesBySession = new Map<string, Set<Promise<void>>>();
  private readonly onError?: (sessionId: string, error: unknown) => void;
  private readonly writeTails = new Map<string, Promise<void>>();
  private readonly ensuredDirs = new Set<string>();
  private readonly ensuredFiles = new Set<string>();
  private closed = false;

  /** 构造统一聊天按天归档器。 */
  constructor(deps: {
    readonly rootDir: string;                                          /** 渠道归档根目录 */
    readonly onError?: (sessionId: string, error: unknown) => void;    /** 按会话报告归档失败 */
  }) {
    this.onError = deps.onError;
    this.rootDir = deps.rootDir;
  }

  /** 归档一条消息：按渠道与机器人 ID 解析平铺路径并加入串行追加链。 */
  archiveMessage(input: {
    readonly botId: string;              /** 机器人 ID */
    readonly sessionId: string;          /** 会话编号 */
    readonly channel: string;            /** 渠道标识 */
    readonly message: SessionMessage;    /** 待归档消息 */
    readonly workspaceId?: string;       /** 可选工作区编号 */
    readonly silent?: boolean;           /** 是否静默定时会话 */
  }): void {
    if (this.closed) return;
    const filePath = resolveArchivePath({
      rootDir: this.rootDir, botId: input.botId, timestamp: input.message.timestamp,
      channel: input.channel, workspaceId: input.workspaceId, sessionId: input.sessionId, silent: input.silent,
    });
    if (filePath.length === 0) {
      console.error(`[session-store] 拒绝归档：目录标识不安全 ${JSON.stringify(input.botId)}`);
      return;
    }
    const text = formatArchiveBlock({
      botId: input.botId, sessionId: input.sessionId, channel: input.channel, message: input.message,
    });
    const { sessionId } = input;
    const label = channelPathUtils.resolveChannelDirName(input) || input.botId;
    const task = this.appendInOrder(filePath, label, text, sessionId);
    const tasks = this.writesBySession.get(sessionId) ?? new Set<Promise<void>>();
    this.writesBySession.set(sessionId, tasks);
    tasks.add(task);
    void task.finally(() => {
      tasks.delete(task);
      if (!tasks.size) this.writesBySession.delete(sessionId);
    });
  }

  /** 等待当前全部在途写盘任务完成。 */
  async flush(sessionId?: string): Promise<void> {
    if (sessionId) {
      const tasks = this.writesBySession.get(sessionId);
      if (tasks) await Promise.allSettled([...tasks]);
      return;
    }
    while (this.writeTails.size > 0) await Promise.allSettled([...this.writeTails.values()]);
  }

  /** 关闭归档器并等待在途写盘结束。 */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  /** 按目标文件路径将追加任务串行挂接到该文件的写盘 Promise 链尾。 */
  private appendInOrder(filePath: string, label: string, text: string, sessionId: string): Promise<void> {
    const prev = this.writeTails.get(filePath) ?? Promise.resolve();
    const next = prev
      .then(() => this.appendToFile(filePath, label, text))
      .catch((error: unknown) => {
        this.onError?.(sessionId, error);
        console.error(`[session-store] 聊天归档写入失败：${String(error)}`);
      });
    this.writeTails.set(filePath, next);
    void next.finally(() => {
      if (this.writeTails.get(filePath) === next) this.writeTails.delete(filePath);
    });
    return next;
  }

  /** 按需创建日期目录与首行标题后，异步追加单段 Markdown 归档文本。 */
  private async appendToFile(filePath: string, label: string, text: string): Promise<void> {
    const dirPath = path.dirname(filePath);
    if (!this.ensuredDirs.has(dirPath)) {
      await fsp.mkdir(dirPath, { recursive: true });
      this.ensuredDirs.add(dirPath);
    }
    let header = '';
    if (!this.ensuredFiles.has(filePath)) {
      if (!fs.existsSync(filePath)) header = `# ${label} · ${path.basename(dirPath)} 聊天记录\n\n`;
      this.ensuredFiles.add(filePath);
    }
    await fsp.appendFile(filePath, `${header}${text}\n`, 'utf8');
  }
}
