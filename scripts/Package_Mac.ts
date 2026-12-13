/**
 * JimuBots macOS 便携版与 `.app` 产物干净组装脚本（`bun scripts/Package_Mac.ts`，供 macOS CI 或本地打包调用）：
 * 1. 组装完全干净的便携目录（`runtime/jimubots-server` + `web`/`web-mobile` + 干净 `jimubotsData/` 模板）；
 * 2. 可选将 `.app` 同步入包并注入 `Contents/Resources/runtime/`，附带首次运行与未公证放行说明；
 * 3. 在 macOS 上自动执行 `chmod +x` 与无头 `./jimubots-server version` 冒烟验证；
 * 4. 核心导出：`parsePackageMacArgs`、`verifyCleanMacDataDir`、`buildMacFirstRunReadme`、`buildMacDmgReadme`、`stageMacBundle`。
 * 上游调用方：macOS CI 打包流水线。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

//==========================================================
//  1. 打包常量与类型契约
//==========================================================

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** macOS 单文件服务端可执行程序名。 */
export const MAC_SERVER_BINARY_NAME = 'jimubots-server';
/** 需同步至 `runtime/` 的前端静态构建子目录清单。 */
export const MAC_STATIC_SUBDIRS = ['web', 'web-mobile'] as const;
/** 支持的 macOS CPU 架构类型。 */
export type MacTargetArch = 'arm64' | 'x64';

/** 解析后的 macOS 打包命令行参数。 */
export interface PackageMacCliOptions {
  /** 组装产物输出根目录绝对路径。 */
  readonly outDir: string;
  /** 源构建产物目录（包含后端二进制与静态前端目录）。 */
  readonly sourceDistDir: string;
  /** 仓库根目录绝对路径。 */
  readonly repoRoot: string;
  /** 目标 macOS CPU 架构（`arm64` 或 `x64`）。 */
  readonly arch: MacTargetArch;
  /** 可选待注入 `runtime/` 的 `.app` 应用包路径。 */
  readonly appBundlePath?: string;
  /** 是否跳过 darwin 宿主机无头 `version` 冒烟校验。 */
  readonly skipSmoke: boolean;
  /** 静态前端子目录缺失时是否跳过而不报错。 */
  readonly skipMissingStatic: boolean;
  /** 是否仅打印命令行用法帮助并退出。 */
  readonly showHelp: boolean;
}

/** 单个 macOS 静态目录组装摘要。 */
export interface StagedStaticSummary {
  /** 前端静态子目录名称（`web` 或 `web-mobile`）。 */
  readonly subdir: string;
  /** 同步后的目标绝对目录路径。 */
  readonly destPath: string;
  /** 目录下递归统计的文件总数。 */
  readonly fileCount: number;
  /** 目录下所有文件的总字节数。 */
  readonly totalBytes: number;
}

/** macOS 打包输出结果汇总。 */
export interface PackageMacResult {
  /** 组装产物输出根目录绝对路径。 */
  readonly outDir: string;
  /** 目标 macOS CPU 架构。 */
  readonly arch: MacTargetArch;
  /** 组装后的 `runtime/jimubots-server` 二进制绝对路径。 */
  readonly serverBinaryPath: string;
  /** 服务端二进制文件字节大小。 */
  readonly serverSizeBytes: number;
  /** 服务端二进制文件 SHA-256 十六进制摘要。 */
  readonly serverSha256: string;
  /** 成功同步的前端静态目录统计摘要列表。 */
  readonly stagedStaticDirs: readonly StagedStaticSummary[];
  /** 因启用 `--skip-missing` 而跳过的静态目录名列表。 */
  readonly skippedStaticDirs: readonly string[];
  /** 是否成功复制 `docs/architecture-map.html` 架构图文件。 */
  readonly docsCopied: boolean;
  /** 是否成功复制 `web/public/SKILL.md` 说明文件。 */
  readonly skillMdCopied: boolean;
  /** 可选同步并注入 `runtime/` 后的 `.app` 目标绝对路径。 */
  readonly appBundleCopiedPath?: string;
  /** 经净度校验后的 `jimubotsData/` 顶层文件名列表。 */
  readonly dataDirEntries: readonly string[];
  /** 落盘的 `README-macOS.txt` 首次运行说明绝对路径。 */
  readonly readmePath: string;
  /** 服务端无头 `version` 冒烟输出（跳过或非 darwin 宿主机时为 `skipped`）。 */
  readonly smokeVersionOutput: string;
}

/** `parsePackageMacArgs` 入参类型。 */
export interface ParsePackageMacArgsInput {
  /** 原始命令行参数数组（不含脚本名）。 */
  readonly args: readonly string[];
  /** 可选仓库根目录基准路径（用于解析相对路径参数）。 */
  readonly repoRoot?: string;
}

//==========================================================
//  2. CLI 参数解析、数据目录净度校验与说明文档生成
//==========================================================

/** 解析 macOS 打包 CLI 参数（支持 `--out`、`--dist`、`--arch`、`--app-bundle`、`--skip-smoke`、`--skip-missing`）。 */
export function parsePackageMacArgs(input: ParsePackageMacArgsInput): PackageMacCliOptions {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  let outDir = path.join(repoRoot, 'dist', 'mac-release');
  let sourceDistDir = path.join(repoRoot, 'dist');
  let arch: MacTargetArch = 'arm64';
  let appBundlePath: string | undefined;
  let skipSmoke = false;
  let skipMissingStatic = false;
  let showHelp = false;
  for (let i = 0; i < input.args.length; i += 1) {
    const a = input.args[i] ?? '';
    if (a === '-h' || a === '--help') showHelp = true;
    else if (a === '--skip-smoke') skipSmoke = true;
    else if (a === '--skip-missing') skipMissingStatic = true;
    else if (a === '--out' && input.args[i + 1]) { outDir = path.resolve(repoRoot, input.args[i + 1]); i += 1; }
    else if (a === '--dist' && input.args[i + 1]) { sourceDistDir = path.resolve(repoRoot, input.args[i + 1]); i += 1; }
    else if (a === '--app-bundle' && input.args[i + 1]) { appBundlePath = path.resolve(repoRoot, input.args[i + 1]); i += 1; }
    else if (a === '--arch' && input.args[i + 1]) {
      const v = input.args[i + 1].trim().toLowerCase();
      if (v === 'arm64' || v === 'aarch64') arch = 'arm64';
      else if (v === 'x64' || v === 'x86_64') arch = 'x64';
      else throw new Error(`不支持的 macOS 架构 --arch：${input.args[i + 1]}`);
      i += 1;
    }
  }
  return { outDir, sourceDistDir, repoRoot, arch, appBundlePath, skipSmoke, skipMissingStatic, showHelp };
}

/** 校验组装出的 macOS jimubotsData/ 目录仅含干净模板文件。 */
export function verifyCleanMacDataDir(dataDir: string): readonly string[] {
  const allowed = new Set(['config.example.yaml', 'config.yaml']);
  const entries = fs.readdirSync(dataDir).sort();
  for (const name of entries) {
    if (!allowed.has(name)) throw new Error(`jimubotsData 含未授权残留文件：${name}`);
  }
  return entries;
}

/** 生成 macOS 首次运行与未公证放行说明文案。 */
export function buildMacFirstRunReadme(arch: MacTargetArch): string {
  return [
    `JimuBots macOS (${arch}) 首次运行说明`,
    '1. 若系统提示无法验证开发者，请在终端执行：xattr -cr "/Applications/积木AI.app"',
    '2. 首次启动请编辑 jimubotsData/config.yaml 填入您的模型 API Key。',
  ].join('\n');
}

/** 生成 macOS DMG 安装卷附带说明文案。 */
export function buildMacDmgReadme(arch: MacTargetArch): string {
  return `${buildMacFirstRunReadme(arch)}\n3. 将应用拖入 Applications 文件夹即可使用。\n`;
}

/** 递归统计目录文件数与总字节数。 */
function statDirTree(dir: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sub = statDirTree(full);
      fileCount += sub.fileCount;
      totalBytes += sub.totalBytes;
    } else if (ent.isFile()) {
      fileCount += 1;
      totalBytes += fs.statSync(full).size;
    }
  }
  return { fileCount, totalBytes };
}

//==========================================================
//  3. macOS 便携包与 .app 资源注入主流程
//==========================================================

/** 组装 macOS 发行暂存目录并可选同步至 `.app/Contents/Resources/runtime/`。 */
export function stageMacBundle(options: PackageMacCliOptions): PackageMacResult {
  // 1. 重建暂存目录并复制/赋权服务端二进制
  const runtimeDir = path.join(options.outDir, 'runtime');
  const dataDir = path.join(options.outDir, 'jimubotsData');
  fs.rmSync(options.outDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const srcBin = path.join(options.sourceDistDir, MAC_SERVER_BINARY_NAME);
  if (!fs.existsSync(srcBin)) throw new Error(`未找到 macOS 服务端二进制：${srcBin}`);
  const serverBinaryPath = path.join(runtimeDir, MAC_SERVER_BINARY_NAME);
  fs.copyFileSync(srcBin, serverBinaryPath);
  if (process.platform !== 'win32') fs.chmodSync(serverBinaryPath, 0o755);


  // 2. 同步 web / web-mobile 静态前端目录并统计文件数与字节大小
  const stagedStaticDirs: StagedStaticSummary[] = [];
  const skippedStaticDirs: string[] = [];
  for (const subdir of MAC_STATIC_SUBDIRS) {
    const srcSub = path.join(options.sourceDistDir, subdir);
    if (!fs.existsSync(srcSub) && options.skipMissingStatic) { skippedStaticDirs.push(subdir); continue; }
    if (!fs.existsSync(srcSub)) throw new Error(`缺少静态前端目录：${srcSub}`);
    const destPath = path.join(runtimeDir, subdir);
    fs.cpSync(srcSub, destPath, { recursive: true, force: true });
    const stats = statDirTree(destPath);
    stagedStaticDirs.push({ subdir, destPath, ...stats });
  }


  // 3. 写入干净 jimubotsData/ 模板、架构图/SKILL 文档及可选 .app 捆绑注入
  const exampleCfg = path.join(options.repoRoot, 'config.example.yaml');
  if (fs.existsSync(exampleCfg)) {
    fs.copyFileSync(exampleCfg, path.join(dataDir, 'config.example.yaml'));
    fs.copyFileSync(exampleCfg, path.join(dataDir, 'config.yaml'));
  }
  const dataDirEntries = verifyCleanMacDataDir(dataDir);
  const docsSrc = path.join(options.repoRoot, 'docs', 'architecture-map.html');
  const docsCopied = fs.existsSync(docsSrc);
  if (docsCopied) fs.copyFileSync(docsSrc, path.join(runtimeDir, 'architecture-map.html'));
  const skillSrc = path.join(options.repoRoot, 'web', 'public', 'SKILL.md');
  const skillMdCopied = fs.existsSync(skillSrc);
  if (skillMdCopied) fs.copyFileSync(skillSrc, path.join(options.outDir, 'SKILL.md'));

  let appBundleCopiedPath: string | undefined;
  if (options.appBundlePath && fs.existsSync(options.appBundlePath)) {
    appBundleCopiedPath = path.join(options.outDir, path.basename(options.appBundlePath));
    fs.cpSync(options.appBundlePath, appBundleCopiedPath, { recursive: true, force: true });
    fs.cpSync(runtimeDir, path.join(appBundleCopiedPath, 'Contents', 'Resources', 'runtime'), { recursive: true, force: true });
  }
  const readmePath = path.join(options.outDir, 'README-macOS.txt');
  fs.writeFileSync(readmePath, buildMacFirstRunReadme(options.arch), 'utf8');


  // 4. 在 darwin 宿主机执行无头 version 冒烟检查并计算产物 SHA-256
  let smokeVersionOutput = 'skipped';
  if (!options.skipSmoke && process.platform === 'darwin') {
    const probe = Bun.spawnSync([serverBinaryPath, 'version'], { stdout: 'pipe', stderr: 'pipe' });
    if (probe.exitCode !== 0) throw new Error(`macOS 冒烟失败：${probe.stderr.toString()}`);
    smokeVersionOutput = probe.stdout.toString().trim();
  }
  const buf = fs.readFileSync(serverBinaryPath);
  return {
    outDir: options.outDir, arch: options.arch, serverBinaryPath, serverSizeBytes: buf.length,
    serverSha256: crypto.createHash('sha256').update(buf).digest('hex'),
    stagedStaticDirs, skippedStaticDirs, docsCopied, skillMdCopied, appBundleCopiedPath,
    dataDirEntries, readmePath, smokeVersionOutput,
  };
}

if (import.meta.main) {
  const opts = parsePackageMacArgs({ args: process.argv.slice(2) });
  if (opts.showHelp) { console.log('用法：bun scripts/Package_Mac.ts --out <stageDir> [--arch arm64|x64] [--skip-smoke]'); process.exit(0); }
  const res = stageMacBundle(opts);
  console.log(`[package:mac] 完成：${res.outDir} (${res.arch}, sha256=${res.serverSha256})`);
}
