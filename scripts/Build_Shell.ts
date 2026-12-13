/**
 * JimuBots Tauri 桌面壳子发布构建包装脚本（`bun scripts/Build_Shell.ts`）：
 * 1. 动态推导仓库根、Cargo/Rustup 与共享 `target` 目录，通过 `CARGO_ENCODED_RUSTFLAGS` 注入 `--remap-path-prefix` 杜绝本机路径落入二进制；
 * 2. 支持 `--no-bundle` 直调 `cargo build --release`（Windows 自动探测 MSVC `vcvars64.bat`）与 `--out <路径>` 原子落盘；
 * 3. 其余参数原样透传给 `cargo tauri build`，零 C 盘临时写入且默认限核 `-j 2`；
 * 4. 核心导出：`buildRemapRustflags`。
 * 上游调用方：`npm run build:shell` / 桌面发版流程；下游依赖：`apps/shell/src-tauri/`。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

//==========================================================
//  1. 构建常量与路径重映射标志构造
//==========================================================

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
/** 默认 Cargo 并发编译线程数上限（限核防机器卡死）。 */
const DEFAULT_BUILD_JOBS = '2';

/** 构建 `--remap-path-prefix` 参数列表的纯函数入参。 */
export interface BuildRemapRustflagsInput {
  readonly repoRoot: string;              /** 仓库根目录绝对路径 */
  readonly cargoHome: string;             /** Cargo 主目录绝对路径 */
  readonly rustupHome: string;            /** Rustup 主目录绝对路径 */
  readonly targetDir?: string;            /** 可选外部 CARGO_TARGET_DIR 绝对路径 */
  readonly platform?: NodeJS.Platform;    /** 目标宿主机平台 */
  readonly existingEncoded?: string;      /** 已有 CARGO_ENCODED_RUSTFLAGS 原始值 */
}

/** 生成以 ASCII Unit Separator (`0x1f`) 拼接的 `CARGO_ENCODED_RUSTFLAGS` 字符串。 */
export function buildRemapRustflags(input: BuildRemapRustflagsInput): {
  readonly flags: readonly string[];
  readonly encoded: string;
} {
  const hostPlatform = input.platform ?? process.platform;
  const pairs: Array<readonly [string, string]> = [
    [path.resolve(input.rustupHome), '/rustup'],
    [path.resolve(input.cargoHome), '/cargo'],
    [path.resolve(input.repoRoot), '/jimubots'],
  ];
  if (input.targetDir && input.targetDir.trim().length > 0) pairs.push([path.resolve(input.targetDir), '/target']);
  const remapFlags: string[] = [];
  for (const [fromPath, virtualPrefix] of pairs) {
    remapFlags.push(`--remap-path-prefix=${fromPath}=${virtualPrefix}`);
    if (hostPlatform === 'win32') {
      const slashForm = fromPath.replaceAll('\\', '/');
      if (slashForm !== fromPath) remapFlags.push(`--remap-path-prefix=${slashForm}=${virtualPrefix}`);
    }
  }
  const existing = (input.existingEncoded ?? '').split('\x1f').filter((item) => item.length > 0);
  const combined = [...existing, ...remapFlags];
  return { flags: combined, encoded: combined.join('\x1f') };
}

//==========================================================
//  2. Windows MSVC 环境探测与发布编译主入口
//==========================================================

/** 探测 Windows 本机 Visual Studio `vcvars64.bat` 路径（按常见盘符与版本优先级扁平查找）。 */
function findWindowsVcvars64(): string | undefined {
  const baseDirs: string[] = [];
  for (const drive of ['D:', 'E:', 'F:', 'C:']) {
    for (const root of ['program', 'Program Files', 'Program Files (x86)']) {
      const base = path.join(`${drive}\\`, root);
      if (fs.existsSync(base)) baseDirs.push(base);
    }
  }
  const vsNames = ['VisualStudio2026', 'Microsoft Visual Studio'];
  const years = ['2026', '2022', '2019'];
  const editions = ['BuildTools', 'Community', 'Professional', 'Enterprise'];
  const relSuffixes = [
    path.join('products', 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'),
    ...years.flatMap((yr) => editions.map((ed) => path.join(yr, ed, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'))),
  ];
  for (const base of baseDirs) {
    const hit = vsNames
      .flatMap((vs) => relSuffixes.map((rel) => path.join(base, vs, rel)))
      .find((cand) => fs.existsSync(cand));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** CLI 主入口：解析参数、组装脱敏重映射环境变量并驱动 `cargo` / `tauri` 发布编译。 */
function main(): void {
  // 1. 解析命令行标志（--no-bundle / --offline / --out / --target）与透传参数
  const args = process.argv.slice(2);
  let noBundle = false;
  let offline = false;
  let outFile: string | undefined;
  let targetTriple: string | undefined;
  const tauriArgs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? '';
    if (a === '--no-bundle') { noBundle = true; continue; }
    if (a === '--offline') { offline = true; continue; }
    if (a === '--out' && args[i + 1]) { outFile = path.resolve(args[i + 1]); i += 1; continue; }
    if (a === '--target' && args[i + 1]) { targetTriple = args[i + 1]; tauriArgs.push(a, args[i + 1]); i += 1; continue; }
    tauriArgs.push(a);
  }


  // 2. 推导 Cargo / Rustup / Target / 临时目录并注入 --remap-path-prefix 脱敏标志
  const sharedRust = path.resolve(REPO_ROOT, '..', 'jimubox', 'vmos', 'cache', 'rust');
  const cargoHome = process.env.CARGO_HOME ?? (fs.existsSync(path.join(sharedRust, 'cargo')) ? path.join(sharedRust, 'cargo') : path.join(os.homedir(), '.cargo'));
  const rustupHome = process.env.RUSTUP_HOME ?? (fs.existsSync(path.join(sharedRust, 'rustup')) ? path.join(sharedRust, 'rustup') : path.join(os.homedir(), '.rustup'));
  const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(REPO_ROOT, 'cache', 'rust-target');
  const tmpDir = path.join(REPO_ROOT, 'cache', 'tmp');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const remap = buildRemapRustflags({ repoRoot: REPO_ROOT, cargoHome, rustupHome, targetDir, existingEncoded: process.env.CARGO_ENCODED_RUSTFLAGS });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) { if (v !== undefined) env[k] = v; }
  env.CARGO_HOME = cargoHome;
  env.RUSTUP_HOME = rustupHome;
  env.CARGO_TARGET_DIR = targetDir;
  env.CARGO_BUILD_JOBS = env.CARGO_BUILD_JOBS || DEFAULT_BUILD_JOBS;
  env.CARGO_ENCODED_RUSTFLAGS = remap.encoded;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  const cargoBin = path.join(cargoHome, 'bin');
  if (fs.existsSync(cargoBin)) env.PATH = `${cargoBin}${path.delimiter}${env.PATH ?? ''}`;


  // 3. 拼装构建命令（Windows --no-bundle 自动包装 vcvars64.bat）并执行同步编译
  const tauriDir = path.join(REPO_ROOT, 'apps', 'shell', 'src-tauri');
  const cargoArgs = noBundle
    ? ['build', '--release', '-j', env.CARGO_BUILD_JOBS, ...(offline ? ['--offline'] : []), ...(targetTriple ? ['--target', targetTriple] : [])]
    : ['tauri', 'build', ...tauriArgs];
  let cmd: string[] = ['cargo', ...cargoArgs];
  let tempBat: string | undefined;
  const vcvars = process.platform === 'win32' && noBundle ? findWindowsVcvars64() : undefined;
  if (vcvars) {
    tempBat = path.join(tmpDir, `build_shell_${String(process.pid)}.cmd`);
    fs.writeFileSync(tempBat, `@echo off\r\ncall "${vcvars}" >nul\r\ncargo ${cargoArgs.join(' ')}\r\n`, 'utf8');
    cmd = ['cmd.exe', '/d', '/c', tempBat];
  }
  const proc = Bun.spawnSync(cmd, { cwd: tauriDir, env, stdout: 'inherit', stderr: 'inherit' });
  if (tempBat && fs.existsSync(tempBat)) { try { fs.unlinkSync(tempBat); } catch { /* ignore */ } }
  if (proc.exitCode !== 0) process.exit(proc.exitCode || 1);


  // 4. 若指定 --no-bundle --out，原子复制发布二进制并打印 SHA-256 摘要
  if (noBundle && outFile) {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const relDir = path.join(targetDir, ...(targetTriple ? [targetTriple, 'release'] : ['release']));
    const primaryBin = path.join(relDir, `jimubots${ext}`);
    const built = fs.existsSync(primaryBin) ? primaryBin : path.join(relDir, `jimubots-shell${ext}`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const tmp = `${outFile}.tmp.${String(process.pid)}`;
    fs.copyFileSync(built, tmp);
    fs.renameSync(tmp, outFile);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
    console.log(`[build:shell] 发布成功：${outFile} (sha256=${sha})`);
  }
}

if (import.meta.main) main();
