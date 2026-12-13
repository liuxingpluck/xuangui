/**
 * JimuBots S8 纯 Bun 服务端单文件二进制编译脚本（`bun scripts/Build_S8_Server.ts`）：
 * 1. 通过 `Bun.build({ compile, minify: true })` 与编译期 `__loc` 插件将 `src/ServeCore.ts` 编译为单文件 Windows `.exe`；
 * 2. 对齐便携运行目录结构：原子产出 `<out>/runtime/<name>.exe` 并同步 `dist/web/` 与 `dist/web-mobile/`；
 * 3. 编译后现场实测 `<name>.exe --version` 退出码 0 与版本号前缀，输出体积与 SHA-256 摘要（零 C 盘护栏）；
 * 4. 核心导出：`getBlockedS8OutReason`、`parseS8BuildArgs`、`buildS8ServerBinary`。
 * 上游调用方：`npm run build:s8-server` / 发布流水线；下游依赖：`src/ServeCore.ts`、`version.json`。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

//==========================================================
//  1. 构建常量、类型契约与编译期 __loc 插件
//==========================================================

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
/** 默认输出单文件服务端二进制基础名。 */
const DEFAULT_BINARY_BASE_NAME = 'jimubotsS8-server';
/** 默认便携构建输出相对目录。 */
const DEFAULT_OUT_REL_DIR = path.join('dist', 's8-portable');
/** 允许的二进制基础名称安全字符正则。 */
const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/u;
/** 系统 C 盘盘符检测正则（零 C 盘护栏）。 */
const SYSTEM_C_DRIVE_RE = /^c:/iu;
/** 禁止作为构建输出路径段的受保护数据目录名集合。 */
const PROTECTED_DIR_SEGMENTS = new Set(['jimubotsdata', 'legacydata']);
/** 匹配需注入编译期 `__loc` 的 Bus 调用点正则。 */
const BUS_LOC_CALL_RE = /\b(?:this\.)?bus\.(?:CallFn|ReadVal|Emit|On)\(\s*\{/gu;

const BUILD_USAGE_TEXT = [
  '用法：bun scripts/Build_S8_Server.ts [--name <基础名>] [--out <输出目录>]',
  `  --name <name>    输出二进制基础名（默认 ${DEFAULT_BINARY_BASE_NAME}）`,
  '  --out <dir>      输出根目录（默认 dist/s8-portable，严禁 C 盘）',
  '  -h, --help       显示本帮助信息',
].join('\n');

/** 解析后的 S8 服务端构建命令行选项。 */
export interface BuildS8ServerOptions {
  readonly baseName: string;   /** 归一化后的二进制基础名称 */
  readonly outDir: string;     /** 输出根目录绝对路径 */
  readonly showHelp: boolean;  /** 是否仅显示帮助信息 */
}

/** 单次构建产物与自检摘要信息。 */
export interface BuildS8ServerResult {
  readonly exePath: string;                     /** 落盘的 runtime/<name>.exe 路径 */
  readonly runtimeDir: string;                  /** runtime 目录路径 */
  readonly sizeBytes: number;                   /** 编译产物字节大小 */
  readonly sha256: string;                      /** SHA-256 摘要 */
  readonly versionOutput: string;               /** --version 自检输出 */
  readonly copiedStaticDirs: readonly string[]; /** 已同步静态目录列表 */
  readonly elapsedSeconds: string;              /** 构建耗时秒数 */
}

/** 创建编译期 `__loc` 注入插件：在压缩打包前把源码相对 `src/` 路径与精确行号写入 Bus 调用对象。 */
function createBusCallSitePlugin(repoRoot: string): Bun.BunPlugin {
  const srcRoot = path.resolve(repoRoot, 'src');
  return {
    name: 'jimu-bus-callsite-loc',
    setup(build): void {
      build.onLoad({ filter: /[\\/]src[\\/].*\.(?:ts|js)$/u }, async (args) => {
        const abs = path.resolve(args.path);
        const rel = path.relative(srcRoot, abs).replaceAll('\\', '/');
        if (rel.startsWith('..') || rel === 'Bus.ts' || rel.startsWith('trace/')) return undefined;
        const source = await Bun.file(abs).text();
        if (!BUS_LOC_CALL_RE.test(source)) return undefined;
        BUS_LOC_CALL_RE.lastIndex = 0;
        let out = '';
        let cursor = 0;
        let lineNo = 1;
        for (const match of source.matchAll(BUS_LOC_CALL_RE)) {
          const idx = match.index ?? 0;
          const tail = source.slice(idx, idx + match[0].length + 64);
          if (tail.includes('__loc')) continue;
          const chunk = source.slice(cursor, idx + match[0].length);
          for (let i = 0; i < chunk.length; i += 1) {
            if (chunk.charCodeAt(i) === 10) lineNo += 1;
          }
          out += `${chunk} __loc: ${JSON.stringify(`${rel}:${String(lineNo)}`)},`;
          cursor = idx + match[0].length;
        }
        if (cursor === 0) return undefined;
        out += source.slice(cursor);
        return { contents: out, loader: abs.endsWith('.ts') ? 'ts' : 'js' };
      });
    },
  };
}

//==========================================================
//  2. 路径安全护栏与 CLI 参数解析
//==========================================================

/** 判断字符串或解析后路径是否指向系统 C 盘。 */
function isSystemCDrivePath(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) return false;
  const resolved = path.resolve(trimmed);
  return SYSTEM_C_DRIVE_RE.test(trimmed) || SYSTEM_C_DRIVE_RE.test(resolved) || SYSTEM_C_DRIVE_RE.test(path.parse(resolved).root);
}

/** 校验输出根目录安全性：严禁写入系统 C 盘、受保护数据目录及兄弟敏感仓库。 */
export function getBlockedS8OutReason(input: {
  readonly rawOut: string;
  readonly resolvedOut: string;
  readonly repoRoot?: string;
}): string | undefined {
  // 1. 拦截空路径与系统 C 盘写入
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const trimmed = input.rawOut.trim();
  if (trimmed.length === 0) return '输出目录 --out 不能为空';
  if (isSystemCDrivePath(trimmed) || isSystemCDrivePath(input.resolvedOut)) {
    return `路径安全护栏拦截：严禁向系统 C 盘写入构建产物（${input.resolvedOut}）`;
  }


  // 2. 拦截受保护数据目录段（jimubotsData / legacyData）及兄弟受保护仓库
  const allSegs = [trimmed, input.resolvedOut].flatMap((t) => t.split(/[\\/]+/u));
  for (const seg of allSegs) {
    if (PROTECTED_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return `路径安全护栏拦截：严禁写入受保护数据目录 ${seg}（${input.resolvedOut}）`;
    }
  }
  const sourceRoot = path.resolve(repoRoot, '..');
  const normOut = path.resolve(input.resolvedOut).toLowerCase();
  for (const siblingName of ['jmbots', 'jimubox']) {
    const blocked = path.join(sourceRoot, siblingName).toLowerCase();
    if (normOut === blocked || normOut.startsWith(`${blocked}${path.sep}`)) {
      return `路径安全护栏拦截：严禁写入受保护仓库 ${path.join(sourceRoot, siblingName)}`;
    }
  }
  return undefined;
}

/** 解析 `scripts/Build_S8_Server.ts` 命令行参数（支持 `--name`、`--out` 与 `-h`/`--help`）。 */
export function parseS8BuildArgs(input: {
  readonly args: readonly string[];
  readonly repoRoot?: string;
}): BuildS8ServerOptions {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  let rawName = DEFAULT_BINARY_BASE_NAME;
  let rawOut = path.join(repoRoot, DEFAULT_OUT_REL_DIR);
  let showHelp = false;
  for (let idx = 0; idx < input.args.length; idx += 1) {
    const arg = input.args[idx];
    if (arg === undefined) continue;
    if (arg === '-h' || arg === '--help') { showHelp = true; continue; }
    if (arg === '--name' || arg === '--out') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) throw new Error(`${arg} 后面必须指定参数值`);
      if (arg === '--name') rawName = nextVal;
      else rawOut = nextVal;
      idx += 1;
      continue;
    }
    if (arg.startsWith('--name=')) { rawName = arg.slice(7); continue; }
    if (arg.startsWith('--out=')) { rawOut = arg.slice(6); continue; }
    throw new Error(`不支持的构建参数：${arg}`);
  }
  let baseName = rawName.trim();
  if (baseName.toLowerCase().endsWith('.exe')) baseName = baseName.slice(0, -4);
  if (baseName.length === 0 || baseName === '.' || baseName === '..' || baseName.includes('..') || !SAFE_BINARY_NAME_RE.test(baseName)) {
    throw new Error(`非法的二进制名称 --name：${rawName}`);
  }
  const outDir = path.resolve(repoRoot, rawOut.trim());
  const blockedReason = getBlockedS8OutReason({ rawOut, resolvedOut: outDir, repoRoot });
  if (blockedReason !== undefined) throw new Error(blockedReason);
  return { baseName, outDir, showHelp };
}

/** 安全删除临时目录（Windows 锁竞争时重试）。 */
function removeDirSafely(dirPath: string): void {
  try { fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  catch (error: unknown) { console.warn(`[build:s8-server] 警告：临时目录清理跳过（${error instanceof Error ? error.message : String(error)}）`); }
}

/** 干净同步静态资源子目录到 `<runtimeDir>/<subDir>`。 */
function syncStaticSubdirToRuntime(sourceDistDir: string, runtimeDir: string, subDir: string): boolean {
  const srcDir = path.join(sourceDistDir, subDir);
  if (!fs.existsSync(path.join(srcDir, 'index.html'))) return false;
  const targetDir = path.join(runtimeDir, subDir);
  const stageDir = `${targetDir}.staging.${String(process.pid)}`;
  fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try {
    fs.cpSync(srcDir, stageDir, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.renameSync(stageDir, targetDir);
  } finally {
    if (fs.existsSync(stageDir)) removeDirSafely(stageDir);
  }
  return true;
}

//==========================================================
//  3. 单文件编译、静态产物同步与 --version 现场自检
//==========================================================

/** 编译 `src/ServeCore.ts` 为单文件 Windows `.exe`，并装配 `<out>/runtime/` 结构与 `--version` 现场自检。 */
export async function buildS8ServerBinary(input: {
  readonly options: BuildS8ServerOptions;
  readonly repoRoot?: string;
}): Promise<BuildS8ServerResult> {
  // 1. 准备非 C 盘临时目录、读取 version.json 版本号并隔离 TEMP/TMP 环境变量
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const startedAt = Date.now();
  const { appVersion: pkgVersion } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'version.json'), 'utf8')) as { appVersion: string };
  const tmpDir = path.join(repoRoot, 'cache', 's8-build-tmp');
  const workDir = path.join(repoRoot, 'cache', 's8-build-work');
  if (isSystemCDrivePath(tmpDir) || isSystemCDrivePath(workDir)) {
    throw new Error('零 C 盘护栏拦截：临时构建目录禁止位于系统 C 盘');
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(workDir, { recursive: true });
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;

  const exeFileName = `${input.options.baseName}.exe`;
  const builtExePath = path.join(workDir, exeFileName);
  const runtimeDir = path.join(input.options.outDir, 'runtime');
  const finalExePath = path.join(runtimeDir, exeFileName);
  const entryPath = path.join(repoRoot, 'src', 'ServeCore.ts');
  const spawnEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) { if (v !== undefined) spawnEnv[k] = v; }
  spawnEnv.TEMP = tmpDir;
  spawnEnv.TMP = tmpDir;

  try {
    // 2. 执行 Bun.build 单文件编译并原子搬运至 <out>/runtime/<name>.exe
    const buildResult = await Bun.build({
      entrypoints: [entryPath],
      target: 'bun',
      minify: true,
      bytecode: false,
      plugins: [createBusCallSitePlugin(repoRoot)],
      compile: { outfile: builtExePath, autoloadDotenv: false, autoloadBunfig: false },
      define: { 'process.env.JIMUBOTS_PKG_VERSION': JSON.stringify(pkgVersion) },
    });
    if (!buildResult.success) {
      throw new Error(`Bun 单文件编译失败：\n${buildResult.logs.map((item) => item.message).join('\n')}`);
    }
    fs.mkdirSync(runtimeDir, { recursive: true });
    const atomicTmp = `${finalExePath}.tmp.${String(process.pid)}`;
    fs.copyFileSync(builtExePath, atomicTmp);
    fs.renameSync(atomicTmp, finalExePath);


    // 3. 同步 dist/web 与 dist/web-mobile 静态前端目录到 runtime/
    const copiedStaticDirs: string[] = [];
    const distDir = path.join(repoRoot, 'dist');
    for (const subDir of ['web', 'web-mobile']) {
      if (syncStaticSubdirToRuntime(distDir, runtimeDir, subDir)) copiedStaticDirs.push(`runtime/${subDir}`);
      else console.log(`[build:s8-server] 提示：未检测到 dist/${subDir}/index.html，已跳过同步`);
    }


    // 4. 现场拉起产物 --version 冒烟校验并计算 SHA-256 摘要
    const versionProbe = Bun.spawnSync([finalExePath, '--version'], {
      cwd: runtimeDir, env: spawnEnv, stdout: 'pipe', stderr: 'pipe',
    });
    if (versionProbe.exitCode !== 0) {
      removeDirSafely(finalExePath);
      throw new Error(`产物自检 --version 失败（退出码 ${String(versionProbe.exitCode)}）：${versionProbe.stderr.toString().slice(-1500)}`);
    }
    const versionOutput = versionProbe.stdout.toString().trim();
    if (versionOutput !== 'XGAI V' + pkgVersion) {
      removeDirSafely(finalExePath);
      throw new Error(`产物 --version 输出异常：${versionOutput}`);
    }
    const stat = fs.statSync(finalExePath);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(finalExePath)).digest('hex');
    return {
      exePath: finalExePath, runtimeDir, sizeBytes: stat.size, sha256, versionOutput,
      copiedStaticDirs, elapsedSeconds: ((Date.now() - startedAt) / 1000).toFixed(1),
    };
  } finally {
    if (prevTemp !== undefined) process.env.TEMP = prevTemp; else delete process.env.TEMP;
    if (prevTmp !== undefined) process.env.TMP = prevTmp; else delete process.env.TMP;
    removeDirSafely(workDir);
    removeDirSafely(tmpDir);
  }
}

if (import.meta.main) {
  (async () => {
    const options = parseS8BuildArgs({ args: process.argv.slice(2) });
    if (options.showHelp) { console.log(BUILD_USAGE_TEXT); return; }
    const info = await buildS8ServerBinary({ options });
    console.log(`[build:s8-server] 编译通过（${info.elapsedSeconds}s）| ${info.versionOutput}`);
    console.log(`[build:s8-server] 产物：${info.exePath} (${(info.sizeBytes / 1048576).toFixed(2)} MiB, sha256=${info.sha256})`);
    console.log(`[build:s8-server] 同步静态：${info.copiedStaticDirs.join(', ') || '(无)'}`);
  })().catch((err: unknown) => {
    console.error(`[build:s8-server] 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
