/** 按物理账号合并 AGY 通道。优先查询官方 CLI，保留 HTTP 回退，只向 Web 返回脱敏后的额度卡片。 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProviderConfig } from '../types/Types.ts';
import * as recordUtils from './RecordUtils.ts';


// ======================================= 1. 额度类型与缓存 =======================================
const DEFAULT_CLOUDCODE_BASE = 'https://cloudcode-pa.googleapis.com';
const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AGY_OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const CLIENT_SECRET_RE = /GOCSPX-[A-Za-z0-9_-]{28}/gu;
const AGY_USER_AGENT = 'antigravity/1.5.28 windows/amd64';
const REQUEST_TIMEOUT_MS = 8_000;
const CLI_USAGE_TIMEOUT_MS = 22_000;
const QUOTA_CACHE_TTL_MS = 60_000;
const OAUTH_TOKEN_FILENAMES = ['antigravity-oauth-token-unified', 'antigravity-oauth-token'] as const;
const EMPTY_POOL: AgyPoolQuota = { fiveHour: null, weekly: null };
const ASSIST_PAYLOAD = JSON.stringify({
  metadata: { ideType: 'ANTIGRAVITY', platform: 'WINDOWS_AMD64', pluginType: 'GEMINI' },
});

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
  readonly planName?: string;               /** 配置明确声明的物理账号套餐 */
}

/** 官方 CLI 响应与脱敏错误信息。 */
interface CliUsageResult {
  readonly ok: boolean;             /** 子进程是否成功返回有效双池数据 */
  readonly gemini: AgyPoolQuota;    /** Gemini Models 双窗口额度 */
  readonly claude: AgyPoolQuota;    /** Claude and GPT 双窗口额度 */
  readonly isAuthErr: boolean;      /** 错误是否属于未登录/认证失效 */
  readonly errorMessage: string;    /** 安全脱敏中文错误摘要 */
}

/** 本地读取到的 OAuth 凭证摘要。 */
interface AccountOAuthInfo {
  readonly accessToken: string;     /** 当前访问令牌 */
  readonly refreshToken: string;    /** 刷新令牌 */
  readonly expiryMs: number;        /** 过期毫秒时间戳（未知为 0） */
  readonly maskedEmail: string;     /** 脱敏邮箱 */
  readonly planName?: string;       /** 本地缓存的订阅套餐展示名（如 Google AI Ultra） */
}

const binarySecretCache = new Map<string, readonly string[]>();
let verifiedClientSecret = '';
const refreshedTokenCache = new Map<string, { readonly accessToken: string; readonly expiresAt: number }>();
const planNameCache = new Map<string, string>();
let quotaCache:
  { readonly key: string; readonly expiresAt: number; readonly result: AgyQuotaSummaryResult } | null = null;
let inFlightProbe: { readonly key: string; readonly promise: Promise<AgyQuotaSummaryResult> } | null = null;

/** 从记录安全读取字符串字段。 */
function str(record: Record<string, unknown>, keys: readonly string[]): string {
  return recordUtils.readStringField({ record, keys });
}

/** 构造统一格式的单账号脱敏额度卡片。 */
function makeCard(
  account: DiscoveredAgyAccount,
  opts: Pick<AgyAccountQuotaCard, 'status'> & Partial<Omit<AgyAccountQuotaCard, 'status'>>,
): AgyAccountQuotaCard {
  return {
    accountId: account.accountId, executableName: account.executableName,
    acpProviders: account.acpProviders, cliProviders: account.cliProviders, models: account.models,
    proxyLabel: account.proxyLabel, maskedEmail: opts.maskedEmail ?? '', planName: opts.planName ?? '',
    status: opts.status, errorMessage: opts.errorMessage ?? '',
    claude: opts.claude ?? EMPTY_POOL, gemini: opts.gemini ?? EMPTY_POOL, updatedAt: opts.updatedAt ?? Date.now(),
  };
}


// ======================================= 2. 账号归并与额度解析 =======================================
/** 规范化供应商 HTTP(S) 代理配置并返回展示标签。 */
function parseProxySetting(rawProxy: string | undefined) {
  const clean = typeof rawProxy === 'string' ? rawProxy.trim() : '';
  if (clean.length === 0 || /^(?:direct|none)$/iu.test(clean) || !/^https?:\/\//iu.test(clean)) {
    return { proxyUrl: undefined as string | undefined, proxyLabel: '直连' };
  }
  try {
    const parsed = new URL(clean);
    const label = parsed.port.length > 0 ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return { proxyUrl: clean as string | undefined, proxyLabel: label };
  } catch { return { proxyUrl: undefined as string | undefined, proxyLabel: '直连' }; }
}

/** 对邮箱执行安全脱敏（如 `ro***@gmail.com`）。 */
export function maskAccountEmail(rawEmail: string): string {
  const clean = rawEmail.trim();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0 || atIdx >= clean.length - 1) return '';
  const local = clean.slice(0, atIdx);
  return `${local.slice(0, local.length >= 2 ? 2 : 1)}***@${clean.slice(atIdx + 1)}`;
}

/** 从供应商 `baseUrl` 推导 Antigravity 物理账号根目录与短标识。 */
function resolveAccountRootFromBaseUrl(providerId: string, baseUrl: string) {
  const cleanPath = baseUrl.trim();
  if (cleanPath.length === 0) {
    return {
      groupKey: `id:${providerId}`, accountId: providerId, accountRoot: '',
      executablePath: '', executableName: 'agy.exe',
    };
  }
  const normalized = path.resolve(cleanPath);
  const parentDir = path.dirname(normalized);
  let accountRoot = parentDir;
  if (path.basename(parentDir).toLowerCase() === 'bin') accountRoot = path.dirname(parentDir);
  const rawBaseName = path.basename(accountRoot).trim();
  const safeId = rawBaseName.length > 0 && !/[:\\/]/u.test(rawBaseName) ? rawBaseName : providerId;
  const groupKey = process.platform === 'win32' ? accountRoot.toLowerCase() : accountRoot;
  return {
    groupKey, accountId: safeId, accountRoot,
    executablePath: normalized, executableName: path.basename(normalized) || 'agy.exe',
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
    const plan = prov.planName?.trim() || prov.plan_name?.trim();
    if (plan && !entry.planName) {
      entry = { ...entry, planName: plan };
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
  let cleanReset: string | null = null;
  if (typeof resetTime === 'string' && resetTime.trim().length > 0) cleanReset = resetTime.trim();
  const base: AgyQuotaWindow = {
    remainingFraction: clamped, remainingPercent: Math.round(clamped * 100), resetTime: cleanReset,
  };
  if (typeof note === 'string' && note.trim().length > 0) return { ...base, note: note.trim().slice(0, 160) };
  return base;
}

/** 解析官方 `agy usage --json` 标准输出，提取 Gemini 与 Claude 双池周度与 5 小时窗口额度。 */
export function parseAgyCliUsageJson(rawStdout: string): {
  readonly ok: boolean;             /** 是否解析出有效官方分组额度 */
  readonly gemini: AgyPoolQuota;    /** Gemini Models 双窗口额度 */
  readonly claude: AgyPoolQuota;    /** Claude and GPT 双窗口额度 */
} {
  const clean = rawStdout.trim();
  if (clean.length === 0) return { ok: false, gemini: EMPTY_POOL, claude: EMPTY_POOL };
  let root: Record<string, unknown> = {};
  try {
    root = recordUtils.toPlainObject(JSON.parse(clean) as unknown);
  } catch {
    const lines = clean.split(/\r?\n/gu);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? '').trim();
      if (!line.startsWith('{')) continue;
      try { root = recordUtils.toPlainObject(JSON.parse(line) as unknown); break; } catch { continue; }
    }
  }
  const cmdData = recordUtils.toPlainObject(recordUtils.toPlainObject(root.command).data);
  const rawGroups = Array.isArray(cmdData.groups) ? cmdData.groups : root.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    return { ok: false, gemini: EMPTY_POOL, claude: EMPTY_POOL };
  }
  let gemini5h: AgyQuotaWindow | null = null;
  let geminiWeekly: AgyQuotaWindow | null = null;
  let claude5h: AgyQuotaWindow | null = null;
  let claudeWeekly: AgyQuotaWindow | null = null;
  for (const rawGroup of rawGroups) {
    const grp = recordUtils.toPlainObject(rawGroup);
    const grpName = str(grp, ['name', 'displayName']).toLowerCase();
    for (const rawBucket of Array.isArray(grp.buckets) ? grp.buckets : []) {
      const b = recordUtils.toPlainObject(rawBucket);
      const id = str(b, ['id', 'bucketId']).toLowerCase();
      const winKind = str(b, ['window']).toLowerCase();
      const win = buildQuotaWindow(readBucketFraction(b), readBucketResetTime(b), str(b, ['description']));
      if (win === null) continue;
      const isGemini = /^gemini(?:-|$)/u.test(id) || grpName.includes('gemini');
      const isClaude = /^(?:3p|claude)(?:-|$)/u.test(id) || grpName.includes('claude') || grpName === '3p';
      const isWeekly = winKind === 'weekly' || id.endsWith('-weekly') || id.endsWith('-week');
      const is5h = winKind === '5h' || id.endsWith('-5h');
      if (isGemini && isWeekly) geminiWeekly = win;
      else if (isGemini && is5h) gemini5h = win;
      else if (isClaude && isWeekly) claudeWeekly = win;
      else if (isClaude && is5h) claude5h = win;
    }
  }
  const ok = gemini5h !== null || geminiWeekly !== null || claude5h !== null || claudeWeekly !== null;
  return {
    ok, gemini: { fiveHour: gemini5h, weekly: geminiWeekly }, claude: { fiveHour: claude5h, weekly: claudeWeekly },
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
    const quotaInfo = recordUtils.toPlainObject(recordUtils.toPlainObject(rawMeta).quotaInfo);
    const win = buildQuotaWindow(quotaInfo.remainingFraction, quotaInfo.resetTime);
    if (win === null) continue;
    if (chosen === null) { chosen = win; continue; }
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
  const merged: AgyQuotaWindow = {
    remainingFraction: primary.remainingFraction ?? fallback.remainingFraction,
    remainingPercent: primary.remainingPercent ?? fallback.remainingPercent,
    resetTime: primary.resetTime ?? fallback.resetTime,
  };
  return primary.note ? { ...merged, note: primary.note } : merged;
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
  const direct = str(rec, ['resetTime', 'reset_time']);
  if (direct.length > 0) return direct;
  const rawSec = recordUtils.toPlainObject(rec.resetTime ?? rec.reset_time).seconds;
  if (typeof rawSec === 'number' || typeof rawSec === 'string') {
    const sec = Number(rawSec);
    if (Number.isFinite(sec) && sec > 0 && sec <= 8.64e12) return new Date(sec * 1000).toISOString();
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
  const assistObj = recordUtils.toPlainObject(input.codeAssist);
  const planName = str(recordUtils.toPlainObject(assistObj.paidTier), ['name'])
    || str(recordUtils.toPlainObject(assistObj.currentTier), ['name']);
  const summaryObj = recordUtils.toPlainObject(input.summary);
  const groups: unknown[] = Array.isArray(summaryObj.groups) ? summaryObj.groups : [];
  const bucketMap = new Map<string, AgyQuotaWindow>();
  for (const group of [summaryObj, ...groups]) {
    const { buckets } = recordUtils.toPlainObject(group);
    if (!Array.isArray(buckets)) continue;
    for (const rawItem of buckets) {
      const rec = recordUtils.toPlainObject(rawItem);
      const bucketId = str(rec, ['bucketId', 'id', 'modelGroup']).toLowerCase();
      if (bucketId.length === 0) continue;
      const win = buildQuotaWindow(readBucketFraction(rec), readBucketResetTime(rec), str(rec, ['description']));
      if (win !== null) bucketMap.set(bucketId, win);
    }
  }
  const modelsMap = recordUtils.toPlainObject(recordUtils.toPlainObject(input.models).models);
  const claudeBucket = bucketMap.get('3p-5h') ?? bucketMap.get('claude-5h') ?? null;
  const claude5h = mergeWindowWithFallback(claudeBucket, pickModelPoolWindow(modelsMap, (k) => k.includes('claude')));
  const claudeWeekly = bucketMap.get('3p-weekly') ?? bucketMap.get('claude-weekly') ?? null;
  const gemini5h = mergeWindowWithFallback(
    bucketMap.get('gemini-5h') ?? null,
    pickModelPoolWindow(modelsMap, (k) => k.includes('gemini')),
  );
  return {
    planName,
    claude: { fiveHour: claude5h, weekly: claudeWeekly },
    gemini: { fiveHour: gemini5h, weekly: bucketMap.get('gemini-weekly') ?? null },
  };
}


// ======================================= 3. 官方 CLI 查询 =======================================
/** 异步调用账号专属 `agyX.exe usage --json` 获取与客户端 `View Usage` 1:1 一致的真实双池额度。 */
function runAgyCliUsageJson(account: DiscoveredAgyAccount): Promise<CliUsageResult> {
  return new Promise((resolve) => {
    const env = recordUtils.buildProxyChildEnv(account.proxyUrl, true);
    const home = path.join(account.accountRoot, 'home');
    if (account.accountRoot && fs.existsSync(home)) {
      env.HOME = home;
      if (process.platform === 'win32') env.USERPROFILE = home;
    }
    const windowsScript = process.platform === 'win32' && /\.sh$/iu.test(account.executablePath);
    const command = windowsScript ? 'bash.exe' : account.executablePath;
    const args = ['usage', '--json'];
    if (windowsScript) args.unshift('--', account.executablePath);
    const child = childProcess.spawn(command, args, {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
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
    const failCli = (errorMessage: string, isAuthErr = false): void => {
      finish({ ok: false, gemini: EMPTY_POOL, claude: EMPTY_POOL, isAuthErr, errorMessage });
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
          const killArgs = ['/PID', String(child.pid), '/T', '/F'];
          childProcess.spawn('taskkill', killArgs, { windowsHide: true, stdio: 'ignore' });
        } else child.kill('SIGKILL');
      } catch { /* 忽略清理异常 */ }
      failCli('查询原生 agy usage 超时，请检查代理连通性');
    }, CLI_USAGE_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => { failCli('无法启动本地 agy CLI 查询额度'); });
    child.on('close', (code) => {
      const parsed = parseAgyCliUsageJson(stdout);
      if (code === 0 && parsed.ok) {
        finish({ ok: true, gemini: parsed.gemini, claude: parsed.claude, isAuthErr: false, errorMessage: '' });
        return;
      }
      const errLow = `${stderr} ${stdout}`.toLowerCase();
      const isAuthErr = /unauth|login|credential|token|401|403|sign in/u.test(errLow);
      let msg = isAuthErr ? '登录态失效，请重新登录 agy CLI' : `查询原生额度失败（退出码 ${String(code ?? -1)}）`;
      if (/eligibility check failed|not currently available in your location/u.test(errLow)) {
        msg = '账号地区受限：Google 判定该账号当前不可用（Eligibility check failed）';
      } else if (/timeout|dial|proxy/u.test(errLow)) msg = '代理连接超时，未能拉取原生额度';
      failCli(msg, isAuthErr);
    });
  });
}


// ======================================= 4. 登录状态与套餐查询 =======================================
/** 只读实际套餐，allowedTiers 和 ineligibleTiers 是可选项，不能证明当前订阅。 */
function readPlanField(raw: Record<string, unknown>): string {
  return str(recordUtils.toPlainObject(raw.paidTier), ['name'])
    || str(raw, ['tier_display_name', 'tierDisplayName', 'plan_name', 'planName', 'subscription_name'])
    || str(recordUtils.toPlainObject(raw.tier), ['name'])
    || str(recordUtils.toPlainObject(raw.subscription), ['name']);
}


/** 只读取账号目录内显式声明的套餐名，不执行脚本或加载其余环境变量。 */
function readConfiguredPlan(account: DiscoveredAgyAccount): string {
  if (account.planName) return account.planName;
  if (!account.accountRoot) return '';
  try {
    const envFile = path.join(account.accountRoot, '.env');
    const stat = fs.lstatSync(envFile);
    if (!stat.isFile() || stat.size > 64 * 1024) return '';
    const line = /^(?:[ \t]*export\s+)?[ \t]*AGY_PLAN_NAME[ \t]*=[ \t]*(.+)$/mu;
    const value = line.exec(fs.readFileSync(envFile, 'utf8'))?.[1]?.trim() ?? '';
    return value.replace(/\s+#.*$/u, '').replace(/^(['"])(.*)\1$/u, '$2').trim().slice(0, 120);
  } catch { return ''; }
}


/** 只把上游或登录文件明确返回的套餐写入私有目录，推断结果不参与缓存。 */
function resolvePlanFallback(account: DiscoveredAgyAccount, maskedEmail: string, authoritative: string): string {
  const configured = readConfiguredPlan(account);
  const key = JSON.stringify([account.accountRoot, account.accountId, maskedEmail]);
  if (authoritative) planNameCache.set(key, authoritative);
  if (!account.accountRoot) return authoritative || configured || planNameCache.get(key) || '';
  const dir = path.join(account.accountRoot, 'home', '.gemini', 'antigravity-cli');
  const file = path.join(dir, '.xgai-plan-cache.json');
  if (authoritative) {
    const data = { accountId: account.accountId, maskedEmail, planName: authoritative };
    const tmp = file + '.' + recordUtils.generateId20() + '.tmp';
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* 缓存不可写不影响额度接口 */ }
    }
    return authoritative;
  }
  if (configured) return configured;
  const cached = planNameCache.get(key);
  if (cached) return cached;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return '';
    const data = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
    if (data.accountId !== account.accountId || data.maskedEmail !== maskedEmail) return '';
    const name = str(data, ['planName']).slice(0, 120);
    if (name) planNameCache.set(key, name);
    return name;
  } catch { return ''; }
}


/** 定位并读取单个 Antigravity 账号的 OAuth 凭证文件（兼容 1.5.32 unified 与旧文件名）。 */
function readAccountOAuthFile(account: DiscoveredAgyAccount): AccountOAuthInfo | null {
  const candidates: string[] = [];
  if (account.accountRoot.length > 0) {
    const cliDir = path.join(account.accountRoot, 'home', '.gemini', 'antigravity-cli');
    for (const fileName of OAUTH_TOKEN_FILENAMES) candidates.push(path.join(cliDir, fileName));
  }
  let userProfile = process.env.USERPROFILE?.trim() ?? '';
  if (userProfile.length === 0) userProfile = process.env.HOME?.trim() ?? '';
  if (userProfile.length > 0 && candidates.length === 0) {
    const cliDir = path.join(userProfile, '.gemini', 'antigravity-cli');
    for (const fileName of OAUTH_TOKEN_FILENAMES) candidates.push(path.join(cliDir, fileName));
  }
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const raw = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown);
      const tokenObj = recordUtils.toPlainObject(raw.token);
      const expiryRaw = str(tokenObj, ['expiry', 'expiry_date']);
      const parsedExpiry = expiryRaw.length > 0 ? Date.parse(expiryRaw) : 0;
      const planName = readPlanField(raw) || readPlanField(recordUtils.toPlainObject(raw.unified));
      const base: AccountOAuthInfo = {
        accessToken: str(tokenObj, ['access_token', 'accessToken']),
        refreshToken: str(tokenObj, ['refresh_token', 'refreshToken']),
        expiryMs: Number.isFinite(parsedExpiry) ? parsedExpiry : 0,
        maskedEmail: maskAccountEmail(str(raw, ['id_token_email', 'email'])),
      };
      if (planName.length > 0) return { ...base, planName };
      return base;
    } catch { return null; }
  }
  return null;
}

/** 从文本中提取全部定长 OAuth 密钥并去重追加。 */
function collectSecretsFromText(text: string, out: string[]): void {
  for (const m of text.matchAll(CLIENT_SECRET_RE)) {
    if (m[0] && !out.includes(m[0])) out.push(m[0]);
  }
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
      collectSecretsFromText(chunkText, found);
      tail = chunkText.slice(-64);
    }
  } catch { /* 忽略不可读文件 */ } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 忽略关闭异常 */ }
    }
  }
  binarySecretCache.set(binPath, found);
  return found;
}

/** 从本机已安装 IDE 主脚本中读取紧邻客户端 ID 的 OAuth 密钥并缓存。 */
function readIdeMainSecrets(): readonly string[] {
  const localAppData = process.env.LOCALAPPDATA?.trim() ?? '';
  if (localAppData.length === 0) return [];
  const ideMain = path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'out', 'main.js');
  if (!fs.existsSync(ideMain)) return [];
  const cachedIde = binarySecretCache.get(ideMain);
  if (cachedIde !== undefined) return cachedIde;
  const ideSecrets: string[] = [];
  try {
    const text = fs.readFileSync(ideMain, 'latin1');
    const idx = text.indexOf(AGY_OAUTH_CLIENT_ID);
    if (idx >= 0) collectSecretsFromText(text.slice(idx, idx + 400), ideSecrets);
  } catch { /* 忽略 */ }
  binarySecretCache.set(ideMain, ideSecrets);
  return ideSecrets;
}

/** 从本机已安装 IDE 主脚本与账号 `agy.exe` 二进制中收集 OAuth 客户端密钥候选（按可信度排序并缓存）。 */
function discoverClientSecretsFromBinary(account: DiscoveredAgyAccount): readonly string[] {
  const ordered: string[] = [];
  const pushUnique = (val: string): void => { if (val.length > 0 && !ordered.includes(val)) ordered.push(val); };
  if (verifiedClientSecret.length > 0) pushUnique(verifiedClientSecret);
  for (const s of readIdeMainSecrets()) pushUnique(s);
  const resolvedSrc = cliSource(account);
  const exeCandidates = [
    account.accountRoot.length > 0 ? path.join(account.accountRoot, 'bin', 'agy.exe') : '',
    account.accountRoot.length > 0 ? path.resolve(account.accountRoot, '..', 'bin', 'agy') : '',
    resolvedSrc,
    account.executablePath,
  ].filter((p) => p.length > 0 && fs.existsSync(p));
  for (const binPath of exeCandidates) {
    for (const s of scanSecretsInFileChunked(binPath)) pushUnique(s);
  }
  return ordered;
}

/** 构造带可选代理与超时信号的 `fetch` 请求辅助。 */
async function postJsonWithProxy(
  url: string, headers: Record<string, string>, body: string, proxyUrl: string | undefined,
) {
  const fetchInit: RequestInit & { proxy?: string } = {
    method: 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (proxyUrl !== undefined) fetchInit.proxy = proxyUrl;
  const res = await fetch(url, fetchInit);
  const rawText = await res.text();
  let parsed: unknown = {};
  if (rawText.trim().length > 0) {
    try { parsed = JSON.parse(rawText); } catch { parsed = {}; }
  }
  return { ok: res.ok, status: res.status, data: parsed };
}

/** 构造 Cloud Code API 标准 Bearer 请求头。 */
function buildBearerHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': AGY_USER_AGENT };
}

/** 在内存中用 `refresh_token` 换取最新 `access_token`（不修改磁盘凭证文件）。 */
async function refreshAccessTokenInMemory(
  account: DiscoveredAgyAccount, refreshToken: string, oauthTokenUrl: string,
): Promise<string> {
  if (refreshToken.length === 0) return '';
  for (const secret of discoverClientSecretsFromBinary(account)) {
    const form = new URLSearchParams({
      client_id: AGY_OAUTH_CLIENT_ID, client_secret: secret, refresh_token: refreshToken, grant_type: 'refresh_token',
    });
    try {
      const res = await postJsonWithProxy(
        oauthTokenUrl, { 'content-type': 'application/x-www-form-urlencoded' }, form.toString(), account.proxyUrl,
      );
      if (!res.ok) continue;
      const bodyObj = recordUtils.toPlainObject(res.data);
      const token = str(bodyObj, ['access_token']);
      if (token.length > 0) {
        verifiedClientSecret = secret;
        const seconds = bodyObj.expires_in;
        const valid = typeof seconds === 'number' && Number.isFinite(seconds);
        const expiresIn = valid ? Math.max(180, seconds - 120) : 3000;
        refreshedTokenCache.set(account.executablePath || account.accountId, {
          accessToken: token, expiresAt: Date.now() + expiresIn * 1000,
        });
        return token;
      }
    } catch { continue; }
  }
  return '';
}

/** 解析当前可用访问令牌（优先内存缓存，临期或缺失时在内存中刷新）。 */
async function resolveValidToken(
  account: DiscoveredAgyAccount, oauth: AccountOAuthInfo, oauthTokenUrl: string,
): Promise<string> {
  const now = Date.now();
  const memCached = refreshedTokenCache.get(account.executablePath || account.accountId);
  const usingMemToken = memCached !== undefined && now < memCached.expiresAt;
  let token = usingMemToken ? memCached.accessToken : oauth.accessToken;
  const expiresSoon = oauth.expiryMs > 0 && oauth.expiryMs - now < 60_000;
  if (!usingMemToken && (token.length === 0 || expiresSoon) && oauth.refreshToken.length > 0) {
    const fresh = await refreshAccessTokenInMemory(account, oauth.refreshToken, oauthTokenUrl);
    if (fresh.length > 0) token = fresh;
  }
  return token;
}

/** 调用 `loadCodeAssist` 并在遇到 HTTP 401 时自动刷新令牌重试一次。 */
async function postLoadCodeAssistWithRetry(
  account: DiscoveredAgyAccount, oauth: AccountOAuthInfo, endpointBase: string,
  oauthTokenUrl: string, initialToken: string,
) {
  const url = `${endpointBase}/v1internal:loadCodeAssist`;
  const callAssist = (tok: string) => postJsonWithProxy(url, buildBearerHeaders(tok), ASSIST_PAYLOAD, account.proxyUrl);
  let token = initialToken;
  let res = await callAssist(token);
  if (res.status === 401 && oauth.refreshToken.length > 0) {
    const fresh = await refreshAccessTokenInMemory(account, oauth.refreshToken, oauthTokenUrl);
    if (fresh.length > 0) { token = fresh; res = await callAssist(token); }
  }
  return { res, token };
}

/** CLI 自行管理刷新。并行查询只读对应时刻的访问令牌，不与包装器并发续期。 */
async function resolveAccountPlanName(
  account: DiscoveredAgyAccount, oauth: AccountOAuthInfo | null, endpointBase: string,
): Promise<string> {
  if (!oauth?.accessToken) return '';
  try {
    const url = endpointBase + '/v1internal:loadCodeAssist';
    const res = await postJsonWithProxy(url, buildBearerHeaders(oauth.accessToken), ASSIST_PAYLOAD, account.proxyUrl);
    if (!res.ok) return '';
    return parseAgyQuotaPayloads({ codeAssist: res.data }).planName;
  } catch { return ''; }
}


// ======================================= 5. 单账号与全量额度查询 =======================================
type UsageReader = (account: DiscoveredAgyAccount) => Promise<CliUsageResult>;


/** 从小型包装脚本提取底层指向的真实 CLI 或共享启动器路径。 */
function resolveWrapperTarget(scriptPath: string): string | undefined {
  const info = fs.statSync(scriptPath);
  if (!info.isFile() || info.size > 64 * 1024) return undefined;
  const script = fs.readFileSync(scriptPath, 'utf8');
  if (!script.startsWith('#!')) return undefined;
  const base = path.dirname(scriptPath);
  const execTarget = /(?:^|\s)exec\s+["']?([^\s"'$]+)["']?(?:\s|$)/mu.exec(script)?.[1];
  const binMatch = /TARGET_BIN=["']?\$\{AGY_BIN:-([^}"']+)\}["']?/u.exec(script)?.[1];
  const candidates = [
    execTarget ? path.resolve(base, execTarget) : '',
    binMatch?.startsWith('/') ? binMatch : '',
    path.resolve(base, '../bin/agy'),
    path.resolve(base, '../../bin/agy'),
    path.resolve(base, 'agy.exe'),
  ].filter((p) => p.length > 0 && fs.existsSync(p));
  return candidates[0] ? fs.realpathSync(candidates[0]) : undefined;
}


/** 解析账号包装器指向的 CLI 实体，供同批次账号比对程序来源，不执行包装脚本的任何命令。 */
function cliSource(account: DiscoveredAgyAccount): string {
  try {
    let current = fs.realpathSync(account.executablePath);
    for (let hop = 0; hop < 2; hop += 1) {
      const next = resolveWrapperTarget(current);
      if (!next || next === current) break;
      current = next;
    }
    return current;
  } catch { return account.executablePath; }
}


/** 未使用的窗口可能没有下次重置时间，按 CLI 的窗口类型确认四个桶均存在。 */
function hasPaidWindows(card: AgyAccountQuotaCard): boolean {
  return card.status === 'ok' && [card.gemini, card.claude].every((pool) =>
    pool.fiveHour !== null && pool.weekly !== null);
}


/** 按同源已解析付费套餐、旗舰模型和四个窗口的顺序补全显示，绝不将推断写入缓存。 */
function inferBatchPlans(cards: AgyAccountQuotaCard[], sources: Map<string, string>): AgyAccountQuotaCard[] {
  const sourceOf = (card: AgyAccountQuotaCard) => sources.get(card.acpProviders[0] ?? card.cliProviders[0]);
  return cards.map((card) => {
    const source = sourceOf(card);
    if (!source || card.planName || !hasPaidWindows(card)) return card;
    const peers = cards.filter((other) => sourceOf(other) === source && hasPaidWindows(other));
    const paid = peers.map((other) => other.planName).filter((name) => /\b(?:ultra|pro|premium)\b/iu.test(name));
    if (new Set(paid).size === 1) return { ...card, planName: paid[0] };
    const flagship = card.models.some((id) => /claude.*opus|gemini.*pro.*(?:high|max|ultra)/iu.test(id));
    if (flagship) return { ...card, planName: 'Google AI Ultra' };
    return card;
  });
}


/** 针对单个物理账号执行额度探测：实机优先调用官方 `agy usage --json`，离线环境走 HTTP 探针路径。 */
async function probeSingleAccount(
  account: DiscoveredAgyAccount, endpointBase: string, oauthTokenUrl: string,
  readUsage: UsageReader | undefined, sources: Map<string, string>,
): Promise<AgyAccountQuotaCard> {
  const oauth = readAccountOAuthFile(account);

  // 1. 实机首选路径：直接调用该账号官方 `agyX.exe usage --json` + 并行补全套餐徽章
  if (readUsage && account.executablePath.length > 0 && fs.existsSync(account.executablePath)) {
    const [cliRes, fetchedPlan] = await Promise.all([
      readUsage(account), resolveAccountPlanName(account, oauth, endpointBase),
    ]);
    const latestOAuth = readAccountOAuthFile(account) ?? oauth;
    const maskedEmail = latestOAuth?.maskedEmail ?? '';
    const switched = !!oauth && oauth.maskedEmail !== maskedEmail;
    let upstreamPlan = switched ? '' : fetchedPlan;
    const changed = latestOAuth?.accessToken !== oauth?.accessToken
      || latestOAuth?.refreshToken !== oauth?.refreshToken;
    if (cliRes.ok && !upstreamPlan && (changed || switched)) {
      refreshedTokenCache.delete(account.executablePath || account.accountId);
      upstreamPlan = await resolveAccountPlanName(account, latestOAuth, endpointBase);
    }
    const planName = resolvePlanFallback(account, maskedEmail, upstreamPlan || latestOAuth?.planName || '');
    if (cliRes.ok) {
      sources.set(account.acpProviders[0] ?? account.cliProviders[0], cliSource(account));
      return makeCard(account, { status: 'ok', maskedEmail, planName, claude: cliRes.claude, gemini: cliRes.gemini });
    }
    let status: AgyAccountQuotaCard['status'] = 'network_error';
    if (latestOAuth === null) status = 'no_token';
    else if (cliRes.isAuthErr) status = 'auth_error';
    return makeCard(account, { status, errorMessage: cliRes.errorMessage, maskedEmail, planName });
  }

  // 2. 离线测试或无可执行文件回退路径：走 Cloud Code HTTP 端点查询
  if (oauth === null || (oauth.accessToken.length === 0 && oauth.refreshToken.length === 0)) {
    const maskedEmail = oauth?.maskedEmail ?? '';
    const planName = resolvePlanFallback(account, maskedEmail, oauth?.planName || '');
    return makeCard(account, {
      status: 'no_token', maskedEmail, planName, errorMessage: '未检测到本地 Antigravity OAuth 登录凭证',
    });
  }
  const initialToken = await resolveValidToken(account, oauth, oauthTokenUrl);
  if (initialToken.length === 0) {
    return makeCard(account, {
      status: 'auth_error', maskedEmail: oauth.maskedEmail, errorMessage: '账号凭证已过期且刷新失败，请重新登录 agy CLI',
    });
  }
  try {
    const { res: assistRes, token } = await postLoadCodeAssistWithRetry(
      account, oauth, endpointBase, oauthTokenUrl, initialToken,
    );
    if (!assistRes.ok) {
      const isAuth = assistRes.status === 401 || assistRes.status === 403;
      const reason = isAuth ? '登录态失效' : '查询额度失败';
      return makeCard(account, {
        status: isAuth ? 'auth_error' : 'network_error', maskedEmail: oauth.maskedEmail,
        errorMessage: `${reason}（HTTP ${String(assistRes.status)}）`,
      });
    }
    const rawProject = recordUtils.toPlainObject(assistRes.data).cloudaicompanionProject;
    let project: string;
    if (typeof rawProject === 'string') project = rawProject.trim();
    else project = str(recordUtils.toPlainObject(rawProject), ['id']);
    const reqBody = JSON.stringify(project.length > 0 ? { project } : {});
    const headers = buildBearerHeaders(token);
    const [summaryRes, modelsRes] = await Promise.all([
      postJsonWithProxy(`${endpointBase}/v1internal:retrieveUserQuotaSummary`, headers, reqBody, account.proxyUrl),
      postJsonWithProxy(`${endpointBase}/v1internal:fetchAvailableModels`, headers, reqBody, account.proxyUrl),
    ]);
    const parsed = parseAgyQuotaPayloads({
      codeAssist: assistRes.data,
      summary: summaryRes.ok ? summaryRes.data : undefined,
      models: modelsRes.ok ? modelsRes.data : undefined,
    });
    const planName = resolvePlanFallback(account, oauth.maskedEmail, parsed.planName || oauth.planName || '');
    return makeCard(account, {
      status: 'ok', maskedEmail: oauth.maskedEmail, planName,
      claude: parsed.claude, gemini: parsed.gemini,
    });
  } catch {
    return makeCard(account, {
      status: 'network_error', maskedEmail: oauth.maskedEmail, errorMessage: '连接上游额度服务超时或代理不可达',
    });
  }
}

/** 并发探测全部 Antigravity 物理账号的双池实时额度（60 秒内存缓存 + 并发请求去重）。 */
export async function probeAgyAccountsQuota(input: {
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** config.yaml 中的供应商映射 */
  readonly readUsage?: UsageReader;                                /** 可注入官方额度查询器 */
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
    a.executablePath, a.accountId, a.planName, a.models.join(','), a.acpProviders.join(','),
    a.cliProviders.join(','), a.proxyLabel,
  ].join(':'));
  const cacheKey = `${endpointBase}|${accountKeys.join('|')}`;
  const now = Date.now();
  if (input.forceRefresh !== true && quotaCache !== null && quotaCache.key === cacheKey && now < quotaCache.expiresAt) {
    return { ...quotaCache.result, cached: true };
  }
  if (inFlightProbe !== null && inFlightProbe.key === cacheKey) return inFlightProbe.promise;

  const runPromise = (async (): Promise<AgyQuotaSummaryResult> => {
    const sources = new Map<string, string>();
    const readUsage = input.readUsage ?? (hasEndpointOverride ? undefined : runAgyCliUsageJson);
    const cards = await Promise.all(
      accounts.map((account) => probeSingleAccount(account, endpointBase, oauthTokenUrl, readUsage, sources)),
    );
    const totalAcpProviders = accounts.reduce((sum, a) => sum + a.acpProviders.length, 0);
    const totalCliProviders = accounts.reduce((sum, a) => sum + a.cliProviders.length, 0);
    const result: AgyQuotaSummaryResult = {
      totalAccounts: accounts.length, totalAcpProviders, totalCliProviders,
      cached: false, fetchedAt: Date.now(), accounts: inferBatchPlans(cards, sources),
    };
    quotaCache = { key: cacheKey, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS, result };
    return result;
  })().finally(() => {
    if (inFlightProbe?.key === cacheKey) inFlightProbe = null;
  });

  inFlightProbe = { key: cacheKey, promise: runPromise };
  return runPromise;
}
