/** 按物理账号合并 AGY 通道。优先查询官方 CLI，保留 HTTP 回退，只向 Web 返回脱敏后的额度卡片。 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProviderConfig } from '../types/Types.ts';
import * as recordUtils from './RecordUtils.ts';


// ======================================= 1. 额度类型与缓存 =======================================
/** Cloud Code 生产环境官方接口基址。 */
const DEFAULT_CLOUDCODE_BASE = 'https://cloudcode-pa.googleapis.com';


/** Google OAuth 令牌刷新端点。 */
const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';


/** Antigravity CLI 官方 OAuth Client ID（用于在二进制内定位紧邻密钥）。 */
const AGY_OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';


/** 匹配二进制内定长 OAuth 客户端密钥的正则。 */
const CLIENT_SECRET_RE = /GOCSPX-[A-Za-z0-9_-]{28}/gu;


/** Antigravity 请求标识头。 */
const AGY_USER_AGENT = 'antigravity/1.5.28 windows/amd64';


/** 单次远程 HTTP 查询超时毫秒数。 */
const REQUEST_TIMEOUT_MS = 8_000;


/** 单次官方 `agy usage --json` 子进程执行超时毫秒数。 */
const CLI_USAGE_TIMEOUT_MS = 22_000;


/** 进程内额度快照缓存有效期（毫秒）。 */
const QUOTA_CACHE_TTL_MS = 60_000;


/** 单个额度时间窗口脱敏结构。 */
export interface AgyQuotaWindow {
  readonly remainingFraction: number | null;    /** 剩余比例（0 ~ 1） */
  readonly remainingPercent: number | null;     /** 剩余整数百分比（0 ~ 100，与官方 View Usage 一致） */
  readonly resetTime: string | null;            /** 下次重置 ISO 时间戳 */
  readonly note?: string;                       /** 可选简短状态备注（如已达 5h 限额说明） */
}


/** 单类模型池（Gemini 或 Claude）的 5 小时与周度窗口额度。 */
export interface AgyPoolQuota {
  readonly fiveHour: AgyQuotaWindow | null;    /** 5 小时滚动额度窗口 */
  readonly weekly: AgyQuotaWindow | null;      /** 7 天周度额度窗口 */
}


/** 单个 Antigravity 物理账号的脱敏额度卡片。 */
export interface AgyAccountQuotaCard {
  readonly accountId: string;                                             /** 物理账号短标识（如 acct1） */
  readonly executableName: string;                                        /** 执行程序文件名（如 agy1.exe） */
  readonly acpProviders: readonly string[];                               /** 绑定的 ACP 供应商 ID 列表 */
  readonly cliProviders: readonly string[];                               /** 绑定的 CLI 供应商 ID 列表 */
  readonly models: readonly string[];                                     /** 该账号下配置的模型去重列表 */
  readonly proxyLabel: string;                                            /** 脱敏代理标签（如 127.0.0.1:7892 或 直连） */
  readonly maskedEmail: string;                                           /** 脱敏邮箱（如 ro***@gmail.com） */
  readonly planName: string;                                              /** 订阅套餐名称（如 Google AI Ultra） */
  readonly status: 'ok' | 'no_token' | 'auth_error' | 'network_error';    /** 探测状态 */
  readonly errorMessage: string;                                          /** 简短安全中文提示（正常为空串） */
  readonly claude: AgyPoolQuota;                                          /** Claude and GPT 额度池（周度 + 5h） */
  readonly gemini: AgyPoolQuota;                                          /** Gemini Models 额度池（周度 + 5h） */
  readonly updatedAt: number;                                             /** 本账号刷新毫秒时间戳 */
}


/** Antigravity 多账号额度汇总结果。 */
export interface AgyQuotaSummaryResult {
  readonly totalAccounts: number;                       /** 去重后的物理账号总数 */
  readonly totalAcpProviders: number;                   /** 配置的 ACP 通道总数 */
  readonly totalCliProviders: number;                   /** 配置的 CLI 通道总数 */
  readonly cached: boolean;                             /** 本次响应是否命中内存缓存 */
  readonly fetchedAt: number;                           /** 汇总刷新毫秒时间戳 */
  readonly accounts: readonly AgyAccountQuotaCard[];    /** 各物理账号实时额度卡片列表 */
}


/** 内部物理账号聚合描述符（含宿主机路径，严禁对外直接序列化）。 */
export interface DiscoveredAgyAccount {
  readonly accountId: string;               /** 物理账号短标识 */
  readonly accountRoot: string;             /** 物理账号根目录（若可解析） */
  readonly executablePath: string;          /** 可执行文件完整路径 */
  readonly executableName: string;          /** 可执行文件短名 */
  readonly proxyUrl: string | undefined;    /** 有效 HTTP(S) 代理 URL */
  readonly proxyLabel: string;              /** 脱敏代理展示文本 */
  readonly acpProviders: string[];          /** 归属该账号的 ACP 供应商 ID */
  readonly cliProviders: string[];          /** 归属该账号的 CLI 供应商 ID */
  readonly models: string[];                /** 合并去重后的声明模型名列表 */
}


/** 进程内二进制客户端密钥缓存（filePath -> 候选密钥数组）。 */
const binarySecretCache = new Map<string, readonly string[]>();


/** 进程内已验证可用的 OAuth 客户端密钥缓存。 */
let verifiedClientSecret = '';


/** 进程内刷新得到的临时访问令牌缓存（accountId -> { accessToken, expiresAt }）。 */
const refreshedTokenCache = new Map<string, { readonly accessToken: string; readonly expiresAt: number }>();


/** 进程内账号套餐名称缓存（accountId -> planName，减少重复请求）。 */
const planNameCache = new Map<string, string>();


/** 进程内账号额度快照缓存（聚合签名 -> 缓存条目）。 */
let quotaCache: {
  readonly key: string;                      /** 账号与端点组合键 */
  readonly expiresAt: number;                /** 缓存过期时间戳 */
  readonly result: AgyQuotaSummaryResult;    /** 脱敏额度快照 */
} | null = null;


/** 并发去重锁：同一 cacheKey 进行中的探测复用同一 Promise，避免重复拉起子进程。 */
let inFlightProbe: { readonly key: string; readonly promise: Promise<AgyQuotaSummaryResult> } | null = null;


// ======================================= 2. 账号归并与额度解析 =======================================
/** 规范化供应商 HTTP(S) 代理配置并返回展示标签。 */
function parseProxySetting(rawProxy: string | undefined): {
  readonly proxyUrl: string | undefined;    /** 实际出站代理地址 */
  readonly proxyLabel: string;              /** 展示用脱敏代理标签 */
} {
  const clean = typeof rawProxy === 'string' ? rawProxy.trim() : '';
  if (clean.length === 0 || /^(?:direct|none)$/iu.test(clean)) {
    return { proxyUrl: undefined, proxyLabel: '直连' };
  }
  if (!/^https?:\/\//iu.test(clean)) return { proxyUrl: undefined, proxyLabel: '直连' };
  try {
    const parsed = new URL(clean);
    const label = parsed.port.length > 0 ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return { proxyUrl: clean, proxyLabel: label };
  } catch {
    return { proxyUrl: undefined, proxyLabel: '直连' };
  }
}


/** 对邮箱执行安全脱敏（如 `ro***@gmail.com`）。 */
export function maskAccountEmail(rawEmail: string): string {
  const clean = rawEmail.trim();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0 || atIdx >= clean.length - 1) return '';
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const prefix = local.length >= 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${prefix}***@${domain}`;
}


/** 从供应商 `baseUrl` 推导 Antigravity 物理账号根目录与短标识。 */
function resolveAccountRootFromBaseUrl(providerId: string, baseUrl: string): {
  readonly groupKey: string;          /** 用于同账号聚合的归一化键 */
  readonly accountId: string;         /** 对外展示的安全短标识 */
  readonly accountRoot: string;       /** 物理账号根目录（空串表示未指定目录） */
  readonly executablePath: string;    /** 原始可执行文件路径 */
  readonly executableName: string;    /** 可执行文件名 */
} {
  const cleanPath = baseUrl.trim();
  if (cleanPath.length === 0) {
    return {
      groupKey: `id:${providerId}`, accountId: providerId, accountRoot: '',
      executablePath: '', executableName: 'agy.exe',
    };
  }
  const normalized = path.resolve(cleanPath);
  const exeName = path.basename(normalized) || 'agy.exe';
  const parentDir = path.dirname(normalized);
  const inBin = path.basename(parentDir).toLowerCase() === 'bin';
  const accountRoot = inBin ? path.dirname(parentDir) : parentDir;
  const rawBaseName = path.basename(accountRoot).trim();
  const safeId = rawBaseName.length > 0 && !/[:\\/]/u.test(rawBaseName) ? rawBaseName : providerId;
  return {
    groupKey: accountRoot.toLowerCase(), accountId: safeId, accountRoot,
    executablePath: normalized, executableName: exeName,
  };
}


/** 扫描供应商映射表并将共源的 `agy-acp` 与 `agy-cli` 自动聚合为物理账号清单。 */
export function discoverAgyAccounts(
  providers: Readonly<Record<string, ProviderConfig>>,
): readonly DiscoveredAgyAccount[] {
  const grouped = new Map<string, DiscoveredAgyAccount>();
  for (const [id, prov] of Object.entries(providers)) {
    const api = prov.api.trim().toLowerCase();
    if (api !== 'agy-acp' && api !== 'agy-cli') continue;
    const loc = resolveAccountRootFromBaseUrl(id, prov.baseUrl);
    const proxyInfo = parseProxySetting(prov.proxy);
    let entry = grouped.get(loc.groupKey);
    if (entry === undefined) {
      entry = {
        accountId: loc.accountId, accountRoot: loc.accountRoot, executablePath: loc.executablePath,
        executableName: loc.executableName, proxyUrl: proxyInfo.proxyUrl, proxyLabel: proxyInfo.proxyLabel,
        acpProviders: [], cliProviders: [], models: [],
      };
      grouped.set(loc.groupKey, entry);
    } else if (entry.proxyUrl === undefined && proxyInfo.proxyUrl !== undefined) {
      entry = { ...entry, proxyUrl: proxyInfo.proxyUrl, proxyLabel: proxyInfo.proxyLabel };
      grouped.set(loc.groupKey, entry);
    }
    if (api === 'agy-acp' && !entry.acpProviders.includes(id)) entry.acpProviders.push(id);
    if (api === 'agy-cli' && !entry.cliProviders.includes(id)) entry.cliProviders.push(id);
    for (const modelId of prov.models) {
      const cleanModel = modelId.trim();
      if (cleanModel.length > 0 && !entry.models.includes(cleanModel)) entry.models.push(cleanModel);
    }
  }
  return [...grouped.values()];
}


/** 将 0 ~ 1 比例规整为标准额度窗口对象（百分比与官方 `agy usage` 整数四舍五入口径一致）。 */
function buildQuotaWindow(fraction: unknown, resetTime: unknown, note?: string): AgyQuotaWindow | null {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return null;
  const clamped = Math.max(0, Math.min(1, fraction));
  const percent = Math.round(clamped * 100);
  const cleanReset = typeof resetTime === 'string' ? resetTime.trim() || null : null;
  const cleanNote = typeof note === 'string' && note.trim().length > 0 ? note.trim().slice(0, 160) : '';
  return {
    remainingFraction: clamped,
    remainingPercent: percent,
    resetTime: cleanReset,
    ...(cleanNote.length > 0 ? { note: cleanNote } : {}),
  };
}


/** 解析官方 `agy usage --json` 标准输出，提取 Gemini 与 Claude 双池周度与 5 小时窗口额度。 */
export function parseAgyCliUsageJson(rawStdout: string): {
  readonly ok: boolean;             /** 是否解析出有效官方分组额度 */
  readonly gemini: AgyPoolQuota;    /** Gemini Models 双窗口额度 */
  readonly claude: AgyPoolQuota;    /** Claude and GPT 双窗口额度 */
} {
  const emptyPool: AgyPoolQuota = { fiveHour: null, weekly: null };
  const clean = rawStdout.trim();
  if (clean.length === 0) return { ok: false, gemini: emptyPool, claude: emptyPool };

  let root: Record<string, unknown> = {};
  try {
    root = recordUtils.toPlainObject(JSON.parse(clean) as unknown);
  } catch {
    const lines = clean.split(/\r?\n/gu);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? '').trim();
      if (!line.startsWith('{')) continue;
      try {
        root = recordUtils.toPlainObject(JSON.parse(line) as unknown);
        break;
      } catch {
        continue;
      }
    }
  }
  const cmdData = recordUtils.toPlainObject(recordUtils.toPlainObject(root.command).data);
  const rawGroups = Array.isArray(cmdData.groups) ? cmdData.groups : root.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    return { ok: false, gemini: emptyPool, claude: emptyPool };
  }

  let gemini5h: AgyQuotaWindow | null = null;
  let geminiWeekly: AgyQuotaWindow | null = null;
  let claude5h: AgyQuotaWindow | null = null;
  let claudeWeekly: AgyQuotaWindow | null = null;

  for (const rawGroup of rawGroups) {
    const grp = recordUtils.toPlainObject(rawGroup);
    const grpName = recordUtils.readStringField({ record: grp, keys: ['name', 'displayName'] }).toLowerCase();
    const rawBuckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    for (const rawBucket of rawBuckets) {
      const b = recordUtils.toPlainObject(rawBucket);
      const id = recordUtils.readStringField({ record: b, keys: ['id', 'bucketId'] }).toLowerCase();
      const winKind = recordUtils.readStringField({ record: b, keys: ['window'] }).toLowerCase();
      const frac = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : b.remainingFraction;
      const reset = b.reset_time ?? b.resetTime;
      const desc = recordUtils.readStringField({ record: b, keys: ['description'] });
      const win = buildQuotaWindow(frac, reset, desc);
      if (win === null) continue;

      const isGemini = id.startsWith('gemini-') || grpName.includes('gemini');
      const isClaude = id.startsWith('3p-') || id.startsWith('claude-') || grpName.includes('claude');
      const isWeekly = winKind === 'weekly' || id.endsWith('-weekly') || id.endsWith('-week');
      const is5h = winKind === '5h' || id.endsWith('-5h');
      if (isGemini && isWeekly) geminiWeekly = win;
      else if (isGemini && is5h) gemini5h = win;
      else if (isClaude && isWeekly) claudeWeekly = win;
      else if (isClaude && is5h) claude5h = win;
    }
  }
  const hasAny = gemini5h !== null || geminiWeekly !== null || claude5h !== null || claudeWeekly !== null;
  return {
    ok: hasAny,
    gemini: { fiveHour: gemini5h, weekly: geminiWeekly },
    claude: { fiveHour: claude5h, weekly: claudeWeekly },
  };
}


/** 从 `fetchAvailableModels` 载荷中按前缀提取对应模型池的代表性 5 小时窗口（HTTP 离线兜底路径用）。 */
function pickModelPoolWindow(
  modelsRecord: Record<string, unknown>,
  matcher: (modelKey: string) => boolean,
): AgyQuotaWindow | null {
  let chosen: AgyQuotaWindow | null = null;
  for (const [modelKey, rawMeta] of Object.entries(modelsRecord)) {
    if (!matcher(modelKey.toLowerCase())) continue;
    const meta = recordUtils.toPlainObject(rawMeta);
    const quotaInfo = recordUtils.toPlainObject(meta.quotaInfo);
    const win = buildQuotaWindow(quotaInfo.remainingFraction, quotaInfo.resetTime);
    if (win === null) continue;
    if (chosen === null) {
      chosen = win;
      continue;
    }
    const prevFrac = chosen.remainingFraction ?? 1;
    const nextFrac = win.remainingFraction ?? 1;
    if (nextFrac < prevFrac || (nextFrac === prevFrac && chosen.resetTime === null && win.resetTime !== null)) {
      chosen = win;
    }
  }
  return chosen;
}


/** 合并桶摘要与可用模型额度，确保 `resetTime` 与比例完整。 */
function mergeWindowWithFallback(
  primary: AgyQuotaWindow | null,
  fallback: AgyQuotaWindow | null,
): AgyQuotaWindow | null {
  if (primary === null) return fallback;
  if (fallback === null) return primary;
  return {
    remainingFraction: primary.remainingFraction ?? fallback.remainingFraction,
    remainingPercent: primary.remainingPercent ?? fallback.remainingPercent,
    resetTime: primary.resetTime ?? fallback.resetTime,
    ...(primary.note ? { note: primary.note } : {}),
  };
}


/** 解析单条 bucket 的剩余比例（兼容扁平 `remainingFraction` 与嵌套 `remaining.value`）。 */
function readBucketFraction(rec: Record<string, unknown>): unknown {
  if (typeof rec.remainingFraction === 'number') return rec.remainingFraction;
  if (typeof rec.remaining_fraction === 'number') return rec.remaining_fraction;
  const nested = recordUtils.toPlainObject(rec.remaining);
  if (nested.case === 'remainingFraction' && typeof nested.value === 'number') return nested.value;
  return undefined;
}


/** 解析单条 bucket 的重置时间戳（兼容 RFC3339 字符串与 `{ seconds }` 对象）。 */
function readBucketResetTime(rec: Record<string, unknown>): unknown {
  if (typeof rec.resetTime === 'string' && rec.resetTime.trim().length > 0) return rec.resetTime.trim();
  if (typeof rec.reset_time === 'string' && rec.reset_time.trim().length > 0) return rec.reset_time.trim();
  const obj = recordUtils.toPlainObject(rec.resetTime);
  const rawSec = obj.seconds;
  if (typeof rawSec === 'number' || typeof rawSec === 'string') {
    const sec = Number(rawSec);
    if (Number.isFinite(sec) && sec > 0) return new Date(sec * 1000).toISOString();
  }
  return null;
}


/** 解析 Cloud Code 三段 HTTP 响应并拆分出 Claude 与 Gemini 双池额度及套餐名。 */
export function parseAgyQuotaPayloads(input: {
  readonly codeAssist?: unknown;    /** loadCodeAssist 响应体 */
  readonly summary?: unknown;       /** retrieveUserQuotaSummary 响应体 */
  readonly models?: unknown;        /** fetchAvailableModels 响应体 */
}): {
  readonly planName: string;        /** 订阅套餐名 */
  readonly claude: AgyPoolQuota;    /** Claude 双窗口额度 */
  readonly gemini: AgyPoolQuota;    /** Gemini 双窗口额度 */
} {
  // 1. 提取订阅套餐名称
  const assistObj = recordUtils.toPlainObject(input.codeAssist);
  const paidTier = recordUtils.toPlainObject(assistObj.paidTier);
  const currentTier = recordUtils.toPlainObject(assistObj.currentTier);
  const planName = recordUtils.readStringField({ record: paidTier, keys: ['name'] })
    || recordUtils.readStringField({ record: currentTier, keys: ['name'] });


  // 2. 展开 retrieveUserQuotaSummary 的 groups[].buckets[] 与顶层 buckets[]
  const summaryObj = recordUtils.toPlainObject(input.summary);
  const rawBuckets: unknown[] = [];
  const groups: unknown[] = Array.isArray(summaryObj.groups) ? summaryObj.groups : [];
  for (const group of [summaryObj, ...groups]) {
    const { buckets } = recordUtils.toPlainObject(group);
    if (!Array.isArray(buckets)) continue;
    for (const bucket of buckets) rawBuckets.push(bucket);
  }
  const bucketMap = new Map<string, AgyQuotaWindow>();
  for (const rawItem of rawBuckets) {
    const rec = recordUtils.toPlainObject(rawItem);
    const bucketId = recordUtils.readStringField({ record: rec, keys: ['bucketId', 'id', 'modelGroup'] }).toLowerCase();
    if (bucketId.length === 0) continue;
    const desc = recordUtils.readStringField({ record: rec, keys: ['description'] });
    const win = buildQuotaWindow(readBucketFraction(rec), readBucketResetTime(rec), desc);
    if (win !== null) bucketMap.set(bucketId, win);
  }


  // 3. 从 fetchAvailableModels 补全各模型池 5 小时窗口与重置时间
  const modelsObj = recordUtils.toPlainObject(input.models);
  const modelsMap = recordUtils.toPlainObject(modelsObj.models);
  const claudeModelWin = pickModelPoolWindow(modelsMap, (k) => k.includes('claude'));
  const geminiModelWin = pickModelPoolWindow(modelsMap, (k) => k.includes('gemini'));
  const claudeBucket = bucketMap.get('3p-5h') ?? bucketMap.get('claude-5h') ?? null;
  const claude5h = mergeWindowWithFallback(claudeBucket, claudeModelWin);
  const claudeWeekly = bucketMap.get('3p-weekly') ?? bucketMap.get('claude-weekly') ?? null;
  const gemini5h = mergeWindowWithFallback(bucketMap.get('gemini-5h') ?? null, geminiModelWin);
  const geminiWeekly = bucketMap.get('gemini-weekly') ?? null;
  return {
    planName,
    claude: { fiveHour: claude5h, weekly: claudeWeekly },
    gemini: { fiveHour: gemini5h, weekly: geminiWeekly },
  };
}


// ======================================= 3. 官方 CLI 查询 =======================================
/** 构造隔离代理环境变量供 `agyX.exe usage --json` 子进程使用。 */
function buildCliChildEnv(proxyUrl: string | undefined): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) nextEnv[k] = v;
  }
  delete nextEnv.HTTP_PROXY;
  delete nextEnv.HTTPS_PROXY;
  delete nextEnv.ALL_PROXY;
  delete nextEnv.http_proxy;
  delete nextEnv.https_proxy;
  delete nextEnv.all_proxy;
  delete nextEnv.AGY_DIRECT_PROXY;
  if (proxyUrl !== undefined) {
    nextEnv.HTTP_PROXY = proxyUrl;
    nextEnv.HTTPS_PROXY = proxyUrl;
    nextEnv.NO_PROXY = 'localhost,127.0.0.1';
  } else {
    nextEnv.AGY_DIRECT_PROXY = '1';
  }
  return nextEnv;
}


/** 官方 CLI 响应与脱敏错误信息。 */
interface CliUsageResult {
  readonly ok: boolean;             /** 子进程是否成功返回有效双池数据 */
  readonly gemini: AgyPoolQuota;    /** Gemini Models 双窗口额度 */
  readonly claude: AgyPoolQuota;    /** Claude and GPT 双窗口额度 */
  readonly isAuthErr: boolean;      /** 错误是否属于未登录/认证失效 */
  readonly errorMessage: string;    /** 安全脱敏中文错误摘要 */
}


/** 异步调用账号专属 `agyX.exe usage --json` 获取与客户端 `View Usage` 1:1 一致的真实双池额度。 */
function runAgyCliUsageJson(account: DiscoveredAgyAccount): Promise<CliUsageResult> {
  const emptyPool: AgyPoolQuota = { fiveHour: null, weekly: null };
  return new Promise((resolve) => {
    const child = childProcess.spawn(account.executablePath, ['usage', '--json'], {
      env: buildCliChildEnv(account.proxyUrl),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res: CliUsageResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        try {
          childProcess.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true, stdio: 'ignore',
          });
        } catch { /* 忽略清理异常 */ }
      } else {
        try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      }
      finish({
        ok: false, gemini: emptyPool, claude: emptyPool,
        isAuthErr: false, errorMessage: '查询原生 agy usage 超时，请检查代理连通性',
      });
    }, CLI_USAGE_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => {
      finish({
        ok: false, gemini: emptyPool, claude: emptyPool,
        isAuthErr: false, errorMessage: '无法启动本地 agy CLI 查询额度',
      });
    });
    child.on('close', (code) => {
      const parsed = parseAgyCliUsageJson(stdout);
      if (parsed.ok) {
        finish({ ok: true, gemini: parsed.gemini, claude: parsed.claude, isAuthErr: false, errorMessage: '' });
        return;
      }
      const errLow = `${stderr} ${stdout}`.toLowerCase();
      const isAuthErr = /unauth|login|credential|token|401|403|sign in/u.test(errLow);
      let msg = isAuthErr ? '登录态失效，请重新登录 agy CLI' : `查询原生额度失败（退出码 ${String(code ?? -1)}）`;
      if (errLow.includes('timeout') || errLow.includes('dial') || errLow.includes('proxy')) {
        msg = '代理连接超时，未能拉取原生额度';
      }
      finish({ ok: false, gemini: emptyPool, claude: emptyPool, isAuthErr, errorMessage: msg });
    });
  });
}


// ======================================= 4. 登录状态与套餐查询 =======================================
/** 定位并读取单个 Antigravity 账号的 OAuth 凭证文件。 */
function readAccountOAuthFile(account: DiscoveredAgyAccount): {
  readonly accessToken: string;     /** 当前访问令牌 */
  readonly refreshToken: string;    /** 刷新令牌 */
  readonly expiryMs: number;        /** 过期毫秒时间戳（未知为 0） */
  readonly maskedEmail: string;     /** 脱敏邮箱 */
} | null {
  const candidates: string[] = [];
  if (account.accountRoot.length > 0) {
    candidates.push(path.join(account.accountRoot, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  }
  const userProfile = process.env.USERPROFILE?.trim() ?? '';
  if (userProfile.length > 0 && candidates.length === 0) {
    candidates.push(path.join(userProfile, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  }
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const raw = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown);
      const tokenObj = recordUtils.toPlainObject(raw.token);
      const accessToken = recordUtils.readStringField({ record: tokenObj, keys: ['access_token', 'accessToken'] });
      const refreshToken = recordUtils.readStringField({ record: tokenObj, keys: ['refresh_token', 'refreshToken'] });
      const expiryRaw = recordUtils.readStringField({ record: tokenObj, keys: ['expiry', 'expiry_date'] });
      const parsedExpiry = expiryRaw.length > 0 ? Date.parse(expiryRaw) : 0;
      const email = recordUtils.readStringField({ record: raw, keys: ['id_token_email', 'email'] });
      return {
        accessToken, refreshToken, expiryMs: Number.isFinite(parsedExpiry) ? parsedExpiry : 0,
        maskedEmail: maskAccountEmail(email),
      };
    } catch {
      return null;
    }
  }
  return null;
}


/** 以 8 MiB 分块（64 字节重叠）流式扫描二进制内所有定长 OAuth 客户端密钥候选。 */
function scanSecretsInFileChunked(binPath: string): readonly string[] {
  const cached = binarySecretCache.get(binPath);
  if (cached !== undefined) return cached;
  const found: string[] = [];
  let fd: number | undefined;
  try {
    fd = fs.openSync(binPath, 'r');
    const chunkBuf = Buffer.alloc(8 * 1024 * 1024);
    let pos = 0;
    let tail = '';
    for (;;) {
      const readLen = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, pos);
      if (readLen <= 0) break;
      pos += readLen;
      const chunkText = tail + chunkBuf.toString('latin1', 0, readLen);
      for (const m of chunkText.matchAll(CLIENT_SECRET_RE)) {
        if (m[0] && !found.includes(m[0])) found.push(m[0]);
      }
      tail = chunkText.slice(-64);
    }
  } catch {
    /* 忽略不可读文件 */
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 忽略关闭异常 */ }
    }
  }
  binarySecretCache.set(binPath, found);
  return found;
}


/** 从本机已安装 IDE 主脚本与账号 `agy.exe` 二进制中收集 OAuth 客户端密钥候选（按可信度排序并缓存）。 */
function discoverClientSecretsFromBinary(account: DiscoveredAgyAccount): readonly string[] {
  const ordered: string[] = [];
  const pushUnique = (val: string): void => { if (val.length > 0 && !ordered.includes(val)) ordered.push(val); };
  if (verifiedClientSecret.length > 0) pushUnique(verifiedClientSecret);

  const localAppData = process.env.LOCALAPPDATA?.trim() ?? '';
  if (localAppData.length > 0) {
    const ideMain = path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'out', 'main.js');
    if (fs.existsSync(ideMain)) {
      const cachedIde = binarySecretCache.get(ideMain);
      if (cachedIde !== undefined) {
        for (const s of cachedIde) pushUnique(s);
      } else {
        const ideSecrets: string[] = [];
        try {
          const text = fs.readFileSync(ideMain, 'latin1');
          const idx = text.indexOf(AGY_OAUTH_CLIENT_ID);
          if (idx >= 0) {
            for (const m of text.slice(idx, idx + 400).matchAll(CLIENT_SECRET_RE)) {
              if (m[0] && !ideSecrets.includes(m[0])) ideSecrets.push(m[0]);
            }
          }
        } catch { /* 忽略 */ }
        binarySecretCache.set(ideMain, ideSecrets);
        for (const s of ideSecrets) pushUnique(s);
      }
    }
  }

  const exeCandidates = [
    account.accountRoot.length > 0 ? path.join(account.accountRoot, 'bin', 'agy.exe') : '',
    account.executablePath,
  ].filter((p) => p.length > 0 && fs.existsSync(p));
  for (const binPath of exeCandidates) {
    for (const s of scanSecretsInFileChunked(binPath)) pushUnique(s);
  }
  return ordered;
}


/** 构造带可选代理与超时信号的 `fetch` 请求辅助。 */
async function postJsonWithProxy(input: {
  readonly url: string;                         /** 请求完整 URL */
  readonly headers: Record<string, string>;     /** HTTP 请求头 */
  readonly body: string;                        /** 请求体字符串 */
  readonly proxyUrl: string | undefined;        /** 可选 HTTP(S) 代理 */
}): Promise<{ readonly ok: boolean; readonly status: number; readonly data: unknown }> {
  const fetchInit: RequestInit & { proxy?: string } = {
    method: 'POST', headers: input.headers, body: input.body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (input.proxyUrl !== undefined) fetchInit.proxy = input.proxyUrl;
  const res = await fetch(input.url, fetchInit);
  const rawText = await res.text();
  let parsed: unknown = {};
  if (rawText.trim().length > 0) {
    try { parsed = JSON.parse(rawText); } catch { parsed = {}; }
  }
  return { ok: res.ok, status: res.status, data: parsed };
}


/** 在内存中用 `refresh_token` 换取最新 `access_token`（不修改磁盘凭证文件）。 */
async function refreshAccessTokenInMemory(input: {
  readonly account: DiscoveredAgyAccount;    /** 当前账号 */
  readonly refreshToken: string;             /** 刷新令牌 */
  readonly oauthTokenUrl: string;            /** 令牌服务地址 */
}): Promise<string> {
  if (input.refreshToken.length === 0) return '';
  const secrets = discoverClientSecretsFromBinary(input.account);
  for (const secret of secrets) {
    const form = new URLSearchParams({
      client_id: AGY_OAUTH_CLIENT_ID, client_secret: secret,
      refresh_token: input.refreshToken, grant_type: 'refresh_token',
    });
    try {
      const res = await postJsonWithProxy({
        url: input.oauthTokenUrl,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        proxyUrl: input.account.proxyUrl,
      });
      if (!res.ok) continue;
      const bodyObj = recordUtils.toPlainObject(res.data);
      const token = recordUtils.readStringField({ record: bodyObj, keys: ['access_token'] });
      if (token.length > 0) {
        verifiedClientSecret = secret;
        const seconds = bodyObj.expires_in;
        const valid = typeof seconds === 'number' && Number.isFinite(seconds);
        const expiresIn = valid ? Math.max(180, seconds - 120) : 3000;
        refreshedTokenCache.set(input.account.accountId, {
          accessToken: token, expiresAt: Date.now() + expiresIn * 1000,
        });
        return token;
      }
    } catch {
      continue;
    }
  }
  return '';
}


/** 轻量查询生产 `loadCodeAssist` 补全套餐徽章名称（如 `Google AI Ultra`），命中缓存后零网络开销。 */
async function resolveAccountPlanName(input: {
  readonly account: DiscoveredAgyAccount;                     /** 当前账号 */
  readonly oauth: ReturnType<typeof readAccountOAuthFile>;    /** 本地登录状态 */
  readonly endpointBase: string;                              /** 套餐接口基址 */
  readonly oauthTokenUrl: string;                             /** 令牌服务地址 */
}): Promise<string> {
  const cachedPlan = planNameCache.get(input.account.accountId);
  if (cachedPlan !== undefined && cachedPlan.length > 0) return cachedPlan;
  const oauth = input.oauth;
  if (oauth === null) return '';
  const now = Date.now();
  const memCached = refreshedTokenCache.get(input.account.accountId);
  const usingMemToken = memCached !== undefined && now < memCached.expiresAt;
  let token = usingMemToken ? memCached.accessToken : oauth.accessToken;
  if (token.length === 0 || (oauth.expiryMs > 0 && oauth.expiryMs - now < 60_000 && memCached === undefined)) {
    const fresh = await refreshAccessTokenInMemory({
      account: input.account, refreshToken: oauth.refreshToken, oauthTokenUrl: input.oauthTokenUrl,
    });
    if (fresh.length > 0) token = fresh;
  }
  if (token.length === 0) return '';
  const assistPayload = JSON.stringify({
    metadata: { ideType: 'ANTIGRAVITY', platform: 'WINDOWS_AMD64', pluginType: 'GEMINI' },
  });
  try {
    let res = await postJsonWithProxy({
      url: `${input.endpointBase}/v1internal:loadCodeAssist`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': AGY_USER_AGENT },
      body: assistPayload, proxyUrl: input.account.proxyUrl,
    });
    if (res.status === 401 && oauth.refreshToken.length > 0) {
      const fresh = await refreshAccessTokenInMemory({
        account: input.account, refreshToken: oauth.refreshToken, oauthTokenUrl: input.oauthTokenUrl,
      });
      if (fresh.length > 0) {
        res = await postJsonWithProxy({
          url: `${input.endpointBase}/v1internal:loadCodeAssist`,
          headers: {
            authorization: `Bearer ${fresh}`, 'content-type': 'application/json', 'user-agent': AGY_USER_AGENT,
          },
          body: assistPayload, proxyUrl: input.account.proxyUrl,
        });
      }
    }
    if (!res.ok) return '';
    const planName = parseAgyQuotaPayloads({ codeAssist: res.data }).planName;
    if (planName.length > 0) planNameCache.set(input.account.accountId, planName);
    return planName;
  } catch {
    return '';
  }
}


// ======================================= 5. 单账号与全量额度查询 =======================================
/** 针对单个物理账号执行额度探测：实机优先调用官方 `agy usage --json`，离线环境走 HTTP 探针路径。 */
async function probeSingleAccount(input: {
  readonly account: DiscoveredAgyAccount;    /** 当前账号 */
  readonly endpointBase: string;             /** 额度接口基址 */
  readonly oauthTokenUrl: string;            /** 令牌服务地址 */
  readonly useOfficialCli: boolean;          /** 是否优先使用官方命令行 */
}): Promise<AgyAccountQuotaCard> {
  const { account, endpointBase, oauthTokenUrl, useOfficialCli } = input;
  const now = Date.now();
  const emptyPool: AgyPoolQuota = { fiveHour: null, weekly: null };
  const oauth = readAccountOAuthFile(account);

  // 1. 实机首选路径：直接调用该账号官方 `agyX.exe usage --json` + 并行补全套餐徽章
  if (useOfficialCli && account.executablePath.length > 0 && fs.existsSync(account.executablePath)) {
    const [cliRes, planName] = await Promise.all([
      runAgyCliUsageJson(account),
      resolveAccountPlanName({ account, oauth, endpointBase, oauthTokenUrl }),
    ]);
    const latestOAuth = readAccountOAuthFile(account) ?? oauth;
    const maskedEmail = latestOAuth?.maskedEmail ?? '';
    if (cliRes.ok) {
      return {
        accountId: account.accountId, executableName: account.executableName,
        acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
        proxyLabel: account.proxyLabel, maskedEmail, planName,
        status: 'ok', errorMessage: '', claude: cliRes.claude, gemini: cliRes.gemini, updatedAt: Date.now(),
      };
    }
    let status: AgyAccountQuotaCard['status'] = 'network_error';
    if (latestOAuth === null) status = 'no_token';
    else if (cliRes.isAuthErr) status = 'auth_error';
    return {
      accountId: account.accountId, executableName: account.executableName,
      acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
      proxyLabel: account.proxyLabel, maskedEmail, planName,
      status, errorMessage: cliRes.errorMessage, claude: emptyPool, gemini: emptyPool, updatedAt: Date.now(),
    };
  }


  // 2. 离线测试或无可执行文件回退路径：走 Cloud Code HTTP 端点查询
  if (oauth === null || (oauth.accessToken.length === 0 && oauth.refreshToken.length === 0)) {
    return {
      accountId: account.accountId, executableName: account.executableName,
      acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
      proxyLabel: account.proxyLabel, maskedEmail: '', planName: '',
      status: 'no_token', errorMessage: '未检测到本地 Antigravity OAuth 登录凭证',
      claude: emptyPool, gemini: emptyPool, updatedAt: now,
    };
  }
  const memCached = refreshedTokenCache.get(account.accountId);
  const usingMemToken = memCached !== undefined && now < memCached.expiresAt;
  let token = usingMemToken ? memCached.accessToken : oauth.accessToken;
  const expiresSoon = oauth.expiryMs > 0 && oauth.expiryMs - now < 60_000;
  const needsPreRefresh = !usingMemToken && (token.length === 0 || expiresSoon);
  if (needsPreRefresh && oauth.refreshToken.length > 0) {
    const fresh = await refreshAccessTokenInMemory({ account, refreshToken: oauth.refreshToken, oauthTokenUrl });
    if (fresh.length > 0) token = fresh;
  }
  if (token.length === 0) {
    return {
      accountId: account.accountId, executableName: account.executableName,
      acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
      proxyLabel: account.proxyLabel, maskedEmail: oauth.maskedEmail, planName: '',
      status: 'auth_error', errorMessage: '账号凭证已过期且刷新失败，请重新登录 agy CLI',
      claude: emptyPool, gemini: emptyPool, updatedAt: now,
    };
  }

  const buildHeaders = (tk: string): Record<string, string> => ({
    authorization: `Bearer ${tk}`, 'content-type': 'application/json', 'user-agent': AGY_USER_AGENT,
  });
  const assistPayload = JSON.stringify({
    metadata: { ideType: 'ANTIGRAVITY', platform: 'WINDOWS_AMD64', pluginType: 'GEMINI' },
  });
  try {
    let assistRes = await postJsonWithProxy({
      url: `${endpointBase}/v1internal:loadCodeAssist`, headers: buildHeaders(token),
      body: assistPayload, proxyUrl: account.proxyUrl,
    });
    if (assistRes.status === 401 && oauth.refreshToken.length > 0) {
      const fresh = await refreshAccessTokenInMemory({ account, refreshToken: oauth.refreshToken, oauthTokenUrl });
      if (fresh.length > 0) {
        token = fresh;
        assistRes = await postJsonWithProxy({
          url: `${endpointBase}/v1internal:loadCodeAssist`, headers: buildHeaders(token),
          body: assistPayload, proxyUrl: account.proxyUrl,
        });
      }
    }
    if (!assistRes.ok) {
      const isAuth = assistRes.status === 401 || assistRes.status === 403;
      const reason = isAuth ? '登录态失效' : '查询额度失败';
      return {
        accountId: account.accountId, executableName: account.executableName,
        acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
        proxyLabel: account.proxyLabel, maskedEmail: oauth.maskedEmail, planName: '',
        status: isAuth ? 'auth_error' : 'network_error',
        errorMessage: `${reason}（HTTP ${String(assistRes.status)}）`,
        claude: emptyPool, gemini: emptyPool, updatedAt: Date.now(),
      };
    }
    const assistObj = recordUtils.toPlainObject(assistRes.data);
    const rawProject = assistObj.cloudaicompanionProject;
    let project: string;
    if (typeof rawProject === 'string') project = rawProject.trim();
    else project = recordUtils.readStringField({ record: recordUtils.toPlainObject(rawProject), keys: ['id'] });
    const reqBody = JSON.stringify(project.length > 0 ? { project } : {});
    const request = { headers: buildHeaders(token), body: reqBody, proxyUrl: account.proxyUrl };
    const [summaryRes, modelsRes] = await Promise.all([
      postJsonWithProxy({ url: `${endpointBase}/v1internal:retrieveUserQuotaSummary`, ...request }),
      postJsonWithProxy({ url: `${endpointBase}/v1internal:fetchAvailableModels`, ...request }),
    ]);
    const parsed = parseAgyQuotaPayloads({
      codeAssist: assistRes.data,
      summary: summaryRes.ok ? summaryRes.data : undefined,
      models: modelsRes.ok ? modelsRes.data : undefined,
    });
    return {
      accountId: account.accountId, executableName: account.executableName,
      acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
      proxyLabel: account.proxyLabel, maskedEmail: oauth.maskedEmail, planName: parsed.planName,
      status: 'ok', errorMessage: '', claude: parsed.claude, gemini: parsed.gemini, updatedAt: Date.now(),
    };
  } catch {
    return {
      accountId: account.accountId, executableName: account.executableName,
      acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
      proxyLabel: account.proxyLabel, maskedEmail: oauth.maskedEmail, planName: '',
      status: 'network_error', errorMessage: '连接上游额度服务超时或代理不可达',
      claude: emptyPool, gemini: emptyPool, updatedAt: Date.now(),
    };
  }
}


/** 并发探测全部 Antigravity 物理账号的双池实时额度（60 秒内存缓存 + 并发请求去重）。 */
export async function probeAgyAccountsQuota(input: {
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** config.yaml 中的供应商映射 */
  readonly forceRefresh?: boolean;                                 /** 是否穿透 60 秒缓存强制重查 */
  readonly endpointBase?: string;                                  /** 可选 Cloud Code 基址覆盖 */
  readonly oauthTokenUrl?: string;                                 /** 可选 OAuth 令牌端点覆盖 */
}): Promise<AgyQuotaSummaryResult> {
  const accounts = discoverAgyAccounts(input.providers);
  const envBase = process.env.JIMUBOTS_AGY_CLOUDCODE_BASE?.trim() ?? '';
  const envOAuth = process.env.JIMUBOTS_AGY_OAUTH_TOKEN_URL?.trim() ?? '';
  const hasEndpointOverride = (input.endpointBase?.trim().length ?? 0) > 0 || envBase.length > 0;
  const endpointBase = (input.endpointBase?.trim() || envBase || DEFAULT_CLOUDCODE_BASE).replace(/\/+$/u, '');
  const oauthTokenUrl = input.oauthTokenUrl?.trim() || envOAuth || DEFAULT_OAUTH_TOKEN_URL;
  const accountKeys = accounts.map((a) => [
    a.accountId, a.acpProviders.join(','), a.cliProviders.join(','), a.proxyLabel,
  ].join(':'));
  const cacheKey = [endpointBase, accountKeys.join('|')].join('|');
  const now = Date.now();
  if (input.forceRefresh !== true && quotaCache !== null && quotaCache.key === cacheKey && now < quotaCache.expiresAt) {
    return { ...quotaCache.result, cached: true };
  }
  if (inFlightProbe !== null && inFlightProbe.key === cacheKey) {
    return inFlightProbe.promise;
  }

  const runPromise = (async (): Promise<AgyQuotaSummaryResult> => {
    const cards = await Promise.all(
      accounts.map((account) => probeSingleAccount({
        account, endpointBase, oauthTokenUrl, useOfficialCli: !hasEndpointOverride,
      })),
    );
    let totalAcpProviders = 0;
    let totalCliProviders = 0;
    for (const a of accounts) {
      totalAcpProviders += a.acpProviders.length;
      totalCliProviders += a.cliProviders.length;
    }
    const result: AgyQuotaSummaryResult = {
      totalAccounts: accounts.length, totalAcpProviders, totalCliProviders,
      cached: false, fetchedAt: Date.now(), accounts: cards,
    };
    quotaCache = { key: cacheKey, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS, result };
    return result;
  })().finally(() => {
    if (inFlightProbe?.key === cacheKey) inFlightProbe = null;
  });

  inFlightProbe = { key: cacheKey, promise: runPromise };
  return runPromise;
}
