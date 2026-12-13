/**
 * JimuBots 零泄露干净仓库导出与安全扫描门禁脚本（`bun scripts/Export_Clean_Release.ts`）：
 * 1. 基于 `git ls-files -z --cached` 精确导出受版本控制的干净源码树，杜绝未跟踪本地配置与私有数据泄露；
 * 2. 支持外部 `.gitignore` 本地私有规则文件（`--rules <path>` 或 `.release-audit.local.json`，若已 Git 跟踪则硬拒绝）；
 * 3. 内置通用脱敏泄露检测器（PEM 私钥、主流 API Key、Tailscale/RFC1918 IP、盘符/用户路径），输出 `LEAK_HITS=<N>` 与 `PARANOIA_HITS=<M>`；
 * 4. 核心导出：`isExcludedRelativePath`、`parseExportArgs`、`loadLocalAuditRules`、`scanDirectoryForLeaks`、`exportCleanRelease`。
 * 上游调用方：发版清理与开源导出门禁流水线。
 */
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

//==========================================================
//  1. 排除清单、类型契约与内置脱敏泄露规则
//==========================================================

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认本地私有规则文件名（严禁被 Git 跟踪）。 */
export const DEFAULT_LOCAL_RULES_FILENAME = '.release-audit.local.json';
/** 导出与扫描阶段强制跳过的目录名集合。 */
export const EXCLUDED_DIR_NAMES = new Set<string>([
  '.git', 'node_modules', 'dist', 'build', 'out', '.turbo', 'cache', 'jimubotsdata', 'zohters', 'coverage', 'logs',
]);
/** 强制排除的相对子目录清单（协作草稿、内部脚本与构建目录）。 */
export const EXCLUDED_RELATIVE_DIRS: readonly string[] = [
  'docs/协作', 'docs/开发进度', 'ztools/dsh-control', 'ztools/wait-relay',
  'ztools/checklist-worker', 'ztools/sys-watch', 'apps/shell/src-tauri/target', 'apps/workbench/dist',
];
/** 强制排除的特定相对文件清单。 */
export const EXCLUDED_RELATIVE_FILES: readonly string[] = [
  'docs/WINDOWS_BIGBROTHER_COLLAB_GUIDE.md', 'apps/shell/README.md', '.test_runner.sh',
];
/** `ztools/` 目录下仅白名单保留的公开工具目录。 */
export const PRESERVED_ZTOOLS_DIRS: readonly string[] = ['ztools/eslint-plugin-jimubots', 'ztools/check-rules'];

const EXCLUDED_FILE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn|har|log|sqlite|sqlite3|sqlite-wal|sqlite-shm|sqlite-journal|db|db-wal|db-shm|bak|orig|swp|exe|msi|deb|rpm|pkg|dmg|appimage|7z|tsbuildinfo|map)$/iu;
const EXCLUDED_EXACT_FILENAMES = new Set<string>([
  'config.yaml', 'config.yml', '.npmrc', '.netrc', 'credentials.json', '.release-audit.local.json',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.ds_store', 'thumbs.db',
]);
const BINARY_SKIP_EXTS = new Set<string>([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.woff', '.woff2', '.ttf', '.otf', '.zip', '.tar', '.gz', '.dmg', '.pdf',
]);

/** 泄露检测命中严重级别（`error` 阻断发版，`paranoia` 为偏执告警）。 */
export type LeakSeverity = 'error' | 'paranoia';

/** 本地私有正则表达式泄露检测规则定义。 */
export interface LocalRegexPatternRule {
  /** 规则唯一标识。 */
  readonly id: string;
  /** 正则表达式源串。 */
  readonly pattern: string;
  /** 可选正则修饰符（默认补全 `gu`）。 */
  readonly flags?: string;
  /** 命中严重级别（默认 `error`）。 */
  readonly severity?: LeakSeverity;
}

/** 本地私有审计规则 JSON 原始配置结构。 */
export interface LocalAuditRulesConfig {
  /** 严禁出现的明文敏感子串清单。 */
  readonly forbiddenSubstrings?: readonly string[];
  /** 严禁命中的自定义正则规则列表。 */
  readonly forbiddenRegexes?: readonly LocalRegexPatternRule[];
  /** 允许豁免扫描的脱敏占位或白名单子串清单。 */
  readonly allowlistSubstrings?: readonly string[];
}

/** 编译并校验指纹后的本地私有审计规则集。 */
export interface CompiledLocalRules {
  /** 规则来源文件绝对或相对路径。 */
  readonly sourceFile: string;
  /** 原始规则文件内容的 SHA-256 摘要。 */
  readonly sha256: string;
  /** 已清洗的非空禁止子串列表。 */
  readonly forbiddenSubstrings: readonly string[];
  /** 已编译完成的正则检测规则列表。 */
  readonly forbiddenRegexes: readonly {
    /** 规则唯一标识。 */
    readonly id: string;
    /** 已编译的全局正则对象。 */
    readonly regex: RegExp;
    /** 命中严重级别。 */
    readonly severity: LeakSeverity;
  }[];
  /** 已清洗的白名单豁免子串列表。 */
  readonly allowlistSubstrings: readonly string[];
}

/** 单条脱敏泄露检测命中记录（绝不含原文明文）。 */
export interface LeakHit {
  /** 触发命中的规则标识。 */
  readonly ruleId: string;
  /** 命中严重级别。 */
  readonly severity: LeakSeverity;
  /** 命中文件相对扫描根目录的路径。 */
  readonly relPath: string;
  /** 命中所在 1-based 行号。 */
  readonly line: number;
  /** 基于规则、位置与命中内容生成的 12 位不可逆短指纹。 */
  readonly fingerprint: string;
  /** 仅记录字符长度的脱敏摘要文案。 */
  readonly redactedDetail: string;
}

/** 目录全量零泄露扫描汇总结果。 */
export interface LeakScanResult {
  /** 实际扫描的文本文件总数。 */
  readonly scannedFiles: number;
  /** 因扩展名匹配二进制资产而跳过的文件总数。 */
  readonly skippedBinaryFiles: number;
  /** 全部脱敏命中记录明细。 */
  readonly hits: readonly LeakHit[];
  /** 阻断发版的 `error` 级命中数量。 */
  readonly errorHits: number;
  /** 偏执排查 `paranoia` 级告警数量。 */
  readonly paranoiaHits: number;
}

/** 干净发布导出 CLI 解析后的选项集合。 */
export interface ExportCleanCliOptions {
  /** 源仓库根目录绝对路径。 */
  readonly sourceDir: string;
  /** 干净源码导出目标目录绝对路径。 */
  readonly outDir: string;
  /** 是否仅执行扫描而不写出导出目录。 */
  readonly checkOnly: boolean;
  /** 严格模式：存在 `paranoia` 告警时同样以非零退出。 */
  readonly strict: boolean;
  /** 显式指定的本地私有规则文件路径。 */
  readonly rulesPath?: string;
  /** 是否仅打印命令行用法帮助并退出。 */
  readonly showHelp: boolean;
}

/** 干净导出清单中的单个文件校验条目。 */
export interface ExportManifestEntry {
  /** 导出文件相对仓库根目录路径。 */
  readonly relPath: string;
  /** 文件字节大小。 */
  readonly size: number;
  /** 文件内容 SHA-256 十六进制摘要。 */
  readonly sha256: string;
}

/** 干净发布源码树导出与扫描总结果。 */
export interface ExportCleanResult {
  /** 导出产物输出目录路径。 */
  readonly outDir: string;
  /** 成功导出的受控文件数量。 */
  readonly exportedFiles: number;
  /** 因命中排除规则或缺失而跳过的文件数量。 */
  readonly skippedFiles: number;
  /** 对导出目录执行零泄露扫描的汇总结果。 */
  readonly scan: LeakScanResult;
  /** 全部导出文件的路径、大小与 SHA-256 清单。 */
  readonly manifest: readonly ExportManifestEntry[];
}

/** `isExcludedRelativePath` 路径排除判定入参。 */
export interface ExclusionCheckInput {
  /** 待判定的仓库相对路径。 */
  readonly relPath: string;
  /** 是否保留测试与自检目录文件（默认 `false` 即排除）。 */
  readonly includeTests?: boolean;
}

/** `parseExportArgs` 命令行参数解析入参。 */
export interface ParseExportArgsInput {
  /** 原始命令行参数数组（不含脚本名）。 */
  readonly args: readonly string[];
  /** 可选仓库根目录基准路径（用于解析相对路径参数）。 */
  readonly repoRoot?: string;
}

/** `loadLocalAuditRules` 本地私有规则加载入参。 */
export interface LoadLocalRulesInput {
  /** 仓库根目录绝对路径。 */
  readonly repoRoot: string;
  /** 可选显式规则文件路径（缺失时直接抛错）。 */
  readonly explicitPath?: string;
}

/** `scanDirectoryForLeaks` 目录零泄露扫描入参。 */
export interface ScanDirectoryForLeaksInput {
  /** 待扫描的根目录绝对路径。 */
  readonly rootDir: string;
  /** 可选已编译的本地私有审计规则集。 */
  readonly localRules?: CompiledLocalRules;
  /** 扫描时是否纳入测试与自检路径。 */
  readonly includeTests?: boolean;
}

/** `exportCleanRelease` 干净源码导出主流程入参。 */
export interface ExportCleanReleaseInput {
  /** 源 Git 仓库根目录绝对路径。 */
  readonly sourceDir: string;
  /** 干净发布输出目录绝对路径。 */
  readonly outDir: string;
  /** 可选已编译的本地私有审计规则集。 */
  readonly localRules?: CompiledLocalRules;
}

/** 内置通用脱敏泄露检测规则集。 */
const BUILTIN_LEAK_RULES: readonly { readonly id: string; readonly severity: LeakSeverity; readonly regex: RegExp }[] = [
  { id: 'private-key-pem', severity: 'error', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/gu },
  { id: 'provider-secret-key', severity: 'error', regex: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{28,})\b/gu },
  { id: 'tailscale-ip', severity: 'paranoia', regex: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/gu },
  { id: 'rfc1918-ip', severity: 'paranoia', regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/gu },
  { id: 'local-user-path', severity: 'paranoia', regex: /(?:[A-Za-z]:\\Users\\[^\\\s'"]+|\/(?:Users|home)\/[^/\s'"]+)/gu },
];

//==========================================================
//  2. 路径排除判定、参数解析与私有规则加载
//==========================================================

/** 格式化永不回显原文的脱敏命中摘要。 */
export function formatRedactedHitDetail(matchedText: string): string {
  return `[redacted len=${String(matchedText.length)}]`;
}

/** 计算命中条目的不可逆短指纹。 */
export function computeHitFingerprint(input: { readonly ruleId: string; readonly relPath: string; readonly line: number; readonly matchedText: string }): string {
  return crypto.createHash('sha256').update(`${input.ruleId}\0${input.relPath}\0${String(input.line)}\0${input.matchedText}`).digest('hex').slice(0, 12);
}

/** 判断相对路径是否属于测试或自检目录。 */
export function isTestRelativePath(rawRelPath: string): boolean {
  const norm = rawRelPath.replaceAll('\\', '/').replace(/^\.\//u, '');
  return norm.startsWith('tests/') || norm.startsWith('scripts/checks/') || norm.startsWith('web/tests/') || /\.(?:test|spec)\.[jt]sx?$/u.test(norm);
}

/** 判定相对路径是否命中干净发布排除规则。 */
export function isExcludedRelativePath(input: ExclusionCheckInput): boolean {
  const norm = input.relPath.replaceAll('\\', '/').replace(/^\.\//u, '');
  const lower = norm.toLowerCase();
  const segments = lower.split('/');
  if (segments.some((s) => EXCLUDED_DIR_NAMES.has(s))) return true;
  if (EXCLUDED_EXACT_FILENAMES.has(segments[segments.length - 1] ?? '')) return true;
  if (EXCLUDED_FILE_EXT_RE.test(lower)) return true;
  if (EXCLUDED_RELATIVE_FILES.some((f) => lower === f.toLowerCase())) return true;
  if (EXCLUDED_RELATIVE_DIRS.some((d) => lower === d.toLowerCase() || lower.startsWith(`${d.toLowerCase()}/`))) return true;
  if (lower.startsWith('ztools/') && !PRESERVED_ZTOOLS_DIRS.some((p) => lower === p || lower.startsWith(`${p}/`))) return true;
  if (input.includeTests !== true && isTestRelativePath(norm)) return true;
  return false;
}

/** 解析干净导出 CLI 参数。 */
export function parseExportArgs(input: ParseExportArgsInput): ExportCleanCliOptions {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  let sourceDir = repoRoot;
  let outDir = path.join(repoRoot, 'dist', 'clean-release');
  let checkOnly = false;
  let strict = false;
  let rulesPath: string | undefined;
  let showHelp = false;
  for (let i = 0; i < input.args.length; i += 1) {
    const a = input.args[i] ?? '';
    if (a === '-h' || a === '--help') showHelp = true;
    else if (a === '--check-only') checkOnly = true;
    else if (a === '--strict') strict = true;
    else if ((a === '--out' || a === '--dir') && input.args[i + 1]) { outDir = path.resolve(repoRoot, input.args[i + 1]); i += 1; }
    else if (a === '--source' && input.args[i + 1]) { sourceDir = path.resolve(repoRoot, input.args[i + 1]); i += 1; }
    else if (a === '--rules' && input.args[i + 1]) { rulesPath = path.resolve(repoRoot, input.args[i + 1]); i += 1; }
  }
  return { sourceDir, outDir, checkOnly, strict, rulesPath, showHelp };
}

/** 通过 `git ls-files -z --cached` 枚举当前仓库受版本控制的文件列表。 */
export function listGitTrackedFiles(rootDir: string): readonly string[] | undefined {
  const res = childProcess.spawnSync('git', ['ls-files', '-z', '--cached'], { cwd: rootDir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (res.status !== 0 || typeof res.stdout !== 'string') return undefined;
  return res.stdout.split('\0').filter((s) => s.length > 0);
}

/** 硬校验私有规则文件未被 Git 跟踪，防止规则文件本身意外入库。 */
export function assertRulesFileNotGitTracked(rulesFilePath: string): void {
  const abs = path.resolve(rulesFilePath);
  const res = childProcess.spawnSync('git', ['ls-files', '--error-unmatch', abs], { cwd: path.dirname(abs), stdio: 'ignore' });
  if (res.status === 0) throw new Error(`安全门禁拦截：本地私有规则文件已被 Git 跟踪：${abs}`);
}

/** 编译本地 JSON 规则配置对象。 */
export function compileLocalRulesConfig(rawJson: unknown, rawText: string): CompiledLocalRules {
  const rec = (typeof rawJson === 'object' && rawJson !== null ? rawJson : {}) as LocalAuditRulesConfig;
  const forbiddenSubstrings = (Array.isArray(rec.forbiddenSubstrings) ? rec.forbiddenSubstrings : []).filter((s) => typeof s === 'string' && s.length > 0);
  const allowlistSubstrings = (Array.isArray(rec.allowlistSubstrings) ? rec.allowlistSubstrings : []).filter((s) => typeof s === 'string' && s.length > 0);
  const forbiddenRegexes = (Array.isArray(rec.forbiddenRegexes) ? rec.forbiddenRegexes : [])
    .filter((r) => typeof r?.pattern === 'string' && r.pattern.length > 0)
    .map((r, i) => ({ id: r.id || `local-re-${String(i + 1)}`, regex: new RegExp(r.pattern, r.flags?.includes('g') ? r.flags : `${r.flags ?? ''}gu`), severity: r.severity ?? 'error' }));
  return {
    sourceFile: DEFAULT_LOCAL_RULES_FILENAME,
    sha256: crypto.createHash('sha256').update(rawText).digest('hex'),
    forbiddenSubstrings, forbiddenRegexes, allowlistSubstrings,
  };
}

/** 按需加载本地私有零泄露审计规则文件。 */
export function loadLocalAuditRules(input: LoadLocalRulesInput): CompiledLocalRules | undefined {
  const target = input.explicitPath ?? path.join(input.repoRoot, DEFAULT_LOCAL_RULES_FILENAME);
  if (!fs.existsSync(target)) {
    if (input.explicitPath) throw new Error(`未找到指定的规则文件：${target}`);
    return undefined;
  }
  assertRulesFileNotGitTracked(target);
  const rawText = fs.readFileSync(target, 'utf8');
  return { ...compileLocalRulesConfig(JSON.parse(rawText), rawText), sourceFile: target };
}

//==========================================================
//  3. 目录零泄露扫描与干净发布导出主流程
//==========================================================

/** 扫描目标目录执行全量零泄露脱敏检测（绝不回显命中的真实密钥或路径原文）。 */
export function scanDirectoryForLeaks(input: ScanDirectoryForLeaksInput): LeakScanResult {
  // 1. 预合并内置正则与本地私有规则集
  const hits: LeakHit[] = [];
  let scannedFiles = 0;
  let skippedBinaryFiles = 0;
  const allRegexRules = [...BUILTIN_LEAK_RULES, ...(input.localRules?.forbiddenRegexes ?? [])];
  const allowlist = input.localRules?.allowlistSubstrings ?? [];
  const forbiddenSubs = input.localRules?.forbiddenSubstrings ?? [];


  // 2. 深度优先遍历目录树，逐文件逐行匹配正则与敏感子串并记录不可逆短指纹
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(input.rootDir, full).replaceAll('\\', '/');
      if (ent.isDirectory()) {
        if (!EXCLUDED_DIR_NAMES.has(ent.name.toLowerCase()) && !isExcludedRelativePath({ relPath: `${rel}/`, includeTests: input.includeTests })) walk(full);
        continue;
      }
      if (!ent.isFile() || isExcludedRelativePath({ relPath: rel, includeTests: input.includeTests })) continue;
      if (BINARY_SKIP_EXTS.has(path.extname(ent.name).toLowerCase())) { skippedBinaryFiles += 1; continue; }
      const raw = fs.readFileSync(full, 'utf8');
      scannedFiles += 1;
      raw.split(/\r?\n/u).forEach((lineText, idx) => {
        if (allowlist.some((a) => lineText.includes(a))) return;
        for (const rule of allRegexRules) {
          rule.regex.lastIndex = 0;
          const m = rule.regex.exec(lineText);
          if (m === null) continue;
          hits.push({
            ruleId: rule.id, severity: rule.severity, relPath: rel, line: idx + 1,
            fingerprint: computeHitFingerprint({ ruleId: rule.id, relPath: rel, line: idx + 1, matchedText: m[0] }),
            redactedDetail: formatRedactedHitDetail(m[0]),
          });
        }
        for (const sub of forbiddenSubs) {
          if (!lineText.includes(sub)) continue;
          hits.push({
            ruleId: 'local-substring', severity: 'error', relPath: rel, line: idx + 1,
            fingerprint: computeHitFingerprint({ ruleId: 'local-substring', relPath: rel, line: idx + 1, matchedText: sub }),
            redactedDetail: formatRedactedHitDetail(sub),
          });
        }
      });
    }
  };
  walk(input.rootDir);


  // 3. 汇总硬错误与偏执告警计数返回
  const errorHits = hits.filter((h) => h.severity === 'error').length;
  return { scannedFiles, skippedBinaryFiles, hits, errorHits, paranoiaHits: hits.length - errorHits };
}

/** 导出干净受控源码树并执行全量零泄露扫描。 */
export function exportCleanRelease(input: ExportCleanReleaseInput): ExportCleanResult {
  const tracked = listGitTrackedFiles(input.sourceDir);
  if (tracked === undefined) throw new Error('无法读取 git ls-files 受控文件清单');
  fs.rmSync(input.outDir, { recursive: true, force: true });
  fs.mkdirSync(input.outDir, { recursive: true });
  const manifest: ExportManifestEntry[] = [];
  let skippedFiles = 0;
  for (const rel of tracked) {
    if (isExcludedRelativePath({ relPath: rel, includeTests: false })) { skippedFiles += 1; continue; }
    const src = path.join(input.sourceDir, rel);
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) { skippedFiles += 1; continue; }
    const dest = path.join(input.outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    const buf = fs.readFileSync(dest);
    manifest.push({ relPath: rel, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
  }
  const scan = scanDirectoryForLeaks({ rootDir: input.outDir, localRules: input.localRules, includeTests: false });
  return { outDir: input.outDir, exportedFiles: manifest.length, skippedFiles, scan, manifest };
}

if (import.meta.main) {
  const opts = parseExportArgs({ args: process.argv.slice(2) });
  if (opts.showHelp) { console.log('用法：bun scripts/Export_Clean_Release.ts [--check-only] [--out <dir>] [--strict]'); process.exit(0); }
  const localRules = loadLocalAuditRules({ repoRoot: opts.sourceDir, explicitPath: opts.rulesPath });
  const scan = opts.checkOnly
    ? scanDirectoryForLeaks({ rootDir: opts.sourceDir, localRules, includeTests: false })
    : exportCleanRelease({ sourceDir: opts.sourceDir, outDir: opts.outDir, localRules }).scan;
  console.log(`LEAK_HITS=${String(scan.errorHits)} PARANOIA_HITS=${String(scan.paranoiaHits)} SCANNED=${String(scan.scannedFiles)}`);
  if (scan.errorHits > 0 || (opts.strict && scan.paranoiaHits > 0)) process.exit(1);
}
